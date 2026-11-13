import { setExecutionAgentOperation } from '@/lib/atendimento/fronteira-server';
/**
 * Handler do job `operator_turn` — o papel OPERADOR (spec 16 §3.2).
 *
 * O que mexe no sistema, e que **nunca fala com o lead**. Não é regra de prompt:
 * ele não tem `send_message` no toolset. A separação é por AUSÊNCIA, e é a única
 * forma que não depende de o modelo obedecer.
 *
 * ═══ POR QUE ELE NÃO É CHAMADO PELO CONVERSADOR ═══
 *
 * Porque isso devolveria o problema inteiro. Se o Operador só rodasse quando o
 * Conversador lembrasse de acioná-lo, o turno em que ele "não achasse necessário"
 * seria um lead parado no funil, em silêncio — e silêncio é justamente o modo de
 * falha que ninguém vê. O disparo é do RUNTIME, não do modelo.
 *
 * "Incondicional" era o que este comentário dizia, e era falso em dois pontos que
 * vale medir em vez de prometer: o job é enfileirado DEPOIS de o checkpoint
 * existir, então um turno que morre antes do fechamento não gera Operador naquela
 * tentativa (e quando o job esgota as tentativas, quem fecha o laço é o `job_dead`
 * crítico da fila); e ele só é enfileirado com o PAPEL LIGADO, porque enfileirar
 * com o papel desligado gastava fila e a vaga do lead para escrever uma linha de
 * log. O que não depende de nada é o modelo lembrar — e é isso que importava.
 *
 * ═══ O CURTO-CIRCUITO, e por que ele é fiel em vez de econômico ═══
 *
 * Quando a declaração (spec 16 §5) diz `nada_a_declarar: true`, o Operador NÃO
 * chama modelo: registra "nada a fazer" e encerra. Não é economia disfarçada de
 * desenho — é a distinção do passo 2 valendo a pena. Quem avaliou o turno foi o
 * Conversador, que estava lá; repetir a avaliação com menos contexto para chegar
 * à mesma conclusão é gastar a chave do self-hoster para nada.
 *
 * Mas quando a declaração está AUSENTE (`null`), ele roda. Ausente significa que
 * NINGUÉM avaliou — o fechamento veio incompleto —, e é exatamente aí que um
 * turno pode ter deixado promessa sem dono. Os dois estados que o passo 2 tomou o
 * cuidado de não colapsar decidem, aqui, se uma chamada de modelo acontece.
 */
import { z } from 'zod';
import type pg from 'pg';

import { withFields, type Logger } from '../obs/logger';
import type { JobRow } from '../queue/queue';
import type { InboundTurnDeps } from './inbound-turn';
import { checkpointDoJob } from './inbound-turn';
import { declaracaoDoTurnoSchema, promessasEmAberto, type DeclaracaoDoTurno } from './declaracao';
import { loadPublishedAgentConfigById } from './agent-config';
import { isLeadInHandoff } from './human-handoff';
import { resolveActiveLeadForContact, type LeadCandidate } from '@/lib/leads/active-lead';
import { fatosDaOrganizacao } from './fatos-da-organizacao';
import { falaDoMotor } from './idioma-do-turno';
import { applySaveLeadNote } from './lead-notes';
import { criarEfeitoDasEscrituras, type LeituraDoEfeito } from '@/lib/ai/runtime/efeito-das-escritas';
import { renderAgora } from '@/lib/tempo/agora';
import { insertInboxItem } from '../db/repository';
import { buildMcpTurnTools } from '../edge/crm/mcp-tools';
import { runModelCall } from '../edge/llm/run-model-call';
import { avisarCapacidadesAusentes } from './inbound-turn';
import { maoDoOperador } from './entrega-de-capacidade';
import { catalogEntry } from '@/lib/mcp/tools/catalog';
import { criaRetornoDbPg } from '../../followup/retorno-pg';
import { emitAgentActivityForContact } from '../../leads/agent-activity';
import { copyDaPromessaSemDono } from '../../ai/agent-inbox-copy';
import { type Idioma } from '@/lib/i18n/idiomas';

/**
 * O que o runtime enfileira ao fim do turno do Conversador. Só PONTEIROS: org e
 * contato vêm da row do job (fonte confiável, regra dura nº 1), nunca daqui.
 *
 * `agent_id` viaja porque o Operador precisa saber QUAL agente atendeu para ler a
 * config do papel (`operator_enabled`, `operator_model`) — e resolvê-lo de novo
 * pelo router aqui poderia dar outro agente, já que o roteamento depende do sinal
 * da mensagem, que não existe mais neste ponto.
 */
export const operatorTurnPayloadSchema = z
  .object({
    conversation_id: z.string().uuid(),
    /**
     * Job do turno do Conversador que originou este — correlação no trace.
     * Ausente quando o trigger é `fala_humana`: nesse caminho o Operador é
     * acordado por uma mensagem de saída do humano, não por um job anterior,
     * e o `service_boundary` (a fronteira vigente da conversa) vem pronto no payload.
     */
    origin_job_id: z.string().uuid().optional(),
    agent_id: z.string().uuid().nullable().default(null),
  })
  .passthrough();

/**
 * O system do papel. Fala de OPERAÇÃO com todas as letras — e pode, porque este
 * texto nunca alcança um cliente: este papel não tem canal.
 *
 * É o inverso exato do prompt do Conversador, e a assimetria é o desenho inteiro
 * da spec 16 em duas frases. Lá, vocabulário de sistema é o defeito (30% de
 * vazamento medido); aqui, é o vocabulário de trabalho.
 */
export const SYSTEM_DO_OPERADOR =
  'Você é o operador do sistema. Seu trabalho é deixar o CRM refletindo o que aconteceu na ' +
  'conversa que acabou de ocorrer — mover o lead, registrar, abrir o que precisa ser aberto.\n\n' +
  'VOCÊ NÃO FALA COM O CLIENTE. Você não tem como enviar mensagem, e não deve tentar: quem ' +
  'conversa é outro. Se algo exigir falar com a pessoa, registre e siga.\n\n' +
  'ATENÇÃO: quem conversou só FALA — ele não grava nada no CRM sozinho. Se a promessa dele veio ' +
  'redigida como já concluída ("registrei com o Fulano", "já está com a equipe", "ficou ' +
  'combinado"), isso é o que ele DISSE ao cliente, não prova de que algo foi registrado. O passado ' +
  'na frase não é evidência de ação — trate a promessa como pendente até você mesmo confirmar ou ' +
  'registrar (mover o lead, abrir nota, o que fizer sentido com as ferramentas que você tem).\n\n' +
  'Use apenas o que a conversa sustenta. Não invente avanço, não registre o que ninguém disse. ' +
  'Se não houver nada a fazer, não faça nada — um turno sem ação é uma resposta válida.';

/**
 * O system do papel no idioma da organização (#4260, item 1).
 *
 * O Operador não fala com o cliente, mas o BRIEFING que ele lê é escrito na
 * língua do atendimento — e um system inteiro em português puxava o registro
 * dele para o português. `pt-BR` devolve a constante acima, byte a byte.
 */
export function systemDoOperador(idioma: Idioma = 'pt-BR'): string {
  return falaDoMotor(SYSTEM_DO_OPERADOR, idioma);
}

/**
 * O briefing do turno: o que o Conversador declarou, em linguagem de negócio.
 *
 * `agoraBlock` é o relógio (`renderAgora`), e ele não é enfeite aqui: o
 * Operador é quem EXECUTA a promessa com prazo — o briefing abaixo já ecoa
 * `— até ${p.prazo}` em ISO —, e `crm_schedule_followup` pode estar entregue só
 * a ele (`entrega-de-capacidade.ts`), o que faz dele o único papel do turno com
 * a ferramenta que precisa de data. Cobrar um prazo sem saber que dia é hoje é
 * o mesmo buraco que a abertura do Conversador tinha.
 *
 * Opcional com default vazio de propósito: os chamadores de teste montam o
 * briefing sem relógio, e o que este parâmetro não pode fazer é obrigar quem já
 * chamava a mudar.
 */
