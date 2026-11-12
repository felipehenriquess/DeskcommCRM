/**
 * A FALA HUMANA (celular, `fromMe`) ACORDA O OPERADOR COM A FRONTEIRA VIGENTE.
 *
 * ## O defeito, medido em produção (11/11/2026)
 *
 * Com a chave `organizar_com_atendimento_humano`, 715 de 716 `operator_turn` de
 * `trigger: 'fala_humana'` morreram em `service_boundary_stale` antes do modelo.
 * O enfileiramento mandava o id da MENSAGEM como `origin_job_id`; o
 * `fn_job_service_boundary` procura esse id em `job_queue`, não acha, e grava
 * `service_boundary = null` — que o `withServiceJob` recusa sempre.
 *
 * Trocar por `inbound_message_id` também não serve: a fala do celular é
 * OUTBOUND, e só a recebida ganha `messages.service_revision`
 * (`fn_service_inbound` sai cedo quando `direction <> 'inbound'`). Por isso este
 * teste roda no banco real, com o gatilho de verdade: um teste de payload com
 * banco de mentira aprovou as duas versões erradas.
 *
 * Bloco de UUID próprio (`fa1a4a00-…`).
 */
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { enfileirarOperadorPelaFalaHumana } from "@/lib/agent-engine/agent/operador-com-espera";
import { withServiceJob } from "@/lib/atendimento/fronteira-server";
import { parseServiceBoundary } from "@/lib/atendimento/fronteira";
import type { JobRow } from "@/lib/agent-engine/queue/queue";

const container = process.env.TEST_DB_CONTAINER;
if (!container) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}

const PORT = Number(process.env.TEST_DB_PORT ?? 54329);
const pool = new pg.Pool({
  connectionString: `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres`,
  max: 2,
});

const ORG = "fa1a4a00-0000-4000-8000-000000000001";
const CONTACT = "fa1a4a00-0000-4000-8000-000000000002";
const SESSION = "fa1a4a00-0000-4000-8000-000000000003";
const CONV = "fa1a4a00-0000-4000-8000-000000000004";
const AGENT = "fa1a4a00-0000-4000-8000-000000000005";
const RECEBIDA = "fa1a4a00-0000-4000-8000-00000000000a";
const FALA = "fa1a4a00-0000-4000-8000-00000000000b";

async function gravarMensagem(id: string, direction: "inbound" | "outbound", body: string) {
  await pool.query(
    `insert into messages(id,organization_id,conversation_id,channel_session_id,contact_id,type,direction,status,sent_via,body,sent_at,external_id)
     values($1::uuid,$2,$3,$4,$5,'text',$6,$7,$8,$9,now(),$1::text)`,
    [id, ORG, CONV, SESSION, CONTACT, direction, direction === "inbound" ? "received" : "sent",
     "external_device", body],
  );
}

async function jobsDoOperador(): Promise<JobRow[]> {
  const { rows } = await pool.query<JobRow>(
    `select * from job_queue where organization_id=$1 and contact_id=$2 and kind='operator_turn'`,
    [ORG, CONTACT],
  );
  return rows;
}

beforeAll(async () => {
  await pool.query(
    `insert into organizations (id, slug, legal_name, display_name)
     values ($1, 'org-fala-humana', 'Org Fala Humana', 'Org Fala Humana') on conflict (id) do nothing`,
    [ORG],
  );
  await pool.query(
    `insert into channel_sessions (id, organization_id, waha_session_name, status, webhook_secret_encrypted)
     values ($1, $2, 'fala-humana-session', 'WORKING', '\\x00'::bytea) on conflict (id) do nothing`,
    [SESSION, ORG],
  );
  await pool.query(
    `insert into contacts (id, organization_id, name, phone_number)
     values ($1, $2, 'Lead da Fala', '+5511900000914') on conflict (id) do nothing`,
    [CONTACT, ORG],
  );
  await pool.query(
    `insert into ai_agents (id, organization_id, name, system_prompt)
     values ($1, $2, 'Agente da fala', 'system') on conflict (id) do nothing`,
    [AGENT, ORG],
  );
});

beforeEach(async () => {
  await pool.query(`delete from job_queue where organization_id = $1`, [ORG]);
  await pool.query(`delete from messages where organization_id = $1`, [ORG]);
  await pool.query(`delete from conversations where organization_id = $1`, [ORG]);
  await pool.query(
    `insert into conversations (id, organization_id, contact_id, channel_session_id, status, is_group)
     values ($1, $2, $3, $4, 'open', false)`,
    [CONV, ORG, CONTACT, SESSION],
  );
  // O atendimento real: o cliente escreve (carimba revisão e demanda) e a pessoa
  // responde pelo celular — a fala que acorda o Operador.
  await gravarMensagem(RECEBIDA, "inbound", "oi, tem horário?");
  await gravarMensagem(FALA, "outbound", "tenho sim, amanhã às 10h");
});

afterAll(async () => {
  await pool.query(`delete from organizations where id = $1`, [ORG]);
  await pool.end();
});

describe("Operador acordado pela fala humana", () => {
  it("(a) a fala outbound real gera operator_turn com service_boundary vigente, aceito pelo withServiceJob", async () => {
    const r = await enfileirarOperadorPelaFalaHumana(pool, ORG, {
      contactId: CONTACT,
      conversationId: CONV,
      messageId: FALA,
      agentId: AGENT,
    });
    expect(r.enfileirado).toBe(true);

    const jobs = await jobsDoOperador();
    expect(jobs).toHaveLength(1);
    const job = jobs[0]!;
    expect(job.payload.trigger).toBe("fala_humana");
    expect(job.source_event_id).toBe(FALA);
    const fronteira = parseServiceBoundary(job.payload.service_boundary);
    expect(fronteira, "o gatilho gravou service_boundary nulo — o worker cancelaria o job").not.toBeNull();
    expect(fronteira!.conversation_id).toBe(CONV);
    expect(fronteira!.contact_id).toBe(CONTACT);

    // O mesmo portão do worker (`main.ts` → `withServiceJob`), com o job lido do banco.
    const rodou = await withServiceJob(pool, { ...job, status: "running" }, async () => "rodou");
    expect(rodou).toBe("rodou");
  });

  it("(b) conversa encerrada não enfileira", async () => {
    await pool.query(`update conversations set status='closed' where id=$1 and organization_id=$2`, [CONV, ORG]);

    const r = await enfileirarOperadorPelaFalaHumana(pool, ORG, {
      contactId: CONTACT,
      conversationId: CONV,
      messageId: FALA,
      agentId: AGENT,
    });

    expect(r.enfileirado).toBe(false);
    expect(await jobsDoOperador()).toHaveLength(0);
  });
});
