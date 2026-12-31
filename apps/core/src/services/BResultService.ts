import * as agentSessionRepository from '../db/repositories/agentSession'
import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { todayDecisionOptionsSchema, type TodayDecisionOption } from '@sara/contracts'
import type { Database } from '../config/database'
import { RuntimeProfileResolver, withoutConfiguredModel } from '../ai-runtime/profiles/RuntimeProfileResolver'
import { getDatabaseTenantContext } from './DatabaseTenantContext'
import { NotificationService } from './NotificationService'
import { proactiveNotificationRefusal, type ProactiveNotifyPreference } from './ProactiveDailyLimit'
import { OperationError } from '../utils/errors'
import { statementNeedsRecheck, verifyBResultStatements, writeBResultStatementChecks } from './BResultStatementVerifier'
import { ProactiveService } from './ProactiveService'
import { readEmailPaymentResult } from './prepared-work/EmailPaymentFact'

interface BResultScope { tenantId: string; userId: string }
export interface BResultInput extends BResultScope {
  sourceRef: string
  sourceLabel: string
  subjectObjectType: 'email_message' | 'task' | 'calendar_event' | 'person' | 'company'
  subjectObjectId: string
  title: string
  originalSentence: string
  urgency: 'normal' | 'time_critical'
  needsDecision: boolean
  decisionQuestion?: string
  options?: TodayDecisionOption[] | null
  provenance: {
    actor: 'sara_background'; requested_by_user_id: string; session_id: string
    run_id: string; step_id: string; wake_id: string | null
  }
}
export type ResultProducerKind = 'b' | 'routine' | 'employee' | 'mail_processing' | 'integration' | 'event'
export interface ResultDeliveryCounters {
  producer_kind: ResultProducerKind
  produced: number
  /** Exclusive balance: placed, pushed, handed over, retained without planned delivery, or pending. */
  placed: number
  pushed: number
  handed_over: number
  retained_no_delivery_planned: number
  pending: number
  overdue: number
  oldest_pending_at: Date | string | null
  /** Overlapping observed destinations; an A handoff alongside Today is expected. */
  targets: { today: number; notification: number; a_context: number }
}
export interface ResultDeliveryStatus {
  enabled: boolean
  generated_at: Date | string
  scope: 'all_stored_results'
  producers: ResultDeliveryCounters[]
  pending_results?: PendingResultPage
}
export interface PendingResultPage {
  items: Array<{
    id: string; producer_kind: ResultProducerKind; result_kind: ResultKind
    title: string; original_sentence: string; state: BResultState
    urgency: string; source_ref: string; source_label: string; run_id: string | null
    created_at: Date | string
  }>
  has_more: boolean
  next_cursor: string | null
}
export type ResultKind = 'finding' | 'question' | 'work_product' | 'report' | 'routine_result'
export interface ResultSubject {
  type: BResultInput['subjectObjectType'] | 'artifact' | 'document' | 'chat_thread'
  ref: string
}
export interface ResultStatement { originalSentence: string; evidence: Array<{ sourceRef: string; quote: string }> }
/** Runtime-owned envelope, never an additional model tool or argument form. */
export interface ResultEnvelopeInput extends BResultScope {
  producerKind: ResultProducerKind
  resultKind: ResultKind
  sourceRef: string
  sourceLabel: string
  subjects: ResultSubject[]
  statements: ResultStatement[]
  lineage: Record<string, unknown>
  title: string
  originalSentence: string
  urgency: BResultInput['urgency']
  needsDecision: boolean
  decisionQuestion?: string
  options?: TodayDecisionOption[] | null
  provenance: Record<string, unknown> & { requested_by_user_id: string }
}
const producerKinds = new Set(['b','routine','employee','mail_processing','integration','event'])
const resultKinds = new Set(['finding','question','work_product','report','routine_result'])
const subjectKinds = new Set(['email_message','task','calendar_event','person','company','artifact','document','chat_thread'])
const uuidSubjectKinds = new Set(['email_message','task','calendar_event','person','company','chat_thread'])
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
// JSON object key order and execution provenance do not create a new content state.
function contentValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(contentValue)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([key,item]) => [key,contentValue(item)]))
  return value
}

export type BResultState = 'neu' | 'eingeordnet' | 'angezeigt' | 'an_A_uebergeben' | 'erledigt'
export interface BResultReceipt { id: string; created_at: Date | string; state: BResultState; created: boolean; revised?: boolean }
interface StoredBResult {
  title: string; original_sentence: string; source_ref: string; source_label: string
  subject_object_type: BResultInput['subjectObjectType']; subject_object_id: string
  urgency: BResultInput['urgency']; needs_decision: boolean; decision_question: string | null
  options: TodayDecisionOption[] | null; provenance: BResultInput['provenance']
  producer_kind?: ResultProducerKind
}
type BResultDelivery = 'not_required' | 'confirmed' | 'suppressed'
export interface BResultHandoff {
  id: string; result_id: string; created_at: Date | string
  title: string; original_sentence: string; source_label: string
  completed: boolean
  urgency: BResultInput['urgency']; needs_decision: boolean; decision_question: string | null
  options: TodayDecisionOption[] | null
}
interface BResultTransitionReceipt {
  id: string; state: BResultState; transitioned_at: Date | string; changed: boolean
}
const transitions: Partial<Record<BResultState, { from: BResultState; timestamp: string }>> = {
  eingeordnet: { from: 'neu', timestamp: 'classified_at' },
  angezeigt: { from: 'eingeordnet', timestamp: 'displayed_at' },
  an_A_uebergeben: { from: 'angezeigt', timestamp: 'handed_to_a_at' },
  erledigt: { from: 'an_A_uebergeben', timestamp: 'completed_at' },
}

