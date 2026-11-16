/**
 * K4 (F3): a equipe responde pela tela do Inbox → o Operador do agente da conversa acorda.
 *
 * Só para quem escreve como PESSOA: ator `user` (sessão do navegador, o Composer) ou token
 * enviando em nome de uma pessoa (`onBehalfOf`). Automação, integração e agente não entram:
 * a mensagem deles não é uma pessoa atendendo. SÓ com a chave `organizarComAtendimentoHumano`
 * e `operatorEnabled` do agente da conversa; sem elas, nada muda. A espera de 60 s vem de
 * `enfileirarOperadorPelaFalaHumana`. O Operador não tem `send_message`: isto NUNCA envia
 * mensagem ao cliente. Nunca lança: falhar aqui não pode derrubar o envio.
 */
import { loadConversationAgentConfig } from "@/lib/agent-engine/agent/agent-config";
import { enfileirarOperadorPelaFalaHumana } from "@/lib/agent-engine/agent/operador-com-espera";
import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { logger } from "@/lib/logger";

export async function enfileirarOperadorAposEnvioHumano(entrada: {
  organizationId: string;
  channelSessionId: string;
  contactId: string | null;
  conversationId: string;
  messageId: string;
  ator: { type: string };
  emNomeDeUmaPessoa: boolean;
}): Promise<void> {
  const escritaPorPessoa = entrada.ator.type === "user" || entrada.emNomeDeUmaPessoa;
  if (!escritaPorPessoa || entrada.contactId === null) return;
  try {
    const pool = getRequestPool();
    const agentConfig = await loadConversationAgentConfig(
      pool,
      entrada.organizationId,
      entrada.conversationId,
      entrada.channelSessionId,
    );
    if (
      agentConfig === null ||
      !agentConfig.operatorEnabled ||
      agentConfig.organizarComAtendimentoHumano !== true
    )
      return;
    await enfileirarOperadorPelaFalaHumana(pool, entrada.organizationId, {
      contactId: entrada.contactId,
      conversationId: entrada.conversationId,
      messageId: entrada.messageId,
      agentId: agentConfig.agentId,
    });
  } catch (err) {
    logger.warn("messages.send: operador não enfileirado (o envio segue)", {
      organization_id: entrada.organizationId,
      conversation_id: entrada.conversationId,
      erro: err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160),
    });
  }
}
