/**
 * OPS-95 — o Operador também roda com o agente em modo ASSISTIDO.
 *
 * Medido em produção (13/11/2026, Talita e José, agentes `assisted`): os 40
 * turnos do Operador receberam `service_boundary_stale` em TODA ferramenta do
 * CRM, leitura inclusive. O turno do Operador registra a operação do agente
 * (`setExecutionAgentOperation`); `guardServiceTools` faz cada ferramenta
 * passar por `guardServiceEffect` → `assertAgentOperationPg`, e a guarda exigia
 * `operation_mode = 'automatic'`.
 *
 * O modo assistido existe para que a RESPOSTA AO CLIENTE passe por aprovação.
 * O Operador não fala com o cliente (não tem ferramenta de envio); só organiza
 * o CRM. Por isso ele não exige `automatic`. As outras guardas continuam:
 * agente pausado, arquivado, versão ou revisão trocadas no meio do turno.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { FORA_DO_OPERADOR, maoDoOperador } from "@/lib/agent-engine/agent/entrega-de-capacidade";
import { BLOCKED_TOOL_IDS } from "@/lib/agent-engine/edge/crm/mcp-tools";
import { TOOL_CATALOG } from "@/lib/mcp/tools/catalog";
import { assertAgentOperationPg, type AgentOperationContext } from "@/lib/ai/agents/operation";
import { guardServiceTools, setExecutionAgentOperation, withServiceJob } from "@/lib/atendimento/fronteira-server";
import type { JobRow, Queryable } from "@/lib/agent-engine/queue/queue";

const BOUNDARY = {
  organization_id: "org",
  contact_id: "contact",
  conversation_id: "conversation",
  service_revision: 1,
  demanda_id: "demand",
  demanda_revision: 1,
  status: "open",
  demanda_fechada_em: null,
};

type Agente = {
  published_version_id: string | null;
  operation_revision: string;
  operation_mode: string;
  paused_at: string | null;
  archived_at: string | null;
};
const ASSISTIDO: Agente = {
  published_version_id: "v1",
  operation_revision: "7",
  operation_mode: "assisted",
  paused_at: null,
  archived_at: null,
};

function banco(agente: Agente): Queryable {
  return {
    query: async (sql: string) => ({
      rows: [sql.includes("from ai_agents") ? agente : sql.includes("from job_queue") ? { current: true } : BOUNDARY],
    }),
  } as unknown as Queryable;
}

const job = (kind: string) =>
  ({
    id: "job",
    locked_by: "worker",
    claim_acquired_at: "2026-11-13T00:00:00Z",
    organization_id: "org",
    contact_id: "contact",
    kind,
    payload: { service_boundary: BOUNDARY },
  }) as unknown as JobRow;

const OPERACAO: AgentOperationContext = { organizationId: "org", agentId: "ag", versionId: "v1", revision: "7" };
const OPERACAO_DO_OPERADOR: AgentOperationContext = { ...OPERACAO, exigeModoAutomatico: false };

/** Roda UMA ferramenta de escrita pelo envoltório real, no turno dado; devolve se a escrita aconteceu. */
async function escreve(agente: Agente, kind: string, operacao: AgentOperationContext): Promise<boolean> {
  let escreveu = false;
  await withServiceJob(banco(agente), job(kind), async () => {
    setExecutionAgentOperation(operacao);
    const tools = guardServiceTools({
      crm_move_lead_stage: {
        inputSchema: {} as never,
        execute: async () => {
          escreveu = true;
          return { ok: true };
        },
      },
    });
    await tools!.crm_move_lead_stage!.execute!({}, {} as never);
  });
  return escreveu;
}

describe("o Operador em agente assistido", () => {
  it("chama a ferramenta e a escrita acontece", async () => {
    expect(await escreve(ASSISTIDO, "operator_turn", OPERACAO_DO_OPERADOR)).toBe(true);
  });

  it.each([
    ["pausado", { paused_at: "2026-11-13T00:00:00Z" }],
    ["arquivado", { archived_at: "2026-11-13T00:00:00Z" }],
    ["versão trocada", { published_version_id: "v2" }],
    ["revisão trocada", { operation_revision: "8" }],
  ])("agente %s continua barrando o Operador", async (_nome, mudanca) => {
    await expect(escreve({ ...ASSISTIDO, ...mudanca }, "operator_turn", OPERACAO_DO_OPERADOR)).rejects.toThrow(
      "service_boundary_stale",
    );
  });
});

describe("a resposta ao cliente em agente assistido continua barrada", () => {
  it("turno de resposta (inbound_turn) com a operação de sempre: a escrita não acontece", async () => {
    await expect(escreve(ASSISTIDO, "inbound_turn", OPERACAO)).rejects.toThrow("service_boundary_stale");
  });

  it("a guarda do envio (send-message/before-send) exige automatic", async () => {
    await expect(assertAgentOperationPg(banco(ASSISTIDO), OPERACAO)).rejects.toThrow("service_boundary_stale");
    await expect(
      assertAgentOperationPg(banco({ ...ASSISTIDO, operation_mode: "automatic" }), OPERACAO),
    ).resolves.toBeUndefined();
  });
});

