/**
 * "Carregar mais" não pula card (OPS-203, K4): o `offset` conta só a parte
 * carregada da etapa — o negócio do deep link `?lead=` que veio além do corte
 * está na tela, mas não faz parte do prefixo que o servidor entregou.
 */
import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const get = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/client", () => ({ apiClient: { get } }));
vi.mock("@/components/feedback/ApiErrorToast", () => ({ showApiError: vi.fn() }));

import { chaveDoQuadro } from "@/hooks/kanban/useBoard";
import { useCarregarMaisDaEtapa } from "@/hooks/kanban/useCarregarMaisDaEtapa";
import { makeQueryClient } from "@/lib/query/client";
import type { BoardData } from "@/lib/kanban/types";

const PIPE = "p";
const l = (i: number) => ({ id: `a${i}`, stage_id: "a", pipeline_id: PIPE, position_in_stage: i * 10, title: `a${i}` });

describe("useCarregarMaisDaEtapa", () => {
  it("⭐ com o card do `?lead=` (#71) na tela, o offset é 50 — e o 51º card chega", async () => {
    const qc = makeQueryClient();
    const primeiros = Array.from({ length: 50 }, (_, i) => l(i));
    qc.setQueryData(chaveDoQuadro(PIPE), {
      pipeline: { id: PIPE },
      stages: [{ id: "a" }],
      leads: [...primeiros, l(71)],
      stage_counts: { a: 80 },
      stage_next: { a: 500 },
    });
    get.mockReset().mockResolvedValue({
      data: {
        pipeline: { id: PIPE },
        stages: [],
        leads: Array.from({ length: 30 }, (_, i) => l(i + 50)),
        stage_counts: { a: 80 },
      },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => useCarregarMaisDaEtapa(PIPE), { wrapper });
    await act(async () => {
      await result.current.carregarMais("a");
    });

    expect(get).toHaveBeenCalledWith(`/api/v1/pipelines/${PIPE}/board?stage_id=a&offset=50&limit=50`);
    const ids = new Set(qc.getQueryData<BoardData>(chaveDoQuadro(PIPE))!.leads.map((x) => x.id));
    for (let i = 0; i < 80; i++) expect(ids.has(`a${i}`)).toBe(true); // nenhum card 0–79 faltando
    expect(qc.getQueryData<BoardData>(chaveDoQuadro(PIPE))!.leads).toHaveLength(80);
  });
});
