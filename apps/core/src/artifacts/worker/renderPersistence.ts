/**
 * PPW-402 render pipeline — persisted claims against `artifact_render_operation`.
 *
 * The scan/claim/ACK predicate shapes are copied from
 * `ai-employees/canonical/subprocess/resultPersistence.ts` (:628-636 due-scan, :654-658 fenced
 * claim UPDATE, :894-898/:922-926 ACK/reschedule `WHERE outbox_state='delivering' AND lease_owner
 * AND lease_generation AND lease_until > statement_timestamp()`), projected onto the two machines
 * of the DDL: business claims move `state` via the `fence` CAS (never the lease trio), and the
 * completion notice moves `outbox_state` via the lease trio (V20260928180320:83-88). Freshness
 * authority is `statement_timestamp()`, not the caller's clock — a worker in the same generation
 * can therefore never commit after its lease expired (resultPersistence :898-900).
 *
 * No transaction here spans Chromium or storage uploads: `artifactRenderExecutor.ts` performs
 * those OUTSIDE these transactions and finalizes through the fenced updates below.
 */
import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import type { Kysely, Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { isAfterBackgroundProcessingCutoff } from '../../workers/processingCutoff'

import type { OutputFormat } from '../types'
import {
  ARTIFACT_RENDER_ATTEMPTS_EXHAUSTED,
  ArtifactRenderContractError,
  type ArtifactRenderError,
  type ArtifactRenderOperationState,
} from './types'
import {
  ArtifactRenderFenceError,
  decideArtifactRenderNoticeRetry,
  leaseArtifactRenderDelivery,
  leaseArtifactRenderOperation,
} from './renderOutbox'

/** The int8 fence arrives as a decimal string (node-pg has no int8 parser; see database.ts). */
export function fenceNumber(fence: string | number): number {
  const value = Number(fence)
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ArtifactRenderFenceError(`render fence is not a safe positive integer: ${fence}`)
  }
  return value
}

export interface ArtifactRenderOperationRowShape {
  id: string
  tenant_id: string
  artifact_id: string
  revision_id: string
  requested_formats_json: unknown
  state: ArtifactRenderOperationState
  fence: string | number
  attempt: number
  max_attempts: number
  next_attempt_at: Date
  lease_owner: string | null
  lease_generation: number
  lease_until: Date | null
  outbox_state: 'pending' | 'delivering' | 'delivered' | 'delivery_blocked'
  blocked_reason: string | null
  last_error: Record<string, unknown> | null
  idempotency_key: string
  causative_session_id: string | null
  causative_run_id: string | null
  causative_step_id: string | null
  created_by_user_id: string | null
  created_by_agent_id: string | null
  created_at: Date
  started_at: Date | null
  completed_at: Date | null
  delivered_at: Date | null
  updated_at: Date
}

const OPERATION_COLUMNS = [
  'id',
  'tenant_id',
  'artifact_id',
  'revision_id',
  'requested_formats_json',
  'state',
  'attempt',
  'max_attempts',
  'next_attempt_at',
  'lease_owner',
  'lease_generation',
  'lease_until',
  'outbox_state',
  'blocked_reason',
  'last_error',
  'idempotency_key',
  'causative_session_id',
  'causative_run_id',
  'causative_step_id',
  'created_by_user_id',
  'created_by_agent_id',
  'created_at',
  'started_at',
  'completed_at',
  'delivered_at',
  'updated_at',
  'fence',
] as const

/** Discovery join: the lane needs the owner (tenant context) and the type (renderer lookup). */
export interface DiscoveredArtifactRenderOperation extends ArtifactRenderOperationRowShape {
  owner_user_id: string
  artifact_type: 'chart' | 'diagram' | 'document' | 'presentation' | 'page'
}

/**
 * Due-scan mirroring the queue partial index `(state, next_attempt_at, id)
 * WHERE state IN ('queued','running')` (DDL :184-186). A stale `running` row is due when its
 * watchdog window (`next_attempt_at`, advanced on every claim) elapsed with attempt budget left.
 * Soft-deleted artifacts are filtered explicitly: the row stays for the audit trail, the work
 * itself is dead (identity migration :170 `deleted_at` tombstone).
 */