/** Owner-scoped B result storage and code-owned transitions after downstream effects. */
export class BResultService {
  constructor(private readonly db: Kysely<Database>) {}

  private assertScope(scope: BResultScope): void {
    const actor = getDatabaseTenantContext()
    if (actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId)
      throw new Error('B_RESULT_OWNER_CONTEXT_REQUIRED')
  }

  async outputViaCEnabled(scope: BResultScope): Promise<boolean> {
    this.assertScope(scope)
    const resolved = await new RuntimeProfileResolver(this.db, { initializeDefaults: false }).resolve({
      ...scope, runtimeKey: 'today.system_c', sourceType: 'background',
    }).catch(withoutConfiguredModel)
    return resolved.profile?.runtime_flags.b_output_via_c === true
  }

  /** Read-only owner projection. No age/result limit: old pending results remain observable.
   * A stored notification counts as Bell delivery, not as proof of a device push or user read.
   * Quiet successful run reports without targets remain counted in retained_no_delivery_planned, never overdue.
   * Consumers show the overdue line only while the result-routing switch is enabled. */
  async getDeliveryStatus(scope: BResultScope): Promise<ResultDeliveryStatus> {
    this.assertScope(scope)
    const enabled = await this.outputViaCEnabled(scope)
    type Counters = Omit<ResultDeliveryCounters, 'targets'> & {
      today_targets: number; notification_targets: number; a_context_targets: number
    }
    const rows = (await agentSessionRepository.readBResultDeliveryCounters(agentSessionRepository.agentSessionScope(scope.tenantId, this.db), scope.userId)).rows
    const generatedAt = (await sql<{ generated_at: Date | string }>`SELECT now() AS generated_at`.execute(this.db)).rows[0].generated_at
    return { enabled, generated_at: generatedAt, scope: 'all_stored_results',
      producers: [...producerKinds].map(producer_kind => {
        const row = rows.find(item => item.producer_kind === producer_kind)
        return { producer_kind: producer_kind as ResultProducerKind,
          produced: row?.produced ?? 0,placed: row?.placed ?? 0,pushed: row?.pushed ?? 0,
          handed_over: row?.handed_over ?? 0,retained_no_delivery_planned: row?.retained_no_delivery_planned ?? 0,pending: row?.pending ?? 0,overdue: row?.overdue ?? 0,
          oldest_pending_at: row?.oldest_pending_at ?? null,
          targets: { today: row?.today_targets ?? 0,notification: row?.notification_targets ?? 0,
            a_context: row?.a_context_targets ?? 0 } }
      }) }
  }

  /** Human owner read, never a model input. Same pending definition as the counters.
   * UUID anchors resolve under the verified owner and keep database timestamp precision.
   * Full originals are never shortened; the lookahead always exposes a continuation. */
  async readPendingResults(scope: BResultScope, cursor?: string): Promise<PendingResultPage> {
    this.assertScope(scope)
    if (cursor) {
      const anchor = (await sql<{ id: string }>`SELECT id FROM public.b_result
        WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
          AND id=${cursor}::uuid`.execute(this.db)).rows[0]
      if (!anchor) throw new OperationError('Invalid result continuation', 'RESULT_DELIVERY_CURSOR_INVALID', 400)
    }
    const rows = (await sql<PendingResultPage['items'][number]>`SELECT result.id,result.producer_kind,result.result_kind,
        result.title,result.original_sentence,result.state,result.urgency,result.source_ref,result.source_label,
        result.provenance->>'run_id' AS run_id,result.created_at
      FROM public.b_result result
      WHERE result.tenant_id=${scope.tenantId}::uuid AND result.user_id=${scope.userId}::uuid
        AND result.displayed_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM public.user_notification notice
          WHERE notice.tenant_id=result.tenant_id AND notice.user_id=result.user_id
            AND notice.metadata->>'b_result_id'=result.id::text)
        AND NOT EXISTS(SELECT 1 FROM public.structure_handoff handoff
          WHERE handoff.tenant_id=result.tenant_id AND handoff.user_id=result.user_id
            AND handoff.b_result_id=result.id AND handoff.status='consumed')
        AND (${cursor ?? null}::uuid IS NULL OR (result.created_at,result.id)>(
          SELECT anchor.created_at,anchor.id FROM public.b_result anchor
          WHERE anchor.tenant_id=${scope.tenantId}::uuid AND anchor.user_id=${scope.userId}::uuid
            AND anchor.id=${cursor ?? null}::uuid))
      ORDER BY result.created_at,result.id LIMIT 21`.execute(this.db)).rows
    const items = rows.slice(0, 20), hasMore = rows.length > items.length
    return { items, has_more: hasMore, next_cursor: hasMore ? items[items.length - 1]!.id : null }
  }

  async checkStoredStatements(scope: BResultScope, resultId: string): Promise<void> {
    this.assertScope(scope)
    const { settings } = await new ProactiveService(this.db).getOrInitialize(scope.tenantId, scope.userId)
    if (!settings.fact_check) return
    try {
      await verifyBResultStatements(this.db, { ...scope, resultId })
    } catch {
      await this.recordCheckFailure(scope, resultId)
    }
  }

