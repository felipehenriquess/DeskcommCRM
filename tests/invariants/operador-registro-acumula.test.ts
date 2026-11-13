/**
 * OPS-95 · F2 — o registro do Operador no banco real.
 *
 * `crm_update_lead description` substitui o texto: registrar ali apagava o turno
 * anterior. O registro passa a ser UMA nota do contato (`lead_notes`), mantida
 * pelo código: cada turno acrescenta uma linha datada e a anterior fica. Uma
 * nota só, para não gastar o orçamento do índice que o Conversador também usa.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";

import { guardarRegistroDoOperador } from "@/lib/agent-engine/agent/operator-turn";

const container = process.env.TEST_DB_CONTAINER;
if (!container) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}

const pool = new pg.Pool({
  connectionString: `postgresql://postgres:postgres@127.0.0.1:${process.env.TEST_DB_PORT ?? 54329}/postgres`,
  max: 4,
});
afterAll(() => pool.end());

async function contato() {
  const org = randomUUID();
  await pool.query(
    "insert into organizations(id,slug,legal_name,display_name) values($1::uuid,$1::text,'Registro','Registro')",
    [org],
  );
  const contact = (
    await pool.query("insert into contacts(organization_id,display_name) values($1,'Cliente') returning id", [org])
  ).rows[0].id as string;
  return { org, contact };
}
const notas = async (org: string, contact: string) =>
  (await pool.query("select id, headline, body from lead_notes where organization_id=$1 and contact_id=$2", [org, contact])).rows;
const log = { warn: vi.fn() };

describe("guardarRegistroDoOperador", () => {
  it("dois turnos: UMA nota, com as duas entradas, a primeira intacta", async () => {
    const f = await contato();
    const a = await guardarRegistroDoOperador(pool, { tenantId: f.org, contactId: f.contact, texto: "cliente sem RG", data: "2026-11-12", decisao: "não mudou nada" }, { budgetTokens: 500 }, log);
    const b = await guardarRegistroDoOperador(pool, { tenantId: f.org, contactId: f.contact, texto: "enviou a certidão", data: "2026-11-13", decisao: "mexeu no CRM" }, { budgetTokens: 500 }, log);
    expect(a.guardado).toBe(true);
    expect(b.guardado).toBe(true);

    const linhas = await notas(f.org, f.contact);
    expect(linhas).toHaveLength(1);
    expect(linhas[0].headline).toBe("Registro do Operador · 2026-11-13 · mexeu no CRM");
    expect(linhas[0].body).toBe("[2026-11-12] cliente sem RG\n[2026-11-13] enviou a certidão");
  });

  it("a nota do Conversador não é tocada", async () => {
    const f = await contato();
    await pool.query("insert into lead_notes(organization_id,contact_id,headline,body) values($1,$2,'Prefere contato à tarde','corpo')", [f.org, f.contact]);
    await guardarRegistroDoOperador(pool, { tenantId: f.org, contactId: f.contact, texto: "fato novo", data: "2026-11-13", decisao: "não mudou nada" }, { budgetTokens: 500 }, log);
    const linhas = await notas(f.org, f.contact);
    expect(linhas.map((l) => l.headline).sort()).toEqual(["Prefere contato à tarde", "Registro do Operador · 2026-11-13 · não mudou nada"]);
  });

  it("texto vazio não vira nota; índice cheio recusa e avisa, sem apagar nada", async () => {
    const f = await contato();
    expect((await guardarRegistroDoOperador(pool, { tenantId: f.org, contactId: f.contact, texto: "  ", data: "2026-11-13", decisao: "não mudou nada" }, { budgetTokens: 500 }, log)).guardado).toBe(false);
    const cheio = await guardarRegistroDoOperador(pool, { tenantId: f.org, contactId: f.contact, texto: "fato", data: "2026-11-13", decisao: "não mudou nada" }, { budgetTokens: 1 }, log);
    expect(cheio).toEqual({ guardado: false, porque: "index_budget_exceeded" });
    expect(await notas(f.org, f.contact)).toHaveLength(0);
  });
});
