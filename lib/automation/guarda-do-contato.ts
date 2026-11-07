/**
 * As guardas COMPARTILHADAS por toda ação que manda mensagem para um contato:
 * existe, não está bloqueado, tem telefone, tem consentimento.
 *
 * Nasceu porque a mesma sequência de 3 `if`s vivia em `send-whatsapp.ts` e em
 * `send-ai-message.ts` — irmãs de propósito (mesmo comentário de cabeçalho:
 * "MESMAS guardas... reescrevê-las aqui faria a ação nova nascer sem o
 * conserto que a antiga acabou de receber"). O gate de consentimento nasceu
 * SÓ na primeira (achado 2026-08-25) e ficaria esquecido na segunda até
 * alguém notar — exatamente o "conserto por instância" que este repo já
 * pagou (ver `desfecho-do-envio.ts`, mesmo raciocínio para o desfecho do
 * envio). Um módulo só, as duas ações chamam.
 *
 * ═══ Por que a recusa é um gate FIXO, não uma `condition` declarável ═══
 *
 * Porque não pode ter exceção por regra mal configurada. Uma condição
 * declarável (`lib/automation/conditions.ts`) depende de quem a configura —
 * até o #2727, campo ausente + `neq` era verdadeiro —, e um admin pode
 * escrevê-la errado ou apagá-la, deixando passar exatamente o caso mais
 * perigoso. Invariante de conformidade fica em código, não em configuração
 * que um admin desliga sem querer.
 *
 * ═══ Por que ele lê `declined_at`, e NÃO a ausência de `granted_at` ═══
 *
 * Esta é a parte contra-intuitiva, e ela é medida, não opinada. O DEFAULT da
 * coluna `contacts.consent` (ver `supabase/baseline.sql`) já é
 *
 *     {"marketing": {"granted_at": null, "source": null, "version": null}, …}
 *
 * — ou seja, TODO contato do produto nasce com a mesma forma que uma recusa
 * deixaria. Bloquear por `granted_at` ausente bloqueia dois estados de uma vez:
 * "a pessoa disse não" e "**ninguém nunca perguntou**".
 *
 * E o segundo é a instalação inteira. Medido na `main` de 2026-08-26: o único
 * escritor de `consent.marketing.granted_at` em código de produção é o mapeador
 * do Respondi (`buildContactConsentGrant`, um call site), e não existe **nenhum**
 * controle de consentimento em `components/` ou `app/app/`. Um gate por ausência
 * faria toda automação de WhatsApp parar de enviar para lead de webhook
 * genérico, de importação, de criação manual e de inbound — sem tela para
 * consertar, e sem migração. Num produto self-host, isso é o cliente concluindo
 * que o produto quebrou.
 *
 * `declined_at` é a chave que só existe quando alguém respondeu NÃO
 * (`buildContactConsentDenial`, escrita pela ingestão). É sobre ela que a
 * guarda decide, e é o que torna verdadeira a promessa que a própria rota de
 * webhook já escrevia na `main`: a recusa registrada "pra quem olha o dossiê
 * saber POR QUE nenhuma automação de 1º toque disparou pra este lead".
 *
 * Coerente, além disso, com o gate de LGPD que este repositório já tem
 * (`lib/agent-engine/guardrails/lgpd/legal-basis.ts`): lá está escrito que
 * responder a quem te procurou NÃO é prospecção e não exige base legal de
 * prospecção — "do contrário todo 1º reply de inbound seria vetado". Quem
 * preencheu o seu formulário te procurou. Quem disse "não me mande mensagem",
 * não.
 *
 * ═══ Os dois formatos da recusa ═══
 *
 * `declined_at` não é mais a ÚNICA chave da recusa: a ficha do contato (o PATCH, e a fila de confirmação de dado)
 * grava a revogação como `{ granted: false }`, o formato que o export de LGPD lê, e esta guarda não a via — quem a
 * empresa registrou que disse não seguia recebendo. A régua dos dois formatos é `lib/lgpd/recusa-registrada.ts`, a
 * mesma da ação de e-mail, da elegibilidade das campanhas e da guarda da prospecção. A ausência continua não sendo
 * recusa, pelo motivo acima.
 */
import { CONVERSATION_TERMINAL_STATUSES } from "@/lib/schemas";
import type { ActionCtx } from "@/lib/automation/types";
import { recusaRegistrada } from "@/lib/lgpd/recusa-registrada";

export type MotivoDeBloqueio =
  | "no_contact"
  | "contact_blocked"
  | "no_phone"
  | "consent_declined"
  | "atendimento_humano";

