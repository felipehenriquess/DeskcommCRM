/**
 * FOLLOW-UP QUE ENVIA NO MODO ASSISTIDO — a flag `followup_envia_no_assistido`.
 *
 * O operador silencioso (agente `assisted` num canal em pré-go-live) não fala no
 * inbound: o gate barra antes de qualquer rascunho. Mas a régua de follow-up do
 * mesmo agente também morria: o `followup_turn` caía no MESMO gate (contato fora
 * da lista de teste) e, quando passava, virava rascunho em vez de mensagem.
 *
 * Com a flag LIGADA na versão do agente:
 *   - o `followup_turn` atravessa o gate SÓ quando o bloqueio é o da allowlist /
 *     pré-go-live (`bloqueioPorAllowlist`); opt-out, pessoa no comando, canal
 *     desativado etc. continuam barrando;
 *   - no assistido, o follow-up NÃO vira rascunho: segue o caminho de envio;
 *   - o inbound continua mudo e sem rascunho (o gate dele não muda).
 * Com a flag DESLIGADA, tudo é como antes, byte a byte.
 *
 * Harness de `assistido-roda-as-deteccoes.test.ts`, de propósito: o caminho de
 * PRODUÇÃO (`createInboundTurnHandler`, `runAgentTurn`) com as bordas dubladas.
 * Marcador de "seguiu para o envio": `setExecutionAgentOperation`, a primeira
 * chamada depois do `return` do assistido.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublishedAgentConfig } from '@/lib/agent-engine/agent/agent-config';

const mocks = vi.hoisted(() => ({
  router: vi.fn(),
  classify: vi.fn(),
  byId: vi.fn(),
  bySession: vi.fn(),
  conversationAgent: vi.fn(),
  draft: vi.fn(),
  passagem: vi.fn(),
  aviso: vi.fn(),
  avisoLendo: vi.fn(),
  cancel: vi.fn(),
  emHandoff: vi.fn(),
  elegibilidade: vi.fn(),
  leadContext: vi.fn(),
  operacao: vi.fn(),
}));

vi.mock('@/lib/agent-engine/agent/router-config', () => ({ loadActiveRouter: mocks.router }));
vi.mock('@/lib/agent-engine/agent/intent-classifier', () => ({ classifyIntent: mocks.classify }));
vi.mock('@/lib/agent-engine/agent/agent-config', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadPublishedAgentConfigById: mocks.byId,
  loadPublishedAgentConfig: mocks.bySession,
  loadConversationAgentConfig: mocks.conversationAgent,
  escolherAgenteDoNumero: async (...a: unknown[]) => ({ config: await (mocks.bySession as (...x: unknown[]) => unknown)(...a), motivo: 'primeiro_da_fila' }),
}));
vi.mock('@/lib/agent-engine/agent/reply-drafts', () => ({ generateReplyDraft: mocks.draft }));
vi.mock('@/lib/atendimento/fronteira-server', () => ({
  currentExecutionBoundary: () => undefined,
  setExecutionAgentOperation: mocks.operacao,
  guardServiceEffect: vi.fn(),
}));
vi.mock('@/lib/agent-engine/agent/human-handoff', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isLeadInHandoff: mocks.emHandoff,
  performHumanHandoff: mocks.passagem,
}));
vi.mock('@/lib/agent-engine/agent/aviso-de-escalacao', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  avisarLeadDaEscalacao: mocks.aviso,
  avisarLeadLendoOContato: mocks.avisoLendo,
}));
vi.mock('@/lib/agent-engine/cron/scheduler', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  cancelPendingCronsForLead: mocks.cancel,
}));
vi.mock('@/lib/agent-engine/edge/crm/get-lead-context', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLeadContext: mocks.leadContext,
}));
vi.mock('@/lib/escalacao/assunto-comercial', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(), comercialExigeHumano: vi.fn(async () => false),
}));
vi.mock('@/lib/agent-engine/guardrails/camadas-da-org', () => ({
  lerCamadasDaOrg: vi.fn(async () => ({})),
  camadaLigada: vi.fn(() => false),
}));
vi.mock('@/lib/agent-engine/agent/fuso-da-org', () => ({
  fusoDaOrganizacao: vi.fn(async () => 'UTC'),
}));
vi.mock('@/lib/ai/elegibilidade/consulta-pg', () => ({
  decidirElegibilidadeDaConversa: mocks.elegibilidade,
}));
vi.mock('@/lib/agent-engine/pacing/store', () => ({
  loadChannelKnobs: vi.fn(async () => ({ knobs: {} })),
}));
vi.mock('@/lib/agent-engine/pacing/engine', () => ({
  janelaDeEnvioAberta: () => true,
  proximaAberturaDaJanela: vi.fn(),
}));
vi.mock('@/lib/agent-engine/pacing/aviso-de-janela', () => ({
  resolverAvisoDeJanela: vi.fn(async () => 0),
  avisarJanelaFechada: vi.fn(),
}));
vi.mock('@/lib/agent-engine/agent/playbook', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadPlaybook: vi.fn(async () => ({ prompt: 'playbook' })),
  loadOrgMemory: vi.fn(async () => null),
  loadSkills: vi.fn(async () => []),
}));

import {
  createInboundTurnHandler,
  runAgentTurn,
  type InboundTurnDeps,
} from '@/lib/agent-engine/agent/inbound-turn';

const ids = {
  org: '12000000-0000-4000-8000-000000000001',
  contact: '12000000-0000-4000-8000-000000000002',
  conversation: '12000000-0000-4000-8000-000000000003',
  channel: '12000000-0000-4000-8000-000000000004',
  job: '12000000-0000-4000-8000-000000000005',
  mensagem: '12000000-0000-4000-8000-000000000006',
  evento: '12000000-0000-4000-8000-000000000007',
  followup: '12000000-0000-4000-8000-000000000008',
};

const inbound = {
  id: ids.job,
  organization_id: ids.org,
  contact_id: ids.contact,
  kind: 'inbound_turn',
  payload: {
    conversation_id: ids.conversation,
    contact_id: ids.contact,
    channel_session_id: ids.channel,
    inbound_message_id: ids.mensagem,
    crm_event_id: ids.evento,
  },
};

const followup = {
  id: ids.followup,
  organization_id: ids.org,
  contact_id: ids.contact,
  kind: 'followup_turn',
  payload: { conversation_id: ids.conversation, contact_id: ids.contact },
};

const send = vi.fn(async () => ({ kind: 'sent' }));
const deps = {
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  llmCfg: {},
  crmCfg: {},
  knobs: {},
  channel: () => ({ send }),
} as unknown as InboundTurnDeps;

function agente(flag: boolean): PublishedAgentConfig {
  return {
    agentId: 'A',
    versionId: 'version-A',
    operationRevision: '7',
    operationMode: 'assisted',
    pausedAt: null,
    handoffKeywords: [],
    followupEnviaNoAssistido: flag,
  } as unknown as PublishedAgentConfig;
}

const FORA_DA_LISTA = { permite: false, motivo: 'fora_da_lista_de_teste', bloqueioPorAllowlist: true };
const OPT_OUT = { permite: false, motivo: 'ai_opt_out', bloqueioPorAllowlist: false };

function pool(a: PublishedAgentConfig) {
  mocks.router.mockResolvedValue(null);
  mocks.byId.mockResolvedValue(a);
  mocks.bySession.mockResolvedValue(a);
  mocks.conversationAgent.mockResolvedValue(a);
  return {
    query: vi.fn(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('lead_checkpoints')) return { rows: [] };
      return { rows: [{ active_ai_agent_id: null, active_intent: null, body: 'oi' }] };
    }),
  };
}

async function turnoDeFollowup(p: ReturnType<typeof pool>, a: PublishedAgentConfig): Promise<void> {
  // O caminho de envio segue até o modelo, que este harness não tem: o que se
  // mede é ATÉ ONDE o turno chegou, não o desfecho da chamada ao modelo.
  await runAgentTurn(
    deps,
    followup as never,
    p as never,
    { workerId: 'w' },
    {
      resolvedAgent: { config: a, routerId: null, intentName: null, confidence: null, outcome: 'fallback' },
      channelSessionId: ids.channel,
      conversationId: ids.conversation,
      buildOpening: () => '',
    } as never,
  ).catch(() => undefined);
}

function pulouPeloGate(): boolean {
  const info = (deps.log.info as ReturnType<typeof vi.fn>).mock.calls;
  return info.some(([msg]) => msg === 'turno pulado — conversa não elegível para IA');
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.emHandoff.mockResolvedValue(false);
  mocks.elegibilidade.mockResolvedValue({ permite: true, motivo: 'gate_aberto', bloqueioPorAllowlist: false });
  mocks.leadContext.mockResolvedValue({
    ok: true,
    tokenCount: 12,
    lgpd: { isAnonymized: false },
    context: {
      lead_id: ids.contact,
      contact: { name: 'Cliente', phone: null, email: null, tags: [], is_blocked: false },
      conversation_id: ids.conversation,
      last_human_decision: null,
      messages: [{ direction: 'inbound', body: 'oi, tudo bem?' }],
    },
  });
});

describe('flag followup_envia_no_assistido', () => {
  it('(1) inbound com a flag, contato fora da lista de teste: mudo e SEM rascunho', async () => {
    mocks.elegibilidade.mockResolvedValue(FORA_DA_LISTA);
    const p = pool(agente(true));
    await createInboundTurnHandler(deps)(inbound as never, p as never, { workerId: 'w' });

    expect(mocks.draft, 'o inbound do operador silencioso não pode ganhar rascunho').not.toHaveBeenCalled();
    expect(send, 'o inbound do operador silencioso não pode enviar').not.toHaveBeenCalled();
    expect(mocks.operacao).not.toHaveBeenCalled();
  });

  it('(2) follow-up com a flag, bloqueio SÓ de allowlist: passa o gate e segue para o envio, sem rascunho', async () => {
    mocks.elegibilidade.mockResolvedValue(FORA_DA_LISTA);
    const a = agente(true);
    const p = pool(a);
    await turnoDeFollowup(p, a);

    expect(pulouPeloGate(), 'o follow-up com a flag não pode parar no bloqueio de allowlist').toBe(false);
    expect(mocks.draft, 'com a flag o follow-up não vira rascunho').not.toHaveBeenCalled();
    expect(mocks.operacao, 'o turno não chegou ao caminho de envio').toHaveBeenCalledTimes(1);
  });

  it('(3) follow-up com a flag, mas veto que NÃO é de allowlist (opt-out): barra', async () => {
    mocks.elegibilidade.mockResolvedValue(OPT_OUT);
    const a = agente(true);
    const p = pool(a);
    await turnoDeFollowup(p, a);

    expect(pulouPeloGate()).toBe(true);
    expect(mocks.draft).not.toHaveBeenCalled();
    expect(mocks.operacao).not.toHaveBeenCalled();
  });

  it('(4a) flag DESLIGADA, bloqueio de allowlist: barra como hoje', async () => {
    mocks.elegibilidade.mockResolvedValue(FORA_DA_LISTA);
    const a = agente(false);
    const p = pool(a);
    await turnoDeFollowup(p, a);

    expect(pulouPeloGate()).toBe(true);
    expect(mocks.draft).not.toHaveBeenCalled();
    expect(mocks.operacao).not.toHaveBeenCalled();
  });

  it('(4b) flag DESLIGADA, gate aberto, assistido: vira rascunho como hoje', async () => {
    const a = agente(false);
    const p = pool(a);
    await turnoDeFollowup(p, a);

    expect(mocks.draft).toHaveBeenCalledTimes(1);
    expect(mocks.operacao).not.toHaveBeenCalled();
  });

  it('(2b) flag LIGADA, gate aberto, assistido: o follow-up também não vira rascunho', async () => {
    const a = agente(true);
    const p = pool(a);
    await turnoDeFollowup(p, a);

    expect(mocks.draft).not.toHaveBeenCalled();
    expect(mocks.operacao).toHaveBeenCalledTimes(1);
  });

  it('agente PAUSADO com a flag: o follow-up não sai', async () => {
    mocks.elegibilidade.mockResolvedValue(FORA_DA_LISTA);
    const a = { ...agente(true), pausedAt: '2026-11-11T16:21:00Z' } as PublishedAgentConfig;
    const p = pool(a);
    await turnoDeFollowup(p, a);

    expect(mocks.draft).not.toHaveBeenCalled();
    expect(mocks.operacao).not.toHaveBeenCalled();
  });
});
