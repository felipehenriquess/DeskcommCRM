import { describe, expect, it } from "vitest";

import {
  aplicarEventoDeLead,
  assinaturaDoQuadro,
  fundeCardsBuscados,
  fundeNaReleitura,
  fundePaginaDaEtapa,
  moveNoTotal,
} from "@/lib/kanban/patch-do-quadro";
import type { BoardData } from "@/lib/kanban/types";
import type { Lead } from "@/lib/types/leads";

const card = (id: string, stage: string, pos: number, over: Partial<Lead> = {}): Lead =>
  ({
    id,
    stage_id: stage,
    position_in_stage: pos,
    title: id,
    status: "open",
    contact_id: null,
    owner_user_id: null,
    owner_agent_id: null,
    owner_kind: null,
    conversa: { id: "c", preview: "oi", last_message_at: null, unread: 0 },
    updated_at: "2026-01-01T00:00:00.000Z",
    ...over,
  }) as unknown as Lead;

const quadro = (over: Partial<BoardData> = {}): BoardData =>
  ({
    pipeline: { id: "p" },
    stages: [{ id: "a" }, { id: "b" }],
    leads: [card("a1", "a", 10), card("a2", "a", 20), card("b1", "b", 10)],
    stage_counts: { a: 100, b: 1 },
    stage_next: { a: 30 },
    ...over,
  }) as unknown as BoardData;

describe("aplicarEventoDeLead — um card mudou, o funil não é relido (OPS-203, K3)", () => {
  it("⭐ UPDATE: funde a coluna no card e PRESERVA o que não é coluna (conversa)", () => {
    const b = quadro();
    const r = aplicarEventoDeLead(b, {
      eventType: "UPDATE",
      new: { id: "a1", stage_id: "a", title: "Novo título", position_in_stage: 10 },
    });
    const a1 = r.board.leads.find((l) => l.id === "a1")!;
    expect(a1.title).toBe("Novo título");
    expect(a1.conversa?.preview).toBe("oi");
    expect(r.buscar).toEqual([]);
    expect(r.board.stage_counts).toEqual({ a: 100, b: 1 });
    // Os outros cards seguem sendo o MESMO objeto: nenhum redesenho à toa.
    expect(r.board.leads.find((l) => l.id === "a2")).toBe(b.leads[1]);
  });

  it("⭐ UPDATE com troca de etapa: o card muda de coluna e os totais andam −1/+1", () => {
    const r = aplicarEventoDeLead(quadro(), {
      eventType: "UPDATE",
      new: { id: "a1", stage_id: "b", position_in_stage: 5 },
    });
    expect(r.board.leads.find((l) => l.id === "a1")?.stage_id).toBe("b");
    expect(r.board.stage_counts).toEqual({ a: 99, b: 2 });
  });

  it("UPDATE que troca o dono/contato manda buscar o card (o nome do dono é derivado)", () => {
    const r = aplicarEventoDeLead(quadro(), {
      eventType: "UPDATE",
      new: { id: "a1", stage_id: "a", owner_user_id: "u-9" },
    });
    expect(r.buscar).toEqual(["a1"]);
  });

  it("UPDATE para `archived` remove o card e baixa o total", () => {
    const r = aplicarEventoDeLead(quadro(), {
      eventType: "UPDATE",
      new: { id: "a2", stage_id: "a", status: "archived" },
    });
    expect(r.board.leads.map((l) => l.id)).toEqual(["a1", "b1"]);
    expect(r.board.stage_counts?.a).toBe(99);
  });

  it("⭐ INSERT: sobe o total e manda buscar o card enriquecido (a linha crua não tem contato)", () => {
    const r = aplicarEventoDeLead(quadro(), {
      eventType: "INSERT",
      new: { id: "novo", stage_id: "b", position_in_stage: 1 },
    });
    expect(r.board.stage_counts).toEqual({ a: 100, b: 2 });
    expect(r.buscar).toEqual(["novo"]);
    expect(r.contouNovo).toEqual({ id: "novo", stageId: "b" });
    expect(r.board.leads).toHaveLength(3); // o card só entra quando o servidor o devolve
  });

  it("INSERT de card que já está na tela não conta duas vezes", () => {
    const b = quadro();
    expect(aplicarEventoDeLead(b, { eventType: "INSERT", new: { id: "a1", stage_id: "a" } }).board).toBe(b);
  });

  it("⭐ DELETE: remove o card da tela e baixa o total; card fora da tela não mexe em nada", () => {
    const r = aplicarEventoDeLead(quadro(), { eventType: "DELETE", old: { id: "b1" } });
    expect(r.board.leads.map((l) => l.id)).toEqual(["a1", "a2"]);
    expect(r.board.stage_counts).toEqual({ a: 100, b: 0 });
    const b = quadro();
    expect(aplicarEventoDeLead(b, { eventType: "DELETE", old: { id: "longe" } }).board).toBe(b);
  });

  it("UPDATE de card NÃO carregado: ignora se está depois do corte; busca se cai na parte carregada", () => {
    const b = quadro();
    // posição 500 > stage_next(a)=30: é da parte que a tela nunca carregou.
    expect(
      aplicarEventoDeLead(b, { eventType: "UPDATE", new: { id: "x", stage_id: "a", position_in_stage: 500 } }),
    ).toEqual({ board: b, buscar: [] });
    // posição 5 < 30: entrou na parte carregada (veio de outra etapa).
    expect(
      aplicarEventoDeLead(b, { eventType: "UPDATE", new: { id: "x", stage_id: "a", position_in_stage: 5 } }).buscar,
    ).toEqual(["x"]);
  });

  it("sem `stage_counts` (funil inteiro na mão) nada de totais é inventado", () => {
    const sem = quadro({ stage_counts: undefined, stage_next: undefined });
    const r = aplicarEventoDeLead(sem, { eventType: "UPDATE", new: { id: "a1", stage_id: "b" } });
    expect(r.board.stage_counts).toBeUndefined();
  });

  it("evento sem id não dá para fundir", () => {
    const b = quadro();
    expect(aplicarEventoDeLead(b, { eventType: "UPDATE", new: {} }).board).toBe(b);
  });
});