export async function discoverArtifactRenderOperations(
  db: Kysely<Database>,
  input: { now: Date; limit: number; processingCutoff?: string }
): Promise<DiscoveredArtifactRenderOperation[]> {
  let query = db
    .selectFrom('artifact_render_operation as operation')
    .innerJoin('artifact_instance as instance', (join) =>
      join
        .onRef('instance.tenant_id', '=', 'operation.tenant_id')
        .onRef('instance.id', '=', 'operation.artifact_id')
    )
    .select([
      ...OPERATION_COLUMNS.map((column) => `operation.${column}` as const),
      'instance.owner_user_id',
      'instance.artifact_type',
    ])
    .where('instance.deleted_at', 'is', null)
    .where('operation.state', 'in', ['queued', 'running'])
    .where('operation.next_attempt_at', '<=', input.now)
    .where('operation.attempt', '<', sql<number>`operation.max_attempts`)
  if (input.processingCutoff) {
    query = query.where('operation.created_at', '>', new Date(input.processingCutoff))
  }
  return query
    .orderBy('operation.next_attempt_at', 'asc')
    .orderBy('operation.id', 'asc')
    .limit(input.limit)
    .execute()
}

/**
 * Fence CAS claim (`queued -> running`, or stale-`running` reclaim): read the candidate under
 * FOR UPDATE SKIP LOCKED, advance `attempt`/`fence`/watchdog through the pure machine, and write
 * with `WHERE fence = $observed` — the exact UPDATE/returning shape of resultPersistence :652-666.
 * The lease trio stays untouched: it belongs to the completion notice (DDL :83-88).
 */
export async function claimArtifactRenderOperation(
  db: Kysely<Database>,
  input: {
    tenantId: string
    operationId: string
    now: Date
    leaseWindowMs: number
    processingCutoff?: string
  }
): Promise<ArtifactRenderOperationRowShape> {
  return db.transaction().execute(async (trx) => {
    let candidateQuery = trx
      .selectFrom('artifact_render_operation')
      .select(OPERATION_COLUMNS)
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.operationId)
      .forUpdate()
      .skipLocked()
    if (input.processingCutoff) {
      candidateQuery = candidateQuery.where('created_at', '>', new Date(input.processingCutoff))
    }
    const candidate = await candidateQuery.executeTakeFirst()
    if (!candidate) {
      throw new ArtifactRenderFenceError('render operation is locked by another claim or gone')
    }
    if (!isAfterBackgroundProcessingCutoff(candidate.created_at, input.processingCutoff)) {
      throw new ArtifactRenderFenceError('render operation predates the processing cutoff')
    }

    const observedFence = fenceNumber(candidate.fence)
    const decision = leaseArtifactRenderOperation({
      state: candidate.state,
      attempt: candidate.attempt,
      maxAttempts: candidate.max_attempts,
      nextAttemptAtMs: candidate.next_attempt_at.getTime(),
      fence: observedFence,
      nowMs: input.now.getTime(),
      leaseWindowMs: input.leaseWindowMs,
    })

    const updated = await trx
      .updateTable('artifact_render_operation')
      .set({
        state: 'running',
        attempt: decision.attempt,
        fence: String(decision.fence),
        next_attempt_at: new Date(decision.nextAttemptAtMs),
        ...(decision.startedAtMs === null ? {} : { started_at: new Date(decision.startedAtMs) }),
        updated_at: input.now,
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.operationId)
      .where('fence', '=', String(observedFence))
      .returning(OPERATION_COLUMNS)
      .executeTakeFirst()
    if (!updated) {
      throw new ArtifactRenderFenceError('render claim lost the fence race')
    }
    return updated
  })
}

/**
 * Failed attempt with budget left: keep `running`, push the watchdog out by the backoff delay so
 * the queue scan re-admits at `next_attempt_at` (the DDL forbids going back to `queued` once
 * `started_at` is set — state_shape_check :140-141).
 */
export async function rescheduleArtifactRenderOperation(
  db: Kysely<Database>,
  input: {
    tenantId: string
    operationId: string
    expectedFence: number
    now: Date
    delayMs: number
  }
): Promise<ArtifactRenderOperationRowShape> {
  const updated = await db
    .updateTable('artifact_render_operation')
    .set({
      next_attempt_at: new Date(input.now.getTime() + input.delayMs),
      fence: String(input.expectedFence + 1),
      updated_at: input.now,
    })
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.operationId)
    .where('state', '=', 'running')
    .where('fence', '=', String(input.expectedFence))
    .returning(OPERATION_COLUMNS)
    .executeTakeFirst()
  if (!updated) throw new ArtifactRenderFenceError('reschedule lost the fence')
  return updated
}

