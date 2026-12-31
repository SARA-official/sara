import { uncategorizedChatThread } from './ProactivePrivacy'
import { calendarEventActiveSql, calendarEventWeightSql } from './CalendarOwnerSettings'
import { proactiveCalendarState } from './ProactiveCalendarState'
import { PROACTIVE_WAKE_MAX_ATTEMPTS } from './ProactiveWakeReliability'
import { proactiveWakeDetailSql, readProactiveWakeDetail } from './ProactiveWakeDetail'
import { readProcessedMail } from './read-adapters/BackgroundWorkReadAdapter'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import type { ProactiveSettings } from './ProactivePolicy'
import { ReadCursorStaleError, type ServerReadCheckpoint, type ServerReadPage } from './read-adapters/ReadAdapter'
import type { CompletedWorkCursor } from './ActiveWorkProjectionService'
import type { MailLabel } from './atomic-units/EmailInboundGateVerdictReader'
import { countProactiveArchiveMail, readProactiveMailAgeCoverage, readProactiveMailAssessments, readProactiveIdleMail, readProactiveContactTraffic, currentProactiveMailAssessmentSources, proactiveMailAssessment, proactiveMailTier, readCurrentMailAssessments, type ProactiveContactTraffic, type ProactiveMailAssessment, type ProactiveMailProcessing, type ProactiveMailTier } from './EmailMessageAssessmentRead'
import { normalizeEmailSpeakerMessageId } from './EmailMessageSpeakerViewService'
export { readProactiveMailAssessments } from './EmailMessageAssessmentRead'
export type { ProactiveMailAssessment } from './EmailMessageAssessmentRead'

export const PROACTIVE_DELTA_PAGE_SIZE = 25
const PROACTIVE_WINDOW_DELIVERY_LIMIT = 50
const PROACTIVE_CHAT_THREADS_PER_WAKE = 5
const PROACTIVE_MAIL_LOOKBACK_MS = 7 * 86_400_000

function proactiveMailRecentFrom(now: string) {
  return new Date(Date.parse(now) - PROACTIVE_MAIL_LOOKBACK_MS).toISOString()
}

function proactiveMailOriginalAt(receivedAt: unknown, sentAt: unknown, fallback: unknown) {
  const at = receivedAt ?? sentAt ?? fallback
  return typeof at === 'string' && Number.isFinite(Date.parse(at)) ? at : null
}

function calendarObservationDate(value: unknown, allDay: boolean): string | null {
  if (!allDay) return typeof value === 'string' ? value : null
  if (typeof value === 'string') return value.slice(0, 10)
  if (!(value instanceof Date)) return null
  // PostgreSQL DATE is decoded as local midnight in the Core process.
  const year = String(value.getFullYear()).padStart(4, '0')
  const month = String(value.getMonth() + 1).padStart(2, '0')
  const day = String(value.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** Structured source observations, kept separate from transport prose and coverage/cursors. */
export interface ProactiveSourceObservation {
  source_ref: string
  observed_at: string
  source_refs: string[]
}
export interface ProactiveMailObservation extends ProactiveSourceObservation {
  sender: string
  subject: string
  received_at: string | null
  sent_at?: string | null
  direction?: 'inbound' | 'outbound' | null
  content: string
  content_truncated: boolean
  /** Unicode code-point counts; null means the upstream reader did not establish the original length. */
  content_total_chars?: number | null
  content_included_chars?: number
  thread_ref: string
  /** Absent on earlier persisted wakes; new captures explicitly distinguish pending. */
  assessment?: ProactiveMailAssessment | null
  processing?: ProactiveMailProcessing
  /** Absent on older captures; null means there was no uniquely resolved authorized contact. */
  contact_traffic?: ProactiveContactTraffic | null
  same_message_refs?: string[]
  mail_labels?: MailLabel[]
  mail_tier?: ProactiveMailTier
  /** Existing S6 source-provenance contract; projected from the same classification. */
  tier?: ProactiveMailTier['tier']
  subclass?: ProactiveMailTier['subclass']
  hard_rejected?: boolean
}
export interface ProactiveTaskObservation extends ProactiveSourceObservation {
  title: string
  change: 'record_created' | 'record_updated'
  status: string
  due_at: string | null
  assignee: string | null
  description: string | null
  changed_fields?: Array<{ field: string; before: unknown; after: unknown }>
}
export interface ProactiveKnowledgeObservation extends ProactiveSourceObservation {
  subject: string
  change: 'created' | 'updated' | 'recorded' | 'withdrawn' | 'superseded' | 'contested' | 'retracted' | 'invalidated' | 'expired' | 'archived'
  content: string | null
  superseding_ref: string | null
  subject_ref?: string
  label_key?: string
  recorded_at?: string
  value?: unknown
  change_actor?: string
  replacement_value?: unknown
  disputed_value?: unknown
  contradiction_group?: string
  original_refs?: string[]
  mail_assessments?: Array<{ source_ref: string; assessment: ProactiveMailAssessment }>
  original_sources?: Array<{ source_ref: string; domain?: string; read_mode?: string; record_ref?: string; thread_ref?: string; role?: string; observed_at?: string | null }>
  support_state?: string
  confirmation_state?: string
  valid_from?: string | null
  valid_until?: string | null
}
export interface ProactiveChatObservation extends ProactiveSourceObservation {
  thread_ref: string
  topic: string
  author: 'user' | 'assistant'
  content: string
  content_truncated: boolean
  content_total_chars?: number | null
  knowledge_disposition?: Array<{ unit_ref: string; state: string; replacement_unit_ref: string | null }>
}
export interface ProactiveCalendarObservation extends ProactiveSourceObservation {
  meaningful_state?: string | null
  title: string
  change: 'created' | 'updated' | 'cancelled'
  all_day: boolean
  starts_at: string | null
  ends_at: string | null
  status: string
}
export interface ProactiveRoutineObservation extends ProactiveSourceObservation {
  title: string
  result: string | null
  partial: boolean
  href: string | null
}
export interface ProactiveMailRoutineDraftObservation extends ProactiveSourceObservation {
  subject: string
  recipients: unknown
  created_at: string
}
export interface ProactiveDecisionObservation extends ProactiveSourceObservation {
  title: string
  decision: 'done' | 'answered'
  answer?: string
  href: string | null
}
export interface ProactiveSourceInformation {
  mail: ProactiveMailObservation[]
  idle_mail?: ProactiveMailObservation[]
  tasks: ProactiveTaskObservation[]
  knowledge: ProactiveKnowledgeObservation[]
  chats: ProactiveChatObservation[]
  /** Optional so persisted earlier wake batches replay without rewriting their facts. */
  calendar?: ProactiveCalendarObservation[]
  routines?: ProactiveRoutineObservation[]
  decisions?: ProactiveDecisionObservation[]
  mail_routine_drafts?: ProactiveMailRoutineDraftObservation[]
}
export interface ProactiveDeltaCursor {
  at: string
  id: string
}
/** Native reader tokens stay bound to their exact window until its pages are consumed. */
export interface ProactiveSourcePage {
  from: string
  through: string
  cursor: string | null
  thread_ref?: string
  transcript_cursor?: string | null
  thread_next_cursor?: string | null
  checkpoint?: ServerReadCheckpoint | null
  mail_date_basis?: 'ingested_at'
  /** The original-date cutoff already used to account for inherited archive windows. */
  mail_original_from?: string
  /** Private mailbox selector for an ingestion window omitted during a reconnect outage. */
  mail_source_account_id?: string
  /** Exclusive native position when the omitted range starts partway through a window. */
  mail_recovery_before?: ProactiveWindowPosition
  /** Exclusive lower position when the mailbox returned before the window was exhausted. */
  mail_recovery_after?: ProactiveWindowPosition
  /** Original dates below this boundary have already been counted in the remaining windows. */
  mail_age_from?: string
  transcript_checkpoint?: ServerReadCheckpoint | null
  thread_next_checkpoint?: ServerReadCheckpoint | null
  restart_reason?: 'revision_changed'
  /** Mechanical change-index position, not a model selector or an expiring native token. */
  index_position?: ProactiveDeltaCursor | null
  completed_cursor?: CompletedWorkCursor | null
  /** Sources that read new changes first keep unfinished windows in newest-first order. */
  open_windows?: ProactiveSourcePage[]
  chat_progress?: ProactiveChatWindowProgress
}
interface ProactiveChatThreadProgress {
  ref: string
  checkpoint?: ServerReadCheckpoint
  /** A revised transcript restarts below this already-disclosed boundary. */
  after?: ProactiveWindowPosition
}
interface ProactiveChatWindowProgress {
  list_basis?: 'message_window'
  list_from: string
  list_through: string
  list_complete: boolean
  list_checkpoint?: ServerReadCheckpoint
  pending_threads: ProactiveChatThreadProgress[]
  completed_threads: string[]
  legacy_message_refs?: string[]
}
export interface ProactiveSourceProof {
  ref: string
  snapshot: Record<string, unknown>
}
export interface ProactiveDeltaBatch {
  deltas: Array<Record<string, unknown>>
  activity_cursor: ProactiveDeltaCursor
  retry_of?: string
  information?: ProactiveSourceInformation
  source_proofs?: ProactiveSourceProof[]
  source_pages?: Record<string, ProactiveSourcePage>
  capture_anchor: string | null
  processed_mail_count?: number
}

interface ProactiveWindowRead<T> {
  data: T
  deliveredRefs: string[]
  cursor?: string | null
  checkpoint?: ServerReadCheckpoint | null
  nextPage?: ProactiveSourcePage | null
  defer?: boolean
}

interface ProactiveWindowReadOptions {
  count: number
  before: ProactiveWindowPosition | undefined
  firstInWindow: boolean
  isFresh: boolean
  seen: ReadonlySet<string>
}

interface ProactiveWindowPosition {
  at: string
  id: string
}

interface ProactiveWindowOptions {
  deliveryLimit?: number
  freshToEnd?: boolean
  restartNativeCheckpoints?: boolean
}

function openSourceWindows(previous: ProactiveSourcePage | undefined): ProactiveSourcePage[] {
  if (!previous) return []
  if (previous.open_windows) return [...previous.open_windows]
  return previous.cursor || previous.checkpoint || previous.restart_reason || previous.thread_ref || previous.chat_progress
    ? [previous] : []
}

function openWindowSummary(windows: ProactiveSourcePage[]) {
  return {
    open_window_count: windows.length,
    open_windows_oldest_from: windows.reduce<string | null>((oldest, window) =>
      oldest === null || comparableWindowTime(window.from) < comparableWindowTime(oldest) ? window.from : oldest, null),
  }
}

function proactiveSourceErrorCode(error: unknown) {
  return error instanceof Error && /^[A-Z][A-Z_]+$/.test(error.message)
    ? error.message : 'CANONICAL_SOURCE_READ_UNAVAILABLE'
}

// Canonical checkpoints are descending timestamp/UUID keysets. Preserve the
// PostgreSQL fractional digits when comparing ties in a shortened window.
function comparableWindowTime(value: string) {
  const iso = new Date(value).toISOString()
  const fraction = /\.(\d{1,6})Z$/.exec(value)?.[1]
  return fraction ? iso.replace(/\.\d{3}Z$/, `.${fraction.padEnd(6, '0')}Z`) : iso.replace(/Z$/, '000Z')
}

function windowRestartPosition(page: ProactiveSourcePage): ProactiveWindowPosition | undefined {
  const position = page.checkpoint?.position as Partial<ProactiveWindowPosition> | undefined
  if (typeof position?.at !== 'string' || typeof position.id !== 'string' ||
      !Number.isFinite(Date.parse(position.at)) || !/^[0-9a-f-]{36}$/i.test(position.id)) return
  const at = comparableWindowTime(position.at)
  if (at >= comparableWindowTime(page.from) && at <= comparableWindowTime(page.through))
    return { at: position.at, id: position.id.toLowerCase() }
}

function beforeWindowPosition(
  record: Record<string, unknown>, dateField: 'effective_at' | 'recorded_at', position: ProactiveWindowPosition | undefined,
) {
  if (!position) return true
  const at = record[dateField]
  const ref = record.ref
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at)) || typeof ref !== 'string')
    throw new Error('PROACTIVE_WINDOW_POSITION_UNAVAILABLE')
  const candidate = comparableWindowTime(at), boundary = comparableWindowTime(position.at)
  return candidate < boundary || (candidate === boundary && ref.slice(ref.indexOf(':') + 1) < position.id)
}

