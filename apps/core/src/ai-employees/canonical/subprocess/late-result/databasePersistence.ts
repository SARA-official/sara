import { sql, type Kysely, type Transaction } from 'kysely'
import { z } from 'zod'

import type { Database } from '../../../../config/database'
import {
  SUBPROCESS_LATE_RESULT_LEDGER_SCHEMA_UNAVAILABLE,
  type LatePostCancellationAppendOutcome,
  type LatePostCancellationLedgerEntry,
  type LatePostCancellationLedgerPersistencePort,
  type RecordLatePostCancellationResultInput,
  type RecordLatePostCancellationResultOutcome,
} from './contracts'
import { LatePostCancellationLedgerService } from './service'

type LateResultDatabase = Kysely<Database> | Transaction<Database>

/**
 * Fixed log token for a late result that could not be retained because the additive relation is
 * missing or weaker than reviewed. `grep SUBPROCESS_LATE_RESULT_LEDGER_REFUSED` finds every refusal.
 */
export const SUBPROCESS_LATE_RESULT_LEDGER_REFUSED_TOKEN =
  'SUBPROCESS_LATE_RESULT_LEDGER_REFUSED' as const

const LATE_RESULT_RELATION = 'agent_subprocess_late_result'
const LATE_RESULT_QUALIFIED_RELATION = `public.${LATE_RESULT_RELATION}`

export const LATE_POST_CANCELLATION_LEDGER_REQUIRED_COLUMNS = Object.freeze({
  id: 'uuid',
  tenant_id: 'uuid',
  dispatch_id: 'uuid',
  subprocess_id: 'uuid',
  cancelled_result_id: 'uuid',
  authoritative_terminal_status: 'text',
  late_result_id: 'uuid',
  schema_version: 'text',
  late_result_json: 'jsonb',
  cancellation_idempotency_key: 'text',
  cancellation_correlation_id: 'text',
  dispatch_correlation_id: 'text',
  observed_at: 'timestamp with time zone',
  observation_source: 'text',
  runtime_run_id: 'uuid',
  runtime_step_id: 'uuid',
  producer_attempt: 'integer',
  late_result_identity_sha256: 'text',
  content_sha256: 'text',
  idempotency_key: 'text',
  created_at: 'timestamp with time zone',
} as const)

/** The winner FK is the atomic cancellation proof; the unique keys carry replay classification. */
export const LATE_POST_CANCELLATION_LEDGER_REQUIRED_CONSTRAINTS = Object.freeze([
  'agent_subprocess_late_result_cancelled_winner_fk',
  'agent_subprocess_late_result_dispatch_fk',
  'agent_subprocess_late_result_tenant_result_uq',
  'agent_subprocess_late_result_tenant_identity_uq',
  'agent_subprocess_late_result_tenant_idempotency_uq',
])

export const LATE_POST_CANCELLATION_LEDGER_REQUIRED_POLICIES = Object.freeze([
  'agent_subprocess_late_result_tenant_select_v1',
  'agent_subprocess_late_result_tenant_insert_v1',
])

export const LATE_POST_CANCELLATION_LEDGER_REQUIRED_TRIGGERS = Object.freeze([
  'agent_subprocess_late_result_immutable_v1',
])

export interface LatePostCancellationLedgerSchemaInspection {
  schemaReady: boolean
  missingRequirements: string[]
}

/**
 * Read-only census of the one additive relation this adapter writes, in the same shape as the
 * agent-runtime durability census: typed columns, constraints, forced tenant RLS, policies, and the
 * immutability trigger. A partially applied or weakened relation is not ready.
 *
 * It is deliberately not part of `inspectAgentRuntimeDurabilitySchema`: a missing late-result
 * ledger must stop only late-result retention, never P10/P11 spawn, cancel, or result delivery.
 */
