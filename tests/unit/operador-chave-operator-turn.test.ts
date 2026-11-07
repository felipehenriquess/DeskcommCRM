/**
 * CHAVE `organizar_com_atendimento_humano` — o `operator_turn` em lead com atendimento humano.
 *
 * Desligada (padrão): handoff pula o Operador, exatamente como antes da chave.
 * Ligada: o Operador RODA e organiza o card, mas NÃO apura promessa nem abre aviso
 * na Central (quem assumiu já está olhando a conversa).
 *
 * O que NÃO mudou (e tem controle aqui): agente PAUSADO continua barrando, papel
 * DESLIGADO continua sem rodar, e o Operador só recebe as ferramentas dele
 * (`operator_tool_ids`) — sem `send_message`, então nunca fala com o lead.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublishedAgentConfig } from '@/lib/agent-engine/agent/agent-config';

const mocks = vi.hoisted(() => ({
  handoff: vi.fn(), byId: vi.fn(), mcp: vi.fn(), model: vi.fn(), cleanup: vi.fn(), operation: vi.fn(),
}));
vi.mock('@/lib/agent-engine/agent/human-handoff', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(), isLeadInHandoff: mocks.handoff,
}));
vi.mock('@/lib/agent-engine/agent/agent-config', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(), loadPublishedAgentConfigById: mocks.byId,
}));
vi.mock('@/lib/agent-engine/edge/crm/mcp-tools', () => ({ buildMcpTurnTools: mocks.mcp }));
vi.mock('@/lib/agent-engine/edge/llm/run-model-call', () => ({ runModelCall: mocks.model }));
vi.mock('@/lib/agent-engine/agent/fuso-da-org', () => ({ fusoDaOrganizacao: vi.fn(async () => 'UTC') }));
vi.mock('@/lib/atendimento/fronteira-server', () => ({
  currentExecutionBoundary: () => undefined, setExecutionAgentOperation: mocks.operation, guardServiceEffect: vi.fn(),
}));

import { createOperatorTurnHandler } from '@/lib/agent-engine/agent/operator-turn';
import type { InboundTurnDeps } from '@/lib/agent-engine/agent/inbound-turn';

const ids = {
  org: '22000000-0000-4000-8000-000000000001', contact: '22000000-0000-4000-8000-000000000002',
  conversation: '22000000-0000-4000-8000-000000000003', origin: '22000000-0000-4000-8000-000000000004',
  job: '22000000-0000-4000-8000-000000000005', agent: '22000000-0000-4000-8000-000000000006',
};
const job = {
  id: ids.job, organization_id: ids.org, contact_id: ids.contact, kind: 'operator_turn',
  payload: { conversation_id: ids.conversation, origin_job_id: ids.origin, agent_id: ids.agent, trigger: 'handoff' },
};
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const deps = { log, llmCfg: {}, crmCfg: {}, knobs: {} } as unknown as InboundTurnDeps;

const FERRAMENTAS = ['crm_move_lead_stage', 'crm_update_lead', 'crm_manage_tags', 'crm_save_lead_note'];
const agente = (extra: Partial<PublishedAgentConfig> = {}): PublishedAgentConfig =>
  ({
    agentId: ids.agent, versionId: 'v1', operationRevision: null, operationMode: 'assisted', pausedAt: null,
    operatorEnabled: true, organizarComAtendimentoHumano: false, operatorToolIds: FERRAMENTAS, operatorModel: null, model: 'm', maxSteps: 4,
    provider: 'openai', credentialId: 'cred-1', ...extra,
  }) as unknown as PublishedAgentConfig;

/** pool de mentira: nenhuma linha em lugar nenhum (sem checkpoint, sem card), e guarda o que foi escrito. */
const pool = () => ({ query: vi.fn(async () => ({ rows: [] })) });
const rodar = (p: ReturnType<typeof pool>) =>
  createOperatorTurnHandler(deps)(job as never, p as never, { workerId: 'worker' });

/** o `desfecho` que foi para o event_log neste turno. */
function desfechoGravado(p: ReturnType<typeof pool>): Record<string, unknown> | undefined {
  const chamada = (p.query.mock.calls as unknown as Array<[string, unknown[]?]>).find(([sql]) =>
    sql.includes("'agent.operator_turn'"),
  );
  const json = chamada?.[1]?.[2];
  return typeof json === 'string' ? (JSON.parse(json) as Record<string, unknown>) : undefined;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.handoff.mockResolvedValue(false);
  mocks.byId.mockResolvedValue(agente());
  mocks.cleanup.mockResolvedValue(undefined);
  mocks.mcp.mockResolvedValue({ tools: {}, toolIds: FERRAMENTAS, cleanup: mocks.cleanup });
  mocks.model.mockResolvedValue({ result: { steps: [{ toolCalls: [{ toolName: 'crm_move_lead_stage' }] }] } });
});