/** All requested formats sealed: `running -> succeeded` (CHECK: completed_at set, last_error NULL). */
export async function succeedArtifactRenderOperation(
  db: Kysely<Database>,
  input: { tenantId: string; operationId: string; expectedFence: number; now: Date }
): Promise<ArtifactRenderOperationRowShape> {
  const updated = await db
    .updateTable('artifact_render_operation')
    .set({
      state: 'succeeded',
      completed_at: input.now,
      // A prior failed attempt may have left diagnostics; `succeeded` requires last_error NULL.
      last_error: null,
      // The row leaves the business queue; hand `next_attempt_at` to the notice scan (outbox_idx).
      next_attempt_at: input.now,
      fence: String(input.expectedFence + 1),
      updated_at: input.now,
    })
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.operationId)
    .where('state', '=', 'running')
    .where('fence', '=', String(input.expectedFence))
    .returning(OPERATION_COLUMNS)
    .executeTakeFirst()
  if (!updated) throw new ArtifactRenderFenceError('terminal write lost the fence')
  return updated
}

/** Attempt budget exhausted: `running -> failed` with the structured {code,message,attempt}. */
export async function failArtifactRenderOperation(
  db: Kysely<Database>,
  input: {
    tenantId: string
    operationId: string
    expectedFence: number
    now: Date
    error: ArtifactRenderError
  }
): Promise<ArtifactRenderOperationRowShape> {
  const updated = await db
    .updateTable('artifact_render_operation')
    .set({
      state: 'failed',
      completed_at: input.now,
      last_error: sql`(${JSON.stringify(input.error)})::jsonb`,
      next_attempt_at: input.now,
      fence: String(input.expectedFence + 1),
      updated_at: input.now,
    })
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.operationId)
    .where('state', '=', 'running')
    .where('fence', '=', String(input.expectedFence))
    .returning(OPERATION_COLUMNS)
    .executeTakeFirst()
  if (!updated) throw new ArtifactRenderFenceError('terminal write lost the fence')
  return updated
}

/**
 * Crash-after-last-attempt sweeper (run from the lane's discover — the established housekeeping
 * seam: assetExtractLane.ts:38-43 sweeps `expireAbandonedDrafts`/`reconcilePolicyBlockedJobs`
 * the same way): a `running` row whose watchdog elapsed with the attempt budget spent can never
 * be claimed again, so it is failed here with `RENDER_ATTEMPTS_EXHAUSTED`. Postgres has no
 * UPDATE ... LIMIT, so the bounded set is a FOR UPDATE SKIP LOCKED subselect.
 */
export async function expireStaleArtifactRenderClaims(
  db: Kysely<Database>,
  input: { now: Date; limit: number; processingCutoff?: string }
): Promise<ArtifactRenderOperationRowShape[]> {
  let staleQuery = db
    .selectFrom('artifact_render_operation')
    .select('id')
    .where('state', '=', 'running')
    .where('next_attempt_at', '<=', input.now)
    .where(sql`attempt`, '>=', sql`max_attempts`)
  if (input.processingCutoff) {
    staleQuery = staleQuery.where('created_at', '>', new Date(input.processingCutoff))
  }
  const staleIds = await staleQuery
    .orderBy('next_attempt_at', 'asc')
    .orderBy('id', 'asc')
    .limit(input.limit)
    .forUpdate()
    .skipLocked()
    .execute()
  if (staleIds.length === 0) return []
  return db
    .updateTable('artifact_render_operation')
    .set({
      state: 'failed',
      completed_at: input.now,
      last_error: sql`(${JSON.stringify({
        code: ARTIFACT_RENDER_ATTEMPTS_EXHAUSTED,
        message: 'render attempts exhausted while the claim was running; worker died mid-attempt',
      })})::jsonb`,
      next_attempt_at: input.now,
      // Advance by exactly one wherever the fence stands; relative form stays CAS-clean.
      fence: sql`fence + 1`,
      updated_at: input.now,
    })
    .where(
      'id',
      'in',
      staleIds.map((row) => row.id)
    )
    .returning(OPERATION_COLUMNS)
    .execute()
}

