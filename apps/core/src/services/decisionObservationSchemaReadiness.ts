import { sql, type Kysely } from 'kysely'

import type { Database } from '../config/database'

/**
 * Read-only census of the `decision_observation` relation.
 *
 * Purpose: make "is this applied?" a function call rather than an opinion. The relation is typed in
 * `config/database.ts` (`DecisionObservationTable`) and written by `DecisionObservationService`, but
 * as of this file's authoring it exists in no database and in no chain child — its design lives at
 * `docs/agent0826/draft-sql/DRAFT_decision_observation_v1.sql`.
 *
 * ## This file activates nothing
 *
 * It exposes no environment flag, no fence, and no `ready` verdict, and it is deliberately NOT part
 * of `ai-employees/canonical/runtime/schemaReadiness.ts`. That module's four `AGENT_RUNTIME_*`
 * constants are the agent-runtime durability registry: adding a relation to them enrolls it in the
 * verdict consumed by `assertAgentRuntimeDurabilityAvailable`, which would report an unapplied
 * relation as missing and take six live durable paths down. Capture activation, route registration
 * and any wiring of this census to a call path are P37's, behind the applied relation.
 *
 * ## What this census does NOT check
 *
 * Stated explicitly, because the activation package found the agent-runtime census to be a strict
 * subset of its own design — a table built to that census would report ready and reject every
 * insert (`docs/agent0826/activation/00-readiness-overview.md` §5). This one checks more than that
 * one does (it includes CHECK constraints and the freeze trigger, which are the whole point of the
 * relation), but it is still not a proof that the applied DDL equals the DRAFT. It does not verify:
 *
 * - nullability, defaults, or column order;
 * - the *bodies* of the CHECK constraints — only that a constraint of each name exists, so a
 *   constraint renamed-and-weakened, or one whose predicate was edited during chain staging, passes;
 * - the *body* of the freeze trigger function, its timing, or the operations it is attached to —
 *   only that a trigger of that name exists on the relation;
 * - the predicate of the partial index, or any index's column list and order;
 * - the two supporting IMMUTABLE functions and their ownership/EXECUTE grants;
 * - table and column grants (the absence of a DELETE grant is a design decision this cannot see);
 * - the `USING` / `WITH CHECK` expressions of the RLS policy — only that a policy of that name
 *   exists on a relation with RLS enabled and forced;
 * - the foreign key to `public.tenant`, and the relation owner.
 *
 * The only thing that proves the applied relation equals the design is applying the DRAFT in full
 * as the chain child, which is what the equivalent finding recommended for the six WS2/WS3/WS6
 * relations (activation decision D3).
 */

export const DECISION_OBSERVATION_RELATION = 'decision_observation'

/**
 * Column name to the exact `pg_catalog.format_type` rendering. These are the 22 columns of
 * `DecisionObservationTable` (`config/database.ts`), and the type strings were read back from a
 * throwaway database with the DRAFT applied — not written from memory.
 */
export const DECISION_OBSERVATION_REQUIRED_COLUMNS: Readonly<Record<string, string>> =
  Object.freeze({
    decision_id: 'uuid',
    tenant_id: 'uuid',
    user_id: 'uuid',
    occurred_at: 'timestamp with time zone',
    decision_family: 'text',
    situation_json: 'jsonb',
    options_json: 'jsonb',
    actual_choice: 'text',
    explicit_rationale: 'text',
    source_refs: 'text[]',
    object_refs: 'text[]',
    predicted_choice: 'text',
    predicted_ranking: 'text[]',
    prediction_confidence: 'double precision',
    decision_context_hash: 'text',
    prediction_model_version: 'text',
    predicted_at: 'timestamp with time zone',
    surprise_score: 'double precision',
    idempotency_key: 'text',
    capture_hash: 'text',
    schema_version: 'integer',
    created_at: 'timestamp with time zone',
  })

