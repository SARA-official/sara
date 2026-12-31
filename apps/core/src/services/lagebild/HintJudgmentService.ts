import { hintInstructionFlags } from '../../ai-runtime/workloads/lagebildHintSettings'
import { createHash, randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { AIModelGateway } from '../../ai-runtime/gateway/AIModelGateway'
import { LAGEBILD_JUDGMENT_INSTRUCTIONS } from '../../ai-runtime/workloads/lagebildHintInstructions'
import { runtimeProfileResolver } from '../../ai-runtime/profiles'
import type { TypeSafeJudgmentResult } from '../../ai-runtime/adapters/TypeSafeSystemOneAdapter'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import { GOOGLE_HOLIDAY_CALENDAR_SUFFIX } from './hints'
import type { MailLabel } from '../atomic-units/EmailInboundGateVerdictReader'
import type { LagebildScope } from './types'

export type BriefingPromptOverrides = Partial<Record<
  'composition' | 'starters' | keyof typeof LAGEBILD_JUDGMENT_INSTRUCTIONS, string | null
>>
export interface BriefingPromptOptions { prompts?: BriefingPromptOverrides }
export interface BriefingDecisionTrace {
  stage: 'rule' | 'jev' | 'llm'
  method: string
  outcome: 'kept' | 'dropped' | 'unknown'
  reason: string
  input_hash?: string
  scores?: Record<string, number>
  model?: string
  replacement?: import('../../ai-runtime/adapters/TypeSafeSystemOneAdapter').TypeSafeJudgmentResult['replacement']
}

export type CalendarMeaning = 'appointment' | 'holiday' | 'information' | 'unknown'
export type HintJudgment = (
  | { kind: 'calendar'; meaning: CalendarMeaning }
  | { kind: 'mail'; related: boolean | null }
  | { kind: 'wording'; faithful: boolean | null }
  | { kind: 'same_event'; same: boolean | null }
) & { fingerprint?: string; evidence?: BriefingDecisionTrace }
type HintJudgmentFailureSubtype =
  | 'JUDGMENT_GATEWAY_UNAVAILABLE' | 'JUDGMENT_GATEWAY_DISABLED' | 'JUDGMENT_GATEWAY_UNSUPPORTED'
  | 'JUDGMENT_CAPACITY_UNAVAILABLE' | 'JUDGMENT_BINDING_MISMATCH' | 'JUDGMENT_ENDPOINT_INVALID'
  | 'JUDGMENT_REQUEST_INVALID' | 'JUDGMENT_PROVIDER_UNAVAILABLE'
  | 'JUDGMENT_RESPONSE_SCHEMA_INVALID' | 'JUDGMENT_RESULT_STORE_UNAVAILABLE'

/** Closed technical codes only. Never inspect or persist exception messages or provider payloads. */
function judgmentFailureSubtype(error: unknown, stage: HintJudgmentFailureSubtype): HintJudgmentFailureSubtype {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : null
  switch (code) {
    case 'PROVIDER_CAPACITY_TIMEOUT': return 'JUDGMENT_CAPACITY_UNAVAILABLE'
    case 'PROVIDER_MODEL_BINDING_MISMATCH':
    case 'AI_WORKLOAD_RUNTIME_KEY_MISMATCH': return 'JUDGMENT_BINDING_MISMATCH'
    case 'TYPESAFE_ENDPOINT_INVALID': return 'JUDGMENT_ENDPOINT_INVALID'
    case 'AI_NATIVE_JUDGMENT_ONLY': return 'JUDGMENT_GATEWAY_UNSUPPORTED'
    case 'TYPESAFE_INVALID_REQUEST':
    case 'TYPESAFE_QUESTIONS_REQUIRED': return 'JUDGMENT_REQUEST_INVALID'
    case 'TYPESAFE_INVALID_RESPONSE': return 'JUDGMENT_RESPONSE_SCHEMA_INVALID'
    default: return stage
  }
}
/** Content-free cause of a failed judgment, so a deterministic defect is never reduced to a closed subtype alone.
 * Only the error class name, a closed-shape code, and a message that is a plain code-owned sentence
 * (no double quotes, no @, short) are kept. Anything else is omitted rather than risk persisting content. */
function judgmentFailureCause(error: unknown): Record<string, string> {
  if (!error || typeof error !== 'object') return {}
  const { name, code, message } = error as { name?: unknown; code?: unknown; message?: unknown }
  return {
    ...(typeof name === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(name) ? { error_name: name } : {}),
    ...(typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? { error_code: code } : {}),
    ...(typeof message === 'string' && /^[A-Z][A-Za-z0-9 _.,:'()-]{0,99}$/.test(message) ? { message_class: message } : {}),
  }
}
export type JudgmentInput =
  | { kind: 'wording'; facts: string[]; transitions: string }
  | {
      kind: 'same_event'
      a: Record<string, unknown>
      b: Record<string, unknown>
      evidence?: Record<string, unknown>
    }
  | { kind: 'calendar'; title: string; context?: Record<string, unknown> }
  | { kind: 'calendar_context'; title: string; context: Record<string, unknown> }
  | {
      kind: 'mail'
      event: { title: string; start: string; participants: string[] }
      mail: {
        subject: string
        from: string
        thread_ref: string | null
        message_ref?: string
        effective_at?: string | null
        mail_labels?: MailLabel[]
      }
      context?: unknown
    }
export function judgmentHash(input: JudgmentInput, settings: unknown = null) {
  // The added label on the mail evidence is for scheduled judgments. Preserve existing
  // claim identities so adding the field alone cannot trigger another model call.
  const claimInput = input.kind === 'mail'
    ? { ...input, mail: { ...input.mail, mail_labels: undefined } }
    : input
  return createHash('sha256')
    .update(JSON.stringify(['today-hints-v2', claimInput, settings]))
    .digest('hex')
}

/** No meaning word lists. Provider-typed facts may settle a row without asking a model. */
export function structuralMeaning(event: Record<string, any>): CalendarMeaning | null {
  if (
    event.provider === 'google' &&
    String(event.provider_calendar_id ?? '').endsWith(GOOGLE_HOLIDAY_CALENDAR_SUFFIX)
  )
    return 'holiday'
  if (event.event_type === 'birthday') return 'information'
  if (event.event_type === 'outOfOffice' || event.event_type === 'workingLocation')
    return 'information'
  if (
    event.blocks_time === false ||
    event.availability === 'free' ||
    event.show_as === 'free' ||
    event.show_as === 'transparent'
  )
    return 'information'
  return null
}
export function parseJudgment(
  input: JudgmentInput,
  answers: TypeSafeJudgmentResult['answers']
): HintJudgment {
  const score = (key: string) => {
    const answer = answers[key]
    if (answer?.type !== 'noul' || !Number.isFinite(answer.noul)) throw new Error('LAGEBILD_JUDGMENT_SCHEMA')
    return answer.noul
  }
  if (input.kind === 'calendar_context') {
    const appointment = score('appointment_context')
    return { kind: 'calendar', meaning: appointment > 0.5 ? 'appointment' : 'unknown' }
  }
  if (input.kind === 'same_event') {
    const same = score('same_event')
    return { kind: 'same_event', same: same > 0.5 ? true : same < 0.5 ? false : null }
  }
  if (input.kind === 'wording') {
    const faithful = score('faithful')
    return { kind: 'wording', faithful: faithful > 0.5 ? true : faithful < 0.5 ? false : null }
  }
  if (input.kind === 'mail') {
    const related = score('related')
    return { kind: 'mail', related: related > 0.5 ? true : related < 0.5 ? false : null }
  }
  const appointment = score('appointment'),
    marker = score('marker'),
    holiday = score('holiday')
  const meaning: CalendarMeaning =
    appointment > 0.5 && marker <= 0.5 && holiday <= 0.5
      ? 'appointment'
      : appointment <= 0.5 && holiday > 0.5
        ? 'holiday'
        : appointment <= 0.5 && marker > 0.5
          ? 'information'
          : 'unknown'
  return { kind: 'calendar', meaning }
}

/** A unique persistent claim; transient failures may be retried with the current admitted input.
 * Only admitted source fields enter here. No prompts/bodies or model-supplied instructions are executed.
 * The row UUID is the provider-attempt job_id and the ledger is visible in Prozesse.
 */
export class HintJudgmentService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly gateway = new AIModelGateway()
  ) {}

  async judge(scope: LagebildScope, rawInput: JudgmentInput, options: BriefingPromptOptions = {}): Promise<HintJudgment | null> {
    // The adapter requires finite JSON data. Normalize Dates and undefined before sending state.
    const input = JSON.parse(JSON.stringify(rawInput)) as JudgmentInput
    const context = getDatabaseTenantContext()
    if (context?.tenantId !== scope.tenantId || context.userId !== scope.userId)
      throw new Error('LAGEBILD_USER_CONTEXT_REQUIRED')
    const profile = await runtimeProfileResolver.resolveOptional({
      tenantId: scope.tenantId,
      userId: scope.userId,
      runtimeKey: 'lagebild.hint_judgment',
      sourceType: 'lagebild.hint_judgment',
    })
    if (!profile.profile || profile.capability.protocol !== 'typesafe_systemone') return null
    const inherited = hintInstructionFlags('lagebild.hint_judgment', profile.profile.runtime_flags ?? {})
      .judgment_instructions as Record<keyof typeof LAGEBILD_JUDGMENT_INSTRUCTIONS, string>
    const instructions = Object.fromEntries(Object.entries(inherited).map(([key, value]) => {
      const override = options.prompts?.[key as keyof typeof inherited]
      return [key, typeof override === 'string' && override.trim() ? override : value]
    })) as typeof inherited
    // Copy only instructions onto the already authorized profile; keep binding/model/key policy intact.
    const resolvedProfile = { ...profile, profile: { ...profile.profile, runtime_flags: {
      ...profile.profile.runtime_flags, judgment_instructions: instructions,
    } } }
    const hash = judgmentHash(input, {
      profile_id: profile.profile_id,
      provider: profile.profile.provider,
      model: profile.profile.model,
      instructions,
    })
    const claimed = await sql<{
      id: string
      claimed_at: string
    }>`INSERT INTO public.lagebild_hint_judgment(tenant_id,user_id,input_hash,status)
      VALUES(${scope.tenantId}::uuid,${scope.userId}::uuid,${hash},'active')
      ON CONFLICT(tenant_id,user_id,input_hash) DO UPDATE
        SET status='active',verdict=NULL,error_code=NULL,updated_at=clock_timestamp()
        WHERE lagebild_hint_judgment.tenant_id=${scope.tenantId}::uuid
          AND lagebild_hint_judgment.user_id=${scope.userId}::uuid
          AND lagebild_hint_judgment.workload='lagebild.hint_judgment'
          AND lagebild_hint_judgment.status='failed'
          AND lagebild_hint_judgment.error_code IN ('JUDGMENT_UNAVAILABLE','JUDGMENT_INTERRUPTED')
          AND lagebild_hint_judgment.updated_at<=clock_timestamp()-interval '5 minutes'
      RETURNING id,updated_at::text AS claimed_at`.execute(this.db)
    if (!claimed.rows.length) {
      // Expire a crashed claim using its latest start, not the original row's creation time.
      await sql`UPDATE public.lagebild_hint_judgment SET status='failed',error_code='JUDGMENT_INTERRUPTED',
        verdict=jsonb_build_object('failure_subtype','JUDGMENT_INTERRUPTED'),updated_at=now()
        WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND input_hash=${hash}
          AND workload='lagebild.hint_judgment'
          AND status='active' AND updated_at<clock_timestamp()-interval '10 minutes'`.execute(this.db)
      const stored = await sql<{
        verdict: HintJudgment | null
      }>`SELECT verdict FROM public.lagebild_hint_judgment
        WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND input_hash=${hash} AND status='completed'`.execute(
        this.db
      )
      return stored.rows[0]?.verdict ?? null
    }
    const id = claimed.rows[0].id
    // Keep the exact database timestamp: a late result must not overwrite a later claim of this row.
    const claimedAt = claimed.rows[0].claimed_at
    let failureSubtype: HintJudgmentFailureSubtype = 'JUDGMENT_GATEWAY_UNAVAILABLE'
    try {
      const result = await this.gateway.evaluateNativeIntent({
        workload: 'lagebild.hint_judgment',
        resolved_profile: resolvedProfile,
        on_transport_started: () => { failureSubtype = 'JUDGMENT_PROVIDER_UNAVAILABLE' },
        runtime_context: {
          tenant_id: scope.tenantId,
          user_id: scope.userId,
          trace_id: randomUUID(),
          runtime_key: 'lagebild.hint_judgment',
          lane: 'lagebild.hint_judgment',
          metadata: { job_id: id, input_hash: hash },
        },
        state: input,
        questions:
          input.kind === 'calendar_context'
            ? {
                appointment_context: {
                  type: 'noul',
                  instructions: instructions.appointment_context,
                },
              }
            : input.kind === 'calendar'
              ? {
                  appointment: {
                    type: 'noul',
                    instructions: instructions.appointment,
                  },
                  marker: { type: 'noul', instructions: instructions.marker },
                  holiday: { type: 'noul', instructions: instructions.holiday },
                }
              : input.kind === 'mail'
                ? {
                    related: { type: 'noul', instructions: instructions.related },
                  }
                : input.kind === 'wording'
                  ? {
                      faithful: {
                        type: 'noul',
                        instructions: instructions.faithful,
                      },
                    }
                  : {
                      same_event: {
                        type: 'noul',
                        instructions: instructions.same_event,
                      },
                    },
      })
      if (result.status !== 'completed') {
        failureSubtype = result.reason === 'disabled' ? 'JUDGMENT_GATEWAY_DISABLED' : 'JUDGMENT_GATEWAY_UNSUPPORTED'
        throw new Error('LAGEBILD_NATIVE_JUDGMENT_UNAVAILABLE')
      }
      failureSubtype = 'JUDGMENT_RESPONSE_SCHEMA_INVALID'
      const parsed = parseJudgment(input, result.answers)
      const keys = input.kind === 'calendar' ? ['appointment', 'marker', 'holiday']
        : [input.kind === 'calendar_context' ? 'appointment_context'
          : input.kind === 'wording' ? 'faithful' : input.kind === 'mail' ? 'related' : 'same_event']
      const scores = Object.fromEntries(keys.map(key => {
        const answer = result.answers[key]
        if (answer?.type !== 'noul') throw new Error('LAGEBILD_JUDGMENT_SCHEMA')
        return [key, answer.noul]
      }))
      const decision = parsed.kind === 'calendar' ? parsed.meaning
        : parsed.kind === 'mail' ? parsed.related : parsed.kind === 'wording' ? parsed.faithful : parsed.same
      const rule = input.kind === 'calendar'
        ? 'Termin: appointment > 0,5 und marker/holiday <= 0,5; Feiertag: appointment <= 0,5 und holiday > 0,5; Information: appointment <= 0,5 und marker > 0,5; sonst unbekannt'
        : input.kind === 'calendar_context' ? 'appointment_context > 0,5 ergibt Termin, sonst unbekannt'
        : 'Wert > 0,5 ergibt ja, Wert < 0,5 ergibt nein, Wert = 0,5 ergibt unentschieden'
      const evidence: BriefingDecisionTrace = {
        stage: 'jev', method: result.replacement ? 'typesafe_systemone_replacement' : 'typesafe_systemone', input_hash: hash, scores,
        model: result.model, ...(result.replacement ? {replacement: result.replacement} : {}),
        outcome: decision === null || decision === 'unknown' ? 'unknown' : decision === false ? 'dropped' : 'kept',
        reason: `${rule}. Messwerte: ${keys.map(key => `${key}=${scores[key]}`).join(', ')}; Ergebnis: ${String(decision)}.`,
      }
      const verdict = { ...parsed, fingerprint: hash, evidence }
      failureSubtype = 'JUDGMENT_RESULT_STORE_UNAVAILABLE'
      const stored = await sql`UPDATE public.lagebild_hint_judgment SET verdict=${JSON.stringify(verdict)}::jsonb,status='completed',updated_at=now()
        WHERE id=${id}::uuid AND tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
          AND input_hash=${hash} AND workload='lagebild.hint_judgment'
          AND status='active' AND updated_at=${claimedAt}::timestamptz RETURNING id`.execute(
        this.db
      )
      return stored.rows.length ? verdict : null
    } catch (error) {
      const subtype = judgmentFailureSubtype(error, failureSubtype)
      const diagnostic = { failure_subtype: subtype, ...judgmentFailureCause(error) }
      // A deterministic input defect fails identically on every re-claim: keep it failed until the input changes.
      const errorCode = subtype === 'JUDGMENT_REQUEST_INVALID' ? 'JUDGMENT_INPUT_INVALID' : 'JUDGMENT_UNAVAILABLE'
      await sql`UPDATE public.lagebild_hint_judgment SET status='failed',error_code=${errorCode},
        verdict=${JSON.stringify(diagnostic)}::jsonb,updated_at=now()
        WHERE id=${id}::uuid AND tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
          AND input_hash=${hash} AND workload='lagebild.hint_judgment'
          AND status='active' AND updated_at=${claimedAt}::timestamptz`.execute(
        this.db
      )
      return null
    }
  }
}
