/**
 * OPS-95 — O OPERADOR SEM DECLARAÇÃO RECEBE O CONTEXTO, E O DESFECHO NÃO MENTE.
 *
 * Nos gatilhos fala humana, handoff e assistido não existe turno do Conversador
 * antes do Operador, e por isso não há declaração. O briefing dizia "fechamento
 * incompleto… na dúvida, não faça nada" e entregava três ids; com o contato sem
 * negócio aberto, ainda proibia as ferramentas de lead. Medido em produção (José,
 * 13/11/2026): o Operador leu a conversa e o contato e parou, e o desfecho gravado
 * foi "agiu".
 *
 *   C1 — o turno sem declaração recebe as últimas mensagens e TODOS os negócios do
 *        contato, com funil, etapa (e o critério dela) e status;
 *   C3 — o briefing lista os negócios e diz a regra da ambiguidade;
 *   C4 — "agiu" só com ferramenta de escrita; "só leu" e "nada a fazer" com porquê;
 *        o negócio ativo e quantos o contato tem vão ao `event_log`.
 */
import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import {
  ROTEIRO_SEM_DECLARACAO,
  acrescentarAoRegistro,
  decisaoDoRegistro,
  entradaDoRegistro,
  mascararDadosSensiveis,
  carregarContextoDoOperador,
  classificarDesfecho,
  registrarDesfecho,
  renderBriefingDoOperador,
  travarMovimentoEmEncerrado,
  type ContextoDoOperador,
} from "@/lib/agent-engine/agent/operator-turn";
import type { DeclaracaoDoTurno } from "@/lib/agent-engine/agent/declaracao";

const IDS = {
  leadId: null as string | null,
  contactId: "33333333-3333-4333-8333-333333333333",
  conversationId: "22222222-2222-4222-8222-222222222222",
};

const card = (
  id: string,
  status: string,
  etapa: string,
  extra: Partial<ContextoDoOperador["cards"][number]> = {},
): ContextoDoOperador["cards"][number] => ({
  id,
  titulo: `Negócio ${id}`,
  funil: "Previdenciário",
  etapa,
  etapaDescricao: `critério de ${etapa}`,
  status,
  ultimaAtividade: "2026-11-10T12:00:00.000Z",
  ativo: false,
  ...extra,
});

const MENSAGENS: ContextoDoOperador["mensagens"] = [
  { quem: "cliente", texto: "assinei o contrato ontem", em: "2026-11-11T10:00:00.000Z" },
  { quem: "equipe", texto: "perfeito, já registrei", em: "2026-11-11T10:05:00.000Z" },
];