/**
 * `uq_decision_observation_tenant_idempotency` is load-bearing, not cosmetic: the writer's
 * `.onConflict(conflict.columns(['tenant_id', 'idempotency_key']))`
 * (`DecisionObservationService.ts:143`) infers its arbiter from a unique index on exactly those
 * columns. Without it, idempotent capture raises instead of de-duplicating.
 *
 * The activation package's warning applies here: an index name that exists only because PostgreSQL
 * auto-named a constraint is a fragile requirement. Both names below are written explicitly by the
 * DRAFT, except `decision_observation_pkey`, which is the auto-name for the `PRIMARY KEY` and is
 * therefore listed as a requirement a reviewer must not "tidy".
 */
export const DECISION_OBSERVATION_REQUIRED_UNIQUE_INDEXES: readonly string[] = Object.freeze([
  'decision_observation_pkey',
  'uq_decision_observation_tenant_idempotency',
])

/** Non-unique; serves the tenant-scoped list read path (`DecisionObservationService.list()`). */
export const DECISION_OBSERVATION_REQUIRED_INDEXES: readonly string[] = Object.freeze([
  'idx_decision_observation_tenant_recent',
])

export const DECISION_OBSERVATION_REQUIRED_POLICIES: readonly string[] = Object.freeze([
  'sara_app_tenant_isolation',
])

/**
 * Named CHECK constraints. Presence only — see the "does NOT check" list above.
 * `decision_observation_choice_in_options_check` and the prediction shape/bounds checks are what
 * make the corpus trustworthy to WS4b without re-validating every row.
 */
export const DECISION_OBSERVATION_REQUIRED_CONSTRAINTS: readonly string[] = Object.freeze([
  'decision_observation_choice_bounds_check',
  'decision_observation_choice_in_options_check',
  'decision_observation_family_check',
  'decision_observation_identity_bounds_check',
  'decision_observation_payload_shape_check',
  'decision_observation_prediction_bounds_check',
  'decision_observation_prediction_shape_check',
  'decision_observation_refs_check',
  'decision_observation_surprise_requires_prediction_check',
])

/** Spec O2.1's freeze rule is enforced here and nowhere else. Its absence is a silent failure. */
export const DECISION_OBSERVATION_REQUIRED_TRIGGERS: readonly string[] = Object.freeze([
  'decision_observation_freeze_guard_v1',
])

export interface DecisionObservationSchemaInspection {
  schemaReady: boolean
  missingRequirements: string[]
}

interface ColumnRow {
  column_name: string
  data_type: string
}

interface IndexRow {
  index_name: string
  is_unique: boolean
  is_valid: boolean
}

interface SecurityRow {
  rls_enabled: boolean
  rls_forced: boolean
}

interface NameRow {
  name: string
}

/**
 * Six read-only `pg_catalog` queries. No writes, no DDL, no transaction, and no error detail from
 * the database is surfaced to the caller.
 */
