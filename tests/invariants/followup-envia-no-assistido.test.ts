/**
 * FOLLOW-UP QUE ENVIA NO ASSISTIDO — o que só o banco real prova.
 *
 *  (6) Quem ARMA um pointer de follow-up é a versão VIGENTE de agente ATIVO:
 *      `ai_agents.published_version_id`, sem pausa e sem arquivamento. Uma versão
 *      velha que ficou com `status='published'` (o defeito de 08/11/2026) não
 *      arma, nem agente pausado ou arquivado.
 *  (7) `followup_envia_no_assistido` é conteúdo da versão: imutável depois de
 *      publicada, editável no rascunho (trigger da 9338).
 *  (8)/(9) A régua de 6 toques: o toque que ENVIA (`sent`) avança T0 → espera
 *      do T1; o toque que não envia (`skipped`, o desfecho de hoje do operador
 *      silencioso) cancela a inscrição no T0.
 *
 * Bloco de UUID próprio por fixture (`randomUUID`).
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";

import { criarOrigemDeFollowup } from "./followup-service-origin";
import { completeTurnForEnrollment, createPgAdminClient } from "@/lib/followup/turn-bridge";
import { claimOfJob } from "@/lib/agent-engine/queue/claim";
import { SQL_VERSOES_QUE_ARMAM_FOLLOWUP } from "@/lib/followup/ceder-turno-ao-retorno";

const container = process.env.TEST_DB_CONTAINER;
if (!container) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}

const pool = new pg.Pool({
  connectionString: `postgresql://postgres:postgres@127.0.0.1:${process.env.TEST_DB_PORT ?? 54329}/postgres`,
  max: 4,
});
afterAll(() => pool.end());

async function org(): Promise<{ org: string; sessao: string }> {
  const id = randomUUID();
  await pool.query(
    "insert into organizations(id,slug,legal_name,display_name) values($1::uuid,$1::text,'Org flag','Org flag')",
    [id],
  );
  const sessao = randomUUID();
  await pool.query(
    `insert into channel_sessions (id, organization_id, waha_session_name, status, webhook_secret_encrypted)
     values ($1, $2, $3, 'WORKING', '\\x00'::bytea)`,
    [sessao, id, `s-${sessao.slice(0, 8)}`],
  );
  return { org: id, sessao };
}

async function agente(o: string, sessao: string, nome: string): Promise<string> {
  const id = randomUUID();
  await pool.query("insert into ai_agents (id, organization_id, name, system_prompt) values ($1,$2,$3,'system')", [
    id,
    o,
    `${nome} ${id.slice(0, 8)}`,
  ]);
  return id;
}

async function versao(o: string, sessao: string, agentId: string, numero: number, status = "draft"): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `insert into ai_agent_versions (id, organization_id, agent_id, version_number, system_prompt, provider, model,
       channel_session_id, status, followup)
     values ($1,$2,$3,$4,'system','anthropic','claude-sonnet-4-6',$5,$6,$7::jsonb)`,
    [id, o, agentId, numero, sessao, status, JSON.stringify({ enabled: true, flow_pointer_ids: [randomUUID()] })],
  );
  return id;
}

describe("(7) a flag é conteúdo da versão", () => {
  it("editável no rascunho, imutável depois de publicada", async () => {
    const { org: o, sessao } = await org();
    const a = await agente(o, sessao, "Imutável");
    const v = await versao(o, sessao, a, 1);

    const { rows } = await pool.query(
      "select followup_envia_no_assistido from ai_agent_versions where id=$1",
      [v],
    );
    expect(rows[0].followup_envia_no_assistido, "nasce DESLIGADA").toBe(false);

    await pool.query("update ai_agent_versions set followup_envia_no_assistido=true where id=$1", [v]);
    await pool.query("update ai_agent_versions set status='published', published_at=now() where id=$1", [v]);
    await expect(
      pool.query("update ai_agent_versions set followup_envia_no_assistido=false where id=$1", [v]),
    ).rejects.toThrow(/imutável/);
  });
});

describe("(6) só a versão vigente de agente ativo arma o follow-up", () => {
  it("versão velha ainda 'published', agente pausado e agente arquivado não armam", async () => {
    const { org: o, sessao } = await org();

    const ativo = await agente(o, sessao, "Ativo");
    const velha = await versao(o, sessao, ativo, 1, "published");
    const vigente = await versao(o, sessao, ativo, 2, "published");
    await pool.query("update ai_agents set published_version_id=$1 where id=$2", [vigente, ativo]);

    const pausado = await agente(o, sessao, "Pausado");
    const vp = await versao(o, sessao, pausado, 1, "published");
    await pool.query("update ai_agents set published_version_id=$1, paused_at=now() where id=$2", [vp, pausado]);

    const arquivado = await agente(o, sessao, "Arquivado");
    const va = await versao(o, sessao, arquivado, 1, "published");
    await pool.query("update ai_agents set published_version_id=$1, archived_at=now() where id=$2", [va, arquivado]);

    const { rows } = await pool.query<{ agent_id: string; id: string }>(SQL_VERSOES_QUE_ARMAM_FOLLOWUP, [o]);
    expect(rows.map((r) => r.id)).toEqual([vigente]);
    expect(rows.map((r) => r.id)).not.toContain(velha);
  });
});

/** Régua de 6 toques `ai_message` com esperas, como a aprovada para José e Talita. */
function reguaDeSeisToques() {
  const nodes: Array<Record<string, unknown>> = [];
  const edges: Array<Record<string, unknown>> = [];
  const esperas = [4, 24, 72, 120, 192];
  for (let i = 0; i < 6; i++) {
    nodes.push({ id: `t${i}`, type: "action", label: `Toque ${i}`, position: { x: 0, y: i * 2 }, config: { mode: "ai_message", prompt_hint: "Retomar" } });
    if (i < 5) {
      nodes.push({ id: `w${i + 1}`, type: "wait", label: `Espera ${i + 1}`, position: { x: 0, y: i * 2 + 1 }, config: { mode: "fixed", duration_ms: esperas[i]! * 3_600_000 } });
      edges.push({ id: `e${i}a`, source: `t${i}`, target: `w${i + 1}`, priority: 0, condition: { type: "always" } });
      edges.push({ id: `e${i}b`, source: `w${i + 1}`, target: `t${i + 1}`, priority: 0, condition: { type: "always" } });
    }
  }
  nodes.push({ id: "fim", type: "end", label: "Fim", position: { x: 0, y: 20 }, config: { outcome: "converted" } });
  edges.push({ id: "efim", source: "t5", target: "fim", priority: 0, condition: { type: "always" } });
  return { nodes, edges };
}