export async function inspectLatePostCancellationLedgerSchema(
  db: LateResultDatabase
): Promise<LatePostCancellationLedgerSchemaInspection> {
  const relation = await sql<{ rls_enabled: boolean; rls_forced: boolean }>`
    SELECT relation.relrowsecurity AS rls_enabled,
           relation.relforcerowsecurity AS rls_forced
    FROM pg_catalog.pg_class AS relation
    INNER JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'public'
      AND relation.relname = ${LATE_RESULT_RELATION}
      AND relation.relkind = 'r'
  `.execute(db)
  const security = relation.rows[0]
  if (!security) {
    return {
      schemaReady: false,
      missingRequirements: [`relation:${LATE_RESULT_QUALIFIED_RELATION}`],
    }
  }

  const columns = await sql<{ column_name: string; data_type: string }>`
    SELECT attribute.attname AS column_name,
           pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) AS data_type
    FROM pg_catalog.pg_attribute AS attribute
    WHERE attribute.attrelid = to_regclass(${LATE_RESULT_QUALIFIED_RELATION})
      AND attribute.attnum > 0
      AND NOT attribute.attisdropped
  `.execute(db)
  const constraints = await sql<{ name: string; is_valid: boolean }>`
    SELECT constraint_record.conname AS name, constraint_record.convalidated AS is_valid
    FROM pg_catalog.pg_constraint AS constraint_record
    WHERE constraint_record.conrelid = to_regclass(${LATE_RESULT_QUALIFIED_RELATION})
  `.execute(db)
  const policies = await sql<{ name: string }>`
    SELECT policy.polname AS name
    FROM pg_catalog.pg_policy AS policy
    WHERE policy.polrelid = to_regclass(${LATE_RESULT_QUALIFIED_RELATION})
  `.execute(db)
  const triggers = await sql<{ name: string; enabled: string }>`
    SELECT trigger_record.tgname AS name, trigger_record.tgenabled AS enabled
    FROM pg_catalog.pg_trigger AS trigger_record
    WHERE trigger_record.tgrelid = to_regclass(${LATE_RESULT_QUALIFIED_RELATION})
      AND NOT trigger_record.tgisinternal
  `.execute(db)

  const missingRequirements: string[] = []
  if (!security.rls_enabled || !security.rls_forced) {
    missingRequirements.push(`forced-rls:${LATE_RESULT_RELATION}`)
  }
  const observedColumns = new Map(columns.rows.map((row) => [row.column_name, row.data_type]))
  for (const [columnName, expectedType] of Object.entries(
    LATE_POST_CANCELLATION_LEDGER_REQUIRED_COLUMNS
  )) {
    if (observedColumns.get(columnName) !== expectedType) {
      missingRequirements.push(`column:${LATE_RESULT_RELATION}.${columnName}:${expectedType}`)
    }
  }
  const validConstraints = new Set(
    constraints.rows.filter((row) => row.is_valid).map((row) => row.name)
  )
  for (const name of LATE_POST_CANCELLATION_LEDGER_REQUIRED_CONSTRAINTS) {
    if (!validConstraints.has(name)) missingRequirements.push(`constraint:${name}`)
  }
  const observedPolicies = new Set(policies.rows.map((row) => row.name))
  for (const name of LATE_POST_CANCELLATION_LEDGER_REQUIRED_POLICIES) {
    if (!observedPolicies.has(name)) {
      missingRequirements.push(`policy:${LATE_RESULT_RELATION}.${name}`)
    }
  }
  const enabledTriggers = new Set(
    triggers.rows.filter((row) => row.enabled !== 'D').map((row) => row.name)
  )
  for (const name of LATE_POST_CANCELLATION_LEDGER_REQUIRED_TRIGGERS) {
    if (!enabledTriggers.has(name)) missingRequirements.push(`trigger:${name}`)
  }

  missingRequirements.sort()
  return { schemaReady: missingRequirements.length === 0, missingRequirements }
}

/** Never throws: an inspection failure is reported as not ready, never as retained. */
export async function resolveLatePostCancellationLedgerReadiness(
  db: LateResultDatabase
): Promise<LatePostCancellationLedgerSchemaInspection> {
  try {
    return await inspectLatePostCancellationLedgerSchema(db)
  } catch {
    return { schemaReady: false, missingRequirements: ['census:inspection_failed'] }
  }
}

