import { isDeepStrictEqual } from 'node:util'

import {
  sql,
  type Kysely,
  type RawBuilder,
  type Selectable,
  type Transaction,
  type UpdateObject,
} from 'kysely'

import type {
  AgentSubprocessDispatchTable,
  AgentSubprocessResultTable,
  Database,
} from '../../../config/database'
import { rebuildSubprocessEnvelopeFromDispatchRow } from './contracts'
import {
  LatePostCancellationLedgerContractError,
  SUBPROCESS_LATE_RESULT_LEDGER_REFUSED_TOKEN,
  loadCancellationJournalBinding,
  recordLatePostCancellationResultInDatabase,
  type RecordLatePostCancellationResultInput,
  type RecordLatePostCancellationResultOutcome,
} from './late-result'
import {
  decideSubprocessDeliveryRetry,
  type SubprocessDeliveryKillBoundaryHarness,
  type SubprocessDeliveryRetryPolicy,
} from './outbox'
import {
  subprocessTerminalResultCandidateSchema,
  type ExpectedOutputContractValidator,
  type ServerDerivedSubprocessDeliveryTarget,
  type SubprocessTerminalResultCandidate,
} from './result'

type ResultRow = Selectable<AgentSubprocessResultTable>
type DispatchRow = Selectable<AgentSubprocessDispatchTable>
type ResultDatabase = Kysely<Database> | Transaction<Database>

export interface PersistedSubprocessResult {
  id: string
  tenantId: string
  subprocessId: string
  terminalStatus: SubprocessTerminalResultCandidate['terminal_status']
  result: unknown
  evidenceRefs: Readonly<SubprocessTerminalResultCandidate['evidence_refs']>
  artifactRefs: Readonly<SubprocessTerminalResultCandidate['artifact_refs']>
  createdRefs: Readonly<SubprocessTerminalResultCandidate['created_refs']>
  unresolved: Readonly<SubprocessTerminalResultCandidate['unresolved']>
  nextActions: Readonly<SubprocessTerminalResultCandidate['next_actions']>
  schemaValid: boolean
  outboxState: ResultRow['outbox_state']
  attempt: number
  nextAttemptAt: Date
  leaseOwner: string | null
  leaseGeneration: number
  leaseUntil: Date | null
  blockedReason: string | null
  createdAt: Date
  deliveredAt: Date | null
}

export interface SubprocessOwnerDelivery {
  result: Readonly<PersistedSubprocessResult>
  target: Readonly<ServerDerivedSubprocessDeliveryTarget>
  businessDeliveryIdentity: string
}

export interface LeasedSubprocessOwnerDelivery extends SubprocessOwnerDelivery {
  lease: Readonly<{
    owner: string
    generation: number
    expiresAt: Date
  }>
}

export interface LeaseNextSubprocessDeliveryInput {
  tenantId: string
  /** Optional exact candidate selected by the bounded Heartbeat discovery scan. */
  resultId?: string
  leaseOwner: string
  now: Date
  leaseDurationMs: number
}

/**
 * Post-commit wakeup only. Implementations must be idempotent by `businessDeliveryIdentity`.
 * No productive implementation is registered by P11 foundation work.
 */
export interface SubprocessResultDeliverySchedulingPort {
  schedule(input: Readonly<SubprocessOwnerDelivery>): void | Promise<void>
}

/** Server-observed facts about the producer attempt that reported a terminal candidate. */
export interface SubprocessTerminalResultObservation {
  observedAt: Date
  runtimeRunId: string
  runtimeStepId: string
  producerAttempt: number
}

export const SUBPROCESS_LATE_RESULT_OBSERVATION_REQUIRED =
  'SUBPROCESS_LATE_RESULT_OBSERVATION_REQUIRED' as const
export const SUBPROCESS_LATE_RESULT_CANCELLATION_BINDING_UNAVAILABLE =
  'SUBPROCESS_LATE_RESULT_CANCELLATION_BINDING_UNAVAILABLE' as const
export const SUBPROCESS_LATE_RESULT_CONTRACT_INVALID =
  'SUBPROCESS_LATE_RESULT_CONTRACT_INVALID' as const

