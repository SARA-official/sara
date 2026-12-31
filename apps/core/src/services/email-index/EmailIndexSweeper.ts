import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import { readJevOutageState } from '../JevOutageState'
import { emailMessageCorrespondencePredicate } from '../MailIdentityService'
import { mailboxProcessingSourcePredicate } from '../MailboxReadAccess'
import { createSemanticSourceAdmissionService } from '../semantic-memory/admission/SemanticSourceAdmissionService'
import { EMAIL_INDEX_REFRESH_EGRESS_BLOCKED, emailIndexSources, emailIndexSenderHidden, emailIndexVerdictPending, emailIndexVerdictScope,
  type EmailIndexScope, type EmailIndexSource } from './EmailIndexSource'
import { isMaxTokensRejection, judgeEmailIndex, judgeOversizedMail, type IndexJudge } from './EmailIndexClassifier'
import { applyMachineMailJudgment, keepSettledMachineMail } from './MachineMailRule'
import {
  decideJevVerdict, inboundMailVerdictLock, mailAdmitted, readAllowedInboundVerdictSource, readInboundVerdictFacts,
  readPriorInboundMailVerdict, recordOutboundMailVerdict, resumeAdmittedMailRetrieval, writeInboundMailVerdict,
  type MailRefusalReason,
} from './EmailVerdict'

export const EMAIL_INDEX_CONCURRENCY = 8
export const EMAIL_INDEX_BILLING_ERROR = 'EMAIL_INDEX_PROVIDER_BILLING'
const EMAIL_INDEX_BILLING_RETRY_SECONDS = 15 * 60
const EMAIL_INDEX_RETRY_SECONDS = 300

export type EmailIndexSweepResult = {
  selected: number; classified: number; failed: number; withheld: number; locked: boolean
  scanned?: number; nextCursor?: string | null; deferred?: number; retryAt?: string; pause_reason?: string
}
type VerdictResult = 'classified' | 'failed' | 'withheld' | 'deferred'
type VerdictOptions = { judge?: IndexJudge; signal?: AbortSignal }
type InboundRefreshOptions = { refreshAdmission?: boolean }

export function emailIndexErrorCode(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'EMAIL_INDEX_JEV_FAILED'
  return /^[A-Z0-9_]{1,96}$/.test(code) ? code : 'EMAIL_INDEX_JEV_FAILED'
}

function assertOwnerContext(scope: EmailIndexScope) {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId || actor.isPlatformAdmin) {
    throw new Error('EMAIL_INDEX_OWNER_CONTEXT_REQUIRED')
  }
}

export async function readBillingPause(db: Kysely<Database>, scope: EmailIndexScope) {
  const pause = (await sql<{ next_retry_at: Date | string }>`SELECT next_retry_at FROM public.email_index_classification
    WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND class IS NULL
      AND last_error_code=${EMAIL_INDEX_BILLING_ERROR} AND next_retry_at>clock_timestamp()
    ORDER BY next_retry_at DESC LIMIT 1`.execute(db)).rows[0]
  return pause && new Date(pause.next_retry_at).toISOString()
}

export async function readProviderPause(db: Kysely<Database>, scope: EmailIndexScope) {
  try {
    const health = await readJevOutageState(db, scope)
    return health.rejudge_paused ? health.pause_reason : null
  } catch {
    return 'state_unavailable'
  }
}

function sameInboundSource(current: EmailIndexSource, candidate: EmailIndexSource) {
  return current.source_hash === candidate.source_hash && current.source_revision === candidate.source_revision &&
    JSON.stringify(current.verdict_facts) === JSON.stringify(candidate.verdict_facts)
}

/** Remembers the inputs under which admission refused a mail. All of them were read before the
 * decision, so a change that lands in between selects the mail again. */
export async function recordWithheldMail(
  db: Transaction<Database>, scope: EmailIndexScope, policyIdentity: string,
  mail: Pick<EmailIndexSource, 'id' | 'source_revision'>, reason: MailRefusalReason,
) {
  await sql`INSERT INTO public.email_index_withheld
    (tenant_id,email_message_id,reason_code,admission_policy_identity,registered,source_revision)
    VALUES (${scope.tenantId}::uuid,${mail.id}::uuid,${reason},${policyIdentity},${reason !== 'not_registered'},
      ${mail.source_revision ?? null}::uuid)
    ON CONFLICT (tenant_id,email_message_id) DO UPDATE SET reason_code=EXCLUDED.reason_code,
      admission_policy_identity=EXCLUDED.admission_policy_identity,registered=EXCLUDED.registered,
      source_revision=EXCLUDED.source_revision,withheld_at=clock_timestamp()`.execute(db)
}

