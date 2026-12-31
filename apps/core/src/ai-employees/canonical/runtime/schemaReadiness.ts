import { sql, type Kysely } from 'kysely'

import type { Database } from '../../../config/database'
import { parseBooleanishEnv } from '../../../heartbeat/rollout'

export const AGENT_RUNTIME_DURABILITY_ACTIVATION_ENV = 'AGENT_RUNTIME_DURABILITY_ENABLED' as const

/**
 * Fixed log token for a refused durable path. Appears nowhere else in the codebase, so
 * `grep AGENT_RUNTIME_DURABILITY_REFUSED` over a process log finds every refusal without the reader
 * having to know that a durability gate exists.
 */
export const AGENT_RUNTIME_DURABILITY_REFUSED_TOKEN = 'AGENT_RUNTIME_DURABILITY_REFUSED' as const

export const AGENT_RUNTIME_DURABILITY_REQUIRED_COLUMNS = Object.freeze({
  agent_session_run: Object.freeze({
    lease_owner: 'text',
    lease_expires_at: 'timestamp with time zone',
    lease_generation: 'bigint',
  }),
  agent_session_step: Object.freeze({
    attempt: 'integer',
    input_hash: 'text',
    status: 'text',
    checkpoint_json: 'jsonb',
    started_at: 'timestamp with time zone',
    completed_at: 'timestamp with time zone',
    core_engine_idempotency_key: 'text',
  }),
  agent_session_wait: Object.freeze({
    request_id: 'uuid',
    tenant_id: 'uuid',
    session_id: 'uuid',
    run_id: 'uuid',
    step_id: 'uuid',
    call_id: 'text',
    kind: 'text',
    payload_json: 'jsonb',
    wake_at: 'timestamp with time zone',
    deadline_at: 'timestamp with time zone',
    escalation: 'text',
    resume_token_hash: 'text',
    expected_session_version: 'integer',
    status: 'text',
    resolution_json: 'jsonb',
    created_at: 'timestamp with time zone',
    updated_at: 'timestamp with time zone',
    resolved_at: 'timestamp with time zone',
  }),
  agent_session_event: Object.freeze({
    event_id: 'uuid',
    sequence: 'bigint',
    step_id: 'uuid',
    expected_next_within_ms: 'integer',
    occurred_at: 'timestamp with time zone',
  }),
  agent_subprocess_dispatch: Object.freeze({
    id: 'uuid',
    tenant_id: 'uuid',
    owner_employee_id: 'uuid',
    parent_session_id: 'uuid',
    parent_run_id: 'uuid',
    parent_step_id: 'uuid',
    parent_tool_call_id: 'text',
    child_session_id: 'uuid',
    expected_output_schema_json: 'jsonb',
    budget_reserved_json: 'jsonb',
    deadline_at: 'timestamp with time zone',
  }),
  agent_subprocess_result: Object.freeze({
    id: 'uuid',
    tenant_id: 'uuid',
    subprocess_id: 'uuid',
    terminal_status: 'text',
    result_json: 'jsonb',
    schema_valid: 'boolean',
    outbox_state: 'text',
    attempt: 'integer',
    next_attempt_at: 'timestamp with time zone',
    lease_owner: 'text',
    lease_generation: 'integer',
    lease_until: 'timestamp with time zone',
    blocked_reason: 'text',
    delivered_at: 'timestamp with time zone',
  }),
  agent_coordination_message: Object.freeze({
    attempt: 'integer',
    next_attempt_at: 'timestamp with time zone',
    lease_owner: 'text',
    lease_until: 'timestamp with time zone',
    blocked_reason: 'text',
  }),
} as const)

export const AGENT_RUNTIME_DURABILITY_REQUIRED_UNIQUE_INDEXES = Object.freeze([
  'uq_agent_session_event_session_sequence',
  'uq_agent_session_event_event_id',
  'idx_agent_session_wait_resume_token_hash',
  'agent_subprocess_dispatch_child_session_uq',
  'agent_subprocess_dispatch_idempotency_uq',
  'agent_subprocess_dispatch_tool_call_uq',
  'agent_subprocess_result_subprocess_id_key',
])

export const AGENT_RUNTIME_DURABILITY_REQUIRED_FORCED_RLS_RELATIONS = Object.freeze([
  'agent_session_wait',
  'agent_subprocess_dispatch',
  'agent_subprocess_result',
])

export const AGENT_RUNTIME_DURABILITY_REQUIRED_POLICIES = Object.freeze([
  'agent_session_wait.sara_app_tenant_isolation',
  'agent_subprocess_dispatch.agent_subprocess_dispatch_tenant_select_v1',
  'agent_subprocess_dispatch.agent_subprocess_dispatch_tenant_insert_v1',
  'agent_subprocess_result.agent_subprocess_result_tenant_select_v1',
  'agent_subprocess_result.agent_subprocess_result_tenant_insert_v1',
  'agent_subprocess_result.agent_subprocess_result_tenant_update_v1',
])

