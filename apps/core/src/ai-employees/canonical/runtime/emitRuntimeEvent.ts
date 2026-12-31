import { agentSessionScope, lockRuntimeEventSession } from '../../../db/repositories/agentSession'
/**
 * Runtime event emitter (P08, spec C4).
 *
 * One function, `emitRuntimeEvent`, is how the canonical runtime records that something happened.
 * It is **persist-first**: the row is committed before anything is told about it. Everything after
 * the commit is best-effort fanout, and a fanout that throws can never cost us the row — that is
 * what makes the reconnect read in `routes/agent-session-events.ts` authoritative for the closed
 * P08 lifecycle vocabulary and lets the frontend treat a dropped socket as a non-event. Legacy
 * free-form writers still create null-sequence rows; the route quarantines those rows rather than
 * pretending they belong to this total order.
 *
 * ## Two branches, one emitter
 *
 * Everything the rest of this comment describes — the envelope, the ordinal, the dedup — is the
 * **durable** branch, and it runs only when `isAgentRuntimeDurabilityReady` says the envelope
 * columns are applied and activation is on. Otherwise the emitter writes the applied seven-column
 * legacy row and returns a `null` sequence, exactly as it has since the 2026-08-17 withdrawal. The
 * branch is not an optimisation: a durable write against a database without the envelope columns
 * raises 42703 on the path every single turn takes, which is the outage this emitter caused once
 * already (TD-034).
 *
 * ## Sequence allocation
 *
 * `sequence` must be strictly monotonic per session and never reused, because it is the client's
 * resume watermark: "give me everything after N" is only correct if no row can later appear with a
 * sequence ≤ N.
 *
 * The allocation is `max(sequence) + 1`, computed inside the insert's caller transaction,
 * after a tenant-bound `FOR KEY SHARE` session lookup and a per-session advisory transaction lock:
 *
 * ```
 * BEGIN
 *   SELECT id FROM agent_session WHERE id = $session AND tenant_id = $tenant FOR KEY SHARE
 *   SELECT pg_advisory_xact_lock(hashtextextended('sara.runtime-event.sequence:' || $session, 0))
 *   SELECT coalesce(max(sequence), 0) + 1 FROM agent_session_event WHERE session_id = $session
 *   INSERT INTO agent_session_event (...) VALUES (..., $next)
 * COMMIT
 * ```
 *
 * The KEY SHARE lookup comes first: old writers still taking FOR UPDATE must finish before a new
 * writer takes the advisory lock. It also retains the foreign-key-equivalent protection against
 * session removal without blocking ordinary non-key session updates. Other FOR UPDATE holders can
 * still delay this lookup; this change does not remove their business locks.
 *
 * Only durable emits take the advisory lock. Concurrent emits for the same session then serialize
 * until the caller commits or rolls back. MAX runs in a separate statement after lock acquisition,
 * so under READ COMMITTED it observes a predecessor that committed while acquisition was waiting.
 * The lock-key namespace is shared by every durable writer; legacy emits allocate no ordinal.
 * Different sessions use different keys (a hash collision can serialize them, never weaken order).
 *
 * A global sequence or a sequence allocated in another transaction would introduce gaps on rollback
 * and could expose later ordinals before earlier events commit. Keeping MAX and INSERT in the
 * caller transaction preserves the dense retained tail and the existing dedup/rollback contract.
 *
 * The unique index `uq_agent_session_event_session_sequence` is the backstop: if the lock were ever
 * bypassed, the duplicate insert fails loudly rather than silently corrupting the ordering.
 *
 * ## Dedup
 *
 * Delivery is at-least-once and `event_id` is the dedup key (guarantee 6). The insert is
 * `ON CONFLICT (event_id) DO NOTHING`; when it hits, the already-stored row is returned and the
 * caller sees the original sequence. No sequence is consumed by a deduplicated emit, because the
 * conflict aborts the insert rather than the transaction.
 *
 * This requires `uq_agent_session_event_event_id` to be a **non-partial** unique index. Postgres
 * only infers a partial index as an ON CONFLICT arbiter if the statement repeats the index
 * predicate, and otherwise fails with 42P10; the migration draft explains why the predicate is
 * unnecessary there. If dedup ever starts throwing 42P10, that index grew a `WHERE` clause.
 */

import { createHash } from 'crypto'
import { sql, type Kysely, type Transaction } from 'kysely'

