-- manifest: **Chave por agente do Operador:** `ai_agent_versions.organizar_com_atendimento_humano boolean not null default false` — a opção "organizar o card também quando uma pessoa atende ou responde pelo celular", por versão como as demais opções do agente. DESLIGADA por padrão: toda versão existente nasce `false` e o Operador segue pulando lead em atendimento humano, idêntico a antes. `fn_ai_agent_version_content_immutable` passa a cobrir a coluna — corpo copiado da última definição em vigor (9052) mais a linha; sem ela uma versão publicada ficaria editável nesse campo. Nenhuma função nova em `public`. Idempotente; espelho no apêndice do `supabase/baseline.sql`, antes da VARREDURA anon (0116).
-- ============================================================================
-- 9242 — CHAVE DO OPERADOR: `organizar_com_atendimento_humano` por versão.
--
-- Depois que uma pessoa assume a conversa (ou responde pelo celular), o Operador
-- sempre pulou o lead: a IA não mexe no CRM de quem um humano atende. Esta chave
-- deixa o dono escolher, por agente, que o Operador organize o card mesmo assim
-- (etapa, tags, campos; nunca envia mensagem, nunca apura promessa nem abre aviso).
--
-- `default false` e `not null`: o `add column` preenche toda versão existente com
-- `false`, e nenhum agente muda de comportamento. Ligar é escolha explícita do dono,
-- por VERSÃO (como as demais opções do agente), com trilha no histórico de versões.
--
-- O corpo do trigger abaixo é DERIVADO da última definição em vigor (9052) mais a
-- linha de `organizar_com_atendimento_humano`: partir de uma cópia velha apagaria
-- as colunas que as migrations seguintes cobriram.
-- ============================================================================

alter table public.ai_agent_versions
  add column if not exists organizar_com_atendimento_humano boolean not null default false;

comment on column public.ai_agent_versions.organizar_com_atendimento_humano is
  'Migration 9242. O Operador organiza o card (etapa, tags, campos) também quando uma '
  'pessoa atende a conversa ou responde pelo celular. Desligado (padrão): o Operador pula '
  'o lead em atendimento humano. Nunca envia mensagem. Lido em '
  'lib/agent-engine/agent/agent-config.ts e usado em operator-turn.ts, inbound-turn.ts e lib/waha/ingest.ts.';

create or replace function fn_ai_agent_version_content_immutable() returns trigger
-- search_path fixo na PRÓPRIA definição: um create or replace sem a cláusula
-- apaga o alter function ... set search_path da 0521 (invariante
-- tests/invariants/avisos-do-security-advisor.test.ts).
language plpgsql set search_path = '' as $fn$
begin
  if old.status <> 'draft' and (
       new.system_prompt          is distinct from old.system_prompt
    or new.provider               is distinct from old.provider
    or new.model                  is distinct from old.model
    or new.credential_id          is distinct from old.credential_id
    or new.tool_ids               is distinct from old.tool_ids
    or new.trigger_config         is distinct from old.trigger_config
    or new.channel_session_id     is distinct from old.channel_session_id
    or new.max_steps              is distinct from old.max_steps
    or new.token_budget           is distinct from old.token_budget
    or new.cost_budget_cents      is distinct from old.cost_budget_cents
    or new.history_message_window is distinct from old.history_message_window
    or new.history_token_window   is distinct from old.history_token_window
    or new.handoff_keywords       is distinct from old.handoff_keywords
    or new.handoff_tool_enabled   is distinct from old.handoff_tool_enabled
    or new.handoff_legal_enabled  is distinct from old.handoff_legal_enabled
    or new.followup               is distinct from old.followup
    or new.multimodal_input       is distinct from old.multimodal_input
    or new.video_frames_enabled   is distinct from old.video_frames_enabled
    or new.image_vision_enabled   is distinct from old.image_vision_enabled
    or new.split_messages         is distinct from old.split_messages
    or new.split_max_chars        is distinct from old.split_max_chars
    or new.cases_enabled          is distinct from old.cases_enabled
    or new.operator_enabled       is distinct from old.operator_enabled
    or new.operator_model         is distinct from old.operator_model
    or new.operator_tool_ids      is distinct from old.operator_tool_ids
    or new.pipeline_ids           is distinct from old.pipeline_ids
    or new.knowledge_source_ids   is distinct from old.knowledge_source_ids
    or new.skill_names            is distinct from old.skill_names
    or new.proposal_ai_draft_enabled is distinct from old.proposal_ai_draft_enabled
    or new.inbound_debounce_ms    is distinct from old.inbound_debounce_ms
    or new.reply_min_interval_ms  is distinct from old.reply_min_interval_ms
    or new.organizar_com_atendimento_humano is distinct from old.organizar_com_atendimento_humano
    or new.voz_enabled            is distinct from old.voz_enabled
    or new.voz_quando             is distinct from old.voz_quando
    or new.reserve_provider       is distinct from old.reserve_provider
    or new.reserve_model          is distinct from old.reserve_model
    or new.version_number         is distinct from old.version_number
    or new.agent_id               is distinct from old.agent_id
    or new.organization_id        is distinct from old.organization_id
  ) then
    raise exception 'ai_agent_versions % é imutável (status=%): mudança de conteúdo = versão draft nova; rollback = revert (clona + publica)',
      old.id, old.status;
  end if;
  return new;
end;
$fn$;