export function renderBriefingDoOperador(
  declaracao: DeclaracaoDoTurno | null,
  promessas: ReturnType<typeof promessasEmAberto>,
  agoraBlock = '',
  ids?: { leadId: string | null; contactId: string; conversationId: string },
  contexto?: ContextoDoOperador,
): string {
  // OPS-95 — sem declaração (fala humana, handoff, assistido), o turno leva a
  // conversa e os negócios do contato. Com declaração, nada muda.
  if (declaracao === null && contexto !== undefined) {
    return briefingSemDeclaracao(agoraBlock, ids, contexto);
  }
  // Identificadores REAIS do atendimento. Sem eles o modelo inventava UUIDs
  // zerados (`00000000-…`) em `crm_get_lead`/`crm_get_conversation_history` a
  // cada turno — chamadas inúteis que falhavam ("Lead não encontrado") e
  // gastavam modelo. ATENÇÃO ao par: `lead_id` é o CARD do funil (`crm_leads.id`),
  // não o contato — passar o contato fazia `crm_get_lead` falhar mesmo com o id
  // "real". O Operador não fala com o cliente; expor ids aqui é seguro.
  const idsLinhas =
    ids === undefined
      ? []
      : [
          '',
          `Identificadores deste atendimento: lead_id=${ids.leadId ?? '(sem card)'} · contact_id=${ids.contactId} · conversation_id=${ids.conversationId}.`,
          'Ao usar ferramentas de lead, use o `lead_id` acima (o card do funil) — nunca invente UUID. ' +
            (ids.leadId === null ? 'Não há card para este contato: não chame ferramentas de lead.' : ''),
        ];
  const comAgora = (linhas: string[]): string =>
    (agoraBlock === '' ? linhas : [agoraBlock, '', ...linhas]).concat(idsLinhas).join('\n');
  if (declaracao === null) {
    // Ausente ≠ vazia, de novo — e aqui a diferença vira instrução. Dizer ao
    // modelo "não houve declaração" e pedir que ele olhe o estado é diferente de
    // deixá-lo achar que o turno foi vazio.
    return comAgora([
      'O turno anterior NÃO deixou declaração do que aconteceu (fechamento incompleto).',
      'Verifique o estado do lead e registre o que estiver claramente pendente.',
      'Na dúvida, não faça nada.',
    ]);
  }
  const linhas = ['Foi isto que aconteceu na conversa que acabou:'];
  if (declaracao.intencoes.length > 0) {
    linhas.push('', 'O que a pessoa quer:');
    for (const i of declaracao.intencoes)
      linhas.push(`- ${i.o_que} (na conversa: "${i.evidencia}")`);
  }
  if (promessas.length > 0) {
    linhas.push('', 'O que foi prometido a ela (precisa existir no sistema):');
    for (const p of promessas) {
      linhas.push(`- ${p.o_que}${p.prazo === null ? '' : ` — até ${p.prazo}`}`);
    }
  }
  linhas.push('', 'Deixe o sistema refletindo isso. O que já estiver registrado, não repita.');
  return comAgora(linhas);
}


// ═══ OPS-95 — O TURNO SEM DECLARAÇÃO ════════════════════════════════════════
//
// Fala humana, handoff e assistido não têm turno do Conversador antes do
// Operador: não há declaração. O briefing antigo dizia "fechamento incompleto…
// na dúvida, não faça nada", entregava três ids e, com o contato sem negócio
// aberto, proibia as ferramentas de lead. Medido (José, 13/11/2026): o Operador
// leu e parou. Aqui o turno passa a levar o que ele precisaria buscar sozinho.

/**
 * O ROTEIRO do turno sem declaração — PONTO ÚNICO do texto. É o roteiro B-v3
 * (Prompts · Kanbro, 13/11/2026; revisado pelo QA): usa a conversa e os negócios
 * que o briefing já traz, e o passo 7 é a resposta final, que o código guarda.
 * Colado como veio, com "card" → "negócio" nos passos 3–6 (só a palavra, para
 * um termo só no briefing). Não editar a redação aqui. Decisão de produto (C5): negócio encerrado só é SINALIZADO,
 * nunca movido nem reaberto — e isso não depende só deste texto: ver
 * `travarMovimentoEmEncerrado`.
 */
export const ROTEIRO_SEM_DECLARACAO = `Neste turno ninguém do atendimento automático falou com o cliente: a conversa andou por uma pessoa da equipe, por uma passagem para humano ou por uma resposta revisada. Não há resumo pronto do que aconteceu. Você mesmo precisa ler e decidir.

1. Use a conversa e a lista de negócios do contato que estão acima (etapa, critério e situação de cada um). Considere as mensagens do cliente e as da equipe. Chame a leitura da conversa (crm_get_conversation_history) só se precisar de mensagens mais antigas do que as mostradas.
2. Contato sem nenhum negócio: não liste nem mexa em negócio; só faça o registro do passo 7.
3. Para cada negócio, compare a etapa atual com o que a conversa sustenta hoje.
4. Mova um negócio (crm_move_lead_stage) só quando a conversa mostrar isso com clareza: uma frase do cliente ou da equipe que encaixe na descrição da nova etapa. Não avance por suposição, simpatia ou silêncio.
5. Na dúvida, não mova. Dúvida é: a conversa não deixa claro qual negócio ela trata, duas etapas cabem, ou a mudança depende de algo que ninguém disse.
6. Negócio encerrado (ganho ou perdido): nunca mova nem reabra. Se a conversa mostrar retomada, apenas registre isso como sinal para a equipe. Negócio encerrado sem frase na conversa que sustente o encerramento: não mexa; registre para a equipe conferir.
7. Termine com 1–2 frases: os fatos novos do caso (o que o cliente disse, enviou ou não tem) e o motivo da decisão (o que moveu e por quê, ou por que não moveu). Nunca escreva CPF, número de documento, senha, dado de saúde ou telefone.
Não fale com o cliente.`;

/**
 * Onde vai o registro do passo 7. `crm_update_lead description` SUBSTITUI o
 * texto; o registro é a resposta final do turno, que o código guarda
 * (`guardarRegistroDoOperador`).
 */
const ONDE_REGISTRAR =
  'O registro do passo 7 é a sua resposta final em texto. O sistema guarda esse texto como nota do contato, sem apagar as anteriores. Não grave esse registro na descrição do card (crm_update_lead description substitui o que já estava escrito).';

/** Um negócio do contato, como o briefing o mostra. */
export interface CardDoContato {
  id: string;
  titulo: string | null;
  funil: string | null;
  etapa: string | null;
  /** `crm_stages.description` — o critério da etapa, gravado por organização. */
  etapaDescricao: string | null;
  status: string;
  ultimaAtividade: string | null;
  /** O negócio que a regra do motor (`resolveActiveLeadForContact`) escolhe. */
  ativo: boolean;
}

export interface MensagemDoContexto {
  quem: 'cliente' | 'equipe' | 'ia' | 'automacao';
  texto: string;
  em: string | null;
}

export interface ContextoDoOperador {
  mensagens: MensagemDoContexto[];
  cards: CardDoContato[];
  leadAtivo: string | null;
  /** Por que não há negócio ativo; `null` quando há. */
  semAtivoPorque: 'no_open_lead' | 'ambiguous_open_leads' | null;
}

const CONTEXTO_VAZIO: ContextoDoOperador = {
  mensagens: [],
  cards: [],
  leadAtivo: null,
  semAtivoPorque: 'no_open_lead',
};

/** Teto de negócios listados e de caracteres por mensagem — o briefing não incha. */
const MAX_CARDS_NO_BRIEFING = 20;
const MAX_CHARS_POR_MENSAGEM = 500;

const STATUS_LEGIVEL: Record<string, string> = { open: 'aberto', won: 'ganho', lost: 'perdido' };

function quemFalou(direction: string, sentVia: string | null): MensagemDoContexto['quem'] {
  if (direction === 'inbound') return 'cliente';
  if (sentVia === 'ai') return 'ia';
  if (sentVia === 'automation' || sentVia === 'system') return 'automacao';
  return 'equipe';
}

/**
 * C1 — as últimas mensagens da conversa e TODOS os negócios do contato, com
 * funil, etapa e o critério dela. O negócio ativo sai pela MESMA regra do motor
 * (`resolveActiveLeadForContact`): só aberto, e empate não escolhe.
 *
 * Best-effort, como `cardDoFunil`: falha de leitura vira contexto vazio, com a
 * falha no log — o turno segue com o briefing de quem não sabe nada.
 */