  private async recordCheckFailure(scope: BResultScope, resultId: string, statementIds?: string[]): Promise<void> {
    // Preserve the result and make a failed check observable for every affected statement.
    await writeBResultStatementChecks(this.db, resultId, async db => {
      await sql`INSERT INTO public.b_result_statement_check
        (tenant_id,user_id,result_id,statement_id,l1,l2,status,statement_hash,question_version)
        SELECT s.tenant_id,s.user_id,s.result_id,s.id,'kein_zitat','nicht_geprueft','nicht_geprueft',
          encode(sha256(convert_to(s.original_sentence,'UTF8')),'hex'),'v1'
        FROM public.b_result_statement s JOIN public.b_result r ON r.id=s.result_id AND r.tenant_id=s.tenant_id AND r.user_id=s.user_id
        WHERE s.tenant_id=${scope.tenantId}::uuid AND s.user_id=${scope.userId}::uuid AND s.result_id=${resultId}::uuid
          AND r.producer_kind='b'
          ${statementIds ? sql`AND s.id = ANY(${statementIds}::uuid[]) AND ${statementNeedsRecheck}` : sql``}`.execute(db)
      await sql`INSERT INTO public.audit_activity (tenant_id,trace_id,actor_type,actor_id,source,action,status,entity_type,entity_id)
        VALUES (${scope.tenantId}::uuid,gen_random_uuid(),'user',${scope.userId}::uuid,'b_result.check.failed',
          'create','failed','b_result',${resultId})`.execute(db)
    })
  }

  /** Called after the producer transaction commits, so checking cannot fail the stored result. */
  async checkCreatedResultStatements(scope: BResultScope, receipt: BResultReceipt | null): Promise<void> {
    if (!receipt?.created) return
    try {
      await this.checkStoredStatements(scope, receipt.id)
    } catch {
      console.error('[B result check failed]', { result_id: receipt.id })
    }
  }

  async recheckBResultStatements(scope: BResultScope): Promise<void> {
    this.assertScope(scope)
    const settings = await new ProactiveService(this.db).getOrInitializeSettings(scope.tenantId, scope.userId)
    if (settings.fact_check === false) return

    const { rows } = await sql<{ result_id: string; statement_ids: string[] }>`
      SELECT r.id AS result_id, array_agg(s.id ORDER BY s.ordinal) AS statement_ids
      FROM public.b_result r JOIN public.b_result_statement s
        ON s.tenant_id = r.tenant_id AND s.user_id = r.user_id AND s.result_id = r.id
      WHERE r.tenant_id = ${scope.tenantId}::uuid AND r.user_id = ${scope.userId}::uuid
        AND r.producer_kind = 'b' AND r.created_at < now() - interval '5 minutes'
        AND ${statementNeedsRecheck}
      GROUP BY r.id, r.created_at
      ORDER BY r.created_at DESC, r.id DESC
    `.execute(this.db)
    for (const { result_id: resultId, statement_ids: statementIds } of rows) {
      try {
        await verifyBResultStatements(this.db, { ...scope, resultId }, { statementIds })
      } catch {
        try {
          await this.recordCheckFailure(scope, resultId, statementIds)
        } catch {
          console.error('[B result recheck failed]', { tenant_id: scope.tenantId, result_id: resultId })
        }
      }
    }
  }

  /** Store and immediate routing share a transaction; delivery text and urgency come from the row.
   * The caller supplies only its canonical reader's href and the current verified B preference. */
  async storeAndRoute(input: BResultInput, delivery: { href: string; notify: ProactiveNotifyPreference }): Promise<BResultReceipt & { notification: BResultDelivery; notification_created: boolean }> {
    this.assertScope(input)
    const write = async (db: Kysely<Database>) => {
      const receipt = await new BResultService(db).store(input)
      const { notification, notification_created: notificationCreated } = await new BResultService(db)
        .distributeStored({ tenantId: input.tenantId,userId: input.userId,resultId: receipt.id },delivery)
      // A new notification already invalidates Today through its canonical writer.
      if (receipt.created && !notificationCreated) {
        await sql`UPDATE public.lagebild_section SET stale_since=coalesce(stale_since,now()),dirty_version=dirty_version+1
          WHERE tenant_id=${input.tenantId}::uuid AND user_id=${input.userId}::uuid AND section='today'`.execute(db)
      }
      return { ...receipt, notification, notification_created: notificationCreated }
    }
    if (this.db.isTransaction) return write(this.db)
    const receipt = await this.db.transaction().execute(write)
    if (receipt.created) {
      const check = this.checkCreatedResultStatements(input, receipt)
      if (input.urgency !== 'time_critical') await check
    }
    return receipt
  }