describe("C1/C3 — briefing do turno sem declaração", () => {
  it("o caso da ea4cefcb: 4 negócios encerrados aparecem, e as ferramentas de lead NÃO são proibidas", () => {
    const contexto: ContextoDoOperador = {
      mensagens: MENSAGENS,
      cards: [
        card("a1", "won", "6. Contrato assinado"),
        card("a2", "won", "6. Contrato assinado"),
        card("a3", "won", "6. Contrato assinado"),
        card("a4", "lost", "7. Não avançou"),
      ],
      leadAtivo: null,
      semAtivoPorque: "no_open_lead",
    };
    const texto = renderBriefingDoOperador(null, [], "", IDS, contexto);

    for (const id of ["a1", "a2", "a3", "a4"]) expect(texto).toContain(`lead_id=${id}`);
    expect(texto).toContain('etapa "7. Não avançou"');
    expect(texto).toContain("critério de 7. Não avançou");
    expect(texto).toContain("perdido");
    expect(texto).toContain("ganho");
    expect(texto).toContain("Nenhum negócio deste contato está aberto");
    expect(texto, "a proibição mentia: o contato TEM negócios").not.toContain("não chame ferramentas de lead");
    expect(texto, "a frase descrevia outro caso").not.toContain("fechamento incompleto");
    expect(texto).not.toContain("Na dúvida, não faça nada");
  });

  it("a conversa chega, mais recente por último, com quem falou", () => {
    const texto = renderBriefingDoOperador(null, [], "", IDS, {
      mensagens: MENSAGENS,
      cards: [],
      leadAtivo: null,
      semAtivoPorque: "no_open_lead",
    });
    const cliente = texto.indexOf("[cliente] assinei o contrato ontem");
    const equipe = texto.indexOf("[equipe] perfeito, já registrei");
    expect(cliente).toBeGreaterThan(-1);
    expect(equipe).toBeGreaterThan(cliente);
  });

  it("um negócio aberto: marcado como ATIVO e é o lead_id dos identificadores", () => {
    const texto = renderBriefingDoOperador(null, [], "", { ...IDS, leadId: "b2" }, {
      mensagens: [],
      cards: [card("b1", "lost", "7. Não avançou"), card("b2", "open", "3. Entendendo o caso", { ativo: true })],
      leadAtivo: "b2",
      semAtivoPorque: null,
    });
    expect(texto).toMatch(/lead_id=b2 [^\n]*ATIVO/);
    expect(texto).not.toMatch(/lead_id=b1 [^\n]*ATIVO/);
    expect(texto).toContain("Identificadores deste atendimento: lead_id=b2");
  });

  it("dois abertos empatados: a regra da ambiguidade, sem escolher por ele", () => {
    const texto = renderBriefingDoOperador(null, [], "", IDS, {
      mensagens: [],
      cards: [card("c1", "open", "2. Já respondi"), card("c2", "open", "4. Qualificada")],
      leadAtivo: null,
      semAtivoPorque: "ambiguous_open_leads",
    });
    expect(texto).toContain("mais de um negócio aberto");
    expect(texto).toContain("só mova se a conversa disser claramente");
  });

  it("contato sem negócio nenhum: aí sim, nada de ferramenta de lead", () => {
    const texto = renderBriefingDoOperador(null, [], "", IDS, {
      mensagens: MENSAGENS,
      cards: [],
      leadAtivo: null,
      semAtivoPorque: "no_open_lead",
    });
    expect(texto).toContain("não tem negócio no funil");
  });

  it("o roteiro vem de UM ponto só (o texto escolhido é colado nele)", () => {
    expect(ROTEIRO_SEM_DECLARACAO.trim().length).toBeGreaterThan(0);
    const texto = renderBriefingDoOperador(null, [], "", IDS, {
      mensagens: [],
      cards: [],
      leadAtivo: null,
      semAtivoPorque: "no_open_lead",
    });
    expect(texto).toContain(ROTEIRO_SEM_DECLARACAO.trim());
  });

  it("o roteiro é o B-v3 do Prompts, com 'card' → 'negócio' nos passos 3–6 (só a palavra)", () => {
    // Fonte: roteiro-B-v3.md (sha256 d56f3ef7…, 1556 caracteres). Este sha é o do
    // texto colado, já com a troca da palavra; qualquer outra mudança o quebra.
    expect(createHash("sha256").update(ROTEIRO_SEM_DECLARACAO).digest("hex")).toBe("bf2ca90602e0244a25eca9f17b13b1b71c0e193f41c1c5618b8c0ddcb481907b");
    expect(ROTEIRO_SEM_DECLARACAO).toHaveLength(1571);
    expect(ROTEIRO_SEM_DECLARACAO).toContain("6. Negócio encerrado (ganho ou perdido): nunca mova nem reabra.");
    expect(ROTEIRO_SEM_DECLARACAO).toContain("2. Contato sem nenhum negócio: não liste nem mexa em negócio; só faça o registro do passo 7.");
    expect(ROTEIRO_SEM_DECLARACAO).toContain("7. Termine com 1–2 frases:");
    expect(ROTEIRO_SEM_DECLARACAO.toLowerCase()).not.toContain("card");
  });

  it("os identificadores vêm ANTES do roteiro (ele diz 'o conversation_id acima') e o registro não vai para a descrição", () => {
    const texto = renderBriefingDoOperador(null, [], "", IDS, { mensagens: [], cards: [], leadAtivo: null, semAtivoPorque: "no_open_lead" });
    expect(texto.indexOf("Identificadores deste atendimento")).toBeLessThan(texto.indexOf(ROTEIRO_SEM_DECLARACAO));
    expect(texto).toContain("O sistema guarda esse texto como nota do contato");
    expect(texto).toContain("Não grave esse registro na descrição do card");
  });

  it("com declaração, o briefing de sempre não muda (o contexto não entra)", () => {
    const d: DeclaracaoDoTurno = {
      intencoes: [{ o_que: "quer remarcar", evidencia: "não posso terça" }],
      promessas: [],
      nada_a_declarar: false,
    };
    const contexto: ContextoDoOperador = { mensagens: MENSAGENS, cards: [card("z", "open", "1")], leadAtivo: "z", semAtivoPorque: null };
    expect(renderBriefingDoOperador(d, [], "", IDS, contexto)).toBe(renderBriefingDoOperador(d, [], "", IDS));
  });
});

