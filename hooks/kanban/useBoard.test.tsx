/**
 * `?lead=` com o quadro já no cache (#2995).
 *
 * O staleTime global é de 30 s. Quem está no quadro, vai para a ficha do
 * contato e clica em "Abrir negócio" volta com o quadro FRESCO no cache: sem
 * buscar de novo, o `?lead=` nunca chega à rota, o negócio encerrado antigo não
 * vem e o dossiê não abre. A prova de tela por `page.goto` (cache vazio) não
 * alcança esse caminho; este teste alcança.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const get = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/client", () => ({ apiClient: { get } }));
// O mock guarda o `onChange` que o hook entrega ao canal: é por ele que os testes
// de realtime disparam eventos como o Postgres os dispararia.
const canal = vi.hoisted(() => ({ onChange: null as null | ((p: unknown) => void) }));
vi.mock("@/hooks/realtime/useRealtimeChannel", () => ({
  useRealtimeChannel: (o: { onChange: (p: unknown) => void }) => {
    canal.onChange = o.onChange;
    return { status: "SUBSCRIBED", ultimaEntrega: null };
  },
}));
vi.mock("@/hooks/realtime/useRefetchDeSeguranca", () => ({
  useRefetchDeSeguranca: () => undefined,
}));

import { chaveDoQuadro, useBoard } from "@/hooks/kanban/useBoard";
import type { BoardData } from "@/lib/kanban/types";
import { makeQueryClient } from "@/lib/query/client";

const PIPE = "pipe-1";

function clienteComQuadroFresco(): QueryClient {
  const qc = makeQueryClient();
  qc.setQueryData(chaveDoQuadro(PIPE), { pipeline: { id: PIPE }, stages: [], leads: [] });
  return qc;
}

function envolver(qc: QueryClient) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
}

describe("useBoard — `?lead=` com o quadro no cache", () => {
  it("⭐ busca de novo, com o `?lead=`, mesmo com o quadro fresco no cache", async () => {
    get.mockReset().mockResolvedValue({ data: { pipeline: { id: PIPE }, stages: [], leads: [] } });

    renderHook(() => useBoard(PIPE, "perdido-90"), { wrapper: envolver(clienteComQuadroFresco()) });

    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    expect(get).toHaveBeenCalledWith(`/api/v1/pipelines/${PIPE}/board?lead=perdido-90`);
  });

  it("sem `?lead=`, o quadro fresco segue vindo do cache — a leitura de hoje", async () => {
    get.mockReset().mockResolvedValue({ data: { pipeline: { id: PIPE }, stages: [], leads: [] } });

    const { result } = renderHook(() => useBoard(PIPE), {
      wrapper: envolver(clienteComQuadroFresco()),
    });

    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(get).not.toHaveBeenCalled();
  });
});


/**
 * K3 (OPS-203): mudança de UM card não relê o quadro inteiro. O `get` do mock é a
 * conta de chamadas ao `/board` — a mesma que a prova de rede faz.
 */