  /** W1 B2: distribute only committed/store-transaction content, never a fresh model payload.
   * Normal rows keep their existing document/report/C placement. */
  private async distributeStored(input: BResultScope & { resultId: string },
    delivery: { href: string; notify: ProactiveNotifyPreference }
  ): Promise<{ notification: BResultDelivery; notification_created: boolean }> {
    this.assertScope(input)
    const row = (await sql<StoredBResult>`SELECT title,original_sentence,source_ref,source_label,
        subject_object_type,subject_object_id,urgency,needs_decision,decision_question,options,provenance,producer_kind
      FROM public.b_result WHERE tenant_id=${input.tenantId}::uuid AND user_id=${input.userId}::uuid
        AND id=${input.resultId}::uuid AND producer_kind IN ('b','mail_processing')`.execute(this.db)).rows[0]
    if (!row) throw new Error('B_RESULT_NOT_STORED')
    if (row.producer_kind === 'mail_processing')
      return { notification: 'not_required', notification_created: false }
    if (row.urgency === 'time_critical') {
      await this.handoff({ tenantId: input.tenantId, userId: input.userId,
        resultId: input.resultId, deliveredBy: 'source' })
    }
    let notification: BResultDelivery = 'not_required'
    let notificationCreated = false
    if (row.urgency === 'time_critical' && !proactiveNotificationRefusal(delivery.notify, row.needs_decision)) {
      const { settings } = await new ProactiveService(this.db).getOrInitialize(input.tenantId, input.userId)
      const evidence = settings.fact_check ? (await sql<{ present: boolean }>`SELECT EXISTS (
        SELECT 1 FROM public.b_result_evidence e
        JOIN public.b_result_statement s ON s.id=e.statement_id AND s.result_id=e.result_id
          AND s.tenant_id=e.tenant_id AND s.user_id=e.user_id
        WHERE s.tenant_id=${input.tenantId}::uuid AND s.user_id=${input.userId}::uuid
          AND s.result_id=${input.resultId}::uuid
      ) AS present`.execute(this.db)).rows[0] : undefined
      const sent = await new NotificationService(this.db).notifySaraInfo({
        tenantId: input.tenantId, userId: input.userId, bResultId: input.resultId,
        title: row.title, message: row.original_sentence, sourceKey: row.source_ref, sourceLabel: row.source_label,
        entityType: row.subject_object_type, entityId: row.subject_object_id, href: delivery.href,
        urgency: row.urgency, needsDecision: row.needs_decision, decisionQuestion: row.decision_question ?? undefined,
        options: row.options, provenance: row.provenance,
        factCheck: settings.fact_check ? (evidence?.present ? 'noch_nicht_geprueft' : 'nicht_belegt') : undefined,
      })
      notification = sent.id && sent.created_at ? 'confirmed' : 'suppressed'
      notificationCreated = sent.created
    }
    return { notification, notification_created: notificationCreated }
  }

  /** Both C and the source use the same persisted content identity. First writer wins. */
  async handoff(input: BResultScope & { resultId: string; deliveredBy: 'c' | 'source' }) {
    this.assertScope(input)
    if (!await this.outputViaCEnabled({ tenantId: input.tenantId, userId: input.userId })) return { id: null, created: false }
    if (!['c','source'].includes(input.deliveredBy)) throw new Error('B_RESULT_HANDOFF_ROUTE_INVALID')
    const write = async (db: Kysely<Database>) => {
      const result = (await sql<{ source_ref: string; subject_object_type: string; subject_object_id: string; revision: string; urgency: string }>`
        SELECT source_ref,subject_object_type,subject_object_id,revision,urgency FROM public.b_result
        WHERE tenant_id=${input.tenantId}::uuid AND user_id=${input.userId}::uuid AND id=${input.resultId}::uuid
      `.execute(db)).rows[0]
      if (!result) throw new Error('B_RESULT_NOT_STORED')
      if (input.deliveredBy === 'source' && result.urgency !== 'time_critical') throw new Error('B_RESULT_HANDOFF_ROUTE_INVALID')
      const key = JSON.stringify([result.source_ref,result.subject_object_type,result.subject_object_id,result.revision])
      const inserted = (await sql<{ id: string }>`INSERT INTO public.structure_handoff
        (tenant_id,user_id,b_result_id,handoff_key,delivered_by)
        VALUES (${input.tenantId}::uuid,${input.userId}::uuid,${input.resultId}::uuid,${key},${input.deliveredBy})
        ON CONFLICT (tenant_id,user_id,handoff_key) DO NOTHING RETURNING id`.execute(db)).rows[0]
      if (inserted) return { id: inserted.id, created: true }
      const existing = (await sql<{ id: string }>`SELECT id FROM public.structure_handoff
        WHERE tenant_id=${input.tenantId}::uuid AND user_id=${input.userId}::uuid AND handoff_key=${key}`.execute(db)).rows[0]
      if (!existing) throw new Error('B_RESULT_HANDOFF_UNCONFIRMED')
      await sql`INSERT INTO public.audit_activity (tenant_id,trace_id,actor_type,actor_id,source,action,status,
        entity_type,entity_id,parent_entity_type,parent_entity_id)
        VALUES (${input.tenantId}::uuid,gen_random_uuid(),'user',${input.userId}::uuid,
          ${'structure_handoff.duplicate.'+input.deliveredBy},'create','conflict','structure_handoff',${existing.id},'b_result',${input.resultId})`.execute(db)
      return { id: existing.id, created: false }
    }
    return this.db.isTransaction ? write(this.db) : this.db.transaction().execute(write)
  }