/** A refused mail waits until the mail rules, its registration or its source revision change.
 * A scalar subquery on purpose: as NOT EXISTS it becomes the last anti-join, after every costlier
 * check of the page (Demo history pass: 1.75M blocks, against 0.68M when the mail scan drops it). */
export function emailIndexStillWithheld(tenantId: string, policyIdentity: string) {
  return sql<boolean>`COALESCE((SELECT true FROM public.email_index_withheld w
    WHERE w.tenant_id=${tenantId}::uuid AND w.email_message_id=m.id
      AND w.admission_policy_identity=${policyIdentity}
      AND w.source_revision IS NOT DISTINCT FROM m.email_index_source_revision
      AND w.registered=EXISTS (SELECT 1 FROM public.object_ref ref WHERE ref.tenant_id=m.tenant_id
        AND ref.object_type='email_message' AND ref.object_id=m.id AND ref.deleted_at IS NULL)), false)`
}

/** Resolve registration once for the sweep, with the same object-ref visibility as admission. */
function emailIndexWithheldCandidates(tenantId: string, policyIdentity: string) {
  return sql`registered_mail AS MATERIALIZED (
    SELECT ref.object_id FROM public.object_ref ref
    WHERE ref.tenant_id=${tenantId}::uuid AND ref.object_type='email_message' AND ref.deleted_at IS NULL
  ), still_withheld AS MATERIALIZED (
    SELECT w.email_message_id, w.source_revision FROM public.email_index_withheld w
    LEFT JOIN registered_mail ref ON ref.object_id=w.email_message_id
    WHERE w.tenant_id=${tenantId}::uuid AND w.admission_policy_identity=${policyIdentity}
      AND w.registered=(ref.object_id IS NOT NULL)
  )`
}

/** Both entry points serialize work for the same mail and recheck policy before egress and save. */
export async function classifyInboundMail(
  db: Transaction<Database>, scope: EmailIndexScope, id: string, cutoff: Date | null,
  options: VerdictOptions & InboundRefreshOptions & {
    pause: () => Promise<boolean>; onBillingError?: () => void
    onRefused?: (mail: EmailIndexSource, reason: MailRefusalReason) => Promise<void>
  }
): Promise<VerdictResult> {
  const refreshAdmission = options.refreshAdmission === true
  const key = inboundMailVerdictLock(scope, id)
  if (refreshAdmission) {
    await sql`SELECT pg_advisory_xact_lock(${key})`.execute(db)
  } else {
    const lock = await sql<{ locked: boolean }>`SELECT pg_try_advisory_xact_lock(${key}) AS locked`.execute(db)
    if (!lock.rows[0]?.locked) return 'withheld'
  }

  const reload = () => readAllowedInboundVerdictSource(db, scope, id, cutoff, {
    pendingOnly: !refreshAdmission, refreshAdmission, onRefused: options.onRefused,
  })
  const mail = await reload()
  if (!mail) return 'withheld'
  const prior = refreshAdmission ? await readPriorInboundMailVerdict(db, scope, mail) : undefined
  const stages = keepSettledMachineMail(await readInboundVerdictFacts(db, scope, mail), prior)
  const saved = async (answer: Awaited<ReturnType<IndexJudge>> | null, failure?: { code: string; retrySeconds: number }) => {
    const { stages: judged, judgment } = applyMachineMailJudgment(stages, answer)
    const decision = judged.decision ?? (judgment && decideJevVerdict(judgment))
    const readmitted = refreshAdmission && !mailAdmitted(prior?.admission) && mailAdmitted(decision?.admission)
    const wrote = await writeInboundMailVerdict(db, scope, mail, cutoff, judged, judgment, failure, {
      refreshAdmission, readmitted,
    })
    if (wrote && readmitted && stages.facts.ready_for_work) {
      // The persisted verdict re-enters the regular knowledge discovery cursor.
      await resumeAdmittedMailRetrieval(db, scope, mail, cutoff, wrote.revision)
    }
    return Boolean(wrote)
  }
  if (stages.decision || prior?.judgment) {
    const current = await reload()
    if (!current || !sameInboundSource(current, mail)) return 'withheld'
    return await saved(stages.decision ? null : prior!.judgment) ? 'classified' : 'withheld'
  }

  // A deterministic event can precede the gate. Its recalculation never opens provider egress.
  const canJudge = !refreshAdmission || mail.verdict_facts?.refresh_jev_allowed === true
  if (!canJudge || options.signal?.aborted || await options.pause()) {
    if (prior?.admission_reason === 'user_correction') {
      await saved(null, {
        code: canJudge ? 'EMAIL_INDEX_JEV_UNAVAILABLE' : EMAIL_INDEX_REFRESH_EGRESS_BLOCKED,
        retrySeconds: canJudge ? EMAIL_INDEX_RETRY_SECONDS : 0,
      })
    }
    return 'deferred'
  }

  const before = await reload()
  if (!before || !sameInboundSource(before, mail)) return 'withheld'
  let verdict: Awaited<ReturnType<IndexJudge>> | null = null
  let failure: { code: string; retrySeconds: number } | undefined
  try {
    const judge = options.judge ?? judgeEmailIndex
    const input = { ...mail, reply_to_differs: stages.facts.reply_to_differs }
    try {
      verdict = await judge(scope, input, options.signal)
    } catch (error) {
      if (!isMaxTokensRejection(error)) throw error
      console.info('Inbound mail verdict uses full body in parts', {
        tenant_id: scope.tenantId, message_id: id, code: 'EMAIL_INDEX_MESSAGE_EXCEEDS_PROVIDER_CONTEXT',
      })
      // The exact same mail scope and current policy must still allow every follow-up call.
      const judgeCurrentPart: IndexJudge = async (currentScope, part, signal) => {
        const current = await reload()
        if (!current || !sameInboundSource(current, mail)) {
          throw Object.assign(new Error('Mail scope changed during judgment'), { code: 'EMAIL_INDEX_SOURCE_CHANGED' })
        }
        return judge(currentScope, part, signal)
      }
      verdict = await judgeOversizedMail(judgeCurrentPart, scope, input, options.signal)
    }
  } catch (error) {
    if (options.signal?.aborted) return 'deferred'
    const billing = error && typeof error === 'object' && 'httpStatus' in error && error.httpStatus === 402
    const oversized = isMaxTokensRejection(error)
    if (billing) options.onBillingError?.()
    failure = {
      code: billing ? EMAIL_INDEX_BILLING_ERROR : oversized ? 'EMAIL_INDEX_MESSAGE_EXCEEDS_PROVIDER_CONTEXT' : emailIndexErrorCode(error),
      retrySeconds: billing ? EMAIL_INDEX_BILLING_RETRY_SECONDS : EMAIL_INDEX_RETRY_SECONDS,
    }
  }

  const after = await reload()
  if (!after || !sameInboundSource(after, mail)) return 'withheld'
  const wrote = await saved(verdict, failure)
  if (!wrote && failure) {
    // A provider error must not replace a completed legacy verdict for the identical source.
    console.warn('Inbound mail verdict retry left prior classification intact', {
      tenant_id: scope.tenantId, message_id: id, code: failure.code,
    })
  }
  if (failure) return 'failed'
  return wrote ? 'classified' : 'withheld'
}

