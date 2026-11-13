/**
 * O TETO DE ENVIO ADIA O TOQUE DE IA — E A INSCRIÇÃO FICA SABENDO (OPS-90).
 *
 * Quando o teto do número (warm-up ou limite diário) vetava o passo `ai_message`
 * de um fluxo, o turno só devolvia o job à fila para a próxima abertura
 * (`adiarPeloTetoDeEnvio`) e saía com `JobSettledError`. A inscrição não recebia
 * o `action_deferred`: o motor lia a espera como worker morto e, esgotado o
 * dead-man da ação (~11 h, `MAX_ACTION_RECHECKS`), marcava `dead` com
 * `action_turn_never_completed`. Como a próxima abertura do teto é o dia
 * seguinte, quase todo toque adiado morria (produção: 144 inscrições mortas na
 * ACG em 03–10/11/2026).
 *
 * O mesmo contrato da janela anti-ban e da faixa do agente: o adiamento volta
 * para a inscrição (`deferred`), o reenvio vira um cron `at` na abertura e o job
 * termina sem erro.
 *
 * O turno do agente é dublado SÓ no que o banco de teste não tem (o modelo e o
 * canal): o dublê chama a MESMA função que o turno real chama no veto do teto,
 * na mesma ordem. O resto — handler, ponte, inscrição, fila — é o código real.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";

import { criarOrigemDeFollowup } from "./followup-service-origin";
import { claimOfJob } from "@/lib/agent-engine/queue/claim";
import type { JobRow } from "@/lib/agent-engine/queue/queue";
import type { Logger } from "@/lib/agent-engine/obs/logger";
import { completeTurnForEnrollment, createPgAdminClient } from "@/lib/followup/turn-bridge";
import type { FollowupTurnDeps } from "@/lib/agent-engine/agent/followup-turn";

const container = process.env.TEST_DB_CONTAINER;
if (!container) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}

const pool = new pg.Pool({
  connectionString: `postgresql://postgres:postgres@127.0.0.1:${process.env.TEST_DB_PORT ?? 54329}/postgres`,
  max: 4,
});
afterAll(() => pool.end());

/** O veto do teto, como o `before-send` o devolve ao turno. */
const VETO = { code: "warmup_cap", nextAllowedAt: new Date(Date.now() + 20 * 60 * 60 * 1000) };

vi.mock("@/lib/agent-engine/agent/inbound-turn", async (original) => {
  const real = await original<typeof import("@/lib/agent-engine/agent/inbound-turn")>();
  return {
    ...real,
    // O turno real, no veto do teto com nada enviado: `adiarPeloTetoDeEnvio` e,
    // depois, `JobSettledError` (inbound-turn.ts, bloco `pacingCapVeto`).
    runAgentTurn: vi.fn(async (_deps: unknown, job: JobRow, p: pg.Pool, ctx: { workerId: string }) => {
      await real.adiarPeloTetoDeEnvio(p, job, ctx.workerId, VETO, new Date());
      throw new real.JobSettledError("cap de envio atingido — job reagendado para a próxima abertura, sem mensagem enviada");
    }),
  };
});

const log: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