  /** No age cutoff: late publication and a disabled B must not discard pending handoffs. */
  async readPendingHandoffs(scope: BResultScope, until: Date): Promise<BResultHandoff[]> {
    this.assertScope(scope)
    return (await sql<BResultHandoff>`SELECT handoff.id,handoff.b_result_id AS result_id,handoff.created_at,result.title,result.original_sentence,result.source_label,result.state='erledigt' AS completed,
        result.urgency,result.needs_decision,result.decision_question,result.options
      FROM public.structure_handoff handoff JOIN public.b_result result ON result.id=handoff.b_result_id
        AND result.tenant_id=handoff.tenant_id AND result.user_id=handoff.user_id
      WHERE handoff.tenant_id=${scope.tenantId}::uuid AND handoff.user_id=${scope.userId}::uuid
        AND handoff.status='pending' AND handoff.created_at<=${until}
      ORDER BY handoff.created_at DESC,handoff.id DESC`.execute(this.db)).rows
  }

  /** The appended notice and consumption share Companion's existing owner-locked transaction. */
  async consumeHandoffs(scope: BResultScope, ids: string[], messageId: string): Promise<void> {
    this.assertScope(scope)
    if (!this.db.isTransaction) throw new Error('B_RESULT_HANDOFF_TRANSACTION_REQUIRED')
    if (!ids.length) return
    const changed = (await sql<{ id: string }>`UPDATE public.structure_handoff handoff
      SET status='consumed',consumed_at=GREATEST(clock_timestamp(),handoff.created_at),consumed_by=${messageId}::uuid
      WHERE handoff.tenant_id=${scope.tenantId}::uuid AND handoff.user_id=${scope.userId}::uuid
        AND handoff.id=ANY(${ids}::uuid[]) AND handoff.status='pending'
        AND EXISTS(SELECT 1 FROM public.chat_messages message JOIN public.chat_threads thread ON thread.id=message.thread_id
          WHERE message.id=${messageId}::uuid AND thread.tenant_id=handoff.tenant_id AND thread.owner_user_id=handoff.user_id
            AND message.role='system' AND message.message_key='chat.runtime.companionContext'
            AND message.message_params->'companion_context'->'handoff_ids' @> jsonb_build_array(handoff.id::text))
      RETURNING handoff.id`.execute(this.db)).rows
    if (changed.length !== ids.length) throw new Error('B_RESULT_HANDOFF_CONSUMPTION_CONFLICT')
  }

  /** Called by the server that commits the corresponding publication, handoff or completion.
   * Passing its transaction keeps that effect and this state change atomic. */
  async transition(input: BResultScope & { id: string; from: BResultState; to: BResultState }): Promise<BResultTransitionReceipt> {
    this.assertScope(input)
    const step = transitions[input.to]
    if (!step || step.from !== input.from) throw new Error('B_RESULT_TRANSITION_INVALID')
    const changed = (await sql<Omit<BResultTransitionReceipt, 'changed'>>`
      UPDATE public.b_result result SET state=${input.to},
        ${sql.ref(step.timestamp)}=GREATEST(clock_timestamp(),result.created_at,result.classified_at,
          result.displayed_at,result.handed_to_a_at,result.completed_at)
      WHERE result.tenant_id=${input.tenantId}::uuid AND result.user_id=${input.userId}::uuid
        AND result.id=${input.id}::uuid AND result.state=${input.from}
        AND EXISTS (SELECT 1 FROM public.user_roles role WHERE role.tenant_id=result.tenant_id
          AND role.user_id=result.user_id AND role.role IN ('admin','user'))
      RETURNING id,state,${sql.ref(step.timestamp)} AS transitioned_at
    `.execute(this.db)).rows[0]
    if (changed) return { ...changed, changed: true }
    // Retrying the same edge preserves its original timestamp. A different current state conflicts.
    const existing = (await sql<Omit<BResultTransitionReceipt, 'changed'>>`
      SELECT result.id,result.state,${sql.ref(step.timestamp)} AS transitioned_at FROM public.b_result result
      WHERE result.tenant_id=${input.tenantId}::uuid AND result.user_id=${input.userId}::uuid
        AND result.id=${input.id}::uuid AND result.state=${input.to}
        AND EXISTS (SELECT 1 FROM public.user_roles role WHERE role.tenant_id=result.tenant_id
          AND role.user_id=result.user_id AND role.role IN ('admin','user'))
    `.execute(this.db)).rows[0]
    if (!existing) throw new Error('B_RESULT_STATE_CONFLICT')
    return { ...existing, changed: false }
  }

  /** Persisted creator identity survives asynchronous rendering and later setting changes.
   * A stored source list is lineage metadata, never authorization or a quoted claim. */
  private async backgroundProducerRun(scope: BResultScope & { runId: string | null }): Promise<{ session_id: string; source_turn_id: string; thread_id: string } | null> {
    if (!scope.runId) return null
    this.assertScope(scope)
    if (!await this.outputViaCEnabled(scope)) return null
    const run = (await agentSessionRepository.readBResultProactiveRunSource(agentSessionRepository.agentSessionScope(scope.tenantId, this.db), { userId: scope.userId, runId: scope.runId })).rows[0]
    if (!run?.proactive) return null
    if (run.proactive.schema !== 'sara.proactive.run.v1' || run.proactive.user_id !== scope.userId || !run.snapshot_matches)
      throw new Error('B_RESULT_PRODUCER_UNCONFIRMED')
    return { session_id: run.session_id,source_turn_id: String(run.proactive.source_turn_id),thread_id: run.thread_id }
  }