describe("C1 — carregarContextoDoOperador", () => {
  function pool(leads: unknown[], mensagens: unknown[]) {
    return {
      query: vi.fn(async (sql: string) => (/from crm_leads/.test(sql) ? { rows: leads } : { rows: mensagens })),
    };
  }
  const lead = (id: string, status: string, ultima: string) => ({
    id,
    organization_id: "org-1",
    pipeline_id: "p-1",
    status,
    last_activity_at: ultima,
    created_at: "2026-10-01T00:00:00Z",
    title: `Negócio ${id}`,
    funil: "Previdenciário",
    etapa: "5. Colhendo documentos",
    etapa_descricao: "documentos chegando",
  });

  it("lista todos os negócios, resolve o ativo pela regra do motor e põe as mensagens em ordem", async () => {
    const p = pool(
      [lead("x1", "lost", "2026-11-12T00:00:00Z"), lead("x2", "open", "2026-11-10T00:00:00Z")],
      [
        { direction: "outbound", sent_via: "external_device", body: "oi, recebi", type: "text", sent_at: "2026-11-11T10:05:00Z" },
        { direction: "inbound", sent_via: null, body: null, type: "audio", sent_at: "2026-11-11T10:00:00Z" },
      ],
    );
    const c = await carregarContextoDoOperador(p as never, "org-1", "ct-1", "cv-1", 20, { warn: vi.fn() });

    expect(c.cards.map((x) => x.id)).toEqual(["x1", "x2"]);
    expect(c.leadAtivo).toBe("x2");
    expect(c.cards.find((x) => x.id === "x2")?.ativo).toBe(true);
    expect(c.cards[0]).toMatchObject({ funil: "Previdenciário", etapa: "5. Colhendo documentos", etapaDescricao: "documentos chegando" });
    expect(c.mensagens.map((m) => m.quem)).toEqual(["cliente", "equipe"]);
    expect(c.mensagens[0]!.texto).toBe("[audio]");
    // As duas leituras filtram a organização e o contato/conversa.
    for (const [, params] of p.query.mock.calls as unknown as Array<[string, unknown[]]>) expect(params[0]).toBe("org-1");
  });

  it("leitura que falha: contexto vazio e a falha no log — o turno segue", async () => {
    const warn = vi.fn();
    const p = { query: vi.fn(async () => Promise.reject(new Error("connection terminated"))) };
    const c = await carregarContextoDoOperador(p as never, "org-1", "ct-1", "cv-1", 20, { warn });
    expect(c).toEqual({ mensagens: [], cards: [], leadAtivo: null, semAtivoPorque: "no_open_lead" });
    expect(warn).toHaveBeenCalled();
  });
});