/**
 * The cancellation authority journals every committed cancellation in `action_log` together with the
 * immutable cancelled result it created. This reads that exact binding. The append transaction
 * re-reads it before inserting, so a caller-supplied cancellation key is never trusted on its own.
 */
export async function loadCancellationJournalBinding(
  db: LateResultDatabase,
  input: {
    tenantId: string
    cancelledResultId: string
    expectedDispatch?: {
      subprocessId: string
      parentSessionId: string
      ownerEmployeeId: string
      childSessionId: string
    }
  }
): Promise<{ idempotencyKey: string; correlationId: string } | null> {
  // Preserve the model-cancel binding query and behavior exactly. Human UI actions have a distinct
  // source and are accepted only after their full journal object and actor binding are validated.
  const result = await sql<{ idempotency_key: string | null; correlation_id: string | null }>`
    SELECT result_json -> 'subprocess_authority' -> 'action' ->> 'idempotencyKey' AS idempotency_key,
           result_json -> 'subprocess_authority' -> 'action' ->> 'correlationId' AS correlation_id
    FROM public.action_log
    WHERE tenant_id = ${input.tenantId}::uuid
      AND source = 'agent'
      AND result_json -> 'subprocess_authority' -> 'action' -> 'cancellationState' ->> 'resultId'
        = ${input.cancelledResultId}
    ORDER BY created_at ASC, id ASC
    LIMIT 1
  `.execute(db)
  const binding = result.rows[0]
  if (binding) {
    if (!binding.idempotency_key || !binding.correlation_id) return null
    return { idempotencyKey: binding.idempotency_key, correlationId: binding.correlation_id }
  }

  const humanJournal = await sql<{
    id: string
    source: string
    actor_type: string
    actor_id: string | null
    idempotency_key: string | null
    action: unknown
  }>`
    SELECT id,
           source,
           actor_type,
           actor_id,
           idempotency_key,
           result_json -> 'subprocess_authority' -> 'action' AS action
    FROM public.action_log
    WHERE tenant_id = ${input.tenantId}::uuid
      AND source = 'ui'
      AND result_json -> 'subprocess_authority' -> 'action' -> 'cancellationState' ->> 'resultId'
        = ${input.cancelledResultId}
    ORDER BY created_at ASC, id ASC
    LIMIT 1
  `.execute(db)
  const row = humanJournal.rows[0]
  if (
    !row ||
    row.source !== 'ui' ||
    row.actor_type !== 'user' ||
    input.expectedDispatch === undefined
  ) {
    return null
  }

  const parsed = humanSubprocessCancellationActionSchema.safeParse(row.action)
  if (!parsed.success) return null
  const action = parsed.data
  if (
    action.actionLogId !== row.id ||
    action.idempotencyKey !== row.idempotency_key ||
    action.actor.userId !== row.actor_id ||
    action.target.tenantId !== input.tenantId ||
    action.cancellationState.resultId !== input.cancelledResultId ||
    action.cancellationState.actionLogRef !== `action_log:${row.id}` ||
    action.target.subprocessId !== input.expectedDispatch.subprocessId ||
    action.target.parentSessionId !== input.expectedDispatch.parentSessionId ||
    action.target.ownerEmployeeId !== input.expectedDispatch.ownerEmployeeId ||
    action.target.childSessionId !== input.expectedDispatch.childSessionId
  ) {
    return null
  }

  return { idempotencyKey: action.idempotencyKey, correlationId: action.correlationId }
}