type RequiredRelationName = keyof typeof AGENT_RUNTIME_DURABILITY_REQUIRED_COLUMNS

interface SchemaColumnRow {
  relation_name: string
  column_name: string
  data_type: string
}

interface SchemaIndexRow {
  index_name: string
  is_unique: boolean
  is_valid: boolean
}

interface SchemaSecurityRow {
  relation_name: string
  rls_enabled: boolean
  rls_forced: boolean
}

interface SchemaPolicyRow {
  relation_name: string
  policy_name: string
}

export interface AgentRuntimeSchemaInspection {
  schemaReady: boolean
  missingRequirements: string[]
}

export type AgentRuntimeSchemaReadinessReason =
  | 'ready'
  | 'activation_disabled'
  | 'schema_incomplete'
  | 'schema_inspection_failed'

export interface AgentRuntimeSchemaReadiness extends AgentRuntimeSchemaInspection {
  activationEnabled: boolean
  ready: boolean
  reason: AgentRuntimeSchemaReadinessReason
}

export class AgentRuntimeSchemaUnavailableError extends Error {
  readonly code = 'AGENT_RUNTIME_SCHEMA_UNAVAILABLE'

  /** The durable code path that refused to run, when the throw came from a path-local fence. */
  readonly path: string | null

  constructor(
    readonly readiness: AgentRuntimeSchemaReadiness,
    path?: string
  ) {
    super(
      `Agent runtime durability is unavailable: ${readiness.reason}` +
        (path ? ` (blocked durable path: ${path})` : '')
    )
    this.name = 'AgentRuntimeSchemaUnavailableError'
    this.path = path ?? null
  }
}

type SchemaInspector = (db: Kysely<Database>) => Promise<AgentRuntimeSchemaInspection>

const requiredRelationNames = Object.keys(
  AGENT_RUNTIME_DURABILITY_REQUIRED_COLUMNS
) as RequiredRelationName[]

/**
 * Read-only, on-demand census of the exact schema used by productive P06/P07/P08/P11 and mailbox
 * delivery mechanics.
 *
 * P10 creation has its own default-false capability gate. Its dispatch relation is nevertheless
 * part of this census because P11 must never consume a result without the immutable P10
 * owner/parent binding.
 */
