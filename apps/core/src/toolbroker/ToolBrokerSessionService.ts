import * as agentSessionRepository from '../db/repositories/agentSession'
import { createHash, randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { getDatabase } from '../config/database'
import { redactSensitiveForLog } from '../services/logging/SensitiveLogRedaction'

export type ToolBrokerSessionStatus =
  | 'active'
  | 'idle'
  | 'compacted'
  | 'closed'
  | 'expired'
  | 'cancelled'
  | 'failed'

const REUSABLE_STATUSES: ToolBrokerSessionStatus[] = ['active', 'idle', 'compacted']
/**
 * The same set as `REUSABLE_STATUSES`, exported for callers that must reason about whether a
 * session can still accept a run — everything outside it is absorbing.
 */
export const REUSABLE_SESSION_STATUSES: ReadonlySet<string> = new Set(REUSABLE_STATUSES)
const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000
export const MAX_TOOL_BROKER_SESSION_JSON_BYTES = 64 * 1024
const MAX_CAPABILITY_REFS_BYTES = 12 * 1024
const MAX_STATE_BYTES = 20 * 1024
const MAX_SUMMARY_BYTES = 10 * 1024
const MAX_SOURCE_REFS_BYTES = 18 * 1024
const MAX_SESSION_EVENT_BYTES = 12 * 1024

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value ?? null)}::jsonb`
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringValues(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
}

function capabilityReferenceKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((entry) => {
      const candidate = asRecord(entry)
      const id = typeof candidate.id === 'string' ? candidate.id : ''
      const version = typeof candidate.version === 'string' ? candidate.version : ''
      const provider = typeof candidate.provider === 'string' ? candidate.provider : ''
      const connectionId =
        typeof candidate.connection_id === 'string' ? candidate.connection_id : ''
      return id && version && provider ? `${id}|${version}|${provider}|${connectionId}` : ''
    })
    .filter(Boolean)
    .sort()
}

function sameCapabilityReferences(left: unknown, right: unknown): boolean {
  const leftKeys = capabilityReferenceKeys(left)
  const rightKeys = capabilityReferenceKeys(right)
  return (
    leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index])
  )
}

export function toolBrokerSessionCandidateMatches(input: {
  candidate: Record<string, any>
  agentSessionId?: string | null
  agentSessionRunId?: string
  requestedBy?: string
  capabilityGraphSnapshotId?: string | null
  capabilityRefs?: Array<Record<string, unknown>>
}): boolean {
  // A Task read belongs to one human on one exact live run, not merely its long-lived Task session.
  if (input.agentSessionRunId !== undefined || input.requestedBy !== undefined) {
    const scope = asRecord(asRecord(input.candidate.state_json).read_run_scope)
    if (!input.agentSessionRunId || !input.agentSessionId || !input.requestedBy ||
        input.candidate.agent_session_id !== input.agentSessionId ||
        scope.agent_session_run_id !== input.agentSessionRunId || scope.requested_by !== input.requestedBy) return false
  }
  if (
    input.agentSessionId &&
    input.candidate.agent_session_id &&
    input.candidate.agent_session_id !== input.agentSessionId
  ) {
    return false
  }
  if (
    input.capabilityGraphSnapshotId &&
    input.candidate.capability_graph_snapshot_id !== input.capabilityGraphSnapshotId
  ) {
    return false
  }
  if (
    input.capabilityRefs &&
    !sameCapabilityReferences(input.candidate.capability_refs_json, input.capabilityRefs)
  ) {
    return false
  }
  return true
}

function mergeReferenceArrays(
  existing: Array<Record<string, unknown>> | unknown,
  incoming: Array<Record<string, unknown>> | undefined
): Array<Record<string, unknown>> {
  const candidates = [
    ...(Array.isArray(existing) ? existing : []),
    ...(Array.isArray(incoming) ? incoming : []),
  ].filter(
    (entry): entry is Record<string, unknown> =>
      Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry)
  )
  const keyed = new Map<string, Record<string, unknown>>()
  for (const entry of candidates) {
    const stableRef = [
      entry.ref,
      entry.record_ref,
      entry.source_ref,
      entry.object_ref,
      entry.entity_id,
      entry.id,
    ].find((value): value is string => typeof value === 'string' && value.length > 0)
    const namespace = [entry.provider, entry.kind, entry.entity_type]
      .filter((value): value is string => typeof value === 'string' && value.length > 0)
      .join('|')
    const key = stableRef ? `${namespace}|${stableRef}` : JSON.stringify(entry)
    keyed.delete(key)
    keyed.set(key, entry)
  }
  return [...keyed.values()].slice(-100)
}

function boundedJsonObject(
  value: Record<string, unknown> | undefined,
  maxBytes: number
): Record<string, unknown> {
  const candidate = value ?? {}
  const serialized = JSON.stringify(candidate)
  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) return candidate
  return {
    truncated: true,
    byte_limit: maxBytes,
    keys: Object.keys(candidate).slice(0, 64),
  }
}

function boundedJsonArray(
  value: Array<Record<string, unknown>> | undefined,
  maxBytes: number
): Array<Record<string, unknown>> {
  const candidate = value ?? []
  const output: Array<Record<string, unknown>> = []
  for (const item of candidate.slice(-100)) {
    const bounded = boundedJsonObject(item, Math.max(1_024, Math.floor(maxBytes / 2)))
    const next = [...output, bounded]
    if (Buffer.byteLength(JSON.stringify(next), 'utf8') > maxBytes) break
    output.push(bounded)
  }
  return output
}

export function toolBrokerSessionJsonBytes(value: {
  capabilityRefs: unknown
  state: unknown
  summary: unknown
  sourceRefs: unknown
}): number {
  return Buffer.byteLength(
    JSON.stringify({
      capability_refs_json: value.capabilityRefs,
      state_json: value.state,
      summary_json: value.summary,
      source_refs_json: value.sourceRefs,
    }),
    'utf8'
  )
}

export function buildBoundedToolBrokerSessionJson(input: {
  capabilityRefs?: Array<Record<string, unknown>>
  state?: Record<string, unknown>
  summary?: Record<string, unknown>
  sourceRefs?: Array<Record<string, unknown>>
}) {
  const safeCapabilityRefs = redactSensitiveForLog(input.capabilityRefs) as
    | Array<Record<string, unknown>>
    | undefined
  const safeState = redactSensitiveForLog(input.state) as Record<string, unknown> | undefined
  const safeSummary = redactSensitiveForLog(input.summary) as Record<string, unknown> | undefined
  const safeSourceRefs = redactSensitiveForLog(input.sourceRefs) as
    | Array<Record<string, unknown>>
    | undefined
  const payload = {
    capabilityRefs: boundedJsonArray(safeCapabilityRefs, MAX_CAPABILITY_REFS_BYTES),
    state: boundedJsonObject(safeState, MAX_STATE_BYTES),
    summary: boundedJsonObject(safeSummary, MAX_SUMMARY_BYTES),
    sourceRefs: boundedJsonArray(safeSourceRefs, MAX_SOURCE_REFS_BYTES),
  }
  if (toolBrokerSessionJsonBytes(payload) > MAX_TOOL_BROKER_SESSION_JSON_BYTES) {
    throw new Error('Tool Broker session JSON exceeded its absolute persistence budget.')
  }
  return payload
}

export interface StartOrReuseToolBrokerSessionInput {
  tenantId: string
  /** Internal Task-read binding. Never sourced from a tool schema or user-provided state. */
  agentSessionRunId?: string
  requestedBy?: string
  agentSessionId?: string | null
  chatThreadId?: string | null
  originChatTurnId?: string | null
  capabilityGraphSnapshotId?: string | null
  goal: string
  capabilityRefs?: Array<Record<string, unknown>>
  state?: Record<string, unknown>
  summary?: Record<string, unknown>
  sourceRefs?: Array<Record<string, unknown>>
  excludedAgentSessionRunIds?: Set<string>
  ttlMs?: number
}

export interface AppendToolBrokerSessionEventInput {
  tenantId: string
  sessionId: string
  eventType: string
  brokerRunId?: string | null
  agentSessionRunId?: string | null
  safePayload?: Record<string, unknown>
}

export interface AttachToolBrokerSessionInput {
  tenantId: string
  sessionId: string
  brokerRunId: string
  agentSessionRunId?: string | null
  summary?: Record<string, unknown>
  sourceRefs?: Array<Record<string, unknown>>
  recordRefs?: string[]
  capabilityRefs?: Array<Record<string, unknown>>
  statePatch?: Record<string, unknown>
  eventType?: 'broker.read.completed' | 'broker.read.failed' | 'broker.read.attached'
}

/** Server-owned semantic input, never a stale prepared row or a model-provided authority. */
export interface DeferredToolBrokerSessionMutation extends Omit<AttachToolBrokerSessionInput, 'agentSessionRunId'> {
  kind: 'active' | 'attach'
  eventId: string
  agentSessionRunId: string
  occurredAt: string
}

export interface DeferredToolBrokerSessionBookkeeping {
  append(intent: DeferredToolBrokerSessionMutation): void
  pending(tenantId: string, sessionId: string, agentSessionRunId: string): readonly DeferredToolBrokerSessionMutation[]
  /** Bindings must survive restart before a successful read checkpoint can publish its refs. */
  beforeResult(): Promise<void>
}

function attachedSessionJson(current: Record<string, any>, input: AttachToolBrokerSessionInput,
  preserveCurrent = false) {
  const existingState = asRecord(current.state_json)
  const incomingState = input.statePatch ?? {}
  const mergeMap = (key: string) => preserveCurrent
    ? { ...asRecord(incomingState[key]), ...asRecord(existingState[key]) }
    : { ...asRecord(existingState[key]), ...asRecord(incomingState[key]) }
  const bindings = mergeMap('record_source_bindings')
  const sources = mergeMap('record_sources')
  return buildBoundedToolBrokerSessionJson({
    capabilityRefs: preserveCurrent ? current.capability_refs_json
      : input.capabilityRefs ?? current.capability_refs_json,
    state: {
      ...(preserveCurrent ? incomingState : existingState),
      ...(preserveCurrent ? existingState : incomingState),
      record_refs: Array.from(new Set([
        ...stringValues(existingState.record_refs), ...(input.recordRefs ?? []).filter(Boolean),
      ])).slice(0, 100),
      ...(Object.keys(bindings).length ? { record_source_bindings: bindings } : {}),
      ...(Object.keys(sources).length ? { record_sources: sources } : {}),
    },
    summary: preserveCurrent ? asRecord(current.summary_json) : input.summary,
    sourceRefs: preserveCurrent
      ? mergeReferenceArrays(input.sourceRefs, current.source_refs_json)
      : mergeReferenceArrays(current.source_refs_json, input.sourceRefs),
  })
}

function validateDeferredSessionMutation(intent: DeferredToolBrokerSessionMutation): void {
  if (!['active', 'attach'].includes(intent.kind) ||
      [intent.tenantId, intent.sessionId, intent.brokerRunId, intent.agentSessionRunId, intent.eventId]
        .some(value => typeof value !== 'string' || !value.trim()) ||
      !Number.isFinite(new Date(intent.occurredAt).getTime())) {
    throw new Error('Invalid deferred Tool Broker session mutation.')
  }
}

function deferredSessionEvent(intent: DeferredToolBrokerSessionMutation) {
  const payload = intent.kind === 'active' ? {} : boundedJsonObject(intent.summary, MAX_SESSION_EVENT_BYTES)
  return { id: intent.eventId, tenant_id: intent.tenantId, session_id: intent.sessionId,
    broker_run_id: intent.brokerRunId, agent_session_run_id: intent.agentSessionRunId,
    event_type: intent.kind === 'active' ? 'broker.run.started' : intent.eventType ?? 'broker.read.completed',
    safe_payload_json: { ...payload, deferred_session_intent_sha256: deferredToolBrokerSessionMutationDigest(intent) },
    created_at: new Date(intent.occurredAt) }
}

function stableSessionMutationJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableSessionMutationJson).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableSessionMutationJson(entry)}`).join(',')}}`
  return JSON.stringify(value) ?? 'null'
}

/** JSONB reorders object keys; enqueue retry and session replay use the same semantic identity. */
export function deferredToolBrokerSessionMutationDigest(intent: DeferredToolBrokerSessionMutation): string {
  return createHash('sha256').update(stableSessionMutationJson(intent)).digest('hex')
}

async function deferredSessionRow(db: Kysely<any>, intent: Pick<DeferredToolBrokerSessionMutation,
  'tenantId' | 'sessionId' | 'brokerRunId' | 'agentSessionRunId'>, lock = false) {
  return agentSessionRepository.getBrokerDeferredSessionRow({ tenantId: intent.tenantId, ...( db.isTransaction ? { trx: db as never } : {}) }, intent, lock)
}

/** Apply within the existing C4 replay/ACK transaction. Event dedupe also gates the state merge. */
export async function applyDeferredToolBrokerSessionMutation(
  db: Kysely<any>, intent: DeferredToolBrokerSessionMutation
): Promise<void> {
  if (!db.isTransaction) throw new Error('Deferred Tool Broker session replay requires its caller transaction.')
  validateDeferredSessionMutation(intent)
  const current = await deferredSessionRow(db, intent, true)
  if (!current) throw new Error('Deferred Tool Broker session lineage is unavailable.')
  const event = deferredSessionEvent(intent)
  const existing = await db.selectFrom('tool_broker_session_event').selectAll()
    .where('tenant_id', '=', intent.tenantId).where('id', '=', intent.eventId).executeTakeFirst()
  if (existing) {
    if (existing.session_id !== event.session_id || existing.broker_run_id !== event.broker_run_id ||
        existing.agent_session_run_id !== event.agent_session_run_id || existing.event_type !== event.event_type ||
        new Date(existing.created_at).getTime() !== event.created_at.getTime() ||
        stableSessionMutationJson(existing.safe_payload_json) !== stableSessionMutationJson(event.safe_payload_json)) {
      throw new Error('Deferred Tool Broker session event identity conflict.')
    }
    return
  }
  // A next turn can already have reused this Broker session before it creates its first Broker
  // run, so last_broker_run_id alone is not a sufficient freshness fence. The canonical agent
  // session run clock covers that window while this Broker session row remains locked.
  const newerTurn = Boolean(await agentSessionRepository.getBrokerNewerSessionRun({ tenantId: intent.tenantId, ...( db.isTransaction ? { trx: db as never } : {}) }, current.agent_session_id, intent.agentSessionRunId, current.deferred_agent_run_started_at))
  const reusable = REUSABLE_SESSION_STATUSES.has(current.status)
  const preserveCurrent = newerTurn || !reusable
  const payload = intent.kind === 'attach' ? attachedSessionJson(current, intent, preserveCurrent) : null
  await db.insertInto('tool_broker_session_event').values({ ...event,
    safe_payload_json: jsonb(event.safe_payload_json) }).execute()
  if (!payload && preserveCurrent) return
  await db.updateTable('tool_broker_session').set({
    ...(payload ? { state_json: jsonb(payload.state), capability_refs_json: jsonb(payload.capabilityRefs),
      summary_json: jsonb(payload.summary), source_refs_json: jsonb(payload.sourceRefs) } : {}),
    ...(!preserveCurrent ? { status: intent.kind === 'active' ? 'active' : 'idle',
      last_broker_run_id: intent.brokerRunId,
      ...(intent.kind === 'active' ? { closed_at: null } : {}),
      expires_at: new Date(new Date(intent.occurredAt).getTime() + DEFAULT_SESSION_TTL_MS),
    } : {}),
  }).where('tenant_id', '=', intent.tenantId).where('id', '=', intent.sessionId).execute()
}

export class ToolBrokerSessionService {
  constructor(private readonly db: Kysely<any> = getDatabase() as any) {}

  async expireDue(tenantId: string, now = new Date()): Promise<number> {
    const result = await (this.db as any)
      .updateTable('tool_broker_session')
      .set({
        status: 'expired',
        closed_at: now,
        updated_at: now,
      })
      .where('tenant_id', '=', tenantId)
      .where('status', 'in', REUSABLE_STATUSES)
      .where('expires_at', '<=', now)
      .executeTakeFirst()
    return Number(result?.numUpdatedRows ?? 0)
  }

  async findReusable(input: {
    tenantId: string
    agentSessionId?: string | null
    agentSessionRunId?: string
    requestedBy?: string
    chatThreadId?: string | null
    originChatTurnId?: string | null
    capabilityGraphSnapshotId?: string | null
    capabilityRefs?: Array<Record<string, unknown>>
    excludedAgentSessionRunIds?: Set<string>
  }) {
    await this.expireDue(input.tenantId)
    let query = (this.db as any)
      .selectFrom('tool_broker_session')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('status', 'in', REUSABLE_STATUSES)
      .where('expires_at', '>', new Date())
      .orderBy('updated_at', 'desc')
      .limit(12)
    query = input.chatThreadId
      ? query.where('chat_thread_id', '=', input.chatThreadId)
      : query.where('chat_thread_id', 'is', null)
    if (input.agentSessionRunId) query = query.where('agent_session_id', '=', input.agentSessionId!)
    const candidates = await query.execute()

    const matching = candidates.filter((candidate) =>
      toolBrokerSessionCandidateMatches({ candidate, ...input }))
    const excludedRunIds = input.excludedAgentSessionRunIds
    const brokerRunIds = excludedRunIds?.size
      ? [...new Set(matching.map((candidate) => candidate.last_broker_run_id).filter(Boolean))]
      : []
    const sessionRunIdByBrokerRunId = new Map<string, string>()
    if (brokerRunIds.length > 0) {
      const brokerRuns = await (this.db as any)
        .selectFrom('tool_broker_run')
        .select(['id', 'agent_session_run_id'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', 'in', brokerRunIds)
        .execute()
      for (const brokerRun of brokerRuns) {
        if (brokerRun.agent_session_run_id) {
          sessionRunIdByBrokerRunId.set(brokerRun.id, brokerRun.agent_session_run_id)
        }
      }
    }
    for (const candidate of matching) {
      if (candidate.last_broker_run_id && excludedRunIds?.size) {
        const sessionRunId = sessionRunIdByBrokerRunId.get(candidate.last_broker_run_id)
        if (sessionRunId && excludedRunIds.has(sessionRunId)) continue
      }
      return candidate
    }

    return undefined
  }

  async startOrReuse(input: StartOrReuseToolBrokerSessionInput) {
    const runBound = input.agentSessionRunId !== undefined || input.requestedBy !== undefined
    if (runBound && (!input.agentSessionRunId || !input.requestedBy || !input.agentSessionId)) {
      throw new Error('Tool Broker Task reads require an exact session, run and human principal.')
    }
    const state = runBound ? { ...input.state, read_run_scope: {
      agent_session_run_id: input.agentSessionRunId, requested_by: input.requestedBy,
    } } : input.state
    const now = new Date()
    const goal = input.goal.trim().slice(0, 1200)
    if (!goal) throw new Error('Tool Broker session goal is required.')

    const existing = await this.findReusable(input)
    const expiresAt = new Date(now.getTime() + (input.ttlMs ?? DEFAULT_SESSION_TTL_MS))
    if (existing) {
      const existingState = asRecord(existing.state_json)
      const incomingState = state ?? {}
      const recordRefs = Array.from(
        new Set([
          ...stringValues(existingState.record_refs),
          ...stringValues(incomingState.record_refs),
        ])
      ).slice(0, 100)
      const boundedPayload = buildBoundedToolBrokerSessionJson({
        capabilityRefs:
          input.capabilityRefs ??
          (Array.isArray(existing.capability_refs_json) ? existing.capability_refs_json : []),
        state: { ...existingState, ...incomingState, record_refs: recordRefs },
        summary: input.summary,
        sourceRefs: mergeReferenceArrays(existing.source_refs_json, input.sourceRefs),
      })
      const updated = await (this.db as any)
        .updateTable('tool_broker_session')
        .set({
          status: 'active',
          agent_session_id: input.agentSessionId ?? existing.agent_session_id,
          origin_chat_turn_id: input.originChatTurnId ?? existing.origin_chat_turn_id,
          goal,
          capability_refs_json: jsonb(boundedPayload.capabilityRefs),
          state_json: jsonb(boundedPayload.state),
          summary_json: jsonb(boundedPayload.summary),
          source_refs_json: jsonb(boundedPayload.sourceRefs),
          expires_at: expiresAt,
          closed_at: null,
          updated_at: now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', existing.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      await this.appendEvent({
        tenantId: input.tenantId,
        sessionId: updated.id,
        eventType: 'session.reused',
        safePayload: {
          goal,
          capability_graph_snapshot_id: input.capabilityGraphSnapshotId ?? null,
        },
      })
      return { session: updated, reused: true }
    }

    const boundedPayload = buildBoundedToolBrokerSessionJson({
      capabilityRefs: input.capabilityRefs,
      state,
      summary: input.summary,
      sourceRefs: input.sourceRefs,
    })
    const created = await (this.db as any)
      .insertInto('tool_broker_session')
      .values({
        id: randomUUID(),
        tenant_id: input.tenantId,
        agent_session_id: input.agentSessionId ?? null,
        chat_thread_id: input.chatThreadId ?? null,
        origin_chat_turn_id: input.originChatTurnId ?? null,
        capability_graph_snapshot_id: input.capabilityGraphSnapshotId ?? null,
        status: 'active',
        goal,
        capability_refs_json: jsonb(boundedPayload.capabilityRefs),
        state_json: jsonb(boundedPayload.state),
        summary_json: jsonb(boundedPayload.summary),
        source_refs_json: jsonb(boundedPayload.sourceRefs),
        last_broker_run_id: null,
        expires_at: expiresAt,
        closed_at: null,
        created_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow()
    await this.appendEvent({
      tenantId: input.tenantId,
      sessionId: created.id,
      eventType: 'session.started',
      safePayload: { goal, capability_graph_snapshot_id: input.capabilityGraphSnapshotId ?? null },
    })
    return { session: created, reused: false }
  }

  private eventValues(input: AppendToolBrokerSessionEventInput) {
    return {
      id: randomUUID(),
      tenant_id: input.tenantId,
      session_id: input.sessionId,
      broker_run_id: input.brokerRunId ?? null,
      agent_session_run_id: input.agentSessionRunId ?? null,
      event_type: input.eventType.slice(0, 160),
      safe_payload_json: jsonb(
        boundedJsonObject(
          redactSensitiveForLog(input.safePayload) as Record<string, unknown> | undefined,
          MAX_SESSION_EVENT_BYTES
        )
      ),
      created_at: new Date(),
    }
  }

  async appendEvent(input: AppendToolBrokerSessionEventInput) {
    return (this.db as any)
      .insertInto('tool_broker_session_event')
      .values(this.eventValues(input))
      .returningAll()
      .executeTakeFirstOrThrow()
  }

  async markBrokerRunActive(input: {
    tenantId: string
    sessionId: string
    brokerRunId: string
    agentSessionRunId?: string | null
  }) {
    const now = new Date()
    const event = this.eventValues({
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      brokerRunId: input.brokerRunId,
      agentSessionRunId: input.agentSessionRunId ?? null,
      eventType: 'broker.run.started',
    })
    // The event is gated by UPDATE RETURNING: no matching session means no event.
    // PostgreSQL executes both writes atomically before this single statement returns.
    const updated = await (this.db as any)
      .with('updated_session', (db: any) => db
        .updateTable('tool_broker_session')
        .set({
          status: 'active',
          last_broker_run_id: input.brokerRunId,
          expires_at: new Date(now.getTime() + DEFAULT_SESSION_TTL_MS),
          closed_at: null,
          updated_at: now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.sessionId)
        .where('status', 'in', REUSABLE_STATUSES)
        .returningAll())
      .with('session_event', (db: any) => db
        .insertInto('tool_broker_session_event')
        .columns(Object.keys(event))
        .expression(db.selectFrom('updated_session')
          .select(Object.entries(event).map(([column, value]) => sql`${value}`.as(column)))))
      .selectFrom('updated_session')
      .selectAll()
      .executeTakeFirst()
    if (!updated) throw new Error('Tool Broker session is unavailable for this run.')
    return updated
  }

  async attachBrokerRun(input: AttachToolBrokerSessionInput) {
    // These two scoped queries use only this executor. Keep one tenant-context checkout
    // through the local JSON merge; a caller transaction retains its original snapshot.
    const now = new Date()
    const attach = async (db: Kysely<any>) => {
      const current = await (db as any)
        .selectFrom('tool_broker_session')
        .select(['state_json', 'capability_refs_json', 'source_refs_json'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.sessionId)
        .executeTakeFirst()
      if (!current) throw new Error('Tool Broker session not found.')
      const boundedPayload = attachedSessionJson(current, input)
      const event = this.eventValues({
        tenantId: input.tenantId,
        sessionId: input.sessionId,
        brokerRunId: input.brokerRunId,
        agentSessionRunId: input.agentSessionRunId ?? null,
        eventType: input.eventType ?? 'broker.read.completed',
        safePayload: boundedJsonObject(input.summary, MAX_SESSION_EVENT_BYTES),
      })
      // The event is gated by UPDATE RETURNING: no matching session means no event.
      // PostgreSQL executes both writes atomically before this single statement returns.
      const updated = await (db as any)
        .with('updated_session', (db: any) => db
          .updateTable('tool_broker_session')
          .set({
            status: 'idle',
            last_broker_run_id: input.brokerRunId,
            capability_refs_json: jsonb(boundedPayload.capabilityRefs),
            state_json: jsonb(boundedPayload.state),
            summary_json: jsonb(boundedPayload.summary),
            source_refs_json: jsonb(boundedPayload.sourceRefs),
            expires_at: new Date(now.getTime() + DEFAULT_SESSION_TTL_MS),
            updated_at: now,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.sessionId)
          .returningAll())
        .with('session_event', (db: any) => db
          .insertInto('tool_broker_session_event')
          .columns(Object.keys(event))
          .expression(db.selectFrom('updated_session')
            .select(Object.entries(event).map(([column, value]) => sql`${value}`.as(column)))))
        .selectFrom('updated_session')
        .selectAll()
        .executeTakeFirst()
      if (!updated) throw new Error('Tool Broker session not found.')
      return updated
    }
    return this.db.isTransaction ? attach(this.db) : this.db.connection().execute(attach)
  }

  async close(input: {
    tenantId: string
    sessionId: string
    status?: Extract<ToolBrokerSessionStatus, 'closed' | 'cancelled' | 'failed'>
    safePayload?: Record<string, unknown>
  }) {
    const now = new Date()
    const status = input.status ?? 'closed'
    const existing = await (this.db as any)
      .selectFrom('tool_broker_session')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.sessionId)
      .executeTakeFirst()
    if (!existing || !REUSABLE_STATUSES.includes(existing.status as ToolBrokerSessionStatus)) {
      return existing ?? null
    }
    const updated = await (this.db as any)
      .updateTable('tool_broker_session')
      .set({ status, closed_at: now, updated_at: now })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.sessionId)
      .returningAll()
      .executeTakeFirst()
    if (!updated) return null
    await this.appendEvent({
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      eventType: `session.${status}`,
      safePayload: input.safePayload,
    })
    return updated
  }

  /**
   * The session's current status, or null when no such row exists. These are different
   * diagnoses — a missing row is a wiring fault, a terminal row is a lifecycle fault — and
   * `markBrokerRunActive`'s single "unavailable" throw cannot tell them apart.
   */
  async getStatus(tenantId: string, sessionId: string): Promise<ToolBrokerSessionStatus | null> {
    const row = await (this.db as any)
      .selectFrom('tool_broker_session')
      .select(['status'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .executeTakeFirst()
    return (row?.status as ToolBrokerSessionStatus | undefined) ?? null
  }

  async getRecordBindingState(
    tenantId: string,
    sessionId: string
  ): Promise<Record<string, unknown> | null> {
    const row = await (this.db as any)
      .selectFrom('tool_broker_session')
      .select(['state_json'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .executeTakeFirst()
    return row ? asRecord(row.state_json) : null
  }

  async listEvents(tenantId: string, sessionId: string) {
    return (this.db as any)
      .selectFrom('tool_broker_session_event')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .orderBy('sequence', 'asc')
      .execute()
  }
}

export const toolBrokerSessionService = new ToolBrokerSessionService()
