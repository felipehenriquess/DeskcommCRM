import { ocultarProvaMetaNaResposta } from "@/lib/leads/prova-meta-lead-submitted";
import type { BoardData } from "@/lib/kanban/types";
import type { Lead } from "@/lib/types/leads";

/**
 * O QUADRO ATUALIZA O CARD QUE MUDOU, NÃO O FUNIL (OPS-203, K3).
 *
 * Funções PURAS sobre o `BoardData` do cache: recebem o quadro e devolvem o
 * quadro novo. Quem as chama (`useBoard`, `useCarregarMaisDaEtapa`) decide o que
 * fazer com o resultado; aqui não há rede nem relógio.
 *
 * O total de cada etapa (`stage_counts`) só existe quando a leitura recortou por
 * etapa. Quando ausente, o total é o que está na lista e nada aqui o ajusta.
 */

/** O evento de `postgres_changes` de `crm_leads`, só com o que se lê dele. */
export interface EventoDeLead {
  eventType?: string;
  new?: Record<string, unknown>;
  old?: Record<string, unknown>;
}

export interface ResultadoDoEvento {
  board: BoardData;
  /** Cards cujo dado derivado (contato, dono, conversa…) só o servidor tem: buscar. */
  buscar: string[];
  /** O total subiu por causa deste card — se o servidor não o devolver, desfaz. */
  contouNovo?: { id: string; stageId: string };
}

/**
 * As colunas que, ao mudar, tornam velho um campo DERIVADO do card — o nome do
 * dono, o contato, a conversa. Mudou uma delas: o card se refaz no servidor
 * (1 card, não o funil).
 */
const FONTES_DE_DERIVADO = ["contact_id", "owner_user_id", "owner_agent_id", "owner_kind"] as const;

function ajusta(
  board: BoardData,
  stageId: string,
  delta: number,
): Record<string, number> | undefined {
  if (!board.stage_counts) return undefined;
  const atual = board.stage_counts[stageId];
  if (atual === undefined) return board.stage_counts;
  return { ...board.stage_counts, [stageId]: Math.max(0, atual + delta) };
}

/**
 * O total de cada etapa acompanha um card que mudou de etapa (arraste, "Mover
 * para…"): −1 na de origem, +1 na de destino. Sem `stage_counts` (leitura sem
 * recorte), devolve o mesmo objeto.
 */
export function moveNoTotal(board: BoardData, de: string, para: string): BoardData {
  if (de === para || !board.stage_counts) return board;
  const origem = ajusta(board, de, -1);
  const destino = ajusta({ ...board, stage_counts: origem }, para, +1);
  return { ...board, stage_counts: destino };
}

/**
 * Funde as colunas do evento no card que já está na tela.
 *
 * Só as chaves que o card JÁ tem: o evento é a linha crua de `crm_leads`, e o
 * card carrega campos que não são coluna (conversa, score, dono resolvido) que
 * a linha não traz e que não podem ser apagados. Coluna TOAST que o Realtime
 * omite também fica como estava, porque a chave não vem no evento.
 */
export function fundeLinhaNoCard(card: Lead, linha: Record<string, unknown>): Lead {
  const fundido: Record<string, unknown> = { ...card };
  for (const chave of Object.keys(card)) {
    if (chave in linha) fundido[chave] = linha[chave];
  }
  return ocultarProvaMetaNaResposta(fundido) as unknown as Lead;
}

/**
 * Esta posição cai na parte JÁ CARREGADA da etapa? Etapa inteira na mão: sim.
 * Etapa cortada: só antes do primeiro card que ficou de fora.
 */
function cabeNaParteCarregada(board: BoardData, stageId: string, posicao: unknown): boolean {
  const limite = board.stage_next?.[stageId];
  if (limite === undefined) return true;
  return typeof posicao === "number" && posicao < limite;
}