export async function classifyNewInboundMail(
  db: Kysely<Database>, scope: EmailIndexScope, id: string, cutoff: Date | null, options: InboundRefreshOptions = {},
) {
  assertOwnerContext(scope)
  return db.transaction().execute((trx) => classifyInboundMail(trx, scope, id, cutoff, {
    ...options,
    pause: async () => Boolean(await readBillingPause(trx, scope) || await readProviderPause(trx, scope)),
  }))
}

export async function sweepEmailIndexInTransaction(
  db: Transaction<Database>, scope: EmailIndexScope, cutoff: Date,
  options: VerdictOptions & { limit?: number; afterId?: string; newOnly?: boolean } = {}
): Promise<EmailIndexSweepResult> {
  assertOwnerContext(scope)
  if (!Number.isFinite(cutoff.getTime())) throw new Error('EMAIL_INDEX_CUTOFF_REQUIRED')

  const result: EmailIndexSweepResult = { selected: 0, classified: 0, failed: 0, withheld: 0, locked: false }
  const lock = await sql<{ locked: boolean }>`SELECT pg_try_advisory_xact_lock(hashtext('email.index_classification'),
    hashtext(${scope.tenantId + ':' + scope.userId})) AS locked`.execute(db)
  if (!lock.rows[0]?.locked) return { ...result, locked: true }

  const limit = options.limit ?? 500
  // Read before the page and before every admission decision it leads to.
  const policyIdentity = (await createSemanticSourceAdmissionService(db)
    .readEmailMessagePolicyIdentity({ tenantId: scope.tenantId })).hash
  // History has tens of thousands of refusals. Discard these before the costly
  // correspondence predicates. The selective new-mail scan uses its indexed scope first.
  const cursorFilter = options.afterId ? sql`AND m.id>${options.afterId}::uuid` : sql``
  const history = options.newOnly ? sql`` : sql`
    WITH ${emailIndexWithheldCandidates(scope.tenantId, policyIdentity)},
    unwithheld_mail AS MATERIALIZED (
      SELECT m.* FROM public.email_message m
      WHERE m.tenant_id=${scope.tenantId}::uuid AND m.user_id=${scope.userId}::uuid
        AND NOT EXISTS (SELECT 1 FROM still_withheld w WHERE w.email_message_id=m.id
          AND w.source_revision IS NOT DISTINCT FROM m.email_index_source_revision)
        ${cursorFilter}
    ), pending_mail AS MATERIALIZED (
      SELECT m.* FROM unwithheld_mail m WHERE ${emailIndexVerdictPending(cutoff)}
    )`
  const page = (await sql<{ id: string; direction: 'inbound' | 'outbound' }>`/* email_index_discovery_page_v1 */
    ${history}
    SELECT m.id, m.direction FROM ${options.newOnly ? sql`public.email_message` : sql`pending_mail`} m
    WHERE m.tenant_id=${scope.tenantId}::uuid AND m.user_id=${scope.userId}::uuid
      AND ${emailIndexVerdictScope(cutoff, options.newOnly)}
      AND m.deleted_at IS NULL AND ${emailMessageCorrespondencePredicate('m')}
      AND ${mailboxProcessingSourcePredicate({tenantId:'m.tenant_id',ownerUserId:'m.user_id',sourceAccountId:'m.source_account_id'}, scope.userId, false)}
      AND (m.direction='inbound' OR NOT ${emailIndexSenderHidden()})
      ${options.newOnly ? sql`AND ${emailIndexVerdictPending(cutoff)}
        AND NOT ${emailIndexStillWithheld(scope.tenantId, policyIdentity)}
        ${cursorFilter}` : sql``}
    ORDER BY m.id LIMIT ${limit}`.execute(db)).rows
  if (!page.length) return { ...result, scanned: 0, nextCursor: null }
  result.selected = page.length

  const inbound = page.filter((message) => message.direction === 'inbound')
  const outboundIds = page.filter((message) => message.direction === 'outbound').map((message) => message.id)
  if (outboundIds.length) {
    const outbound = (await emailIndexSources(scope, cutoff, { ids: outboundIds, limit: outboundIds.length, pendingOnly: true, verdict: true }).execute(db)).rows
    result.withheld += outboundIds.length - outbound.length
    for (const mail of outbound) {
      const onRefused = (reason: MailRefusalReason) => recordWithheldMail(db, scope, policyIdentity, mail, reason)
      if (!mail.verdict_source_registered) await onRefused('not_registered')
      const saved = mail.verdict_source_registered &&
        await recordOutboundMailVerdict(db, { ...scope, messageId: mail.id }, { onRefused })
      result[saved ? 'classified' : 'withheld']++
    }
  }

  let cursor = 0
  let providerPaused = false
  let providerProbed = false
  let billingPause: string | undefined
  const classifyNext = async () => {
    const { id } = inbound[cursor++]
    const outcome = await classifyInboundMail(db, scope, id, cutoff, {
      ...options,
      onRefused: (mail, reason) => recordWithheldMail(db, scope, policyIdentity, mail, reason),
      pause: async () => {
        if (providerPaused) return true
        if (!providerProbed) {
          providerProbed = true
          billingPause = await readBillingPause(db, scope)
        }
        const pauseReason = billingPause ? 'provider_billing' : await readProviderPause(db, scope)
        if (pauseReason) {
          result.pause_reason = pauseReason
          providerPaused = true
        }
        return providerPaused
      },
      onBillingError: () => {
        providerPaused = true
        result.pause_reason = 'provider_billing'
      },
    })
    if (outcome === 'deferred') result.deferred = (result.deferred ?? 0) + 1
    else result[outcome]++
  }
  // Give the first billed request a chance to establish a provider-wide pause before fan-out.
  while (cursor < inbound.length && !providerProbed && !options.signal?.aborted) await classifyNext()
  await Promise.all(Array.from({ length: Math.min(EMAIL_INDEX_CONCURRENCY, inbound.length - cursor) }, async () => {
    while (cursor < inbound.length && !options.signal?.aborted) await classifyNext()
  }))

  if (result.pause_reason === 'provider_billing') result.retryAt = billingPause ?? await readBillingPause(db, scope)
  if (cursor < inbound.length) result.deferred = (result.deferred ?? 0) + inbound.length - cursor
  return {
    ...result,
    scanned: page.length,
    nextCursor: result.deferred ? options.afterId ?? null : page.length === limit ? page[page.length - 1].id : null,
  }
}

export async function sweepEmailIndex(
  db: Kysely<Database>, scope: EmailIndexScope, cutoff: Date,
  options: Parameters<typeof sweepEmailIndexInTransaction>[3] = {}
) {
  return db.transaction().execute((trx) => sweepEmailIndexInTransaction(trx, scope, cutoff, options))
}
