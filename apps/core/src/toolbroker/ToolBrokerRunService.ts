import * as agentSessionRepository from '../db/repositories/agentSession'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { executeReadOnlyDatabaseQuery, executeReadOnlyReservedDatabaseQuery } from '../config/database-query-access'
import type {
  InternalToolBrokerResultPrincipal,
  InternalToolBrokerResultRead,
  PersistedInternalToolBrokerResult,
} from '../services/AssetService'
import { redactSensitiveText } from '../services/logging/SensitiveLogRedaction'
import { databaseJson } from '../utils/textCut'
import {
  enforceToolBrokerPersistenceBudget,
  serializeToolBrokerPersistenceValue,
  TOOL_BROKER_PERSISTENCE_PARTIAL_SCHEMA,
  TOOL_BROKER_RESULT_BACKING_REFERENCE_SCHEMA,
  TOOL_BROKER_RESULT_RETENTION_MS,
  TOOL_BROKER_RESULT_RETENTION_POLICY,
  TOOL_BROKER_PROGRESS_EVENT_MAX_BYTES,
  TOOL_BROKER_RUN_METADATA_MAX_BYTES,
  TOOL_BROKER_RUN_RESULT_MAX_BYTES,
} from './ToolBrokerPersistenceBudget'
import {
  TOOL_BROKER_REPLAY_ARTIFACT_SCHEMA,
  hashToolBrokerNormalizedResult,
  hashToolBrokerReplayInput,
  type ToolBrokerReplayArtifactV1,
} from './replay/HistoricalReplayContracts'
import { canonicalJson, hashCapabilityGraphValue } from './capabilities/CapabilityGraphContracts'
import { ToolBrokerHistoricalReplayService } from './replay/ToolBrokerHistoricalReplayService'
import type { ToolBrokerHistoricalReplayReportV1 } from './replay/HistoricalReplayContracts'
import { normalizeToolBrokerErrorForPersistence, ToolBrokerError } from './errors/ToolBrokerError'
import type { ToolBrokerSourceSetAuthorization } from './ToolBrokerStoredSourceAuthorization'

export type ToolBrokerRunStatus =
  | 'created'
  | 'planning'
  | 'executing'
  | 'waiting_for_provider'
  | 'paginating'
  | 'partial'
  | 'completed'
  | 'failed'
  | 'cancel_requested'
  | 'cancelled'
  | 'timed_out'

export type ToolBrokerCancellationRow = Selectable<Database['tool_broker_run']>

export type ToolBrokerEventCategory = 'liveness' | 'semantic_progress' | 'diagnostic' | 'terminal'

export interface ToolBrokerReplayReadiness {
  exact_replay: 'available' | 'unavailable'
  code: ToolBrokerHistoricalReplayReportV1['code']
  message: string
  replay_mode: 'historical_normalization' | null
  capability_graph_snapshot: {
    id: string
    schema_version: string
    graph_hash: string
    manifest_hash: string
  } | null
  normalized_schema_version: string
  adapter: {
    key: string | null
    version: string | null
  }
  report: ToolBrokerHistoricalReplayReportV1
}

/**
 * The release-provenance columns of the `agent_session_run` row a broker run belongs to.
 *
 * Exposed so a caller that has already read that row can hand it over instead of making this
 * service read the same row again. See `CreateToolBrokerRunInput.agentRunProvenance`.
 */
export interface ToolBrokerAgentRunProvenance {
  ingress_environment: string | null
  ingress_release_sha: string | null
  last_worker_environment: string | null
  last_worker_release_sha: string | null
}

export type ToolBrokerServerRunLineage = {
  kind: 'agent_session_run' | 'workplanner_run' | 'evaluation_run'
  runId: string
}

const TOOL_BROKER_SERVER_RUN_LINEAGE_SCHEMA = 'sara.toolbroker.server-run-lineage.v1'
export const TOOL_BROKER_SOURCE_AUTHORIZATION_SCHEMA = 'sara.toolbroker.source-authorization.v1'

export type ToolBrokerStoredSourceAuthorization =
  | ToolBrokerSourceSetAuthorization
  | Readonly<{
      schema: typeof TOOL_BROKER_SOURCE_AUTHORIZATION_SCHEMA
      kind: string
      [key: string]: unknown
    }>

export function resolveToolBrokerServerRunLineage(
  input: Pick<CreateToolBrokerRunInput, 'serverRunLineage' | 'agentSessionRunId'>
): ToolBrokerServerRunLineage | null {
  const explicit = input.serverRunLineage ?? null
  if (explicit) {
    if (!explicit.runId.trim()) throw new Error('Server run lineage requires a run id.')
    if (
      explicit.kind === 'agent_session_run' &&
      input.agentSessionRunId &&
      explicit.runId !== input.agentSessionRunId
    ) {
      throw new Error('Agent server run lineage does not match agentSessionRunId.')
    }
    return explicit
  }
  return input.agentSessionRunId
    ? { kind: 'agent_session_run', runId: input.agentSessionRunId }
    : null
}

function storedServerRunLineage(value: unknown): ToolBrokerServerRunLineage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const snapshot = value as Record<string, unknown>
  const lineage = snapshot.server_run_lineage
  if (!lineage || typeof lineage !== 'object' || Array.isArray(lineage)) return null
  const record = lineage as Record<string, unknown>
  if (
    record.schema !== TOOL_BROKER_SERVER_RUN_LINEAGE_SCHEMA ||
    (record.kind !== 'agent_session_run' &&
      record.kind !== 'workplanner_run' &&
      record.kind !== 'evaluation_run') ||
    typeof record.run_id !== 'string' ||
    !record.run_id
  ) {
    return null
  }
  return { kind: record.kind, runId: record.run_id }
}

function storedSourceAuthorization(value: unknown): ToolBrokerStoredSourceAuthorization | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const descriptor = (value as Record<string, unknown>).source_authorization
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) return null
  const record = descriptor as Record<string, unknown>
  if (
    record.schema !== TOOL_BROKER_SOURCE_AUTHORIZATION_SCHEMA ||
    typeof record.kind !== 'string' ||
    !record.kind.trim()
  ) {
    return null
  }
  if (record.kind === 'source_set') {
    const emailScopes = record.email_scopes
    const connectorTargets = record.connector_targets
    if (!Array.isArray(emailScopes) || !Array.isArray(connectorTargets)) return null
    const entries = [...emailScopes, ...connectorTargets]
    if (
      entries.length === 0 ||
      entries.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry))
    ) {
      return null
    }
    for (const group of [emailScopes, connectorTargets]) {
      const keys = group.map(canonicalJson)
      const sortedKeys = [...keys].sort()
      if (
        new Set(keys).size !== keys.length ||
        keys.some((key, index) => key !== sortedKeys[index])
      ) {
        return null
      }
    }
  }
  return record as ToolBrokerStoredSourceAuthorization
}