export async function inspectDecisionObservationSchema(
  db: Kysely<Database>
): Promise<DecisionObservationSchemaInspection> {
  const columns = await sql<ColumnRow>`
    SELECT
      attribute.attname AS column_name,
      pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) AS data_type
    FROM pg_catalog.pg_class AS relation
    INNER JOIN pg_catalog.pg_namespace AS namespace
      ON namespace.oid = relation.relnamespace
    INNER JOIN pg_catalog.pg_attribute AS attribute
      ON attribute.attrelid = relation.oid
    WHERE namespace.nspname = 'public'
      AND relation.relname = ${DECISION_OBSERVATION_RELATION}
      AND attribute.attnum > 0
      AND NOT attribute.attisdropped
  `.execute(db)

  const indexes = await sql<IndexRow>`
    SELECT
      index_relation.relname AS index_name,
      definition.indisunique AS is_unique,
      definition.indisvalid AS is_valid
    FROM pg_catalog.pg_index AS definition
    INNER JOIN pg_catalog.pg_class AS index_relation
      ON index_relation.oid = definition.indexrelid
    INNER JOIN pg_catalog.pg_class AS relation
      ON relation.oid = definition.indrelid
    INNER JOIN pg_catalog.pg_namespace AS namespace
      ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'public'
      AND relation.relname = ${DECISION_OBSERVATION_RELATION}
  `.execute(db)

  const security = await sql<SecurityRow>`
    SELECT
      relation.relrowsecurity AS rls_enabled,
      relation.relforcerowsecurity AS rls_forced
    FROM pg_catalog.pg_class AS relation
    INNER JOIN pg_catalog.pg_namespace AS namespace
      ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'public'
      AND relation.relname = ${DECISION_OBSERVATION_RELATION}
  `.execute(db)

  const policies = await sql<NameRow>`
    SELECT policy.polname AS name
    FROM pg_catalog.pg_policy AS policy
    INNER JOIN pg_catalog.pg_class AS relation
      ON relation.oid = policy.polrelid
    INNER JOIN pg_catalog.pg_namespace AS namespace
      ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'public'
      AND relation.relname = ${DECISION_OBSERVATION_RELATION}
  `.execute(db)

  const constraints = await sql<NameRow>`
    SELECT constraint_definition.conname AS name
    FROM pg_catalog.pg_constraint AS constraint_definition
    INNER JOIN pg_catalog.pg_class AS relation
      ON relation.oid = constraint_definition.conrelid
    INNER JOIN pg_catalog.pg_namespace AS namespace
      ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'public'
      AND relation.relname = ${DECISION_OBSERVATION_RELATION}
      AND constraint_definition.contype = 'c'
  `.execute(db)

  const triggers = await sql<NameRow>`
    SELECT trigger_definition.tgname AS name
    FROM pg_catalog.pg_trigger AS trigger_definition
    INNER JOIN pg_catalog.pg_class AS relation
      ON relation.oid = trigger_definition.tgrelid
    INNER JOIN pg_catalog.pg_namespace AS namespace
      ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'public'
      AND relation.relname = ${DECISION_OBSERVATION_RELATION}
      AND NOT trigger_definition.tgisinternal
  `.execute(db)

  const observedColumns = new Map(columns.rows.map((row) => [row.column_name, row.data_type]))
  const observedIndexes = new Map(indexes.rows.map((row) => [row.index_name, row]))
  const observedSecurity = security.rows[0]
  const observedPolicies = new Set(policies.rows.map((row) => row.name))
  const observedConstraints = new Set(constraints.rows.map((row) => row.name))
  const observedTriggers = new Set(triggers.rows.map((row) => row.name))
  const missingRequirements: string[] = []

  for (const [columnName, expectedType] of Object.entries(DECISION_OBSERVATION_REQUIRED_COLUMNS)) {
    if (observedColumns.get(columnName) !== expectedType) {
      missingRequirements.push(
        `column:${DECISION_OBSERVATION_RELATION}.${columnName}:${expectedType}`
      )
    }
  }

  for (const indexName of DECISION_OBSERVATION_REQUIRED_UNIQUE_INDEXES) {
    const observed = observedIndexes.get(indexName)
    if (!observed?.is_unique || !observed.is_valid) {
      missingRequirements.push(`unique-index:${indexName}`)
    }
  }

  for (const indexName of DECISION_OBSERVATION_REQUIRED_INDEXES) {
    const observed = observedIndexes.get(indexName)
    if (!observed?.is_valid) {
      missingRequirements.push(`index:${indexName}`)
    }
  }

  if (!observedSecurity?.rls_enabled || !observedSecurity.rls_forced) {
    missingRequirements.push(`forced-rls:${DECISION_OBSERVATION_RELATION}`)
  }

  for (const policyName of DECISION_OBSERVATION_REQUIRED_POLICIES) {
    if (!observedPolicies.has(policyName)) {
      missingRequirements.push(`policy:${DECISION_OBSERVATION_RELATION}.${policyName}`)
    }
  }

  for (const constraintName of DECISION_OBSERVATION_REQUIRED_CONSTRAINTS) {
    if (!observedConstraints.has(constraintName)) {
      missingRequirements.push(`constraint:${constraintName}`)
    }
  }

  for (const triggerName of DECISION_OBSERVATION_REQUIRED_TRIGGERS) {
    if (!observedTriggers.has(triggerName)) {
      missingRequirements.push(`trigger:${DECISION_OBSERVATION_RELATION}.${triggerName}`)
    }
  }

  missingRequirements.sort()
  return {
    schemaReady: missingRequirements.length === 0,
    missingRequirements,
  }
}