describe("useBoard — um evento de realtime atualiza o card, não o funil (OPS-203)", () => {
  const lead = (id: string, stage: string, pos: number, extra: Record<string, unknown> = {}) => ({
    id,
    stage_id: stage,
    pipeline_id: PIPE,
    position_in_stage: pos,
    title: id,
    status: "open",
    contact_id: null,
    owner_user_id: null,
    owner_agent_id: null,
    owner_kind: null,
    ...extra,
  });
  const quadro = () => ({
    pipeline: { id: PIPE },
    stages: [{ id: "a" }, { id: "b" }],
    leads: [lead("a1", "a", 10), lead("b1", "b", 10)],
    stage_counts: { a: 80, b: 1 },
    stage_next: { a: 50 },
  });

  async function montar() {
    get.mockReset().mockResolvedValue({ data: quadro() });
    const hook = renderHook(() => useBoard(PIPE), { wrapper: envolver(makeQueryClient()) });
    await waitFor(() => expect(hook.result.current.data).toBeDefined());
    expect(get).toHaveBeenCalledTimes(1);
    get.mockClear();
    return hook;
  }
  const evento = (e: unknown) => act(() => canal.onChange?.(e));
  const dados = (h: Awaited<ReturnType<typeof montar>>) => h.result.current.data as unknown as BoardData;

  it("⭐ UPDATE, MOVE e DELETE de um card: cache ajustado e NENHUMA chamada ao /board", async () => {
    const h = await montar();

    evento({ eventType: "UPDATE", new: lead("a1", "a", 10, { title: "Editado" }) });
    await waitFor(() => expect(dados(h).leads.find((l) => l.id === "a1")?.title).toBe("Editado"));

    evento({ eventType: "UPDATE", new: lead("a1", "b", 5, { title: "Editado" }) });
    await waitFor(() => expect(dados(h).leads.find((l) => l.id === "a1")?.stage_id).toBe("b"));
    expect(dados(h).stage_counts).toEqual({ a: 79, b: 2 });

    evento({ eventType: "DELETE", old: { id: "b1", pipeline_id: PIPE } });
    await waitFor(() => expect(dados(h).leads.map((l) => l.id)).toEqual(["a1"]));
    expect(dados(h).stage_counts).toEqual({ a: 79, b: 1 });

    // Tempo de sobra para qualquer reconciliação agendada (janela 250 ms, teto 1 s).
    await new Promise((r) => setTimeout(r, 1_300));
    expect(get).not.toHaveBeenCalled();
  });

  it("⭐ INSERT: o total sobe na hora e UM card é buscado por `lead_ids` — nunca o funil", async () => {
    const h = await montar();
    get.mockResolvedValue({
      data: { ...quadro(), leads: [lead("novo", "b", 1, { conversa: null })], stage_counts: undefined },
    });

    evento({ eventType: "INSERT", new: lead("novo", "b", 1) });
    await waitFor(() => expect(dados(h).stage_counts).toEqual({ a: 80, b: 2 }));

    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    expect(get).toHaveBeenCalledWith(`/api/v1/pipelines/${PIPE}/board?lead_ids=novo`);
    await waitFor(() => expect(dados(h).leads.map((l) => l.id)).toContain("novo"));
    expect(dados(h).stage_counts).toEqual({ a: 80, b: 2 });
  });

  it("rajada de INSERTs vira UMA busca de cards", async () => {
    const h = await montar();
    get.mockResolvedValue({ data: { ...quadro(), leads: [], stage_counts: undefined } });
    evento({ eventType: "INSERT", new: lead("n1", "b", 1) });
    evento({ eventType: "INSERT", new: lead("n2", "b", 2) });
    evento({ eventType: "INSERT", new: lead("n3", "b", 3) });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    expect(get).toHaveBeenCalledWith(`/api/v1/pipelines/${PIPE}/board?lead_ids=n1,n2,n3`);
    void h;
  });

  it("evento de OUTRO funil não mexe em nada", async () => {
    const h = await montar();
    const antes = dados(h);
    evento({ eventType: "UPDATE", new: lead("a1", "b", 5, { pipeline_id: "outro" }) });
    await new Promise((r) => setTimeout(r, 50));
    expect(dados(h)).toBe(antes);
  });

  it("⭐ `completo` pede o funil inteiro UMA vez (`per_stage=all`); desligar não relê", async () => {
    get.mockReset().mockResolvedValue({ data: quadro() });
    const hook = renderHook(({ completo }) => useBoard(PIPE, null, { completo }), {
      wrapper: envolver(makeQueryClient()),
      initialProps: { completo: false },
    });
    await waitFor(() => expect(hook.result.current.data).toBeDefined());
    expect(get).toHaveBeenLastCalledWith(`/api/v1/pipelines/${PIPE}/board`);

    hook.rerender({ completo: true });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(get).toHaveBeenLastCalledWith(`/api/v1/pipelines/${PIPE}/board?per_stage=all`);

    hook.rerender({ completo: false });
    await new Promise((r) => setTimeout(r, 100));
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe("useBoard — a releitura repõe o que 'Carregar mais' trouxe (OPS-203)", () => {
  const l = (id: string, pos: number, extra: Record<string, unknown> = {}) => ({
    id,
    stage_id: "a",
    pipeline_id: PIPE,
    position_in_stage: pos,
    title: id,
    status: "open",
    ...extra,
  });

  it("⭐ relê do SERVIDOR as páginas já carregadas: o card velho do cache não é copiado", async () => {
    const qc = makeQueryClient();
    // Na tela: 4 cards da etapa (2 da 1ª página + 2 de 'Carregar mais'), um deles já velho.
    qc.setQueryData(chaveDoQuadro(PIPE), {
      pipeline: { id: PIPE },
      stages: [{ id: "a" }],
      leads: [l("a1", 10), l("a2", 20), l("a3", 30, { title: "VELHO" }), l("fantasma", 40)],
      stage_counts: { a: 90 },
      stage_next: { a: 50 },
    });
    get.mockReset().mockImplementation(async (url: string) => {
      if (url.includes("stage_id=a")) {
        // O que o servidor tem agora: o a3 editado; o "fantasma" não existe mais.
        return { data: { pipeline: { id: PIPE }, stages: [], leads: [l("a3", 30, { title: "NOVO" }), l("a4", 40)], stage_counts: { a: 89 }, stage_next: { a: 60 } } };
      }
      return {
        data: { pipeline: { id: PIPE }, stages: [{ id: "a" }], leads: [l("a1", 10), l("a2", 20)], stage_counts: { a: 89 }, stage_next: { a: 30 } },
      };
    });
    const hook = renderHook(() => useBoard(PIPE), { wrapper: envolver(qc) });
    await waitFor(() => expect(hook.result.current.isFetching).toBe(false));
    // O quadro fresco do cache não busca; força a releitura de segurança.
    await act(async () => {
      await qc.refetchQueries({ queryKey: chaveDoQuadro(PIPE), exact: true });
    });

    expect(get).toHaveBeenCalledWith(`/api/v1/pipelines/${PIPE}/board?stage_id=a&offset=2&limit=2`);
    expect(get).toHaveBeenCalledTimes(2); // a 1ª página e UMA página de reposição
    const d = qc.getQueryData<BoardData>(chaveDoQuadro(PIPE))!;
    expect(d.leads.map((x) => x.id)).toEqual(["a1", "a2", "a3", "a4"]);
    expect((d.leads[2] as unknown as { title: string }).title).toBe("NOVO");
    expect(d.stage_next).toEqual({ a: 60 });
  });
});