/** Local strict mirror for the UI-only action needed to bind a late result to its cancellation. */
const humanSubprocessCancellationActionSchema = z
  .object({
    type: z.literal('coreengine.subprocess.human_cancel'),
    actionLogId: z.string().uuid(),
    idempotencyKey: z.string().regex(/^[0-9a-f]{64}$/),
    correlationId: z
      .string()
      .min(1)
      .max(1_024)
      .refine((value) => value === value.trim()),
    actor: z.object({ userId: z.string().uuid() }).strict(),
    target: z
      .object({
        tenantId: z.string().uuid(),
        subprocessId: z.string().uuid(),
        parentSessionId: z.string().uuid(),
        childSessionId: z.string().uuid(),
        taskId: z.string().uuid(),
        ownerEmployeeId: z.string().uuid(),
        expectedCancellationVersion: z.number().int().nonnegative(),
        nextCancellationVersion: z.number().int().positive(),
      })
      .strict(),
    cancellationState: z
      .object({
        resultId: z.string().uuid(),
        terminalStatus: z.literal('cancelled'),
        outboxState: z.literal('pending'),
        reason: z
          .string()
          .min(1)
          .max(512)
          .refine((value) => value.trim().length > 0),
        actionLogRef: z.string().regex(/^action_log:[0-9a-f-]{36}$/),
      })
      .strict(),
    policyEvidence: z
      .object({
        decision: z.literal('allow'),
        policy_key: z.literal('core.agent_coordination.subprocess.human_cancel.v1'),
        authority: z.literal('coreengine'),
        authorization: z.enum(['task_owner', 'tenant_admin']),
        target_scope: z.literal('parent_task_assigned_employee_subprocess_only'),
      })
      .strict(),
  })
  .strict()
  .refine(
    (action) =>
      action.target.nextCancellationVersion === action.target.expectedCancellationVersion + 1 &&
      action.correlationId ===
        `${action.target.subprocessId}:subprocess.human_cancel:${action.actor.userId}`,
    'human cancellation version and correlation must match the canonical action'
  )

/**
 * Productive append adapter. Inside one transaction it re-proves the dispatch, the journaled
 * cancellation binding, and the tenant's immutable cancelled winner, then appends exactly one
 * evidence row; the table's winner foreign key makes the winner proof atomic at insert time. It never
 * updates terminal state, schedules delivery, emits an event, or writes a second result outbox.
 */
export class DatabaseLatePostCancellationLedgerPersistence implements LatePostCancellationLedgerPersistencePort {
  constructor(private readonly db: LateResultDatabase) {}