/** Why a late result could not even be presented to the ledger; nothing was written anywhere. */
export type SubprocessLateResultRetentionPreconditionFailure = Readonly<
  | {
      status: 'unavailable'
      code:
        | typeof SUBPROCESS_LATE_RESULT_OBSERVATION_REQUIRED
        | typeof SUBPROCESS_LATE_RESULT_CANCELLATION_BINDING_UNAVAILABLE
      authoritativeTerminalStatus: 'cancelled'
      completionTransition: 'none'
      deliveryTransition: 'none'
    }
  | {
      status: 'unavailable'
      code: typeof SUBPROCESS_LATE_RESULT_CONTRACT_INVALID
      /** The ledger contract's own error code, or `observation_invalid`; never payload content. */
      reason: LatePostCancellationLedgerContractError['code'] | 'observation_invalid'
      authoritativeTerminalStatus: 'cancelled'
      completionTransition: 'none'
      deliveryTransition: 'none'
    }
>

export type SubprocessLateResultRetention = Readonly<
  RecordLatePostCancellationResultOutcome | SubprocessLateResultRetentionPreconditionFailure
>

export type CommitSubprocessTerminalResultOutcome =
  | Readonly<{
      status: 'committed' | 'replayed'
      delivery: Readonly<SubprocessOwnerDelivery>
    }>
  | Readonly<{
      /**
       * A non-cancelled candidate arrived after the immutable cancellation won. The cancellation
       * remains the only terminal and delivery winner; this outcome carries no delivery, and
       * nothing is scheduled. `retention` says whether the late output is durably retained as
       * append-only evidence (`recorded`/`duplicate`) or visibly was not (`unavailable`/`conflict`).
       */
      status: 'late_after_cancellation'
      cancelledResultId: string
      authoritativeTerminalStatus: 'cancelled'
      deliveryTransition: 'none'
      retention: SubprocessLateResultRetention
    }>

/**
 * Transaction-local result winner. Cancellation details stay available to the caller so a second
 * row transition can commit atomically with the canonical result. Post-commit scheduling and
 * append-only late-result retention remain owned by `commitTerminalResult`.
 */
export type CommitSubprocessTerminalResultTransactionOutcome =
  | Readonly<{
      status: 'committed' | 'replayed'
      delivery: Readonly<SubprocessOwnerDelivery>
    }>
  | Readonly<{
      status: 'late_after_cancellation'
      cancelled: Readonly<ResultRow>
      dispatch: Readonly<DispatchRow>
    }>

export interface CommitSubprocessTerminalResultInput {
  tenantId: string
  subprocessId: string
  candidate: unknown
  /** Required only to retain output that loses to an already committed cancellation. */
  observation?: Readonly<SubprocessTerminalResultObservation>
}

export class SubprocessResultConflictError extends Error {
  constructor(message: string) {
    super(`SUBPROCESS_RESULT_CONFLICT: ${message}`)
    this.name = 'SubprocessResultConflictError'
  }
}

export class SubprocessDeliveryFenceError extends Error {
  constructor() {
    super('SUBPROCESS_STATE_CONFLICT: stale or expired subprocess delivery lease fence')
    this.name = 'SubprocessDeliveryFenceError'
  }
}