async function inscricaoNoT0() {
  const { org: o } = await org();
  const contato = (
    await pool.query("insert into contacts(organization_id,display_name) values($1,'Cliente') returning id", [o])
  ).rows[0].id as string;
  const boundary = await criarOrigemDeFollowup(pool, o, contato);
  const versaoDoFluxo = (
    await pool.query("insert into followup_flow_versions(organization_id,graph) values($1,$2) returning id", [o, reguaDeSeisToques()])
  ).rows[0].id as string;
  const pointer = (
    await pool.query(
      "insert into followup_flow_pointers(organization_id,name,status,active_version_id) values($1,'Régua 6 toques','active',$2) returning id",
      [o, versaoDoFluxo],
    )
  ).rows[0].id as string;
  const enr = (
    await pool.query(
      "insert into followup_enrollments(organization_id,contact_id,pointer_id,version_id,current_node_id,status,steps_taken,conversation_id,service_boundary) values($1,$2,$3,$4,'t0','active',1,$5,$6) returning id",
      [o, contato, pointer, versaoDoFluxo, boundary.conversation_id, boundary],
    )
  ).rows[0].id as string;
  await pool.query(
    "insert into followup_enrollment_events(organization_id,enrollment_id,node_id,event_type,idempotency_key) values($1,$2,'t0','turn_enqueued','t0:0')",
    [o, enr],
  );
  const job = (
    await pool.query(
      "insert into job_queue(organization_id,contact_id,kind,payload) values($1,$2,'followup_turn',$3) returning id",
      [o, contato, { service_boundary: boundary, followup_enrollment_id: enr, node_id: "t0", source_step_key: "t0:0" }],
    )
  ).rows[0].id as string;
  const claim = claimOfJob(
    (
      await pool.query(
        "update job_queue set status='running',locked_by='w-flag',locked_at=clock_timestamp(),attempts=attempts+1 where id=$1 returning locked_by,locked_at::text as claim_acquired_at",
        [job],
      )
    ).rows[0],
  )!;
  return { o, enr, job, claim };
}

describe("(8)/(9) a régua de 6 toques", () => {
  it("(8) toque que ENVIA avança do T0 para a espera do T1", async () => {
    const f = await inscricaoNoT0();
    await completeTurnForEnrollment(createPgAdminClient(pool), f.o, f.enr, "t0", { kind: "sent" }, undefined, f.job, f.claim);
    const { rows } = await pool.query("select current_node_id, status from followup_enrollments where id=$1", [f.enr]);
    expect(rows[0].status).not.toBe("cancelled");
    expect(rows[0].current_node_id).toBe("w1");
  });

  it("(9) toque que NÃO envia (operador silencioso sem a flag) cancela a inscrição no T0", async () => {
    const f = await inscricaoNoT0();
    await completeTurnForEnrollment(
      createPgAdminClient(pool),
      f.o,
      f.enr,
      "t0",
      { kind: "skipped", reason: "O assistente concluiu este passo sem enviar uma mensagem. Revise o próximo passo." },
      undefined,
      f.job,
      f.claim,
    );
    const { rows } = await pool.query("select current_node_id, status from followup_enrollments where id=$1", [f.enr]);
    expect(rows[0].status).toBe("cancelled");
    expect(rows[0].current_node_id).toBe("t0");
  });
});