async function planSourceWindows<T>(
  previous: ProactiveSourcePage | undefined, startedAt: string, now: string,
  read: (page: ProactiveSourcePage, options: ProactiveWindowReadOptions) => Promise<ProactiveWindowRead<T>>,
  { deliveryLimit = PROACTIVE_WINDOW_DELIVERY_LIMIT, freshToEnd = true, restartNativeCheckpoints = true }: ProactiveWindowOptions = {},
) {
  const fresh = { from: previous?.through ?? startedAt, through: now, cursor: null }
  const pending = openSourceWindows(previous)
  const reads: T[] = []
  const seen = new Set<string>()
  let remaining = deliveryLimit
  let restarted = false
  let replayedWindow = false
  let openWindowError: string | undefined

  const consume = async (window: ProactiveSourcePage, isFresh: boolean) => {
    const readToEnd = isFresh && freshToEnd
    let page = window
    let before: ProactiveWindowPosition | undefined
    let firstInWindow = true
    let restartedThisWindow = false
    const restart = () => {
      // Older receive-time positions cannot bound an ingestion-time window.
      before = page.restart_reason ? undefined : windowRestartPosition(page)
      if (page.mail_source_account_id) {
        // Keep the original query binding and carry the restart position separately.
        const { restart_reason: _, ...boundWindow } = page
        page = { ...boundWindow, cursor: null, checkpoint: null,
          mail_recovery_before: before ?? page.mail_recovery_before }
      } else {
        page = { from: page.from, through: before?.at ?? page.through, cursor: null }
      }
      restarted = true
      restartedThisWindow = true
      replayedWindow ||= !before
    }
    if (restartNativeCheckpoints && (page.restart_reason || (page.cursor && !page.checkpoint))) restart()
    while (readToEnd || remaining > 0) {
      try {
        const count = readToEnd ? PROACTIVE_DELTA_PAGE_SIZE : Math.min(PROACTIVE_DELTA_PAGE_SIZE, remaining)
        const result = await read(page, { count, before, firstInWindow, isFresh, seen })
        reads.push(result.data)
        const seenBefore = seen.size
        for (const ref of result.deliveredRefs) seen.add(ref)
        if (!readToEnd) remaining -= seen.size - seenBefore
        const nextPage = result.nextPage !== undefined ? result.nextPage : result.checkpoint
          ? { ...page, cursor: result.cursor ?? null, checkpoint: result.checkpoint } : null
        if (!nextPage || result.defer) return nextPage
        page = nextPage
        before = undefined
        firstInWindow = false
        window = page
      } catch (error) {
        if (restartNativeCheckpoints && !isFresh && !restartedThisWindow &&
            page.checkpoint && error instanceof ReadCursorStaleError &&
            ['revision_changed', 'query_mismatch', 'view_mismatch', 'malformed', 'unverified'].includes(error.reason)) {
          restart()
          continue
        }
        if (isFresh) throw error
        openWindowError = proactiveSourceErrorCode(error)
        return window
      }
    }
    return page
  }

  const openWindows: ProactiveSourcePage[] = []
  const freshRemainder = await consume(fresh, true)
  if (freshRemainder) openWindows.push(freshRemainder)
  for (const [index, window] of pending.entries()) {
    if (remaining <= 0) {
      openWindows.push(...pending.slice(index))
      break
    }
    const remainder = await consume(window, false)
    if (remainder) openWindows.push(remainder)
    if (openWindowError) {
      openWindows.push(...pending.slice(index + 1))
      break
    }
  }
  return {
    page: { ...fresh, open_windows: openWindows },
    reads,
    restarted,
    replayedWindow,
    coverage: { ...openWindowSummary(openWindows), ...(openWindowError ? { open_window_error: openWindowError } : {}) },
  }
}

/** Use the same origin projection as Decide; no date window or row cap for open drafts. */
async function readOpenMailRoutineDrafts(
  db: Kysely<Database>, scope: { tenantId: string; userId: string }, ids?: string[]
): Promise<ProactiveMailRoutineDraftObservation[]> {
  const { readDraftDecisionContexts } = await import('./outbound/drafts/OutboundDraftDecisionContext')
  let query = db.selectFrom('outbound_draft').select(['id', 'subject', 'to_addrs', 'cc_addrs', 'bcc_addrs', 'created_at'])
    .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId).where('state', '=', 'draft')
  if (ids) query = query.where('id', 'in', ids)
  const drafts = await query.orderBy('created_at').orderBy('id').execute()
  const contexts = await readDraftDecisionContexts(db, scope, drafts.map(draft => draft.id))
  return drafts.filter(draft => contexts.get(draft.id)?.origin === 'mail_routine').map(draft => ({
    source_ref: `outbound_draft:${draft.id}`, source_refs: [`outbound_draft:${draft.id}`],
    observed_at: new Date(draft.created_at).toISOString(), created_at: new Date(draft.created_at).toISOString(),
    subject: draft.subject, recipients: { to: draft.to_addrs, cc: draft.cc_addrs, bcc: draft.bcc_addrs },
  }))
}