import { getDatabase, type Database } from '../../../config/database'
import { env } from '../../../config/env'
import { DatabaseConnectionScope } from '../../../config/database-connection-scope'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { getAiEmployeeChatRuntimeLimits } from '../../../config/chatRuntimeLimits'
import { isAgentRuntimeDurabilityReady } from './schemaReadiness'
import { markStepTiming, recordStepTiming, timeStepAwait } from './stepTimings'
import {
  createChatRuntimeBookkeepingBuffer,
  enqueueChatRuntimeEventGroup,
  drainChatRuntimeBookkeeping,
  drainChatRuntimeBookkeepingInTransaction,
  recoverChatRuntimeBookkeepingForTenant,
  type ChatRuntimeBookkeepingGroup,
  type ChatRuntimeBookkeepingBuffer,
} from './runtimeBookkeepingOutbox'
import {
  assertEmittableRuntimeEventType,
  canonicalRuntimeEventSequence,
  type AnyRuntimeEventDraft,
  type EmittableRuntimeEventType,
  type RuntimeEventDraft,
  type RuntimeEventEnvelope,
  type RuntimeEventPayloadMap,
} from './runtimeEvents'

/**
 * Best-effort side effects, injected.
 *
 * They are parameters rather than imports so that this module owns no opinion about who currently
 * listens, and so the persist-first guarantee is testable by injecting a thrower. Existing call
 * sites of `publishTaskRealtimeEvent` and the activity services are deliberately left alone in this
 * phase — the emitter is additive until the loop emit-site conversion.
 *
 * Handlers return `unknown` rather than `void | Promise<void>`: a thenable is awaited, anything else
 * is ignored. TypeScript's "a value-returning function is assignable to a void-returning type" rule
 * does not survive a union, so `void | Promise<void>` would reject an ordinary one-line handler like
 * `(event) => seen.push(event.sequence)` for a reason the caller cannot act on.
 */
export interface RuntimeEventFanout {
  /** Typically wraps `publishTaskRealtimeEvent` from `services/TaskRealtimeService`. */
  publishRealtime?: (event: RuntimeEventEnvelope) => unknown
  /** Typically records an activity event for the timeline surfaces. */
  recordActivity?: (event: RuntimeEventEnvelope) => unknown
}

export interface EmitRuntimeEventOptions {
  fanout?: RuntimeEventFanout
  /**
   * Reports a fanout that threw. Fanout failures are swallowed by design — the row is already
   * durable and the reconnect read will deliver it — but they are never silent.
   */
  onFanoutError?: (
    error: unknown,
    context: { stage: keyof RuntimeEventFanout; eventId: string }
  ) => void
  /** Injectable for tests. */
  db?: Kysely<Database>
  now?: () => Date
  newId?: () => string
  /** See {@link PersistRuntimeEventOptions.durabilityReady}. */
  durabilityReady?: boolean
}

export interface PersistRuntimeEventOptions {
  /** Internal replay recursion fence: the caller already holds the outbox/session mutex. */
  bookkeepingDrained?: boolean
  /** Injectable for tests. */
  now?: () => Date
  newId?: () => string
  /**
   * Injectable for tests. Production resolves this from the durability readiness gate; a test that
   * passes it drives one branch without needing an environment variable or a schema census.
   */
  durabilityReady?: boolean
}

export type RuntimeEventFanoutErrorReporter = NonNullable<EmitRuntimeEventOptions['onFanoutError']>

export interface EmitRuntimeEventResult<
  T extends EmittableRuntimeEventType = EmittableRuntimeEventType,
> {
  event: RuntimeEventEnvelope<T>
  /** True when `event_id` was already stored and this call stored nothing new. */
  deduplicated: boolean
}

/** Raised when the session named by the draft does not exist (or is not the caller's tenant). */
export class UnknownRuntimeSessionError extends Error {
  readonly code = 'RUNTIME_SESSION_NOT_FOUND'
  readonly retryable = false

  constructor(readonly sessionId: string) {
    super(`Agent session "${sessionId}" does not exist for this tenant.`)
    this.name = 'UnknownRuntimeSessionError'
  }
}

/** Raised when an event_id retry points at a different logical lifecycle transition. */
export class RuntimeEventIdentityConflictError extends Error {
  readonly code = 'RUNTIME_EVENT_IDENTITY_CONFLICT'
  readonly retryable = false

  constructor(readonly eventId: string) {
    super(`Runtime event "${eventId}" already belongs to a different lifecycle transition.`)
    this.name = 'RuntimeEventIdentityConflictError'
  }
}

/**
 * Stable production telemetry for the best-effort half of the dual write.
 *
 * The event id is hashed and error messages are intentionally omitted: neither identifiers nor
 * provider/transport error text belong in operational logs. The stable event/caller/stage fields
 * are sufficient for per-call-site failure counters.
 */
export function createRuntimeEventFanoutErrorReporter(
  caller: string
): RuntimeEventFanoutErrorReporter {
  return (error, context) => {
    console.warn('[Canonical agent runtime] Runtime event fanout failed', {
      event: 'canonical_agent_runtime_event_fanout_failed',
      caller,
      stage: context.stage,
      event_ref_hash: createHash('sha256').update(context.eventId).digest('hex').slice(0, 16),
      error_name: error instanceof Error ? error.name.slice(0, 120) : 'UnknownError',
    })
  }
}

