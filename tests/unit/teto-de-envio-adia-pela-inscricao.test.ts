/**
 * OPS-90 — quem adia o turno vetado pelo teto de envio.
 *
 * Passo de FLUXO de follow-up: o veto sobe ao `followup-turn` (que avisa a
 * inscrição); o job NÃO é devolvido à fila aqui. Qualquer outro turno (resposta,
 * retorno prometido sem inscrição): volta à fila como sempre. O teste de banco
 * `tests/invariants/followup-teto-de-envio-adia-a-inscricao.test.ts` prova o
 * desfecho na inscrição; este prova a regra e a fiação no turno.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { adiarPeloTetoDeEnvio, JobSettledError, TetoDeEnvioAdiouError } from "@/lib/agent-engine/agent/inbound-turn";
import type { JobRow } from "@/lib/agent-engine/queue/queue";

const VETO = { code: "warmup_cap", nextAllowedAt: new Date("2026-11-14T12:00:00Z") };
const AGORA = new Date("2026-11-13T15:00:00Z");

function job(kind: string, payload: Record<string, unknown>): JobRow {
  return {
    id: "job-1",
    organization_id: "org-1",
    contact_id: "lead-1",
    kind,
    payload,
    locked_by: "w",
    claim_acquired_at: "2026-11-13T15:00:00.000000+00:00",
  } as unknown as JobRow;
}

function pool() {
  return { query: vi.fn(async () => ({ rows: [{ id: "job-1" }], rowCount: 1 })) };
}

describe("adiarPeloTetoDeEnvio", () => {
  it("passo de fluxo: sobe o veto e NÃO devolve o job à fila", async () => {
    const p = pool();
    const erro = await adiarPeloTetoDeEnvio(
      p as never,
      job("followup_turn", { followup_enrollment_id: "11111111-1111-4111-8111-111111111111", node_id: "t0" }),
      "w",
      VETO,
      AGORA,
    ).catch((e: unknown) => e);
    expect(erro).toBeInstanceOf(TetoDeEnvioAdiouError);
    expect(erro).toBeInstanceOf(JobSettledError);
    expect((erro as TetoDeEnvioAdiouError).veto).toEqual(VETO);
    expect(p.query, "o job não pode voltar à fila por baixo do fluxo").not.toHaveBeenCalled();
  });

  it("retorno prometido sem inscrição: volta à fila como antes", async () => {
    const p = pool();
    await expect(adiarPeloTetoDeEnvio(p as never, job("followup_turn", {}), "w", VETO, AGORA)).resolves.toBeUndefined();
    expect(p.query).toHaveBeenCalledTimes(1);
  });

  it("resposta a quem escreveu: volta à fila como antes", async () => {
    const p = pool();
    await expect(adiarPeloTetoDeEnvio(p as never, job("inbound_turn", {}), "w", VETO, AGORA)).resolves.toBeUndefined();
    expect(p.query).toHaveBeenCalledTimes(1);
  });
});

describe("fiação", () => {
  const fonte = (arquivo: string) => readFileSync(join(process.cwd(), arquivo), "utf8");

  it("o veto do teto no turno passa por adiarPeloTetoDeEnvio", () => {
    const turno = fonte("lib/agent-engine/agent/inbound-turn.ts");
    const bloco = turno.slice(turno.indexOf("if (pacingCapVeto !== null && outcomes.length === 0)"));
    expect(bloco.indexOf("adiarPeloTetoDeEnvio(")).toBeGreaterThan(-1);
    expect(bloco.indexOf("adiarPeloTetoDeEnvio(")).toBeLessThan(bloco.indexOf("throw new JobSettledError("));
  });

  it("o passo de IA do fluxo devolve o adiamento do teto à inscrição", () => {
    const fluxo = fonte("lib/agent-engine/agent/followup-turn.ts");
    const trecho = fluxo.slice(fluxo.indexOf("err instanceof TetoDeEnvioAdiouError"));
    expect(trecho.indexOf("rescheduleReentry(")).toBeGreaterThan(-1);
    expect(trecho).toMatch(/kind: 'deferred', until: ate, reason: err\.veto\.code/);
  });
});