export async function carregarContextoDoOperador(
  pool: Pick<pg.Pool, 'query'>,
  tenantId: string,
  contactId: string,
  conversationId: string,
  limiteDeMensagens: number,
  log: Pick<Logger, 'warn'>,
): Promise<ContextoDoOperador> {
  try {
    const { rows: leads } = await pool.query<
      LeadCandidate & {
        title: string | null;
        funil: string | null;
        etapa: string | null;
        etapa_descricao: string | null;
      }
    >(
      `select l.id, l.organization_id, l.pipeline_id, l.status, l.last_activity_at, l.created_at,
              l.title, p.name as funil, s.name as etapa, s.description as etapa_descricao
         from crm_leads l
         left join crm_stages s on s.id = l.stage_id and s.organization_id = l.organization_id
         left join crm_pipelines p on p.id = l.pipeline_id and p.organization_id = l.organization_id
        where l.organization_id = $1 and l.contact_id = $2
        order by coalesce(l.last_activity_at, l.created_at) desc
        limit ${MAX_CARDS_NO_BRIEFING}`,
      [tenantId, contactId],
    );
    const { rows: msgs } = await pool.query<{
      direction: string;
      sent_via: string | null;
      body: string | null;
      type: string | null;
      sent_at: string | null;
    }>(
      // QA F1: áudio e imagem chegam com `body` vazio e o texto em
      // `media_derived_text` (transcrição/descrição). Sem isto o Operador lia
      // "[audio]" justo onde o cliente decide a etapa.
      `select direction, sent_via, coalesce(nullif(btrim(body), ''), media_derived_text) as body, type, sent_at
         from messages
        where organization_id = $1 and conversation_id = $2
          and direction in ('inbound', 'outbound')
        order by sent_at desc nulls last
        limit $3`,
      [tenantId, conversationId, Math.max(1, Math.min(limiteDeMensagens, 50))],
    );
    const alvo = resolveActiveLeadForContact(leads);
    const leadAtivo = alvo.routed ? alvo.leadId : null;
    return {
      cards: leads.map((l) => ({
        id: l.id,
        titulo: l.title,
        funil: l.funil,
        etapa: l.etapa,
        etapaDescricao: l.etapa_descricao,
        status: l.status,
        ultimaAtividade: l.last_activity_at ?? l.created_at ?? null,
        ativo: l.id === leadAtivo,
      })),
      mensagens: [...msgs].reverse().map((m) => ({
        quem: quemFalou(m.direction, m.sent_via),
        texto: (m.body?.trim() ? m.body.trim() : `[${m.type ?? 'mensagem'}]`).slice(0, MAX_CHARS_POR_MENSAGEM),
        em: m.sent_at,
      })),
      leadAtivo,
      semAtivoPorque: alvo.routed ? null : alvo.reason,
    };
  } catch (err) {
    log.warn('contexto do operador não carregado — o briefing segue sem conversa e sem negócios', {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
    });
    return { ...CONTEXTO_VAZIO };
  }
}

function linhaDoCard(c: CardDoContato): string {
  const partes = [
    `lead_id=${c.id}`,
    c.titulo ? `"${c.titulo}"` : null,
    c.funil ? `funil "${c.funil}"` : null,
    c.etapa ? `etapa "${c.etapa}"${c.etapaDescricao ? ` (critério: ${c.etapaDescricao})` : ''}` : 'sem etapa',
    STATUS_LEGIVEL[c.status] ?? c.status,
    c.ultimaAtividade ? `última atividade ${c.ultimaAtividade}` : null,
  ].filter((x): x is string => x !== null);
  return `- ${partes.join(' · ')}${c.ativo ? '  ← ATIVO' : ''}`;
}

/** C3 — a regra da ambiguidade, dita com a verdade do contato. */
function regraDoNegocio(contexto: ContextoDoOperador): string {
  if (contexto.leadAtivo !== null) {
    return `O negócio ATIVO é o lead_id=${contexto.leadAtivo}: é sobre ele que as ferramentas de lead operam.`;
  }
  if (contexto.cards.length === 0) {
    return 'Este contato não tem negócio no funil: não chame ferramentas de lead.';
  }
  if (contexto.semAtivoPorque === 'ambiguous_open_leads') {
    return 'Há mais de um negócio aberto e o sistema não sabe qual é o desta conversa: só mova se a conversa disser claramente de qual se trata.';
  }
  return 'Nenhum negócio deste contato está aberto.';
}

function briefingSemDeclaracao(
  agoraBlock: string,
  ids: { leadId: string | null; contactId: string; conversationId: string } | undefined,
  contexto: ContextoDoOperador,
): string {
  const linhas: string[] = [];
  if (agoraBlock !== '') linhas.push(agoraBlock, '');
  linhas.push('Você foi acionado para organizar o CRM deste contato. Não houve resumo do atendimento: use a conversa e os negócios abaixo.');
  linhas.push('', 'Conversa (mensagens mais recentes por último):');
  if (contexto.mensagens.length === 0) linhas.push('(sem mensagens)');
  for (const m of contexto.mensagens) linhas.push(`[${m.quem}] ${m.texto}`);
  linhas.push('', `Negócios deste contato (${contexto.cards.length}):`);
  if (contexto.cards.length === 0) linhas.push('(nenhum)');
  for (const c of contexto.cards) linhas.push(linhaDoCard(c));
  linhas.push('', regraDoNegocio(contexto));
  if (ids !== undefined) {
    linhas.push(
      '',
      `Identificadores deste atendimento: lead_id=${contexto.leadAtivo ?? '(sem negócio ativo)'} · contact_id=${ids.contactId} · conversation_id=${ids.conversationId}.`,
      'Use os lead_id listados acima — nunca invente UUID.',
    );
  }
  linhas.push('', ROTEIRO_SEM_DECLARACAO.trim(), '', ONDE_REGISTRAR);
  return linhas.join('\n');
}

/**
 * C4 — o desfecho a partir do que o modelo CHAMOU. "agiu" só com escrita (a
 * categoria vem do catálogo; fora dele conta como escrita, para não esconder
 * ação); só leitura = `so_leu`; nada = `nada_a_fazer`.
 */
export function classificarDesfecho(
  ferramentas: readonly string[],
  /** Chamadas que a trava do negócio encerrado recusou: chamadas, não feitas. */
  movimentosRecusados = 0,
  /**
   * QA C4: o coletor de efeito da ponte (`criarEfeitoDasEscrituras`) — a MESMA
   * fonte que o turno do Conversador usa. Escrita que FALHOU não é ação. Sem
   * coletor, toda escrita chamada conta (comportamento anterior).
   */
  efeitos?: { desfechoDe(ferramenta: string): LeituraDoEfeito },
): DesfechoDoOperador {
  if (ferramentas.length === 0) return { tipo: 'nada_a_fazer', porque: 'modelo_nao_chamou_ferramenta' };
  const chamadasDeEscrita = ferramentas.filter((n) => catalogEntry(n)?.category !== 'read');
  // O coletor guarda por NOME (monotônico: se uma chamada produziu efeito, a
  // ferramenta produziu). Todas as chamadas de uma ferramenta que só falhou
  // são falhas.
  const escritasFalhadas = chamadasDeEscrita.filter((n) => efeitos?.desfechoDe(n) === 'falhou').length;
  const escritas = Math.max(0, chamadasDeEscrita.length - escritasFalhadas - movimentosRecusados);
  if (escritas === 0) {
    return {
      tipo: 'so_leu',
      porque:
        movimentosRecusados > 0 ? 'escrita_recusada' : escritasFalhadas > 0 ? 'escrita_falhou' : 'so_leitura',
      ferramentas: ferramentas.length,
    };
  }
  return {
    tipo: 'agiu',
    ferramentas: ferramentas.length,
    escritas,
    ...(escritasFalhadas > 0 ? { escritasFalhadas } : {}),
  };
}

// ─── C5 — a trava: o Operador não move negócio encerrado ────────────────────

type FerramentaComExecute = { execute?: (input: unknown, opcoes: unknown) => unknown };

/**
 * Decisão de produto (Felipe, 13/11/2026): o Operador NUNCA move nem reabre
 * negócio ganho ou perdido; só sinaliza. O roteiro diz isso, mas texto é
 * pedido — aqui é regra: `crm_move_lead_stage`, `crm_update_lead` e
 * `crm_retomar_lead` em negócio encerrado não chegam a rodar, e o modelo recebe
 * o porquê. Vale para todo turno do Operador.
 *
 * Falha FECHADA: status que não deu para ler também recusa. Cada recusa entra
 * em `recusas` (o `lead_id`), para o desfecho não contar como ação.
 */
/** As ferramentas do Operador que mexem num negócio pelo `lead_id`, e o que cada uma faria. */
const QUE_MEXEM_NO_NEGOCIO: Record<string, string> = {
  crm_move_lead_stage: 'mover',
  crm_update_lead: 'alterar',
  crm_retomar_lead: 'reabrir (como negócio novo)',
};

