/**
 * QUEM ARMA O FOLLOW-UP, E O QUE A VARREDURA DE SILÊNCIO DEIXA PASSAR.
 *
 * (6) O leitor de produção (`createSupabaseFollowupGateDb`) lia TODA versão com
 *     `status='published'`: uma versão velha que ficou publicada (08/11/2026)
 *     mantinha o pointer armado. Agora só conta a versão apontada por
 *     `ai_agents.published_version_id`, de agente sem pausa e sem arquivamento —
 *     e o leitor devolve a flag `followup_envia_no_assistido` da versão vigente.
 * (5) A varredura: contato barrado SÓ pela allowlist/pré-go-live entra quando o
 *     agente que arma o pointer tem a flag; qualquer outro veto continua barrando,
 *     e sem a flag nada muda.
 */
import { describe, expect, it, vi } from "vitest";

import { createSupabaseFollowupGateDb, type FollowupGateDb } from "@/lib/followup/agent-followup-gate";
import { contatoPassaNoGateDaVarredura, runSilenceSweep, type SilenceSweepDb } from "@/lib/followup/silence-sweep";

const POINTER = "99000000-0000-4000-8000-0000000000aa";

/** Cliente Supabase mínimo: devolve as linhas da tabela pedida, sem aplicar filtro. */
function clienteFalso(tabelas: Record<string, unknown[]>) {
  const from = vi.fn((tabela: string) => {
    const resposta = { data: tabelas[tabela] ?? [], error: null };
    const cadeia: Record<string, unknown> = {};
    for (const m of ["select", "eq", "in", "is", "not", "order"]) cadeia[m] = () => cadeia;
    cadeia.then = (ok: (v: unknown) => unknown) => Promise.resolve(resposta).then(ok);
    return cadeia;
  });
  return { from } as never;
}

describe("(6) leitor do gate: só a versão vigente de agente ativo", () => {
  it("ignora versão velha ainda 'published', agente pausado e agente arquivado; devolve a flag", async () => {
    const db = createSupabaseFollowupGateDb(
      clienteFalso({
        ai_agents: [
          { id: "ativo", published_version_id: "v2", paused_at: null, archived_at: null },
          { id: "pausado", published_version_id: "vp", paused_at: "2026-11-11T16:21:00Z", archived_at: null },
          { id: "arquivado", published_version_id: "va", paused_at: null, archived_at: "2026-11-01T00:00:00Z" },
        ],
        ai_agent_versions: [
          { id: "v1", agent_id: "ativo", followup: { enabled: true, flow_pointer_ids: ["velho"] }, followup_envia_no_assistido: false },
          { id: "v2", agent_id: "ativo", followup: { enabled: true, flow_pointer_ids: [POINTER] }, followup_envia_no_assistido: true },
          { id: "vp", agent_id: "pausado", followup: { enabled: true, flow_pointer_ids: [POINTER] }, followup_envia_no_assistido: false },
          { id: "va", agent_id: "arquivado", followup: { enabled: true, flow_pointer_ids: [POINTER] }, followup_envia_no_assistido: false },
        ],
      }),
    );

    const agentes = await db.loadEnabledPublishedFollowupAgents("org");
    expect(agentes).toEqual([{ agentId: "ativo", pointerIds: [POINTER], channelSessionIds: [], enviaNoAssistido: true }]);
  });
});

describe("(5) a varredura de silêncio diante do gate", () => {
  const ALLOWLIST = { permitidoPeloGate: false, bloqueioPorAllowlist: true };
  const OUTRO_VETO = { permitidoPeloGate: false, bloqueioPorAllowlist: false };
  const ABERTO = { permitidoPeloGate: true, bloqueioPorAllowlist: false };

  it("contato barrado só pela allowlist entra SÓ com a flag", () => {
    expect(contatoPassaNoGateDaVarredura(ALLOWLIST, true)).toBe(true);
    expect(contatoPassaNoGateDaVarredura(ALLOWLIST, false)).toBe(false);
  });

  it("outro veto continua barrando, com ou sem a flag; gate aberto passa sempre", () => {
    expect(contatoPassaNoGateDaVarredura(OUTRO_VETO, true)).toBe(false);
    expect(contatoPassaNoGateDaVarredura(OUTRO_VETO, false)).toBe(false);
    expect(contatoPassaNoGateDaVarredura(ABERTO, false)).toBe(true);
  });

  async function varrer(gateDb: FollowupGateDb) {
    const leitura = vi.fn(async (..._args: unknown[]) => [] as string[]);
    const db = new Proxy(
      {
        loadActiveSilencePointers: async () => [
          { id: POINTER, organization_id: "org", active_version_id: "fv", threshold_minutes: 30, segments: [] },
        ],
        loadTriggerNode: async () => ({ id: "gatilho", pedeAgente: true }),
        loadSilentContactIds: leitura,
      } as Record<string, unknown>,
      { get: (alvo, chave: string) => alvo[chave] ?? (async () => []) },
    ) as unknown as SilenceSweepDb;
    await runSilenceSweep({ db, gateDb, clock: () => new Date("2026-11-13T12:00:00Z") });
    return leitura;
  }

  it("o pointer armado por agente COM a flag pede a leitura liberando a allowlist", async () => {
    const leitura = await varrer({
      loadEnabledPublishedFollowupAgents: async () => [{ agentId: "A", pointerIds: [POINTER], channelSessionIds: [], enviaNoAssistido: true }],
    });
    expect(leitura).toHaveBeenCalledTimes(1);
    expect(leitura.mock.calls[0]?.[4]).toEqual({ liberaAllowlist: true });
  });

  it("sem a flag a leitura é a de sempre", async () => {
    const leitura = await varrer({
      loadEnabledPublishedFollowupAgents: async () => [{ agentId: "A", pointerIds: [POINTER], enviaNoAssistido: false }],
    });
    expect(leitura).toHaveBeenCalledTimes(1);
    expect(leitura.mock.calls[0]?.[4]).toEqual({ liberaAllowlist: false });
  });
});
