/**
 * OPS-95 — o contexto do turno sem declaração lido do SCHEMA REAL.
 *
 * O teste unitário (`tests/unit/operador-contexto-sem-declaracao.test.ts`) prova
 * o briefing e o desfecho com um pool dublado. Este prova as duas leituras de
 * `carregarContextoDoOperador` no banco de verdade: os negócios do contato com
 * funil, etapa e o critério dela; a conversa em ordem; e que nada de OUTRA
 * organização entra (mesmo contato/conversa consultados com a org errada).
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";

import { carregarContextoDoOperador } from "@/lib/agent-engine/agent/operator-turn";

const container = process.env.TEST_DB_CONTAINER;
if (!container) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}

const pool = new pg.Pool({
  connectionString: `postgresql://postgres:postgres@127.0.0.1:${process.env.TEST_DB_PORT ?? 54329}/postgres`,
  max: 4,
});
afterAll(() => pool.end());

async function fixture() {
  const org = randomUUID();
  const sess = randomUUID();
  await pool.query(
    "insert into organizations(id,slug,legal_name,display_name) values($1::uuid,$1::text,'Contexto','Contexto')",
    [org],
  );
  await pool.query(
    `insert into channel_sessions (id, organization_id, waha_session_name, webhook_secret_encrypted)
     values ($1, $2, $3, '\\x00'::bytea)`,
    [sess, org, `ctx-${sess.slice(0, 8)}`],
  );
  const contact = (
    await pool.query("insert into contacts(organization_id,display_name) values($1,'Cliente') returning id", [org])
  ).rows[0].id as string;
  const conv = (
    await pool.query(
      "insert into conversations(organization_id,contact_id,channel_session_id) values($1,$2,$3) returning id",
      [org, contact, sess],
    )
  ).rows[0].id as string;
  const pipe = (await pool.query("select id from crm_pipelines where organization_id=$1 limit 1", [org])).rows[0]
    .id as string;
  const etapas = (
    await pool.query("select id from crm_stages where pipeline_id=$1 order by position limit 2", [pipe])
  ).rows.map((r) => r.id as string);
  await pool.query("update crm_stages set description='critério da etapa' where id=$1", [etapas[0]]);

  const lead = async (status: string, dias: number) =>
    (
      await pool.query(
        `insert into crm_leads(organization_id,pipeline_id,stage_id,title,contact_id,status,lost_reason,last_activity_at,closed_at)
         values($1,$2,$3,'Negócio',$4,$5,$6, now() - ($7 || ' days')::interval,
                case when $5 = 'open' then null else now() end) returning id`,
        [org, pipe, etapas[0], contact, status, status === "lost" ? "moved_to_another_pipeline" : null, String(dias)],
      )
    ).rows[0].id as string;
  const encerrado = await lead("lost", 1);
  const aberto = await lead("open", 5);

  const msg = (direction: string, body: string, minutos: number, sentVia: string | null) =>
    pool.query(
      `insert into messages(organization_id,conversation_id,channel_session_id,contact_id,type,direction,body,sent_via,sent_at)
       values($1,$2,$3,$4,'text',$5,$6,$7, now() - ($8 || ' minutes')::interval)`,
      [org, conv, sess, contact, direction, body, sentVia, String(minutos)],
    );
  await msg("inbound", "primeira", 10, "external_device");
  await msg("outbound", "segunda", 5, "external_device");
  return { org, contact, conv, encerrado, aberto };
}

describe("QA F1 — o áudio transcrito chega ao Operador como texto", () => {
  it("body vazio com transcrição vira a transcrição; sem transcrição continua [audio]", async () => {
    const f = await fixture();
    const sess = (await pool.query("select channel_session_id from conversations where id=$1", [f.conv])).rows[0].channel_session_id;
    await pool.query(
      `insert into messages(organization_id,conversation_id,channel_session_id,contact_id,type,direction,body,sent_via,sent_at,media_derived_text)
       values($1,$2,$3,$4,'audio','inbound','',  'external_device', now() - interval '3 minutes','já mandei a certidão'),
             ($1,$2,$3,$4,'audio','inbound',null,'external_device', now() - interval '2 minutes',null)`,
      [f.org, f.conv, sess, f.contact],
    );
    const c = await carregarContextoDoOperador(pool, f.org, f.contact, f.conv, 20, { warn: vi.fn() });
    expect(c.mensagens.slice(-2).map((m) => m.texto)).toEqual(["já mandei a certidão", "[audio]"]);
  });
});

describe("carregarContextoDoOperador no banco real", () => {
  it("lê negócios (com etapa e critério) e a conversa em ordem; o ativo é o aberto", async () => {
    const f = await fixture();
    const warn = vi.fn();
    const c = await carregarContextoDoOperador(pool, f.org, f.contact, f.conv, 20, { warn });

    expect(warn).not.toHaveBeenCalled();
    // A ordem é por atividade, que o banco ajusta sozinho na gravação: aqui vale o conjunto.
    expect(c.cards.map((x) => x.id).sort()).toEqual([f.encerrado, f.aberto].sort());
    expect(c.leadAtivo).toBe(f.aberto);
    expect(c.semAtivoPorque).toBeNull();
    const perdido = c.cards.find((x) => x.id === f.encerrado)!;
    expect(perdido).toMatchObject({ status: "lost", etapaDescricao: "critério da etapa", ativo: false });
    expect(perdido.funil).toBeTruthy();
    expect(perdido.etapa).toBeTruthy();
    expect(c.mensagens.map((m) => [m.quem, m.texto])).toEqual([
      ["cliente", "primeira"],
      ["equipe", "segunda"],
    ]);
  });

  it("outra organização não vê nada do contato nem da conversa", async () => {
    const f = await fixture();
    const outra = await fixture();
    const c = await carregarContextoDoOperador(pool, outra.org, f.contact, f.conv, 20, { warn: vi.fn() });
    expect(c.cards).toEqual([]);
    expect(c.mensagens).toEqual([]);
    expect(c.leadAtivo).toBeNull();
  });
});
