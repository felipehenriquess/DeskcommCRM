/**
 * K4 (F3) — condição do QA: o envio humano pelo Inbox acorda o Operador, medido pelo
 * HANDLER REAL (`sendMessageHandler`) com o dublê compartilhado, não pelo helper isolado.
 *
 * Quem acorda: ator `user` (a equipe, pela tela) e token enviando em nome de uma pessoa
 * (`onBehalfOf`). Quem NÃO acorda: automação (`webhook_source`: lembrete, follow-up,
 * campanha, aviso fora do horário) e agente de IA (`ai_agent`).
 *
 * Mockado: a leitura da config do agente e o enfileirador (a fronteira do Postgres).
 * O resto — handler, gates, helper de decisão — é o código de produção.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sendMessageHandler } from "@/app/api/v1/messages/_handler";
import type { HandlerCtx } from "@/lib/api/handlers/types";
import { loadConversationAgentConfig } from "@/lib/agent-engine/agent/agent-config";
import { enfileirarOperadorPelaFalaHumana } from "@/lib/agent-engine/agent/operador-com-espera";
import { deriveActor } from "@/lib/mcp/auth";
import type { SendMessageInput } from "@/lib/schemas";
import { criarDubleDoHandler } from "@/tests/helpers/duble-do-handler";

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ storage: { from: () => ({ createSignedUrl: vi.fn() }) } }),
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => {}) }));
vi.mock("@/lib/agent-engine/db/request-pool", () => ({ getRequestPool: () => ({}) }));
vi.mock("@/lib/agent-engine/agent/agent-config", () => ({
  loadConversationAgentConfig: vi.fn(async () => null),
}));
vi.mock("@/lib/agent-engine/agent/operador-com-espera", () => ({
  enfileirarOperadorPelaFalaHumana: vi.fn(async () => ({ enfileirado: true, deduped: false })),
}));

const ORG = "11111111-1111-4111-8111-111111111111";
const CONV = "22222222-2222-4222-8222-222222222222";
const CONTACT = "33333333-3333-4333-8333-333333333333";
const SESSION = "44444444-4444-4444-8444-444444444444";
const USER = "55555555-5555-4555-8555-555555555555";
const TOKEN_ID = "77777777-7777-4777-8777-777777777777";
const BARE = "3EB0ABCDEF0123456789";
const AGORA = new Date("2026-11-16T15:00:00.000Z");

const CHAVE_LIGADA = { agentId: "agent-1", operatorEnabled: true, organizarComAtendimentoHumano: true };

const ctxTela: HandlerCtx = {
  organization_id: ORG,
  actor: { type: "user", id: USER },
  requestId: "req-k4-f3-tela",
};
const ctxEmNomeDe: HandlerCtx = {
  organization_id: ORG,
  actor: deriveActor(["mcp:write", "messages:on_behalf"], TOKEN_ID),
  onBehalfOf: { userId: USER, userName: "Fulano", tokenName: "ERP Externo" },
  requestId: "req-k4-f3-em-nome-de",
};
const ctxAutomacao: HandlerCtx = {
  organization_id: ORG,
  actor: { type: "webhook_source", id: "regra-lembrete-1" },
  requestId: "req-k4-f3-automacao",
};
const ctxAgente: HandlerCtx = {
  organization_id: ORG,
  actor: deriveActor(["actor:ai_agent", "mcp:write"], TOKEN_ID),
  requestId: "req-k4-f3-agente",
};

const input = {
  conversation_id: CONV,
  type: "text",
  body: "Boa tarde! Segue o retorno do seu caso.",
} as SendMessageInput;
const inputEmNomeDe = { ...input, on_behalf_of_user_id: USER } as SendMessageInput;

/** Conversa WAHA por QR, com contato, como no teste de referência. */
function conversa() {
  return {
    id: CONV,
    organization_id: ORG,
    contact_id: CONTACT,
    channel_session_id: SESSION,
    is_group: false,
    group_chat_id: null,
    bot_silenced_until: null,
    provider_conversation_id: null,
    last_inbound_at: new Date(AGORA.getTime() - 3 * 3_600_000).toISOString(),
    contacts: { phone_number: "+553****8888", wa_identity: null, wa_lid: null, is_blocked: false },
    channel_sessions: {
      provider: "waha",
      waha_session_name: "default",
      status: "WORKING",
      archived_at: null,
      metadata: {},
    },
  };
}

function wahaRespondendo() {
  vi.stubEnv("WAHA_API_BASE_URL", "http://localhost:3030");
  vi.stubEnv("WAHA_API_KEY", "test-key");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ id: { id: BARE } }), { status: 200 })),
  );
}

/** O enfileirador é chamado pelo helper, que roda depois do envio (fire-and-forget). */
async function esperarSeChamar(): Promise<void> {
  await vi.waitFor(() => expect(enfileirarOperadorPelaFalaHumana).toHaveBeenCalledTimes(1));
}
/** Para o caso negativo: dá tempo para o helper rodar, se fosse rodar, e então confere. */
async function esperarUmTempoEConfirmarNao(): Promise<void> {
  await new Promise((r) => setTimeout(r, 30));
  expect(enfileirarOperadorPelaFalaHumana).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.useFakeTimers({ now: AGORA, toFake: ["Date"] });
  wahaRespondendo();
  vi.mocked(enfileirarOperadorPelaFalaHumana).mockClear();
  vi.mocked(loadConversationAgentConfig).mockReset();
  vi.mocked(loadConversationAgentConfig).mockResolvedValue(CHAVE_LIGADA as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("K4 F3 — o handler real acorda o Operador só para escrita de pessoa", () => {
  it("(1) ator user (a equipe, pela tela), com as chaves: enfileira com contato, conversa e messageId", async () => {
    const duble = criarDubleDoHandler({ conversation: conversa() });
    const msg = await sendMessageHandler(duble.supabase, ctxTela, input);
    await esperarSeChamar();
    expect(enfileirarOperadorPelaFalaHumana).toHaveBeenCalledWith(
      expect.anything(),
      ORG,
      expect.objectContaining({ contactId: CONTACT, conversationId: CONV, messageId: msg.id, agentId: "agent-1" }),
    );
  });

  it("(2) token enviando em nome de uma pessoa (onBehalfOf), com as chaves: enfileira", async () => {
    const duble = criarDubleDoHandler({ conversation: conversa() });
    const msg = await sendMessageHandler(duble.supabase, ctxEmNomeDe, inputEmNomeDe);
    await esperarSeChamar();
    expect(enfileirarOperadorPelaFalaHumana).toHaveBeenCalledWith(
      expect.anything(),
      ORG,
      expect.objectContaining({ contactId: CONTACT, conversationId: CONV, messageId: msg.id }),
    );
  });

  it("(3) automação (webhook_source: lembrete, follow-up, campanha, aviso fora do horário): NÃO enfileira", async () => {
    const duble = criarDubleDoHandler({ conversation: conversa() });
    await sendMessageHandler(duble.supabase, ctxAutomacao, input);
    await esperarUmTempoEConfirmarNao();
  });

  it("(4) agente de IA como ator: NÃO enfileira", async () => {
    const duble = criarDubleDoHandler({ conversation: conversa() });
    await sendMessageHandler(duble.supabase, ctxAgente, input);
    await esperarUmTempoEConfirmarNao();
  });
});