export async function inspectAgentRuntimeDurabilitySchema(
  db: Kysely<Database>
): Promise<AgentRuntimeSchemaInspection> {
  const columns = await sql<SchemaColumnRow>`
    SELECT
      relation.relname AS relation_name,
      attribute.attname AS column_name,
      pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) AS data_type
    FROM pg_catalog.pg_class AS relation
    INNER JOIN pg_catalog.pg_namespace AS namespace
      ON namespace.oid = relation.relnamespace
    INNER JOIN pg_catalog.pg_attribute AS attribute
      ON attribute.attrelid = relation.oid
    WHERE namespace.nspname = 'public'
      AND relation.relname IN (${sql.join(requiredRelationNames.map((name) => sql`${name}`))})
      AND attribute.attnum > 0
      AND NOT attribute.attisdropped
  `.execute(db)

  const indexes = await sql<SchemaIndexRow>`
    SELECT
      index_relation.relname AS index_name,
      definition.indisunique AS is_unique,
      definition.indisvalid AS is_valid
    FROM pg_catalog.pg_index AS definition
    INNER JOIN pg_catalog.pg_class AS index_relation
      ON index_relation.oid = definition.indexrelid
    INNER JOIN pg_catalog.pg_namespace AS namespace
      ON namespace.oid = index_relation.relnamespace
    WHERE namespace.nspname = 'public'
      AND index_relation.relname IN (
        ${sql.join(AGENT_RUNTIME_DURABILITY_REQUIRED_UNIQUE_INDEXES.map((name) => sql`${name}`))}
      )
  `.execute(db)

  const security = await sql<SchemaSecurityRow>`
    SELECT
      relation.relname AS relation_name,
      relation.relrowsecurity AS rls_enabled,
      relation.relforcerowsecurity AS rls_forced
    FROM pg_catalog.pg_class AS relation
    INNER JOIN pg_catalog.pg_namespace AS namespace
      ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'public'
      AND relation.relname IN (
        ${sql.join(
          AGENT_RUNTIME_DURABILITY_REQUIRED_FORCED_RLS_RELATIONS.map((name) => sql`${name}`)
        )}
      )
  `.execute(db)

  const policies = await sql<SchemaPolicyRow>`
    SELECT
      relation.relname AS relation_name,
      policy.polname AS policy_name
    FROM pg_catalog.pg_policy AS policy
    INNER JOIN pg_catalog.pg_class AS relation
      ON relation.oid = policy.polrelid
    INNER JOIN pg_catalog.pg_namespace AS namespace
      ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'public'
      AND relation.relname IN (
        ${sql.join(
          AGENT_RUNTIME_DURABILITY_REQUIRED_FORCED_RLS_RELATIONS.map((name) => sql`${name}`)
        )}
      )
  `.execute(db)

  const observedColumns = new Map(
    columns.rows.map((row) => [`${row.relation_name}.${row.column_name}`, row.data_type])
  )
  const observedIndexes = new Map(indexes.rows.map((row) => [row.index_name, row]))
  const observedSecurity = new Map(security.rows.map((row) => [row.relation_name, row]))
  const observedPolicies = new Set(
    policies.rows.map((row) => `${row.relation_name}.${row.policy_name}`)
  )
  const missingRequirements: string[] = []

  for (const relationName of requiredRelationNames) {
    const requiredColumns = AGENT_RUNTIME_DURABILITY_REQUIRED_COLUMNS[relationName]
    for (const [columnName, expectedType] of Object.entries(requiredColumns)) {
      const requirement = `column:${relationName}.${columnName}:${expectedType}`
      if (observedColumns.get(`${relationName}.${columnName}`) !== expectedType) {
        missingRequirements.push(requirement)
      }
    }
  }

  for (const indexName of AGENT_RUNTIME_DURABILITY_REQUIRED_UNIQUE_INDEXES) {
    const observed = observedIndexes.get(indexName)
    if (!observed?.is_unique || !observed.is_valid) {
      missingRequirements.push(`unique-index:${indexName}`)
    }
  }

  for (const relationName of AGENT_RUNTIME_DURABILITY_REQUIRED_FORCED_RLS_RELATIONS) {
    const observed = observedSecurity.get(relationName)
    if (!observed?.rls_enabled || !observed.rls_forced) {
      missingRequirements.push(`forced-rls:${relationName}`)
    }
  }

  for (const policyName of AGENT_RUNTIME_DURABILITY_REQUIRED_POLICIES) {
    if (!observedPolicies.has(policyName)) {
      missingRequirements.push(`policy:${policyName}`)
    }
  }

  missingRequirements.sort()
  return {
    schemaReady: missingRequirements.length === 0,
    missingRequirements,
  }
}

/**
 * Activation and schema presence are deliberately separate. Applying the schema cannot activate
 * runtime mechanics, and setting the activation flag cannot make an incomplete schema ready.
 */
export async function resolveAgentRuntimeSchemaReadiness(input: {
  db: Kysely<Database>
  envSource?: NodeJS.ProcessEnv
  inspect?: SchemaInspector
}): Promise<AgentRuntimeSchemaReadiness> {
  const activationEnabled = parseBooleanishEnv(
    (input.envSource ?? process.env)[AGENT_RUNTIME_DURABILITY_ACTIVATION_ENV]
  )
  if (!activationEnabled) {
    return {
      activationEnabled: false,
      schemaReady: false,
      ready: false,
      reason: 'activation_disabled',
      missingRequirements: [],
    }
  }

  try {
    const inspection = await (input.inspect ?? inspectAgentRuntimeDurabilitySchema)(input.db)
    return {
      activationEnabled: true,
      schemaReady: inspection.schemaReady,
      ready: inspection.schemaReady,
      reason: inspection.schemaReady ? 'ready' : 'schema_incomplete',
      missingRequirements: [...inspection.missingRequirements].sort(),
    }
  } catch {
    return {
      activationEnabled: true,
      schemaReady: false,
      ready: false,
      reason: 'schema_inspection_failed',
      missingRequirements: [],
    }
  }
}

/**
 * Non-throwing readiness predicate for a producer that has a working legacy path.
 *
 * `assertAgentRuntimeDurabilityAvailable` is the right shape for a path that exists *only* to do
 * durable work: refusing is the whole answer. It is the wrong shape for the four restored producers
 * in `emitRuntimeEvent.ts`, `loopLifecycle.ts`, `loop.ts` and `stepRecovery.ts`, because those sit
 * on the path every chat, task and chore turn takes. A throw there is TD-034 again: the three-day
 * outage was exactly a durability fence in front of the product rather than in front of a feature.
 *
 * So those producers ask this instead and pick a branch. `false` means "write what the applied
 * schema had before the restore", not "fail".
 *
 * ## Cost
 *
 * With the activation variable unset — the state of all eleven live processes today — this reads
 * one environment variable and touches no database at all, which is what makes the disabled branch
 * byte-for-byte the pre-restore behaviour rather than merely equivalent to it.
 *
 * With activation on, the census is four `pg_catalog` queries. The event emitter runs on every
 * runtime event, so an uncached census would add four round trips per event. The result is
 * therefore memoised per process: a `true` holds for the process's life, a `false` for
 * {@link AGENT_RUNTIME_DURABILITY_READY_NEGATIVE_TTL_MS} so that applying the migration does not
 * require a restart to be noticed, while a genuinely unapplied schema is not re-inspected on every
 * emit. An injected `inspect` or `envSource` bypasses the cache in both directions, so tests never
 * see each other's verdicts.
 */