/**
 * Retryable in-memory terminal writer.
 *
 * An id is remembered only after its persistence call resolves. If persistence throws, the next
 * call retries that exact draft; earlier successful drafts are not repeated. Database event_id
 * dedup remains the durable fence across processes.
 */
export function createTerminalRuntimeEventWriter(
  emit: (draft: AnyRuntimeEventDraft) => Promise<unknown>
): (drafts: readonly AnyRuntimeEventDraft[]) => Promise<void> {
  const persistedEventIds = new Set<string>()
  return async (drafts) => {
    for (const draft of drafts) {
      if (draft.event_id && persistedEventIds.has(draft.event_id)) continue
      await emit(draft)
      if (draft.event_id) persistedEventIds.add(draft.event_id)
    }
  }
}

function defaultNow(): Date {
  return new Date()
}

function defaultNewId(): string {
  return crypto.randomUUID()
}

/**
 * Stable UUID dedup key for a logical lifecycle transition.
 *
 * Callers use durable identities (run id, step id, wait request id) as `parts`. A retry after an
 * uncertain acknowledgement therefore reaches `ON CONFLICT (event_id)` instead of allocating a
 * second sequence. This is UUIDv5-shaped, but intentionally uses the repository's own fixed
 * namespace string so no dependency or caller-provided namespace can change the result.
 */
