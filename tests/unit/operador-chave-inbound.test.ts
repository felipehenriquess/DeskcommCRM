/**
 * CHAVE `organizar_com_atendimento_humano` — o inbound_turn de lead em atendimento humano e a espera de 60 s.
 *
 * Chave desligada (padrão): o turno sai calado, como antes. Ligada: enfileira `operator_turn`
 * com a MESMA regra do caminho do celular — se já há `operator_turn` pendente para o contato
 * não enfileira; senão agenda com `runAfter` = agora + 60 s. O Conversador segue calado.
 *
 * Harness de mocks: o de `assistido-respeita-o-gate.test.ts`, mudando só a variável em teste.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublishedAgentConfig } from '@/lib/agent-engine/agent/agent-config';

const mocks = vi.hoisted(() => ({
  router: vi.fn(), classify: vi.fn(), byId: vi.fn(), bySession: vi.fn(), conversationAgent: vi.fn(),
  draft: vi.fn(), operation: vi.fn(), handoff: vi.fn(), elegibilidade: vi.fn(), enqueue: vi.fn(),
}));
vi.mock('@/lib/agent-engine/agent/router-config', () => ({ loadActiveRouter: mocks.router }));
vi.mock('@/lib/agent-engine/agent/intent-classifier', () => ({ classifyIntent: mocks.classify }));
vi.mock('@/lib/agent-engine/agent/agent-config', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  loadPublishedAgentConfigById: mocks.byId, loadPublishedAgentConfig: mocks.bySession,
  loadConversationAgentConfig: mocks.conversationAgent,
  escolherAgenteDoNumero: async (...a: unknown[]) => ({ config: await (mocks.bySession as (...x: unknown[]) => unknown)(...a), motivo: 'primeiro_da_fila' }),
}));
vi.mock('@/lib/agent-engine/agent/reply-drafts', () => ({ generateReplyDraft: mocks.draft }));
vi.mock('@/lib/atendimento/fronteira-server', () => ({
  currentExecutionBoundary: () => undefined, setExecutionAgentOperation: mocks.operation,
  guardServiceEffect: vi.fn(),
}));
vi.mock('@/lib/agent-engine/agent/human-handoff', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(), isLeadInHandoff: mocks.handoff,
}));
vi.mock('@/lib/agent-engine/queue/queue', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(), enqueueJob: mocks.enqueue,
}));
vi.mock('@/lib/escalacao/assunto-comercial', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(), comercialExigeHumano: vi.fn(async () => false),
}));
vi.mock('@/lib/agent-engine/guardrails/camadas-da-org', () => ({
  lerCamadasDaOrg: vi.fn(async () => ({})), camadaLigada: vi.fn(() => false),
}));
vi.mock('@/lib/agent-engine/agent/fuso-da-org', () => ({ fusoDaOrganizacao: vi.fn(async () => 'UTC') }));
vi.mock('@/lib/ai/elegibilidade/consulta-pg', () => ({ decidirElegibilidadeDaConversa: mocks.elegibilidade }));
vi.mock('@/lib/agent-engine/pacing/store', () => ({ loadChannelKnobs: vi.fn(async () => ({ knobs: {} })) }));
vi.mock('@/lib/agent-engine/pacing/engine', () => ({ janelaDeEnvioAberta: () => true, proximaAberturaDaJanela: vi.fn() }));
vi.mock('@/lib/agent-engine/pacing/aviso-de-janela', () => ({
  resolverAvisoDeJanela: vi.fn(async () => 0), avisarJanelaFechada: vi.fn(),
}));

import { createInboundTurnHandler, type InboundTurnDeps } from '@/lib/agent-engine/agent/inbound-turn';

const ids = {
  org: '11000000-0000-4000-8000-000000000001', contact: '11000000-0000-4000-8000-000000000002',
  conversation: '11000000-0000-4000-8000-000000000003', channel: '11000000-0000-4000-8000-000000000004',
  job: '11000000-0000-4000-8000-000000000005',
};
const job = {
  id: ids.job, organization_id: ids.org, contact_id: ids.contact, kind: 'inbound_turn',
  payload: { conversation_id: ids.conversation, contact_id: ids.contact, channel_session_id: ids.channel,
    inbound_message_id: '11000000-0000-4000-8000-000000000006', crm_event_id: '11000000-0000-4000-8000-000000000007' },
};
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const deps = { log, llmCfg: {}, crmCfg: {}, knobs: {} } as unknown as InboundTurnDeps;

const agente = (extra: Partial<PublishedAgentConfig> = {}): PublishedAgentConfig =>
  ({
    agentId: 'agente-1', versionId: 'version-1', operationRevision: '7', operationMode: 'assisted',
    pausedAt: null, handoffKeywords: [] as string[], operatorEnabled: true,
    organizarComAtendimentoHumano: false, ...extra,
  }) as PublishedAgentConfig;

function pool(a: PublishedAgentConfig | null, operatorPendente = false) {
  mocks.router.mockResolvedValue(null);
  mocks.byId.mockResolvedValue(a);
  mocks.bySession.mockResolvedValue(a);
  mocks.conversationAgent.mockResolvedValue(a);
  return {
    query: vi.fn(async (sql: string) =>
      String(sql).includes('job_queue')
        ? { rows: operatorPendente ? [{ one: 1 }] : [] }
        : { rows: [{ active_ai_agent_id: null, active_intent: null, body: 'oi' }] }),
  };
}

const rodar = (p: unknown) => createInboundTurnHandler(deps)(job as never, p as never, { workerId: 'worker' });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.handoff.mockResolvedValue(false);
  mocks.elegibilidade.mockResolvedValue({ permite: true, motivo: 'gate_aberto' });
  mocks.enqueue.mockResolvedValue({ job: { id: 'op-1' }, deduped: false });
});

const ligada = (extra: Partial<PublishedAgentConfig> = {}) => agente({ organizarComAtendimentoHumano: true, ...extra } as never);

describe('lead em atendimento humano — chave DESLIGADA (padrão)', () => {
  it('não enfileira nada e o Conversador segue calado (idêntico a antes)', async () => {
    mocks.handoff.mockResolvedValue(true);
    await rodar(pool(agente()));
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.draft).not.toHaveBeenCalled();
    expect(mocks.elegibilidade).not.toHaveBeenCalled();
  });
});

describe('lead em atendimento humano — chave LIGADA', () => {
  it('sem operator_turn pendente: enfileira com runAfter = agora + 60 s, e o Conversador segue calado', async () => {
    mocks.handoff.mockResolvedValue(true);
    const antes = Date.now();
    await rodar(pool(ligada()));

    expect(mocks.enqueue).toHaveBeenCalledOnce();
    const [, org, entrada] = mocks.enqueue.mock.calls[0]!;
    expect(org).toBe(ids.org);
    expect(entrada).toMatchObject({
      kind: 'operator_turn',
      leadId: ids.contact,
      sourceEventId: ids.job,
      payload: { conversation_id: ids.conversation, origin_job_id: ids.job, agent_id: 'agente-1', trigger: 'handoff' },
    });
    const espera = (entrada.runAfter as Date).getTime() - antes;
    expect(espera).toBeGreaterThanOrEqual(60_000);
    expect(espera).toBeLessThan(65_000);
    expect(mocks.draft).not.toHaveBeenCalled();
    expect(mocks.elegibilidade).not.toHaveBeenCalled();
  });

  it('já há operator_turn pendente para o contato: ABORTA (a mensagem entra de carona)', async () => {
    mocks.handoff.mockResolvedValue(true);
    await rodar(pool(ligada(), true));
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it('papel do Operador desligado → nada é enfileirado', async () => {
    mocks.handoff.mockResolvedValue(true);
    await rodar(pool(ligada({ operatorEnabled: false })));
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it('sem agente publicado no canal → nada é enfileirado', async () => {
    mocks.handoff.mockResolvedValue(true);
    await rodar(pool(null));
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it('falha ao enfileirar NÃO derruba o turno (e vira log de erro)', async () => {
    mocks.handoff.mockResolvedValue(true);
    mocks.enqueue.mockRejectedValue(new Error('connection terminated'));
    await expect(rodar(pool(ligada()))).resolves.toBeUndefined();
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('operador silencioso NÃO foi enfileirado'),
      expect.objectContaining({ origem: 'handoff' }),
    );
  });
});