describe("fundeCardsBuscados / fundePaginaDaEtapa / fundeNaReleitura", () => {
  it("⭐ card buscado SUBSTITUI o da tela e o novo entra na parte carregada", () => {
    const b = quadro();
    const r = fundeCardsBuscados(b, [card("a1", "a", 10, { title: "do servidor" }), card("n", "b", 1)]);
    expect(r.leads.find((l) => l.id === "a1")?.title).toBe("do servidor");
    expect(r.leads.map((l) => l.id)).toContain("n");
  });

  it("card novo DEPOIS do corte da etapa não entra (fica contado, carrega sob demanda)", () => {
    const r = fundeCardsBuscados(quadro(), [card("tarde", "a", 999)]);
    expect(r.leads.map((l) => l.id)).not.toContain("tarde");
  });

  it("INSERT que o servidor escondeu (contato pessoal) desfaz o +1 do total", () => {
    const r = fundeCardsBuscados(quadro(), [], new Map([["fantasma", "b"]]));
    expect(r.stage_counts?.b).toBe(0);
  });

  it("carregar mais: soma a página sem repetir, renova o total e o vizinho de fora", () => {
    const pagina = {
      leads: [card("a2", "a", 20), card("a3", "a", 30), card("a4", "a", 40)],
      stage_counts: { a: 101 },
      stage_next: { a: 50 },
    };
    const r = fundePaginaDaEtapa(quadro(), "a", pagina);
    expect(r.leads.filter((l) => l.stage_id === "a").map((l) => l.id)).toEqual(["a1", "a2", "a3", "a4"]);
    expect(r.stage_counts).toEqual({ a: 101, b: 1 });
    expect(r.stage_next).toEqual({ a: 50 });
    const ultima = fundePaginaDaEtapa(quadro(), "a", { leads: [card("a9", "a", 90)], stage_counts: { a: 4 } });
    expect(ultima.stage_next).toBeUndefined();
  });

  it("⭐ a releitura preserva o que 'Carregar mais' trouxe, em vez de voltar a coluna a 50", () => {
    const antigo = quadro({
      leads: [card("a1", "a", 10), card("a2", "a", 20), card("a3", "a", 30), card("a4", "a", 40)],
      stage_next: { a: 50 },
    });
    const novo = quadro({ leads: [card("a1", "a", 10), card("a2", "a", 20)], stage_next: { a: 30 } });
    const r = fundeNaReleitura(novo, antigo);
    expect(r.leads.map((l) => l.id)).toEqual(["a1", "a2", "a3", "a4"]);
    expect(r.stage_next).toEqual({ a: 50 });
    expect(r.stage_counts).toEqual(novo.stage_counts); // o total é o do servidor
  });

  it("a releitura não ressuscita card que mudou de etapa nem mexe no funil inteiro", () => {
    const antigo = quadro({ leads: [card("a1", "a", 10), card("a3", "a", 30)] });
    const novo = quadro({ leads: [card("a1", "a", 10), card("a3", "b", 3)], stage_next: { a: 30 } });
    expect(fundeNaReleitura(novo, antigo).leads.filter((l) => l.id === "a3")).toHaveLength(1);
    const inteiro = quadro({ stage_next: undefined });
    expect(fundeNaReleitura(inteiro, antigo)).toBe(inteiro);
  });

  it("moveNoTotal ajusta a origem e o destino; mesma etapa não faz nada", () => {
    const b = quadro();
    expect(moveNoTotal(b, "a", "b").stage_counts).toEqual({ a: 99, b: 2 });
    expect(moveNoTotal(b, "a", "a")).toBe(b);
  });

  it("a assinatura da rede de segurança enxerga a mudança de total", () => {
    expect(assinaturaDoQuadro(quadro())).not.toBe(
      assinaturaDoQuadro(quadro({ stage_counts: { a: 101, b: 1 } })),
    );
  });
});