export function travarMovimentoEmEncerrado<T extends Record<string, unknown>>(
  tools: T,
  pool: Pick<pg.Pool, 'query'>,
  tenantId: string,
  recusas: string[],
): T {
  const recusar = (leadId: string, code: string, message: string) => {
    recusas.push(leadId);
    return { isError: true, error: { code, message } };
  };
  const travadas: Record<string, unknown> = {};
  for (const [nome, verbo] of Object.entries(QUE_MEXEM_NO_NEGOCIO)) {
    const ferramenta = tools[nome] as FerramentaComExecute | undefined;
    if (ferramenta?.execute === undefined) continue;
    const original = ferramenta.execute.bind(ferramenta);
    travadas[nome] = {
      ...ferramenta,
      execute: async (input: unknown, opcoes: unknown) => {
        const leadId = String((input as { lead_id?: unknown } | null)?.lead_id ?? '');
        let status: string | undefined;
        try {
          const { rows } = await pool.query<{ status: string }>(
            'select status from crm_leads where organization_id = $1 and id = $2',
            [tenantId, leadId],
          );
          status = rows[0]?.status;
        } catch {
          return recusar(
            leadId,
            'status_nao_conferido',
            `Não foi possível conferir se este negócio está aberto. Não tente ${verbo}; registre o que viu para a equipe.`,
          );
        }
        if (status === 'won' || status === 'lost') {
          return recusar(
            leadId,
            'negocio_encerrado',
            `Este negócio está encerrado (ganho ou perdido). O Operador não pode ${verbo} negócio encerrado: registre na sua resposta final o que a conversa mostrou, para a equipe decidir.`,
          );
        }
        return original(input, opcoes);
      },
    };
  }
  return { ...tools, ...travadas };
}

// ─── F2 — o registro do Operador acumula ────────────────────────────────────

const HEADLINE_DO_REGISTRO = 'Registro do Operador';
/** Teto do corpo de uma nota (`saveLeadNoteInputSchema`) e de uma entrada. */
const MAX_CORPO_DO_REGISTRO = 4000;
const MAX_ENTRADA_DO_REGISTRO = 1200;

/** A decisão do turno, em palavras, para o cabeçalho do registro. */
export function decisaoDoRegistro(desfecho: DesfechoDoOperador): string {
  if (desfecho.tipo === 'agiu') return 'mexeu no CRM';
  if (desfecho.tipo === 'so_leu' && desfecho.porque === 'escrita_recusada') return 'negócio encerrado: só sinalizou';
  return 'não mudou nada';
}

/** Com mais de um negócio, a entrada começa pelo negócio de que trata. */
export function entradaDoRegistro(contexto: ContextoDoOperador, texto: string): string {
  if (contexto.cards.length <= 1) return texto;
  const ativo = contexto.cards.find((c) => c.id === contexto.leadAtivo);
  if (ativo !== undefined) return `lead_id=${ativo.id}, etapa "${ativo.etapa ?? 'sem etapa'}": ${texto}`;
  const porque = contexto.semAtivoPorque === 'ambiguous_open_leads' ? 'mais de um aberto' : 'nenhum aberto';
  return `${contexto.cards.length} negócios, ${porque}: ${texto}`;
}

/**
 * A entrada nova vai para o FIM, com data; as anteriores ficam. No teto do
 * corpo, quem sai é a entrada mais antiga — nunca a nova.
 */
export function acrescentarAoRegistro(anterior: string | null, data: string, texto: string): string {
  const entradas = anterior === null || anterior.trim() === '' ? [] : anterior.split(/\n(?=\[\d{4}-\d{2}-\d{2}\] )/);
  entradas.push(`[${data}] ${texto.trim().slice(0, MAX_ENTRADA_DO_REGISTRO)}`);
  while (entradas.length > 1 && entradas.join('\n').length > MAX_CORPO_DO_REGISTRO) entradas.shift();
  return entradas.join('\n');
}

/**
 * QA R3 — o roteiro proíbe copiar CPF e telefone, mas texto é pedido. Antes de
 * gravar, o código mascara:
 * - CPF formatado (###.###.###-##) → [CPF];
 * - 11 dígitos seguidos (CPF ou celular com DDD) → [CPF/telefone];
 * - telefone: 8 a 13 dígitos com espaço, hífen, parênteses ou +55 → [telefone].
 * Ponto não é separador de telefone, para valor ("R$ 1.500,00") e data ficarem.
 * Número colado a letra ou hífen (como um UUID) não é tocado.
 * Não cobre RG, CNH, senha nem saúde: esses ficam a cargo do roteiro.
 */