export class SubprocessResultPersistenceService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly expectedOutputValidator: ExpectedOutputContractValidator,
    private readonly schedulingPort?: SubprocessResultDeliverySchedulingPort,
    private readonly killBoundary?: SubprocessDeliveryKillBoundaryHarness
  ) {}

  /**
   * The canonical terminal-result owner is also the only production entry to the append-only late
   * evidence ledger. Cancellation remains terminal; this method creates no delivery or event. The
   * dispatch envelope (and with it the dispatch correlation) is rebuilt from the tenant's dispatch
   * row rather than taken from the caller, and the ledger adapter re-proves the cancelled winner
   * and the journaled cancellation keys before appending.
   */
  async recordLatePostCancellationResult(
    input: Readonly<RecordLatePostCancellationResultInput>
  ): Promise<Readonly<RecordLatePostCancellationResultOutcome>> {
    const claimedDispatch = input.dispatch as Partial<
      RecordLatePostCancellationResultInput['dispatch']
    >
    const dispatchRow =
      typeof claimedDispatch?.tenant_id === 'string' &&
      typeof claimedDispatch.lineage?.dispatch_id === 'string'
        ? await loadDispatch(
            this.db,
            claimedDispatch.tenant_id,
            claimedDispatch.lineage.dispatch_id
          )
        : undefined
    const serverDispatch = dispatchRow
      ? rebuildSubprocessEnvelopeFromDispatchRow(dispatchRow)
      : null
    if (!serverDispatch) {
      return Object.freeze({
        status: 'conflict',
        code: 'SUBPROCESS_LATE_RESULT_STATE_CONFLICT',
        reason: 'cancelled_terminal_mismatch',
        authoritativeTerminalStatus: 'cancelled',
        completionTransition: 'none',
        deliveryTransition: 'none',
      })
    }
    return recordLatePostCancellationResultInDatabase(this.db, {
      ...input,
      dispatch: serverDispatch,
    })
  }

  async commitTerminalResult(
    input: Readonly<CommitSubprocessTerminalResultInput>
  ): Promise<CommitSubprocessTerminalResultOutcome> {
    const outcome = await this.db
      .transaction()
      .execute((trx) => this.commitTerminalResultInTransaction(trx, input))

    if (outcome.status === 'late_after_cancellation') {
      return this.retainLateResultAfterCancellation({
        cancelled: outcome.cancelled,
        dispatch: outcome.dispatch,
        candidate: subprocessTerminalResultCandidateSchema.parse(input.candidate),
        observation: input.observation,
      })
    }

    if (outcome.status === 'committed') {
      await this.killBoundary?.checkpoint({
        checkpoint: 'after_result_commit_before_delivery',
        resultId: outcome.delivery.result.id,
        businessDeliveryIdentity: outcome.delivery.businessDeliveryIdentity,
        leaseGeneration: null,
      })
    }

    if (
      this.schedulingPort &&
      (outcome.delivery.result.outboxState === 'pending' ||
        outcome.delivery.result.outboxState === 'delivering')
    ) {
      await this.schedulingPort.schedule(outcome.delivery)
    }
    return outcome
  }

  /**
   * Persist or replay the immutable terminal winner inside a caller-owned transaction. The same
   * dispatch/schema/winner checks back the ordinary public method; this entry point deliberately
   * performs no post-commit wake or late-result ledger append, so the caller can atomically retire
   * its exact child dependency wait before committing.
   */
  async commitTerminalResultInTransaction(
    trx: Transaction<Database>,
    input: Readonly<CommitSubprocessTerminalResultInput>
  ): Promise<CommitSubprocessTerminalResultTransactionOutcome> {
    const candidate = subprocessTerminalResultCandidateSchema.parse(input.candidate)
    if (candidate.tenant_id !== input.tenantId || candidate.subprocess_id !== input.subprocessId) {
      throw new SubprocessResultConflictError(
        'runtime binding does not match the terminal result candidate'
      )
    }

    const dispatch = await loadDispatch(trx, input.tenantId, input.subprocessId)
    if (!dispatch) {
      throw new SubprocessResultConflictError('subprocess dispatch does not exist')
    }

    const schemaValid = validateCompletedOutput({
      dispatch,
      candidate,
      validator: this.expectedOutputValidator,
    })
    const inserted = await trx
      .insertInto('agent_subprocess_result')
      .values({
        id: candidate.id,
        tenant_id: input.tenantId,
        subprocess_id: input.subprocessId,
        terminal_status: candidate.terminal_status,
        result_json: jsonValue(candidate.result_json),
        evidence_refs_json: jsonValue<unknown[]>(candidate.evidence_refs),
        artifact_refs_json: jsonValue<unknown[]>(candidate.artifact_refs),
        created_refs_json: jsonValue<unknown[]>(candidate.created_refs),
        unresolved_json: jsonValue<unknown[]>(candidate.unresolved),
        next_actions_json: jsonValue<unknown[]>(candidate.next_actions),
        schema_valid: schemaValid,
        outbox_state: 'pending',
        attempt: 0,
        lease_owner: null,
        lease_generation: 0,
        lease_until: null,
        blocked_reason: null,
        delivered_at: null,
      })
      .onConflict((conflict) => conflict.doNothing())
      .returningAll()
      .executeTakeFirst()

    if (inserted) {
      return {
        status: 'committed',
        delivery: buildOwnerDelivery(inserted, dispatch),
      }
    }

    const existing = await trx
      .selectFrom('agent_subprocess_result')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where((expression) =>
        expression.or([
          expression('id', '=', candidate.id),
          expression('subprocess_id', '=', input.subprocessId),
        ])
      )
      .executeTakeFirst()

    if (!existing) {
      throw new SubprocessResultConflictError('conflicting result disappeared during replay')
    }
    if (existing.tenant_id !== input.tenantId) {
      throw new SubprocessResultConflictError('result identity is already bound to another tenant')
    }
    // The lookup also matches by candidate id, so the row found may belong to a sibling
    // subprocess. That is an identity collision, never this subprocess's late result.
    if (existing.subprocess_id !== input.subprocessId) {
      throw new SubprocessResultConflictError(
        'result identity is already bound to another subprocess'
      )
    }
    if (existing.terminal_status === 'cancelled' && candidate.terminal_status !== 'cancelled') {
      // Never overwrite or reopen the cancellation. The regular wrapper retains its existing
      // optional late-output ledger behavior after commit; transaction callers see the winner.
      return { status: 'late_after_cancellation' as const, cancelled: existing, dispatch }
    }
    if (!matchesTerminalPayload(existing, candidate, schemaValid)) {
      throw new SubprocessResultConflictError(
        'one canonical terminal result already exists with a different payload'
      )
    }

    return {
      status: 'replayed',
      delivery: buildOwnerDelivery(existing, dispatch),
    }
  }

  private async retainLateResultAfterCancellation(input: {
    cancelled: Readonly<ResultRow>
    dispatch: Readonly<DispatchRow>
    candidate: Readonly<SubprocessTerminalResultCandidate>
    observation: Readonly<SubprocessTerminalResultObservation> | undefined
  }): Promise<CommitSubprocessTerminalResultOutcome> {
    const lateOutcome = (
      retention: SubprocessLateResultRetention
    ): CommitSubprocessTerminalResultOutcome =>
      Object.freeze({
        status: 'late_after_cancellation',
        cancelledResultId: input.cancelled.id,
        authoritativeTerminalStatus: 'cancelled',
        deliveryTransition: 'none',
        retention,
      })

    if (!input.observation) {
      return lateOutcome(
        lateRetentionRefused(input.cancelled, SUBPROCESS_LATE_RESULT_OBSERVATION_REQUIRED)
      )
    }
    const envelope = rebuildSubprocessEnvelopeFromDispatchRow(input.dispatch)
    const cancellation = await loadCancellationJournalBinding(this.db, {
      tenantId: input.cancelled.tenant_id,
      cancelledResultId: input.cancelled.id,
      expectedDispatch: {
        subprocessId: input.cancelled.subprocess_id,
        parentSessionId: input.dispatch.parent_session_id,
        ownerEmployeeId: input.dispatch.owner_employee_id,
        childSessionId: input.dispatch.child_session_id,
      },
    })
    if (!envelope || !cancellation) {
      return lateOutcome(
        lateRetentionRefused(
          input.cancelled,
          SUBPROCESS_LATE_RESULT_CANCELLATION_BINDING_UNAVAILABLE
        )
      )
    }

    const observedAt = input.observation.observedAt
    if (!(observedAt instanceof Date) || !Number.isFinite(observedAt.getTime())) {
      return lateOutcome(lateContractRefused(input.cancelled, 'observation_invalid'))
    }
    let retention: Readonly<RecordLatePostCancellationResultOutcome>
    try {
      retention = await recordLatePostCancellationResultInDatabase(this.db, {
        dispatch: envelope,
        cancelledTerminal: {
          tenant_id: input.cancelled.tenant_id,
          dispatch_id: input.dispatch.id,
          subprocess_id: input.cancelled.subprocess_id,
          cancelled_result_id: input.cancelled.id,
          terminal_status: 'cancelled',
          cancellation_idempotency_key: cancellation.idempotencyKey,
          cancellation_correlation_id: cancellation.correlationId,
        },
        lateResult: input.candidate,
        metadata: {
          observed_at: observedAt.toISOString(),
          source: 'internal_subprocess_runtime',
          runtime_run_id: input.observation.runtimeRunId,
          runtime_step_id: input.observation.runtimeStepId,
          producer_attempt: input.observation.producerAttempt,
        },
      })
    } catch (error) {
      // A candidate or observation the ledger contract cannot hold is refused visibly and typed;
      // it must not surface as a rejected terminal commit. The cancellation stays the winner.
      if (error instanceof LatePostCancellationLedgerContractError) {
        return lateOutcome(lateContractRefused(input.cancelled, error.code))
      }
      throw error
    }
    return lateOutcome(retention)
  }

  async loadResult(input: {
    tenantId: string
    subprocessId: string
  }): Promise<Readonly<PersistedSubprocessResult> | null> {
    const row = await this.db
      .selectFrom('agent_subprocess_result')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('subprocess_id', '=', input.subprocessId)
      .executeTakeFirst()
    return row ? mapResult(row) : null
  }

  async leaseNextDelivery(
    input: LeaseNextSubprocessDeliveryInput
  ): Promise<Readonly<LeasedSubprocessOwnerDelivery> | null> {
    return leaseNextSubprocessDelivery(this.db, input)
  }

  async acknowledgeDelivered(input: {
    tenantId: string
    resultId: string
    leaseOwner: string
    leaseGeneration: number
    businessDeliveryIdentity: string
    deliveredAt: Date
  }): Promise<Readonly<PersistedSubprocessResult>> {
    assertDate(input.deliveredAt, 'deliveredAt')
    return this.db
      .transaction()
      .execute((trx) => acknowledgeSubprocessDeliveryInTransaction(trx, input))
  }

  async recordDeliveryFailure(input: {
    tenantId: string
    resultId: string
    leaseOwner: string
    leaseGeneration: number
    observedAt: Date
    retryPolicy: Readonly<SubprocessDeliveryRetryPolicy>
  }): Promise<Readonly<PersistedSubprocessResult>> {
    assertDate(input.observedAt, 'observedAt')
    return this.db
      .transaction()
      .execute((trx) => recordSubprocessDeliveryFailureInTransaction(trx, input))
  }

  async blockDelivery(input: {
    tenantId: string
    resultId: string
    leaseOwner: string
    leaseGeneration: number
    observedAt: Date
    reason: string
  }): Promise<Readonly<PersistedSubprocessResult>> {
    assertDate(input.observedAt, 'observedAt')
    if (input.reason.trim().length === 0 || input.reason.length > 512) {
      throw new Error('SUBPROCESS_CONTRACT_INVALID: blocked reason')
    }
    return this.db.transaction().execute((trx) => blockSubprocessDeliveryInTransaction(trx, input))
  }
}

