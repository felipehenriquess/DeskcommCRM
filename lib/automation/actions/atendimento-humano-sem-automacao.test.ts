/**
 * AS DUAS AÇÕES DE ENVIO RESPEITAM O ATENDENTE HUMANO QUANDO A IA MOVE O CARD.
 *
 * `checarAtendimentoHumano` (guarda-do-contato.ts) é testada sozinha; este arquivo prova a
 * FIAÇÃO: `send_whatsapp_message` e `send_ai_message` a chamam antes de qualquer efeito.
 * Sem isto, apagar a chamada de uma das duas deixaria a suíte verde com a guarda órfã.
 *
 * Como se mede "antes de qualquer efeito": o primeiro passo depois das guardas de cada ação
 * é um spy (`assertAgendaEffectSupabase` no WhatsApp, `decidirPreGoLiveDoCanalViaSupabase` na
 * ação de IA). Com atendimento humano ele NÃO é chamado; no controle positivo (ninguém
 * atendendo) ele É — sem o controle, uma ação que sempre saísse cedo satisfaria o arquivo.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ActionCtx } from "@/lib/automation/types";

const primeiroPassoDoWhatsapp = vi.fn();
const primeiroPassoDaIa = vi.fn();
const sendMessageHandler = vi.fn();

vi.mock("@/lib/agenda/efeito", () => ({
  assertAgendaEffectSupabase: (...a: unknown[]) => primeiroPassoDoWhatsapp(...a),
}));
vi.mock("@/lib/ai/elegibilidade/consulta-pre-go-live", () => ({
  decidirPreGoLiveDoCanalViaSupabase: (...a: unknown[]) => primeiroPassoDaIa(...a),
}));
vi.mock("@/lib/agent-engine/db/request-pool", () => ({ getRequestPool: () => ({}) }));
vi.mock("@/app/api/v1/messages/_handler", () => ({ sendMessageHandler: (...a: unknown[]) => sendMessageHandler(...a) }));
vi.mock("@/lib/automation/throttle", () => ({
  espacarEnvio: vi.fn(async () => undefined),
  checkDailyLimit: vi.fn(async () => ({ allowed: true })),
}));
vi.mock("@/lib/automation/start-conversation", () => ({ ensureConversation: vi.fn() }));
vi.mock("@/lib/agent-engine/agent/abordagem-de-formulario", () => ({ gerarAbordagemDeFormulario: vi.fn() }));

import { getAction } from "@/lib/automation/actions";
import "@/lib/automation/actions/send-whatsapp";
import "@/lib/automation/actions/send-ai-message";

const ORG = "11111111-1111-4111-8111-111111111111";
const CANAL = "22222222-2222-4222-8222-222222222222";

/** Admin falso: `contacts` devolve o estado de atendimento; `conversations` nunca está silenciada. */
function admin(emAtendimento: boolean) {
  const from = (tabela: string) => {
    const q: Record<string, unknown> = {};
    for (const m of ["select", "eq", "gt", "not", "limit", "is", "in", "order"]) q[m] = () => q;
    q.maybeSingle = async () => ({
      data: tabela === "contacts" ? { force_human: emAtendimento, ai_opt_out: false } : null,
      error: null,
    });
    q.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve);
    return q;
  };
  return { from } as unknown as ActionCtx["admin"];
}

function ctx(emAtendimento: boolean, metadata: Record<string, unknown>): ActionCtx {
  return {
    admin: admin(emAtendimento),
    organizationId: ORG,
    ruleId: "regra-1",
    ruleName: "Etapa nova → avisar o cliente",
    event: { id: "evento-1", event_type: "lead.stage_changed", metadata } as unknown as ActionCtx["event"],
    requestId: "req-1",
    context: { contact: { id: "contato-1", phone_number: "+5511999998888" } },
  };
}

const POR_IA = { actor_type: "ai_agent", actor_id: "run-1" };
const POR_PESSOA = { actor_type: "user" };

const CONFIG_WHATSAPP = { channel_session_id: CANAL, template: "Seu pedido avançou." };
const CONFIG_IA = { channel_session_id: CANAL, agent_id: "agente-1", instruction: "Avise que o pedido avançou." };

beforeEach(() => {
  vi.clearAllMocks();
  // o primeiro passo depois das guardas interrompe a ação: o que importa é se ele foi alcançado
  primeiroPassoDoWhatsapp.mockRejectedValue(new Error("alcancou_o_primeiro_passo"));
  primeiroPassoDaIa.mockRejectedValue(new Error("alcancou_o_primeiro_passo"));
});

describe.each([
  ["send_whatsapp_message", CONFIG_WHATSAPP, primeiroPassoDoWhatsapp],
  ["send_ai_message", CONFIG_IA, primeiroPassoDaIa],
] as const)("%s", (tipo, config, primeiroPasso) => {
  const executar = (c: ActionCtx) => getAction(tipo)!.execute(c, config as Record<string, unknown>);

  it("CONTROLE — IA moveu o card e NINGUÉM atende: a ação segue além das guardas", async () => {
    await executar(ctx(false, POR_IA)).catch(() => undefined);
    expect(primeiroPasso, "a ação nem chegou ao primeiro passo: o controle não mede nada").toHaveBeenCalled();
  });

  it("IA moveu o card e uma pessoa ATENDE: skipped/atendimento_humano, sem efeito nenhum", async () => {
    const r = await executar(ctx(true, POR_IA));
    expect(r).toEqual({ type: tipo, status: "skipped", detail: { reason: "atendimento_humano" } });
    expect(primeiroPasso).not.toHaveBeenCalled();
    expect(sendMessageHandler).not.toHaveBeenCalled();
  });

  it("uma PESSOA moveu o card (mesmo com atendimento humano): a automação segue como sempre", async () => {
    await executar(ctx(true, POR_PESSOA)).catch(() => undefined);
    expect(primeiroPasso).toHaveBeenCalled();
  });
});