/** Reuse source revision proofs AND the canonical owner-only transcript admission. */
export async function snapshotProactiveSourceDisclosure(
  db: Kysely<Database>, scope: { tenantId: string; userId: string; threadId: string; sessionId: string }, refs: string[]
) {
  const { snapshotReadSummarySourceBatch, snapshotReadSummarySource, readSummaryHash } = await import('../ai-employees/canonical/runtime/readWorkingSummary')
  const { TenantAccessService } = await import('./TenantAccessService')
  const actor = await new TenantAccessService({ db }).resolveTenantContextFresh({
    requestedTenantId: scope.tenantId, userId: scope.userId,
  })
  if (actor.tenantId !== scope.tenantId || !actor.tenantRole ||
      !actor.memberships.some(member => member.tenant_id === scope.tenantId))
    return new Map<string, Record<string, unknown> | null>(refs.map(ref => [ref, null]))
  const snapshots = await snapshotReadSummarySourceBatch(db, scope,
    refs.filter(ref => !/^(chat_message|email_message|outbound_draft):/.test(ref)), 'semantic_source', undefined, 'reserve')
  const knowledge = refs.filter(ref => ref.startsWith('atomic_unit:'))
  if (knowledge.length) {
    const { KnowledgeAtomicReadGateway } = await import('./read-adapters/KnowledgeAtomicReadGateway')
    const gateway = new KnowledgeAtomicReadGateway(db)
    const revisions = await gateway.readExactUnitRevisions(scope, knowledge)
    for (const [ref, revision] of revisions) {
      snapshots.set(ref, revision === null ? null : { source_revision: revision, source_ref: ref })
    }
  }
  for (const ref of refs.filter(ref => ref.startsWith('task:')))
    snapshots.set(ref, await snapshotReadSummarySource(db, scope, ref))
  const mail = refs.filter(ref => ref.startsWith('email_message:'))
  if (mail.length) {
    const { ProcessingEmailRetrievalGatewayService } = await import('./retrieval/EmailRetrievalGatewayService')
    const gateway = new ProcessingEmailRetrievalGatewayService(db)
    for (const ref of mail) {
      const input = { tenantId: scope.tenantId, userId: scope.userId, messageRef: ref }
      const backing = await gateway.readMessageEvidenceBacking(input)
      const detail = backing ? await gateway.messageDetail(input) : null
      snapshots.set(ref, backing && detail?.message ? { source_revision: backing.revision,
        content_hash: backing.contentHash, source_scope: backing.sourceScope,
        detail_hash: readSummaryHash(detail.message) } : null)
    }
  }
  const chats = refs.filter(ref => ref.startsWith('chat_message:'))
  if (chats.length) {
    const { ChatReadGatewayService } = await import('./retrieval/ChatReadGatewayService')
    const readable = new Map((await new ChatReadGatewayService(db).readSourceTitleMetadata({
      tenantId: scope.tenantId, userId: scope.userId, recordRefs: chats, includeContentHash: true,
    })).map(row => [String(row.ref), row]))
    const { readOwnBackgroundMessageProofs } = await import('./read-adapters/BackgroundWorkReadAdapter')
    const own = await readOwnBackgroundMessageProofs(db, scope, chats.filter(ref => !readable.has(ref)))
    for (const ref of chats) snapshots.set(ref, readable.get(ref) ?? own.get(ref) ?? null)
  }
  // The new sources are not supported by readWorkingSummary's original-source vocabulary.
  // Keep their fresh admission here, beside the existing wake disclosure owner.
  for (const ref of refs.filter(ref => ref.startsWith('calendar_range:') || /^https?:\/\//.test(ref))) {
    const { readBackgroundSourceObject } = await import('./read-adapters/BackgroundWorkReadAdapter')
    const current = await readBackgroundSourceObject(db, scope, ref)
    snapshots.set(ref, current ? { source_ref: ref, source_revision: readSummaryHash(current) } : null)
  }
  const calendar = refs.filter(ref => /^calendar_event:[0-9a-f-]{36}$/i.test(ref))
  if (calendar.length) {
    const { createProcessingReadAdapterRegistry, readWorkspaceDomain } = await import('./read-adapters/ReadAdapterRegistry')
    const registry = createProcessingReadAdapterRegistry(db)
    for (const ref of calendar) {
      snapshots.set(ref, null)
      const row = await sql<Record<string, unknown>>`
        SELECT to_char(ce.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at, ce.source_last_modified_at
        FROM calendar_event ce
        WHERE ce.tenant_id=${scope.tenantId}::uuid AND ce.user_id=${scope.userId}::uuid
          AND ${calendarEventActiveSql('ce')} AND ${calendarEventWeightSql('ce')} >= 2
          AND ce.id=${ref.slice(15)}::uuid AND ce.deleted_at IS NULL
          AND NOT EXISTS(SELECT 1 FROM object_ref policy WHERE policy.tenant_id=ce.tenant_id
            AND policy.object_type='calendar_event' AND policy.object_id=ce.id
            AND (policy.no_ai_usage OR policy.deleted_at IS NOT NULL))
      `.execute(db)
      if (!row.rows[0]) continue
      try {
        const current = await readWorkspaceDomain(registry, { domain: 'calendar', tenantId: scope.tenantId,
          userId: scope.userId, answerContract: 'verify', count: 1, readMode: 'detail', recordRef: ref })
        if (current.records.length && !current.meta.read_outcome)
          snapshots.set(ref, { source_ref: ref, observed_at: row.rows[0].at,
            source_revision: readSummaryHash({ row: row.rows[0], records: current.records }) })
      } catch { /* A current canonical refusal withdraws the captured observation. */ }
    }
  }
  for (const ref of refs.filter(ref => /^automation_run:[0-9a-f-]{36}$/i.test(ref))) {
    const result = await sql<Record<string, unknown>>`
      SELECT r.id, r.status, r.finished_at, a.name, artifact.id AS artifact_id, artifact.summary_text
      FROM automation_run r JOIN automation a ON a.tenant_id=r.tenant_id AND a.id=r.automation_id
      LEFT JOIN LATERAL (SELECT f.id,f.summary_text FROM workflow_result_artifact f
        WHERE f.tenant_id=r.tenant_id AND f.automation_run_id=r.id
        ORDER BY f.created_at DESC,f.id DESC LIMIT 1) artifact ON true
      WHERE r.tenant_id=${scope.tenantId}::uuid AND r.user_id=${scope.userId}::uuid
        AND r.id=${ref.slice(15)}::uuid AND r.status IN('success','partial') AND r.finished_at IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM object_ref policy WHERE policy.tenant_id=r.tenant_id
          AND ((policy.object_type='automation_run' AND policy.object_id=r.id)
            OR (policy.object_type='automation' AND policy.object_id=a.id)
            OR (policy.object_type='workflow_result_artifact' AND policy.object_id=artifact.id))
          AND (policy.no_ai_usage OR policy.deleted_at IS NOT NULL))
    `.execute(db)
    snapshots.set(ref, result.rows[0] ? { source_ref: ref, source_revision: readSummaryHash(result.rows[0]) } : null)
  }
  for (const ref of refs.filter(ref => /^user_notification:[0-9a-f-]{36}$/i.test(ref))) {
    const result = await sql<Record<string, unknown>>`
      SELECT id,title,href,to_char(dismissed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,
        metadata->>'source_ref' AS original_ref, metadata->>'question_key' AS question_key,
        metadata#>>'{decision_reply,text}' AS answer
      FROM user_notification WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
        AND id=${ref.slice(18)}::uuid AND type='sara.info' AND dismissed_at IS NOT NULL
    `.execute(db)
    const row = result.rows[0]
    snapshots.set(ref, null)
    if (!row) continue
    const original = typeof row.original_ref === 'string' ? row.original_ref.replace(/^person:/, 'contact:') : null
    // A notification may copy a source title; a subsequent source withdrawal still wins.
    let originalProof: Record<string, unknown> | null = null
    if (row.question_key && original) {
      const { readBackgroundSourceObject } = await import('./read-adapters/BackgroundWorkReadAdapter')
      const current = await readBackgroundSourceObject(db, scope, original)
      if (!current) continue
      originalProof = { source_ref: current.ref, title: current.title }
    } else if (original && /^(task|email_message|email_thread|calendar_event|contact|company):[0-9a-f-]{36}$/i.test(original)) {
      originalProof = (await snapshotProactiveSourceDisclosure(db, scope, [original])).get(original) ?? null
      if (!originalProof) continue
    }
    if (row.question_key && original && !originalProof) {
      const { readBackgroundSourceObject } = await import('./read-adapters/BackgroundWorkReadAdapter')
      const current = await readBackgroundSourceObject(db, scope, original)
      if (!current) continue
      originalProof = { source_ref: current.ref, title: current.title }
    }
    snapshots.set(ref, { source_ref: ref, observed_at: row.at, title: row.title, href: row.href,
      ...(row.answer ? { answer: row.answer } : {}),
      source_revision: readSummaryHash({ row, original: originalProof }) })
  }
  const draftRefs = refs.filter(ref => /^outbound_draft:[0-9a-f-]{36}$/i.test(ref))
  if (draftRefs.length) {
    const drafts = await readOpenMailRoutineDrafts(db, scope, draftRefs.map(ref => ref.slice('outbound_draft:'.length)))
    for (const ref of draftRefs) {
      const draft = drafts.find(item => item.source_ref === ref)
      snapshots.set(ref, draft ? { source_ref: ref, source_revision: readSummaryHash(draft) } : null)
    }
  }
  return snapshots
}

function admittedKnowledgeSuccessor(item: Record<string, unknown>): string | null {
  const successor = item.successor as { ref?: unknown } | null | undefined
  const ref = successor?.ref
  return item.lifecycle_notice === true && item.status === 'superseded' &&
    typeof ref === 'string' && ref.startsWith('atomic_unit:') && ref === item.superseding_unit_ref ? ref : null
}

async function linkProactiveMailCopies(
  db: Kysely<Database>, tenantId: string, observations: ProactiveMailObservation[],
): Promise<void> {
  if (!observations.length) return
  // Only the canonical reader's admitted observations can enter this lookup.
  const ids = [...new Set(observations.map(item => item.source_ref.slice('email_message:'.length)))]
  const { rows } = await sql<{ id: string; message_id_header: string | null; internet_message_id: string | null }>`
    SELECT id, message_id_header, internet_message_id
    FROM email_message
    WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${ids}::uuid[]) AND deleted_at IS NULL
  `.execute(db)
  const refsByMessageId = new Map<string, string[]>()
  for (const row of rows) {
    const messageId = normalizeEmailSpeakerMessageId(row.internet_message_id)
      ?? normalizeEmailSpeakerMessageId(row.message_id_header)
    if (!messageId) continue
    const refs = refsByMessageId.get(messageId) ?? []
    refs.push(`email_message:${row.id}`)
    refsByMessageId.set(messageId, refs)
  }
  const siblingsByRef = new Map<string, string[]>()
  for (const refs of refsByMessageId.values()) {
    if (refs.length < 2) continue
    refs.sort()
    for (const ref of refs) siblingsByRef.set(ref, refs.filter(sibling => sibling !== ref))
  }
  for (const item of observations) {
    const siblings = siblingsByRef.get(item.source_ref)
    if (siblings) item.same_message_refs = siblings
  }
}

async function omitIneligibleRetryMail(
  db: Kysely<Database>, tenantId: string, userId: string, batch: ProactiveDeltaBatch, recentFrom: string,
): Promise<ProactiveDeltaBatch> {
  const mailDelta = batch.deltas.find(delta => delta.source === 'mail')
  if (!batch.retry_of || !mailDelta || mailDelta.refreshed_on_retry || !batch.information) return batch
  const { countWithheldProactiveMail, recordWithheldProactiveMail } = await import('./ProactiveWakeText')
  const older = new Set<string>()
  const withheld = new Map<string, Set<MailLabel>>()
  const observations = [...batch.information.mail, ...(batch.information.idle_mail ?? [])]
  for (const item of observations) {
    const at = proactiveMailOriginalAt(item.received_at, item.sent_at, item.observed_at)
    if (at && Date.parse(at) < Date.parse(recentFrom)) older.add(item.source_ref)
    recordWithheldProactiveMail(withheld, item.source_ref, item.mail_labels, item.processing)
  }
  const unreadable = (mailDelta.unreadable_refs ?? []) as Array<{ source_ref: string; mail_original_at?: string }>
  for (const item of unreadable)
    if (item.mail_original_at && Date.parse(item.mail_original_at) < Date.parse(recentFrom)) older.add(item.source_ref)
  // A classifier may have finished since a failed wake stored these observations or gaps.
  const refs = (mailDelta.refs ?? []) as Array<{ source_ref: string }>
  const capturedRefs = [...new Set([...observations, ...unreadable, ...refs].map(item => item.source_ref))]
  const currentSources = await currentProactiveMailAssessmentSources(db, tenantId, userId, capturedRefs)
  for (const [ref, current] of currentSources) recordWithheldProactiveMail(withheld, ref, current.mail_labels)
  if (!older.size && !withheld.size) return batch
  const retained = (item: { source_ref: string }) => !older.has(item.source_ref) && !withheld.has(item.source_ref)
  const mail = batch.information.mail.filter(retained)
  const idle_mail = batch.information.idle_mail?.filter(retained)
  const unreadableRefs = unreadable.filter(retained)
  const keptRefs = refs.filter(retained)
  const withheldCounts = countWithheldProactiveMail(withheld, mailDelta)
  return {
    ...batch,
    information: { ...batch.information, mail, ...(idle_mail ? { idle_mail } : {}) },
    source_proofs: batch.source_proofs?.filter(proof => !older.has(proof.ref) && !withheld.has(proof.ref)),
    deltas: batch.deltas.map(delta => delta !== mailDelta ? delta : { ...delta,
      count: keptRefs.length, refs: keptRefs, unreadable_count: unreadableRefs.length, unreadable_refs: unreadableRefs,
      ...(older.size ? { older_mail_count: Number(delta.older_mail_count ?? 0) + older.size, older_mail_before: recentFrom } : {}),
      ...(withheld.size ? { withheld_mail_counts: withheldCounts } : {}),
    }),
  }
}

/** Mechanical change capture: canonical adapters own every source read and its permissions. */
interface ProactiveSourceCaptureOptions {
  spendIdleTimeOnThoughts?: boolean
  onKnowledgeConflict?: (retry: boolean) => void
}

export async function captureProactiveSourceInformation(
  db: Kysely<Database>, tenantId: string, userId: string, settings: ProactiveSettings,
  batch: ProactiveDeltaBatch, options: ProactiveSourceCaptureOptions = {},
): Promise<ProactiveDeltaBatch> {
  const capture = await captureProactiveDeltaSourceInformation(db, tenantId, userId, settings, batch, options)
  const captured = await omitIneligibleRetryMail(db, tenantId, userId, capture, proactiveMailRecentFrom(new Date().toISOString()))
  const information: ProactiveSourceInformation = { ...(captured.information ?? { mail: [], tasks: [], knowledge: [], chats: [] }) }
  let source_proofs = (captured.source_proofs ?? []).filter(proof => !proof.ref.startsWith('outbound_draft:'))
  if (options.spendIdleTimeOnThoughts && information.idle_mail?.length) {
    // A replay can still contain the prior wake's idle reading selection.
    const idleRefs = new Set(information.idle_mail.flatMap(item => item.source_refs))
    delete information.idle_mail
    const retainedRefs = new Set(Object.values(information).flat().flatMap(item => item.source_refs))
    source_proofs = source_proofs.filter(proof => !idleRefs.has(proof.ref) || retainedRefs.has(proof.ref))
  }
  if (captured.retry_of) {
    // A replay can drop the copied mail through the existing age, label or idle checks.
    const retainedMailRefs = new Set([...information.mail, ...(information.idle_mail ?? [])].map(item => item.source_ref))
    const retainMailCopies = (item: ProactiveMailObservation) => item.same_message_refs
      ? { ...item, same_message_refs: item.same_message_refs.filter(ref => retainedMailRefs.has(ref)) }
      : item
    information.mail = information.mail.map(retainMailCopies)
    if (information.idle_mail) information.idle_mail = information.idle_mail.map(retainMailCopies)
  }
  const deltas = captured.deltas.filter(delta => delta.source !== 'mail_routine_drafts')
  // This is current open work on every wake, including retries, independent of mail-reading settings.
  delete information.mail_routine_drafts
  try {
    const { readSummaryHash } = await import('../ai-employees/canonical/runtime/readWorkingSummary')
    const scope = { tenantId, userId, threadId: settings.thread_id, sessionId: settings.session_id }
    const drafts = await readOpenMailRoutineDrafts(db, scope)
    const fresh = await snapshotProactiveSourceDisclosure(db, scope, drafts.map(draft => draft.source_ref))
    if (drafts.some(draft => fresh.get(draft.source_ref)?.source_revision !== readSummaryHash(draft)))
      throw new Error('Open routine drafts changed during capture')
    information.mail_routine_drafts = drafts
    source_proofs.push(...drafts.map(draft => ({ ref: draft.source_ref, snapshot: fresh.get(draft.source_ref)! })))
    deltas.push({ source: 'mail_routine_drafts', status: 'complete', count: drafts.length,
      total: drafts.length, count_kind: 'total', has_more: false })
  } catch {
    deltas.push({ source: 'mail_routine_drafts', status: 'unavailable', count: null, total: null,
      reason: 'Open Mail processing routine drafts could not be checked; their current state is unknown.' })
  }
  return { ...captured, information, source_proofs, deltas }
}

async function captureProactiveDeltaSourceInformation(
  db: Kysely<Database>, tenantId: string, userId: string, settings: ProactiveSettings,
  batch: ProactiveDeltaBatch, { spendIdleTimeOnThoughts, onKnowledgeConflict }: ProactiveSourceCaptureOptions,
): Promise<ProactiveDeltaBatch> {
  // A retry retains admitted facts, but a failed read captured no source facts to replay.
  // Re-run only those unavailable sources so reconnecting a mailbox can repair the next wake.
  const sourceFields = { mail: 'mail', tasks: 'tasks', knowledge: 'knowledge', activity: 'chats',
    calendar: 'calendar', routines: 'routines', decisions: 'decisions' } as const
  const retrySources = batch.retry_of ? new Set(batch.deltas
    .filter(delta => delta.status === 'unavailable' && Object.hasOwn(sourceFields, String(delta.source)))
    .map(delta => String(delta.source))) : null
  if (retrySources) {
    for (const source of retrySources) if (['calendar', 'routines', 'decisions'].includes(source)
      ? settings.delta_sources[source as keyof typeof sourceFields] === false
      : settings.delta_sources[source as keyof typeof sourceFields] !== true) retrySources.delete(source)
    if (!retrySources.size) return batch
    settings = { ...settings, delta_sources: Object.fromEntries(Object.keys(sourceFields).map(source => [source,
      retrySources.has(source) && (['calendar', 'routines', 'decisions'].includes(source)
        ? settings.delta_sources[source as keyof typeof sourceFields] !== false
        : settings.delta_sources[source as keyof typeof sourceFields] === true),
    ])) as ProactiveSettings['delta_sources'] }
  }
  const { createProcessingReadAdapterRegistry, readWorkspaceDomain } = await import('./read-adapters/ReadAdapterRegistry')
  const { readSummaryHash } = await import('../ai-employees/canonical/runtime/readWorkingSummary')
  const { decodeChatTranscriptContinuation } = await import('./retrieval/ChatReadGatewayService')
  const registry = createProcessingReadAdapterRegistry(db)
  const scope = { tenantId, userId, threadId: settings.thread_id, sessionId: settings.session_id }
  const information: ProactiveSourceInformation = retrySources && batch.information ? structuredClone(batch.information)
    : { mail: [], tasks: [], knowledge: [], chats: [], calendar: [], routines: [], decisions: [] }
  if (retrySources?.has('mail')) information.idle_mail = []
  if (retrySources) for (const [source, field] of Object.entries(sourceFields))
    if (retrySources.has(source)) Object.assign(information, { [field]: [] })
  const retainedRefs = new Set(Object.values(information).flat().flatMap(item => item.source_refs))
  const source_proofs: ProactiveSourceProof[] = retrySources
    ? (batch.source_proofs ?? []).filter(proof => retainedRefs.has(proof.ref)) : []
  const source_pages: Record<string, ProactiveSourcePage> = { ...batch.source_pages }
  const deltas = batch.deltas.filter(delta => retrySources
    ? !retrySources.has(String(delta.source)) : !Object.hasOwn(sourceFields, String(delta.source)))
  const now = new Date().toISOString()
  const recentFrom = proactiveMailRecentFrom(now)
  let processedMailCount = batch.processed_mail_count
  const preparePage = (previous?: ProactiveSourcePage) => {
    const pending = previous && (previous.cursor || previous.checkpoint || previous.thread_ref || previous.restart_reason || previous.index_position || previous.completed_cursor)
    const oldTransport = pending && ((previous.cursor && !previous.checkpoint) ||
      (previous.transcript_cursor && !previous.transcript_checkpoint) || (previous.thread_next_cursor && !previous.thread_next_checkpoint))
    const restarted = Boolean(oldTransport || previous?.restart_reason)
    return { restarted, page: pending
      ? restarted ? {from:previous.from,through:previous.through,cursor:null} as ProactiveSourcePage : previous
      : {from:previous?.through ?? settings.delta_started_at,through:now,cursor:null} as ProactiveSourcePage }
  }
  const serverPage = (checkpoint?: ServerReadCheckpoint | null): ServerReadPage =>
    ({kind:'durable_source_page',...(checkpoint ? {resume:checkpoint} : {})})
  const restartNotice = 'The canonical read restarted an older or changed continuation. Earlier pages may repeat; continuity with the former view is unverified (possible gaps).'

  // Re-read through the SAME adapter between fresh snapshots. A changed source is not pinned
  // under a newer proof than the content that was actually read.
  const stable = async <T extends { records: Array<Record<string, unknown>> }>(
    read: () => Promise<T>, refs: (value: T) => string[],
    comparable: (value: T) => unknown = value => value.records,
    onConflict?: (retry: boolean) => void,
  ) => {
    for (let attempt = 1; ; attempt++) {
      const first = await read()
      const references = [...new Set(refs(first))]
      const before = await snapshotProactiveSourceDisclosure(db, scope, references)
      const second = await read()
      const after = await snapshotProactiveSourceDisclosure(db, scope, references)
      if (readSummaryHash(comparable(first)) !== readSummaryHash(comparable(second)) || references.some(ref =>
        !before.get(ref) || !after.get(ref) || readSummaryHash(before.get(ref)) !== readSummaryHash(after.get(ref)))) {
        const retry = onConflict !== undefined && attempt < PROACTIVE_WAKE_MAX_ATTEMPTS
        onConflict?.(retry)
        if (!retry) throw new Error('PROACTIVE_SOURCE_CHANGED_DURING_CAPTURE')
        continue
      }
      for (const ref of references) source_proofs.push({ ref, snapshot: after.get(ref)! })
      return second
    }
  }
  const captureWindows = async <T>(
    previous: ProactiveSourcePage | undefined,
    read: (page: ProactiveSourcePage, options: ProactiveWindowReadOptions) => Promise<ProactiveWindowRead<T>>,
    options?: ProactiveWindowOptions,
  ) => {
    const sourceProofStart = source_proofs.length
    try {
      return await planSourceWindows(previous, settings.delta_started_at, now, async (page, readOptions) => {
        const pageProofStart = source_proofs.length
        try {
          const result = await read(page, readOptions)
          if (result.checkpoint && page.checkpoint &&
              readSummaryHash(result.checkpoint.position) === readSummaryHash(page.checkpoint.position))
            throw new Error('PROACTIVE_WINDOW_CHECKPOINT_DID_NOT_ADVANCE')
          return result
        } catch (error) {
          source_proofs.splice(pageProofStart)
          throw error
        }
      }, options)
    } catch (error) {
      source_proofs.splice(sourceProofStart)
      throw error
    }
  }
  const windowRestartNotice = (capture: { restarted: boolean; replayedWindow: boolean }) => capture.replayedWindow
    ? { restart_notice: restartNotice } : capture.restarted
      ? { restart_notice: 'An open window resumed below its last recorded position after its canonical continuation was refused.' } : {}
  const openWindowReadFailure = (error?: string) => error ? ' An earlier window could not be read and remains open.' : ''
  const unavailable = (source: string, error: unknown, page: ProactiveSourcePage) => {
    if ((error as {reason?:string})?.reason === 'revision_changed') source_pages[source] = {from:page.from,through:page.through,cursor:null,restart_reason:'revision_changed'}
    return { source, status: 'unavailable', count: null,
    count_kind: 'unknown', total: null, refs: [], has_more: null, next_cursor: null,
    error_code: proactiveSourceErrorCode(error),
    ...((error as { reader_diagnostics?: unknown })?.reader_diagnostics
      ? { reader_diagnostics: (error as { reader_diagnostics: unknown }).reader_diagnostics } : {}),
    reason: 'The canonical source read or its fresh disclosure proof was unavailable; its cursor did not advance.',
    ...((error as {reason?:string})?.reason === 'revision_changed' ? {restart_notice:'The source revision changed; the next wake restarts this same window with fresh authorization. Continuity is unverified.'} : {}),
    }
  }
  const windowUnavailable = (source: string, error: unknown, previous: ProactiveSourcePage | undefined) => ({
    source, status: 'unavailable', count: null, count_kind: 'unknown', total: null, refs: [],
    has_more: null, next_cursor: null, error_code: proactiveSourceErrorCode(error),
    ...((error as { reader_diagnostics?: unknown })?.reader_diagnostics
      ? { reader_diagnostics: (error as { reader_diagnostics: unknown }).reader_diagnostics } : {}),
    reason: 'The new window could not be read with fresh source evidence; the saved position did not advance.',
    ...openWindowSummary(openSourceWindows(previous)),
  })

  if (settings.delta_sources.knowledge) {
    const { KnowledgeAtomicReadGateway } = await import('./read-adapters/KnowledgeAtomicReadGateway')
    const gateway = new KnowledgeAtomicReadGateway(db)
    const previous = source_pages.knowledge
    try {
      const capture = await captureWindows(previous, async (page, { count, before, firstInWindow, seen }) => {
        const result = await stable(async () => {
          const read = await gateway.read({ tenantId, userId, section: 'recent_changes',
            recentChanges: { from: page.from, to: page.through, count } }, serverPage(page.checkpoint))
          if (!read?.changesPage) throw new Error('PROACTIVE_KNOWLEDGE_READ_UNAVAILABLE')
          return { ...read, records: read.records.filter(item =>
            !seen.has(String(item.ref)) && beforeWindowPosition(item, 'recorded_at', before)) }
        }, value => value.records.flatMap(record => {
          const successor = admittedKnowledgeSuccessor(record)
          return successor ? [String(record.ref), successor] : [String(record.ref)]
        }),
        value => [value.records, value.server_checkpoint ?? null, value.changesPage?.has_more, value.omittedCount, value.sourceState],
        retry => onKnowledgeConflict?.(retry))
        if (result.changesPage?.has_more && !result.server_checkpoint) throw new Error('PROACTIVE_DURABLE_CONTINUATION_REQUIRED')
        const observations: ProactiveKnowledgeObservation[] = []
        for (const item of result.records) {
          // The window reader excludes development knowledge and notes delivered in the notebook.
          if (item.label_key === 'sara.chat_note' ||
              (typeof item.label_key === 'string' && item.label_key.startsWith('dev.'))) continue
          const originals = Array.isArray(item.sources) ? item.sources as Array<Record<string, unknown>> : []
          if (originals.some(source => (source.provenance as { origin?: string } | undefined)?.origin === 'proactive_wake')) continue
          const successor = admittedKnowledgeSuccessor(item)
          // A contested head can lose its current-unit pointer. The canonical reader
          // then reports the persisted contradicted transition as a lifecycle notice.
          const contested = item.lifecycle_notice === true
            ? item.status === 'contested' || item.status === 'contradicted'
            : item.contested === true && typeof item.contradiction_group_id === 'string'
          if (successor || contested || item.status !== 'active' || item.contested === true) {
            const ref = String(item.ref)
            const replacement = successor ? item.successor as { value?: unknown; author?: unknown } : null
            const fields = (item.qualifiers as { fields?: { author?: unknown; subject_name?: unknown } } | undefined)?.fields
            const actor = replacement?.author ?? fields?.author
            const label = typeof item.label_key === 'string' ? item.label_key.replace(/[._]+/g, ' ') : ''
            // Lifecycle notices intentionally omit retired payloads. The replacement and
            // current contested values can only come from the already admitted reader rows.
            const disputed = contested && item.lifecycle_notice !== true && item.source_state === 'active'
            observations.push({ source_ref: ref, source_refs: successor ? [ref, successor] : [ref],
              observed_at: String(item.observed_at),
              ...(typeof item.recorded_at === 'string' ? { recorded_at: item.recorded_at } : {}),
              change: successor ? 'superseded' : contested ? 'contested' : 'withdrawn',
              subject: typeof fields?.subject_name === 'string' ? `${fields.subject_name} (${label})` : label,
              content: null, superseding_ref: successor,
              ...(typeof actor === 'string' && actor.trim() ? { change_actor: actor } : {}),
              ...(replacement?.value != null ? { replacement_value: replacement.value } : {}),
              ...(disputed && item.value != null ? { disputed_value: item.value } : {}),
              ...(disputed && typeof item.contradiction_group_id === 'string' ? { contradiction_group: item.contradiction_group_id } : {}),
              original_sources: originals.flatMap(source => {
                if (source.source_state !== 'available' || typeof source.source_ref !== 'string') return []
                return [{ source_ref: source.source_ref,
                  ...(typeof source.domain === 'string' ? { domain: source.domain } : {}),
                  ...(typeof source.read_mode === 'string' ? { read_mode: source.read_mode } : {}),
                  ...(typeof source.record_ref === 'string' ? { record_ref: source.record_ref } : {}),
                  ...(typeof source.thread_ref === 'string' ? { thread_ref: source.thread_ref } : {}),
                }]
              }),
            })
            continue
          }
          const topic = originals.map(source => source.title ?? source.subject).find(value => typeof value === 'string' && value)
          observations.push({ source_ref: String(item.ref), source_refs: [String(item.ref)],
            original_refs: originals.map(source => String(source.source_ref)),
            original_sources: originals as ProactiveKnowledgeObservation['original_sources'],
            subject: `${String(item.label_key).replace(/_/g, ' ')}${topic ? ` (${topic})` : ''}`,
            subject_ref: String(item.subject_ref), label_key: String(item.label_key),
            observed_at: String(item.observed_at), recorded_at: String(item.recorded_at),
            change: 'recorded',
            content: typeof item.value === 'string' ? item.value : null,
            ...(item.value !== undefined ? { value: item.value } : {}),
            support_state: String(item.support_state), confirmation_state: String(item.confirmation_state),
            valid_from: typeof item.valid_from === 'string' ? item.valid_from : null,
            valid_until: typeof item.valid_until === 'string' ? item.valid_until : null,
            superseding_ref: null,
          })
        }
        const mailRefs = [...new Set(observations.flatMap(item => item.original_refs ?? [])
          .filter(ref => /^email_message:[0-9a-f-]{36}$/i.test(ref)))]
        const assessed = mailRefs.length ? await stable(async () => ({ records:
          [...await readCurrentMailAssessments(db, tenantId, userId, mailRefs)]
            .map(([ref, assessment]) => ({ ref, assessment })) }), value => value.records.map(row => row.ref)) : { records: [] }
        const mailAssessments = new Map(assessed.records.map(row => [row.ref, row.assessment]))
        for (const item of observations) {
          const refs = (item.original_refs ?? []).filter(ref => /^email_message:[0-9a-f-]{36}$/i.test(ref))
          if (refs.length) item.mail_assessments = refs.map(source_ref => ({ source_ref,
            assessment: mailAssessments.get(source_ref) ?? { status: 'unavailable', important: null, urgent: null,
              needs_decision: null, reason: null, due_at: null, info_sent: false } }))
        }
        return {
          deliveredRefs: observations.map(item => item.source_ref),
          cursor: result.changesPage?.cursor ?? null,
          checkpoint: result.changesPage?.has_more ? result.server_checkpoint! : null,
          data: { observations, examined: result.examinedCount ?? result.records.length, omitted: result.omittedCount ?? 0,
            inactive: result.sourceState?.inactive_total ?? 0, excludedDevelopment: firstInWindow ? result.changesPage?.excluded_development_count : undefined },
        }
      })
      const observations = capture.reads.flatMap(read => read.observations)
      const examined = capture.reads.reduce((sum, read) => sum + read.examined, 0)
      const omitted = capture.reads.reduce((sum, read) => sum + read.omitted, 0)
      const inactive = capture.reads.reduce((sum, read) => sum + read.inactive, 0)
      const exclusionCounts = capture.reads.flatMap(read => read.excludedDevelopment ?? [])
      const excludedDevelopmentCount = exclusionCounts.length ? exclusionCounts.reduce((sum, count) => sum + count, 0) : undefined
      const exclusionReason = excludedDevelopmentCount === undefined ? ''
        : ` ${excludedDevelopmentCount} development-knowledge changes are not listed here; read them with workspace_read domain=knowledge category=dev.`
      source_pages.knowledge = capture.page
      information.knowledge.push(...observations)
      deltas.push({ source: 'knowledge', status: capture.coverage.open_window_count || omitted ? 'partial' : 'complete',
        ...capture.coverage, ...windowRestartNotice(capture), scope: 'canonical_latest_recorded_lifecycle_per_readable_unit',
        count: observations.length, count_kind: 'page', total: null,
        refs: observations.map(item => ({ source_ref: item.source_ref })),
        observed_after: capture.page.from, observed_through: capture.page.through,
        has_more: capture.coverage.open_window_count > 0, next_cursor: capture.page.open_windows[0]?.cursor ?? null,
        examined_count: examined, omitted_count: omitted, inactive_count: inactive,
        ...(excludedDevelopmentCount === undefined ? {} : { excluded_development_count: excludedDevelopmentCount }),
        reason: 'Latest locally recorded lifecycle per admitted unit only; not every intermediate transition or all source knowledge. Session notes are delivered separately in the notebook block. Retired values are withheld; support and validity remain explicit.' +
          exclusionReason + (inactive ? ` ${inactive} stored assertions without a living source were not included.` : '') +
          openWindowReadFailure(capture.coverage.open_window_error),
        continuation: 'The next wake reads the entire new knowledge window first, then continues earlier windows with a separate delivery limit. Original source references identify the governed mail/chat evidence.',
      })
    } catch (error) { deltas.push(windowUnavailable('knowledge', error, previous)) }
  }
  if (settings.delta_sources.tasks) {
    const { TASK_STATUSES } = await import('../config/workspaceTaskReadLimits')
    const previous = source_pages.tasks
    const {page, restarted} = preparePage(previous)
    try {
      const result = await readWorkspaceDomain(registry, { domain: 'task', tenantId, userId,
        answerContract: 'list', count: 25, readMode: 'recent_activity',
        filters: { status: [...TASK_STATUSES] }, changedRange: { from: page.from, to: page.through },
        sourceDisclosure: true }, {serverPage:serverPage(page.checkpoint)})
      if (result.meta.read_outcome || result.meta.answerability.answerability === 'INSUFFICIENT') {
        throw Object.assign(new Error('PROACTIVE_TASK_READ_UNAVAILABLE'), {
          reader_diagnostics: {
            read_outcome: result.meta.read_outcome ?? null,
            answerability: result.meta.answerability?.answerability ?? null,
            reason: result.meta.answerability?.reason_code ?? null,
          },
        })
      }
      if (result.meta.coverage.has_more && !result.meta.server_checkpoint) throw new Error('PROACTIVE_DURABLE_CONTINUATION_REQUIRED')
      const observations: ProactiveTaskObservation[] = []
      for (const listed of result.records) {
        const ref = String(listed.ref)
        const detail = await stable(() => readWorkspaceDomain(registry, { domain: 'task', tenantId, userId,
          answerContract: 'fact', count: 1, readMode: 'detail', recordRef: ref, sourceDisclosure: true }), () => [ref])
        const task = detail.records[0]
        if (!task || typeof task.title !== 'string' || typeof task.updated_at !== 'string')
          throw new Error('PROACTIVE_TASK_CONTENT_UNAVAILABLE')
        observations.push({ source_ref: ref, source_refs: [ref], observed_at: task.updated_at,
          title: task.title, change: 'record_updated', status: String(task.status),
          due_at: typeof task.due_date === 'string' ? task.due_date : null,
          assignee: typeof (task.assignee as Record<string, unknown> | undefined)?.display_name === 'string'
            ? String((task.assignee as Record<string, unknown>).display_name) : null,
          description: typeof task.description === 'string' ? task.description : null })
      }
      information.tasks.push(...observations)
      const cursor = result.meta.continuation.token ?? null
      source_pages.tasks = { ...page, cursor, checkpoint:result.meta.server_checkpoint ?? null }
      deltas.push({ source: 'tasks', status: !result.meta.coverage.has_more && result.meta.coverage.predicate_exhausted ? 'complete' : 'partial', ...(restarted ? {restart_notice:restartNotice} : {}), scope: 'canonical_current_task_rows_changed_in_window',
        count: observations.length, count_kind: 'page', total: null, refs: observations.map(item => ({ source_ref: item.source_ref })),
        observed_after: page.from, observed_through: page.through, has_more: result.meta.coverage.has_more, next_cursor: cursor,
        reader_coverage: result.meta.coverage, reader_limitations: result.meta.limitations,
        reason: 'Current changed task rows only; no field-level history, actor attribution or deleted-task feed. Descriptions are canonical detail excerpts.',
        continuation: 'The next successful wake delivers the next native task page; workspace_read domain=task, read_mode=detail reads each original task reference.',
      })
    } catch (error) { deltas.push(unavailable('tasks', error, page)) }
  }
  if (settings.delta_sources.mail) {
    // Load the formatter after Core startup to avoid changing its import order.
    const { countWithheldProactiveMail, recordWithheldProactiveMail } = await import('./ProactiveWakeText')
    const saved = source_pages.mail
    const originalFrom = settings.delta_started_at
    const readableFrom = Date.parse(originalFrom) > Date.parse(recentFrom) ? originalFrom : recentFrom
    const previous = saved && !saved.open_windows && (saved.cursor || saved.checkpoint) && saved.mail_date_basis !== 'ingested_at'
      ? { ...saved, restart_reason: 'revision_changed' as const } : saved
    const sourceProofStart = source_proofs.length
    const mailSenders = new Map<string, string | null>()
    const readMailItems = async (assessments: Awaited<ReturnType<typeof readProactiveMailAssessments>>,
      refs: string[], urgentRefs: string[], options: {
        idle?: boolean; originalDates?: Map<string, string>; withheld?: Map<string, Set<MailLabel>>
      } = {}) => {
      const { idle, originalDates, withheld = new Map<string, Set<MailLabel>>() } = options
      const observations: ProactiveMailObservation[] = []
      const unreadable = new Map<string, { source_ref: string; error_code: string; mail_original_at?: string; subject?: string; sender?: string }>()
      const readMail = async (ref: string): Promise<ProactiveMailObservation | null> => {
        if (withheld.has(ref)) return null
        if (!/^email_message:[0-9a-f-]{36}$/i.test(ref)) throw new Error('PROACTIVE_MAIL_MESSAGE_REF_REQUIRED')
        const row = assessments.byRef.get(ref)
        const header = row?.header
        if (!row || !header) throw new Error('PROACTIVE_MAIL_HEADER_UNAVAILABLE')
        const originalAt = proactiveMailOriginalAt(header.received_at, header.sent_at, header.observed_at)
        if (!originalAt) throw new Error('PROACTIVE_MAIL_TIMESTAMP_UNAVAILABLE')
        if (Date.parse(originalAt) < Date.parse(recentFrom)) return null
        const mail_labels = row.mail_labels ?? []
        if (recordWithheldProactiveMail(withheld, ref, mail_labels, row.processing)) return null
        const assessment = proactiveMailAssessment(row, row)
        const mail_tier = proactiveMailTier({ assessment, processing: row.processing,
          direction: header.direction, mail_labels })
        const withoutBody = (): ProactiveMailObservation => ({
          ...header, ...mail_tier, source_ref: ref, source_refs: [ref], content: '', content_truncated: false,
          mail_labels, mail_tier,
          ...(mail_tier.hard_rejected ? { sender: '', subject: '', thread_ref: '' } : { assessment, processing: row.processing }),
        })
        if ((!idle && mail_tier.tier !== 1) || mail_tier.hard_rejected) {
          // Retain the existing fresh canonical disclosure proof, including its allow/deny
          // checks. Only the model-facing detail/content read is skipped for tier 2/3.
          const proofs = await snapshotProactiveSourceDisclosure(db, scope, [ref])
          const proof = proofs.get(ref)
          if (!proof) throw new Error('PROACTIVE_MAIL_SOURCE_WITHDRAWN')
          source_proofs.push({ ref, snapshot: proof })
          return withoutBody()
        }
        const detail = await stable(() => readWorkspaceDomain(registry, { domain: 'email', tenantId, userId,
          answerContract: 'fact', count: 1, readMode: 'detail', recordRef: ref, sourceDisclosure: true }), () => [ref])
        const message = detail.records[0]
        if (!message) throw new Error('PROACTIVE_MAIL_CONTENT_UNAVAILABLE')
        const at = message.effective_at ?? message.received_at ?? message.sent_at
        const originalAtFromDetail = proactiveMailOriginalAt(message.received_at, message.sent_at, at)
        if (typeof at !== 'string' || !originalAtFromDetail) throw new Error('PROACTIVE_MAIL_TIMESTAMP_UNAVAILABLE')
        const expired = Date.parse(originalAtFromDetail) < Date.parse(recentFrom)
        if (expired || recordWithheldProactiveMail(withheld, ref, message.mail_labels)) {
          source_proofs.pop()
          return null
        }
        if (typeof message.body_preview !== 'string') throw new Error('PROACTIVE_MAIL_CONTENT_UNAVAILABLE')
        return { source_ref: ref, source_refs: [ref],
          observed_at: at,
          received_at: typeof message.received_at === 'string' ? message.received_at : null,
          sent_at: typeof message.sent_at === 'string' ? message.sent_at : null,
          direction: message.direction === 'inbound' || message.direction === 'outbound' ? message.direction : null,
          sender: String(message.from_name ?? message.from_email_norm ?? 'Unknown sender'),
          subject: String(message.subject ?? ''), content: message.body_preview,
          content_included_chars: Array.from(message.body_preview).length,
          content_total_chars: typeof message.body_total_chars === 'number' ? message.body_total_chars : null,
          content_truncated: message.source_projection === 'wake_preview' || message.quoted_text_removed === true ||
            message.body_truncated === true || message.body_source === 'snippet',
          thread_ref: typeof message.thread_ref === 'string' ? message.thread_ref : '',
          ...mail_tier, assessment, processing: row.processing, mail_labels, mail_tier,
        }
      }
      const readMailOrDisclose = async (ref: string) => {
        if (unreadable.has(ref)) return null
        const proofStart = source_proofs.length
        try {
          const item = await readMail(ref)
          if (item && !item.mail_tier?.hard_rejected) mailSenders.set(ref, assessments.byRef.get(ref)?.sender ?? null)
          return item
        } catch (error) {
          // A listed reference is not a readable observation. Keep its gap explicit while
          // the native page advances, and never retain a partial proof from the failed read.
          source_proofs.splice(proofStart)
          const row = assessments.byRef.get(ref)
          const header = row?.header
          const hardRejected = proactiveMailTier({ processing: row?.processing, mail_labels: row?.mail_labels }).hard_rejected
          const at = header && proactiveMailOriginalAt(header.received_at, header.sent_at, header.observed_at) || originalDates?.get(ref)
          if (at && Date.parse(at) < Date.parse(recentFrom)) return null
          unreadable.set(ref, { source_ref: ref, error_code: proactiveSourceErrorCode(error),
            ...(at ? { mail_original_at: at } : {}),
            ...(header && !hardRejected ? { subject: header.subject, sender: header.sender } : {}),
          })
          return null
        }
      }
      for (const ref of refs) {
        const observation = await readMailOrDisclose(ref)
        if (observation) observations.push(observation)
      }
      const companions: ProactiveMailObservation[] = []
      for (const ref of urgentRefs) {
        const observation = await readMailOrDisclose(ref)
        if (observation) companions.push(observation)
      }
      const currentSources = await currentProactiveMailAssessmentSources(db, tenantId, userId,
        [...new Set([...observations, ...companions].map(item => item.source_ref).concat([...unreadable.keys()]))])
      for (const [ref, current] of currentSources)
        if (recordWithheldProactiveMail(withheld, ref, current.mail_labels)) unreadable.delete(ref)
      for (const [ref, gap] of unreadable) if (!currentSources.has(ref)) {
        // The native list admitted the reference, but withdrawn mailbox/source access
        // must not expose previously captured header text in the gap disclosure.
        delete gap.subject
        delete gap.sender
      }
      for (const observation of observations) {
        if (withheld.has(observation.source_ref)) continue
        const current = currentSources.get(observation.source_ref)
        if (!current) throw new Error('PROACTIVE_MAIL_SOURCE_WITHDRAWN')
        observation.assessment = proactiveMailAssessment(assessments.byRef.get(observation.source_ref), current)
        // Retain the existing pending-assessment behavior, but never deliver stale
        // pre-processing as a current classification after a source change.
        const row = assessments.byRef.get(observation.source_ref)!
        if (row.source_hash !== current.source_hash || row.message_revision !== current.message_revision) {
          if (observation.mail_tier?.tier !== 1 || idle) throw new Error('PROACTIVE_SOURCE_CHANGED_DURING_CAPTURE')
          observation.processing = undefined
          observation.mail_tier = proactiveMailTier({ assessment: observation.assessment, direction: observation.direction })
          Object.assign(observation, observation.mail_tier)
          observation.content = ''
          observation.content_truncated = false
        }
      }
      const admittedCompanions = companions.filter(observation => {
        const current = currentSources.get(observation.source_ref)
        if (!current || withheld.has(observation.source_ref)) return false
        observation.assessment = proactiveMailAssessment(assessments.byRef.get(observation.source_ref), current)
        return observation.assessment.status === 'complete' && observation.assessment.important && observation.assessment.urgent
      })
      return { observations: observations.filter(item => !withheld.has(item.source_ref)),
        companions: admittedCompanions, unreadable: [...unreadable.values()] }
    }
    try {
      // Read processed-work receipts once for the wake. A failed wake still
      // follows the existing rule that its refreshed mail may be replayed.
      const processed = () => readProcessedMail(db, { tenantId, userId, dateRange: { to: now } })
        .then(rows => new Set(rows.filter(row => row.changed_since === false).map(row => row.ref)))
      let processedRefsPromise: ReturnType<typeof processed> | undefined
      const pending = openSourceWindows(previous)
      const previousAgeFrom = saved?.mail_age_from
      const pendingCountFrom = previousAgeFrom && Date.parse(previousAgeFrom) > Date.parse(originalFrom)
        ? previousAgeFrom : originalFrom
      const age = await readProactiveMailAgeCoverage(db, tenantId, userId, recentFrom, [
        { from: previous?.through ?? originalFrom, through: now, countFrom: originalFrom },
        ...pending.map(window => {
          const position = (window.restart_reason ? undefined : windowRestartPosition(window)) ?? window.mail_recovery_before
          return { from: window.from, through: position?.at ?? window.through, beforeId: position?.id,
            afterId: window.mail_recovery_after?.id,
            countFrom: window.mail_source_account_id ? window.mail_age_from ?? originalFrom : pendingCountFrom,
            sourceAccountId: window.mail_source_account_id }
        }),
      ])
      const mailWindows = previous && { ...previous, open_windows: pending.filter((window, index) =>
        window.mail_source_account_id || age.hasRecent[index + 1]) }
      const missedWindows: ProactiveSourcePage[] = []
      const currentGaps = new Map<string, ProactiveSourcePage>()
      const capture = await captureWindows(mailWindows, async (page, { count, before, firstInWindow, isFresh, seen }) => {
        const sourceAccountId = page.mail_source_account_id
        const originalDateFrom = page.mail_original_from ?? (isFresh ? readableFrom : originalFrom)
        let reconnectRequired: readonly string[] = []
        const list = await readWorkspaceDomain(registry, { domain: 'email', tenantId, userId,
          answerContract: 'list', count, readMode: 'list', direction: 'all',
          // Open-window keysets remain bound to the existing original-date selector.
          dateRange: { from: page.from, to: page.through }, dateBasis: 'ingested_at',
          originalFrom: originalDateFrom,
          wakeMailboxWindow: sourceAccountId
            ? { sourceAccountId, before: page.mail_recovery_before, after: page.mail_recovery_after }
            : { onReconnectRequired: ids => { reconnectRequired = ids } } },
        { serverPage: serverPage(page.checkpoint) })
        const { answerability, reason_code } = list.meta.answerability
        const emptyWithoutNegativeClaim = list.records.length === 0 && list.meta.coverage.has_more === false &&
          reason_code === 'empty_without_negative_claim'
        if (list.meta.read_outcome || (answerability === 'INSUFFICIENT' && !emptyWithoutNegativeClaim)) {
          const diagnostics = {
            read_outcome: list.meta.read_outcome ?? null,
            answerability,
            reason_code: reason_code ?? null,
            window: { from: page.from, through: page.through, fresh: isFresh },
          }
          console.warn('[Proactive mail read unavailable]', JSON.stringify(diagnostics))
          throw Object.assign(new Error('PROACTIVE_MAIL_READ_UNAVAILABLE'), { reader_diagnostics: diagnostics })
        }
        const { has_more: more, predicate_exhausted: exhausted } = list.meta.coverage
        if (more && !list.meta.server_checkpoint) throw new Error('PROACTIVE_DURABLE_CONTINUATION_REQUIRED')
        const defer = Boolean(sourceAccountId && !more && !exhausted)
        const refs = list.records.map(listed => typeof listed.ref === 'string' ? listed.ref : '')
        if (refs.some(ref => !/^email_message:[0-9a-f-]{36}$/i.test(ref))) throw new Error('PROACTIVE_MAIL_MESSAGE_REF_REQUIRED')
        const originalDates = new Map<string, string>()
        const withheld = new Map<string, Set<MailLabel>>()
        const eligible = list.records.flatMap(item => {
          const ref = String(item.ref)
          const at = proactiveMailOriginalAt(item.received_at, item.sent_at, item.effective_at)
          if (at) originalDates.set(ref, at)
          if (defer || (at && Date.parse(at) < Date.parse(recentFrom)) || !beforeWindowPosition(item, 'effective_at', before)) return []
          return recordWithheldProactiveMail(withheld, ref, item.mail_labels) ? [] : [ref]
        })
        const processedRefs = await (processedRefsPromise ??= processed())
        const processedOnPage = batch.retry_of ? [] : eligible.filter(ref => processedRefs.has(ref))
        const native = eligible.filter(ref => !seen.has(ref) && (batch.retry_of || !processedRefs.has(ref)))
        // Preview urgent additions only when the new ingestion window first opens.
        // The normal list owns progress through this and all earlier windows.
        const previewFresh = isFresh && firstInWindow
        // Keep discarded native rows out of the separate urgent companion selection.
        const assessments = await readProactiveMailAssessments(db, tenantId, userId, previewFresh ? [...eligible, ...withheld.keys()] : eligible,
          previewFresh ? page : undefined, [...(batch.retry_of ? [] : processedRefs), ...seen], readableFrom)
        const urgent = previewFresh ? assessments.urgentRefs.filter(ref => !seen.has(ref) &&
          (batch.retry_of || !processedRefs.has(ref))) : []
        const items = await readMailItems(assessments, native, urgent, { originalDates, withheld })
        const withheldUrgent = urgent.filter(ref => withheld.has(ref)).length
        if (!sourceAccountId && (reconnectRequired.length || currentGaps.size)) {
          // An account can reconnect between native pages. Only save the part that was omitted,
          // using the canonical upper and lower keysets when the omission starts or ends mid-window.
          const end = more ? windowRestartPosition({ ...page, checkpoint: list.meta.server_checkpoint }) : undefined
          if (more && !end) throw new Error('PROACTIVE_WINDOW_POSITION_UNAVAILABLE')
          if (firstInWindow) currentGaps.clear()
          for (const accountId of currentGaps.keys())
            if (!reconnectRequired.includes(accountId)) currentGaps.delete(accountId)
          for (const accountId of reconnectRequired) {
            let gap = currentGaps.get(accountId)
            if (!gap) {
              const start = before ?? windowRestartPosition(page)
              gap = { from: page.from, through: start?.at ?? page.through, cursor: null, checkpoint: null,
                mail_source_account_id: accountId, mail_original_from: originalDateFrom,
                ...(start ? { mail_recovery_before: start } : {}) }
              currentGaps.set(accountId, gap)
              missedWindows.push(gap)
            }
            gap.from = end?.at ?? page.from
            gap.mail_recovery_after = end
          }
        }
        return {
          deliveredRefs: items.observations.map(item => item.source_ref),
          cursor: list.meta.continuation.token ?? null,
          checkpoint: more ? list.meta.server_checkpoint! : null,
          ...(sourceAccountId && (defer || more) ? {
            defer,
            nextPage: defer ? page : { ...page, mail_age_from: recentFrom, cursor: null,
              checkpoint: list.meta.server_checkpoint },
          } : {}),
          data: { ...items, withheld, examined: refs.length, processed: processedOnPage.length,
            urgentTotal: previewFresh ? assessments.urgentTotal - withheldUrgent : 0, urgentExamined: urgent.length - withheldUrgent,
            coverage: list.meta.coverage, limitations: list.meta.limitations },
        }
      })
      capture.page.open_windows = [...missedWindows, ...capture.page.open_windows]
      const coverage = { ...capture.coverage, ...openWindowSummary(capture.page.open_windows) }
      // Count inherited windows once, even if a full new page defers reading them.
      const { archiveMailLabelCounts, ...archive } = await countProactiveArchiveMail(db, tenantId, userId, originalFrom, [
        capture.page,
        ...(saved?.mail_original_from === originalFrom ? [] : openSourceWindows(previous)),
      ])
      const processedRefs = await (processedRefsPromise ??= processed())
      const withheldMail = new Map<string, Set<MailLabel>>()
      for (const read of capture.reads) for (const [ref, kinds] of read.withheld)
        recordWithheldProactiveMail(withheldMail, ref, [...kinds])
      const observations = capture.reads.flatMap(read => read.observations).filter(item => !withheldMail.has(item.source_ref))
      const nativeRefs = new Set(observations.map(item => item.source_ref))
      const distinctCompanions = new Map<string, ProactiveMailObservation>()
      for (const read of capture.reads) for (const item of read.companions) {
        if (!withheldMail.has(item.source_ref) && !nativeRefs.has(item.source_ref) && !distinctCompanions.has(item.source_ref))
          distinctCompanions.set(item.source_ref, item)
      }
      const companionCapacity = Math.max(0, PROACTIVE_WINDOW_DELIVERY_LIMIT - observations.length)
      const companions = [...distinctCompanions.values()].slice(0, companionCapacity)
      const unreadable = new Map(capture.reads.flatMap(read => read.unreadable)
        .filter(gap => !withheldMail.has(gap.source_ref))
        .map(gap => [gap.source_ref, gap] as const))
      let idle: ProactiveMailObservation[] = []
      if (!spendIdleTimeOnThoughts && !capture.coverage.open_window_error && settings.idle_reading?.enabled !== false && ![...observations, ...companions]
        .some(item => item.mail_tier?.tier !== 3 && !item.mail_tier?.hard_rejected)) {
        const candidates = await readProactiveIdleMail(db, tenantId, userId, now, originalFrom, processedRefs,
          settings.idle_reading?.max_items ?? 3)
        const byRef = new Map(candidates.map(candidate => [`email_message:${candidate.id}`, candidate]))
        const items = await readMailItems({ byRef, urgentRefs: [], urgentTotal: 0 },
          [...byRef.keys()].filter(ref => !unreadable.has(ref) && !withheldMail.has(ref)), [], { idle: true, withheld: withheldMail })
        idle = items.observations
        for (const gap of items.unreadable) unreadable.set(gap.source_ref, gap)
      }
      const importance = (item: ProactiveMailObservation) => ({ high: 2, normal: 1, low: 0 })[
        item.processing?.deterministic?.importance_band as 'high' | 'normal' | 'low'] ?? -1
      const ordered = [...observations, ...companions].sort((a, b) =>
        a.mail_tier!.tier - b.mail_tier!.tier || (a.mail_tier!.tier === 1 ? 0 : importance(b) - importance(a) ||
          (b.processing?.deterministic?.importance_score ?? -1) - (a.processing?.deterministic?.importance_score ?? -1)))
      if (withheldMail.size) {
        // A later native page can supersede an earlier companion preview.
        const mailProofs = source_proofs.splice(sourceProofStart)
        source_proofs.push(...mailProofs.filter(proof => !withheldMail.has(proof.ref)))
      }
      const withheldCounts = countWithheldProactiveMail(withheldMail)
      const withheldMailCounts = {
        spam: withheldCounts.spam + age.oldMailLabelCounts.spam + (archiveMailLabelCounts?.spam ?? 0),
        drop: withheldCounts.drop + age.oldMailLabelCounts.drop + (archiveMailLabelCounts?.drop ?? 0),
        quarantine: withheldCounts.quarantine + age.oldMailLabelCounts.quarantine + (archiveMailLabelCounts?.quarantine ?? 0),
      }
      const admittedMail = [...ordered, ...idle]
      const mailWithContactTraffic = admittedMail.filter(item => mailSenders.has(item.source_ref))
      const trafficByRef = await readProactiveContactTraffic(db, { tenantId, userId },
        new Map(mailWithContactTraffic.map(item => [item.source_ref, mailSenders.get(item.source_ref) ?? null])), new Date(now))
      for (const item of mailWithContactTraffic) item.contact_traffic = trafficByRef.get(item.source_ref) ?? null
      await linkProactiveMailCopies(db, tenantId, admittedMail)
      information.mail.push(...ordered)
      information.idle_mail = idle
      processedMailCount = processedRefs.size
      source_pages.mail = { ...capture.page, mail_date_basis: 'ingested_at', mail_original_from: originalFrom,
        mail_age_from: recentFrom }
      const hasMore = coverage.open_window_count > 0
      const lastRead = capture.reads.at(-1)
      const exhausted = capture.reads.every(({ coverage }) => coverage.has_more || coverage.predicate_exhausted)
      const urgentTotal = capture.reads.reduce((sum, read) => sum + read.urgentTotal, 0)
      const urgentOmitted = capture.reads.reduce((sum, read) => sum + read.urgentExamined - read.companions.length, 0)
      deltas.push({ source: 'mail',
        status: !hasMore && !unreadable.size && exhausted ? 'complete' : 'partial',
        ...coverage, ...archive, ...windowRestartNotice(capture), scope: 'canonical_readable_mail_messages_ingested_in_window',
        older_mail_count: age.oldCount, older_mail_before: recentFrom,
        withheld_mail_counts: withheldMailCounts,
        count: observations.length, count_kind: 'page', total: null,
        unreadable_count: unreadable.size, unreadable_refs: [...unreadable.values()],
        examined_count: capture.reads.reduce((sum, read) => sum + read.examined, 0),
        processed_on_page_count: capture.reads.reduce((sum, read) => sum + read.processed, 0),
        urgent_companion_count: companions.length,
        urgent_remainder_count: Math.max(0, urgentTotal - companions.length),
        urgent_omitted_count: urgentOmitted,
        observed_after: capture.page.from, observed_through: capture.page.through,
        refs: observations.map(item => ({ source_ref: item.source_ref })),
        has_more: hasMore, next_cursor: capture.page.open_windows[0]?.cursor ?? null,
        continuation: 'The next wake reads the entire new mail window first, then continues earlier windows with a separate delivery limit. Read full originals with workspace_read domain=email, read_mode=detail and the email_message reference; continue its email_cursor for unread body or attachments.',
        reason: 'Local ingestion time window; receipt time remains on each observation. This is new mail only; attachments and changes to older messages are not a complete change feed.' +
          openWindowReadFailure(capture.coverage.open_window_error),
        reader_coverage: lastRead?.coverage,
        reader_limitations: [...new Set(capture.reads.flatMap(read => read.limitations))],
      })
    } catch (error) {
      source_proofs.splice(sourceProofStart)
      deltas.push(windowUnavailable('mail', error, saved))
    }
  }
  if (settings.delta_sources.activity) {
    const previous = source_pages.activity
    const readThread = async (
      page: ProactiveSourcePage, thread: ProactiveChatThreadProgress, legacyRefs: ReadonlySet<string>,
    ) => {
      const { ref } = thread
      if (ref === `chat_thread:${settings.thread_id}`) throw new Error('PROACTIVE_OTHER_CHAT_REQUIRED')
      let after = thread.after
      const laterThan = (at: string, id: string, boundary: ProactiveWindowPosition) => {
        const time = comparableWindowTime(at), boundaryTime = comparableWindowTime(boundary.at)
        return time > boundaryTime || (time === boundaryTime && id > boundary.id)
      }
      const eligible = (message: { ref: string; created_at?: unknown; content?: unknown; role?: unknown }) => {
        if (typeof message.created_at !== 'string' || typeof message.content !== 'string' ||
            (message.role !== 'user' && message.role !== 'assistant') || legacyRefs.has(message.ref)) return false
        return !after || laterThan(message.created_at, message.ref.slice('chat_message:'.length), after)
      }
      const readTranscript = (checkpoint?: ServerReadCheckpoint) => stable(() =>
        readWorkspaceDomain(registry, { domain: 'chat', tenantId, userId,
          answerContract: 'list', count: PROACTIVE_DELTA_PAGE_SIZE, readMode: 'transcript', recordRef: ref,
          activityMessageWindow: { from: page.from, through: page.through } },
          { serverPage: serverPage(checkpoint) }),
      value => value.records.flatMap(record =>
        (Array.isArray(record.messages) ? record.messages : []).filter(eligible).map(message => String(message.ref))),
      value => [value.meta.server_checkpoint, value.meta.read_outcome, value.records.map(record => ({ ...record,
        messages: (Array.isArray(record.messages) ? record.messages : []).map(message => {
          if (typeof message.content_token !== 'string') return message
          // Renewed token expiry/MAC can differ while the authenticated source and position stay fixed.
          const token = decodeChatTranscriptContinuation(message.content_token, {
            tenantId, actorId: userId, threadId: ref.slice('chat_thread:'.length),
            revision: String((record.source_page as Record<string, unknown> | undefined)?.source_revision ?? ''),
          })
          if (!('message' in token) || `chat_message:${token.message.messageId}` !== message.ref)
            throw new Error('PROACTIVE_CHAT_CONTENT_TOKEN_INVALID')
          return { ...message, content_token: token }
        }),
      }))])
      let result = await readTranscript(thread.checkpoint).catch(error => {
        if (!(error instanceof ReadCursorStaleError) || error.reason !== 'revision_changed' || !thread.checkpoint) throw error
        // Appending changes the transcript revision. Use the same authorized reader from the
        // beginning and withhold messages below the last successfully read position.
        const position = thread.checkpoint.position as ProactiveWindowPosition
        if (!after || laterThan(position.at, position.id, after)) after = position
        return readTranscript()
      })
      const continuation = () => {
        if (result.meta.read_outcome) throw new Error('PROACTIVE_CHAT_READ_UNAVAILABLE')
        const checkpoint = result.meta.server_checkpoint ?? undefined
        if (result.meta.coverage.has_more && !checkpoint) throw new Error('PROACTIVE_DURABLE_CONTINUATION_REQUIRED')
        return checkpoint
      }
      let checkpoint = continuation()
      while (checkpoint && !result.records.some(record => Array.isArray(record.messages) && record.messages.some(eligible))) {
        // A resumed transcript can start with messages already delivered before its revision changed.
        result = await readTranscript(checkpoint)
        const nextCheckpoint = continuation()
        if (nextCheckpoint && readSummaryHash(checkpoint.position) === readSummaryHash(nextCheckpoint.position))
          throw new Error('PROACTIVE_WINDOW_CHECKPOINT_DID_NOT_ADVANCE')
        checkpoint = nextCheckpoint
      }
      const observations: ProactiveChatObservation[] = []
      for (const record of result.records) for (const message of Array.isArray(record.messages) ? record.messages : []) {
        if (!eligible(message)) continue
        const dispositions = (Array.isArray(record.knowledge_disposition) ? record.knowledge_disposition : [])
          .filter(item => item.source_message_ref === message.ref)
          .map(item => ({ unit_ref: String(item.unit_ref), state: String(item.state),
            replacement_unit_ref: typeof item.replacement_unit_ref === 'string' ? item.replacement_unit_ref : null }))
        // Retirement IDs/states are DATA, proved with the owning message's disposition hash.
        // A retracted unit need not become readable current knowledge to report its retirement.
        observations.push({ source_ref: message.ref, source_refs: [message.ref], thread_ref: ref,
          topic: String(record.title ?? 'Untitled chat'), author: message.role, observed_at: message.created_at,
          content: message.content.slice(0, 3000), content_truncated: message.truncated === true || message.content.length > 3000,
          content_total_chars: typeof message.content_chars === 'number' ? message.content_chars : message.content.length,
          ...(dispositions.length ? { knowledge_disposition: dispositions } : {}) })
      }
      const next = checkpoint ? { ref, checkpoint, ...(after ? { after } : {}) } : undefined
      return { observations, next }
    }

    try {
      const capture = await captureWindows(previous, async (page, { count, isFresh, seen }) => {
        const saved = page.chat_progress
        const messageWindowList = saved?.list_basis === 'message_window'
        const pending = saved ? [...saved.pending_threads] : page.thread_ref
          ? [{ ref: page.thread_ref, checkpoint: page.transcript_checkpoint ?? undefined }] : []
        const completed = new Set(saved?.completed_threads)
        const legacyRefs = new Set(saved?.legacy_message_refs)
        if (!isFresh && !messageWindowList && (!saved || pending.some(thread => thread.checkpoint || thread.after))) {
          // Old transcript positions rounded to milliseconds. Keep successful receipts so a
          // re-read at the legacy boundary cannot deliver the same message again.
          const history = await sql<{ ref: string }>`
            SELECT DISTINCT message->>'source_ref' AS ref
            FROM agent_session_pending_event e
            CROSS JOIN LATERAL jsonb_array_elements(COALESCE((
              ${proactiveWakeDetailSql(sql`e.tenant_id`, sql`e.id`, sql`e.event_payload`)}
            )->'information'->'chats', '[]'::jsonb)) message
            WHERE e.tenant_id = ${tenantId}::uuid AND e.session_id = ${settings.session_id}::uuid
              AND e.event_type = 'proactive.wakeup' AND e.created_at >= ${page.from}::timestamptz
              AND e.event_payload->>'outcome' = 'completed' AND e.event_payload->>'execution_principal' = ${userId}
              AND (message->>'observed_at')::timestamptz > ${page.from}::timestamptz
              AND (message->>'observed_at')::timestamptz <= ${page.through}::timestamptz
          `.execute(db)
          for (const { ref } of history.rows) legacyRefs.add(ref)
        }
        // Legacy cursors (including completed lists) only covered the moving updated_at order.
        let listCheckpoint = messageWindowList ? saved?.list_checkpoint : undefined
        let listComplete = messageWindowList && saved.list_complete
        const key = (ref: string) => `${page.from}/${page.through}/${ref}`
        const toRead = () => pending.filter(thread => !seen.has(key(thread.ref)))
        const listCount = count - toRead().length
        let threads: Awaited<ReturnType<typeof readWorkspaceDomain>> | undefined
        let restarted = !isFresh && !messageWindowList
        if (listCount > 0 && !listComplete) {
          const readThreads = () => readWorkspaceDomain(registry, { domain: 'chat', tenantId, userId,
            answerContract: 'list', count: listCount, readMode: 'thread_recency',
            activityMessageWindow: { from: page.from, through: page.through } },
          { serverPage: serverPage(listCheckpoint) })
          try {
            threads = await readThreads()
          } catch (error) {
            if (isFresh || !listCheckpoint || !(error instanceof ReadCursorStaleError) ||
                !['revision_changed', 'query_mismatch', 'view_mismatch', 'malformed', 'unverified'].includes(error.reason)) throw error
            listCheckpoint = undefined
            restarted = true
            threads = await readThreads()
          }
          if (threads.meta.read_outcome ||
              (threads.meta.answerability.answerability === 'INSUFFICIENT' && !threads.meta.coverage.predicate_exhausted))
            throw Object.assign(new Error('PROACTIVE_CHAT_READ_UNAVAILABLE'), { reader_diagnostics: {
              read_outcome: threads.meta.read_outcome ?? null,
              answerability: threads.meta.answerability,
              coverage: threads.meta.coverage,
            } })
          const checkpoint = threads.meta.server_checkpoint ?? undefined
          if (threads.meta.coverage.has_more && !checkpoint) throw new Error('PROACTIVE_DURABLE_CONTINUATION_REQUIRED')
          if (checkpoint && listCheckpoint && readSummaryHash(checkpoint.position) === readSummaryHash(listCheckpoint.position))
            throw new Error('PROACTIVE_WINDOW_CHECKPOINT_DID_NOT_ADVANCE')
          listCheckpoint = checkpoint
          listComplete = !checkpoint
          const queued = new Set(pending.map(thread => thread.ref))
          for (const record of threads.records) {
            const ref = String(record.ref)
            if (!completed.has(ref) && !queued.has(ref)) pending.push({ ref })
            queued.add(ref)
          }
        }

        const observations: ProactiveChatObservation[] = []
        const deliveredRefs: string[] = []
        for (const thread of toRead().slice(0, count)) {
          const { observations: messages, next } = await readThread(page, thread, legacyRefs)
          observations.push(...messages)
          deliveredRefs.push(key(thread.ref))
          pending.splice(pending.indexOf(thread), 1)
          if (next) pending.push(next)
          else completed.add(thread.ref)
        }
        const nextPage: ProactiveSourcePage | null = !listComplete || pending.length ? {
          from: page.from, through: page.through, cursor: null,
          chat_progress: { list_basis: 'message_window', list_from: page.from, list_through: page.through, list_complete: listComplete,
            list_checkpoint: listCheckpoint, pending_threads: pending, completed_threads: [...completed],
            ...(legacyRefs.size ? { legacy_message_refs: [...legacyRefs] } : {}) },
        } : null
        return {
          data: { observations, reader: threads?.meta, restarted },
          deliveredRefs, nextPage, defer: listComplete,
        }
      }, { deliveryLimit: PROACTIVE_CHAT_THREADS_PER_WAKE, freshToEnd: false, restartNativeCheckpoints: false })
      const observations = capture.reads.flatMap(read => read.observations)
      information.chats.push(...observations)
      source_pages.activity = capture.page
      const hasMore = capture.coverage.open_window_count > 0
      const reader = capture.reads.findLast(read => read.reader)?.reader
      deltas.push({ source: 'activity', status: hasMore ? 'partial' : 'complete', ...capture.coverage,
        ...(capture.reads.some(read => read.restarted) ? {
          restart_notice: 'The chat listing resumed in its original message window with prior transcript progress preserved.',
        } : {}),
        scope: 'canonical_other_chat_transcript_pages_in_window',
        count: observations.length, count_kind: 'page', total: null,
        observed_after: capture.page.from, observed_through: capture.page.through,
        refs: observations.map(item => ({ source_ref: item.source_ref, thread_ref: item.thread_ref })),
        has_more: hasMore, next_cursor: capture.page.open_windows[0] ?? null,
        reason: 'Other chats with at least two visible messages only; an empty transcript page does not establish no changes.' +
          openWindowReadFailure(capture.coverage.open_window_error),
        continuation: 'The next wake reads new chats first and continues open windows with the remaining capacity. For originals, use workspace_read domain=chat, read_mode=transcript with the thread reference and its transcript continuation_token.',
        reader_coverage: reader?.coverage, reader_limitations: reader?.limitations,
      })
    } catch (error) {
      deltas.push({ ...windowUnavailable('activity', error, previous),
        reader_diagnostics: (error as { reader_diagnostics?: unknown })?.reader_diagnostics })
    }
  }
  if (settings.delta_sources.calendar !== false) {
    const { page } = preparePage(source_pages.calendar)
    try {
      // This is only the ordered ID/change-time index. All event content still comes from
      // workspace_read calendar/detail, including cancellations of events outside today's range.
      const position = page.index_position
      const indexed = await sql<{ id: string; at: string; created_at: Date | string; deleted_at: Date | null; readable: boolean; recurring?: boolean; starts_at?: string; series_key?: string | null }>`
        SELECT ce.id, to_char(ce.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,
          ce.created_at,ce.deleted_at, (ce.series_master_source_object_id IS NOT NULL OR ce.recurrence_id IS NOT NULL) AS recurring,
          COALESCE(ce.start_time::text,ce.start_date::text) AS starts_at,
          ce.source_account_id::text || ':' || ce.series_master_source_object_id AS series_key,NOT EXISTS(SELECT 1 FROM object_ref policy
            WHERE policy.tenant_id=ce.tenant_id AND policy.object_type='calendar_event' AND policy.object_id=ce.id
              AND (policy.no_ai_usage OR policy.deleted_at IS NOT NULL)) AS readable
        FROM calendar_event ce WHERE ce.tenant_id=${tenantId}::uuid AND ce.user_id=${userId}::uuid
          AND ${calendarEventActiveSql('ce')} AND ${calendarEventWeightSql('ce')} >= 2
          AND ce.updated_at>${page.from}::timestamptz AND ce.updated_at<=${page.through}::timestamptz
          ${position ? sql`AND (ce.updated_at,ce.id)>(${position.at}::timestamptz,${position.id}::uuid)` : sql``}
        ORDER BY ce.updated_at,ce.id LIMIT ${PROACTIVE_DELTA_PAGE_SIZE + 1}
      `.execute(db)
      const rows = indexed.rows.slice(0, PROACTIVE_DELTA_PAGE_SIZE)
      const observations: ProactiveCalendarObservation[] = []
      const omitted: Array<{ source_ref: string; reason: string }> = []
      let lastConsumed: ProactiveDeltaCursor | null = position ?? null
      let readBlocked = false
      let seriesTouches = 0
      const seriesRefs: string[] = []
      const prior = rows.length ? await sql<{ source_ref: string; meaningful_state: string }>`/* proactive_calendar_previous_state */
        SELECT DISTINCT ON (item->>'source_ref') item->>'source_ref' AS source_ref,item->>'meaningful_state' AS meaningful_state
        FROM agent_session_pending_event wake
        LEFT JOIN public.proactive_wake_detail d ON d.wake_id=wake.id AND d.tenant_id=wake.tenant_id
          AND to_jsonb(d.detail_sha256)=wake.event_payload #> '{wake_detail_ref,sha256}'
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(CASE
          -- Only a broken reference needs the resolver to raise its existing error.
          WHEN wake.event_payload ? 'wake_detail_ref' AND d.wake_id IS NULL
            THEN ${proactiveWakeDetailSql(sql.ref('wake.tenant_id'), sql.ref('wake.id'), sql.ref('wake.event_payload'))}->'information'->'calendar'
          WHEN d.calendar IS NOT NULL THEN d.calendar
          WHEN d.detail ? 'information' THEN d.detail #> '{information,calendar}'
          ELSE wake.event_payload->'information'->'calendar'
        END,'[]'::jsonb)) item
        WHERE wake.tenant_id=${tenantId}::uuid AND wake.session_id=${settings.session_id}::uuid
          AND EXISTS(SELECT 1 FROM user_settings owner WHERE owner.tenant_id=wake.tenant_id AND owner.user_id=${userId}::uuid
            AND owner.key='sara.proactive' AND owner.value->>'session_id'=wake.session_id::text)
          AND wake.event_type='proactive.wakeup' AND wake.created_at<=${page.from}::timestamptz
          AND item->>'source_ref'=ANY(${rows.map(row => `calendar_event:${row.id}`)}::text[])
          AND item->>'meaningful_state' IS NOT NULL
        ORDER BY item->>'source_ref',wake.created_at DESC,wake.id DESC
      `.execute(db) : { rows: [] }
      const previousStates = new Map(prior.rows.map(row => [row.source_ref, row.meaningful_state]))
      const seriesCounts = new Map<string, number>()
      for (const row of rows) if (row.recurring && row.series_key) seriesCounts.set(row.series_key, (seriesCounts.get(row.series_key) ?? 0) + 1)
      const localDay = (at: string) => {
        const parts = new Intl.DateTimeFormat('en', { timeZone: 'Europe/Vienna', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(at))
        return ['year', 'month', 'day'].map(type => parts.find(part => part.type === type)!.value).join('-')
      }
      for (const row of rows) {
        const ref = `calendar_event:${row.id}`
        if (row.deleted_at || !row.readable) {
          omitted.push({ source_ref: ref, reason: row.deleted_at ? 'deleted_source_not_readable' : 'source_access_withdrawn' })
          lastConsumed = { at: row.at, id: row.id }
          continue
        }
        const outsideHorizon = row.starts_at && (localDay(row.starts_at) < localDay(page.through) || localDay(row.starts_at) > localDay(new Date(Date.parse(page.through) + 14 * 86400000).toISOString()))
        try {
          const result = await stable(() => readWorkspaceDomain(registry, { domain: 'calendar', tenantId, userId,
            answerContract: 'fact', count: 1, readMode: 'detail', recordRef: ref }), () => [ref])
          const event = result.records[0]
          if (!event || result.meta.read_outcome) throw new Error('PROACTIVE_CALENDAR_CONTENT_UNAVAILABLE')
          if (source_proofs.slice().reverse().find(proof => proof.ref === ref)?.snapshot.observed_at !== row.at)
            throw new Error('PROACTIVE_SOURCE_CHANGED_DURING_CAPTURE')
          const meaningfulState = proactiveCalendarState(event)
          const previousState = previousStates.get(ref)
          const knownChange = meaningfulState && previousState && previousState !== meaningfulState
          const massUpdate = row.series_key && (seriesCounts.get(row.series_key) ?? 0) > 1
          if (row.recurring && !knownChange && event.status !== 'cancelled' && new Date(row.created_at).getTime() <= Date.parse(page.from) &&
              (outsideHorizon || massUpdate || meaningfulState && previousState === meaningfulState)) {
            seriesRefs.push(ref); seriesTouches++; lastConsumed = { at: row.at, id: row.id }; continue
          }
          const allDay = event.is_all_day === true
          observations.push({ source_ref: ref, source_refs: [ref], observed_at: row.at, meaningful_state: meaningfulState,
            title: String(event.title ?? ''), status: String(event.status ?? 'unknown'),
            change: event.status === 'cancelled' ? 'cancelled' : new Date(row.created_at).getTime() > Date.parse(page.from) ? 'created' : 'updated',
            all_day: allDay,
            starts_at: calendarObservationDate(event.starts_at, allDay),
            ends_at: calendarObservationDate(event.ends_at, allDay) })
          lastConsumed = { at: row.at, id: row.id }
        } catch {
          // An indexed reference is not a grant. Do not copy a revoked/deleted title or imply
          // that the unserved record was checked; keep its omission visible on this page.
          omitted.push({ source_ref: ref, reason: 'canonical_detail_or_fresh_proof_unavailable' })
          // Transient/unknown reads are not consumed. Resume before this ID in the SAME
          // frozen window; a later complete wake must still be able to deliver it.
          readBlocked = true
          break
        }
      }
      const hasMore = readBlocked || indexed.rows.length > PROACTIVE_DELTA_PAGE_SIZE
      const next = hasMore ? lastConsumed ?? { at: page.from, id: '00000000-0000-0000-0000-000000000000' } : null
      source_pages.calendar = { ...page, index_position: next }
      information.calendar!.push(...observations)
      deltas.push({ source: 'calendar', status: hasMore || omitted.length ? 'partial' : 'complete',
        scope: 'canonical_current_calendar_records_changed_in_window', count: observations.length, count_kind: 'page',
        total: null, observed_after: page.from, observed_through: page.through,
        refs: [...observations.map(item => ({ source_ref: item.source_ref, change: item.change })), ...seriesRefs.map(source_ref => ({ source_ref, change: 'series_updated' }))],
        examined_count: observations.length + omitted.length + seriesTouches, series_touch_count: seriesTouches, omitted_count: omitted.length, unavailable_records: omitted,
        has_more: hasMore, next_cursor: next,
        reason: `Current created, changed and cancelled calendar rows in this window; intermediate edits are not a history feed. Unreadable/deleted indexed records are explicitly omitted, never treated as checked.${seriesTouches ? ` series updated (${seriesTouches} instances). Unchanged known states, existing instances outside today..+14 days, and bulk series touches without a known field comparison are grouped here, not listed individually; unknown field changes are not individually assessed. All grouped originals remain accessible via the references and calendar/detail.` : ''}`,
        continuation: 'The next successful wake continues the same change-time/ID window. Read available originals with workspace_read domain=calendar, read_mode=detail.',
      })
    } catch (error) { deltas.push(unavailable('calendar', error, page)) }
  }
  if (settings.delta_sources.routines !== false) {
    const { page } = preparePage(source_pages.routines)
    try {
      const { ActiveWorkProjectionService, decodeCompletedWorkCursor } = await import('./ActiveWorkProjectionService')
      const service = new ActiveWorkProjectionService(() => db)
      const options = { tenantId, userId, tenantRole: 'user', isPlatformAdmin: false,
        limit: PROACTIVE_DELTA_PAGE_SIZE, cursor: page.completed_cursor ?? null, source: 'automation_run' as const }
      const result = await stable(async () => {
        const completed = await service.getCompletedPage(options)
        return { ...completed, records: completed.items.filter(item => item.source === 'automation_run' &&
          Date.parse(item.closed_at) > Date.parse(page.from) && Date.parse(item.closed_at) <= Date.parse(page.through))
          .map(item => ({ ...item })) }
      }, value => value.records.map(item => `automation_run:${item.id}`))
      const reachedStart = result.items.some(item => Date.parse(item.closed_at) <= Date.parse(page.from))
      const hasMore = result.has_more && !reachedStart
      const cursor = hasMore ? decodeCompletedWorkCursor(result.next_cursor ?? undefined) : null
      if (hasMore && !cursor) throw new Error('PROACTIVE_DURABLE_CONTINUATION_REQUIRED')
      const observations: ProactiveRoutineObservation[] = result.records.map(item => ({
        source_ref: `automation_run:${item.id}`, source_refs: [`automation_run:${item.id}`], observed_at: item.closed_at,
        title: item.title, result: item.result, partial: item.partial, href: item.href,
      }))
      information.routines!.push(...observations)
      source_pages.routines = { ...page, completed_cursor: cursor }
      deltas.push({ source: 'routines', status: hasMore ? 'partial' : 'complete',
        scope: 'canonical_completed_routine_results_in_window', count: observations.length, count_kind: 'page', total: null,
        observed_after: page.from, observed_through: page.through, refs: observations.map(item => ({ source_ref: item.source_ref })),
        has_more: hasMore, next_cursor: cursor,
        reason: 'Finished success/partial routine runs from the same completed-work projection as Work; other result kinds are not routine results.',
        continuation: 'The next successful wake continues the completed-work cursor in this same time window; an empty filtered page does not end a non-exhausted walk.',
      })
    } catch (error) { deltas.push(unavailable('routines', error, page)) }
  }
  if (settings.delta_sources.decisions !== false) {
    const { page } = preparePage(source_pages.decisions)
    try {
      const position = page.index_position
      // Only the authenticated dismissal path records the user's "done". resolved_at is also
      // written by system reconciliation and must never be invented as a user decision.
      const indexed = await sql<{ id: string; title: string; href: string | null; at: string }>`
        SELECT id,title,href,to_char(dismissed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
        FROM user_notification WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid AND type='sara.info'
          AND dismissed_at>${page.from}::timestamptz AND dismissed_at<=${page.through}::timestamptz
          ${position ? sql`AND (dismissed_at,id)>(${position.at}::timestamptz,${position.id}::uuid)` : sql``}
        ORDER BY dismissed_at,id LIMIT ${PROACTIVE_DELTA_PAGE_SIZE + 1}
      `.execute(db)
      const rows = indexed.rows.slice(0, PROACTIVE_DELTA_PAGE_SIZE)
      const proofs = await snapshotProactiveSourceDisclosure(db, scope, rows.map(row => `user_notification:${row.id}`))
      const observations: ProactiveDecisionObservation[] = []
      const omitted: string[] = []
      for (const row of rows) {
        const ref = `user_notification:${row.id}`, proof = proofs.get(ref)
        if (!proof) { omitted.push(ref); continue }
        if (proof.observed_at !== row.at || proof.title !== row.title || proof.href !== row.href)
          throw new Error('PROACTIVE_SOURCE_CHANGED_DURING_CAPTURE')
        // Capture again against the same index page so a concurrent dismissal/title change
        // cannot be pinned as the version read before it.
        const current = await snapshotProactiveSourceDisclosure(db, scope, [ref])
        if (!current.get(ref) || readSummaryHash(current.get(ref)) !== readSummaryHash(proof))
          throw new Error('PROACTIVE_SOURCE_CHANGED_DURING_CAPTURE')
        source_proofs.push({ ref, snapshot: proof })
        observations.push({ source_ref: ref, source_refs: [ref], observed_at: row.at,
          title: row.title, decision: typeof proof.answer === 'string' ? 'answered' : 'done', href: row.href,
          ...(typeof proof.answer === 'string' ? { answer: proof.answer } : {}) })
      }
      const hasMore = indexed.rows.length > PROACTIVE_DELTA_PAGE_SIZE, last = rows.at(-1)
      const next = hasMore && last ? { at: last.at, id: last.id } : null
      source_pages.decisions = { ...page, index_position: next }
      information.decisions!.push(...observations)
      deltas.push({ source: 'decisions', status: hasMore || omitted.length ? 'partial' : 'complete',
        scope: 'user_completed_sara_info_in_window', count: observations.length, count_kind: 'page', total: null,
        observed_after: page.from, observed_through: page.through, refs: observations.map(item => ({ source_ref: item.source_ref })),
        omitted_count: omitted.length, unavailable_records: omitted.map(ref => ({ source_ref: ref, reason: 'source_access_withdrawn' })),
        has_more: hasMore, next_cursor: next,
        reason: 'This source carries authenticated completions and answers to Info von SARA. System resolution does not count as a user decision.',
        continuation: 'The next successful wake continues the dismissal-time/ID window.',
      })
    } catch (error) { deltas.push(unavailable('decisions', error, page)) }
  }
  return { ...batch, deltas: retrySources ? deltas.map(delta => retrySources.has(String(delta.source))
    ? { ...delta, refreshed_on_retry: true } : delta) : deltas, information, source_proofs, source_pages,
    ...(processedMailCount === undefined ? {} : { processed_mail_count: processedMailCount }) }
}
/** A deliberately scoped feed: the owner's readable Chat input, never tenant-wide activity. */
export async function captureProactiveDelta(
  db: Kysely<Database>,
  tenantId: string,
  userId: string,
  settings: ProactiveSettings
): Promise<ProactiveDeltaBatch> {
  const previous = await db
    .selectFrom('agent_session_pending_event')
    .select(['id', 'created_at', 'event_payload'])
    .where('tenant_id', '=', tenantId)
    .where('session_id', '=', settings.session_id)
    .where('event_type', '=', 'proactive.wakeup')
    .where('processed_at', 'is not', null)
    .where(sql<boolean>`event_payload->>'outcome' = 'completed'`)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst()
  const failed = await db
    .selectFrom('agent_session_pending_event')
    .select(['id', 'event_payload'])
    .where('tenant_id', '=', tenantId)
    .where('session_id', '=', settings.session_id)
    .where('event_type', '=', 'proactive.wakeup')
    .where(sql<boolean>`event_payload->>'outcome' = 'failed'`)
    // Preparation-only failures have no captured batch. Resume from the last
    // successful cursor unless a real failed capture remains to be replayed.
    .where(sql<boolean>`(jsonb_typeof(event_payload->'deltas') = 'array' OR event_payload ? 'wake_detail_ref')`)
    .where(
      previous
        ? sql<boolean>`(created_at,id) > (${previous.created_at},${previous.id}::uuid)`
        : sql<boolean>`true`
    )
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst()
  if (previous) previous.event_payload = await readProactiveWakeDetail(db, tenantId, previous)
  if (failed) failed.event_payload = await readProactiveWakeDetail(db, tenantId, failed)
  const trustedPages = (event: {id:string;event_payload:Record<string,any>} | undefined) => {
    const payload=event?.event_payload, cause=payload?.session_wake_cause
    return payload?.execution_principal===userId && cause?.schema==='sara.session-wake-cause.v1' &&
      cause.cause_id===event!.id && cause.session_id===settings.session_id
      ? payload.source_pages as Record<string,ProactiveSourcePage> | undefined : undefined
  }
  const cursor: ProactiveDeltaCursor = previous?.event_payload?.activity_cursor ?? {
    at: settings.delta_started_at,
    id: '00000000-0000-0000-0000-000000000000',
  }
  if (failed) {
    const failedPages = trustedPages(failed)
    const recaptureMail = settings.delta_sources.mail && !failedPages?.mail?.mail_age_from
    const captured = failed.event_payload.information as ProactiveSourceInformation | undefined
    const information = captured ? {
      mail: settings.delta_sources.mail && !recaptureMail ? captured.mail : [],
      tasks: settings.delta_sources.tasks ? captured.tasks : [],
      knowledge: settings.delta_sources.knowledge ? captured.knowledge : [],
      chats: settings.delta_sources.activity ? captured.chats : [],
      ...(captured.calendar ? { calendar: settings.delta_sources.calendar !== false ? captured.calendar : [] } : {}),
      ...(captured.routines ? { routines: settings.delta_sources.routines !== false ? captured.routines : [] } : {}),
      ...(captured.decisions ? { decisions: settings.delta_sources.decisions !== false ? captured.decisions : [] } : {}),
    } : undefined
    const refs = new Set(information ? Object.values(information).flat().flatMap(item => item.source_refs) : [])
    // Disabled sources keep their last SUCCESSFUL position. A different source completing
    // this retry must not acknowledge a page whose facts the owner chose not to deliver.
    const source_pages: Record<string, ProactiveSourcePage> = { ...trustedPages(previous) }
    for (const source of ['mail', 'tasks', 'knowledge', 'activity', 'calendar', 'routines', 'decisions'] as const)
      if ((source !== 'mail' || !recaptureMail) &&
          (['calendar', 'routines', 'decisions'].includes(source) ? settings.delta_sources[source] !== false : settings.delta_sources[source]) &&
          failedPages?.[source])
        source_pages[source] = failedPages[source]!
    return {
      capture_anchor: previous?.id ?? null,
      information,
      source_proofs: (failed.event_payload.source_proofs as ProactiveSourceProof[] | undefined)?.filter(proof => refs.has(proof.ref)),
      source_pages,
      deltas: (
        failed.event_payload.deltas as Array<{ source: keyof ProactiveSettings['delta_sources'] }>
      ).filter((delta) => ['calendar', 'routines', 'decisions'].includes(delta.source)
        ? settings.delta_sources[delta.source] !== false : settings.delta_sources[delta.source])
        .map(delta => recaptureMail && delta.source === 'mail' ? { source: 'mail', status: 'unavailable' } : delta),
      activity_cursor: settings.delta_sources.activity
        ? failed.event_payload.activity_cursor
        : cursor,
      retry_of: failed.id,
    }
  }
  const deltas: Record<string, unknown>[] = []
  let nextCursor = cursor
  if (settings.delta_sources.activity) {
    const rows = await db
      .selectFrom('chat_messages as message')
      .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
      .select([
        'message.id',
        'message.created_at',
        'thread.id as thread_id',
        sql<string>`to_char(message.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
          'created_at_token'
        ),
      ])
      .where('thread.tenant_id', '=', tenantId)
      .where(uncategorizedChatThread('thread'))
      .where('thread.owner_user_id', '=', userId)
      .where('thread.id', '!=', settings.thread_id)
      .where('thread.is_archived', '=', false)
      .where('message.role', '=', 'user')
      .where('message.deleted_at', 'is', null)
      .where('message.ai_context_enabled', '=', true)
      .where(
        sql<boolean>`(message.created_at, message.id) > (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
      )
      .where(
        sql<boolean>`NOT EXISTS (SELECT 1 FROM object_ref ref WHERE ref.tenant_id = ${tenantId}::uuid
        AND ((ref.object_type = 'chat_thread' AND ref.object_id = thread.id) OR (ref.object_type = 'chat_message' AND ref.object_id = message.id))
        AND (ref.no_ai_usage OR ref.deleted_at IS NOT NULL))`
      )
      .orderBy('message.created_at')
      .orderBy('message.id')
      .limit(PROACTIVE_DELTA_PAGE_SIZE + 1)
      .execute()
    const page = rows.slice(0, PROACTIVE_DELTA_PAGE_SIZE),
      last = page.at(-1)
    if (last) nextCursor = { at: last.created_at_token, id: last.id }
    deltas.push({
      source: 'activity',
      status: rows.length > PROACTIVE_DELTA_PAGE_SIZE ? 'partial' : 'complete',
      scope: 'owner_readable_chat_input',
      reason:
        'Only the owner’s readable Chat input is indexed by this feed; other activity is not covered.',
      count: page.length,
      count_kind: 'page',
      total: null,
      observed_after: cursor,
      observed_through: nextCursor,
      refs: page.map((row) => ({
        source_ref: `chat_message:${row.id}`,
        thread_ref: `chat_thread:${row.thread_id}`,
        change: 'chat_input_created',
        captured_readability: 'readable_at_capture',
        created_at: row.created_at.toISOString(),
      })),
      has_more: rows.length > PROACTIVE_DELTA_PAGE_SIZE,
      next_cursor: rows.length > PROACTIVE_DELTA_PAGE_SIZE ? nextCursor : null,
      continuation:
        'The next successful scheduled/manual wake captures the next page. Originals are readable with workspace_read domain=chat, read_mode=transcript, record_ref=thread_ref and its supported transcript pagination.',
    })
  }
  for (const source of ['mail', 'tasks', 'knowledge'] as const)
    if (settings.delta_sources[source])
      deltas.push({
        source,
        status: 'unavailable',
        count: null,
        count_kind: 'unknown',
        total: null,
        observed_after: null,
        observed_through: null,
        refs: [],
        has_more: null,
        next_cursor: null,
        reason:
          'No permission-complete incremental index is integrated; original data remain available through authorized tools.',
      })
  return { deltas, activity_cursor: nextCursor, capture_anchor: previous?.id ?? null,
    source_pages: trustedPages(previous) }
}