  async appendIfCancellationStillAuthoritative(input: {
    expectedCancelledTerminal: {
      tenant_id: string
      dispatch_id: string
      subprocess_id: string
      cancelled_result_id: string
      terminal_status: 'cancelled'
      cancellation_idempotency_key: string
      cancellation_correlation_id: string
    }
    entry: Readonly<LatePostCancellationLedgerEntry>
    appendOnly: true
  }): Promise<Readonly<LatePostCancellationAppendOutcome>> {
    return inTransaction(this.db, async (trx) => {
      const expected = input.expectedCancelledTerminal
      const entry = input.entry
      if (
        expected.tenant_id !== entry.tenant_id ||
        expected.dispatch_id !== entry.dispatch_id ||
        expected.subprocess_id !== entry.subprocess_id ||
        expected.cancelled_result_id !== entry.cancelled_result_ref.ref_id ||
        expected.cancellation_idempotency_key !== entry.cancellation_idempotency_key ||
        expected.cancellation_correlation_id !== entry.cancellation_correlation_id
      ) {
        return conflict('cancelled_terminal_mismatch')
      }

      const dispatch = await trx
        .selectFrom('agent_subprocess_dispatch')
        .select(['id', 'parent_session_id', 'owner_employee_id', 'child_session_id'])
        .where('tenant_id', '=', expected.tenant_id)
        .where('id', '=', expected.dispatch_id)
        .executeTakeFirst()
      if (!dispatch || dispatch.id !== expected.subprocess_id) {
        return conflict('cancelled_terminal_mismatch')
      }

      const journal = await loadCancellationJournalBinding(trx, {
        tenantId: expected.tenant_id,
        cancelledResultId: expected.cancelled_result_id,
        expectedDispatch: {
          subprocessId: expected.subprocess_id,
          parentSessionId: dispatch.parent_session_id,
          ownerEmployeeId: dispatch.owner_employee_id,
          childSessionId: dispatch.child_session_id,
        },
      })
      if (
        !journal ||
        journal.idempotencyKey !== expected.cancellation_idempotency_key ||
        journal.correlationId !== expected.cancellation_correlation_id
      ) {
        return conflict('cancelled_terminal_mismatch')
      }

      // Last read before the insert, and deliberately unlocked: it only classifies a mismatch as a
      // typed conflict. Atomicity comes from the winner foreign key, whose KEY SHARE check at insert
      // time holds the cancelled row until commit. That lock is held only for this short append; a
      // concurrent delivery lease (FOR UPDATE SKIP LOCKED) skips the row meanwhile and a fenced
      // acknowledgement (FOR UPDATE) waits for it. Neither can deadlock with this transaction, which
      // locks nothing else those paths take. `terminal_status` is immutable, so the read cannot
      // go stale in a way the foreign key would not also reject.
      const cancelledWinner = await trx
        .selectFrom('agent_subprocess_result')
        .select(['id', 'subprocess_id', 'terminal_status'])
        .where('tenant_id', '=', expected.tenant_id)
        .where('id', '=', expected.cancelled_result_id)
        .executeTakeFirst()
      if (
        !cancelledWinner ||
        cancelledWinner.subprocess_id !== expected.subprocess_id ||
        cancelledWinner.terminal_status !== 'cancelled'
      ) {
        return conflict('cancelled_terminal_mismatch')
      }

      const inserted = await sql<{ late_result_id: string }>`
        INSERT INTO public.agent_subprocess_late_result (
          tenant_id,
          dispatch_id,
          subprocess_id,
          cancelled_result_id,
          authoritative_terminal_status,
          late_result_id,
          schema_version,
          late_result_json,
          cancellation_idempotency_key,
          cancellation_correlation_id,
          dispatch_correlation_id,
          observed_at,
          observation_source,
          runtime_run_id,
          runtime_step_id,
          producer_attempt,
          late_result_identity_sha256,
          content_sha256,
          idempotency_key
        ) VALUES (
          ${entry.tenant_id}::uuid,
          ${entry.dispatch_id}::uuid,
          ${entry.subprocess_id}::uuid,
          ${entry.cancelled_result_ref.ref_id}::uuid,
          'cancelled',
          ${entry.late_result_ref.ref_id}::uuid,
          ${entry.schema_version},
          ${JSON.stringify(entry.late_result)}::jsonb,
          ${entry.cancellation_idempotency_key},
          ${entry.cancellation_correlation_id},
          ${entry.dispatch_correlation_id},
          ${entry.metadata.observed_at}::timestamptz,
          ${entry.metadata.source},
          ${entry.metadata.runtime_run_id}::uuid,
          ${entry.metadata.runtime_step_id}::uuid,
          ${entry.metadata.producer_attempt},
          ${entry.late_result_identity_sha256},
          ${entry.content_sha256},
          ${entry.idempotency_key}
        )
        ON CONFLICT DO NOTHING
        RETURNING late_result_id
      `.execute(trx)
      if (inserted.rows.length === 1) return receipt('appended', entry)

      const existing = await sql<PersistedLateResultIdentity>`
        SELECT cancelled_result_id,
               late_result_id,
               cancellation_idempotency_key,
               cancellation_correlation_id,
               dispatch_correlation_id,
               late_result_identity_sha256,
               content_sha256,
               idempotency_key
        FROM public.agent_subprocess_late_result
        WHERE tenant_id = ${entry.tenant_id}::uuid
          AND (
            late_result_id = ${entry.late_result_ref.ref_id}::uuid
            OR late_result_identity_sha256 = ${entry.late_result_identity_sha256}
            OR idempotency_key = ${entry.idempotency_key}
          )
        ORDER BY created_at, id
      `.execute(trx)

      const identityMatch = existing.rows.find(
        (row) =>
          row.late_result_id === entry.late_result_ref.ref_id ||
          row.late_result_identity_sha256 === entry.late_result_identity_sha256
      )
      if (identityMatch) {
        return matchesExactReplay(identityMatch, entry)
          ? receipt('duplicate', entry)
          : conflict('late_result_identity_mismatch')
      }
      return conflict('idempotency_collision')
    })
  }
}