  /** Called ONLY by CanonicalArtifactService inside the successful creation/settlement transaction. */
  async storeArtifactResult(input: BResultScope & {
    artifactRef: string; revisionId: string; title: string; originalSentence: string; manifest: unknown
    sessionId: string | null; runId: string | null; stepId: string | null
  }): Promise<BResultReceipt | null> {
    const run = await this.backgroundProducerRun(input)
    if (!run) return null
    if (!this.db.isTransaction) throw new Error('B_RESULT_ARTIFACT_TRANSACTION_REQUIRED')
    if (input.sessionId !== run.session_id) throw new Error('B_RESULT_OWNER_CONTEXT_REQUIRED')
    const manifest = input.manifest && typeof input.manifest === 'object' && !Array.isArray(input.manifest)
      ? input.manifest as Record<string, unknown> : {}
    const coverage = manifest.coverage && typeof manifest.coverage === 'object' && !Array.isArray(manifest.coverage)
      ? manifest.coverage as Record<string, unknown> : {}
    const readers = coverage.session_reader_sources
    // Only the reserved runtime envelope is lineage; an authored 'lineage' field is untrusted source text.
    const lineage = readers && typeof readers === 'object' && !Array.isArray(readers) &&
      (readers as Record<string, unknown>).schema === 'sara.artifact-session-readers.v1' &&
      (readers as Record<string, unknown>).session_id === run.session_id &&
      ((readers as Record<string, unknown>).reader_scope !== 'producing_run' || (readers as Record<string, unknown>).run_id === input.runId) ? readers as Record<string, unknown> : {}
    return this.storeEnvelope({
      tenantId: input.tenantId,userId: input.userId,producerKind: 'b',resultKind: 'work_product',
      sourceRef: 'artifact_revision:'+input.revisionId,sourceLabel: input.title,
      subjects: [{ type: 'artifact',ref: input.artifactRef }],title: input.title,
      originalSentence: nonempty(input.originalSentence) ? input.originalSentence : input.title,
      statements: [{ originalSentence: input.title,evidence: [] }],lineage,
      urgency: 'normal',needsDecision: false,
      provenance: { actor: 'sara_background',requested_by_user_id: input.userId,
        session_id: input.sessionId,run_id: input.runId,step_id: input.stepId,wake_id: null },
    })
  }

  /** B's final run report is quiet; its artifact is already a distinct stored document result. */
  async quietBackgroundChatResult(scope: BResultScope & { runId: string | null; threadId: string; turnId: string | null }): Promise<boolean> {
    const run = await this.backgroundProducerRun(scope)
    if (!run) return false
    if (run.thread_id === scope.threadId && run.source_turn_id === scope.turnId) return true
    return (await agentSessionRepository.hasBResultOwnedChatArtifact(agentSessionRepository.agentSessionScope(scope.tenantId, this.db), { userId: scope.userId, runId: scope.runId, threadId: scope.threadId })).rows[0]?.present === true
  }

  /** The canonical final-message, turn, run and report row commit together. */
  async storeRunReport(input: BResultScope & {
    sessionId: string; runId: string; stepId: string; turnId: string; threadId: string
    messageId: string; originalSentence: string; sources: unknown
  }): Promise<BResultReceipt | null> {
    const run = await this.backgroundProducerRun(input)
    if (!run || run.source_turn_id !== input.turnId) return null
    if (!this.db.isTransaction) throw new Error('B_RESULT_REPORT_TRANSACTION_REQUIRED')
    if (run.session_id !== input.sessionId || run.thread_id !== input.threadId) throw new Error('B_RESULT_OWNER_CONTEXT_REQUIRED')
    if (!nonempty(input.originalSentence)) throw new Error('B_RESULT_ENVELOPE_INVALID')
    const title = input.originalSentence.split('\n').find(nonempty) ?? input.originalSentence
    return this.storeEnvelope({
      tenantId: input.tenantId,userId: input.userId,producerKind: 'b',resultKind: 'report',
      sourceRef: 'agent_session_run:'+input.runId,sourceLabel: title,
      subjects: [{ type: 'chat_thread',ref: input.threadId }],title,originalSentence: input.originalSentence,
      statements: [{ originalSentence: input.originalSentence,evidence: [] }],
      lineage: { schema: 'sara.stored-chat-report-sources.v1',sources: input.sources ?? [],
        basis: 'stored_message_sources_after_admission',
        limitation: 'Stored message sources are not a complete session-reader history or per-claim proof; the producing session remains the recovery path.' },
      urgency: 'normal',needsDecision: false,
      provenance: { actor: 'sara_background',requested_by_user_id: input.userId,
        session_id: input.sessionId,run_id: input.runId,step_id: input.stepId,message_id: input.messageId,wake_id: null },
    })
  }

