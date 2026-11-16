import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * K4 (F3): a equipe responde pelo Inbox → o Operador do agente da conversa acorda.
 * Só para quem ESCREVE como pessoa (ator `user`, ou token em nome de uma pessoa).
 * Automação, integração e agente NÃO acordam o Operador por este caminho.
 * Mocks: o Postgres real fica na invariante; aqui a decisão e a chamada.
 */
vi.mock("@/lib/agent-engine/db/request-pool", () => ({ getRequestPool: () => ({}) }));
vi.mock("@/lib/agent-engine/agent/agent-config", () => ({
  loadConversationAgentConfig: vi.fn(async () => null),
}));
vi.mock("@/lib/agent-engine/agent/operador-com-espera", () => ({
  enfileirarOperadorPelaFalaHumana: vi.fn(async () => ({ enfileirado: true, deduped: false })),
}));

import { loadConversationAgentConfig } from "@/lib/agent-engine/agent/agent-config";
import { enfileirarOperadorPelaFalaHumana } from "@/lib/agent-engine/agent/operador-com-espera";
import { enfileirarOperadorAposEnvioHumano } from "./enfileirar-operador-envio-humano";

const CHAVE_LIGADA = { agentId: "agent-1", operatorEnabled: true, organizarComAtendimentoHumano: true };
const BASE = {
  organizationId: "org-1",
  channelSessionId: "sess-1",
  contactId: "contact-1",
  conversationId: "conv-1",
  messageId: "msg-1",
};

describe("envio humano pelo Inbox acorda o Operador (K4, F3)", () => {
  beforeEach(() => {
    vi.mocked(enfileirarOperadorPelaFalaHumana).mockClear();
    vi.mocked(loadConversationAgentConfig).mockReset();
    vi.mocked(loadConversationAgentConfig).mockResolvedValue(null as never);
  });

  it("ator user (a equipe, pela tela), com a chave ligada: enfileira o Operador", async () => {
    vi.mocked(loadConversationAgentConfig).mockResolvedValue(CHAVE_LIGADA as never);
    await enfileirarOperadorAposEnvioHumano({ ...BASE, ator: { type: "user" }, emNomeDeUmaPessoa: false });
    expect(enfileirarOperadorPelaFalaHumana).toHaveBeenCalledTimes(1);
    expect(enfileirarOperadorPelaFalaHumana).toHaveBeenCalledWith(
      expect.anything(),
      "org-1",
      expect.objectContaining({ contactId: "contact-1", conversationId: "conv-1", messageId: "msg-1", agentId: "agent-1" }),
    );
  });

  it("ator user com a chave desligada: não enfileira", async () => {
    vi.mocked(loadConversationAgentConfig).mockResolvedValue({
      ...CHAVE_LIGADA,
      organizarComAtendimentoHumano: false,
    } as never);
    await enfileirarOperadorAposEnvioHumano({ ...BASE, ator: { type: "user" }, emNomeDeUmaPessoa: false });
    expect(enfileirarOperadorPelaFalaHumana).not.toHaveBeenCalled();
  });

  it("agente sem o papel do Operador ligado (operatorEnabled=false), mesmo com a chave: não enfileira", async () => {
    vi.mocked(loadConversationAgentConfig).mockResolvedValue({
      ...CHAVE_LIGADA,
      operatorEnabled: false,
    } as never);
    await enfileirarOperadorAposEnvioHumano({ ...BASE, ator: { type: "user" }, emNomeDeUmaPessoa: false });
    expect(enfileirarOperadorPelaFalaHumana).not.toHaveBeenCalled();
  });

  it("token de automação/integração (sem pessoa em nome): não enfileira, mesmo com a chave ligada", async () => {
    vi.mocked(loadConversationAgentConfig).mockResolvedValue(CHAVE_LIGADA as never);
    await enfileirarOperadorAposEnvioHumano({ ...BASE, ator: { type: "api_token" }, emNomeDeUmaPessoa: false });
    expect(enfileirarOperadorPelaFalaHumana).not.toHaveBeenCalled();
  });

  it("agente de IA como ator: não enfileira", async () => {
    vi.mocked(loadConversationAgentConfig).mockResolvedValue(CHAVE_LIGADA as never);
    await enfileirarOperadorAposEnvioHumano({ ...BASE, ator: { type: "ai_agent" }, emNomeDeUmaPessoa: false });
    expect(enfileirarOperadorPelaFalaHumana).not.toHaveBeenCalled();
  });

  it("token enviando em nome de uma pessoa (on_behalf_of): enfileira", async () => {
    vi.mocked(loadConversationAgentConfig).mockResolvedValue(CHAVE_LIGADA as never);
    await enfileirarOperadorAposEnvioHumano({ ...BASE, ator: { type: "api_token" }, emNomeDeUmaPessoa: true });
    expect(enfileirarOperadorPelaFalaHumana).toHaveBeenCalledTimes(1);
  });

  it("conversa sem contato: não enfileira (o Operador é por contato)", async () => {
    vi.mocked(loadConversationAgentConfig).mockResolvedValue(CHAVE_LIGADA as never);
    await enfileirarOperadorAposEnvioHumano({ ...BASE, contactId: null, ator: { type: "user" }, emNomeDeUmaPessoa: false });
    expect(enfileirarOperadorPelaFalaHumana).not.toHaveBeenCalled();
  });

  it("falha ao enfileirar não derruba o envio: resolve sem lançar", async () => {
    vi.mocked(loadConversationAgentConfig).mockRejectedValue(new Error("banco fora"));
    await expect(
      enfileirarOperadorAposEnvioHumano({ ...BASE, ator: { type: "user" }, emNomeDeUmaPessoa: false }),
    ).resolves.toBeUndefined();
  });
});