type PersistedLateResultIdentity = {
  cancelled_result_id: string
  late_result_id: string
  cancellation_idempotency_key: string
  cancellation_correlation_id: string
  dispatch_correlation_id: string
  late_result_identity_sha256: string
  content_sha256: string
  idempotency_key: string
}

/**
 * The only productive binding of the late-result ledger. The census runs first. When the relation is
 * missing or weakened nothing is written anywhere else, the cancellation stays the terminal and
 * delivery winner, a fixed token is logged, and the caller receives a typed `unavailable` outcome
 * naming what is missing.
 */
export async function recordLatePostCancellationResultInDatabase(
  db: LateResultDatabase,
  input: Readonly<RecordLatePostCancellationResultInput>
): Promise<Readonly<RecordLatePostCancellationResultOutcome>> {
  const readiness = await resolveLatePostCancellationLedgerReadiness(db)
  if (!readiness.schemaReady) {
    const missingRequirements = Object.freeze(readiness.missingRequirements.slice(0, 20))
    console.error(`[Subprocess] ${SUBPROCESS_LATE_RESULT_LEDGER_REFUSED_TOKEN}`, {
      event: SUBPROCESS_LATE_RESULT_LEDGER_REFUSED_TOKEN,
      code: SUBPROCESS_LATE_RESULT_LEDGER_SCHEMA_UNAVAILABLE,
      tenant_id: input.cancelledTerminal?.tenant_id ?? null,
      subprocess_id: input.cancelledTerminal?.subprocess_id ?? null,
      cancelled_result_id: input.cancelledTerminal?.cancelled_result_id ?? null,
      missing_requirements: missingRequirements,
    })
    return Object.freeze({
      status: 'unavailable',
      code: SUBPROCESS_LATE_RESULT_LEDGER_SCHEMA_UNAVAILABLE,
      missingRequirements,
      authoritativeTerminalStatus: 'cancelled',
      completionTransition: 'none',
      deliveryTransition: 'none',
    })
  }
  return new LatePostCancellationLedgerService({
    persistenceReady: true,
    persistence: new DatabaseLatePostCancellationLedgerPersistence(db),
  }).record(input)
}

async function inTransaction<T>(
  db: LateResultDatabase,
  operation: (trx: Transaction<Database>) => Promise<T>
): Promise<T> {
  if (db.isTransaction) return operation(db as Transaction<Database>)
  return db.transaction().execute(operation)
}

function matchesExactReplay(
  row: PersistedLateResultIdentity,
  entry: Readonly<LatePostCancellationLedgerEntry>
): boolean {
  return (
    row.cancelled_result_id === entry.cancelled_result_ref.ref_id &&
    row.late_result_id === entry.late_result_ref.ref_id &&
    row.cancellation_idempotency_key === entry.cancellation_idempotency_key &&
    row.cancellation_correlation_id === entry.cancellation_correlation_id &&
    row.dispatch_correlation_id === entry.dispatch_correlation_id &&
    row.late_result_identity_sha256 === entry.late_result_identity_sha256 &&
    row.content_sha256 === entry.content_sha256 &&
    row.idempotency_key === entry.idempotency_key
  )
}

function receipt(
  outcome: 'appended' | 'duplicate',
  entry: Readonly<LatePostCancellationLedgerEntry>
): Readonly<LatePostCancellationAppendOutcome> {
  return Object.freeze({
    outcome,
    idempotencyKey: entry.idempotency_key,
    lateResultIdentitySha256: entry.late_result_identity_sha256,
    contentSha256: entry.content_sha256,
  })
}

function conflict(
  reason: Extract<LatePostCancellationAppendOutcome, { outcome: 'conflict' }>['reason']
): Readonly<LatePostCancellationAppendOutcome> {
  return Object.freeze({ outcome: 'conflict', reason })
}