/** The only caller-visible projection of an execution snapshot; source authority stays server-side. */
export function publicToolBrokerExecutionSnapshot(snapshot: unknown): Record<string, unknown> {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return {}
  const visible = { ...(snapshot as Record<string, unknown>) }
  delete visible.source_authorization
  delete visible.child_binding
  return visible
}

function serverRunLineageMatches(
  stored: ToolBrokerServerRunLineage | null,
  expected: ToolBrokerServerRunLineage | null | undefined
): boolean {
  return Boolean(
    stored && expected && stored.kind === expected.kind && stored.runId === expected.runId
  )
}

export interface CreateToolBrokerRunInput {
  tenantId: string
  requestedBy?: string | null
  agentSessionId?: string | null
  agentSessionRunId?: string | null
  /** Server-owned continuation identity. Never derive this from a client or idempotency key. */
  serverRunLineage?: ToolBrokerServerRunLineage | null
  toolBrokerSessionId?: string | null
  idempotencyKey: string
  surface: 'chat' | 'task' | 'chore' | 'api' | 'worker'
  capabilityId: string
  capabilityVersion: string
  adapterKey?: string | null
  adapterVersion?: string | null
  normalizedSchemaVersion: string
  capabilityGraphSnapshotId?: string | null
  executionSnapshot?: Record<string, unknown>
  retries?: Array<Record<string, unknown>>
  fallbacks?: Array<Record<string, unknown>>
  intent: Record<string, unknown>
  plan?: Record<string, unknown>
  policyDecision?: Record<string, unknown>
  /**
   * The status this run is created in, when the caller is about to move it there anyway.
   *
   * Defaults to `created`, which is what every caller that still distinguishes a fresh run from an
   * idempotency replay by status relies on. A caller whose very next act is a `created -> planning`
   * transition can ask for `planning` here instead and save the round trip -- but it then owns
   * widening any guard that expected to find the run in `created`, and it must not ask "am I
   * fresh?" by reading `status` at all. `createOrReplay` answers that question directly; reading
   * the status instead is what made every internal read collide with its own row and fail with
   * RUN_ALREADY_ACTIVE.
   */
  initialStatus?: Extract<ToolBrokerRunStatus, 'created' | 'planning'>
  /** The status message that transition would have written. Ignored unless `initialStatus` is set. */
  initialStatusMessage?: string | null
  /** Server-owned semantic phase already covered by this durable creation write. */
  semanticProgressAt?: Date
  /**
   * The already-read `agent_session_run` provenance, when the caller has it.
   *
   * `undefined` means "not supplied, read it yourself" and is the behaviour every existing caller
   * keeps. `null` means "read, and there is no such row" -- a distinction that matters, because
   * treating a genuine absence as "not supplied" would put the round trip straight back.
   */
  agentRunProvenance?: ToolBrokerAgentRunProvenance | null
}

export interface AppendToolBrokerEventInput {
  tenantId: string
  runId: string
  category: ToolBrokerEventCategory
  eventType: string
  phase?: string | null
  status: string
  safeDetail?: Record<string, unknown>
  coverage?: Record<string, unknown>
}

export interface ToolBrokerPersistedResultBinding {
  capability_id: string
  capability_version: string
  adapter_key: string | null
  adapter_version: string | null
  normalized_schema_version: string
  intent: Record<string, unknown>
  target?: {
    connection_id: string
    resource_id: string
    resource_key: string
  }
}

export interface ToolBrokerResultBackingStore {
  persistInternalToolBrokerResult(input: {
    tenantId: string
    principal: InternalToolBrokerResultPrincipal
    brokerRunId: string
    bytes: Buffer
    sha256: string
    expiresAt: Date
    retentionPolicy: typeof TOOL_BROKER_RESULT_RETENTION_POLICY
  }): Promise<PersistedInternalToolBrokerResult>
  revokeInternalToolBrokerResult(input: {
    tenantId: string
    assetVersionId: string
  }): Promise<boolean>
  cleanupInternalToolBrokerResults(input: {
    tenantId: string
    now?: Date
    limit?: number
  }): Promise<{ inspected: number; removed: number; failed?: number }>
  lockInternalToolBrokerResultForPublish?(input: {
    executor: any
    tenantId: string
    assetVersionId: string
    expectedBrokerRunId: string
    expectedSha256: string
    expectedPrincipal: InternalToolBrokerResultPrincipal
    now?: Date
  }): Promise<boolean>
  readInternalToolBrokerResult(input: {
    tenantId: string
    assetVersionId: string
    expectedBrokerRunId?: string
    expectedSha256?: string
    expectedPrincipal: InternalToolBrokerResultPrincipal
    now?: Date
  }): Promise<InternalToolBrokerResultRead | null>
}

const defaultToolBrokerResultBackingStore: ToolBrokerResultBackingStore = {
  async persistInternalToolBrokerResult(input) {
    const { assetService } = await import('../services/AssetService')
    return assetService.persistInternalToolBrokerResult(input)
  },
  async revokeInternalToolBrokerResult(input) {
    const { assetService } = await import('../services/AssetService')
    return assetService.revokeInternalToolBrokerResult(input)
  },
  async cleanupInternalToolBrokerResults(input) {
    const { assetService } = await import('../services/AssetService')
    return assetService.cleanupInternalToolBrokerResults(input)
  },
  async lockInternalToolBrokerResultForPublish(input) {
    const { assetService } = await import('../services/AssetService')
    return assetService.lockInternalToolBrokerResultForPublish(input)
  },
  async readInternalToolBrokerResult(input) {
    const { assetService } = await import('../services/AssetService')
    return assetService.readInternalToolBrokerResult(input)
  },
}

const TERMINAL_STATUSES = new Set<ToolBrokerRunStatus>([
  'partial',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
])

function jsonb(value: unknown) {
  return sql`${databaseJson(value ?? null)}::jsonb`
}

function boundedJsonb(value: unknown, maxBytes: number, field: string) {
  if (value === null) return jsonb(null)
  return jsonb(enforceToolBrokerPersistenceBudget({ value, maxBytes, field }))
}

function safeStatusMessage(value: string | null | undefined): string | null {
  if (!value) return null
  return redactSensitiveText(value).slice(0, 2_000)
}

const FORBIDDEN_REPLAY_KEYS =
  /^(authorization|headers?|cookies?|api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|raw[_-]?json|payload[_-]?json)$/i

function assertSafeReplayProjection(value: unknown, path = 'replay_input', depth = 0): void {
  if (depth > 12 || value === null || value === undefined) return
  if (Array.isArray(value)) {
    for (const item of value) assertSafeReplayProjection(item, path, depth + 1)
    return
  }
  if (typeof value !== 'object') return
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_REPLAY_KEYS.test(key)) {
      throw new Error(`Replay projection contains forbidden field ${path}.${key}.`)
    }
    assertSafeReplayProjection(nested, `${path}.${key}`, depth + 1)
  }
}

export class ToolBrokerRunService {
  // Invocation-local diagnostics only; the existing terminal metrics write is their sole sink.
  private readonly readMeasurements = new AsyncLocalStorage<Map<string, Record<string, number>>>()