export function aplicarEventoDeLead(board: BoardData, ev: EventoDeLead): ResultadoDoEvento {
  const intocado: ResultadoDoEvento = { board, buscar: [] };
  const linha = ev.eventType === "DELETE" ? ev.old : ev.new;
  const id = linha?.id;
  if (typeof id !== "string") return intocado;
  const emCache = board.leads.find((l) => l.id === id);

  if (ev.eventType === "DELETE") {
    if (!emCache) return intocado;
    return {
      board: {
        ...board,
        leads: board.leads.filter((l) => l.id !== id),
        stage_counts: ajusta(board, emCache.stage_id, -1),
      },
      buscar: [],
    };
  }

  const novo = ev.new ?? {};
  const etapa = typeof novo.stage_id === "string" ? novo.stage_id : null;

  if (ev.eventType === "INSERT") {
    if (emCache || etapa === null || novo.status === "archived") return intocado;
    // O card em si só entra quando o servidor o devolver enriquecido: a linha crua
    // não tem contato, conversa nem score, e ignora o filtro de contato pessoal.
    return {
      board: { ...board, stage_counts: ajusta(board, etapa, +1) },
      buscar: [id],
      contouNovo: { id, stageId: etapa },
    };
  }

  // UPDATE
  if (novo.status === "archived") {
    if (!emCache) return intocado;
    return {
      board: {
        ...board,
        leads: board.leads.filter((l) => l.id !== id),
        stage_counts: ajusta(board, emCache.stage_id, -1),
      },
      buscar: [],
    };
  }

  if (!emCache) {
    // Não está na tela: ou é um card da parte não carregada (nada a fazer), ou
    // acabou de ENTRAR na parte carregada (veio de outra etapa) — aí o servidor
    // devolve o card. A etapa de origem é desconhecida (o evento antigo só tem o
    // id), então o total da origem fica para a rede de segurança.
    if (etapa === null || !cabeNaParteCarregada(board, etapa, novo.position_in_stage)) {
      return intocado;
    }
    return { board, buscar: [id] };
  }

  const fundido = fundeLinhaNoCard(emCache, novo);
  const mudouDeEtapa = fundido.stage_id !== emCache.stage_id;
  const derivadoVelho = FONTES_DE_DERIVADO.some(
    (c) => c in novo && novo[c] !== (emCache as unknown as Record<string, unknown>)[c],
  );
  const comCard = { ...board, leads: board.leads.map((l) => (l.id === id ? fundido : l)) };
  return {
    board: mudouDeEtapa ? moveNoTotal(comCard, emCache.stage_id, fundido.stage_id) : comCard,
    buscar: derivadoVelho ? [id] : [],
  };
}

/**
 * Funde no quadro os cards que o servidor devolveu para `?lead_ids=`.
 *
 * Card que já está na tela é SUBSTITUÍDO (o servidor é a fonte do derivado);
 * card novo entra só se cair na parte carregada da etapa. Quem entrou por INSERT
 * (`contados`) e não voltou — o servidor o esconde: contato pessoal, funil de
 * outro filtro — desfaz o +1 que o evento tinha dado ao total.
 */
export function fundeCardsBuscados(
  board: BoardData,
  cards: Lead[],
  contados: ReadonlyMap<string, string> = new Map(),
): BoardData {
  const porId = new Map(cards.map((c) => [c.id, c]));
  const leads = board.leads.map((l) => porId.get(l.id) ?? l);
  const jaTem = new Set(board.leads.map((l) => l.id));
  const etapas = new Set(board.stages.map((s) => s.id));
  for (const c of cards) {
    if (jaTem.has(c.id)) continue;
    if (!etapas.has(c.stage_id) || !cabeNaParteCarregada(board, c.stage_id, c.position_in_stage)) continue;
    leads.push(c);
  }

  let counts = board.stage_counts;
  if (counts) {
    const novoCounts = { ...counts };
    // Um card que entrou sem ter sido contado (veio de outra etapa) não pode
    // deixar o total MENOR que o que está na tela.
    for (const c of cards) {
      if (jaTem.has(c.id) || contados.has(c.id)) continue;
      const carregados = leads.filter((l) => l.stage_id === c.stage_id).length;
      if ((novoCounts[c.stage_id] ?? 0) < carregados) novoCounts[c.stage_id] = carregados;
    }
    for (const [id, stageId] of contados) {
      if (!porId.has(id) && novoCounts[stageId] !== undefined) {
        novoCounts[stageId] = Math.max(0, novoCounts[stageId] - 1);
      }
    }
    counts = novoCounts;
  }
  return { ...board, leads, ...(counts ? { stage_counts: counts } : {}) };
}

