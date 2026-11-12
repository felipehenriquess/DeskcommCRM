/**
 * ENFILEIRAR O OPERADOR NO ATENDIMENTO HUMANO — com a espera de 60 s.
 *
 * Quando uma pessoa atende (handoff) ou responde pelo celular e o agente tem a chave
 * `organizar_com_atendimento_humano` ligada, cada mensagem acordaria um turno do Operador.
 * Numa conversa viva isso é uma rajada de turnos lendo o mesmo histórico. A regra, a
 * MESMA nos dois caminhos (o inbound do cliente e a fala `fromMe` do celular):
 *
 *   - já existe `operator_turn` pendente para o contato → NÃO enfileira (a mensagem
 *     entra de carona: o turno lê o histórico inteiro quando rodar);
 *   - senão, enfileira com `runAfter` = agora + 60 s.
 *
 * Um módulo só: duas cópias desta pergunta divergem na primeira vez que alguém mexer numa.
 * Quem chama decide ANTES se a chave está ligada; aqui só mora a espera.
 */
import { assertCurrentServiceBoundary, type ServiceBoundary } from '@/lib/atendimento/fronteira';
import { readCurrentServiceBoundary } from '@/lib/atendimento/fronteira-server';
import type { Queryable } from '../queue/queue';
import { enqueueJob } from '../queue/queue';

export const ESPERA_DO_OPERADOR_NO_ATENDIMENTO_HUMANO_MS = 60_000;

export async function enfileirarOperadorComEspera(
  db: Queryable,
  organizationId: string,
  entrada: {
    contactId: string;
    sourceEventId: string;
    payload: Record<string, unknown>;
  },
): Promise<{ enfileirado: boolean; deduped: boolean }> {
  const { rows } = await db.query(
    "select 1 from job_queue where organization_id = $1 and contact_id = $2 and kind = 'operator_turn' and status = 'pending' limit 1",
    [organizationId, entrada.contactId],
  );
  if (rows.length > 0) return { enfileirado: false, deduped: false };
  const { deduped } = await enqueueJob(db, organizationId, {
    kind: 'operator_turn',
    leadId: entrada.contactId,
    sourceEventId: entrada.sourceEventId,
    runAfter: new Date(Date.now() + ESPERA_DO_OPERADOR_NO_ATENDIMENTO_HUMANO_MS),
    payload: entrada.payload,
  });
  return { enfileirado: true, deduped };
}

/**
 * A fala HUMANA de saída (`fromMe`, não-eco, pelo celular) acorda o Operador.
 * Quem chama já conferiu a chave `organizar_com_atendimento_humano`.
 *
 * A fronteira do atendimento vai PRONTA no payload (`service_boundary`), lida da
 * conversa agora. Não há job anterior para `origin_job_id`, e a fala é OUTBOUND:
 * só a recebida ganha `messages.service_revision`, então `inbound_message_id`
 * também deixaria `fn_job_service_boundary` sem fronteira — e o worker cancelaria
 * 100% dos turnos com `service_boundary_stale` (produção, 08–11/11/2026).
 * Conversa encerrada, demanda fechada ou sem fronteira: não enfileira; é a mesma
 * régua que o worker aplicaria (`assertCurrentServiceBoundary`).
 */
export async function enfileirarOperadorPelaFalaHumana(
  db: Queryable,
  organizationId: string,
  entrada: { contactId: string; conversationId: string; messageId: string; agentId: string | null },
): Promise<{ enfileirado: boolean; deduped: boolean }> {
  const atual = await readCurrentServiceBoundary(db, organizationId, entrada.conversationId);
  if (!atual || atual.contact_id !== entrada.contactId) return { enfileirado: false, deduped: false };
  const fronteira: ServiceBoundary = {
    organization_id: atual.organization_id,
    contact_id: atual.contact_id,
    conversation_id: atual.conversation_id,
    service_revision: atual.service_revision,
    demanda_id: atual.demanda_id,
    demanda_revision: atual.demanda_revision,
  };
  try {
    assertCurrentServiceBoundary(fronteira, atual);
  } catch {
    return { enfileirado: false, deduped: false };
  }
  return enfileirarOperadorComEspera(db, organizationId, {
    contactId: entrada.contactId,
    sourceEventId: entrada.messageId,
    payload: {
      conversation_id: entrada.conversationId,
      agent_id: entrada.agentId,
      trigger: 'fala_humana',
      service_boundary: fronteira,
    },
  });
}