// --- durable enqueue ----------------------------------------------------------------------

/**
 * The create path's operation insert (ppw-103 §6: `TX(Operation/Outbox)` — one durable render
 * operation per requested format set, DDL header :4). `UNIQUE (tenant_id, idempotency_key)`
 * (V20260928180320:104-105) makes the request replay-safe: `ON CONFLICT DO NOTHING` plus
 * re-read mirrors the `atomic_unit_outbox` writer idiom (AtomicUnitStore.ts:1396-1407) and
 * returns the ORIGINAL row on replay — a retried tool call never doubles the render work.
 */
export async function createArtifactRenderOperation(
  db: Kysely<Database>,
  input: {
    tenantId: string
    artifactId: string
    revisionId: string
    formats: readonly OutputFormat[]
    idempotencyKey: string
    maxAttempts?: number
    causative?: { session_id: string | null; run_id: string | null; step_id: string | null }
    createdByUserId?: string | null
    createdByAgentId?: string | null
    now: Date
  }
): Promise<ArtifactRenderOperationRowShape> {
  const key = input.idempotencyKey.trim()
  if (key.length === 0 || key.length > 256) {
    throw new ArtifactRenderContractError('render idempotency key must be 1-256 characters')
  }
  if (input.formats.length < 1 || input.formats.length > 5) {
    throw new ArtifactRenderContractError('one render operation carries 1-5 requested formats')
  }
  for (const format of input.formats) {
    if (!ALL_RENDER_OUTPUT_FORMATS.includes(format)) {
      throw new ArtifactRenderContractError(
        `"${format}" is outside the closed output format vocabulary`
      )
    }
  }
  const maxAttempts = input.maxAttempts ?? 3
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) {
    throw new ArtifactRenderContractError('max_attempts must be an integer between 1 and 10')
  }
  const causative = normalizeCausalTriple(input.causative)

  const inserted = await db
    .insertInto('artifact_render_operation')
    .values({
      id: randomUUID(),
      tenant_id: input.tenantId,
      artifact_id: input.artifactId,
      revision_id: input.revisionId,
      requested_formats_json: sql`${JSON.stringify([...input.formats])}::jsonb`,
      state: 'queued',
      fence: 1,
      attempt: 0,
      max_attempts: maxAttempts,
      next_attempt_at: input.now,
      outbox_state: 'pending',
      idempotency_key: key,
      causative_session_id: causative.session_id,
      causative_run_id: causative.run_id,
      causative_step_id: causative.step_id,
      created_by_user_id: input.createdByUserId ?? null,
      created_by_agent_id: input.createdByAgentId ?? null,
      created_at: input.now,
      updated_at: input.now,
    })
    .onConflict((oc) => oc.columns(['tenant_id', 'idempotency_key']).doNothing())
    .returning(OPERATION_COLUMNS)
    .executeTakeFirst()
  if (inserted) return inserted

  return db
    .selectFrom('artifact_render_operation')
    .select(OPERATION_COLUMNS)
    .where('tenant_id', '=', input.tenantId)
    .where('idempotency_key', '=', key)
    .executeTakeFirstOrThrow()
}

const ALL_RENDER_OUTPUT_FORMATS: readonly OutputFormat[] = ['svg', 'png', 'pdf', 'docx', 'pptx', 'xlsx']

/**
 * The DDL `causal_shape_check` admits exactly three joint shapes (V20260928180320:171-176);
 * a partial triple persists as absent — same normalization discipline as the identity service.
 */
function normalizeCausalTriple(
  causative:
    | { session_id: string | null; run_id: string | null; step_id: string | null }
    | undefined
): { session_id: string | null; run_id: string | null; step_id: string | null } {
  const session = causative?.session_id ?? null
  const run = causative?.run_id ?? null
  const step = causative?.step_id ?? null
  if (session === null || run === null) return { session_id: null, run_id: null, step_id: null }
  return { session_id: session, run_id: run, step_id: step }
}

// --- completion notice (outbox machine) -----------------------------------------------------