export async function acknowledgeSubprocessDeliveryInTransaction(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    resultId: string
    leaseOwner: string
    leaseGeneration: number
    businessDeliveryIdentity: string
    deliveredAt: Date
  }
): Promise<Readonly<PersistedSubprocessResult>> {
  assertDate(input.deliveredAt, 'deliveredAt')
  const current = await trx
    .selectFrom('agent_subprocess_result')
    .selectAll()
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.resultId)
    .forUpdate()
    .executeTakeFirst()
  if (!current) throw new SubprocessDeliveryFenceError()
  const dispatch = await loadDispatch(trx, input.tenantId, current.subprocess_id)
  if (!dispatch) {
    throw new SubprocessResultConflictError(
      'subprocess dispatch disappeared before delivery acknowledgement'
    )
  }
  const delivery = buildOwnerDelivery(current, dispatch)
  if (delivery.businessDeliveryIdentity !== input.businessDeliveryIdentity) {
    throw new SubprocessResultConflictError('business delivery identity does not match owner')
  }
  // A process may lose the acknowledgement response after this exact row committed. Returning
  // the already-delivered row is the business-level no-op; no lease is reopened or rewritten.
  if (current.outbox_state === 'delivered') return mapResult(current)
  assertActiveFence(current, {
    leaseOwner: input.leaseOwner,
    leaseGeneration: input.leaseGeneration,
    observedAt: input.deliveredAt,
  })
  const updated = await updateFencedDelivery(trx, {
    tenantId: input.tenantId,
    resultId: input.resultId,
    leaseOwner: input.leaseOwner,
    leaseGeneration: input.leaseGeneration,
    observedAt: input.deliveredAt,
    values: {
      outbox_state: 'delivered',
      lease_owner: null,
      lease_until: null,
      blocked_reason: null,
      delivered_at: input.deliveredAt,
    },
  })
  return mapResult(updated)
}

