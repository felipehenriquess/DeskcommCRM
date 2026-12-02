"use client";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";

import { chaveDoQuadro, fetchPaginaDaEtapa } from "@/hooks/kanban/useBoard";
import { showApiError } from "@/components/feedback/ApiErrorToast";
import { fundePaginaDaEtapa } from "@/lib/kanban/patch-do-quadro";
import type { BoardData } from "@/lib/kanban/types";

/**
 * "CARREGAR MAIS" DE UMA ETAPA (OPS-203, K4).
 *
 * O quadro traz os 50 primeiros de cada etapa; o resto vem daqui, de 50 em 50,
 * direto para o cache do quadro — nenhum card some, só carrega sob demanda. O
 * `offset` é quantos cards da etapa já estão na tela; a fusão descarta repetido,
 * então um card que se mexeu no meio do caminho nunca aparece duas vezes.
 */
export function useCarregarMaisDaEtapa(pipelineId: string) {
  const qc = useQueryClient();
  const [carregando, setCarregando] = useState<ReadonlySet<string>>(new Set());

  const carregarMais = useCallback(
    async (stageId: string) => {
      const chave = chaveDoQuadro(pipelineId);
      const atual = qc.getQueryData<BoardData>(chave);
      if (!atual || carregando.has(stageId)) return;
      const jaCarregados = atual.leads.filter((l) => l.stage_id === stageId).length;
      setCarregando((s) => new Set(s).add(stageId));
      try {
        const pagina = await fetchPaginaDaEtapa(pipelineId, stageId, jaCarregados);
        qc.setQueryData<BoardData>(chave, (b) => (b ? fundePaginaDaEtapa(b, stageId, pagina) : b));
      } catch (e) {
        showApiError(e);
      } finally {
        setCarregando((s) => {
          const n = new Set(s);
          n.delete(stageId);
          return n;
        });
      }
    },
    [qc, pipelineId, carregando],
  );

  return { carregarMais, carregando };
}