/** Lease result the notice deliverer carries; the trio is the fence for every later write. */
export interface LeasedArtifactRenderNotice {
  operation: ArtifactRenderOperationRowShape
  lease: { owner: string; generation: number; expiresAt: Date }
}

/**
 * Due-scan for the completion notice: only terminal business rows qualify (a running render and
 * a pending notice must never fight over one lease pair, DDL :83-88), and only the notice
 * predicate `(pending AND next_attempt_at<=now) OR (delivering AND lease_until<=now)` — the
 * exact disjunction of resultPersistence :628-636.
 */
export async function leaseNextArtifactRenderNotice(
  db: Kysely<Database>,
  input: {
    now: Date
    leaseOwner: string
    leaseDurationMs: number
    tenantId?: string
    operationId?: string
    processingCutoff?: string
  }
): Promise<LeasedArtifactRenderNotice | null> {
  return db.transaction().execute(async (trx) => {
    let candidateQuery = trx
      .selectFrom('artifact_render_operation')
      .select(OPERATION_COLUMNS)
      .where('state', 'in', ['succeeded', 'failed', 'cancelled'])
      .where((eb) =>
        eb.or([
          eb.and([eb('outbox_state', '=', 'pending'), eb('next_attempt_at', '<=', input.now)]),
          eb.and([eb('outbox_state', '=', 'delivering'), eb('lease_until', '<=', input.now)]),
        ])
      )
      .orderBy('next_attempt_at', 'asc')
      .orderBy('id', 'asc')
      .forUpdate()
      .skipLocked()
    if (input.tenantId) candidateQuery = candidateQuery.where('tenant_id', '=', input.tenantId)
    if (input.operationId) candidateQuery = candidateQuery.where('id', '=', input.operationId)
    if (input.processingCutoff) {
      candidateQuery = candidateQuery.where('created_at', '>', new Date(input.processingCutoff))
    }
    const candidate = await candidateQuery.executeTakeFirst()
    if (!candidate) return null

    const outbox = leaseArtifactRenderDelivery({
      outbox: {
        state: candidate.outbox_state,
        nextAttemptAtMs: candidate.next_attempt_at.getTime(),
        lease:
          candidate.lease_generation > 0 || candidate.lease_owner !== null
            ? {
                owner: candidate.lease_owner ?? '',
                generation: candidate.lease_generation,
                expiresAtMs: candidate.lease_until?.getTime() ?? 0,
              }
            : null,
        deliveredAtMs: candidate.delivered_at?.getTime() ?? null,
        blockedReason: candidate.blocked_reason,
      },
      owner: input.leaseOwner,
      nowMs: input.now.getTime(),
      leaseDurationMs: input.leaseDurationMs,
    })
    if (outbox.lease === null) {
      throw new ArtifactRenderFenceError('notice lease machine produced no lease')
    }
    const lease = outbox.lease

    const updated = await trx
      .updateTable('artifact_render_operation')
      .set({
        outbox_state: 'delivering',
        lease_owner: lease.owner,
        lease_generation: lease.generation,
        lease_until: new Date(lease.expiresAtMs),
        blocked_reason: null,
        fence: sql`fence + 1`,
        updated_at: input.now,
      })
      .where('tenant_id', '=', candidate.tenant_id)
      .where('id', '=', candidate.id)
      .where('outbox_state', '=', candidate.outbox_state)
      .where('lease_generation', '=', candidate.lease_generation)
      .returning(OPERATION_COLUMNS)
      .executeTakeFirst()
    if (!updated) {
      throw new ArtifactRenderFenceError('completion notice lost the lease generation race')
    }
    return {
      operation: updated,
      lease: {
        owner: lease.owner,
        generation: lease.generation,
        expiresAt: new Date(lease.expiresAtMs),
      },
    }
  })
}

async function loadFencedNotice(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    operationId: string
    leaseOwner: string
    leaseGeneration: number
  }
): Promise<ArtifactRenderOperationRowShape> {
  const row = await trx
    .selectFrom('artifact_render_operation')
    .select(OPERATION_COLUMNS)
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.operationId)
    .where('outbox_state', '=', 'delivering')
    .where('lease_owner', '=', input.leaseOwner)
    .where('lease_generation', '=', input.leaseGeneration)
    // Delivery authority is the database write time, not the caller's clock (:898-900 pattern).
    .where('lease_until', '>', sql<Date>`statement_timestamp()`)
    .forUpdate()
    .executeTakeFirst()
  if (!row) throw new ArtifactRenderFenceError('completion notice lease is no longer active')
  return row
}

