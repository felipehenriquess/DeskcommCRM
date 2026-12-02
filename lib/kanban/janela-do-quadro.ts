import type { Stage } from "@/lib/kanban/types";

// Só o que cabe com segurança dentro de um `.or()` do PostgREST (sem vírgula,
// ponto nem parêntese): o id vem da query string e entra no texto do filtro.
export const ID_SEGURO = /^[A-Za-z0-9_-]{1,64}$/;
const POR_ETAPA_PADRAO = 50;
const POR_ETAPA_MAXIMO = 200;
const IDS_MAXIMOS = 20;

export type Janela =
  | { tipo: "todos" }
  | { tipo: "etapas"; porEtapa: number }
  | { tipo: "etapa"; stageId: string; offset: number; limit: number }
  | { tipo: "ids"; ids: string[] }
  | { tipo: "erro"; mensagem: string };

function inteiro(bruto: string | null, padrao: number, min: number, max: number): number {
  const n = Number(bruto);
  return bruto !== null && Number.isInteger(n) ? Math.min(Math.max(n, min), max) : padrao;
}

/**
 * O QUE ESTA LEITURA PEDE (OPS-203).
 *
 *  - `?lead_ids=a,b` (até 20): só esses cards, já enriquecidos — é como o
 *    quadro traz o card de um negócio novo vindo do realtime sem reler o funil;
 *  - `?stage_id=&offset=&limit=`: a próxima página de UMA etapa ("Carregar mais");
 *  - `?per_stage=N` (padrão 50, teto 200): os N primeiros de cada etapa;
 *  - `?per_stage=all`: o funil inteiro, como era — o quadro usa quando há filtro
 *    ou o calendário, que decidem no cliente sobre o funil todo.
 *
 * Token de integração SEM `per_stage` continua recebendo o funil inteiro: quem
 * integra lê "o quadro" e não sabe paginar; mudar a resposta dele em silêncio
 * seria quebrar o contrato.
 */
export function lerJanela(sp: URLSearchParams, ehToken: boolean, etapas: Stage[]): Janela {
  const ids = sp.get("lead_ids");
  if (ids !== null) {
    const lista = ids.split(",").filter((i) => ID_SEGURO.test(i)).slice(0, IDS_MAXIMOS);
    return lista.length > 0 ? { tipo: "ids", ids: lista } : { tipo: "erro", mensagem: "lead_ids inválido." };
  }
  const stageId = sp.get("stage_id");
  if (stageId !== null) {
    if (!etapas.some((e) => e.id === stageId)) return { tipo: "erro", mensagem: "stage_id inválido." };
    return {
      tipo: "etapa",
      stageId,
      offset: inteiro(sp.get("offset"), 0, 0, 1_000_000),
      limit: inteiro(sp.get("limit"), POR_ETAPA_PADRAO, 1, POR_ETAPA_MAXIMO),
    };
  }
  const porEtapa = sp.get("per_stage");
  if (porEtapa === "all") return { tipo: "todos" };
  if (porEtapa === null && ehToken) return { tipo: "todos" };
  return { tipo: "etapas", porEtapa: inteiro(porEtapa, POR_ETAPA_PADRAO, 1, POR_ETAPA_MAXIMO) };
}

