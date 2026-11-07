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