async function fixture() {
  const org = randomUUID();
  await pool.query(
    "insert into organizations(id,slug,legal_name,display_name) values($1::uuid,$1::text,'Teto','Teto')",
    [org],
  );
  const contact = (
    await pool.query("insert into contacts(organization_id,display_name) values($1,'Cliente') returning id", [org])
  ).rows[0].id as string;
  const boundary = await criarOrigemDeFollowup(pool, org, contact);
  const graph = {
    nodes: [
      { id: "t0", type: "action", label: "Toque 0", position: { x: 0, y: 0 }, config: { mode: "ai_message", prompt_hint: "Retomar" } },
      { id: "fim", type: "end", label: "Fim", position: { x: 0, y: 1 }, config: { outcome: "converted" } },
    ],
    edges: [{ id: "e", source: "t0", target: "fim", priority: 0, condition: { type: "always" } }],
  };
  const version = (
    await pool.query("insert into followup_flow_versions(organization_id,graph) values($1,$2) returning id", [org, graph])
  ).rows[0].id as string;
  const pointer = (
    await pool.query(
      "insert into followup_flow_pointers(organization_id,name,status,active_version_id) values($1,'Régua','active',$2) returning id",
      [org, version],
    )
  ).rows[0].id as string;
  const enr = (
    await pool.query(
      "insert into followup_enrollments(organization_id,contact_id,pointer_id,version_id,current_node_id,status,steps_taken,conversation_id,service_boundary) values($1,$2,$3,$4,'t0','active',1,$5,$6) returning id",
      [org, contact, pointer, version, boundary.conversation_id, boundary],
    )
  ).rows[0].id as string;
  await pool.query(
    "insert into followup_enrollment_events(organization_id,enrollment_id,node_id,event_type,idempotency_key) values($1,$2,'t0','turn_enqueued','t0:0')",
    [org, enr],
  );
  const jobId = (
    await pool.query(
      "insert into job_queue(organization_id,contact_id,kind,payload) values($1,$2,'followup_turn',$3) returning id",
      [
        org,
        contact,
        {
          service_boundary: boundary,
          followup_enrollment_id: enr,
          node_id: "t0",
          purpose: "send_message",
          prompt_hint: "Retomar",
          source_step_key: "t0:0",
        },
      ],
    )
  ).rows[0].id as string;
  const job = (
    await pool.query(
      "update job_queue set status='running',locked_by='w-teto',locked_at=clock_timestamp(),attempts=attempts+1 where id=$1 returning *, locked_at::text as claim_acquired_at",
      [jobId],
    )
  ).rows[0] as JobRow;
  return { org, contact, enr, job };
}

describe("o teto de envio adia o toque de IA do fluxo", () => {
  it("a inscrição recebe o adiamento (action_deferred) e continua viva no mesmo nó", async () => {
    const f = await fixture();
    const { createFollowupTurnHandler } = await import("@/lib/agent-engine/agent/followup-turn");
    // Meio-dia em São Paulo: a janela anti-ban do canal (padrão 7h–22h) está aberta,
    // então quem adia é o TETO, não a janela.
    const meioDia = new Date();
    meioDia.setUTCHours(15, 0, 0, 0);
    const handler = createFollowupTurnHandler({
      log,
      crmCfg: {},
      llmCfg: {},
      knobs: {},
      clock: () => meioDia,
      completeFollowupTurn: (p: pg.Pool, input: Parameters<NonNullable<FollowupTurnDeps["completeFollowupTurn"]>>[1]) =>
        completeTurnForEnrollment(
          createPgAdminClient(p),
          input.organizationId,
          input.enrollmentId,
          input.nodeId,
          input.result,
          undefined,
          input.jobId,
          input.jobClaim,
        ),
    } as never);

    // O turno termina sem erro: o adiamento é desfecho do passo, não falha do job.
    await expect(handler(f.job, pool, { workerId: "w-teto" })).resolves.toBeUndefined();

    const inscricao = (
      await pool.query("select status, current_node_id, next_eval_at from followup_enrollments where id=$1", [f.enr])
    ).rows[0];
    expect(inscricao.status, "a inscrição não pode morrer pelo teto").toBe("active");
    expect(inscricao.current_node_id).toBe("t0");

    const adiamentos = (
      await pool.query(
        "select payload from followup_enrollment_events where enrollment_id=$1 and event_type='action_deferred'",
        [f.enr],
      )
    ).rows;
    expect(adiamentos, "a inscrição não ficou sabendo do adiamento").toHaveLength(1);
    expect(JSON.stringify(adiamentos[0].payload)).toContain("warmup_cap");

    // O reenvio sai na abertura do teto, num cron `at` amarrado a este job.
    const reenvio = (
      await pool.query(
        "select next_run_at from cron_jobs where organization_id=$1 and contact_id=$2 and payload->>'reschedule_of'=$3",
        [f.org, f.contact, f.job.id],
      )
    ).rows;
    expect(reenvio).toHaveLength(1);
    expect(new Date(reenvio[0].next_run_at).getTime()).toBe(VETO.nextAllowedAt.getTime());

    // A claim do job não foi devolvida à fila por baixo: quem fecha o job é o worker.
    const jobDepois = (await pool.query("select status from job_queue where id=$1", [f.job.id])).rows[0];
    expect(jobDepois.status).toBe("running");
    expect(claimOfJob(f.job)).not.toBeNull();
  });
});