export interface ContatoLiberadoParaEnvio {
  id: string;
  phone_number: string;
}

interface ContatoDoContexto {
  id: string;
  is_blocked?: boolean;
  phone_number?: string | null;
  consent?: unknown;
}

export type ResultadoDaGuarda =
  | { ok: true; contact: ContatoLiberadoParaEnvio }
  | { ok: false; reason: MotivoDeBloqueio };

/**
 * Corre as 4 guardas, na ordem que mais barato falha primeiro (nenhum dado
 * lido antes de saber que há contato). Devolve o contato tipado e estreito
 * (só o que o chamador precisa) quando passa; a razão do bloqueio quando não.
 */
export function checarGuardasDeContato(
  ctx: Pick<ActionCtx, "context"> & Partial<ActionCtx>,
): ResultadoDaGuarda {
  const contact = ctx.context.contact as ContatoDoContexto | undefined;
  if (!contact) return { ok: false, reason: "no_contact" };
  if (contact.is_blocked) return { ok: false, reason: "contact_blocked" };
  if (!contact.phone_number) return { ok: false, reason: "no_phone" };
  // Recusa registrada — não "grant ausente". Ver o cabeçalho. Nos DOIS formatos, `declined_at` da captação e
  // `granted: false` da ficha: `lib/lgpd/recusa-registrada.ts`.
  if (recusaRegistrada(contact.consent)) return { ok: false, reason: "consent_declined" };
  return { ok: true, contact: { id: contact.id, phone_number: contact.phone_number } };
}

/**
 * ═══ Mover o card NÃO dispara mensagem por cima de quem atende ═══
 *
 * Com a chave `organizar_com_atendimento_humano` do agente ligada, o Operador move o card
 * de etapa enquanto uma pessoa conversa com o cliente. Mover o card emite `lead.stage_changed`,
 * e uma regra de automação sobre ele pode mandar mensagem — que sairia POR CIMA do atendente.
 *
 * A recusa vale quando as DUAS condições são verdadeiras:
 *   1. o evento é mudança de etapa feita por um agente de IA (`metadata.actor_type = "ai_agent"`);
 *   2. o contato está em atendimento humano AGORA — a mesma pergunta de `isLeadInHandoff`
 *      (`force_human`, `ai_opt_out` ou conversa com `bot_silenced_until` no futuro e não terminal).
 *
 * É estreita de propósito: etapa movida por uma PESSOA (arrastar o card é decisão dela), por
 * integração (token) ou pelo motor continua disparando a automação como sempre — não é a guarda
 * que decide se o atendimento humano cala toda automação, e esta mudança não a transforma nisso.
 * Sem a chave ligada o Operador nem move card de lead em atendimento humano, então esta recusa
 * é inerte e o comportamento é idêntico ao de antes.
 *
 * Falha FECHADO: se a leitura do banco quebra no caminho da IA sobre um lead em atendimento,
 * o envio não sai. Mensagem perdida se refaz; mensagem por cima do humano não se desfaz.
 */
export async function checarAtendimentoHumano(
  ctx: Pick<ActionCtx, "admin" | "organizationId" | "event" | "context">,
): Promise<{ ok: true } | { ok: false; reason: "atendimento_humano" }> {
  if (ctx.event?.event_type !== "lead.stage_changed") return { ok: true };
  if (ctx.event.metadata?.actor_type !== "ai_agent") return { ok: true };
  const contactId = (ctx.context.contact as ContatoDoContexto | undefined)?.id;
  if (!contactId) return { ok: true };
  try {
    const { data: contato, error } = await ctx.admin
      .from("contacts")
      .select("force_human, ai_opt_out")
      .eq("organization_id", ctx.organizationId)
      .eq("id", contactId)
      .maybeSingle();
    if (error) throw error;
    if (contato?.force_human === true || contato?.ai_opt_out === true) {
      return { ok: false, reason: "atendimento_humano" };
    }
    const { data: silenciadas, error: erroConversa } = await ctx.admin
      .from("conversations")
      .select("id")
      .eq("organization_id", ctx.organizationId)
      .eq("contact_id", contactId)
      .gt("bot_silenced_until", new Date().toISOString())
      .not("status", "in", `(${CONVERSATION_TERMINAL_STATUSES.join(",")})`)
      .limit(1);
    if (erroConversa) throw erroConversa;
    return (silenciadas ?? []).length > 0 ? { ok: false, reason: "atendimento_humano" } : { ok: true };
  } catch {
    return { ok: false, reason: "atendimento_humano" };
  }
}