export function runtimeEventDedupId(...parts: readonly string[]): string {
  const bytes = createHash('sha256')
    .update('sara.runtime-event.v1\0')
    .update(parts.join('\0'))
    .digest()
    .subarray(0, 16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x50
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export interface RuntimeEventCadenceSnapshot {
  now: Date
  sessionStatus: string
  sessionType: string
  lockStatus: string
  nextRecheckAt: Date | null
  openWaitTimes: Array<{ wakeAt: Date | null; deadlineAt: Date | null }>
  progressHeartbeatMs: number
  reentryHeartbeatMs: number
}

/** Pure cadence policy. Only Core-owned scheduling state enters this calculation. */
export function deriveExpectedNextWithinMs(snapshot: RuntimeEventCadenceSnapshot): number | null {
  if (['done', 'completed', 'cancelled', 'failed', 'paused'].includes(snapshot.sessionStatus)) {
    return null
  }

  if (snapshot.openWaitTimes.length > 0) {
    const dueTimes = snapshot.openWaitTimes.flatMap((wait) =>
      [wait.wakeAt, wait.deadlineAt]
        .filter((value): value is Date => value instanceof Date)
        .map((value) => value.getTime())
    )
    if (dueTimes.length === 0) return null
    const untilDue = Math.max(0, Math.min(...dueTimes) - snapshot.now.getTime())
    return untilDue + snapshot.reentryHeartbeatMs
  }

  if (snapshot.nextRecheckAt) {
    return (
      Math.max(0, snapshot.nextRecheckAt.getTime() - snapshot.now.getTime()) +
      snapshot.reentryHeartbeatMs
    )
  }

  if (snapshot.sessionType === 'chat' && snapshot.lockStatus === 'processing') {
    return snapshot.progressHeartbeatMs
  }

  return null
}

/**
 * Persists one runtime event and then fans it out.
 *
 * Resolves once the row is durable. Fanout runs after the commit and its failure is reported
 * through `onFanoutError`, never thrown.
 */
export async function emitRuntimeEvent<T extends EmittableRuntimeEventType>(
  draft: RuntimeEventDraft<T>,
  options: EmitRuntimeEventOptions = {}
): Promise<EmitRuntimeEventResult<T>> {
  const [stored] = await emitRuntimeEvents([draft as AnyRuntimeEventDraft], options)
  return stored as EmitRuntimeEventResult<T>
}

/** Explicit turn-local collection; the caller must flush before reply/effects and at cleanup. */
export function createChatRuntimeEventBuffer(input: {
  db?: Kysely<Database>
  tenantId: string
  sessionId: string
  runId: string
}): ChatRuntimeBookkeepingBuffer {
  const buffer = createChatRuntimeBookkeepingBuffer({ ...input, db: input.db ?? getDatabase() })
  let groups = 0
  let events = 0
  let collectMs = 0
  return {
    deferBrokerEvent: event => buffer.deferBrokerEvent(event),
    deferChatWorkingState: event => buffer.deferChatWorkingState(event),
    brokerSessionBookkeeping: {
      ...buffer.brokerSessionBookkeeping,
      beforeResult: () => timeStepAwait('event.outbox.enqueue_ms', () => buffer.brokerSessionBookkeeping.beforeResult()),
    },
    append: group => {
      const started = performance.now()
      buffer.append(group)
      groups += 1
      events += group.drafts.length
      collectMs += performance.now() - started
      recordStepTiming('event.outbox.collected_groups', groups)
      recordStepTiming('event.outbox.collected_events', events)
      recordStepTiming('event.outbox.collect_ms', collectMs)
    },
    flush: () => timeStepAwait('event.outbox.enqueue_ms', () => buffer.flush()),
  }
}

/**
 * Chat bookkeeping enqueue; an explicit buffer collects until its pre-effect/reply barrier.
 * Without one this remains persist-first. Neither branch allocates a public event envelope.
 */
export async function enqueueChatRuntimeEvents(
  drafts: readonly AnyRuntimeEventDraft[],
  options: {
    db?: Kysely<Database>
    runId: string
    userId?: string | null
    hatId?: string | null
    isExternalSideEffect?: (toolKey: string) => boolean
    buffer?: ChatRuntimeBookkeepingBuffer
  }
): Promise<void> {
  if (!drafts.length) return
  const first = drafts[0]!
  const prepared = drafts.map(draft => {
    assertEmittableRuntimeEventType(draft.type)
    return { ...draft, event_id: draft.event_id ?? defaultNewId(),
      occurred_at: draft.occurred_at ?? defaultNow().toISOString() } as AnyRuntimeEventDraft
  })
  const externalSideEffectByEventId: Record<string, boolean | null> = {}
  for (const draft of prepared) {
    const payload = draft.payload_json as unknown as Record<string, unknown>
    const toolKey = typeof payload.tool_key === 'string' ? payload.tool_key : null
    externalSideEffectByEventId[draft.event_id!] = toolKey && options.isExternalSideEffect
      ? options.isExternalSideEffect(toolKey) : null
  }
  const context = { sourceType: 'chat' as const, userId: options.userId ?? null,
    hatId: options.hatId ?? null, externalSideEffectByEventId }
  if (options.buffer) {
    options.buffer.append({ drafts: prepared, context })
    return
  }
  await timeStepAwait('event.outbox.enqueue_ms', () => enqueueChatRuntimeEventGroup({
    db: options.db ?? getDatabase(), tenantId: first.tenant_id, sessionId: first.session_id,
    runId: options.runId, drafts: prepared,
    context,
  }))
}

async function materializeChatRuntimeBookkeeping(
  trx: Transaction<Database>, group: ChatRuntimeBookkeepingGroup
): Promise<readonly RuntimeEventEnvelope[]> {
  if (!group.drafts.length) return []
  const stored = await persistRuntimeEventBatchInTransaction(trx, group.drafts,
    { bookkeepingDrained: true })
  return stored.map(entry => entry.event)
}

/**
 * Materializes every group of one drain phase in one batch.
 *
 * A drain transaction is one turn phase: the session row, the per-session sequence mutex and the
 * first ordinal are phase facts, so they are read and taken once here instead of once per group.
 * Groups keep their stored append order, a deduplicated draft still consumes no ordinal, and a
 * group without drafts (v5 session binding) projects no event.
 */
async function materializeChatRuntimeBookkeepingMany(
  trx: Transaction<Database>,
  groups: readonly ChatRuntimeBookkeepingGroup[],
  scope: { tenantId: string; sessionId: string }
): Promise<readonly (readonly RuntimeEventEnvelope[])[]> {
  const results: RuntimeEventEnvelope[][] = groups.map(() => [])
  if (!groups.some(group => group.drafts.length)) return results
  const batch = await openRuntimeEventBatch(trx, {
    tenantId: scope.tenantId, sessionId: scope.sessionId, bookkeepingDrained: true,
  })
  for (const [index, group] of groups.entries()) {
    try {
      for (const draft of group.drafts) {
        results[index]!.push((await persistRuntimeEventInBatch(trx, batch,
          draft as RuntimeEventDraft)).event)
      }
    } catch (cause) {
      // The drain names the failing outbox row; the whole transaction still rolls back.
      throw Object.assign(new Error('RUNTIME_BOOKKEEPING_MATERIALIZE_FAILED', { cause }),
        { groupIndex: index })
    }
  }
  return results
}

/** Existing reentry or the reply producer calls this; it creates no worker, timer or queue. */
export async function flushChatRuntimeBookkeeping(input: {
  db?: Kysely<Database>
  tenantId: string
  sessionId: string
}): Promise<number> {
  return drainChatRuntimeBookkeeping({ ...input, db: input.db ?? getDatabase(), recoveryOnly: true,
    materialize: materializeChatRuntimeBookkeeping,
    materializeMany: materializeChatRuntimeBookkeepingMany })
}

/** Existing runtime-reentry scheduling supplies platform discovery or one exact tenant. */
export async function recoverChatRuntimeBookkeeping(input: {
  db?: Kysely<Database>
  tenantId?: string | null
} = {}): Promise<{ sessions: number; groups: number; errors: number }> {
  const db = input.db ?? getDatabase()
  const active = getDatabaseTenantContext()
  if (!active || (!active.isPlatformAdmin && (!active.tenantId ||
      (input.tenantId != null && input.tenantId !== active.tenantId)))) {
    throw new Error('RUNTIME_BOOKKEEPING_RECOVERY_CONTEXT_REQUIRED')
  }
  const tenantId = input.tenantId ?? (active.isPlatformAdmin ? null : active.tenantId)
  const filter = tenantId ? sql`AND tenant_id = ${tenantId}::uuid` : sql``
  const tenants = await sql<{ tenant_id: string }>`
    SELECT DISTINCT tenant_id FROM public.chat_runtime_bookkeeping_outbox
    WHERE state <> 'delivered' ${filter} ORDER BY tenant_id
  `.execute(db)
  const total = { sessions: 0, groups: 0, errors: 0 }
  for (const tenant of tenants.rows) {
    const context = active.tenantId === tenant.tenant_id ? active : {
      tenantId: tenant.tenant_id, userId: null, tenantRole: 'worker', isPlatformAdmin: false,
    }
    const result = await runWithDatabaseTenantContext(context, () => recoverChatRuntimeBookkeepingForTenant({
      db, tenantId: tenant.tenant_id, materialize: materializeChatRuntimeBookkeeping,
      materializeMany: materializeChatRuntimeBookkeepingMany,
    }))
    total.sessions += result.sessions
    total.groups += result.groups
    total.errors += result.errors
  }
  return total
}

/** Persist a logical lifecycle group in order, then dispatch its committed envelopes. */
export async function emitRuntimeEvents(
  drafts: readonly AnyRuntimeEventDraft[],
  options: EmitRuntimeEventOptions = {}
): Promise<EmitRuntimeEventResult[]> {
  if (!drafts.length) return []
  const first = drafts[0]!
  for (const draft of drafts) {
    assertEmittableRuntimeEventType(draft.type)
    if (draft.tenant_id !== first.tenant_id || draft.session_id !== first.session_id) {
      throw new Error('Runtime event groups must belong to one tenant and session.')
    }
    markStepTiming(`event.${draft.type}.entered_offset_ms`)
  }
  const db = options.db ?? getDatabase()
  const timingKey = drafts.length === 1 ? `event.${first.type}.persist_ms` : 'event.group.persist_ms'
  // Lifecycle bookkeeping must not reserve the turn's exclusive writer lane while readers
  // prepare the next model request. The canonical transaction is still awaited and durable;
  // only its physical connection scope is independent of the turn (tenant/actor ALS stays).
  const persistenceScope = new DatabaseConnectionScope()
  const stored = await persistenceScope.run(async () => {
    try {
      return await timeStepAwait(timingKey, () => db.transaction().execute(async (trx) => {
        // The batch locks the session until this transaction commits. Concurrent emitters cannot
        // allocate between group members; dedup keeps the original envelope.
        return await persistRuntimeEventBatchInTransaction(trx, drafts, options)
      }))
    } finally {
      await persistenceScope.close()
    }
  })

  // Commit is complete. Each stage starts independently and has its rejection handler attached
  // immediately; a slow transport cannot delay the tool result or the other transport.
  for (const result of stored) {
    startRuntimeEventFanout(result.event, options)
    markStepTiming(`event.${result.event.type}.completed_offset_ms`)
  }
  return stored
}

/**
 * Shared event-writing state for one transaction.
 *
 * A turn phase writes several event groups. The session row read, the per-session sequence mutex
 * and the first ordinal are per-transaction facts, not per-group ones, so a batch opens them once
 * and every draft of the phase works from that view. `nextSequence` advances only when an insert
 * actually wrote a row, so a deduplicated draft still consumes no ordinal and the retained tail
 * stays dense.
 */
export interface RuntimeEventBatch {
  readonly tenantId: string
  readonly sessionId: string
  readonly session: Awaited<ReturnType<typeof lockSession>>
  readonly durabilityReady: boolean
  nextSequence: string
}

/**
 * Opens the phase batch: session lookup, bookkeeping barrier, sequence mutex and first ordinal.
 *
 * Correct only once per transaction, before the phase's first draft is written. Every draft
 * written afterwards through {@link persistRuntimeEventInBatch} is ordered by the ordinal cursor
 * started here.
 */
export async function openRuntimeEventBatch(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    sessionId: string
    bookkeepingDrained?: boolean
    durabilityReady?: boolean
  }
): Promise<RuntimeEventBatch> {
  const durabilityReady =
    input.durabilityReady ?? (await isAgentRuntimeDurabilityReady({ db: trx }))
  // Validate tenant/session identity and retain the FK-equivalent lock before taking the durable
  // sequence mutex. This ordering also serializes safely with old FOR UPDATE writers during swaps.
  const session = await lockSession(trx, input.tenantId, input.sessionId)
  if (session.session_type === 'chat' && session.source_entity_type === 'chat_thread' &&
      !input.bookkeepingDrained) {
    // Direct wait/cancellation/result transactions must not overtake older queued groups.
    // The drain holds the same session-first/sequence mutex through THIS caller's commit.
    await drainChatRuntimeBookkeepingInTransaction(trx, {
      tenantId: input.tenantId, sessionId: session.id, projectionOnly: true,
      materialize: materializeChatRuntimeBookkeeping,
      materializeMany: materializeChatRuntimeBookkeepingMany,
    })
  }
  let nextSequence = '1'
  if (durabilityReady) {
    // Use the database UUID spelling so equivalent session IDs share the same lock key.
    await sql`select pg_advisory_xact_lock(hashtextextended(${`sara.runtime-event.sequence:${session.id}`}, 0))`
      .execute(trx)
    // Keep MAX in its own statement: its snapshot must include the preceding lock holder's commit.
    nextSequence = await nextSequenceFor(trx, input.sessionId)
  }
  return { tenantId: input.tenantId, sessionId: input.sessionId, session, durabilityReady,
    nextSequence }
}

/**
 * Insert one event as part of a caller-owned transaction.
 *
 * This function deliberately performs no fanout. The caller must wait for its transaction to
 * commit and only then call {@link fanoutRuntimeEvent}. That split lets wait transitions and their
 * events commit atomically without ever publishing a row that later rolls back.
 */
export async function persistRuntimeEventInTransaction<T extends EmittableRuntimeEventType>(
  trx: Transaction<Database>,
  draft: RuntimeEventDraft<T>,
  options: PersistRuntimeEventOptions = {}
): Promise<EmitRuntimeEventResult<T>> {
  const [stored] = await persistRuntimeEventBatchInTransaction(trx, [draft as AnyRuntimeEventDraft],
    options)
  return stored as EmitRuntimeEventResult<T>
}

/** Opens one batch for the drafts of a group (or a turn phase) and writes them in order. */
export async function persistRuntimeEventBatchInTransaction(
  trx: Transaction<Database>,
  drafts: readonly AnyRuntimeEventDraft[],
  options: PersistRuntimeEventOptions = {}
): Promise<EmitRuntimeEventResult[]> {
  if (!drafts.length) return []
  for (const draft of drafts) assertEmittableRuntimeEventType(draft.type)
  const first = drafts[0]!
  const batch = await openRuntimeEventBatch(trx, {
    tenantId: first.tenant_id, sessionId: first.session_id,
    bookkeepingDrained: options.bookkeepingDrained, durabilityReady: options.durabilityReady,
  })
  const stored: EmitRuntimeEventResult[] = []
  for (const draft of drafts) {
    stored.push(await persistRuntimeEventInBatch(trx, batch, draft, options))
  }
  return stored
}

/**
 * Insert one draft inside an open batch.
 *
 * The batch owns the session read, the sequence mutex and the ordinal cursor; this function owns
 * exactly one draft and re-reads nothing the batch already holds.
 */
export async function persistRuntimeEventInBatch<T extends EmittableRuntimeEventType>(
  trx: Transaction<Database>,
  batch: RuntimeEventBatch,
  draft: RuntimeEventDraft<T>,
  options: PersistRuntimeEventOptions = {}
): Promise<EmitRuntimeEventResult<T>> {
  assertEmittableRuntimeEventType(draft.type)
  // Compared as strings, not against the row's canonical spelling: a draft that names the same
  // session under another UUID spelling still belongs to this batch.
  if (draft.tenant_id !== batch.tenantId || draft.session_id !== batch.sessionId) {
    throw new Error('Runtime event batches must belong to one tenant and session.')
  }
  const now = options.now ?? defaultNow
  const newId = options.newId ?? defaultNewId
  const eventId = draft.event_id ?? newId()
  const occurredAt = draft.occurred_at ?? now().toISOString()

  if (!batch.durabilityReady) {
    // The applied seven-column shape, unchanged from the withdrawal (`1730b9601`). `event_id`,
    // `sequence`, `step_id`, `expected_next_within_ms` and `occurred_at` are only guaranteed to
    // exist once the event-envelope migration is applied AND the activation flag is on; naming
    // them before that made every runtime event — including the `run.started` every turn emits —
    // throw 42703. This is the branch all eleven live processes take today.
    //
    // The envelope returned to callers is assembled from values this function already holds rather
    // than read back from the row. `sequence` is null because nothing allocated one; it is not
    // defaulted to a number, so no consumer can mistake it for a real ordinal.
    await trx
      .insertInto('agent_session_event')
      .values({
        id: newId(),
        session_id: draft.session_id,
        tenant_id: draft.tenant_id,
        run_id: draft.run_id ?? null,
        event_type: draft.type,
        event_payload: draft.payload_json,
        created_at: now(),
      })
      .execute()

    return {
      // Without a written `event_id` there is no unique index to conflict on, so there is no
      // at-least-once dedup to report. Reported as false because nothing was deduplicated, not as
      // a stand-in for "unknown".
      deduplicated: false,
      event: {
        event_id: eventId,
        tenant_id: draft.tenant_id,
        session_id: draft.session_id,
        run_id: draft.run_id ?? null,
        step_id: draft.step_id ?? null,
        sequence: null,
        expected_next_within_ms: null,
        type: draft.type as T,
        occurred_at: occurredAt,
        payload_json: draft.payload_json as RuntimeEventPayloadMap[T],
      },
    }
  }

  // --- durable branch: the ordered envelope, restored (E08 Phase B) ---------------------------
  const expectedNextWithinMs = expectedNextWithinMsForSession(batch.session, now())

  const envelopeColumns = [
    'event_id',
    'tenant_id',
    'session_id',
    'run_id',
    'step_id',
    'sequence',
    'expected_next_within_ms',
    'event_type',
    'occurred_at',
    'event_payload',
  ] as const

  const inserted = await trx
    .insertInto('agent_session_event')
    .values({
      id: newId(),
      session_id: draft.session_id,
      tenant_id: draft.tenant_id,
      run_id: draft.run_id ?? null,
      step_id: draft.step_id ?? null,
      event_type: draft.type,
      event_payload: draft.payload_json,
      event_id: eventId,
      sequence: batch.nextSequence,
      expected_next_within_ms: expectedNextWithinMs,
      occurred_at: new Date(occurredAt),
      created_at: now(),
    })
    .onConflict((oc) => oc.column('event_id').doNothing())
    .returning(envelopeColumns)
    .executeTakeFirst()

  let stored: NonNullable<typeof inserted>
  let deduplicated: boolean
  if (inserted) {
    stored = inserted
    deduplicated = false
    // Only a written row consumes an ordinal. A deduplicated draft leaves the cursor where it is,
    // exactly as the per-draft MAX would have: no hole for a sequence that will never be written.
    batch.nextSequence =
      canonicalRuntimeEventSequence((BigInt(batch.nextSequence) + 1n).toString())
  } else {
    // Zero rows from an `ON CONFLICT ... DO NOTHING` is the conflict itself, which is where
    // `deduplicated` comes from — it is derived from the write, never asserted by the caller.
    const existing = await trx
      .selectFrom('agent_session_event')
      .select(envelopeColumns)
      .where('event_id', '=', eventId)
      .executeTakeFirst()

    if (!existing) {
      throw new Error(
        `Runtime event ${eventId} was neither inserted nor found after an insert conflict.`
      )
    }
    if (
      existing.tenant_id !== draft.tenant_id ||
      existing.session_id !== draft.session_id ||
      existing.event_type !== draft.type ||
      (existing.run_id ?? null) !== (draft.run_id ?? null) ||
      (existing.step_id ?? null) !== (draft.step_id ?? null)
    ) {
      throw new RuntimeEventIdentityConflictError(eventId)
    }
    stored = existing
    deduplicated = true
  }

  return {
    deduplicated,
    event: {
      event_id: stored.event_id!,
      tenant_id: stored.tenant_id,
      session_id: stored.session_id,
      run_id: stored.run_id,
      step_id: stored.step_id,
      // Canonical decimal string, never `Number(...)`: the column is bigint, and a rounded ordinal
      // above 2^53 would make two events share a watermark.
      sequence: canonicalRuntimeEventSequence(stored.sequence!),
      expected_next_within_ms: stored.expected_next_within_ms,
      type: stored.event_type as T,
      occurred_at: stored.occurred_at!.toISOString(),
      payload_json: stored.event_payload as RuntimeEventPayloadMap[T],
    },
  }
}

/** Tenant-bound session validation and FK-equivalent protection, before sequence serialization. */
async function lockSession(
  trx: Transaction<Database>,
  tenantId: string,
  sessionId: string
): Promise<{
  id: string
  status: string
  session_type: string
  source_entity_type: string
  lock_status: string
  next_recheck_at: Date | null
}> {
  const session = await lockRuntimeEventSession(agentSessionScope(tenantId, trx), { sessionId: sessionId })

  if (!session) {
    throw new UnknownRuntimeSessionError(sessionId)
  }
  return session
}

/**
 * Cadence hint for one event, computed without touching the database.
 *
 * The withdrawn version of this function additionally read every open `agent_session_wait` row on
 * **every** emit, and that read was one of the reasons the withdrawal happened at all. Restoring
 * that half needs a consumer that demonstrably needs it, and there is none: the reconnect route
 * passes `expected_next_within_ms` straight through to the client as a liveness hint, and the
 * pure policy below already answers it from Core-owned scheduling state — session status, session
 * type, lock status, `next_recheck_at` — for every case except an open wait.
 *
 * So `openWaitTimes` is deliberately empty here. The effect is that a session sitting on an open
 * wait reports the same hint it reports today (`null`, or the `next_recheck_at` cadence) instead of
 * the time until its earliest wake. That is a weaker hint, not a wrong one, and it costs one
 * `agent_session_wait` scan per event to make stronger. Open question 6.2 of
 * `E08-durable-runtime.md`; revisit when a consumer measurably needs the wait-derived value.
 */
function expectedNextWithinMsForSession(
  session: {
    id: string
    status: string
    session_type: string
    lock_status: string
    next_recheck_at: Date | null
  },
  now: Date
): number | null {
  return deriveExpectedNextWithinMs({
    now,
    sessionStatus: session.status,
    sessionType: session.session_type,
    lockStatus: session.lock_status,
    nextRecheckAt: session.next_recheck_at,
    openWaitTimes: [],
    progressHeartbeatMs: getAiEmployeeChatRuntimeLimits().progressHeartbeatMs,
    reentryHeartbeatMs: env.HEARTBEAT_INTERVAL_SECONDS * 1_000,
  })
}

/**
 * Allocates the next per-session ordinal.
 *
 * Correct only after the durable per-session advisory transaction lock has been acquired in a
 * preceding statement. The unique index `uq_agent_session_event_session_sequence` remains the
 * backstop if a writer bypasses that mutex. No separate transaction consumes an ordinal.
 */
async function nextSequenceFor(trx: Transaction<Database>, sessionId: string): Promise<string> {
  // The `+ 1` happens in Postgres, on `bigint`, and the result stays a decimal string all the way
  // to the insert. Doing the arithmetic in JavaScript `number` would round every ordinal above
  // 2^53, and the unique index would then reject the "next" value as a duplicate of the last.
  const row = await trx
    .selectFrom('agent_session_event')
    .select(sql<string>`(coalesce(max(sequence), 0) + 1)::text`.as('next_sequence'))
    .where('session_id', '=', sessionId)
    .executeTakeFirst()

  return canonicalRuntimeEventSequence(row?.next_sequence ?? '1')
}

function startRuntimeEventFanout(
  event: RuntimeEventEnvelope,
  options: Pick<EmitRuntimeEventOptions, 'fanout' | 'onFanoutError'>
): Promise<void>[] {
  const fallbackReport = createRuntimeEventFanoutErrorReporter('runtime_event_fanout')
  const report = options.onFanoutError ?? fallbackReport
  const stages: (keyof RuntimeEventFanout)[] = ['publishRealtime', 'recordActivity']
  return stages.flatMap((stage) => {
    const handler = options.fanout?.[stage]
    if (!handler) return []
    const context = { stage, eventId: event.event_id }
    // Fanout starts after the canonical event commit. It must not inherit the interactive
    // turn's writer lane: a detached activity INSERT would otherwise queue the turn's reads
    // even though nobody awaits it. Keep the current tenant/actor ALS and pool/RLS provider,
    // but give each independent stage a finite scope with its own cleanup.
    const scope = new DatabaseConnectionScope()
    const pending = scope.run(async () => {
      try {
        await timeStepAwait(`event.${event.type}.${stage}_ms`, async () => handler(event))
      } finally {
        await scope.close()
      }
    })
      .then(() => undefined)
      .catch((error) => { report(error, context) })
      .catch((error) => { fallbackReport(error, context) })
    return [pending]
  })
}

export async function fanoutRuntimeEvent(
  event: RuntimeEventEnvelope,
  options: Pick<EmitRuntimeEventOptions, 'fanout' | 'onFanoutError'> = {}
): Promise<void> {
  // Transaction-owning callers retain control over when fanout starts and can still await it.
  await timeStepAwait(`event.${event.type}.fanout_ms`, async () => {
    await Promise.all(startRuntimeEventFanout(event, options))
  })
}

/**
 * Convenience wrapper for callers holding a loosely typed draft (for example one reconstructed from
 * JSON). Behaves identically; the narrowing happens inside.
 */
export async function emitAnyRuntimeEvent(
  draft: AnyRuntimeEventDraft,
  options: EmitRuntimeEventOptions = {}
): Promise<EmitRuntimeEventResult> {
  return emitRuntimeEvent(draft as RuntimeEventDraft, options)
}