export async function recordSubprocessDeliveryFailureInTransaction(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    resultId: string
    leaseOwner: string
    leaseGeneration: number
    observedAt: Date
    retryPolicy: Readonly<SubprocessDeliveryRetryPolicy>
  }
): Promise<Readonly<PersistedSubprocessResult>> {
  assertDate(input.observedAt, 'observedAt')
  const current = await loadFencedDelivery(trx, input)
  const decision = decideSubprocessDeliveryRetry({
    attempt: current.attempt,
    nowMs: input.observedAt.getTime(),
    policy: input.retryPolicy,
  })
  const updated = await updateFencedDelivery(trx, {
    ...input,
    values:
      decision.kind === 'retry'
        ? {
            outbox_state: 'pending',
            next_attempt_at: new Date(decision.nextAttemptAtMs),
            lease_owner: null,
            lease_until: null,
            blocked_reason: null,
            delivered_at: null,
          }
        : {
            outbox_state: 'delivery_blocked',
            lease_owner: null,
            lease_until: null,
            blocked_reason: decision.reason,
            delivered_at: null,
          },
  })
  return mapResult(updated)
}

export async function blockSubprocessDeliveryInTransaction(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    resultId: string
    leaseOwner: string
    leaseGeneration: number
    observedAt: Date
    reason: string
  }
): Promise<Readonly<PersistedSubprocessResult>> {
  assertDate(input.observedAt, 'observedAt')
  if (input.reason.trim().length === 0 || input.reason.length > 512) {
    throw new Error('SUBPROCESS_CONTRACT_INVALID: blocked reason')
  }
  await loadFencedDelivery(trx, input)
  const updated = await updateFencedDelivery(trx, {
    ...input,
    values: {
      outbox_state: 'delivery_blocked',
      lease_owner: null,
      lease_until: null,
      blocked_reason: input.reason,
      delivered_at: null,
    },
  })
  return mapResult(updated)
}