export function mascararDadosSensiveis(texto: string): string {
  return texto
    .replace(/(?<![\w.-])\d{3}\.\d{3}\.\d{3}-\d{2}(?![\w-])/g, '[CPF]')
    .replace(/(?<![\w.-])\d{11}(?![\w.-])/g, '[CPF/telefone]')
    .replace(/(?<![\w.(-])\+?\(?\d[\d ()-]{6,}\d(?![\w.-])/g, (trecho) => {
      const digitos = trecho.replace(/\D/g, '').length;
      return digitos >= 8 && digitos <= 13 && /[ ()+-]/.test(trecho) ? '[telefone]' : trecho;
    });
}

/**
 * Guarda o registro do turno (fatos novos + motivo) numa nota do contato
 * (`lead_notes`): aparece no painel do Inbox e no índice de memória do
 * Conversador. É UMA nota só, mantida aqui — a nova versão carrega as entradas
 * anteriores e troca a antiga na mesma transação (`supersedes`), para o
 * registro não comer o orçamento do índice, que o Conversador também usa.
 *
 * Best-effort: falha ou índice cheio não derruba o turno; o porquê volta para
 * o desfecho.
 */
export async function guardarRegistroDoOperador(
  pool: Pick<pg.Pool, 'query'>,
  entrada: { tenantId: string; contactId: string; texto: string; data: string; decisao: string },
  cfg: { budgetTokens: number },
  log: Pick<Logger, 'warn'>,
): Promise<{ guardado: true; noteId: string } | { guardado: false; porque: string }> {
  if (entrada.texto.trim() === '') return { guardado: false, porque: 'sem_texto' };
  try {
    const { rows } = await pool.query<{ id: string; body: string }>(
      `select id, body from lead_notes
        where organization_id = $1 and contact_id = $2 and left(headline, ${HEADLINE_DO_REGISTRO.length}) = $3
        order by created_at desc limit 1`,
      [entrada.tenantId, entrada.contactId, HEADLINE_DO_REGISTRO],
    );
    const antiga = rows[0];
    const r = await applySaveLeadNote(
      pool as never,
      { tenantId: entrada.tenantId, leadId: entrada.contactId },
      cfg,
      {
        headline: `${HEADLINE_DO_REGISTRO} · ${entrada.data} · ${entrada.decisao}`,
        body: acrescentarAoRegistro(antiga?.body ?? null, entrada.data, mascararDadosSensiveis(entrada.texto)),
        ...(antiga !== undefined ? { supersedes: [antiga.id] } : {}),
      },
    );
    if (r.ok) return { guardado: true, noteId: r.noteId };
    log.warn('registro do operador não guardado', { porque: r.error.code });
    return { guardado: false, porque: r.error.code };
  } catch (err) {
    log.warn('registro do operador não guardado', {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
    });
    return { guardado: false, porque: 'falha_de_escrita' };
  }
}

/**
 * O CARD do funil (`crm_leads.id`) do contato — que NÃO é o `contact_id`. As
 * ferramentas de lead do Operador operam sobre o card; sem este id o modelo
 * inventava UUIDs zerados e `crm_get_lead`/`crm_update_lead` falhavam.
 *
 * Qual card é a MESMA regra do resto do motor (`resolveActiveLeadForContact`):
 * o negócio ABERTO; ambíguo ou nenhum = `null`, e o briefing diz para não chamar
 * ferramenta de lead. "O mais recente" apontaria para um negócio perdido/ganho.
 *
 * Best-effort: falha de leitura vira `null` — mas registrada, não engolida.
 */
export async function cardDoFunil(
  pool: Pick<pg.Pool, 'query'>,
  tenantId: string,
  contactId: string,
  log: Pick<Logger, 'warn'>,
): Promise<string | null> {
  try {
    const { rows } = await pool.query<LeadCandidate>(
      `select l.id, l.organization_id, l.pipeline_id, l.status,
              l.last_activity_at, l.created_at
         from crm_leads l
        where l.organization_id = $1 and l.contact_id = $2`,
      [tenantId, contactId],
    );
    const alvo = resolveActiveLeadForContact(rows);
    return alvo.routed ? alvo.leadId : null;
  } catch (err) {
    log.warn('card do funil não resolvido — o briefing do operador segue sem lead_id', {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
    });
    return null;
  }
}

/** O que o Operador decidiu neste turno — vai a `event_log` e, quando muda o que
 *  alguém faria a seguir, à timeline do lead. */
export type DesfechoDoOperador =
  | { tipo: 'nada_a_fazer'; porque: 'declaracao_vazia' | 'modelo_nao_chamou_ferramenta' }
  | { tipo: 'pulado'; porque: 'papel_desligado' | 'sem_agente' | 'handoff_humano' }
  | { tipo: 'so_leu'; porque: 'so_leitura' | 'escrita_recusada' | 'escrita_falhou'; ferramentas: number }
  | { tipo: 'agiu'; ferramentas: number; escritas?: number; escritasFalhadas?: number };

/**
 * Os NOMES das ferramentas que o turno chamou. Só os nomes: argumento carrega o
 * que o cliente disse, e isso não entra em registro nenhum.
 *
 * ⚠️ Lê `steps`, NUNCA `result.toolCalls`. No AI SDK o `toolCalls` do topo é o do
 * ÚLTIMO passo; um turno que chamou ferramenta no passo 1 e encerrou no 2
 * contaria ZERO — e zero, aqui, vira "ninguém assumiu a promessa", que é
 * exatamente o alarme falso que este conserto existe para matar.
 */
export function nomesDasFerramentasChamadas(
  saida: {
    result: { steps: ReadonlyArray<{ toolCalls?: ReadonlyArray<{ toolName?: string }> }> };
  } | null,
): string[] {
  if (saida === null) return [];
  return saida.result.steps.flatMap((s) =>
    (s.toolCalls ?? []).map((c) => String(c.toolName ?? 'desconhecida')),
  );
}

/** Quem ficou responsável pela promessa que o Conversador declarou. */
export type DonoDaPromessa =
  | { assumida: true; por: 'ferramenta_do_operador' | 'retorno_agendado' | 'caso_aberto' }
  | {
      assumida: false;
      porque: 'operador_sem_ferramentas' | 'operador_nao_agiu' | 'operador_nao_rodou';
    };

/**
 * A APURAÇÃO — pura, testável sem banco, sem modelo e sem fila, como
 * `decidirSeRoda`.
 *
 * Ela existe porque o aviso da Central afirmava não-cumprimento sem nunca medir
 * nada: disparava pela CONTAGEM de promessas declaradas, que é um fato sobre o
 * Conversador, não sobre o Operador. Aqui se apura o que o sistema realmente
 * consegue saber — se **alguém ficou responsável** —, e é só isso que o texto
 * pode afirmar. Se a promessa foi CUMPRIDA, ninguém aqui sabe: agendar um
 * retorno não é cumprir.
 *
 * A precedência é o desenho, não detalhe de implementação:
 *
 * - ferramenta chamada NESTE turno vence retorno pré-existente, porque foi este
 *   turno que agiu;
 * - CASO aberto esperando uma pessoa também é dono: o Conversador pediu ajuda à
 *   equipe ("dejame confirmar con el equipo") e a pergunta já está na Central,
 *   com resumo e bloqueio. Acusar "ninguém ficou responsável" ali é falso — e
 *   foi medido em produção: o caso aberto às 02:42 e, às 02:59, o aviso de
 *   promessa sem dono para a MESMA pergunta;
 * - `operador_sem_ferramentas` vence `operador_nao_agiu` mesmo com o papel
 *   ligado, porque a AÇÃO que cabe ao dono do negócio é outra — marcar
 *   capacidades na tela, não decidir sobre este cliente.
 */
export function apuraDonoDaPromessa(input: {
  ferramentasChamadas: readonly string[];
  temRetornoVivo: boolean;
  /** Há caso da conversa esperando uma pessoa (`agent_cases`). */
  temCasoAberto?: boolean;
  operadorRodou: boolean;
  operadorTemFerramentas: boolean;
}): DonoDaPromessa {
  if (input.ferramentasChamadas.length > 0)
    return { assumida: true, por: 'ferramenta_do_operador' };
  if (input.temRetornoVivo) return { assumida: true, por: 'retorno_agendado' };
  if (input.temCasoAberto) return { assumida: true, por: 'caso_aberto' };
  if (!input.operadorRodou) return { assumida: false, porque: 'operador_nao_rodou' };
  if (!input.operadorTemFerramentas) return { assumida: false, porque: 'operador_sem_ferramentas' };
  return { assumida: false, porque: 'operador_nao_agiu' };
}

/**
 * Lê a declaração do último checkpoint do lead.
 *
 * `null` tem DOIS significados aqui e eles não se confundem: o turno que me
 * originou não fechou (não há checkpoint com aquele `job_id`) ou o checkpoint
 * existe e não trouxe declaração (o modelo não declarou). Os dois levam o
 * Operador a RODAR, não a pular — nos dois casos ninguém avaliou o turno, que é a
 * condição em que ele mais importa.
 *
 * A leitura é pela CHAVE DO TURNO, não pelo mais recente do lead: ver
 * `checkpointDoJob`. Ler o mais recente fazia o Operador N agir sobre a
 * declaração N+1 quando uma mensagem nova chegava no meio do fechamento.
 */
export async function lerDeclaracaoDoTurno(
  db: pg.Pool,
  tenantId: string,
  leadId: string,
  /**
   * O job do turno do Conversador que originou este. Obrigatório para turnos
   * normais (inbound/followup); `null` quando o trigger é `fala_humana` — nesse
   * caminho não há job anterior e o checkpoint não existe, então retornamos
   * `declaracao: null` diretamente (mesmo resultado que `checkpointDoJob` devolveria).
   */
  originJobId: string | null,
): Promise<{ declaracao: DeclaracaoDoTurno | null; houveCheckpoint: boolean }> {
  if (originJobId === null) return { declaracao: null, houveCheckpoint: false };
  const checkpoint = await checkpointDoJob(db, tenantId, leadId, originJobId);
  if (checkpoint === null) return { declaracao: null, houveCheckpoint: false };
  if (checkpoint.declaracao === null) return { declaracao: null, houveCheckpoint: true };
  // O jsonb do banco não é confiável por vir do banco: foi escrito por um modelo.
  // Shape quebrado é tratado como "não declarou" — a direção segura, porque leva
  // o Operador a rodar em vez de pular.
  const parsed = declaracaoDoTurnoSchema.safeParse(checkpoint.declaracao);
  return { declaracao: parsed.success ? parsed.data : null, houveCheckpoint: true };
}

/**
 * A decisão de RODAR OU NÃO, isolada em função pura para ser testável sem banco,
 * sem modelo e sem fila. É a regra que decide se a chave do self-hoster é gasta.
 */
export function decidirSeRoda(input: {
  papelLigado: boolean;
  declaracao: DeclaracaoDoTurno | null;
}):
  // A união é DISCRIMINADA na origem em vez de `desfecho?: DesfechoDoOperador`:
  // com o opcional, quem lê precisa de `?.` e o compilador aceita ler `porque`
  // de um desfecho que não o tem. Aqui, `roda: false` GARANTE um desfecho de
  // não-execução, e `roda: true` garante que não há desfecho a inspecionar.
  | { roda: true }
  | { roda: false; desfecho: Extract<DesfechoDoOperador, { tipo: 'nada_a_fazer' | 'pulado' }> } {
  if (!input.papelLigado) {
    return { roda: false, desfecho: { tipo: 'pulado', porque: 'papel_desligado' } };
  }
  // Declarou explicitamente que não havia nada: quem avaliou estava lá, com o
  // contexto inteiro. Repetir a avaliação com menos contexto é gastar por nada.
  if (input.declaracao !== null && input.declaracao.nada_a_declarar) {
    return { roda: false, desfecho: { tipo: 'nada_a_fazer', porque: 'declaracao_vazia' } };
  }
  return { roda: true };
}

export function createOperatorTurnHandler(deps: InboundTurnDeps) {
  return async function handleOperatorTurn(
    job: JobRow,
    pool: pg.Pool,
    ctx: { workerId: string },
  ): Promise<void> {
    const tenantId = job.organization_id;
    const leadId = job.contact_id;
    if (leadId === null) {
      throw new Error('operator_turn sem contact_id — o CHECK da fila deveria impedir');
    }
    const payload = operatorTurnPayloadSchema.parse(job.payload);
    // Normaliza undefined → null para uso uniforme nos call sites.
    // `fala_humana` não tem job anterior; os demais triggers sempre enviam o campo.
    const originJobId: string | null = payload.origin_job_id ?? null;
    const log = withFields(deps.log, {
      job_id: job.id,
      tenant_id: tenantId,
      lead_id: leadId,
      origin_job_id: originJobId,
    });

    // Um humano assumiu ENTRE o turno do Conversador e este job. O Operador é
    // enfileirado no fim daquele turno e roda depois — inclusive depois de um
    // handoff pedido NO MEIO dele (a tool `request_human_handoff`) ou pelo botão
    // "assumir eu" da tela. Escrever no CRM aqui seria a IA operando por cima da
    // pessoa que assumiu, e handoff não se revoga pelo agente.
    //
    // A guarda é AQUI, na EXECUÇÃO, e não no enfileiramento: o estado nasce
    // durante o turno anterior e pode mudar depois dele, então só o instante da
    // execução lê o estado que vale. Era o único dos quatro handlers de turno sem
    // ela — `inbound-turn` e `followup-turn` a têm, e o formato aqui é o deles
    // (registrar o motivo e sair). Persistir o desfecho de cada caminho é
    // trabalho separado, e vale para os quatro do mesmo jeito.
    //
    // EXCEÇÃO — a chave `organizar_com_atendimento_humano` do agente. Ligada, o Operador
    // ORGANIZA o card mesmo com atendimento humano (etapa, tags, campos: só as ferramentas
    // dele, nunca `send_message`), mas continua SEM apurar promessa e SEM abrir aviso na
    // Central — quem assumiu está com a conversa aberta na frente. Desligada (o padrão), nada
    // muda: o lead em atendimento humano segue pulado, como antes da chave.
    const emAtendimentoHumano = await isLeadInHandoff(pool, tenantId, leadId, {
      conversationId: payload.conversation_id,
    });
    const organizaComHumano =
      emAtendimentoHumano &&
      payload.agent_id !== null &&
      (await loadPublishedAgentConfigById(pool, tenantId, payload.agent_id))?.organizarComAtendimentoHumano === true;
    if (emAtendimentoHumano && !organizaComHumano) {
      // Único caminho que sai SEM apurar promessa, e é deliberado: quem assumiu
      // está com a conversa aberta na frente. Abrir um item de Central para uma
      // pessoa que já está olhando é o alarme redundante que ensina a ignorar os
      // outros. O desfecho vai a registro do mesmo jeito.
      await registrarDesfecho(
        pool,
        {
          tenantId,
          leadId,
          jobId: job.id,
          originJobId: originJobId,
          conversationId: payload.conversation_id,
          agentId: payload.agent_id,
          desfecho: { tipo: 'pulado', porque: 'handoff_humano' },
          promessasDeclaradas: 0,
          dono: null,
          ferramentasChamadas: [],
          houveCheckpoint: null,
        },
        log,
      );
      return;
    }

    if (organizaComHumano) {
      log.info('operador segue em lead com atendimento humano (chave ligada: só organiza o CRM; sem apurar promessa nem abrir aviso)');
    }

    // A DECLARAÇÃO É LIDA ANTES DA CONFIG, e a ordem é o conserto.
    //
    // Ela sai de `lead_checkpoints` e não depende de agente publicado nenhum: o
    // fechamento do turno grava a declaração com ou sem agente. Lendo depois, o
    // caminho `sem_agente` — que é o estado de uma instalação FRESCA, antes de
    // alguém publicar o primeiro agente — saía antes de apurar qualquer coisa, e
    // uma promessa feita ali não gerava rede nenhuma. Primeira impressão é onde
    // um lead perdido custa o cliente inteiro.
    const { declaracao, houveCheckpoint } = await lerDeclaracaoDoTurno(
      pool,
      tenantId,
      leadId,
      originJobId,
    );
    const promessas = promessasEmAberto(declaracao);

    const agentConfig =
      payload.agent_id === null
        ? null
        : await loadPublishedAgentConfigById(pool, tenantId, payload.agent_id);
    if (agentConfig === null) {
      // Sem agente publicado não há config de papel para ler. Não é erro: é o
      // turno que rodou no genérico. Mas a promessa continua tendo de ter dono.
      await registrarDesfecho(
        pool,
        {
          tenantId,
          leadId,
          jobId: job.id,
          originJobId: originJobId,
          conversationId: payload.conversation_id,
          agentId: payload.agent_id,
          desfecho: { tipo: 'pulado', porque: 'sem_agente' },
          promessasDeclaradas: promessas.length,
          dono: organizaComHumano ? null : await apurarComRetorno(pool, tenantId, leadId, promessas.length, {
            ferramentasChamadas: [],
            operadorRodou: false,
            operadorTemFerramentas: false,
            conversationId: payload.conversation_id,
          }),
          ferramentasChamadas: [],
          houveCheckpoint,
        },
        log,
      );
      return;
    }

    // Modo assistido NÃO barra o Operador; só a pausa barra. O que o assistido
    // garante é na MÃO: `maoDoOperador` tira dela, no assistido, toda ferramenta
    // que faz algo sair (`saiSemAprovacao`) — mesmo que esteja em `operator_tool_ids`.
    if (agentConfig.pausedAt) return;
    if (agentConfig.operationRevision)
      setExecutionAgentOperation({
        organizationId: tenantId,
        agentId: agentConfig.agentId,
        versionId: agentConfig.versionId,
        revision: agentConfig.operationRevision,
        // Sem isto a guarda exigia `automatic` em toda ferramenta, leitura
        // inclusive, e o Operador morria com `service_boundary_stale` em agente
        // assistido (OPS-95, Talita e José, 13/11/2026).
        exigeModoAutomatico: false,
      });
    const decisao = decidirSeRoda({ papelLigado: agentConfig.operatorEnabled, declaracao });

    if (!decisao.roda) {
      // "Nada a fazer" é DECISÃO REGISTRADA, não silêncio (invariante 4 do
      // sistema vivo). Um turno em que o Operador não agiu e ninguém soube é
      // indistinguível de um turno em que ele falhou.
      await registrarDesfecho(
        pool,
        {
          tenantId,
          leadId,
          jobId: job.id,
          originJobId: originJobId,
          conversationId: payload.conversation_id,
          agentId: payload.agent_id,
          desfecho: decisao.desfecho,
          promessasDeclaradas: promessas.length,
          dono: organizaComHumano ? null : await apurarComRetorno(pool, tenantId, leadId, promessas.length, {
            ferramentasChamadas: [],
            operadorRodou: false,
            operadorTemFerramentas: agentConfig.operatorToolIds.length > 0,
            conversationId: payload.conversation_id,
          }),
          ferramentasChamadas: [],
          houveCheckpoint,
        },
        log,
      );
      return;
    }

    // A MÃO do papel: só as ferramentas DELE (`operator_tool_ids`), nunca as do
    // Conversador. `send_message` não está aqui e não pode estar — é assim que
    // "nunca fala com o lead" deixa de ser instrução de prompt e vira ausência.
    //
    // Sem ferramenta configurada o papel ainda tem valor e ainda roda: ele
    // registra a promessa em aberto. Chamar o modelo para descobrir que ele não
    // tem mão nenhuma seria gastar a chave do self-hoster para nada.
    let mcp: Awaited<ReturnType<typeof buildMcpTurnTools>> = null;
    const efeitosDoTurno = criarEfeitoDasEscrituras();
    const mao = maoDoOperador(agentConfig);
    if (mao.toolIds.length > 0) {
      try {
        mcp = await buildMcpTurnTools(
          deps.crmCfg,
          {
            organizationId: tenantId,
            jobId: job.id,
            contactId: leadId,
            conversationId: payload.conversation_id,
          },
          // A ponte lê `toolIds`; o papel guarda a lista dele em
          // `operatorToolIds`. A troca acontece AQUI, num ponto só, para que
          // nenhum caminho do Operador alcance a lista do Conversador por
          // engano — que seria dar a ele a mão do outro. E sem o que é
          // `FORA_DO_OPERADOR` (a proposta nascia na primeira mensagem).
          mao,
          log,
          // No assistido, remota só entra se MONTOU como leitura: a marca no id
          // sozinha não basta para dizer que nada sai.
          // QA C4: o mesmo coletor de efeito do turno do Conversador — é a ponte
          // que sabe se a escrita rodou ou falhou.
          { readOnly: false, remotasSoLeitura: mao.operationMode === 'assisted', efeitos: efeitosDoTurno },
        );
      } catch (err) {
        // Mesma doutrina do turno do Conversador: capacidade que não montou não
        // derruba o job, mas também não morre no log de um contêiner que
        // ninguém abre — o aviso vai para a Central.
        const detalhe = (err instanceof Error ? err.message : String(err)).slice(0, 200);
        log.error('capacidades do operador não montadas — o papel segue sem elas', {
          error: detalhe,
        });
        await avisarCapacidadesAusentes(pool, tenantId, payload.conversation_id, detalhe, log);
      }
    }

    log.info('operador rodou', {
      promessas: promessas.length,
      intencoes: declaracao?.intencoes.length ?? 0,
      declaracao_ausente: declaracao === null,
      houve_checkpoint: houveCheckpoint,
      model: agentConfig.operatorModel ?? agentConfig.model,
      tools: mcp?.toolIds ?? [],
    });

    // O RETORNO É CAPTURADO. Descartá-lo era a raiz de dois defeitos ao mesmo
    // tempo: o desfecho não tinha o que persistir (virou log.info) e o aviso
    // precisou de um proxy — a contagem de promessas DECLARADAS, que é um fato
    // sobre o Conversador, não sobre o Operador.
    // OPS-95: sem declaração, o turno carrega a conversa e os negócios do contato
    // (o negócio ativo sai da mesma regra); com declaração, segue o card de sempre.
    const contexto =
      mcp !== null && declaracao === null
        ? await carregarContextoDoOperador(
            pool,
            tenantId,
            leadId,
            payload.conversation_id,
            agentConfig.historyMessageWindow,
            log,
          )
        : undefined;
    const leadCardId =
      mcp === null ? null : contexto !== undefined ? contexto.leadAtivo : await cardDoFunil(pool, tenantId, leadId, log);

    // Fuso e idioma da organização numa leitura só (#4260, item 1): o system e o
    // briefing do papel saem na língua do atendimento, sem consulta nova.
    const { fuso: fusoDoOperador, idioma: idiomaDoOperador } = await fatosDaOrganizacao(pool, tenantId, log);

    const agora = deps.clock?.() ?? new Date();
    const movimentosRecusados: string[] = [];
    let saida: Awaited<ReturnType<typeof runModelCall>> | null = null;
    try {
      if (mcp !== null) {
        saida = await runModelCall(
          pool,
          deps.llmCfg,
          {
            tenantId,
            leadId,
            jobId: job.id,
            // Atribuição de custo própria: sem isto o gasto do Operador entraria
            // como se fosse conversa, e "quanto custa ligar o papel?" — a
            // pergunta que o dono do negócio vai fazer — não teria resposta.
            purpose: 'operator_turn',
            system: systemDoOperador(idiomaDoOperador),
            messages: [
              {
                role: 'user',
                content: renderBriefingDoOperador(
                  declaracao,
                  promessas,
                  renderAgora(agora, fusoDoOperador),
                  { leadId: leadCardId, contactId: leadId, conversationId: payload.conversation_id },
                  contexto,
                ),
              },
            ],
            tools: travarMovimentoEmEncerrado(mcp.tools, pool, tenantId, movimentosRecusados),
            maxSteps: agentConfig.maxSteps,
            // O modelo E o provider/credencial, sempre juntos — a regra do PR
            // #151 (`aux-model-args.ts`). Este era o último call site que
            // mandava só a string: com o Operador publicado em OpenAI e a org
            // em Anthropic, o id ia para o endpoint errado e o papel morria.
            //
            // E `operatorModel` vazio significa "a mesma que conversa" — é o
            // que a tela escreve no campo (`PainelDoOperador.tsx`: "A mesma
            // que conversa (…)"). Sem o `??`, vazio caía no `default_model` da
            // organização: o controle mostrava uma promessa e entregava outra.
            model: agentConfig.operatorModel ?? agentConfig.model,
            llmOverride: {
              provider: agentConfig.provider,
              credentialId: agentConfig.credentialId,
            },
          },
          { ...(deps.registry !== undefined ? { registry: deps.registry } : {}), log },
        );
      }
    } finally {
      await mcp?.cleanup();
    }

    const ferramentasChamadas = nomesDasFerramentasChamadas(saida);
    const desfecho = classificarDesfecho(ferramentasChamadas, movimentosRecusados.length, efeitosDoTurno);
    // F2: no turno sem declaração, a resposta final É o registro (passo 7 do roteiro).
    const registro =
      contexto !== undefined && saida !== null
        ? await guardarRegistroDoOperador(
            pool,
            {
              tenantId,
              contactId: leadId,
              texto: String(saida.result.text ?? '').trim() === '' ? '' : entradaDoRegistro(contexto, String(saida.result.text)),
              decisao: decisaoDoRegistro(desfecho),
              data: new Intl.DateTimeFormat('en-CA', { timeZone: fusoDoOperador }).format(agora),
            },
            { budgetTokens: deps.knobs?.notesIndexMaxTokens ?? 500 },
            log,
          )
        : null;
    await registrarDesfecho(
      pool,
      {
        tenantId,
        leadId,
        jobId: job.id,
        originJobId: originJobId,
        conversationId: payload.conversation_id,
        agentId: payload.agent_id,
        desfecho,
        promessasDeclaradas: promessas.length,
        dono: organizaComHumano ? null : await apurarComRetorno(pool, tenantId, leadId, promessas.length, {
          ferramentasChamadas,
          operadorRodou: true,
          operadorTemFerramentas: agentConfig.operatorToolIds.length > 0,
          conversationId: payload.conversation_id,
        }),
        ferramentasChamadas,
        houveCheckpoint,
        leadAtivo: leadCardId,
        cardsDoContato: contexto?.cards.length ?? null,
        movimentosRecusados: movimentosRecusados.length,
        escritasFalhadas:
          desfecho.tipo === 'agiu'
            ? (desfecho.escritasFalhadas ?? 0)
            : desfecho.tipo === 'so_leu' && desfecho.porque === 'escrita_falhou'
              ? ferramentasChamadas.filter((n) => efeitosDoTurno.desfechoDe(n) === 'falhou').length
              : 0,
        registro: registro === null ? null : registro.guardado ? registro.noteId : registro.porque,
      },
      log,
    );
    void ctx;
  };
}

/**
 * A apuração, com a consulta de retorno vivo feita só quando ela decide algo.
 *
 * Sem promessa declarada não há dono a apurar, e a query não acontece — o papel
 * roda a cada turno e a maioria não promete nada.
 *
 * `buscaRetornoVivo` é REUSADO de `lib/followup/retorno-pg.ts` em vez de um SQL
 * novo aqui: é a mesma regra que decide se o lead tem retorno em voo no Radar de
 * Risco. Duas queries para a mesma pergunta viram, com o tempo, duas respostas.
 */
/**
 * EXPORTADA so para o teste alcancar a FIACAO. A regra (`apuraDonoDaPromessa`)
 * ja tinha rede; o fio que a liga ao `buscaRetornoVivo` nao tinha — medido:
 * trocar `retorno !== null` por `false` deixava a suite INTEIRA verde (3516
 * casos, exit 0), e o comportamento restaurado era exatamente o que este PR diz
 * ter matado: a Central acusando quem acabou de agendar o retorno.
 */
export async function apurarComRetorno(
  pool: pg.Pool,
  tenantId: string,
  leadId: string,
  promessasDeclaradas: number,
  entrada: {
    ferramentasChamadas: readonly string[];
    operadorRodou: boolean;
    operadorTemFerramentas: boolean;
    /** A conversa do turno — é por ela que o caso aberto se acha. */
    conversationId: string;
  },
  /**
   * Costura só para o teste alcançar o FIO. Produção nunca passa este argumento.
   * Mock de módulo não serve aqui: o grafo já está carregado quando o caso roda,
   * e o `criaRetornoDbPg` real acaba chamado com um pool falso — medido,
   * `db.query is not a function`.
   */
  buscaRetorno: (t: string, l: string) => Promise<unknown> = (t, l) =>
    criaRetornoDbPg(pool).buscaRetornoVivo(t, l),
  /** Mesma costura, para o caso aberto. */
  buscaCaso: (t: string, c: string) => Promise<boolean> = (t, c) => temCasoAbertoPg(pool, t, c),
): Promise<DonoDaPromessa | null> {
  if (promessasDeclaradas === 0) return null;
  const { conversationId, ...resto } = entrada;
  const retorno = await buscaRetorno(tenantId, leadId);
  // Só pergunta pelo caso quando ele decide algo: com retorno vivo, já há dono.
  const temCasoAberto = retorno === null ? await buscaCaso(tenantId, conversationId) : false;
  return apuraDonoDaPromessa({ ...resto, temRetornoVivo: retorno !== null, temCasoAberto });
}

/**
 * O idioma da organização — ninguém está logado quando o motor escreve. Nunca
 * lança: idioma é enfeite perto do aviso, e um `select` que falhe não pode
 * impedi-lo de nascer (mesma regra do aviso de passagem, `human-handoff.ts`).
 */
async function idiomaDaOrganizacao(pool: pg.Pool, tenantId: string): Promise<Idioma> {
  try {
    return (await fatosDaOrganizacao(pool, tenantId)).idioma;
  } catch {
    return 'pt-BR';
  }
}

/**
 * Há caso desta conversa esperando uma pessoa? `awaiting_human` e `escalated`
 * são os estados em que a pergunta está com a equipe; `awaiting_lead` já voltou
 * para o cliente, e resolvido/cancelado não é dono de nada.
 *
 * Falha de leitura responde `false`: na dúvida o aviso sai, que é o erro barato
 * — calar uma promessa sem dono é o caro.
 */
async function temCasoAbertoPg(pool: pg.Pool, tenantId: string, conversationId: string): Promise<boolean> {
  try {
    const { rowCount } = await pool.query(
      `select 1 from agent_cases
        where organization_id = $1 and conversation_id = $2
          and status in ('awaiting_human', 'escalated')
        limit 1`,
      [tenantId, conversationId],
    );
    return (rowCount ?? 0) > 0;
  } catch {
    return false;
  }
}

/**
 * O desfecho do turno do Operador vira registro — e, quando muda o que alguém
 * faria a seguir, vira linha na timeline e item na Central.
 *
 * ═══ A REGRA DE EMISSÃO, E A JUSTIFICATIVA DE CADA LINHA ═══
 *
 * **`event_log`, SEMPRE.** É o que mata o `return` mudo: um turno em que o papel
 * não agiu e ninguém soube é indistinguível de um em que ele falhou. É também o
 * que torna CONTÁVEIS as três medidas que a spec 16 §7 promete — taxa de ação
 * por turno, promessas declaradas × assumidas, e turnos em que ele quis agir e
 * não pôde. Sem uma linha por execução, nenhuma delas tem denominador.
 * `status='done'` explícito porque a linha é REGISTRO, não item de trabalho: o
 * drain só processa `event_type` com handler, e sem o `done` ela ficaria
 * `pending` para sempre fingindo backlog.
 *
 * **Timeline, só quando há promessa SEM dono.** É a disciplina do
 * `diffCheckpoint`: entra o que muda o que alguém faria a seguir, não o relato do
 * turno. Quando o Operador AGE, as ferramentas dele já emitem as atividades delas
 * (`stage_changed`, `followup_scheduled`); uma segunda linha dizendo "o Operador
 * trabalhou" é exatamente o ruído que enterra a linha que importa.
 *
 * **Central, mesmo critério, MENOS o handoff.** A Central é para o que ninguém
 * está olhando.
 *
 * Tudo best-effort: o registro não derruba o job que ele descreve. Mas o
 * silêncio também não serve — log de worker em VPS não é superfície de nada, e
 * este produto é instalado por quem nunca vai abrir um contêiner.
 */
export async function registrarDesfecho(
  pool: pg.Pool,
  entrada: {
    tenantId: string;
    leadId: string;
    jobId: string;
    originJobId: string | null;
    conversationId: string;
    agentId: string | null;
    desfecho: DesfechoDoOperador;
    promessasDeclaradas: number;
    dono: DonoDaPromessa | null;
    ferramentasChamadas: readonly string[];
    houveCheckpoint: boolean | null;
    /** OPS-95: o negócio que o turno tratou como ativo (o `lead_id` do briefing). */
    leadAtivo?: string | null;
    /** OPS-95: quantos negócios o contato tem (só no turno sem declaração). */
    cardsDoContato?: number | null;
    /** C5: quantos movimentos a trava do negócio encerrado recusou. */
    movimentosRecusados?: number;
    /** QA C4: escritas que a ponte registrou como falhas. */
    escritasFalhadas?: number;
    /** F2: id da nota do registro, ou o porquê de não ter sido guardado. */
    registro?: string | null;
  },
  log: {
    info: (msg: string, fields?: Record<string, unknown>) => void;
    warn: (msg: string, fields?: Record<string, unknown>) => void;
  },
): Promise<void> {
  const { desfecho, dono } = entrada;
  const semDono = dono !== null && !dono.assumida;

  log.info('operador — desfecho do turno', {
    desfecho: desfecho.tipo,
    porque: 'porque' in desfecho ? desfecho.porque : null,
    promessas: entrada.promessasDeclaradas,
    promessa_assumida_por: dono?.assumida === true ? dono.por : null,
    promessa_sem_dono_porque: semDono && dono !== null && !dono.assumida ? dono.porque : null,
    ferramentas: entrada.ferramentasChamadas,
  });

  try {
    await pool.query(
      `insert into event_log (organization_id, event_type, entity_kind, entity_id, status, payload)
       values ($1, 'agent.operator_turn', 'contact', $2, 'done', $3::jsonb)`,
      [
        entrada.tenantId,
        entrada.leadId,
        // Contagens e nomes de ferramenta. NUNCA o texto da promessa: ele é o que
        // o cliente disse, e já vive em `lead_checkpoints`.
        JSON.stringify({
          desfecho: desfecho.tipo,
          porque: 'porque' in desfecho ? desfecho.porque : null,
          // QUAL agente. Sem esta chave a medida do papel só existe agregada por
          // organização, e o painel que a mostra vive na página de UM agente —
          // apontando ação de configuração para o agente errado (invariante 7:
          // o sinal de retorno precisa ter a dimensão do atuador).
          agent_id: entrada.agentId,
          ferramentas_chamadas: entrada.ferramentasChamadas,
          promessas_declaradas: entrada.promessasDeclaradas,
          promessa_assumida_por: dono?.assumida === true ? dono.por : null,
          promessa_sem_dono_porque: dono !== null && !dono.assumida ? dono.porque : null,
          houve_checkpoint: entrada.houveCheckpoint,
          origin_job_id: entrada.originJobId,
          lead_ativo: entrada.leadAtivo ?? null,
          cards_do_contato: entrada.cardsDoContato ?? null,
          movimentos_recusados: entrada.movimentosRecusados ?? 0,
          escritas_falhadas: entrada.escritasFalhadas ?? 0,
          registro_do_operador: entrada.registro ?? null,
        }),
      ],
    );
  } catch (err) {
    log.warn('desfecho do operador não foi registrado', {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
    });
  }

  if (!semDono || dono === null || dono.assumida) return;

  const texto = copyDaPromessaSemDono(
    entrada.promessasDeclaradas,
    dono.porque,
    await idiomaDaOrganizacao(pool, entrada.tenantId),
  );

  try {
    await emitAgentActivityForContact({
      pool,
      organizationId: entrada.tenantId,
      contactId: entrada.leadId,
      type: 'promise_unowned',
      sourceModule: 'agent-operador',
      sourceId: entrada.jobId,
      ...(entrada.agentId !== null ? { agentId: entrada.agentId } : {}),
      reason: texto.title,
      payload: { promessas: entrada.promessasDeclaradas, porque: dono.porque },
    });
  } catch (err) {
    log.warn('linha de promessa sem responsável não foi emitida', {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
    });
  }

  if ('porque' in desfecho && desfecho.porque === 'handoff_humano') return;

  try {
    await insertInboxItem(
      pool,
      entrada.tenantId,
      {
        kind: 'promise_unfulfilled',
        severity: 'warn',
        title: texto.title,
        body: texto.body,
        refKind: 'conversation',
        refId: entrada.conversationId,
      },
      // Por conversa, não por organização: dedupar este kind org-wide engoliria a
      // promessa de OUTRO cliente, que é perder sinal em vez de sobrar ruído.
      'kind_e_ref',
    );
  } catch (err) {
    log.warn('aviso de promessa sem responsável não foi gravado', {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
    });
  }
}