  withReadMeasurements<T>(work: () => Promise<T>): Promise<T> {
    return this.readMeasurements.run(new Map(), work)
  }

  private recordReadMeasurement(tenantId: string, runId: string, key: string, elapsed: number): void {
    const scope = this.readMeasurements.getStore()
    if (!scope || !Number.isFinite(elapsed) || elapsed < 0) return
    const identity = `${tenantId}:${runId}`
    const metrics = scope.get(identity) ?? {}
    metrics[`${key}_count`] = (metrics[`${key}_count`] ?? 0) + 1
    metrics[`${key}_total_ms`] = (metrics[`${key}_total_ms`] ?? 0) + elapsed
    metrics[`${key}_max_ms`] = Math.max(metrics[`${key}_max_ms`] ?? 0, elapsed)
    scope.set(identity, metrics)
  }

  constructor(
    private readonly db: Kysely<any> = getDatabase() as any,
    private readonly resultBackings: ToolBrokerResultBackingStore = defaultToolBrokerResultBackingStore,
    private readonly clock: () => Date = () => new Date()
  ) {}

  async create(input: CreateToolBrokerRunInput) {
    return (await this.createOrReplay(input)).run
  }

  /**
   * `create`, plus the one thing the returned row cannot say for itself: did THIS call create it?
   *
   * The insert is `ON CONFLICT (tenant_id, idempotency_key) DO NOTHING ... RETURNING`, so a
   * returned row means this call won the insert and a missing one means the key was already taken
   * and the row below belongs to some other attempt. That is the database's own answer to
   * "fresh or idempotency replay", and it is the fact callers actually want.
   *
   * `status === 'created'` was only ever a proxy for it. The proxy stops holding the moment a
   * caller asks to be created in another status via `initialStatus` -- and it was already leaky
   * before that, because a same-key sibling that had not yet left `created` also read as fresh.
   */
  // `run` stays `any`, which is what the untyped Kysely builder below already produced and what
  // every caller of `create` has always received. Narrowing it here to `Record<string, any>` would
  // silently retype `create` too, and callers that pass the row on as `{ id: string }` stop
  // compiling.
  async createOrReplay(input: CreateToolBrokerRunInput): Promise<{ run: any; fresh: boolean }> {
    const execute = (executor: Kysely<any>) => this.createOrReplayInTransaction(input, executor)
    // FK checks on the insert must hold Session -> Run, just like the step/event writers.
    // Retain a caller-owned transaction rather than opening a nested one.
    return (!input.agentSessionId && !input.agentSessionRunId) || this.db.isTransaction
      ? execute(this.db)
      : this.db.transaction().execute(execute)
  }

  private async lockAgentSessionRun(
    executor: Kysely<any>,
    input: Pick<CreateToolBrokerRunInput, 'tenantId' | 'agentSessionId' | 'agentSessionRunId' | 'agentRunProvenance'>
  ): Promise<ToolBrokerAgentRunProvenance | null | undefined> {
    let sessionId = input.agentSessionId ?? null
    if (input.agentSessionRunId && !sessionId) {
      // This lookup takes no row lock: acquiring the Run lock first recreates the deadlock.
      const lineage = await agentSessionRepository.getBrokerAgentRunLineage({ tenantId: input.tenantId, ...( executor.isTransaction ? { trx: executor as never } : {}) }, input.agentSessionRunId)
      if (!lineage?.session_id) throw new Error('Tool Broker agent run is unavailable.')
      sessionId = lineage.session_id
    }
    if (sessionId) {
      const session = await agentSessionRepository.lockBrokerAgentSession({ tenantId: input.tenantId, ...( executor.isTransaction ? { trx: executor as never } : {}) }, sessionId)
      if (!session) throw new Error('Tool Broker agent session is unavailable.')
    }
    if (!input.agentSessionRunId) return input.agentRunProvenance ?? null
    const run = await agentSessionRepository.lockBrokerAgentRunProvenance({ tenantId: input.tenantId, ...( executor.isTransaction ? { trx: executor as never } : {}) }, input.agentSessionRunId, input.agentRunProvenance === undefined)
    if (!run || run.session_id !== sessionId) throw new Error('Tool Broker agent run session does not match.')
    // The lock read also supplies missing provenance; warm callers do not read it twice.
    return input.agentRunProvenance !== undefined ? input.agentRunProvenance : run as ToolBrokerAgentRunProvenance
  }