/** "Carregar mais": soma a página que chegou, sem repetir card, e renova o total e o vizinho de fora. */
export function fundePaginaDaEtapa(
  board: BoardData,
  stageId: string,
  pagina: Pick<BoardData, "leads" | "stage_counts" | "stage_next">,
): BoardData {
  const jaTem = new Set(board.leads.map((l) => l.id));
  const novos = pagina.leads.filter((l) => !jaTem.has(l.id));
  const next = { ...(board.stage_next ?? {}) };
  if (pagina.stage_next?.[stageId] !== undefined) next[stageId] = pagina.stage_next[stageId];
  else delete next[stageId];
  const counts = pagina.stage_counts?.[stageId];
  return {
    ...board,
    leads: [...board.leads, ...novos],
    stage_counts:
      counts !== undefined ? { ...(board.stage_counts ?? {}), [stageId]: counts } : board.stage_counts,
    ...(Object.keys(next).length > 0 ? { stage_next: next } : { stage_next: undefined }),
  };
}

/**
 * Quantos cards da etapa estão na PARTE CARREGADA — o prefixo que o servidor
 * entregou, e que dá o `offset` do próximo "Carregar mais".
 *
 * Contar todo card da etapa no cache erra por um: o negócio do `?lead=` que veio
 * além do corte (e o de um colega que caiu depois dele) está na tela sem fazer
 * parte do prefixo, e o `offset` alto demais pularia o 51º card de verdade. Só
 * entram os de posição ESTRITAMENTE antes do primeiro card de fora; no empate
 * busca a mais, e a fusão descarta o repetido — nunca pula.
 */
export function cardsDaParteCarregada(board: BoardData, stageId: string): number {
  const limite = board.stage_next?.[stageId];
  return board.leads.filter(
    (l) => l.stage_id === stageId && (limite === undefined || l.position_in_stage < limite),
  ).length;
}

/** Quantos cards por etapa a releitura repõe depois da primeira página. */
const TETO_DA_REPOSICAO = 400;

/**
 * O QUE A RELEITURA TEM DE REPOR (rede de segurança, mutação que invalida).
 *
 * Ela traz só a primeira página de cada etapa; quem tinha clicado "Carregar
 * mais" veria a coluna voltar a 50 cards. As páginas seguintes são BUSCADAS DE
 * NOVO — nunca copiadas do cache antigo —, porque a rede de segurança existe
 * justamente para curar o card que o realtime não entregou: copiar os de antes
 * eternizaria o card velho ou fantasma. Além do teto, a coluna volta ao
 * recorte, que é correto, só menos cômodo.
 */
export function paginasParaRepor(
  novo: BoardData,
  antigo: BoardData | undefined,
): Array<{ stageId: string; offset: number; quantos: number }> {
  if (!antigo || !novo.stage_next) return [];
  const pedidos: Array<{ stageId: string; offset: number; quantos: number }> = [];
  for (const stageId of Object.keys(novo.stage_next)) {
    const offset = cardsDaParteCarregada(novo, stageId);
    const quer = cardsDaParteCarregada(antigo, stageId) - offset;
    if (quer > 0) pedidos.push({ stageId, offset, quantos: Math.min(quer, TETO_DA_REPOSICAO) });
  }
  return pedidos;
}

/** A conta que a rede de segurança compara: leads, maior `updated_at` e os totais. */
export function assinaturaDoQuadro(d: BoardData | undefined): string {
  const leads = d?.leads ?? [];
  let maior = "";
  for (const l of leads) {
    const u = (l as { updated_at?: string }).updated_at ?? "";
    if (u > maior) maior = u;
  }
  const totais = Object.entries(d?.stage_counts ?? {})
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([e, n]) => `${e}=${n}`)
    .join(",");
  return `${leads.length}:${maior}:${totais}`;
}