/**
 * Return a safely fenced lease to the due queue when the exact owner Chat thread is temporarily
 * busy. This is not a delivery attempt: it keeps the canonical outbox pending, restores the
 * pre-claim attempt count, and does not consume the failure retry/dead-letter budget. The lease
 * generation remains monotonic; the ordinary bounded due sweep will claim it again after the
 * short delay.
 */
export async function deferBusyChatSubprocessDeliveryInTransaction(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    resultId: string
    leaseOwner: string
    leaseGeneration: number
    observedAt: Date
  }
): Promise<Readonly<PersistedSubprocessResult>> {
  assertDate(input.observedAt, 'observedAt')
  const current = await loadFencedDelivery(trx, input)
  const updated = await updateFencedDelivery(trx, {
    ...input,
    values: {
      outbox_state: 'pending',
      attempt: current.attempt - 1,
      next_attempt_at: new Date(input.observedAt.getTime() + 1_000),
      lease_owner: null,
      lease_until: null,
      blocked_reason: null,
      delivered_at: null,
    },
  })
  return mapResult(updated)
}

/**
 * Re-queue one exact timeout result after its terminal Chat/WorkPlanner lineage is revalidated.
 * This is deliberately narrower than a general unblock operation: callers must already hold the
 * lineage transaction and prove the stored failure envelope. Attempt and lease generation are
 * preserved; the next ordinary claim advances the generation as usual.
 */
export async function requeueParentTerminalDeadlineSubprocessDeliveryInTransaction(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    resultId: string
    subprocessId: string
    observedAt: Date
  }
): Promise<boolean> {
  assertDate(input.observedAt, 'observedAt')
  const updated = await trx
    .updateTable('agent_subprocess_result')
    .set({
      outbox_state: 'pending',
      next_attempt_at: input.observedAt,
      lease_owner: null,
      lease_until: null,
      blocked_reason: null,
      delivered_at: null,
    })
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.resultId)
    .where('subprocess_id', '=', input.subprocessId)
    .where('terminal_status', '=', 'deadline_exceeded')
    .where('outbox_state', '=', 'delivery_blocked')
    .where('blocked_reason', '=', 'parent_session_terminal')
    .where('lease_owner', 'is', null)
    .where('lease_until', 'is', null)
    .where('delivered_at', 'is', null)
    .returning('id')
    .executeTakeFirst()
  return Boolean(updated)
}