  private async createOrReplayInTransaction(
    input: CreateToolBrokerRunInput, executor: Kysely<any>
  ): Promise<{ run: any; fresh: boolean }> {
    const initialStatus = input.initialStatus ?? 'created'
    const serverRunLineage = resolveToolBrokerServerRunLineage(input)
    const executionSnapshot = { ...(input.executionSnapshot ?? {}) }
    delete executionSnapshot.server_run_lineage
    const canonicalExecutionSnapshot = {
      ...executionSnapshot,
      ...(serverRunLineage
        ? {
            server_run_lineage: {
              schema: TOOL_BROKER_SERVER_RUN_LINEAGE_SCHEMA,
              kind: serverRunLineage.kind,
              run_id: serverRunLineage.runId,
            },
          }
        : {}),
    }
    const agentRunProvenance = await this.lockAgentSessionRun(executor, input)
    if (input.capabilityId === 'workspace.read' && input.agentSessionRunId && input.requestedBy && input.plan?.request_scope !== 'composer') {
      // Reuse durable Broker outcomes under the existing Session -> Run boundary. Replaying an
      // existing idempotency key does not execute the source again and must remain available.
      const prior = await agentSessionRepository.getBrokerRepeatedReadSummary({ tenantId: input.tenantId, ...( executor.isTransaction ? { trx: executor as never } : {}) }, { agentSessionRunId: input.agentSessionRunId, requestedBy: input.requestedBy, capabilityId: input.capabilityId, capabilityVersion: input.capabilityVersion, capabilityGraphSnapshotId: input.capabilityGraphSnapshotId, intent: input.intent, idempotencyKey: input.idempotencyKey })
      if (prior.repeated_count >= 2 || prior.deadline_exhausted) {
        throw new ToolBrokerError({
          code: 'PARTIAL_RESULT', retryable: false,
          message: 'READ_SEARCH_REPEAT_LIMIT: Zwei erfolglose identische Suchversuche dieses Turns sind bereits gespeichert. Ein dritter wurde nicht ausgeführt. Verwende nur die vorhandenen Belege und benenne den Abbruch sowie die unbekannte Abdeckung, niemals „nichts gefunden“. Andere belegte Filter oder eine vorhandene Fortsetzung bleiben möglich.',
        })
      }
    }
    const inserted = await (executor as any)
      .insertInto('tool_broker_run')
      .values({
        tenant_id: input.tenantId,
        requested_by: input.requestedBy ?? null,
        agent_session_id: input.agentSessionId ?? null,
        agent_session_run_id: input.agentSessionRunId ?? null,
        tool_broker_session_id: input.toolBrokerSessionId ?? null,
        idempotency_key: input.idempotencyKey,
        trace_id: randomUUID(),
        surface: input.surface,
        capability_id: input.capabilityId,
        capability_version: input.capabilityVersion,
        adapter_key: input.adapterKey ?? null,
        adapter_version: input.adapterVersion ?? null,
        normalized_schema_version: input.normalizedSchemaVersion,
        capability_graph_snapshot_id: input.capabilityGraphSnapshotId ?? null,
        execution_snapshot_json: boundedJsonb(
          canonicalExecutionSnapshot,
          TOOL_BROKER_RUN_METADATA_MAX_BYTES,
          'execution_snapshot_json'
        ),
        retries_json: boundedJsonb(
          input.retries ?? [],
          TOOL_BROKER_RUN_METADATA_MAX_BYTES,
          'retries_json'
        ),
        fallbacks_json: boundedJsonb(
          input.fallbacks ?? [],
          TOOL_BROKER_RUN_METADATA_MAX_BYTES,
          'fallbacks_json'
        ),
        status: initialStatus,
        status_message: safeStatusMessage(input.initialStatusMessage ?? null),
        // `planning` is the state a run is in once it has started, and the transition that used to
        // set it also stamped this. Folding the transition into the insert has to keep both.
        started_at: initialStatus === 'planning' ? new Date() : null,
        // Admission may have waited for the Session/Run locks. A folded pulse must not be
        // older than this actual creation point, which background recovery uses as fallback.
        ...(input.semanticProgressAt ? { semantic_progress_at:
          sql`GREATEST(${input.semanticProgressAt}::timestamptz, ${new Date()}::timestamptz)` } : {}),
        intent_json: boundedJsonb(input.intent, TOOL_BROKER_RUN_METADATA_MAX_BYTES, 'intent_json'),
        plan_json: boundedJsonb(input.plan ?? {}, TOOL_BROKER_RUN_METADATA_MAX_BYTES, 'plan_json'),
        coverage_json: jsonb({}),
        policy_decision_json: boundedJsonb(
          input.policyDecision ?? { decision: 'read_allowed' },
          TOOL_BROKER_RUN_METADATA_MAX_BYTES,
          'policy_decision_json'
        ),
        metrics_json: jsonb({}),
        ingress_environment: agentRunProvenance?.ingress_environment ?? null,
        ingress_release_sha: agentRunProvenance?.ingress_release_sha ?? null,
        last_worker_environment: agentRunProvenance?.last_worker_environment ?? null,
        last_worker_release_sha: agentRunProvenance?.last_worker_release_sha ?? null,
      })
      .onConflict((conflict: any) => conflict.columns(['tenant_id', 'idempotency_key']).doNothing())
      .returningAll()
      .executeTakeFirst()

    if (inserted) return { run: inserted, fresh: true }

    const replayed = await (executor as any)
      .selectFrom('tool_broker_run')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('idempotency_key', '=', input.idempotencyKey)
      .executeTakeFirstOrThrow()
    if (
      (input.requestedBy ?? null) === null &&
      (replayed.requested_by !== null ||
        !serverRunLineageMatches(
          storedServerRunLineage(replayed.execution_snapshot_json),
          serverRunLineage
        ))
    ) {
      throw new Error('Headless Tool Broker replay requires the same server run lineage.')
    }
    return { run: replayed, fresh: false }
  }

  async get(tenantId: string, runId: string, measurementKind: 'get' | 'cancel' = 'get') {
    const query = (db: Kysely<any>) => (db as any)
      .selectFrom('tool_broker_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
    if (!this.readMeasurements.getStore()) return query(this.db).executeTakeFirst()
    const prefix = `broker_run_${measurementKind}`
    const direct = async () => {
      const started = performance.now()
      try { return await query(this.db).executeTakeFirst() } finally {
        // Transactions and test doubles have no independently measured reservation boundary.
        this.recordReadMeasurement(tenantId, runId, `${prefix}_unseparated_read_wall`, performance.now() - started)
      }
    }
    if (this.db.isTransaction || typeof this.db.connection !== 'function') return direct()
    let connection: ReturnType<Kysely<any>['connection']>
    try { connection = this.db.connection() } catch {
      // Caller-owned Transaction.connection() can throw; preserve its original one-query path.
      return direct()
    }
    const compileStarted = performance.now()
    const compiled = query(this.db).compile()
    this.recordReadMeasurement(tenantId, runId, `${prefix}_query_compile_wall`, performance.now() - compileStarted)
    const reservationStarted = performance.now()
    let queryStarted = 0
    // The exact SELECT is compiled once. Merely reserving its measured connection
    // must not promote this read to the turn's write/unknown serial gate.
    const result = await executeReadOnlyReservedDatabaseQuery<any>(connection, compiled, {
      onReserved: () => {
        this.recordReadMeasurement(tenantId, runId, `${prefix}_connection_reservation_wall`, performance.now() - reservationStarted)
        queryStarted = performance.now()
      },
      onQuerySettled: () => {
        this.recordReadMeasurement(tenantId, runId, `${prefix}_productive_query_wall`, performance.now() - queryStarted)
      },
    })
    return result.rows[0]
  }

  /**
   * Resolve a terminal inline result or the exact result behind a persistence-partial envelope.
   *
   * This is deliberately not a generic asset read. Every cached result requires the same
   * requester, capability/adapter/schema pin and normalized intent as the original run; provider
   * callers additionally bind the exact original connection/resource target. Immutable backings
   * then recheck tenant, marker, run binding, checksum, expiry, revocation and exact byte count.
   * Both representations require the original exact source descriptor and a live source-policy
   * gate before either result can be returned. `ToolBrokerService.read` is the productive owner
   * for provider reads.
   */
  async resolvePersistedResult(input: {
    tenantId: string
    runId: string
    requestedBy: string | null
    serverRunLineage?: ToolBrokerServerRunLineage | null
    binding: ToolBrokerPersistedResultBinding
    now?: Date
    /**
     * Mandatory for every terminal replay, inline or backed. The stored descriptor is only
     * structurally decoded here; this callback must recognize its exact kind and all leaves.
     * Accepting the schema/kind envelope alone is never sufficient.
     */
    authorizeBeforeBackingRead?: (
      sourceAuthorization: ToolBrokerStoredSourceAuthorization
    ) => Promise<boolean>
    authorize?: (result: unknown) => Promise<boolean>
  }): Promise<unknown | null> {
    const run = await this.get(input.tenantId, input.runId)
    if (!run || run.result_json === null || run.result_json === undefined) return null
    if (run.status !== 'completed' && run.status !== 'partial') return null
    const runRequester = typeof run.requested_by === 'string' ? run.requested_by : null
    if (runRequester !== input.requestedBy) return null
    if (
      runRequester === null &&
      !serverRunLineageMatches(
        storedServerRunLineage(run.execution_snapshot_json),
        input.serverRunLineage
      )
    ) {
      return null
    }
    if (
      run.capability_id !== input.binding.capability_id ||
      run.capability_version !== input.binding.capability_version ||
      (run.adapter_key ?? null) !== input.binding.adapter_key ||
      (run.adapter_version ?? null) !== input.binding.adapter_version ||
      run.normalized_schema_version !== input.binding.normalized_schema_version ||
      hashCapabilityGraphValue(run.intent_json) !== hashCapabilityGraphValue(input.binding.intent)
    ) {
      return null
    }
    if (input.binding.target) {
      const snapshot =
        run.execution_snapshot_json &&
        typeof run.execution_snapshot_json === 'object' &&
        !Array.isArray(run.execution_snapshot_json)
          ? (run.execution_snapshot_json as Record<string, unknown>)
          : null
      const target =
        snapshot?.target && typeof snapshot.target === 'object' && !Array.isArray(snapshot.target)
          ? (snapshot.target as Record<string, unknown>)
          : null
      if (
        target?.connection_id !== input.binding.target.connection_id ||
        target?.resource_id !== input.binding.target.resource_id ||
        target?.resource_key !== input.binding.target.resource_key
      ) {
        return null
      }
    }

    const sourceAuthorization = storedSourceAuthorization(run.execution_snapshot_json)
    if (!sourceAuthorization || !input.authorizeBeforeBackingRead) return null
    try {
      if (!(await input.authorizeBeforeBackingRead(sourceAuthorization))) return null
    } catch {
      return null
    }

    const envelope =
      run.result_json && typeof run.result_json === 'object' && !Array.isArray(run.result_json)
        ? (run.result_json as Record<string, unknown>)
        : null
    if (!envelope || envelope.schema !== TOOL_BROKER_PERSISTENCE_PARTIAL_SCHEMA) {
      try {
        if (input.authorize && !(await input.authorize(run.result_json))) return null
        return run.result_json
      } catch {
        return null
      }
    }
    if (
      envelope.partial !== true ||
      envelope.status !== 'partial' ||
      !Object.prototype.hasOwnProperty.call(envelope, 'backing')
    )
      return null

    const backing =
      envelope.backing && typeof envelope.backing === 'object' && !Array.isArray(envelope.backing)
        ? (envelope.backing as Record<string, unknown>)
        : null
    if (
      !backing ||
      backing.schema !== TOOL_BROKER_RESULT_BACKING_REFERENCE_SCHEMA ||
      typeof backing.asset_version_id !== 'string' ||
      typeof backing.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(backing.sha256) ||
      typeof backing.size_bytes !== 'number' ||
      !Number.isSafeInteger(backing.size_bytes) ||
      backing.size_bytes <= 0 ||
      typeof backing.expires_at !== 'string' ||
      backing.retention_policy !== TOOL_BROKER_RESULT_RETENTION_POLICY
    ) {
      return null
    }
    const now = input.now ?? this.clock()
    const expiresAt = new Date(backing.expires_at)
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime()) return null
    const resolved = await this.resultBackings.readInternalToolBrokerResult({
      tenantId: input.tenantId,
      assetVersionId: backing.asset_version_id,
      expectedBrokerRunId: input.runId,
      expectedSha256: backing.sha256,
      expectedPrincipal:
        runRequester === null
          ? { kind: 'run', brokerRunId: input.runId }
          : { kind: 'user', userId: runRequester },
      now,
    })
    if (
      !resolved ||
      resolved.sha256 !== backing.sha256 ||
      resolved.bytes.byteLength !== backing.size_bytes ||
      resolved.expiresAt.getTime() !== expiresAt.getTime()
    ) {
      return null
    }
    try {
      const result: unknown = JSON.parse(resolved.bytes.toString('utf8'))
      if (input.authorize && !(await input.authorize(result))) return null
      return result
    } catch {
      return null
    }
  }