  /** Legacy B callers retain their exact revision and original notification text. */
  async store(input: BResultInput): Promise<BResultReceipt> {
    this.assertScope(input)
    if (input.provenance.actor !== 'sara_background' || input.provenance.requested_by_user_id !== input.userId)
      throw new Error('B_RESULT_OWNER_CONTEXT_REQUIRED')
    if (input.subjectObjectType === 'email_message') {
      const payment = await readEmailPaymentResult(this.db, { ...input, emailMessageId: input.subjectObjectId })
      if (payment) return { id: payment.id, created_at: payment.created_at, state: payment.state, created: false }
    }
    const options = todayDecisionOptionsSchema.parse(input.needsDecision ? input.options ?? null : null)
    const decisionQuestion = input.needsDecision ? input.decisionQuestion ?? null : null
    const revision = createHash('sha256').update(JSON.stringify([
      input.title, input.originalSentence, input.urgency, input.needsDecision, decisionQuestion, options,
    ])).digest('hex')
    return this.storeEnvelopeRevision({
      ...input, producerKind: 'b', resultKind: input.needsDecision ? 'question' : 'finding',
      subjects: [{ type: input.subjectObjectType, ref: input.subjectObjectId }],
      statements: [{ originalSentence: input.originalSentence, evidence: [] }], lineage: {},
    }, revision)
  }

  /** Source authorization and handle resolution belong to the calling runtime reader.
   * An attached source is evidence metadata, never a new read grant. */
  async storeEnvelope(input: ResultEnvelopeInput): Promise<BResultReceipt> {
    return this.storeEnvelopeRevision(input)
  }