describe("C4 — desfecho honesto", () => {
  it("nenhuma ferramenta: nada a fazer, com o porquê", () => {
    expect(classificarDesfecho([])).toEqual({ tipo: "nada_a_fazer", porque: "modelo_nao_chamou_ferramenta" });
  });

  it("só leitura: so_leu (o caso medido no José)", () => {
    expect(
      classificarDesfecho(["crm_get_conversation_history", "crm_get_conversation_history", "crm_get_contact", "crm_get_contact"]),
    ).toEqual({ tipo: "so_leu", porque: "so_leitura", ferramentas: 4 });
  });

  it("com escrita: agiu, contando as escritas", () => {
    expect(classificarDesfecho(["crm_list_leads", "crm_move_lead_stage"])).toEqual({ tipo: "agiu", ferramentas: 2, escritas: 1 });
  });

  it("ferramenta fora do catálogo conta como escrita (não esconde ação)", () => {
    expect(classificarDesfecho(["mcp_externo_qualquer"])).toMatchObject({ tipo: "agiu", escritas: 1 });
  });

  it("o event_log grava o negócio ativo e quantos o contato tem", async () => {
    const inserts: unknown[][] = [];
    const pool = { query: vi.fn(async (_sql: string, params: unknown[]) => { inserts.push(params); return { rows: [] }; }) };
    await registrarDesfecho(
      pool as never,
      {
        tenantId: "org-1",
        leadId: "ct-1",
        jobId: "job-1",
        originJobId: null,
        conversationId: "cv-1",
        agentId: "ag-1",
        desfecho: { tipo: "so_leu", porque: "so_leitura", ferramentas: 2 },
        promessasDeclaradas: 0,
        dono: null,
        ferramentasChamadas: ["crm_get_contact", "crm_get_conversation_history"],
        houveCheckpoint: false,
        leadAtivo: null,
        cardsDoContato: 4,
      },
      { info: vi.fn(), warn: vi.fn() },
    );
    const payload = JSON.parse(inserts[0]![2] as string);
    expect(payload).toMatchObject({ desfecho: "so_leu", porque: "so_leitura", lead_ativo: null, cards_do_contato: 4 });
  });
});