  async listEvents(tenantId: string, runId: string) {
    return (this.db as any)
      .selectFrom('tool_broker_progress_event')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('broker_run_id', '=', runId)
      .orderBy('sequence', 'asc')
      .execute()
  }

  async getReplayReadiness(
    tenantId: string,
    runId: string
  ): Promise<ToolBrokerReplayReadiness | null> {
    const run = await this.get(tenantId, runId)
    if (!run) return null

    const report = await new ToolBrokerHistoricalReplayService(this.db).replay(tenantId, runId)
    const base = {
      normalized_schema_version: run.normalized_schema_version,
      adapter: {
        key: run.adapter_key ?? null,
        version: run.adapter_version ?? null,
      },
      report,
    }
    const snapshotId = run.capability_graph_snapshot_id
    const snapshot = snapshotId
      ? await (this.db as any)
          .selectFrom('tool_broker_capability_graph_snapshot')
          .select(['id', 'schema_version', 'graph_hash', 'manifest_hash'])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', snapshotId)
          .executeTakeFirst()
      : null

    return {
      ...base,
      exact_replay: report.status === 'passed' ? 'available' : 'unavailable',
      code: report.code,
      message: report.message,
      replay_mode: report.status === 'passed' ? 'historical_normalization' : null,
      capability_graph_snapshot: snapshot
        ? {
            id: snapshot.id,
            schema_version: snapshot.schema_version,
            graph_hash: snapshot.graph_hash,
            manifest_hash: snapshot.manifest_hash,
          }
        : null,
    }
  }