export const AGENT_RUNTIME_DURABILITY_READY_NEGATIVE_TTL_MS = 30_000

let durabilityReadyCache: { ready: boolean; observedAtMs: number } | null = null

/** Test seam. Never call this from production code — the cache is process-wide on purpose. */
export function resetAgentRuntimeDurabilityReadyCache(): void {
  durabilityReadyCache = null
}

export async function isAgentRuntimeDurabilityReady(input: {
  db: Kysely<Database>
  envSource?: NodeJS.ProcessEnv
  inspect?: SchemaInspector
  nowMs?: () => number
}): Promise<boolean> {
  const activationEnabled = parseBooleanishEnv(
    (input.envSource ?? process.env)[AGENT_RUNTIME_DURABILITY_ACTIVATION_ENV]
  )
  // Before any database use, deliberately: the disabled branch must be reachable with a handle that
  // cannot be queried, because that is the branch the live processes are on.
  if (!activationEnabled) return false

  const injected = Boolean(input.inspect ?? input.envSource)
  const nowMs = input.nowMs ?? Date.now
  if (!injected && durabilityReadyCache) {
    if (durabilityReadyCache.ready) return true
    if (
      nowMs() - durabilityReadyCache.observedAtMs <
      AGENT_RUNTIME_DURABILITY_READY_NEGATIVE_TTL_MS
    ) {
      return false
    }
  }

  // `resolveAgentRuntimeSchemaReadiness` already converts an inspection failure into `ready: false`,
  // so this cannot throw into a producer.
  const readiness = await resolveAgentRuntimeSchemaReadiness(input)
  if (!injected) durabilityReadyCache = { ready: readiness.ready, observedAtMs: nowMs() }
  return readiness.ready
}

/**
 * Fail-closed entry fence for **one** durable P06–P11 code path.
 *
 * This is where the durability gate lives now. It used to sit on
 * `canonicalAgentLoopStrategy.execute`, i.e. in front of *every* AI-employee turn — chat, task and
 * chore alike — even though almost nothing behind that entry is durable-schema code. Because
 * `AGENT_RUNTIME_DURABILITY_ENABLED` is set nowhere, readiness is permanently `activation_disabled`
 * and the universal placement therefore threw before any work happened, which took the whole
 * AI-employee product down. The protection itself is real, so it is relocated rather than removed:
 * every code path that still names a P06–P11 relation or column now refuses individually.
 *
 * `path` is a stable identifier for the refusing path. It exists so an operator reading the error
 * can tell *which* durable mechanic was attempted, instead of only that "durability" was
 * unavailable.
 */
export async function assertAgentRuntimeDurabilityAvailable(input: {
  db: Kysely<Database>
  path: string
  envSource?: NodeJS.ProcessEnv
  inspect?: SchemaInspector
}): Promise<void> {
  const readiness = await resolveAgentRuntimeSchemaReadiness(input)
  if (readiness.ready) return

  // Leave a signature in the logs. The outage this rescope ends ran for three days on `dev` without
  // producing a single searchable line: no `AGENT_RUNTIME_SCHEMA_UNAVAILABLE`, no agent-runtime
  // `42703` / `42P01`, in either `sara-core-dev-preview` or `sara-core-worker-dev`. Only the HTTP
  // 400 was ever visible, and only to whoever happened to make the request. A refusal that leaves
  // no trace is indistinguishable from no refusal, so every fenced path now says which mechanic
  // was attempted and why it was declined — under a fixed token, so it is findable by someone who
  // does not already suspect the problem.
  console.error(`[Agent runtime] ${AGENT_RUNTIME_DURABILITY_REFUSED_TOKEN}`, {
    event: AGENT_RUNTIME_DURABILITY_REFUSED_TOKEN,
    code: 'AGENT_RUNTIME_SCHEMA_UNAVAILABLE',
    durable_path: input.path,
    reason: readiness.reason,
    activation_env: AGENT_RUNTIME_DURABILITY_ACTIVATION_ENV,
    activation_enabled: readiness.activationEnabled,
    missing_requirements: readiness.missingRequirements.slice(0, 20),
  })
  throw new AgentRuntimeSchemaUnavailableError(readiness, input.path)
}
