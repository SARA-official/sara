import { agentSessionScope, getBookkeepingChatRun, listProjectedBookkeepingGroupsPage, listRecoverableBookkeepingSessionsPage, listUnprojectedBookkeepingGroupsPage, lockBookkeepingChatSession } from '../../../db/repositories/agentSession'
import { prepareChatWorkingStateEvent, createTransactionWorkingStateWriter, type ChatWorkingStateEventInput, type DeferredChatWorkingState } from './DeferredChatWorkingState'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { sql, type Kysely, type Transaction } from 'kysely'

import type { Database } from '../../../config/database'
import { DatabaseConnectionScope, withIdleDatabaseConnectionsReleased } from '../../../config/database-connection-scope'
import { getDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import {
  captureDeferredBrokerProgress,
  replayDeferredBrokerProgress,
  type DeferredBrokerProgressEvent,
} from '../../../toolbroker/DeferredBrokerProgress'
import type { AppendToolBrokerEventInput } from '../../../toolbroker/ToolBrokerRunService'
import {
  applyDeferredToolBrokerSessionMutation,
  deferredToolBrokerSessionMutationDigest,
  type DeferredToolBrokerSessionMutation,
  type DeferredToolBrokerSessionBookkeeping,
} from '../../../toolbroker/ToolBrokerSessionService'
import {
  assertEmittableRuntimeEventType,
  type AnyRuntimeEventDraft,
  type RuntimeEventEnvelope,
} from './runtimeEvents'
import {
  replayChatRuntimeActivityEvents,
  type ChatRuntimeActivityReplayContext,
} from './runtimeEventDualWrite'

/** Drafts are durable intents, never public event envelopes or allocated replay watermarks. */
export interface ChatRuntimeBookkeepingGroup {
  version: 1 | 2 | 3 | 4 | 5
  drafts: AnyRuntimeEventDraft[]
  context: ChatRuntimeActivityReplayContext
}

export type ChatRuntimeBookkeepingMaterializer = (
  trx: Transaction<Database>,
  group: ChatRuntimeBookkeepingGroup
) => Promise<readonly RuntimeEventEnvelope[]>

/**
 * Optional phase materializer: every group of one drain in one call, so the session row and the
 * per-session sequence mutex are taken once for the phase instead of once per group. Returns one
 * event list per input group, in input order.
 */
export type ChatRuntimeBookkeepingMaterializerMany = (
  trx: Transaction<Database>,
  groups: readonly ChatRuntimeBookkeepingGroup[],
  scope: SessionScope
) => Promise<readonly (readonly RuntimeEventEnvelope[])[]>

interface SessionScope { tenantId: string; sessionId: string }
interface DrainInput extends SessionScope {
  materialize: ChatRuntimeBookkeepingMaterializer
  materializeMany?: ChatRuntimeBookkeepingMaterializerMany
  /** Direct-event ordering barrier only; activity remains due after reply/restart. */
  projectionOnly?: boolean
  /** Defer only a group's own still-live origin; a later user run is independent. */
  recoveryOnly?: boolean
}
interface OutboxRow {
  id: string
  run_id: string
  append_ordinal: string
  payload_json: ChatRuntimeBookkeepingGroup
  projected_events_json: RuntimeEventEnvelope[] | null
  origin_eligible: boolean
}

function assertTenant(tenantId: string): void {
  if (!tenantId || getDatabaseTenantContext()?.tenantId !== tenantId) {
    throw new Error('RUNTIME_BOOKKEEPING_TENANT_CONTEXT_REQUIRED')
  }
}

/** Same session-first lock order and sequence mutex as the canonical lifecycle writer. */
async function lockSession(trx: Transaction<Database>, input: SessionScope) {
  assertTenant(input.tenantId)
  const session = await lockBookkeepingChatSession(agentSessionScope(input.tenantId, trx), { sessionId: input.sessionId })
  if (!session) throw new Error('RUNTIME_BOOKKEEPING_CHAT_SESSION_NOT_FOUND')
  return session
}

async function independentScope<T>(operation: () => Promise<T>): Promise<T> {
  return withIdleDatabaseConnectionsReleased(async () => {
    const scope = new DatabaseConnectionScope()
    try { return await scope.run(operation) }
    finally { await scope.close() }
  }, 'event.outbox.scope')
}

/** Append is awaited; losing the producer after this resolves cannot lose the event group. */
export async function enqueueChatRuntimeEventGroup(input: SessionScope & {
  db: Kysely<Database>
  runId: string
  drafts: readonly AnyRuntimeEventDraft[]
  context: ChatRuntimeActivityReplayContext
}): Promise<{ id: string; ordinal: string }> {
  assertTenant(input.tenantId)
  if ((!input.drafts.length && !input.context.brokerSessionUpdates?.length) || input.context.sourceType !== 'chat') {
    throw new Error('RUNTIME_BOOKKEEPING_CHAT_GROUP_REQUIRED')
  }
  const now = new Date().toISOString()
  const drafts = input.drafts.map(draft => {
    assertEmittableRuntimeEventType(draft.type)
    if (draft.tenant_id !== input.tenantId || draft.session_id !== input.sessionId ||
        (draft.run_id != null && draft.run_id !== input.runId)) {
      throw new Error('RUNTIME_BOOKKEEPING_GROUP_SCOPE_MISMATCH')
    }
    const occurredAt = draft.occurred_at ?? now
    if (!Number.isFinite(Date.parse(occurredAt))) throw new Error('RUNTIME_BOOKKEEPING_INVALID_TIMESTAMP')
    return { ...draft, event_id: draft.event_id ?? randomUUID(), occurred_at: occurredAt }
  }) as AnyRuntimeEventDraft[]
  const context: ChatRuntimeActivityReplayContext = {
    sourceType: 'chat', userId: input.context.userId, hatId: input.context.hatId,
    externalSideEffectByEventId: { ...input.context.externalSideEffectByEventId },
    ...(input.context.brokerEvents ? { brokerEvents: input.context.brokerEvents } : {}),
    ...(input.context.workingEvents ? { workingEvents: input.context.workingEvents } : {}),
    ...(input.context.brokerSessionUpdates ? { brokerSessionUpdates: input.context.brokerSessionUpdates } : {}),
  }
  for (const mutation of context.brokerSessionUpdates ?? []) {
    if (mutation.tenantId !== input.tenantId || mutation.agentSessionRunId !== input.runId) {
      throw new Error('BROKER_SESSION_BOOKKEEPING_SCOPE_MISMATCH')
    }
  }
  // A later read may finish after its real lifecycle carrier has already been flushed. Its
  // binding still needs a durable barrier; v5 carries that intent without inventing an event.
  const group: ChatRuntimeBookkeepingGroup = { version: !drafts.length ? 5 : context.brokerSessionUpdates?.length ? 4 : context.workingEvents?.length ? 3 : context.brokerEvents?.length ? 2 : 1, drafts, context }
  // Serialize before starting IO, so a concurrent producer cannot mutate an acknowledged intent.
  const payload = JSON.stringify(group)
  const key = createHash('sha256').update(JSON.stringify(group.version === 5
    ? [input.tenantId, input.sessionId, input.runId, 'session_context_v5',
      context.brokerSessionUpdates!.map(mutation => mutation.eventId),
      (context.brokerEvents ?? []).map(event => event.id),
      (context.workingEvents ?? []).map(event => event.id)]
    // Preserve the identity of all existing v1-v4 groups, including uncertain-ack retries.
    : [input.tenantId, input.sessionId, input.runId, drafts.map(draft => draft.event_id)]
  )).digest('hex')
  return independentScope(() => input.db.transaction().execute(async trx => {
    const session = await lockSession(trx, input)
    const sessionId = session.id
    const run = await getBookkeepingChatRun(agentSessionScope(input.tenantId, trx), { sessionId: sessionId, runId: input.runId })
    if (!run) throw new Error('RUNTIME_BOOKKEEPING_RUN_NOT_FOUND')
    const inserted = await sql<{ id: string; append_ordinal: string }>`
      INSERT INTO public.chat_runtime_bookkeeping_outbox
        (id, tenant_id, session_id, run_id, append_ordinal, group_key, payload_json)
      SELECT ${randomUUID()}::uuid, ${input.tenantId}::uuid, ${sessionId}::uuid,
        ${run.id}::uuid, COALESCE(MAX(append_ordinal), 0) + 1, ${key}, ${payload}::jsonb
      FROM public.chat_runtime_bookkeeping_outbox
      WHERE tenant_id = ${input.tenantId}::uuid AND session_id = ${sessionId}::uuid
      ON CONFLICT (tenant_id, session_id, group_key) DO NOTHING
      RETURNING id, append_ordinal::text
    `.execute(trx)
    if (inserted.rows[0]) return { id: inserted.rows[0].id, ordinal: inserted.rows[0].append_ordinal }
    const existing = await sql<{ id: string; append_ordinal: string; payload_json: ChatRuntimeBookkeepingGroup }>`
      SELECT id, append_ordinal::text, payload_json
      FROM public.chat_runtime_bookkeeping_outbox
      WHERE tenant_id = ${input.tenantId}::uuid AND session_id = ${sessionId}::uuid AND group_key = ${key}
    `.execute(trx)
    const retained = existing.rows[0]
    // Same canonical identity returns the original payload/time on uncertain-ack retry, just as
    // the event writer does. A newly sampled occurred_at must not turn a safe retry into failure.
    if (!retained || retained.payload_json.version !== group.version ||
        // JSONB reorders object keys. Compare the complete v5 payload semantically, not its
        // serialization, so the same IDs cannot acknowledge a changed binding or side intent.
        (group.version === 5 && !isDeepStrictEqual(retained.payload_json, JSON.parse(payload))) ||
        JSON.stringify((retained.payload_json.context.brokerEvents ?? []).map(event => event.id)) !==
          JSON.stringify((context.brokerEvents ?? []).map(event => event.id)) ||
        JSON.stringify((retained.payload_json.context.workingEvents ?? []).map(event => event.id)) !==
          JSON.stringify((context.workingEvents ?? []).map(event => event.id)) ||
        JSON.stringify((retained.payload_json.context.brokerSessionUpdates ?? []).map(deferredToolBrokerSessionMutationDigest)) !==
          JSON.stringify((context.brokerSessionUpdates ?? []).map(deferredToolBrokerSessionMutationDigest)) ||
        retained.payload_json.drafts.length !== drafts.length ||
        retained.payload_json.drafts.some((draft, index) => {
          const retry = drafts[index]!
          return draft.event_id !== retry.event_id || draft.tenant_id !== retry.tenant_id ||
            draft.session_id !== retry.session_id || (draft.run_id ?? null) !== (retry.run_id ?? null) ||
            (draft.step_id ?? null) !== (retry.step_id ?? null) || draft.type !== retry.type
        })) throw new Error('RUNTIME_BOOKKEEPING_IDENTITY_CONFLICT')
    return { id: retained.id, ordinal: retained.append_ordinal }
  }))
}

export interface ChatRuntimeBookkeepingBuffer {
  append(group: { drafts: readonly AnyRuntimeEventDraft[]; context: ChatRuntimeActivityReplayContext }): void
  deferBrokerEvent(event: AppendToolBrokerEventInput): void
  deferChatWorkingState(event: ChatWorkingStateEventInput): void
  brokerSessionBookkeeping: DeferredToolBrokerSessionBookkeeping
  flush(): Promise<void>
}

/** Turn-local collection only. The caller awaits flush before effects/finalization and on exit. */
export function createChatRuntimeBookkeepingBuffer(input: SessionScope & {
  db: Kysely<Database>
  runId: string
}): ChatRuntimeBookkeepingBuffer {
  assertTenant(input.tenantId)
  let actor: { userId: string | null; hatId: string | null } | undefined
  let pendingDrafts: AnyRuntimeEventDraft[] = []
  let pendingEffects: Record<string, boolean | null> = {}
  let pendingBrokerEvents: DeferredBrokerProgressEvent[] = []
  let pendingWorkingEvents: DeferredChatWorkingState[] = []
  let pendingSessionUpdates: DeferredToolBrokerSessionMutation[] = []
  // Retain this turn's accepted view after durable flush; later same-turn readers still need it.
  const sessionUpdates = new Map<string, DeferredToolBrokerSessionMutation>()
  const prepareSessionUpdate = (value: DeferredToolBrokerSessionMutation) => {
    assertTenant(input.tenantId)
    if (value.tenantId !== input.tenantId || value.agentSessionRunId !== input.runId ||
        !value.sessionId || !value.brokerRunId || !value.eventId ||
        !['active', 'attach'].includes(value.kind) || !Number.isFinite(Date.parse(value.occurredAt))) {
      throw new Error('BROKER_SESSION_BOOKKEEPING_SCOPE_MISMATCH')
    }
    const copied = JSON.parse(JSON.stringify(value)) as DeferredToolBrokerSessionMutation
    const existing = sessionUpdates.get(copied.eventId)
    if (existing && deferredToolBrokerSessionMutationDigest(existing) !== deferredToolBrokerSessionMutationDigest(copied)) throw new Error('BROKER_SESSION_BOOKKEEPING_IDENTITY_CONFLICT')
    return copied
  }
  const captureSessionUpdate = (value: DeferredToolBrokerSessionMutation) => {
    const copied = prepareSessionUpdate(value)
    if (sessionUpdates.has(copied.eventId)) return
    sessionUpdates.set(copied.eventId, copied)
    pendingSessionUpdates.push(copied)
  }
  let retrySnapshot: ChatRuntimeBookkeepingGroup | undefined
  // Every caller gets its own queued barrier, including a flush requested during another flush.
  // The rejection handler observes failures without swallowing them from the returned promise.
  let flushTail: Promise<void> = Promise.resolve()

  const flushPending = (sessionBindingsOnly = false): Promise<void> => {
    const flushed = flushTail.then(async () => {
      while (retrySnapshot || pendingDrafts.length || pendingBrokerEvents.length || pendingWorkingEvents.length || pendingSessionUpdates.length) {
        // A read-result barrier owns session intents, not telemetry appended during its INSERT.
        // Leave unrelated tail data for the ordinary lifecycle/final flush; never drop it.
        if (sessionBindingsOnly && !retrySnapshot && !pendingSessionUpdates.length) break
        if (!retrySnapshot) {
          // Existing telemetry still needs a real carrier. Session bindings additionally have
          // a pre-result durability obligation after a prior carrier was flushed. Reuse only
          // that established server actor, never manufacture a lifecycle draft or identity.
          if (!actor || (!pendingDrafts.length && !pendingSessionUpdates.length)) {
            throw new Error('RUNTIME_BOOKKEEPING_BROKER_CARRIER_REQUIRED')
          }
          retrySnapshot = { version: !pendingDrafts.length ? 5 : pendingSessionUpdates.length ? 4 : pendingWorkingEvents.length ? 3 : pendingBrokerEvents.length ? 2 : 1, drafts: pendingDrafts, context: {
            sourceType: 'chat', userId: actor!.userId, hatId: actor!.hatId,
            externalSideEffectByEventId: pendingEffects,
            ...(pendingBrokerEvents.length ? { brokerEvents: pendingBrokerEvents } : {}),
            ...(pendingWorkingEvents.length ? { workingEvents: pendingWorkingEvents } : {}),
            ...(pendingSessionUpdates.length ? { brokerSessionUpdates: pendingSessionUpdates } : {}),
          } }
          pendingDrafts = []
          pendingEffects = {}
          pendingBrokerEvents = []
          pendingWorkingEvents = []
          pendingSessionUpdates = []
        }
        // Retry this exact unit before considering newly appended drafts: merging A+B after
        // an uncertain commit of A changes group_key and would duplicate legacy event rows.
        await enqueueChatRuntimeEventGroup({ ...input, drafts: retrySnapshot.drafts,
          context: retrySnapshot.context })
        retrySnapshot = undefined
      }
    })
    flushTail = flushed.then(() => undefined, () => undefined)
    return flushed
  }

  const buffer: ChatRuntimeBookkeepingBuffer = {
    brokerSessionBookkeeping: {
      append: captureSessionUpdate,
      beforeResult: () => flushPending(true),
      pending: (tenantId, sessionId, agentSessionRunId) => {
        assertTenant(input.tenantId)
        if (tenantId !== input.tenantId || agentSessionRunId !== input.runId) {
          throw new Error('BROKER_SESSION_BOOKKEEPING_SCOPE_MISMATCH')
        }
        return Array.from(sessionUpdates.values()).filter(value => value.sessionId === sessionId)
          .map(value => JSON.parse(JSON.stringify(value)) as DeferredToolBrokerSessionMutation)
      },
    },
    append(group) {
      assertTenant(input.tenantId)
      if (!group.drafts.length && !group.context.brokerEvents?.length && !group.context.workingEvents?.length && !group.context.brokerSessionUpdates?.length) return
      const userId = group.context.userId ?? null, hatId = group.context.hatId ?? null
      if (group.context.sourceType !== 'chat' ||
          (actor && (actor.userId !== userId || actor.hatId !== hatId))) {
        throw new Error('RUNTIME_BOOKKEEPING_BUFFER_CONTEXT_MISMATCH')
      }
      const now = new Date().toISOString()
      const prepared = group.drafts.map(draft => {
        assertEmittableRuntimeEventType(draft.type)
        if (draft.tenant_id !== input.tenantId || draft.session_id !== input.sessionId ||
            (draft.run_id != null && draft.run_id !== input.runId)) {
          throw new Error('RUNTIME_BOOKKEEPING_GROUP_SCOPE_MISMATCH')
        }
        const occurredAt = draft.occurred_at ?? now
        if (!Number.isFinite(Date.parse(occurredAt))) throw new Error('RUNTIME_BOOKKEEPING_INVALID_TIMESTAMP')
        return { ...draft, event_id: draft.event_id ?? randomUUID(), occurred_at: occurredAt }
      }) as AnyRuntimeEventDraft[]
      // Match durable JSON semantics now, before any await or caller mutation. IDs and timestamps
      // remain fixed even if this batch's eventual commit acknowledgement is lost.
      const copied = JSON.parse(JSON.stringify({ drafts: prepared,
        effects: group.context.externalSideEffectByEventId,
        brokerEvents: group.context.brokerEvents ?? [], workingEvents: group.context.workingEvents ?? [] })) as {
          drafts: AnyRuntimeEventDraft[]; effects: Record<string, boolean | null>
          brokerEvents: DeferredBrokerProgressEvent[]; workingEvents: DeferredChatWorkingState[]
        }
      for (const event of copied.brokerEvents) assertTenant(event.tenantId)
      for (const event of copied.workingEvents) {
        assertTenant(event.tenantId)
        if (event.sessionId !== input.sessionId || event.runId !== input.runId) throw new Error('WORKING_BOOKKEEPING_SCOPE_MISMATCH')
      }
      const copiedSessionUpdates = (group.context.brokerSessionUpdates ?? []).map(prepareSessionUpdate)
      const preparedIds = new Map<string, string>()
      for (const mutation of copiedSessionUpdates) {
        const serialized = deferredToolBrokerSessionMutationDigest(mutation)
        if (preparedIds.has(mutation.eventId) && preparedIds.get(mutation.eventId) !== serialized) {
          throw new Error('BROKER_SESSION_BOOKKEEPING_IDENTITY_CONFLICT')
        }
        preparedIds.set(mutation.eventId, serialized)
      }
      actor ??= { userId, hatId }
      pendingDrafts.push(...copied.drafts)
      pendingBrokerEvents.push(...copied.brokerEvents)
      pendingWorkingEvents.push(...copied.workingEvents)
      for (const mutation of copiedSessionUpdates) captureSessionUpdate(mutation)
      for (const draft of copied.drafts) {
        const eventId = draft.event_id!
        if (!Object.prototype.hasOwnProperty.call(pendingEffects, eventId)) {
          pendingEffects[eventId] = copied.effects[eventId] ?? null
        }
      }
    },
    deferBrokerEvent(event) {
      assertTenant(input.tenantId)
      assertTenant(event.tenantId)
      pendingBrokerEvents.push(captureDeferredBrokerProgress(event))
    },
    deferChatWorkingState(event) {
      assertTenant(input.tenantId)
      if (event.tenantId !== input.tenantId || event.sessionId !== input.sessionId || event.runId !== input.runId) {
        throw new Error('WORKING_BOOKKEEPING_SCOPE_MISMATCH')
      }
      const prepared = prepareChatWorkingStateEvent(event)
      if (prepared) pendingWorkingEvents.push(prepared)
    },
    flush: () => flushPending(),
  }
  return buffer
}

function validatedGroup(row: OutboxRow, input: SessionScope): ChatRuntimeBookkeepingGroup {
  const group = row.payload_json
  if ((group.version !== 1 && group.version !== 2 && group.version !== 3 && group.version !== 4 && group.version !== 5) ||
      (group.version < 4 && Boolean(group.context.brokerSessionUpdates?.length)) ||
      (group.version < 3 && Boolean(group.context.workingEvents?.length)) ||
      (group.version === 1 && Boolean(group.context.brokerEvents?.length)) ||
      group.context.sourceType !== 'chat' ||
      (group.version === 5 ? group.drafts.length !== 0 || !Array.isArray(group.context.brokerSessionUpdates) ||
        group.context.brokerSessionUpdates.length === 0 : !group.drafts.length) ||
      (group.context.brokerSessionUpdates ?? []).some(mutation =>
        mutation.tenantId !== input.tenantId || mutation.agentSessionRunId !== row.run_id) ||
      group.drafts.some(draft => draft.tenant_id !== input.tenantId || draft.session_id !== input.sessionId ||
        (draft.run_id != null && draft.run_id !== row.run_id))) {
    throw new Error('RUNTIME_BOOKKEEPING_STORED_SCOPE_MISMATCH')
  }
  return group
}

function validatedEvents(
  events: readonly RuntimeEventEnvelope[], group: ChatRuntimeBookkeepingGroup, input: SessionScope
): readonly RuntimeEventEnvelope[] {
  if (events.length !== group.drafts.length || events.some((event, index) => {
    const draft = group.drafts[index]!
    return event.tenant_id !== input.tenantId || event.session_id !== input.sessionId ||
      event.event_id !== draft.event_id || (event.run_id ?? null) !== (draft.run_id ?? null) ||
      (event.step_id ?? null) !== (draft.step_id ?? null) || event.type !== draft.type
  })) throw new Error('RUNTIME_BOOKKEEPING_PROJECTION_IDENTITY_MISMATCH')
  return events
}

function retainedProjectionError(outboxId: string, cause: unknown): Error {
  return Object.assign(new Error('RUNTIME_BOOKKEEPING_PROJECTION_FAILED', { cause }), { outboxId })
}

/**
 * Short caller-owned canonical ordering barrier. This function ONLY projects events and markers.
 * The materializer uses the canonical writer's skip-outbox-drain path to avoid recursion. The
 * activity phase runs after this transaction commits, without any session/sequence lock.
 */
export async function drainChatRuntimeBookkeepingInTransaction(
  trx: Transaction<Database>, input: DrainInput
): Promise<number> {
  const session = await lockSession(trx, input)
  const sessionId = session.id
  const pending: {rows: Awaited<ReturnType<typeof listUnprojectedBookkeepingGroupsPage>>['rows']} = { rows: [] }
  let groupAfter: string | null = null
  do {
    const page = await listUnprojectedBookkeepingGroupsPage(agentSessionScope(input.tenantId, trx), { sessionId: sessionId, recoveryOnly: input.recoveryOnly, after: groupAfter })
    pending.rows.push(...page.rows)
    groupAfter = page.next
  } while (groupAfter)
  // Validate the whole phase first: one phase materializes in one batch, so the failing row has to
  // be known before the first event is written.
  const phase: Array<{ row: OutboxRow; group: ChatRuntimeBookkeepingGroup }> = []
  for (const row of pending.rows) {
    // Preserve FIFO canonical order, but never let a different new user run gate old groups.
    if (input.recoveryOnly && !row.origin_eligible) break
    try {
      phase.push({ row, group: validatedGroup(row, { ...input, sessionId }) })
    } catch (cause) {
      throw retainedProjectionError(row.id, cause)
    }
  }
  if (!phase.length) return 0
  let materialized: readonly (readonly RuntimeEventEnvelope[])[]
  try {
    if (input.materializeMany) {
      materialized = await input.materializeMany(trx, phase.map(entry => entry.group),
        { tenantId: input.tenantId, sessionId })
    } else {
      const lists: RuntimeEventEnvelope[][] = []
      for (const entry of phase) lists.push([...(await input.materialize(trx, entry.group))])
      materialized = lists
    }
  } catch (cause) {
    const index = (cause as { groupIndex?: unknown } | null)?.groupIndex
    const row = typeof index === 'number' ? phase[index]?.row : undefined
    throw retainedProjectionError(row?.id ?? phase[0]!.row.id, cause)
  }
  let progressed = 0
  for (const [index, entry] of phase.entries()) {
    try {
      const events = validatedEvents(materialized[index]!, entry.group, { ...input, sessionId })
      await sql`UPDATE public.chat_runtime_bookkeeping_outbox
        SET projected_events_json = ${JSON.stringify(events)}::jsonb
        WHERE id = ${entry.row.id}::uuid AND tenant_id = ${input.tenantId}::uuid
          AND session_id = ${sessionId}::uuid AND state <> 'delivered'
          AND projected_events_json IS NULL`.execute(trx)
      progressed += 1
    } catch (cause) {
      throw retainedProjectionError(entry.row.id, cause)
    }
  }
  return progressed
}

/**
 * Activity + acknowledgement are atomic, with ONLY outbox row locks. Never read/lock the session
 * or acquire its sequence mutex here: a next user dispatch must proceed during slow activity IO.
 */
export async function deliverChatRuntimeBookkeepingInTransaction(
  trx: Transaction<Database>, input: SessionScope & { recoveryOnly?: boolean }
): Promise<number> {
  assertTenant(input.tenantId)
  const pending: {rows: Awaited<ReturnType<typeof listProjectedBookkeepingGroupsPage>>['rows']} = { rows: [] }
  let groupAfter: string | null = null
  do {
    const page = await listProjectedBookkeepingGroupsPage(agentSessionScope(input.tenantId, trx), { sessionId: input.sessionId, recoveryOnly: input.recoveryOnly, after: groupAfter })
    pending.rows.push(...page.rows)
    groupAfter = page.next
  } while (groupAfter)
  const writeWorking = createTransactionWorkingStateWriter(trx)
  for (const row of pending.rows) {
    try {
      const group = validatedGroup(row, input)
      const events = validatedEvents(row.projected_events_json!, group, input)
      await replayChatRuntimeActivityEvents(trx, events, group.context)
      await replayDeferredBrokerProgress(trx, {
        tenantId: input.tenantId, runId: row.run_id, events: group.context.brokerEvents ?? [],
      })
      await writeWorking({ tenantId: input.tenantId, sessionId: input.sessionId,
        runId: row.run_id, events: group.context.workingEvents ?? [] })
      // Acquire Broker-session merge locks only at the tail, never across slow Activity replay.
      for (const mutation of group.context.brokerSessionUpdates ?? []) {
        await applyDeferredToolBrokerSessionMutation(trx, mutation)
      }
      await sql`UPDATE public.chat_runtime_bookkeeping_outbox
        SET state = 'delivered', delivered_at = now(), last_error_code = NULL
        WHERE id = ${row.id}::uuid AND tenant_id = ${input.tenantId}::uuid
          AND session_id = ${input.sessionId}::uuid AND state <> 'delivered'`.execute(trx)
    } catch (cause) {
      throw retainedProjectionError(row.id, cause)
    }
  }
  return pending.rows.length
}

/** Existing reply-finally/reentry callers own scheduling; there is no second queue or timer. */
export async function drainChatRuntimeBookkeeping(input: DrainInput & {
  db: Kysely<Database>
}): Promise<number> {
  assertTenant(input.tenantId)
  return independentScope(async () => {
    try {
      const projected = await input.db.transaction().execute(trx => drainChatRuntimeBookkeepingInTransaction(trx, input))
      // Commit above releases all session/sequence locks before activity work starts below.
      if (input.projectionOnly) return projected
      return await input.db.transaction().execute(trx => deliverChatRuntimeBookkeepingInTransaction(trx, input))
    } catch (error) {
      console.error('[Chat bookkeeping] Projection failed; durable group retained', {
        code: 'RUNTIME_BOOKKEEPING_PROJECTION_FAILED',
      })
      const outboxId = (error as { outboxId?: unknown } | null)?.outboxId
      if (typeof outboxId === 'string') {
        try {
          await sql`UPDATE public.chat_runtime_bookkeeping_outbox
            SET state = 'error', last_error_code = 'RUNTIME_BOOKKEEPING_PROJECTION_FAILED'
            WHERE id = ${outboxId}::uuid AND tenant_id = ${input.tenantId}::uuid
              AND session_id = ${input.sessionId}::uuid AND state <> 'delivered'`.execute(input.db)
        } catch (recordError) {
          throw new AggregateError([error, recordError], 'RUNTIME_BOOKKEEPING_ERROR_RECORD_FAILED')
        }
      }
      throw error
    }
  })
}

/** Exact-tenant, complete restart sweep; caller supplies the already-authorized tenant context. */
export async function recoverChatRuntimeBookkeepingForTenant(input: {
  db: Kysely<Database>
  tenantId: string
  materialize: ChatRuntimeBookkeepingMaterializer
}): Promise<{ sessions: number; groups: number; errors: number }> {
  assertTenant(input.tenantId)
  const pending: {rows: Awaited<ReturnType<typeof listRecoverableBookkeepingSessionsPage>>['rows']} = { rows: [] }
  let sessionAfter: string | null = null
  do {
    const page = await listRecoverableBookkeepingSessionsPage(agentSessionScope(input.tenantId, input.db), sessionAfter)
    pending.rows.push(...page.rows)
    sessionAfter = page.next
  } while (sessionAfter)
  let groups = 0, errors = 0
  for (const row of pending.rows) {
    try { groups += await drainChatRuntimeBookkeeping({ ...input, sessionId: row.session_id, recoveryOnly: true }) }
    catch { errors += 1 }
  }
  return { sessions: pending.rows.length, groups, errors }
}
