/**
 * A CHAVE "ORGANIZAR O CARD TAMBÉM QUANDO UMA PESSOA ATENDE" — a tela e o schema.
 *
 * `ai_agent_versions.organizar_com_atendimento_humano` (padrão DESLIGADA): com ela
 * ligada, o Operador organiza o card (etapa, tags, campos) mesmo quando uma pessoa
 * atende ou responde pelo celular. Desligada, nada muda em relação a antes.
 *
 * O que estes casos travam:
 *   - a chave existe na aba de Operação, nasce DESLIGADA e só aparece com o Operador ligado;
 *   - ligar e salvar grava `true` no rascunho; desligar grava `false`;
 *   - versão de antes da migration (sem a coluna) abre desligada e salva `false`;
 *   - a ajuda diz o que a chave faz e o que NÃO faz (nunca envia mensagem ao cliente);
 *   - o schema aceita a chave nos dois formatos (criação com padrão, patch opcional).
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

const ORG = "33333333-3333-4333-8333-333333333333";
const AGENTE = "44444444-4444-4444-8444-444444444444";
const CREDENCIAL = "11111111-1111-4111-8111-111111111111";
const CANAL = "22222222-2222-4222-8222-222222222222";

const acoes = vi.hoisted(() => ({ salvar: vi.fn(), publicar: vi.fn(), criar: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  usePathname: () => `/app/ai/agents/${AGENTE}`,
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));
vi.mock("@/app/app/ai/agents/[id]/_actions", () => ({
  saveAgentDraftAction: acoes.salvar,
  publishAgentAction: acoes.publicar,
  createMcpAgentAction: acoes.criar,
}));

import { AgentForm } from "@/app/app/ai/agents/[id]/_components/AgentForm";
import { versionCreateSchema, versionPatchSchema } from "@/lib/ai/agents/validation";

const AGENTE_ROW = {
  id: AGENTE,
  organization_id: ORG,
  name: "Recepção",
  description: "atende quem chega",
  priority: 3,
  model: "claude-sonnet-5",
  system_prompt: "x",
  is_active: true,
  is_default: false,
  config: {},
  guardrails: [],
  active_kb_version_id: null,
  kind: "mcp_agent",
  published_version_id: "v1",
  archived_at: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const VERSAO_BASE = {
  id: "v1",
  organization_id: ORG,
  agent_id: AGENTE,
  version_number: 1,
  status: "published",
  system_prompt: "Você é a recepção da clínica. Atenda com educação.",
  provider: "anthropic",
  model: "claude-sonnet-5",
  credential_id: CREDENCIAL,
  tool_ids: [],
  channel_session_id: CANAL,
  max_steps: 10,
  token_budget: 50000,
  cost_budget_cents: 50,
  history_message_window: 20,
  history_token_window: 8000,
  handoff_keywords: [],
  handoff_tool_enabled: true,
  cases_enabled: false,
  split_messages: false,
  split_max_chars: 600,
  followup: { enabled: false, flow_pointer_ids: [] },
  operator_enabled: true,
  operator_model: null,
  operator_tool_ids: [],
  pipeline_ids: [],
  knowledge_source_ids: [],
  trigger_config: null,
  published_at: "2026-01-01T00:00:00Z",
  superseded_at: null,
  created_at: "2026-01-01T00:00:00Z",
  created_by: null,
};

function abrir(extra: Record<string, unknown> = {}) {
  const versao = { ...VERSAO_BASE, ...extra };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <QueryClientProvider client={qc}>
      <AgentForm
        mode="edit"
        agent={AGENTE_ROW as never}
        credentials={[{ id: CREDENCIAL, provider: "anthropic", label: "chave da casa", is_active: true }] as never}
        channelSessions={[{ id: CANAL, label: "WhatsApp da clínica", status: "WORKING" }] as never}
        draft={null}
        published={versao as never}
        base={versao as never}
        draftObsoleto={null}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByTestId("papel-operacao"));
  return container;
}

async function salvar(c: HTMLElement, tocarNoNome = false) {
  if (tocarNoNome) {
    // O botão só habilita com o rascunho sujo: mexer no nome é o jeito neutro de sujá-lo.
    fireEvent.change(c.querySelector("#name") as HTMLInputElement, { target: { value: "Recepção 2" } });
  }
  fireEvent.click(screen.getByRole("button", { name: /salvar rascunho/i }));
  await waitFor(() => expect(acoes.salvar).toHaveBeenCalled());
  return acoes.salvar.mock.calls[0]?.[1] as Record<string, unknown>;
}

const chave = (c: HTMLElement) => c.querySelector("#organizar_com_atendimento_humano") as HTMLElement | null;

describe("chave organizar_com_atendimento_humano — a tela", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    acoes.salvar.mockResolvedValue({ ok: true, data: { version_id: "v2", version_number: 2 } });
  });

  it("existe na aba de Operação e nasce DESLIGADA (versão sem a coluna)", () => {
    const c = abrir();
    const el = chave(c);
    expect(el, "a chave não existe na tela").not.toBeNull();
    expect(el).toHaveAttribute("aria-checked", "false");
  });

  it("só aparece com o Operador ligado", () => {
    const c = abrir({ operator_enabled: false });
    expect(chave(c)).toBeNull();
  });

  it("a ajuda diz o que faz e que nunca envia mensagem", () => {
    abrir();
    const ajuda = screen.getByTestId("operador-atendimento-humano-ajuda").textContent ?? "";
    expect(ajuda).toContain("uma pessoa");
    expect(ajuda).toContain("nunca envia mensagem");
  });

  it("versão sem a coluna salva false", async () => {
    const c = abrir();
    expect(await salvar(c, true)).toHaveProperty("organizar_com_atendimento_humano", false);
  });

  it("ligar e salvar grava true no rascunho", async () => {
    const c = abrir();
    fireEvent.click(chave(c)!);
    expect(chave(c)).toHaveAttribute("aria-checked", "true");
    expect(await salvar(c)).toHaveProperty("organizar_com_atendimento_humano", true);
  });

  it("desligar uma versão que veio ligada grava false", async () => {
    const c = abrir({ organizar_com_atendimento_humano: true });
    expect(chave(c)).toHaveAttribute("aria-checked", "true");
    fireEvent.click(chave(c)!);
    expect(await salvar(c)).toHaveProperty("organizar_com_atendimento_humano", false);
  });
});

describe("chave organizar_com_atendimento_humano — o schema", () => {
  const BASE = {
    system_prompt: "Você é a recepção da clínica. Atenda com educação.",
    provider: "anthropic",
    model: "claude-sonnet-5",
    credential_id: CREDENCIAL,
    channel_session_id: CANAL,
  };

  it("criação sem a chave assume DESLIGADA", () => {
    const r = versionCreateSchema.parse(BASE);
    expect(r.organizar_com_atendimento_humano).toBe(false);
  });

  it("criação aceita true", () => {
    expect(versionCreateSchema.parse({ ...BASE, organizar_com_atendimento_humano: true }).organizar_com_atendimento_humano).toBe(true);
  });

  it("patch sem a chave NÃO a inclui (não zera uma chave ligada)", () => {
    expect(versionPatchSchema.parse({}).organizar_com_atendimento_humano).toBeUndefined();
  });

  it("patch com a chave a repassa", () => {
    expect(versionPatchSchema.parse({ organizar_com_atendimento_humano: true }).organizar_com_atendimento_humano).toBe(true);
  });

  it("rejeita valor que não é booleano", () => {
    expect(versionPatchSchema.safeParse({ organizar_com_atendimento_humano: "sim" }).success).toBe(false);
  });
});