describe("fiação", () => {
  it("só o Operador e o follow-up com a flag abrem mão de automatic", () => {
    const fonte = (f: string) => readFileSync(join(process.cwd(), f), "utf8");
    const operador = fonte("lib/agent-engine/agent/operator-turn.ts");
    const bloco = operador.slice(operador.indexOf("setExecutionAgentOperation({"));
    expect(bloco.slice(0, bloco.indexOf("});"))).toContain("exigeModoAutomatico: false");
    // No turno de resposta, só condicionado à flag do follow-up (OPS-82 B2).
    const resposta = fonte("lib/agent-engine/agent/inbound-turn.ts");
    expect(resposta.match(/exigeModoAutomatico/g)).toHaveLength(1);
    expect(resposta).toContain("...(followupEnviaNoAssistido ? { exigeModoAutomatico: false } : {})");
  });
});

describe("sem exigir automatic, o Operador continua sem como falar com o cliente", () => {
  it("crm_start_conversation_and_send nunca chega à mão do Operador", () => {
    // Antes, em agente assistido, era a guarda de `automatic` que barrava esta
    // ferramenta no turno do Operador. Sem a guarda, a barreira passa a ser a
    // ausência da ferramenta — que vale também para agente automático.
    const mao = maoDoOperador({ operatorToolIds: ["crm_start_conversation_and_send", "crm_move_lead_stage"] });
    expect(mao.toolIds).toEqual(["crm_move_lead_stage"]);
  });
});

/**
 * Ferramentas que fazem o cliente receber algo — agora ou DEPOIS, por outro
 * caminho (QA, 13/11/2026). Verificado no catálogo e nos handlers:
 * - envio direto: crm_send_whatsapp_message, crm_start_conversation_and_send;
 * - rascunho que uma pessoa envia: crm_create_conversation_draft;
 * - sugestão de retomar contato, enviada após aprovação: crm_propose_reactivation;
 * - follow-up: crm_schedule_followup, crm_enroll_followup_flow;
 * - agenda (convite, aviso, lembrete; o comparecimento dispara a recuperação de
 *   quem faltou): crm_book_appointment, crm_find_and_book_appointment,
 *   crm_reschedule_appointment, crm_confirm_appointment, crm_cancel_appointment,
 *   crm_set_appointment_outcome;
 * - regra automática ligada pode falar com o cliente: crm_set_automation_rule_active;
 * - devolver a conversa à IA (a IA volta a responder): crm_resume_ai_attendance;
 * - passagem a humano (avisa o cliente): crm_request_human_handoff.
 */
const GERA_MENSAGEM = [
  "crm_send_whatsapp_message",
  "crm_start_conversation_and_send",
  "crm_create_conversation_draft",
  "crm_propose_reactivation",
  "crm_schedule_followup",
  "crm_enroll_followup_flow",
  "crm_book_appointment",
  "crm_find_and_book_appointment",
  "crm_reschedule_appointment",
  "crm_confirm_appointment",
  "crm_cancel_appointment",
  "crm_set_appointment_outcome",
  "crm_set_automation_rule_active",
  "crm_resume_ai_attendance",
  "crm_request_human_handoff",
];

describe("nenhuma ferramenta que gera mensagem ao cliente chega ao Operador", () => {
  it("todas existem no catálogo (nome real, não suposto)", () => {
    const nomes = new Set(TOOL_CATALOG.map((e) => e.name));
    expect(GERA_MENSAGEM.filter((n) => !nomes.has(n))).toEqual([]);
  });

  it("com TODO o catálogo marcado na lista do Operador, nenhuma chega à mão dele", () => {
    const tudo = TOOL_CATALOG.map((e) => e.name);
    const mao = maoDoOperador({ operatorToolIds: tudo }).toolIds.filter((n) => !BLOCKED_TOOL_IDS.has(n));
    expect(mao.filter((n) => GERA_MENSAGEM.includes(n))).toEqual([]);
    // O resto do catálogo continua à disposição (organizar o CRM).
    for (const n of ["crm_move_lead_stage", "crm_update_lead", "crm_list_leads", "crm_cancel_followup", "crm_close_human_case"]) {
      expect(mao).toContain(n);
    }
  });

  it("a tela esconde as mesmas do seletor do Operador (FORA_DO_OPERADOR)", () => {
    for (const n of GERA_MENSAGEM.filter((n) => !BLOCKED_TOOL_IDS.has(n))) expect(FORA_DO_OPERADOR).toContain(n);
  });
});