describe("C5 — a trava no código: o Operador não move negócio encerrado", () => {
  const LEAD = "11111111-1111-4111-8111-111111111111";
  function cenario(status: string | Error) {
    const mover = vi.fn(async () => ({ ok: true }));
    const outra = vi.fn(async () => ({ ok: true }));
    const pool = {
      query: vi.fn(async (_sql: string, _params: unknown[]) => {
        if (status instanceof Error) throw status;
        return { rows: [{ status }] };
      }),
    };
    const recusas: string[] = [];
    const tools = travarMovimentoEmEncerrado(
      { crm_move_lead_stage: { execute: mover }, crm_update_lead: { execute: outra } } as never,
      pool as never,
      "org-1",
      recusas,
    ) as unknown as Record<string, { execute: (i: unknown, o: unknown) => Promise<unknown> }>;
    return { mover, outra, pool, recusas, tools };
  }

  it.each(["won", "lost"])("negócio %s: a ferramenta NÃO roda e o modelo recebe o porquê", async (status) => {
    const c = cenario(status);
    const r = await c.tools.crm_move_lead_stage!.execute({ lead_id: LEAD, to_stage_id: "x" }, {});
    expect(c.mover).not.toHaveBeenCalled();
    expect(JSON.stringify(r)).toContain("negocio_encerrado");
    expect(c.recusas).toEqual([LEAD]);
    expect(c.pool.query.mock.calls[0]![1]).toEqual(["org-1", LEAD]);
  });

  it("negócio aberto: a ferramenta roda como sempre", async () => {
    const c = cenario("open");
    await c.tools.crm_move_lead_stage!.execute({ lead_id: LEAD, to_stage_id: "x" }, {});
    expect(c.mover).toHaveBeenCalledTimes(1);
    expect(c.recusas).toEqual([]);
  });

  it("status ilegível: recusa (a trava falha fechada)", async () => {
    const c = cenario(new Error("connection terminated"));
    const r = await c.tools.crm_move_lead_stage!.execute({ lead_id: LEAD, to_stage_id: "x" }, {});
    expect(c.mover).not.toHaveBeenCalled();
    expect(JSON.stringify(r)).toContain("status_nao_conferido");
  });

  it.each(["crm_update_lead", "crm_retomar_lead"])("%s em negócio encerrado também é recusado", async (nome) => {
    const roda = vi.fn(async () => ({ ok: true }));
    const pool = { query: vi.fn(async () => ({ rows: [{ status: "won" }] })) };
    const recusas: string[] = [];
    const tools = travarMovimentoEmEncerrado({ [nome]: { execute: roda } } as never, pool as never, "org-1", recusas) as unknown as Record<
      string,
      { execute: (i: unknown, o: unknown) => Promise<unknown> }
    >;
    const r = await tools[nome]!.execute({ lead_id: LEAD }, {});
    expect(roda).not.toHaveBeenCalled();
    expect(JSON.stringify(r)).toContain("negocio_encerrado");
    expect(recusas).toEqual([LEAD]);
  });

  it("crm_update_lead em negócio aberto roda como sempre", async () => {
    const c = cenario("open");
    await c.tools.crm_update_lead!.execute({ lead_id: LEAD }, {});
    expect(c.outra).toHaveBeenCalledTimes(1);
  });

  it("ferramenta que não mexe em negócio não é tocada", async () => {
    const ler = vi.fn(async () => ({ ok: true }));
    const pool = { query: vi.fn() };
    const tools = travarMovimentoEmEncerrado({ crm_list_leads: { execute: ler } } as never, pool as never, "org-1", []) as unknown as Record<
      string,
      { execute: (i: unknown, o: unknown) => Promise<unknown> }
    >;
    await tools.crm_list_leads!.execute({}, {});
    expect(ler).toHaveBeenCalledTimes(1);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it("movimento recusado não conta como ação", () => {
    expect(classificarDesfecho(["crm_get_contact", "crm_move_lead_stage"], 1)).toEqual({
      tipo: "so_leu",
      porque: "escrita_recusada",
      ferramentas: 2,
    });
    expect(classificarDesfecho(["crm_move_lead_stage", "crm_update_lead"], 1)).toEqual({ tipo: "agiu", ferramentas: 2, escritas: 1 });
  });
});

describe("F2 — o registro do Operador acumula, não substitui", () => {
  it("a entrada nova entra no fim, com data, e a anterior fica intacta", () => {
    const um = acrescentarAoRegistro(null, "2026-11-12", "cliente sem RG");
    expect(um).toBe("[2026-11-12] cliente sem RG");
    expect(acrescentarAoRegistro(um, "2026-11-13", "enviou a certidão")).toBe(
      "[2026-11-12] cliente sem RG\n[2026-11-13] enviou a certidão",
    );
  });

  it("no teto do corpo, sai a entrada MAIS ANTIGA, nunca a nova", () => {
    let corpo: string | null = null;
    for (let i = 0; i < 10; i++) corpo = acrescentarAoRegistro(corpo, `2026-11-0${i}`, "x".repeat(900));
    expect(corpo!.length).toBeLessThanOrEqual(4000);
    expect(corpo).toContain("[2026-11-09]");
    expect(corpo).not.toContain("[2026-11-00]");
    expect(corpo!.startsWith("[")).toBe(true);
  });
});

describe("F2 — cabeçalho e entrada do registro", () => {
  it("a decisão do turno vai para o cabeçalho, em palavras", () => {
    expect(decisaoDoRegistro({ tipo: "agiu", ferramentas: 3, escritas: 1 })).toBe("mexeu no CRM");
    expect(decisaoDoRegistro({ tipo: "so_leu", porque: "escrita_recusada", ferramentas: 2 })).toBe("negócio encerrado: só sinalizou");
    expect(decisaoDoRegistro({ tipo: "so_leu", porque: "so_leitura", ferramentas: 2 })).toBe("não mudou nada");
    expect(decisaoDoRegistro({ tipo: "nada_a_fazer", porque: "modelo_nao_chamou_ferramenta" })).toBe("não mudou nada");
  });

  it("com vários negócios, a entrada começa pelo negócio de que trata", () => {
    const varios: ContextoDoOperador = {
      mensagens: [],
      cards: [card("b1", "lost", "7. Não avançou"), card("b2", "open", "3. Entendendo o caso", { ativo: true })],
      leadAtivo: "b2",
      semAtivoPorque: null,
    };
    expect(entradaDoRegistro(varios, "fato")).toBe('lead_id=b2, etapa "3. Entendendo o caso": fato');
    expect(entradaDoRegistro({ ...varios, leadAtivo: null, semAtivoPorque: "no_open_lead" }, "fato")).toBe(
      "2 negócios, nenhum aberto: fato",
    );
    expect(entradaDoRegistro({ ...varios, cards: [varios.cards[1]!] }, "fato")).toBe("fato");
  });
});

describe("QA R3 — CPF e telefone mascarados no código antes do registro", () => {
  it.each([
    ["CPF 123.456.789-09 enviado", "CPF [CPF] enviado"],
    ["cpf 12345678909", "cpf [CPF/telefone]"],
    ["ligar no (11) 98765-4321 amanhã", "ligar no [telefone] amanhã"],
    ["whats +55 11 98765-4321", "whats [telefone]"],
    ["fixo 3456-7890", "fixo [telefone]"],
  ])("%s", (entrada, saida) => {
    expect(mascararDadosSensiveis(entrada)).toBe(saida);
  });

  it("datas, anos, valores e o lead_id ficam intactos", () => {
    const texto =
      'lead_id=11111111-1111-4111-8111-111111111111, etapa "3. Entendendo o caso": saiu do emprego em 2019, parto em 2023; pediu R$ 1.500,00 em 10/11/2026';
    expect(mascararDadosSensiveis(texto)).toBe(texto);
  });
});

describe("QA C4 — escrita que falhou não é ação", () => {
  const efeitos = (mapa: Record<string, "produziu_efeito" | "falhou" | "incerto">) => ({
    desfechoDe: (n: string) => mapa[n] ?? ("nao_tentada" as const),
  });

  it("a única escrita falhou: so_leu / escrita_falhou", () => {
    expect(classificarDesfecho(["crm_get_contact", "crm_update_lead"], 0, efeitos({ crm_update_lead: "falhou" }))).toEqual({
      tipo: "so_leu",
      porque: "escrita_falhou",
      ferramentas: 2,
    });
  });

  it("uma falhou e outra produziu efeito: agiu, contando só a que rodou", () => {
    expect(
      classificarDesfecho(["crm_update_lead", "crm_move_lead_stage"], 0, efeitos({ crm_update_lead: "falhou", crm_move_lead_stage: "produziu_efeito" })),
    ).toEqual({ tipo: "agiu", ferramentas: 2, escritas: 1, escritasFalhadas: 1 });
  });

  it("efeito incerto conta como ação (não esconde o que pode ter sido gravado)", () => {
    expect(classificarDesfecho(["crm_update_lead"], 0, efeitos({ crm_update_lead: "incerto" }))).toMatchObject({ tipo: "agiu", escritas: 1 });
  });

  it("o event_log grava quantas escritas falharam", async () => {
    const inserts: unknown[][] = [];
    const pool = { query: vi.fn(async (_sql: string, params: unknown[]) => { inserts.push(params); return { rows: [] }; }) };
    await registrarDesfecho(
      pool as never,
      {
        tenantId: "org-1", leadId: "ct-1", jobId: "job-1", originJobId: null, conversationId: "cv-1", agentId: "ag-1",
        desfecho: { tipo: "so_leu", porque: "escrita_falhou", ferramentas: 1 },
        promessasDeclaradas: 0, dono: null, ferramentasChamadas: ["crm_update_lead"], houveCheckpoint: false,
        escritasFalhadas: 1,
      },
      { info: vi.fn(), warn: vi.fn() },
    );
    expect(JSON.parse(inserts[0]![2] as string)).toMatchObject({ desfecho: "so_leu", porque: "escrita_falhou", escritas_falhadas: 1 });
  });
});