describe('chave DESLIGADA (padrão) — comportamento de antes', () => {
  it('handoff pula o Operador: não chama modelo e registra pulado/handoff_humano', async () => {
    mocks.handoff.mockResolvedValue(true);
    const p = pool();
    await rodar(p);
    expect(mocks.model, 'o Operador rodou em handoff com a chave desligada').not.toHaveBeenCalled();
    expect(desfechoGravado(p)).toMatchObject({ desfecho: 'pulado', porque: 'handoff_humano' });
  });

  it('sem handoff roda normalmente (controle positivo)', async () => {
    const p = pool();
    await rodar(p);
    expect(mocks.model).toHaveBeenCalledOnce();
    expect(desfechoGravado(p)).toMatchObject({ desfecho: 'agiu' });
  });
});

describe('chave LIGADA — o Operador organiza mesmo com atendimento humano', () => {
  beforeEach(() => {
    mocks.byId.mockResolvedValue(agente({ organizarComAtendimentoHumano: true } as never));
  });

  it('o Operador RODA e age em handoff', async () => {
    mocks.handoff.mockResolvedValue(true);
    const p = pool();
    await rodar(p);
    expect(mocks.model, 'handoff barrou o Operador com a chave ligada').toHaveBeenCalledOnce();
    expect(desfechoGravado(p)).toMatchObject({ desfecho: 'agiu', ferramentas_chamadas: ['crm_move_lead_stage'] });
    expect(mocks.cleanup).toHaveBeenCalledOnce();
  });

  it('só recebe a mão do Operador — ferramentas de CRM, e NENHUMA de envio', async () => {
    mocks.handoff.mockResolvedValue(true);
    await rodar(pool());
    const mao = mocks.mcp.mock.calls[0]![2] as { toolIds: string[] };
    expect(mao.toolIds).toEqual(FERRAMENTAS);
    expect(mao.toolIds.some(t => /send|message_to|whatsapp/i.test(t) && t !== 'crm_save_lead_note')).toBe(false);
  });

  it('em handoff NÃO apura promessa nem abre aviso; sem handoff a apuração roda (controle)', async () => {
    const comPromessa = () => ({
      query: vi.fn(async (sql: string) =>
        String(sql).includes('lead_checkpoints')
          ? { rows: [{ declaracao: { intencoes: [{ o_que: 'quer remarcar a consulta', evidencia: 'pode ser na terça?' }], promessas: [{ o_que: 'vou confirmar o horário e te retorno', prazo: '2026-08-11' }], nada_a_declarar: false } }] }
          : { rows: [] }),
    });
    const campos = (p: ReturnType<typeof comPromessa>) => desfechoGravado(p as never) as Record<string, unknown>;

    const semHandoff = comPromessa();
    await rodar(semHandoff as never);
    expect(campos(semHandoff).promessa_assumida_por ?? campos(semHandoff).promessa_sem_dono_porque, 'sem handoff a apuração tinha de rodar').not.toBeNull();

    vi.clearAllMocks();
    mocks.byId.mockResolvedValue(agente({ organizarComAtendimentoHumano: true } as never));
    mocks.cleanup.mockResolvedValue(undefined);
    mocks.mcp.mockResolvedValue({ tools: {}, toolIds: FERRAMENTAS, cleanup: mocks.cleanup });
    mocks.model.mockResolvedValue({ result: { steps: [{ toolCalls: [{ toolName: 'crm_move_lead_stage' }] }] } });
    mocks.handoff.mockResolvedValue(true);
    const emHandoff = comPromessa();
    await rodar(emHandoff as never);
    expect(mocks.model).toHaveBeenCalledOnce();
    expect(campos(emHandoff)).toMatchObject({ promessa_assumida_por: null, promessa_sem_dono_porque: null });
  });

  it('papel do Operador desligado continua sem rodar, mesmo com a chave ligada', async () => {
    mocks.handoff.mockResolvedValue(true);
    mocks.byId.mockResolvedValue(agente({ operatorEnabled: false, organizarComAtendimentoHumano: true } as never));
    const p = pool();
    await rodar(p);
    expect(mocks.model).not.toHaveBeenCalled();
  });

  it('agente PAUSADO continua barrando, mesmo com a chave ligada', async () => {
    mocks.handoff.mockResolvedValue(true);
    mocks.byId.mockResolvedValue(agente({ pausedAt: new Date('2026-11-01T00:00:00Z') as never, organizarComAtendimentoHumano: true } as never));
    await rodar(pool());
    expect(mocks.model).not.toHaveBeenCalled();
  });
});