/**
 * Fenced completion-notice delivery: one transaction holds the fenced context load and the
 * delivering -> delivered ACK, mirroring how `deliverLeasedSubprocessResult` commits
 * "business delivery + outbox-ACK together" (resultDelivery.ts:392-396). The receipt itself was
 * committed earlier (terminal `state` + sealed outputs); delivering the notice adds `delivered_at`
 * and nothing else, which is what makes the lost-ACK replay a Business-No-Op.
 */
export async function deliverArtifactRenderNotice(
  db: Kysely<Database>,
  leased: LeasedArtifactRenderNotice,
  input: { now: Date }
): Promise<ArtifactRenderOperationRowShape> {
  return db.transaction().execute(async (trx) => {
    await loadFencedNotice(trx, {
      tenantId: leased.operation.tenant_id,
      operationId: leased.operation.id,
      leaseOwner: leased.lease.owner,
      leaseGeneration: leased.lease.generation,
    })
    const updated = await trx
      .updateTable('artifact_render_operation')
      .set({
        outbox_state: 'delivered',
        lease_owner: null,
        lease_until: null,
        delivered_at: input.now,
        blocked_reason: null,
        fence: sql`fence + 1`,
        updated_at: input.now,
      })
      .where('tenant_id', '=', leased.operation.tenant_id)
      .where('id', '=', leased.operation.id)
      .where('outbox_state', '=', 'delivering')
      .where('lease_owner', '=', leased.lease.owner)
      .where('lease_generation', '=', leased.lease.generation)
      .where('lease_until', '>', sql<Date>`statement_timestamp()`)
      .returning(OPERATION_COLUMNS)
      .executeTakeFirst()
    if (!updated) throw new ArtifactRenderFenceError('completion notice ACK lost the lease')
    return updated
  })
}

/**
 * Replay-safe ACK entry point (the lost-ACK path): a notice that is already `delivered` returns
 * the stored row unchanged — Business-No-Op, mirroring resultPersistence :520-521. Otherwise the
 * caller must present the active lease trio and delivering -> delivered advances.
 */
export async function deliverArtifactRenderNoticeForOperation(
  db: Kysely<Database>,
  input: {
    tenantId: string
    operationId: string
    leaseOwner: string
    leaseGeneration: number
    now: Date
  }
): Promise<{ operation: ArtifactRenderOperationRowShape; replayed: boolean }> {
  const current = await db
    .selectFrom('artifact_render_operation')
    .select(OPERATION_COLUMNS)
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.operationId)
    .executeTakeFirst()
  if (!current) throw new ArtifactRenderFenceError('render operation disappeared')
  if (current.outbox_state === 'delivered') {
    return { operation: current, replayed: true }
  }
  if (current.lease_until === null) {
    throw new ArtifactRenderFenceError('notice has no lease to acknowledge against')
  }
  const operation = await deliverArtifactRenderNotice(
    db,
    {
      operation: current,
      lease: {
        owner: input.leaseOwner,
        generation: input.leaseGeneration,
        expiresAt: current.lease_until,
      },
    },
    { now: input.now }
  )
  return { operation, replayed: false }
}

/** Transient delivery failure with reclaim budget left: back to `pending` with a due window. */
export async function rescheduleArtifactRenderNoticeDelivery(
  db: Kysely<Database>,
  input: {
    tenantId: string
    operationId: string
    leaseOwner: string
    leaseGeneration: number
    now: Date
    nextAttemptAt: Date
  }
): Promise<ArtifactRenderOperationRowShape> {
  const updated = await db
    .updateTable('artifact_render_operation')
    .set({
      outbox_state: 'pending',
      lease_owner: null,
      lease_until: null,
      next_attempt_at: input.nextAttemptAt,
      fence: sql`fence + 1`,
      updated_at: input.now,
    })
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.operationId)
    .where('outbox_state', '=', 'delivering')
    .where('lease_owner', '=', input.leaseOwner)
    .where('lease_generation', '=', input.leaseGeneration)
    .where('lease_until', '>', sql<Date>`statement_timestamp()`)
    .returning(OPERATION_COLUMNS)
    .executeTakeFirst()
  if (!updated) throw new ArtifactRenderFenceError('notice reschedule lost the lease')
  return updated
}