/** Canonical mechanical claim used by both direct callers and the Heartbeat delivery consumer. */
export async function leaseNextSubprocessDelivery(
  db: Kysely<Database>,
  input: LeaseNextSubprocessDeliveryInput
): Promise<Readonly<LeasedSubprocessOwnerDelivery> | null> {
  assertLeaseInputs(input.leaseOwner, input.now, input.leaseDurationMs)

  return db.transaction().execute(async (trx) => {
    let candidateQuery = trx
      .selectFrom('agent_subprocess_result')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where((expression) =>
        expression.or([
          expression.and([
            expression('outbox_state', '=', 'pending'),
            expression('next_attempt_at', '<=', input.now),
          ]),
          expression.and([
            expression('outbox_state', '=', 'delivering'),
            expression('lease_until', '<=', input.now),
          ]),
        ])
      )
      .orderBy('next_attempt_at', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .forUpdate()
      .skipLocked()

    if (input.resultId) {
      candidateQuery = candidateQuery.where('id', '=', input.resultId)
    }
    const candidate = await candidateQuery.executeTakeFirst()

    if (!candidate) return null

    const leaseUntil = new Date(input.now.getTime() + input.leaseDurationMs)
    const updated = await trx
      .updateTable('agent_subprocess_result')
      .set({
        outbox_state: 'delivering',
        attempt: candidate.attempt + 1,
        lease_owner: input.leaseOwner,
        lease_generation: candidate.lease_generation + 1,
        lease_until: leaseUntil,
        blocked_reason: null,
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', candidate.id)
      .where('lease_generation', '=', candidate.lease_generation)
      .returningAll()
      .executeTakeFirstOrThrow()
    const dispatch = await loadDispatch(trx, input.tenantId, updated.subprocess_id)
    if (!dispatch) {
      throw new SubprocessResultConflictError('subprocess dispatch disappeared during leasing')
    }
    const delivery = buildOwnerDelivery(updated, dispatch)
    return Object.freeze({
      ...delivery,
      lease: Object.freeze({
        owner: input.leaseOwner,
        generation: updated.lease_generation,
        expiresAt: leaseUntil,
      }),
    })
  })
}

function lateRetentionRefused(
  cancelled: Readonly<ResultRow>,
  code:
    | typeof SUBPROCESS_LATE_RESULT_OBSERVATION_REQUIRED
    | typeof SUBPROCESS_LATE_RESULT_CANCELLATION_BINDING_UNAVAILABLE
): SubprocessLateResultRetentionPreconditionFailure {
  console.error(`[Subprocess] ${SUBPROCESS_LATE_RESULT_LEDGER_REFUSED_TOKEN}`, {
    event: SUBPROCESS_LATE_RESULT_LEDGER_REFUSED_TOKEN,
    code,
    tenant_id: cancelled.tenant_id,
    subprocess_id: cancelled.subprocess_id,
    cancelled_result_id: cancelled.id,
  })
  return Object.freeze({
    status: 'unavailable',
    code,
    authoritativeTerminalStatus: 'cancelled',
    completionTransition: 'none',
    deliveryTransition: 'none',
  })
}

function lateContractRefused(
  cancelled: Readonly<ResultRow>,
  reason: LatePostCancellationLedgerContractError['code'] | 'observation_invalid'
): SubprocessLateResultRetentionPreconditionFailure {
  console.error(`[Subprocess] ${SUBPROCESS_LATE_RESULT_LEDGER_REFUSED_TOKEN}`, {
    event: SUBPROCESS_LATE_RESULT_LEDGER_REFUSED_TOKEN,
    code: SUBPROCESS_LATE_RESULT_CONTRACT_INVALID,
    reason,
    tenant_id: cancelled.tenant_id,
    subprocess_id: cancelled.subprocess_id,
    cancelled_result_id: cancelled.id,
  })
  return Object.freeze({
    status: 'unavailable',
    code: SUBPROCESS_LATE_RESULT_CONTRACT_INVALID,
    reason,
    authoritativeTerminalStatus: 'cancelled',
    completionTransition: 'none',
    deliveryTransition: 'none',
  })
}

function validateCompletedOutput(input: {
  dispatch: Readonly<DispatchRow>
  candidate: Readonly<SubprocessTerminalResultCandidate>
  validator: ExpectedOutputContractValidator
}): boolean {
  if (input.candidate.terminal_status !== 'completed') return false
  const validation = input.validator.validate({
    expectedOutputSchema: input.dispatch.expected_output_schema_json,
    output: input.candidate.result_json,
  })
  if (!validation.valid) {
    throw new Error(
      `SUBPROCESS_RESULT_SCHEMA_INVALID${
        validation.issueRefs.length > 0 ? `: ${validation.issueRefs.join(',')}` : ''
      }`
    )
  }
  return true
}

function matchesTerminalPayload(
  existing: Readonly<ResultRow>,
  candidate: Readonly<SubprocessTerminalResultCandidate>,
  schemaValid: boolean
): boolean {
  return (
    existing.id === candidate.id &&
    existing.subprocess_id === candidate.subprocess_id &&
    existing.terminal_status === candidate.terminal_status &&
    existing.schema_valid === schemaValid &&
    isDeepStrictEqual(existing.result_json, candidate.result_json) &&
    isDeepStrictEqual(existing.evidence_refs_json, candidate.evidence_refs) &&
    isDeepStrictEqual(existing.artifact_refs_json, candidate.artifact_refs) &&
    isDeepStrictEqual(existing.created_refs_json, candidate.created_refs) &&
    isDeepStrictEqual(existing.unresolved_json, candidate.unresolved) &&
    isDeepStrictEqual(existing.next_actions_json, candidate.next_actions)
  )
}

async function loadDispatch(
  db: ResultDatabase,
  tenantId: string,
  subprocessId: string
): Promise<DispatchRow | undefined> {
  return db
    .selectFrom('agent_subprocess_dispatch')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('id', '=', subprocessId)
    .executeTakeFirst()
}

function buildOwnerDelivery(
  row: Readonly<ResultRow>,
  dispatch: Readonly<DispatchRow>
): Readonly<SubprocessOwnerDelivery> {
  if (row.tenant_id !== dispatch.tenant_id || row.subprocess_id !== dispatch.id) {
    throw new SubprocessResultConflictError('result and dispatch owner binding do not match')
  }
  const target = Object.freeze({
    targetType: 'owner_parent_session' as const,
    tenantId: dispatch.tenant_id,
    ownerEmployeeId: dispatch.owner_employee_id,
    parentSessionId: dispatch.parent_session_id,
  })
  return Object.freeze({
    result: mapResult(row),
    target,
    businessDeliveryIdentity: [
      'subprocess-result-delivery.v1',
      target.tenantId,
      row.id,
      row.subprocess_id,
      target.ownerEmployeeId,
      target.parentSessionId,
    ].join(':'),
  })
}

function mapResult(row: Readonly<ResultRow>): Readonly<PersistedSubprocessResult> {
  return Object.freeze({
    id: row.id,
    tenantId: row.tenant_id,
    subprocessId: row.subprocess_id,
    terminalStatus: row.terminal_status,
    result: row.result_json,
    evidenceRefs: Object.freeze(
      row.evidence_refs_json as SubprocessTerminalResultCandidate['evidence_refs']
    ),
    artifactRefs: Object.freeze(
      row.artifact_refs_json as SubprocessTerminalResultCandidate['artifact_refs']
    ),
    createdRefs: Object.freeze(
      row.created_refs_json as SubprocessTerminalResultCandidate['created_refs']
    ),
    unresolved: Object.freeze(
      row.unresolved_json as SubprocessTerminalResultCandidate['unresolved']
    ),
    nextActions: Object.freeze(
      row.next_actions_json as SubprocessTerminalResultCandidate['next_actions']
    ),
    schemaValid: row.schema_valid,
    outboxState: row.outbox_state,
    attempt: row.attempt,
    nextAttemptAt: row.next_attempt_at,
    leaseOwner: row.lease_owner,
    leaseGeneration: row.lease_generation,
    leaseUntil: row.lease_until,
    blockedReason: row.blocked_reason,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
  })
}

function assertDate(value: Date, name: string): void {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new Error(`SUBPROCESS_CONTRACT_INVALID: ${name}`)
  }
}

function assertLeaseInputs(leaseOwner: string, now: Date, leaseDurationMs: number): void {
  if (leaseOwner.trim().length === 0 || leaseOwner.length > 256) {
    throw new Error('SUBPROCESS_CONTRACT_INVALID: lease owner')
  }
  assertDate(now, 'now')
  if (!Number.isInteger(leaseDurationMs) || leaseDurationMs <= 0) {
    throw new Error('SUBPROCESS_CONTRACT_INVALID: leaseDurationMs')
  }
}

function jsonValue<T>(value: T): RawBuilder<T> {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) {
    throw new Error('SUBPROCESS_CONTRACT_INVALID: JSON value is not serializable')
  }
  return sql<T>`${serialized}::jsonb`
}

function assertActiveFence(
  row: Readonly<ResultRow>,
  input: { leaseOwner: string; leaseGeneration: number; observedAt: Date }
): void {
  if (
    row.outbox_state !== 'delivering' ||
    row.lease_owner !== input.leaseOwner ||
    row.lease_generation !== input.leaseGeneration ||
    !row.lease_until ||
    row.lease_until.getTime() <= input.observedAt.getTime()
  ) {
    throw new SubprocessDeliveryFenceError()
  }
}

async function loadFencedDelivery(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    resultId: string
    leaseOwner: string
    leaseGeneration: number
    observedAt: Date
  }
): Promise<ResultRow> {
  const row = await trx
    .selectFrom('agent_subprocess_result')
    .selectAll()
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.resultId)
    .where('outbox_state', '=', 'delivering')
    .where('lease_owner', '=', input.leaseOwner)
    .where('lease_generation', '=', input.leaseGeneration)
    // `observedAt` drives deterministic retry policy only. Delivery authority is checked against
    // database write time so a same-generation worker cannot commit after its lease expires.
    .where('lease_until', '>', sql<Date>`statement_timestamp()`)
    .forUpdate()
    .executeTakeFirst()
  if (!row) throw new SubprocessDeliveryFenceError()
  return row
}

async function updateFencedDelivery(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    resultId: string
    leaseOwner: string
    leaseGeneration: number
    observedAt: Date
    values: UpdateObject<Database, 'agent_subprocess_result'>
  }
): Promise<ResultRow> {
  const row = await trx
    .updateTable('agent_subprocess_result')
    .set(input.values)
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.resultId)
    .where('outbox_state', '=', 'delivering')
    .where('lease_owner', '=', input.leaseOwner)
    .where('lease_generation', '=', input.leaseGeneration)
    .where('lease_until', '>', sql<Date>`statement_timestamp()`)
    .returningAll()
    .executeTakeFirst()
  if (!row) throw new SubprocessDeliveryFenceError()
  return row
}