  async appendEvent(input: AppendToolBrokerEventInput) {
    const values = {
      tenant_id: input.tenantId,
      broker_run_id: input.runId,
      category: input.category,
      event_type: input.eventType,
      phase: input.phase ?? null,
      status: input.status,
      safe_detail_json: boundedJsonb(
        input.safeDetail ?? {},
        TOOL_BROKER_PROGRESS_EVENT_MAX_BYTES,
        'progress.safe_detail_json'
      ),
      coverage_json: boundedJsonb(
        input.coverage ?? {},
        TOOL_BROKER_PROGRESS_EVENT_MAX_BYTES,
        'progress.coverage_json'
      ),
    }
    if (input.category === 'semantic_progress') {
      // A progress frame and its liveness timestamp are one ordered write. The queue still
      // drains before a terminal event, without two round trips for every preceding frame.
      return (this.db as any)
        .with('progress_event', (db: any) => db
          .insertInto('tool_broker_progress_event')
          .values(values)
          .returningAll())
        .with('progress_timestamp', (db: any) => db
          .updateTable('tool_broker_run')
          .set({ semantic_progress_at: new Date() })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.runId)
          .where(sql<boolean>`exists (select 1 from progress_event)`))
        .selectFrom('progress_event')
        .selectAll()
        .executeTakeFirstOrThrow()
    }
    return (this.db as any)
      .insertInto('tool_broker_progress_event')
      .values(values)
      .returningAll()
      .executeTakeFirstOrThrow()
  }

  /** Request-owned member events: one ordered insert, no dropped or collapsed audit members. */
  async appendEvents(events: AppendToolBrokerEventInput[]) {
    if (!events.length) return
    const values = events.map(input => ({
      tenant_id: input.tenantId, broker_run_id: input.runId, category: input.category,
      event_type: input.eventType, phase: input.phase ?? null, status: input.status,
      safe_detail_json: boundedJsonb(input.safeDetail ?? {}, TOOL_BROKER_PROGRESS_EVENT_MAX_BYTES, 'progress.safe_detail_json'),
      coverage_json: boundedJsonb(input.coverage ?? {}, TOOL_BROKER_PROGRESS_EVENT_MAX_BYTES, 'progress.coverage_json'),
    }))
    await this.db.insertInto('tool_broker_progress_event').values(values).execute()
  }

  /** Refresh watchdog liveness without creating an optional semantic progress event row. */
  async recordSemanticProgress(input: { tenantId: string; runId: string }) {
    return (this.db as any)
      .updateTable('tool_broker_run')
      .set({ semantic_progress_at: new Date() })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .returning(['id'])
      .executeTakeFirstOrThrow()
  }

  async transition(input: {
    tenantId: string
    runId: string
    from: ToolBrokerRunStatus[]
    to: ToolBrokerRunStatus
    statusMessage?: string | null
    plan?: Record<string, unknown>
    result?: Record<string, unknown> | null
    /** SDK collection receipts retain only inline data or the existing compact receipt. */
    inlineResultOnly?: true
    error?: Record<string, unknown> | null
    coverage?: Record<string, unknown>
    metrics?: Record<string, unknown>
    retries?: Array<Record<string, unknown>>
    fallbacks?: Array<Record<string, unknown>>
    replayArtifact?: ToolBrokerReplayArtifactV1
    /** Immutable exact source authority discovered during execution; terminal transitions only. */
    sourceAuthorization?: ToolBrokerStoredSourceAuthorization
    /** Fold a known semantic phase into this existing status CAS, never a later detached pulse. */
    semanticProgressAt?: Date
  }) {
    const now = this.clock()
    let sourceAuthorization: ToolBrokerStoredSourceAuthorization | null = null
    let sourceAuthorizationExecutionSnapshot: unknown = null
    if (input.sourceAuthorization !== undefined) {
      if (!TERMINAL_STATUSES.has(input.to)) {
        throw new Error('Source authorization may only be attached by a terminal transition.')
      }
      sourceAuthorization = storedSourceAuthorization({
        source_authorization: input.sourceAuthorization,
      })
      if (!sourceAuthorization) throw new Error('Source authorization descriptor is invalid.')
      assertSafeReplayProjection(sourceAuthorization, 'source_authorization')
      const serializedSourceAuthorization = serializeToolBrokerPersistenceValue(sourceAuthorization)
      if (serializedSourceAuthorization.byte_length > TOOL_BROKER_RUN_METADATA_MAX_BYTES) {
        throw new Error('Source authorization descriptor exceeds the persistence budget.')
      }
      if (
        hashCapabilityGraphValue(serializedSourceAuthorization.value) !==
        hashCapabilityGraphValue(sourceAuthorization)
      ) {
        throw new Error('Source authorization descriptor contains unsafe persistence fields.')
      }
      sourceAuthorization =
        serializedSourceAuthorization.value as ToolBrokerStoredSourceAuthorization

      // The descriptor is part of the execution snapshot budget, not an independently sized
      // append. Read and bound the exact combined value before preparing any result backing so a
      // terminal transition can never publish a reference after metadata validation failed.
      const current = await this.get(input.tenantId, input.runId)
      if (!current) throw new Error('Tool Broker run not found')
      const currentExecutionSnapshot = current.execution_snapshot_json
      if (
        !currentExecutionSnapshot ||
        typeof currentExecutionSnapshot !== 'object' ||
        Array.isArray(currentExecutionSnapshot)
      ) {
        throw new Error('Tool Broker execution snapshot cannot store source authorization.')
      }
      const currentSnapshotRecord = currentExecutionSnapshot as Record<string, unknown>
      const hasStoredDescriptor = Object.prototype.hasOwnProperty.call(
        currentSnapshotRecord,
        'source_authorization'
      )
      const currentDescriptor = storedSourceAuthorization(currentSnapshotRecord)
      if (
        hasStoredDescriptor &&
        (!currentDescriptor ||
          hashCapabilityGraphValue(currentDescriptor) !==
            hashCapabilityGraphValue(sourceAuthorization))
      ) {
        throw new Error('Tool Broker source authorization is immutable after terminalization.')
      }
      const combinedExecutionSnapshot = {
        ...currentSnapshotRecord,
        source_authorization: sourceAuthorization,
      }
      const serializedExecutionSnapshot =
        serializeToolBrokerPersistenceValue(combinedExecutionSnapshot)
      if (serializedExecutionSnapshot.byte_length > TOOL_BROKER_RUN_METADATA_MAX_BYTES) {
        throw new Error('Combined Tool Broker execution snapshot exceeds the persistence budget.')
      }
      if (
        hashCapabilityGraphValue(serializedExecutionSnapshot.value) !==
        hashCapabilityGraphValue(combinedExecutionSnapshot)
      ) {
        throw new Error('Combined Tool Broker execution snapshot contains unsafe fields.')
      }
      sourceAuthorizationExecutionSnapshot = jsonb(serializedExecutionSnapshot.value)
    }
    const update: Record<string, unknown> = {
      status: input.to,
      status_message: safeStatusMessage(input.statusMessage),
    }
    if (input.semanticProgressAt) {
      update.semantic_progress_at = sql`GREATEST(semantic_progress_at, ${input.semanticProgressAt})`
    }
    if (input.to === 'executing' || input.to === 'planning') {
      update.started_at = sql`COALESCE(started_at, ${now})`
    }
    if (input.plan)
      update.plan_json = boundedJsonb(input.plan, TOOL_BROKER_RUN_METADATA_MAX_BYTES, 'plan_json')
    if (sourceAuthorizationExecutionSnapshot) {
      update.execution_snapshot_json = sourceAuthorizationExecutionSnapshot
    }
    let preparedBacking: PersistedInternalToolBrokerResult | null = null
    let preparedBackingPrincipal: InternalToolBrokerResultPrincipal | null = null
    let persistedResult: unknown = input.result
    if (input.result !== undefined && input.result !== null) {
      const serialized = serializeToolBrokerPersistenceValue(input.result)
      if (serialized.byte_length <= TOOL_BROKER_RUN_RESULT_MAX_BYTES) {
        persistedResult = serialized.value
      } else if (input.inlineResultOnly) {
        persistedResult = enforceToolBrokerPersistenceBudget({
          value: serialized.value,
          maxBytes: TOOL_BROKER_RUN_RESULT_MAX_BYTES,
          field: 'result_json',
        })
      } else {
        // Avoid an orphan for a transition that is already known to be stale or terminal. The
        // statement below still carries the status predicate to close the race after this check.
        const current = await this.get(input.tenantId, input.runId)
        if (!current) throw new Error('Tool Broker run not found')
        if (current.status === input.to || TERMINAL_STATUSES.has(current.status)) return current
        if (!input.from.includes(current.status)) {
          throw new Error(`Invalid Tool Broker run transition: ${current.status} -> ${input.to}`)
        }
        const backingPrincipal: InternalToolBrokerResultPrincipal =
          typeof current.requested_by === 'string' && current.requested_by.length > 0
            ? { kind: 'user', userId: current.requested_by }
            : { kind: 'run', brokerRunId: current.id }
        preparedBackingPrincipal = backingPrincipal

        // This bounded sweep is the productive cleanup path: expired backings and abandoned
        // pre-transition writes cannot accumulate indefinitely. Cleanup failure stops the new
        // durable reference instead of silently weakening the retention contract.
        const cleanup = await this.resultBackings.cleanupInternalToolBrokerResults({
          tenantId: input.tenantId,
          now,
          limit: 25,
        })
        if ((cleanup.failed ?? 0) > 0) {
          throw new Error('Tool Broker result backing cleanup failed.')
        }
        const expiresAt = new Date(now.getTime() + TOOL_BROKER_RESULT_RETENTION_MS)
        preparedBacking = await this.resultBackings.persistInternalToolBrokerResult({
          tenantId: input.tenantId,
          principal: backingPrincipal,
          brokerRunId: input.runId,
          bytes: serialized.bytes,
          sha256: serialized.sha256,
          expiresAt,
          retentionPolicy: TOOL_BROKER_RESULT_RETENTION_POLICY,
        })
        persistedResult = enforceToolBrokerPersistenceBudget({
          value: serialized.value,
          maxBytes: TOOL_BROKER_RUN_RESULT_MAX_BYTES,
          field: 'result_json',
          backing: {
            schema: TOOL_BROKER_RESULT_BACKING_REFERENCE_SCHEMA,
            asset_version_id: preparedBacking.assetVersionId,
            sha256: preparedBacking.sha256,
            size_bytes: preparedBacking.sizeBytes,
            expires_at: preparedBacking.expiresAt.toISOString(),
            retention_policy: preparedBacking.retentionPolicy,
          },
        })
      }
    }
    if (persistedResult !== undefined) {
      update.result_json = persistedResult === null ? null : jsonb(persistedResult)
    } else {
      update.result_json = sql`
        CASE
          WHEN result_json IS NULL OR jsonb_typeof(result_json) = 'object' THEN result_json
          ELSE NULL
        END
      `
    }
    if (input.error !== undefined)
      update.error_json = boundedJsonb(
        input.error === null ? null : normalizeToolBrokerErrorForPersistence(input.error),
        TOOL_BROKER_RUN_METADATA_MAX_BYTES,
        'error_json'
      )
    if (input.coverage)
      update.coverage_json = boundedJsonb(
        input.coverage,
        TOOL_BROKER_RUN_METADATA_MAX_BYTES,
        'coverage_json'
      )
    if (input.metrics) {
      const metrics = enforceToolBrokerPersistenceBudget({
        value: input.metrics,
        maxBytes: TOOL_BROKER_RUN_METADATA_MAX_BYTES,
        field: 'metrics_json',
      })
      const readMetrics = TERMINAL_STATUSES.has(input.to)
        ? this.readMeasurements.getStore()?.get(`${input.tenantId}:${input.runId}`)
        : undefined
      const measured = readMetrics ? serializeToolBrokerPersistenceValue({ ...metrics as Record<string, unknown>, ...readMetrics }) : null
      // Keep the original complete metrics replacement and its whole-object byte budget.
      // If diagnostics do not fit, retain the original metrics; absent timings are unmeasured.
      update.metrics_json = jsonb(measured && measured.byte_length <= TOOL_BROKER_RUN_METADATA_MAX_BYTES
        ? measured.value : metrics)
    }
    if (input.retries)
      update.retries_json = boundedJsonb(
        input.retries,
        TOOL_BROKER_RUN_METADATA_MAX_BYTES,
        'retries_json'
      )
    if (input.fallbacks)
      update.fallbacks_json = boundedJsonb(
        input.fallbacks,
        TOOL_BROKER_RUN_METADATA_MAX_BYTES,
        'fallbacks_json'
      )
    if (TERMINAL_STATUSES.has(input.to)) update.completed_at = now

    const revokePreparedBacking = async () => {
      if (!preparedBacking) return
      const assetVersionId = preparedBacking.assetVersionId
      preparedBacking = null
      await this.resultBackings
        .revokeInternalToolBrokerResult({ tenantId: input.tenantId, assetVersionId })
        .catch(() => false)
    }

    try {
      if (input.replayArtifact) {
        if (!TERMINAL_STATUSES.has(input.to) || !persistedResult) {
          throw new Error('Replay artifacts require a terminal Broker result.')
        }
        const persistedResultHash = hashToolBrokerNormalizedResult(
          persistedResult as Record<string, unknown>
        )
        assertSafeReplayProjection(input.replayArtifact.replay_input)
        if (persistedResultHash !== input.replayArtifact.persisted_result_hash) {
          throw new Error('Replay artifact result hash does not match the persisted Broker result.')
        }
        if (
          hashToolBrokerReplayInput(input.replayArtifact.replay_input) !==
          input.replayArtifact.replay_input_hash
        ) {
          throw new Error('Replay artifact input hash does not match its allowlisted input.')
        }
        if (
          hashToolBrokerNormalizedResult(input.replayArtifact.expected_artifact) !==
            input.replayArtifact.expected_artifact_hash ||
          input.replayArtifact.normalization_output_hash !==
            input.replayArtifact.expected_artifact_hash
        ) {
          throw new Error('Replay artifact expected normalization hash is inconsistent.')
        }
        if (
          hashCapabilityGraphValue(input.replayArtifact.version_bundle) !==
          input.replayArtifact.version_bundle_hash
        ) {
          throw new Error('Replay artifact version bundle hash is inconsistent.')
        }
      }

      const executeTransition = async (executor: any) => {
        if (preparedBacking) {
          const lockBacking = this.resultBackings.lockInternalToolBrokerResultForPublish
          if (!lockBacking) {
            throw new Error('Tool Broker result backing publication lock is unavailable.')
          }
          const publishable = await lockBacking({
            executor,
            tenantId: input.tenantId,
            assetVersionId: preparedBacking.assetVersionId,
            expectedBrokerRunId: input.runId,
            expectedSha256: preparedBacking.sha256,
            expectedPrincipal: preparedBackingPrincipal!,
            now,
          })
          if (!publishable) {
            throw new Error('Tool Broker result backing is no longer publishable.')
          }
        }
        let updateQuery = executor
          .updateTable('tool_broker_run')
          .set(update)
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.runId)
          .where('status', 'in', input.from)
        if (sourceAuthorization) {
          updateQuery = updateQuery.where(
            sql<boolean>`(
              execution_snapshot_json -> 'source_authorization' IS NULL
              OR execution_snapshot_json -> 'source_authorization' = ${JSON.stringify(sourceAuthorization)}::jsonb
            )`
          )
        }
        const updated = await updateQuery.returningAll().executeTakeFirst()

        if (updated && input.replayArtifact) {
          await executor
            .insertInto('tool_broker_run_replay_artifact')
            .values({
              tenant_id: input.tenantId,
              broker_run_id: input.runId,
              capability_graph_snapshot_id: input.replayArtifact.capability_graph_snapshot_id,
              schema_version: TOOL_BROKER_REPLAY_ARTIFACT_SCHEMA,
              adapter_manifest_hash: input.replayArtifact.adapter_manifest_hash,
              execution_contract_hash: input.replayArtifact.execution_contract_hash,
              replay_input_schema_version: input.replayArtifact.replay_input.schema,
              replay_input_json: jsonb(input.replayArtifact.replay_input),
              replay_input_hash: input.replayArtifact.replay_input_hash,
              normalization_output_hash: input.replayArtifact.normalization_output_hash,
              expected_artifact_schema_version:
                input.replayArtifact.expected_artifact_schema_version,
              expected_artifact_json: jsonb(input.replayArtifact.expected_artifact),
              expected_artifact_hash: input.replayArtifact.expected_artifact_hash,
              persisted_result_hash: input.replayArtifact.persisted_result_hash,
              version_bundle_json: jsonb(input.replayArtifact.version_bundle),
              version_bundle_hash: input.replayArtifact.version_bundle_hash,
              redaction_state: input.replayArtifact.redaction_state,
              replay_mode: input.replayArtifact.replay_mode,
            })
            .execute()
        }
        return updated
      }

      const updated =
        input.replayArtifact || preparedBacking
          ? await this.db.transaction().execute(executeTransition)
          : await executeTransition(this.db as any)

      if (updated) return updated

      const current = await this.get(input.tenantId, input.runId)
      if (!current) throw new Error('Tool Broker run not found')
      if (
        sourceAuthorization &&
        hashCapabilityGraphValue(storedSourceAuthorization(current.execution_snapshot_json)) !==
          hashCapabilityGraphValue(sourceAuthorization)
      ) {
        throw new Error('Tool Broker source authorization is immutable after terminalization.')
      }
      if (current.status === input.to || TERMINAL_STATUSES.has(current.status)) {
        await revokePreparedBacking()
        return current
      }
      throw new Error(`Invalid Tool Broker run transition: ${current.status} -> ${input.to}`)
    } catch (error) {
      await revokePreparedBacking()
      throw error
    }
  }

  async lockCancellationInTransaction(
    transaction: Transaction<Database>,
    tenantId: string,
    brokerRunId: string
  ): Promise<ToolBrokerCancellationRow | null> {
    return (await transaction
      .selectFrom('tool_broker_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', brokerRunId)
      .forUpdate()
      .executeTakeFirst()) as ToolBrokerCancellationRow | null
  }

  async requestCancellationInTransaction(
    transaction: Transaction<Database>,
    lockedCurrentRow: ToolBrokerCancellationRow
  ): Promise<ToolBrokerCancellationRow> {
    if (
      TERMINAL_STATUSES.has(lockedCurrentRow.status) ||
      lockedCurrentRow.status === 'cancel_requested'
    ) {
      return lockedCurrentRow
    }

    const updated = (await transaction
      .updateTable('tool_broker_run')
      .set({
        status: 'cancel_requested',
        status_message: 'Cancellation requested.',
        cancel_requested_at: this.clock(),
        result_json: sql`
          CASE
            WHEN result_json IS NULL OR jsonb_typeof(result_json) = 'object' THEN result_json
            ELSE NULL
          END
        `,
      })
      .where('tenant_id', '=', lockedCurrentRow.tenant_id)
      .where('id', '=', lockedCurrentRow.id)
      .where('status', '=', lockedCurrentRow.status)
      .returningAll()
      .executeTakeFirst()) as ToolBrokerCancellationRow | undefined

    if (!updated) {
      throw new Error('Tool Broker cancellation lost its locked run compare-and-swap.')
    }
    return updated
  }

  async requestCancellation(tenantId: string, runId: string) {
    return (this.db as any).transaction().execute(async (transaction: any) => {
      const current = await this.lockCancellationInTransaction(transaction, tenantId, runId)
      if (!current) throw new Error('Tool Broker run not found')
      return this.requestCancellationInTransaction(transaction, current)
    })
  }

  async isCancellationRequested(tenantId: string, runId: string): Promise<boolean> {
    const current = await this.get(tenantId, runId, 'cancel')
    return current?.status === 'cancel_requested' || current?.status === 'cancelled'
  }

  /**
   * Which of these runs have a durable cancellation request: one statement for all of them.
   * Same tenant predicate and the same two statuses as `isCancellationRequested`.
   */
  async cancellationRequestedRunIds(tenantId: string, runIds: readonly string[]): Promise<Set<string>> {
    if (runIds.length === 0) return new Set()
    // Asked every second while a read runs. Its own SQL would otherwise wait for the one write slot of the turn.
    const query = this.db
      .selectFrom('tool_broker_run')
      .select(['id', 'status'])
      .where('tenant_id', '=', tenantId)
      .where(sql<boolean>`id = ANY(${sql.val([...runIds])}::uuid[])`)
    const { rows } = await executeReadOnlyDatabaseQuery(this.db, query.compile())
    return new Set(rows.filter((row) => row.status === 'cancel_requested' || row.status === 'cancelled').map((row) => row.id))
  }

  /**
   * Attach a run to the `agent_session_run` it belongs to, after the fact.
   *
   * The canonical agent loads its Atomic context before it has a session or run row (AU5 C11):
   * that resolution's Broker run is therefore created with `agent_session_run_id = null` and
   * attached here as soon as `createRunRecord` has produced the row. Only a run that has no
   * attachment yet is touched, so a run that was created with its ids is never re-pointed. The
   * release-provenance columns are filled from the agent run the same way `create` fills them.
   */
  async attachAgentSessionRun(input: {
    tenantId: string
    runId: string
    agentSessionId: string | null
    agentSessionRunId: string
  }): Promise<boolean> {
    const execute = async (executor: Kysely<any>) => {
      const provenance = await this.lockAgentSessionRun(executor, input)
      const updated = await (executor as any)
        .updateTable('tool_broker_run')
        .set({
          agent_session_run_id: input.agentSessionRunId,
          agent_session_id: sql`COALESCE(agent_session_id, ${input.agentSessionId})`,
          ingress_environment: sql`COALESCE(ingress_environment, ${provenance?.ingress_environment ?? null})`,
          ingress_release_sha: sql`COALESCE(ingress_release_sha, ${provenance?.ingress_release_sha ?? null})`,
          last_worker_environment: sql`COALESCE(last_worker_environment, ${provenance?.last_worker_environment ?? null})`,
          last_worker_release_sha: sql`COALESCE(last_worker_release_sha, ${provenance?.last_worker_release_sha ?? null})`,
          updated_at: new Date(),
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .where('agent_session_run_id', 'is', null)
        .returning('id')
        .executeTakeFirst()
      return Boolean(updated)
    }
    return this.db.isTransaction ? execute(this.db) : this.db.transaction().execute(execute)
  }
}

export const toolBrokerRunService = new ToolBrokerRunService()