/** Delivery refused after the reclaim budget: `delivering -> delivery_blocked` with a reason. */
export async function blockArtifactRenderNoticeDelivery(
  db: Kysely<Database>,
  input: {
    tenantId: string
    operationId: string
    leaseOwner: string
    leaseGeneration: number
    now: Date
    reason: string
  }
): Promise<ArtifactRenderOperationRowShape> {
  if (input.reason.trim().length === 0 || input.reason.length > 2_000) {
    throw new ArtifactRenderFenceError('notice blocked reason must be 1-2000 characters')
  }
  const updated = await db
    .updateTable('artifact_render_operation')
    .set({
      outbox_state: 'delivery_blocked',
      lease_owner: null,
      lease_until: null,
      blocked_reason: input.reason.slice(0, 2_000),
      fence: sql`fence + 1`,
      updated_at: input.now,
    })
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.operationId)
    .where('outbox_state', '=', 'delivering')
    .where('lease_owner', '=', input.leaseOwner)
    .where('lease_generation', '=', input.leaseGeneration)
    .where('lease_until', '>', sql<Date>`statement_timestamp()`)
    .returning(OPERATION_COLUMNS)
    .executeTakeFirst()
  if (!updated) throw new ArtifactRenderFenceError('notice block lost the lease')
  return updated
}

export interface ArtifactRenderNoticeSweepResult {
  scanned: number
  delivered: number
  retried: number
  blocked: number
  errors: number
}

/**
 * Drain pass over due completion notices, the service-level twin of
 * `processDueSubprocessResultDeliveries`: lease -> deliver -> on non-fence failure decide
 * retry-versus-block from the lease generation (pure machine in `renderOutbox.ts`). Anything
 * that dies between the two transactions replays safely: `delivered` is a Business-No-Op and an
 * expired `delivering` lease is reclaimable by the next sweep.
 */
export async function processDueArtifactRenderNotices(
  db: Kysely<Database>,
  input: {
    now: Date
    leaseOwner: string
    limit: number
    leaseDurationMs: number
    tenantId?: string
    processingCutoff?: string
  }
): Promise<ArtifactRenderNoticeSweepResult> {
  const result: ArtifactRenderNoticeSweepResult = {
    scanned: 0,
    delivered: 0,
    retried: 0,
    blocked: 0,
    errors: 0,
  }
  for (let index = 0; index < input.limit; index += 1) {
    const leased = await leaseNextArtifactRenderNotice(db, {
      now: input.now,
      leaseOwner: input.leaseOwner,
      leaseDurationMs: input.leaseDurationMs,
      tenantId: input.tenantId,
      processingCutoff: input.processingCutoff,
    })
    if (!leased) break
    result.scanned += 1
    try {
      await deliverArtifactRenderNotice(db, leased, { now: input.now })
      result.delivered += 1
      continue
    } catch (error) {
      if (error instanceof ArtifactRenderFenceError) {
        result.errors += 1
        continue
      }
      const decision = decideArtifactRenderNoticeRetry({
        leaseGeneration: leased.lease.generation,
        nowMs: input.now.getTime(),
      })
      try {
        if (decision.kind === 'delivery_blocked') {
          await blockArtifactRenderNoticeDelivery(db, {
            tenantId: leased.operation.tenant_id,
            operationId: leased.operation.id,
            leaseOwner: leased.lease.owner,
            leaseGeneration: leased.lease.generation,
            now: input.now,
            reason: decision.reason,
          })
          result.blocked += 1
        } else {
          await rescheduleArtifactRenderNoticeDelivery(db, {
            tenantId: leased.operation.tenant_id,
            operationId: leased.operation.id,
            leaseOwner: leased.lease.owner,
            leaseGeneration: leased.lease.generation,
            now: input.now,
            nextAttemptAt: new Date(decision.nextAttemptAtMs),
          })
          result.retried += 1
        }
      } catch (writeError) {
        // The lease was cut under us; the notice becomes reclaimable when it expires.
        result.errors += 1
        if (!(writeError instanceof ArtifactRenderFenceError)) throw writeError
      }
    }
  }
  return result
}