  private async storeEnvelopeRevision(input: ResultEnvelopeInput, legacyRevision?: string): Promise<BResultReceipt> {
    this.assertScope(input)
    if (input.provenance.requested_by_user_id !== input.userId ||
        (input.producerKind === 'b' && input.provenance.actor !== 'sara_background'))
      throw new Error('B_RESULT_OWNER_CONTEXT_REQUIRED')
    if (!producerKinds.has(input.producerKind) || !resultKinds.has(input.resultKind) ||
        !Array.isArray(input.subjects) || !Array.isArray(input.statements) ||
        !input.lineage || typeof input.lineage !== 'object' || Array.isArray(input.lineage))
      throw new Error('B_RESULT_ENVELOPE_INVALID')
    const subjectMap = new Map<string, ResultSubject>()
    for (const subject of input.subjects) {
      if (!subject || !subjectKinds.has(subject.type) || !nonempty(subject.ref)) throw new Error('B_RESULT_ENVELOPE_INVALID')
      const raw = subject.ref.startsWith(subject.type+':') ? subject.ref.slice(subject.type.length+1) : subject.ref
      if (!nonempty(raw) || (uuidSubjectKinds.has(subject.type) && !uuidPattern.test(raw))) throw new Error('B_RESULT_ENVELOPE_INVALID')
      const ref = uuidSubjectKinds.has(subject.type) ? raw.toLowerCase() : raw
      subjectMap.set(JSON.stringify([subject.type,ref]), { type: subject.type, ref })
    }
    const subjects = [...subjectMap].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([,subject]) => subject)
    const identity = subjects.length === 1 ? subjects[0]!.type+':'+subjects[0]!.ref : JSON.stringify(subjects.map(s => [s.type,s.ref]))
    const identityHash = createHash('md5').update(identity, 'utf8').digest('hex')
    for (const statement of input.statements) {
      if (!statement || !nonempty(statement.originalSentence) || !Array.isArray(statement.evidence) ||
          statement.evidence.some(e => !e || !nonempty(e.sourceRef) || !nonempty(e.quote)))
        throw new Error('B_RESULT_ENVELOPE_INVALID')
    }
    const options = todayDecisionOptionsSchema.parse(input.needsDecision ? input.options ?? null : null)
    const decisionQuestion = input.needsDecision ? input.decisionQuestion ?? null : null
    const revision = legacyRevision ?? createHash('sha256').update(JSON.stringify(contentValue([
      input.title,input.originalSentence,input.urgency,input.needsDecision,decisionQuestion,options,
      input.resultKind,subjects,input.statements,input.lineage,
    ]))).digest('hex')
    const single = subjects.length === 1 ? subjects[0] : undefined
    // Other producers keep subjects only in child rows. The legacy UNIQUE lacks
    // producer_kind and must not reject a different producer's valid result.
    const legacyId = input.producerKind === 'b' && single && uuidPattern.test(single.ref) ? single.ref : null
    const write = async (db: Kysely<Database>): Promise<BResultReceipt> => {
      const appendDetails = async (resultId: string, append: boolean) => {
        const offsets = append ? (await sql<{ subject: number; statement: number }>`
          SELECT coalesce((SELECT max(ordinal)+1 FROM public.b_result_subject
            WHERE tenant_id=${input.tenantId}::uuid AND user_id=${input.userId}::uuid AND result_id=${resultId}::uuid),0) AS subject,
            coalesce((SELECT max(ordinal)+1 FROM public.b_result_statement
            WHERE tenant_id=${input.tenantId}::uuid AND user_id=${input.userId}::uuid AND result_id=${resultId}::uuid),0) AS statement
        `.execute(db)).rows[0]! : { subject: 0, statement: 0 }
        for (const [ordinal,subject] of subjects.entries()) {
          await sql`INSERT INTO public.b_result_subject (tenant_id,user_id,result_id,ordinal,subject_type,subject_ref)
            VALUES (${input.tenantId}::uuid,${input.userId}::uuid,${resultId}::uuid,${offsets.subject+ordinal},${subject.type},${subject.ref})
            ON CONFLICT (tenant_id,user_id,result_id,subject_type,subject_ref) DO NOTHING`.execute(db)
        }
        for (const [ordinal,statement] of input.statements.entries()) {
          const stored = (await sql<{ id: string }>`INSERT INTO public.b_result_statement
            (tenant_id,user_id,result_id,ordinal,original_sentence)
            VALUES (${input.tenantId}::uuid,${input.userId}::uuid,${resultId}::uuid,${offsets.statement+ordinal},${statement.originalSentence})
            RETURNING id`.execute(db)).rows[0]
          if (!stored) throw new Error('B_RESULT_NOT_STORED')
          for (const [position,evidence] of statement.evidence.entries()) {
            await sql`INSERT INTO public.b_result_evidence (tenant_id,user_id,result_id,statement_id,ordinal,source_ref,quote)
              VALUES (${input.tenantId}::uuid,${input.userId}::uuid,${resultId}::uuid,${stored.id}::uuid,
                ${position},${evidence.sourceRef},${evidence.quote})`.execute(db)
          }
        }
      }
      const payment = input.producerKind === 'mail_processing' && /^sara[.]info:payment:[0-9a-f]{64}$/.test(input.sourceRef)
      if (payment) {
        if (input.sourceRef !== 'sara.info:payment:'+input.lineage.payment_key)
          throw new Error('EMAIL_PAYMENT_RESULT_SCOPE_REQUIRED')
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([input.tenantId,input.userId,input.sourceRef])},0))`.execute(db)
        const existing = (await sql<{ id: string; created_at: Date | string; state: BResultState; revision: string }>`
          SELECT id,created_at,state,revision FROM public.b_result WHERE tenant_id=${input.tenantId}::uuid
            AND user_id=${input.userId}::uuid AND producer_kind='mail_processing' AND source_ref=${input.sourceRef}
        `.execute(db)).rows[0]
        if (existing) {
          if (existing.revision === revision) return { id: existing.id, created_at: existing.created_at, state: existing.state, created: false }
          const patch = { revision, title: input.title, original_sentence: input.originalSentence,
            urgency: input.urgency, needs_decision: input.needsDecision, decision_question: decisionQuestion,
            options, provenance: input.provenance, lineage: input.lineage }
          const updated = (await sql<{ changed: boolean }>`SELECT public.revise_email_payment_result(
            ${input.tenantId}::uuid,${input.userId}::uuid,${existing.id}::uuid,${JSON.stringify(patch)}::jsonb) AS changed`.execute(db)).rows[0]
          if (!updated?.changed) throw new Error('B_RESULT_NOT_STORED')
          await appendDetails(existing.id, true)
          return { id: existing.id, created_at: existing.created_at, state: existing.state, created: false, revised: true }
        }
      }
      const inserted = (await sql<{ id: string; created_at: Date | string; state: 'neu' }>`
        INSERT INTO public.b_result (tenant_id,user_id,source_ref,source_label,subject_object_type,
          subject_object_id,revision,title,original_sentence,urgency,needs_decision,decision_question,options,provenance,
          producer_kind,result_kind,lineage,subject_set_identity)
        SELECT ${input.tenantId}::uuid,${input.userId}::uuid,${input.sourceRef},${input.sourceLabel},
          ${single?.type ?? 'none'},${legacyId}::uuid,${revision},${input.title},
          ${input.originalSentence},${input.urgency},${input.needsDecision},${decisionQuestion},
          ${options === null ? null : JSON.stringify(options)}::jsonb,${JSON.stringify(input.provenance)}::jsonb,
          ${input.producerKind},${input.resultKind},${JSON.stringify(input.lineage)}::jsonb,${identity}
        WHERE EXISTS (SELECT 1 FROM public.user_roles role
          WHERE role.tenant_id=${input.tenantId}::uuid AND role.user_id=${input.userId}::uuid
            AND role.role IN ('admin','user'))
        ON CONFLICT DO NOTHING RETURNING id,created_at,state
      `.execute(db)).rows[0]
      if (!inserted) {
        const existing = (await sql<{ id: string; created_at: Date | string; state: BResultState }>`
          SELECT result.id,result.created_at,result.state FROM public.b_result result
          WHERE result.tenant_id=${input.tenantId}::uuid AND result.user_id=${input.userId}::uuid
            AND result.producer_kind=${input.producerKind} AND result.source_ref=${input.sourceRef} AND result.revision=${revision}
            AND pg_catalog.md5(coalesce(result.subject_set_identity,result.subject_object_type||':'||coalesce(result.subject_object_id::text,'')))=${identityHash}
            AND coalesce(result.subject_set_identity,result.subject_object_type||':'||coalesce(result.subject_object_id::text,''))=${identity}
            AND EXISTS (SELECT 1 FROM public.user_roles role WHERE role.tenant_id=result.tenant_id
              AND role.user_id=result.user_id AND role.role IN ('admin','user'))
        `.execute(db)).rows[0]
        if (!existing) throw new Error('B_RESULT_NOT_STORED')
        await sql`INSERT INTO public.audit_activity (tenant_id,trace_id,actor_type,actor_id,source,action,status,entity_type,entity_id)
          VALUES (${input.tenantId}::uuid,gen_random_uuid(),'user',${input.userId}::uuid,
            ${'b_result.duplicate.'+input.producerKind},'create','conflict','b_result',${existing.id})`.execute(db)
        return { ...existing, created: false }
      }
      await appendDetails(inserted.id, false)
      return { ...inserted, created: true }
    }
    return this.db.isTransaction ? write(this.db) : this.db.transaction().execute(write)
  }
}
