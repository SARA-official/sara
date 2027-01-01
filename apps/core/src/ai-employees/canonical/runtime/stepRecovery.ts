import { normalizeLegacyToolName } from '@sara/contracts'
import { persistChatProgramMemoryEvidence, type ChatProgramMemoryEvidence } from './chatMemoryPassWire'
import { getRunTurnRequester } from '../../../db/repositories/chat'
import { agentSessionScope } from '../../../db/repositories/agentSession'
import * as crypto from 'crypto'
import { z } from 'zod'
import type { Database } from '../../../config/database'
import { resolveTenantConnection } from '../../../db/connection'
import type { TenantScope } from '../../../db/base'
import {
  getAgentSessionStep,
  type AgentSessionStepWriteIdentity,
  type AgentSessionStepSettleInput,
  getFinalizedAgentChatReceipt,
  getQueuedAgentChatFinalizerReceipt,
  insertFencedAgentSessionStep,
  settleFencedAgentSessionStep,
  getExactAgentStepAuthority,
  lockAgentSessionForReadOnlyRecovery,
  lockAgentRunForReadOnlyRecovery,
  lockHistoricalOrphanSession,
  lockHistoricalOrphanRun,
  getAnyAgentRunStep,
  finishReadOnlyRecoveryRun,
  rescheduleReadOnlyRecoverySession,
  listAgentRunRecoveryStepStatesPage,
  getAgentSession,
  lockAgentSessionStepRun,
  getAgentStepDispatchIdentity,
  settleRecoveringAgentStep,
  parkAgentSessionForRecovery,
  getCompletedArtifactRecoveryStep,
  markRecoveredArtifactCard,
  listCanonicalChatFinalizerTailsPage,
  listExpiredReadOnlyWaitRunsPage,
  listHistoricalOrphanRunsPage,
  listInterruptedAgentRunsPage,
  listRecoverableAgentStepIdsPage,
} from '../../../db/repositories/agentSession'
import { sql, type Kysely, type Transaction } from 'kysely'
import { metadataMap } from '../tools/metadata'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import {
  computeCanonicalCoreEngineIdempotencyKey,
  insertCommentWithMentions,
  loadTask,
} from '../tools/executor/shared'
import { enforceCanonicalAgentStepResultPersistenceBudget } from './toolResultBudget'
import { createRuntimeEventFanoutErrorReporter, fanoutRuntimeEvent } from './emitRuntimeEvent'
import { createRuntimeEventDualWriteFanout } from './runtimeEventDualWrite'
import {
  RunLeaseLostError,
  RunLeaseService,
  type RunLease,
  type RunLeaseFence,
} from './RunLeaseService'
import { isAgentRuntimeDurabilityReady } from './schemaReadiness'
import { writeRunTerminalState } from './runTerminalGuards'
import { dueSessionWakeCausesFromRows } from './SessionWakeInbox'
import {
  completeCanonicalChatFinalizerJournalTail,
  readCanonicalChatFinalizerSeed,
} from '../../../coreengine/journal/writeActionLog'
import type { ArtifactDatabase } from '../../../artifacts/types'
import { PUBLIC_ID_ALPHABET, PUBLIC_ID_BODY_LENGTH } from '../../../artifacts/public-id'
import {
  canonicalArtifactCreateOperationKey,
  persistCanonicalArtifactCard,
} from '../tools/executor/artifactCreate'
import { CanonicalAgentExecutorRuntimeStoppedError } from '../tools/executor/shared'
import {
  StepRecoveryService,
  computeStepInputHash,
  deriveStepRecoveryToolMetadata,
  type DurableStepRecord,
  type DurableStepStatus,
  type SideEffectUnknownError,
  type StepRecoveryPlan,
  type StepReconciliationOutcome,
  type StepSideEffectReconciler,
} from './StepRecoveryService'

/**
 * Runtime side of the durable step contract (spec C1, agent0826 WS2).
 *
 * `StepRecoveryService` is the pure decision table. This module is everything impure that the table
 * needs: the two reconciler adapters that answer "did this write already land?", the tool
 * classification the table consumes, and the sweep that applies a recovery plan to the database
 * before an interrupted run is allowed to resume.
 *
 * It deliberately lives outside `loop.ts`: the loop calls into recovery, recovery never calls back
 * into the loop.
 */

type Db = Kysely<Database>

/** Preserve the caller's database/transaction seam without giving repositories a raw pool. */
async function readRecoveryRepository<T>(
  tenantId: string,
  db: Db | undefined,
  read: (scope: TenantScope) => Promise<T>,
): Promise<T> {
  if (!db) return read({ tenantId })
  if (db.isTransaction) return read({ tenantId, trx: db as Transaction<Database> })
  return db.transaction().execute(trx => read({ tenantId, trx }))
}

interface RunLeaseIdentity extends RunLeaseFence {
  sessionId?: string
  runId: string
  tenantId: string
}

/**
 * Takes the owning session mutex, then the run row lock, before a step write.
 *
 * Two properties, and only one of them is unconditional. The `FOR UPDATE` row lock serialises
 * concurrent step writers on the same run, and a run that is missing or already `finished_at`
 * refuses the write — both on applied columns, both always on.
 *
 * Generation fencing is the conditional half, restored by E08 Phase B. With `durabilityReady` the
 * statement additionally requires the exact unexpired `lease_owner` / `lease_generation`, so a
 * second worker that took the run over is rejected. Without it the predicate is left out entirely:
 * normal step writes use the equivalent materialized guard below; this helper still owns recovery
 * and zero-write classification. Neither path may name unapplied lease columns, which was exactly
 * what the 2026-08-17 withdrawal was undoing.
 */
async function lockForegroundRunLease(
  trx: Transaction<Database>,
  lease: RunLeaseIdentity,
  durabilityReady: boolean,
  now = new Date()
): Promise<void> {
  const locked = await lockAgentSessionStepRun({ tenantId: lease.tenantId, trx }, lease, durabilityReady, now)
  if (!locked) throw new RunLeaseLostError(lease.runId)
}

/** One statement, with the same session→run locks held until the caller's transaction commits. */

async function withRecoveryRunLease<T>(params: {
  db: Db
  tenantId: string
  sessionId: string
  lease: RunLease
  execute: (trx: Transaction<Database>) => Promise<T>
}): Promise<T> {
  const durabilityReady = await isAgentRuntimeDurabilityReady({ db: params.db })
  return params.db.transaction().execute(async (trx) => {
    // The same session→run admission protects recovery and ordinary step writers.
    const leaseIdentity = {
      sessionId: params.sessionId,
      runId: params.lease.runId,
      tenantId: params.tenantId,
      owner: params.lease.owner,
      generation: params.lease.generation,
    }
    await lockForegroundRunLease(trx, leaseIdentity, durabilityReady, new Date())
    const result = await params.execute(trx)
    // The row lock prevents a concurrent writer while the transaction is open. Re-taking it after
    // all callback writes keeps the run's still-unfinished state a commit fence: if the run was
    // terminalized meanwhile, every mutation in this transaction rolls back together. With
    // durability on, the re-taken lock re-evaluates expiry too, which makes lease expiry a commit
    // fence as well: bounded work that outlived its renewal rolls back instead of committing.
    await lockForegroundRunLease(trx, leaseIdentity, durabilityReady, new Date())
    return result
  })
}

/**
 * Canonical tools whose mutation is routed through `coreEngine.execute`, and therefore leaves an
 * `action_log` row.
 *
 * MEASURED, not assumed. `coreEngine.execute` appears at exactly three call sites in the whole
 * canonical tool surface: `taskTools.ts:743` (`task_create`), `taskTools.ts:811` (the assignment
 * repair issued by that same `task_create` step, so it belongs to the same tool key) and
 * `chatTools.ts:23` (`chat_message_create`). Everything else writes to the database directly.
 *
 * Adding a tool here without adding a journal write would be unsafe — recovery would look for
 * evidence that is never produced, conclude `not_found`, and re-execute a landed mutation.
 */
export const CORE_ENGINE_BACKED_CANONICAL_TOOL_KEYS: ReadonlySet<string> = new Set([
  'task_create',
  'chat_message_create',
  'person_question_ask',
  'task_wait',
])

/**
 * Canonical tools that write directly but fence the write with an optimistic-concurrency token,
 * AND for which an observable post-condition exists that separates "my write landed" from
 * "somebody else changed the row".
 *
 * Only these two qualify today:
 *   - `task_status_move` — the requested `status` is itself the post-condition.
 *   - `task_comment_create` — the authored `task_comment` row is the post-condition.
 *
 * The other version-fenced writers (`task_subtask_*`, `task_result_*`, …) bump the same task
 * version but leave no post-condition this adapter can check without re-implementing tool internals,
 * so they are deliberately NOT listed: they classify as `unknown`, which routes to a human question
 * instead of a guess. Listing a tool here without teaching `VersionFenceStepReconciler` how to
 * decide it would make the reconciler answer `unsupported` anyway, which is safe but pointless.
 */
export const VERSION_FENCED_CANONICAL_TOOL_KEYS: ReadonlySet<string> = new Set([
  'task_status_move',
  'task_comment_create',
])

/**
 * Pulls the `action_log_id` out of a journaled tool result so the step row can record it.
 *
 * The CoreEngine-backed canonical tools and `helper_run_start` return a JSON document carrying
 * `action_log_id`. Spawn uses its own CoreEngine authority and transaction; recognizing its
 * returned journal id here preserves that exact parent-step correlation during normal settlement.
 * It does not add spawn to `CORE_ENGINE_BACKED_CANONICAL_TOOL_KEYS` or change interrupted-step
 * recovery classification. Non-journaled tools return prose, so parsing is limited to these known
 * result producers.
 */
export function extractCoreEngineActionLogId(toolKey: string, toolResult: unknown): string | null {
  toolKey = normalizeLegacyToolName(toolKey)
  if (!CORE_ENGINE_BACKED_CANONICAL_TOOL_KEYS.has(toolKey) && toolKey !== 'helper_run_start') {
    return null
  }
  if (typeof toolResult !== 'string' || !toolResult.startsWith('{')) return null
  const result = safeParseStepToolResult(toolResult)
  // Keep an original action-log reference in the result without attributing it to the replay.
  if (typeof result?.prior_attempt_ref === 'string') return null
  const value = result?.action_log_id
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * Verifies the non-model internal settlement signal against the exact durable step and journal.
 * A tool-returned JSON shape is never sufficient by itself: an arbitrary executor result must not
 * be able to suppress the loop's normal fenced settlement. For visible Chat replies, the
 * `runtime_wait` field is only a transport hint and may be omitted by the result budget. The
 * committed step, action-log result, and attributed terminal reply are the authority.
 */
export async function hasExactAuthoritySettledStep(params: {
  db: Db
  tenantId: string
  runId: string
  stepId: string
  toolCallId: string
  toolResult: string
}): Promise<boolean> {
  try {
    const persisted = await readRecoveryRepository(params.tenantId, params.db, scope =>
      getExactAgentStepAuthority(scope, params.runId, params.stepId, params.toolCallId),
    )
    if (!persisted?.action_log_id) return false

    const asRecord = (value: unknown): Record<string, unknown> | null =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null
    const stepResult = asRecord(persisted.step_result_json)
    const actionResult = asRecord(persisted.action_result_json)
    const stepAuthority = asRecord(stepResult?.runtime_authority)
    const actionAuthority = asRecord(actionResult?.runtime_authority)
    const exactJournalBinding = Boolean(
      persisted.core_engine_idempotency_key &&
      persisted.core_engine_idempotency_key === persisted.action_idempotency_key &&
      ((persisted.tool_key === 'chat_message_create' && persisted.action_source === 'chat') ||
        (persisted.tool_key !== 'chat_message_create' && persisted.action_source === 'agent'))
    )
    if (!exactJournalBinding) return false

    if (persisted.tool_key === 'chat_message_create') {
      const messageId = stepResult?.message_id
      if (
        typeof messageId !== 'string' ||
        stepAuthority?.step_settled !== true ||
        stepAuthority.step_id !== params.stepId
      ) {
        return false
      }

      // Preserve the existing success-row proof for already-deployed replies. The new versioned
      // seed is required only while a queued reservation still needs its result reconstructed.
      if (persisted.action_status === 'success') {
        if (actionAuthority?.step_settled !== true || actionAuthority.step_id !== params.stepId) {
          return false
        }
        const receipt = await readRecoveryRepository(params.tenantId, params.db, scope =>
          getFinalizedAgentChatReceipt(scope, persisted.step_session_id, params.runId, messageId),
        )
        return Boolean(receipt)
      }

      if (persisted.action_status !== 'queued' || persisted.action_result_json !== null) {
        return false
      }
      const seed = readCanonicalChatFinalizerSeed(persisted.action_plan_json)
      const seedAction = asRecord(seed?.actions[0])
      const seedPayload = asRecord(seedAction?.payload)
      const intent = asRecord(persisted.action_intent_json)
      const intentPayload = asRecord(intent?.payload)
      const exactSeedBinding = Boolean(
        seed &&
        seed.tenant_id === params.tenantId &&
        seed.session_id === persisted.step_session_id &&
        seed.run_id === params.runId &&
        seed.tool_call_id === params.toolCallId &&
        seed.agent_id === persisted.action_agent_id &&
        seed.idempotency_key === persisted.action_idempotency_key &&
        intent?.intent === 'chat.message.create' &&
        seedPayload &&
        intentPayload &&
        intentPayload.thread_id === seedPayload.thread_id &&
        intentPayload.role === seedPayload.role &&
        intentPayload.content === seedPayload.content &&
        intentPayload.agent_session_id === seed.session_id &&
        intentPayload.agent_session_run_id === seed.run_id &&
        intentPayload.chat_turn_id === seed.turn_id
      )
      if (!exactSeedBinding || !seed) return false

      const receipt = await readRecoveryRepository(params.tenantId, params.db, scope =>
          getQueuedAgentChatFinalizerReceipt(scope, persisted.step_session_id, params.runId, messageId, seed),
        )

      return Boolean(
        receipt &&
        receipt.final_message_id === messageId &&
        seedPayload?.thread_id === receipt.thread_id &&
        seedPayload?.content === receipt.message_content
      )
    }

    // Other CoreEngine tools still use the existing explicit transport marker. Their settlement
    // behavior is not inferred from a completed generic step; the exact journal must agree too.
    if (persisted.action_status !== 'success') return false
    if (!params.toolResult.startsWith('{')) return false
    const parsed = JSON.parse(params.toolResult) as Record<string, unknown>
    const runtimeWait = parsed.runtime_wait as Record<string, unknown> | undefined
    if (
      runtimeWait?.stepSettled !== true ||
      runtimeWait.stepId !== params.stepId ||
      runtimeWait.actionLogId !== persisted.action_log_id
    ) {
      return false
    }
    return Boolean(
      actionAuthority?.step_settled === true && actionAuthority.step_id === params.stepId
    )
  } catch {
    return false
  }
}

/** The `raw_intent.intent` each journaling tool submits to CoreEngine. */
const CORE_ENGINE_INTENT_BY_TOOL_KEY: Readonly<Record<string, string>> = {
  task_create: 'tasks.create',
  chat_message_create: 'chat.message.create',
  person_question_ask: 'agent_runtime.wait.open',
  task_wait: 'agent_runtime.wait.open',
}
const CORE_ENGINE_SOURCE_BY_TOOL_KEY: Readonly<Record<string, 'chat' | 'agent'>> = {
  task_create: 'chat',
  chat_message_create: 'chat',
  person_question_ask: 'agent',
  task_wait: 'agent',
}

/**
 * Reconciler for CoreEngine-routed tools.
 *
 * The lookup requires the exact idempotency key persisted on the step by the same helper used by
 * the executor. Tenant + agent + intent + an approximate time window is not correlation: another
 * call can share all four and must never be allowed to prove this step landed.
 */
export class ActionLogStepReconciler implements StepSideEffectReconciler {
  constructor(
    private readonly dependencies: {
      db: Db
      agentId: string
    }
  ) {}

  async reconcile(input: {
    tenantId: string
    step: DurableStepRecord
    expiredLeaseSnapshot?: { owner: string; generation: number; expiresAtToken: string }
  }): Promise<StepReconciliationOutcome> {
    const { step } = input

    const intent = CORE_ENGINE_INTENT_BY_TOOL_KEY[step.toolKey]
    if (!intent) {
      return { kind: 'unsupported', reason: `no CoreEngine intent registered for ${step.toolKey}` }
    }
    if (!step.coreEngineIdempotencyKey) {
      return {
        kind: 'unsupported',
        reason: 'step has no exact CoreEngine idempotency correlation',
      }
    }
    let query = this.dependencies.db
      .selectFrom('action_log')
      .select(['id', 'status', 'idempotency_key', 'plan_json', 'result_json'])
      .where('tenant_id', '=', input.tenantId)
      .where('source', '=', CORE_ENGINE_SOURCE_BY_TOOL_KEY[step.toolKey] ?? 'chat')
      .where('agent_id', '=', this.dependencies.agentId)
      .where('idempotency_key', '=', step.coreEngineIdempotencyKey)
    if (step.actionLogId) query = query.where('id', '=', step.actionLogId)
    const rows = await query.execute()

    if (rows.length === 0) return { kind: 'not_found' }
    if (rows.length > 1) {
      // Two journal rows for one step cannot be told apart from here; asking is cheaper than
      // guessing wrong about a mutation that already happened.
      return {
        kind: 'unsupported',
        reason: `${rows.length} journal rows match this step's exact idempotency key`,
      }
    }

    const row = rows[0]!
    if (row.status === 'queued') {
      if (
        step.toolKey !== 'chat_message_create' ||
        !step.actionLogId ||
        !input.expiredLeaseSnapshot
      ) {
        return { kind: 'in_progress', actionLogId: row.id }
      }
      const seed = readCanonicalChatFinalizerSeed(row.plan_json)
      if (
        !seed ||
        seed.tenant_id !== input.tenantId ||
        seed.agent_id !== this.dependencies.agentId ||
        seed.run_id !== step.runId ||
        seed.tool_call_id !== step.toolCallId ||
        seed.idempotency_key !== step.coreEngineIdempotencyKey ||
        step.actionLogId !== row.id
      ) {
        return { kind: 'in_progress', actionLogId: row.id }
      }
      try {
        const repaired = await completeCanonicalChatFinalizerJournalTail({
          db: this.dependencies.db,
          actionLogId: row.id,
          idempotencyKey: step.coreEngineIdempotencyKey,
          binding: {
            tenantId: input.tenantId,
            turnId: seed.turn_id,
            sessionId: seed.session_id,
            runId: seed.run_id,
            toolCallId: seed.tool_call_id,
            agentId: seed.agent_id,
            stepId: step.id,
          },
          lease: {
            mode: 'expired_recovery',
            owner: input.expiredLeaseSnapshot.owner,
            generation: input.expiredLeaseSnapshot.generation,
            expiresAtToken: input.expiredLeaseSnapshot.expiresAtToken,
          },
        })
        return repaired
          ? { kind: 'landed', actionLogId: row.id, resultJson: repaired }
          : { kind: 'in_progress', actionLogId: row.id }
      } catch (error) {
        console.warn('CANONICAL_CHAT_FINALIZER_JOURNAL_TAIL_RECOVERY_FAILED', {
          action_log_id: row.id,
          failure_class: error instanceof Error ? error.name : 'UnknownError',
        })
        return { kind: 'in_progress', actionLogId: row.id }
      }
    }
    if (row.status === 'error') return { kind: 'not_found' }
    if (step.toolKey === 'task_create') {
      const normalized = step.normalizedInputJson
      const data = Array.isArray((row.result_json as any)?.data)
        ? ((row.result_json as any).data as Array<Record<string, unknown>>)
        : []
      const created = data.find((item) => item?.type === 'task.create.result')?.task as
        | Record<string, unknown>
        | undefined
      const taskId = typeof created?.id === 'string' ? created.id : null
      if (!normalized || !taskId) {
        return {
          kind: 'unsupported',
          reason: 'task_create journal is missing its exact input or created task post-condition',
        }
      }
      const persisted = await this.dependencies.db
        .selectFrom('task')
        .select(['id', 'assigned_agent_id', 'status'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', taskId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      const requestedAgent = normalized.assigned_agent_id ?? null
      const requestedStatus = normalized.status ?? null
      if (
        !persisted ||
        (requestedAgent !== null && persisted.assigned_agent_id !== requestedAgent) ||
        (requestedStatus !== null && persisted.status !== requestedStatus)
      ) {
        return {
          kind: 'unsupported',
          reason: 'task_create create+assignment/status post-conditions do not match',
        }
      }
    }
    return { kind: 'landed', actionLogId: row.id, resultJson: step.resultJson }
  }
}

function occTokenMatches(expected: unknown, current: Date): boolean {
  // Mirrors assertOcc (executor/shared.ts:176): exact ISO-8601 string comparison, not Date maths.
  return typeof expected === 'string' && current.toISOString() === expected
}

/**
 * Reconciler for version-fenced direct writers.
 *
 * The mechanism it reads is already load-bearing in production: every canonical task-mutating tool
 * asserts an `expected_task_updated_at` token via `ensureTaskVersion` and bumps `task.updated_at`
 * inside the SAME transaction as its write. So the token is a durable landing witness:
 *
 *   - token still matches  → the transaction never committed → the write did NOT land.
 *   - token moved AND the tool's post-condition holds → the write landed.
 *   - token moved and the post-condition does not hold → something else changed the task; this
 *     adapter cannot separate that from a partial landing, so it refuses to answer.
 *
 * Refusing is the important case. `unsupported` becomes `stop_side_effect_unknown` in the decision
 * table, which asks a human — never a blind retry of a mutation that may already have happened.
 */
export class VersionFenceStepReconciler implements StepSideEffectReconciler {
  constructor(
    private readonly dependencies: {
      db: Db
      agentId: string
    }
  ) {}

  async reconcile(input: {
    tenantId: string
    step: DurableStepRecord
  }): Promise<StepReconciliationOutcome> {
    const payload = input.step.normalizedInputJson
    if (!payload) {
      return { kind: 'unsupported', reason: 'step did not persist normalized_input_json' }
    }
    switch (input.step.toolKey) {
      case 'task_status_move':
        return this.reconcileStatusMove(input.tenantId, payload)
      case 'task_comment_create':
        return this.reconcileCommentCreate(input.tenantId, payload)
      default:
        return {
          kind: 'unsupported',
          reason: `no landing post-condition defined for ${input.step.toolKey}`,
        }
    }
  }

  /**
   * `task_status_move` (taskTools.ts:214) moves one or more tasks in a single transaction. The
   * requested `status` is the post-condition. A batch that comes back mixed — some moved, some not
   * — cannot have been produced by that single transaction, so it is reported as undecidable.
   */
  private async reconcileStatusMove(
    tenantId: string,
    payload: Record<string, unknown>
  ): Promise<StepReconciliationOutcome> {
    const taskIds = Array.isArray(payload.task_ids)
      ? payload.task_ids.filter((value): value is string => typeof value === 'string')
      : []
    const requestedStatus = payload.status
    const expectedByTaskId = (payload.expected_task_updated_at_by_task_id ?? {}) as Record<
      string,
      unknown
    >
    if (taskIds.length === 0 || typeof requestedStatus !== 'string') {
      return { kind: 'unsupported', reason: 'task_status_move payload is not decidable' }
    }

    const verdicts: Array<'landed' | 'not_landed' | 'undecidable'> = []
    for (const taskId of taskIds) {
      const task = await loadTask(this.dependencies.db, tenantId, taskId)
      if (!task) {
        // The task is gone; whether this step moved it first is unknowable from here.
        verdicts.push('undecidable')
        continue
      }
      if (occTokenMatches(expectedByTaskId[taskId], task.updated_at)) {
        verdicts.push('not_landed')
        continue
      }
      verdicts.push(task.status === requestedStatus ? 'landed' : 'undecidable')
    }

    if (verdicts.includes('undecidable')) {
      return { kind: 'unsupported', reason: 'task version moved without the requested status' }
    }
    if (verdicts.every((verdict) => verdict === 'not_landed')) return { kind: 'not_found' }
    if (verdicts.every((verdict) => verdict === 'landed')) {
      return { kind: 'landed', actionLogId: null }
    }
    return {
      kind: 'unsupported',
      reason: 'task_status_move batch is partly landed, which its transaction cannot produce',
    }
  }

  /**
   * `task_comment_create` (taskTools.ts:407) inserts the comment and calls `touchTaskVersion`
   * (taskTools.ts:84) in one transaction, so the task version bump witnesses the insert. The
   * post-condition is the comment itself: same task, authored by this agent, body byte-equal to the
   * trimmed payload body that `insertCommentWithMentions` (executor/shared.ts:259) writes.
   */
  private async reconcileCommentCreate(
    tenantId: string,
    payload: Record<string, unknown>
  ): Promise<StepReconciliationOutcome> {
    const taskId = payload.task_id
    const body = payload.body
    if (typeof taskId !== 'string' || typeof body !== 'string') {
      return { kind: 'unsupported', reason: 'task_comment_create payload is not decidable' }
    }
    const task = await loadTask(this.dependencies.db, tenantId, taskId)
    if (!task) return { kind: 'unsupported', reason: 'task no longer exists' }
    if (occTokenMatches(payload.expected_task_updated_at, task.updated_at)) {
      return { kind: 'not_found' }
    }

    const comments = await this.dependencies.db
      .selectFrom('task_comment')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .where('author_agent_id', '=', this.dependencies.agentId)
      .where('body', '=', body.trim())
      .where('deleted_at', 'is', null)
      .execute()

    if (comments.length === 1) return { kind: 'landed', actionLogId: null }
    if (comments.length === 0) {
      // The version moved but this agent's comment is not there: a concurrent writer, not us.
      return { kind: 'unsupported', reason: 'task version moved without this agent comment' }
    }
    return { kind: 'unsupported', reason: 'more than one identical comment by this agent' }
  }
}

/** Routes each step to the reconciler that matches how its tool proves a landing. */
export class CanonicalStepReconciler implements StepSideEffectReconciler {
  private readonly actionLog: ActionLogStepReconciler
  private readonly versionFence: VersionFenceStepReconciler

  constructor(dependencies: { db: Db; agentId: string }) {
    this.actionLog = new ActionLogStepReconciler(dependencies)
    this.versionFence = new VersionFenceStepReconciler(dependencies)
  }

  async reconcile(input: {
    tenantId: string
    step: DurableStepRecord
  }): Promise<StepReconciliationOutcome> {
    if (CORE_ENGINE_BACKED_CANONICAL_TOOL_KEYS.has(input.step.toolKey)) {
      return this.actionLog.reconcile(input)
    }
    if (VERSION_FENCED_CANONICAL_TOOL_KEYS.has(input.step.toolKey)) {
      return this.versionFence.reconcile(input)
    }
    return { kind: 'unsupported', reason: `no reconciler registered for ${input.step.toolKey}` }
  }
}

/** Builds the service with this runtime's tool classification and reconcilers wired in. */
export function buildCanonicalStepRecoveryService(dependencies: {
  db: Db
  agentId: string
  maxAttempts?: number
}): StepRecoveryService {
  return new StepRecoveryService({
    toolMetadata: (toolKey) =>
      deriveStepRecoveryToolMetadata(
        (metadataMap as Record<string, { idempotent: boolean; side_effects: boolean }>)[toolKey] ??
          null,
        {
          toolKey,
          coreEngineBackedToolKeys: CORE_ENGINE_BACKED_CANONICAL_TOOL_KEYS,
          versionFencedToolKeys: VERSION_FENCED_CANONICAL_TOOL_KEYS,
        }
      ),
    reconciler: new CanonicalStepReconciler(dependencies),
    ...(dependencies.maxAttempts === undefined
      ? {}
      : { options: { maxAttempts: dependencies.maxAttempts } }),
  })
}

/** Identity and payload shared by every write into `agent_session_step`. */
export interface StepRecordIdentity extends AgentSessionStepWriteIdentity {
  db: Db
}

/**
 * The single INSERT into `agent_session_step`.
 *
 * Both halves of the durable step contract go through this function — the write-ahead path
 * (`beginStepRecord`) and the post-hoc path (`appendStepRecord`) — so the contract columns cannot
 * drift between them and there is no second, differently-shaped writer to keep in sync.
 *
 * The conflict target is `idx_agent_session_step_run_tool_call`, the pre-existing unique index on
 * `(run_id, tool_call_id)`. This runtime has no exact-run continuation owner, so a conflict is not
 * permission to dispatch again: the insert does nothing, then the persisted identity is inspected.
 * Only an exact terminal pre-dispatch refusal can reuse the existing receipt. Completed rows and
 * different input hashes are never overwritten.
 */
async function writeStepRow(
  identity: StepRecordIdentity,
  outcome: {
    stepId: string
    lifecycle: DurableStepStatus
    startedAt: Date
    completedAt: Date | null
    resultStatus: string
    resultJson: Record<string, unknown>
    latencyMs: number
    actionLogId: string | null
    errorJson?: Record<string, unknown> | null
  }
): Promise<string> {
  const { chat_program_evidence: programEvidence, ...stepResult } = outcome.resultJson
  const boundedResultJson = enforceCanonicalAgentStepResultPersistenceBudget({
    toolName: identity.toolKey,
    resultJson: stepResult,
  })
  const durabilityReady = await isAgentRuntimeDurabilityReady({ db: identity.db })
  const inputHash = durabilityReady ? computeStepInputHash(identity.normalizedInputJson) : null
  const coreEngineIdempotencyKey = durabilityReady
    ? computeCanonicalCoreEngineIdempotencyKey(identity.toolKey, identity.normalizedInputJson)
    : null
  return identity.db.transaction().execute(async (trx) => {
    // Materialized dependencies acquire session then run before the INSERT's live-lease check.
    // The expiry is sampled by Postgres after those locks, including any wait to acquire them.
    const writeAt = new Date()
    // Two statements, one contract. They differ in the seven step-durability columns
    // (`attempt`, `input_hash`, `status`, `checkpoint_json`, `started_at`, `completed_at`,
    // `core_engine_idempotency_key`) and in the statement-level lease predicate — the exact set
    // that the 2026-08-17 withdrawal removed because naming it against a database that lacks it
    // raises 42703 on every tool dispatch.
    //
    // INSERT ... SELECT consumes the locked, admitted run. The run lock remains held to COMMIT,
    // so a generation change cannot intervene between admission and the step write.
    //
    // `on conflict (run_id, tool_call_id) do nothing` is in BOTH: that unique index is applied
    // either way (`supabase/migrations/20260404120000_create_agent_runtime_runs_steps.sql:50`), so
    // duplicate-dispatch protection never depends on the gate.
    const insertResult = await insertFencedAgentSessionStep(
      { tenantId: identity.tenantId, trx }, identity, outcome,
      durabilityReady, inputHash, coreEngineIdempotencyKey, boundedResultJson, writeAt,
    )
    const inserted = insertResult.rows[0]
    if (inserted) {
      // Failed calls can have completed host reads. Store their proof with
      // the step too; only successful calls can supply a memory conclusion.
      if (identity.toolKey === 'code.run' && programEvidence)
        await persistChatProgramMemoryEvidence(trx, { tenantId: identity.tenantId, stepId: inserted.id,
          generation: identity.runLeaseGeneration, evidence: programEvidence as ChatProgramMemoryEvidence })
      if (outcome.lifecycle !== 'running') {
        const { recordCanonicalDispatchCounters } = await import('./tool-execution/canonicalToolDispatch')
        await recordCanonicalDispatchCounters({ db: trx, tenantId: identity.tenantId,
          runId: identity.runId, stepId: inserted.id, resultStatus: outcome.resultStatus, resultJson: stepResult })
      }
      return inserted.id
    }

    // A zero-row INSERT means a real identity conflict, that the run finished under us, or — with
    // durability on — that the post-lock lease predicate rejected an expiry. Re-take the row lock
    // so lease loss and a finished run surface as the canonical non-retryable error rather than
    // as a confusing identity mismatch.
    await lockForegroundRunLease(
      trx,
      {
        sessionId: identity.sessionId,
        runId: identity.runId,
        tenantId: identity.tenantId,
        owner: identity.runLeaseOwner,
        generation: identity.runLeaseGeneration,
      },
      durabilityReady
    )

    // The logical-input comparison exists only where `input_hash` was persisted. Against a row
    // written without one there is nothing to compare, and recomputing the hash from the current
    // input would only re-derive it, so the legacy branch compares identity without it and reports
    // the applied `result_status` instead of the durable `status`.
    const existing = await getAgentStepDispatchIdentity(
      { tenantId: identity.tenantId, trx }, identity.runId, identity.toolCallId, durabilityReady,
    )
    if (!existing) {
      throw new Error('STEP_IDENTITY_CONFLICT: conflicting step disappeared before inspection')
    }
    const identityMatches =
      existing.session_id === identity.sessionId &&
      existing.tenant_id === identity.tenantId &&
      normalizeLegacyToolName(existing.tool_key) === identity.toolKey &&
      (!('input_hash' in existing) || existing.input_hash === inputHash)
    if (!identityMatches) {
      throw new Error(
        `STEP_IDENTITY_MISMATCH: run ${identity.runId} reused tool_call_id ${identity.toolCallId} with different logical input`
      )
    }
    const observedState = 'status' in existing ? existing.status : existing.result_status
    const storedError = asRecord(existing.error_json)
    if (outcome.errorJson?.attempt_outcome === 'refused' &&
        outcome.errorJson.dispatch_state === 'not_dispatched' &&
        storedError?.attempt_outcome === 'refused' && storedError.dispatch_state === 'not_dispatched' &&
        existing.result_status === 'error' && (!('status' in existing) || existing.status === 'failed') &&
        ('input_hash' in existing || computeStepInputHash(asRecord(existing.normalized_input_json) ?? {}) ===
          computeStepInputHash(identity.normalizedInputJson))) {
      return existing.id
    }
    throw new Error(
      `STEP_DUPLICATE_DISPATCH: step ${existing.id} is already ${observedState}; it was not overwritten or re-executed`
    )
  })
}

/**
 * Write-ahead half of the durable step contract (spec C1).
 *
 * Persists the step as `running` BEFORE the tool executes, so a process that dies mid-tool leaves a
 * row on disk instead of leaving no row at all and making the executed side effect invisible.
 *
 * The crash signature depends on the durability gate. With it open the row carries the durable pair
 * `started_at` set / `completed_at` null, which is the signature `recoverInterruptedAgentRunSteps`
 * reads back; with it closed the surviving signature is the applied `result_status = 'running'` and
 * nothing sweeps it, because the recovery sweep is fenced on the same readiness. The write-ahead
 * ordering — and therefore the guarantee that a dispatched tool always has a row — is the same
 * either way.
 *
 * Ordering is the whole point: this must be awaited before the tool is dispatched, and nothing here
 * may move after `executeTool`. The "write-ahead ordering in the loop" suite in stepRecovery.test.ts
 * pins the call order in the source; the kill test under scripts/agent-runtime/ pins the effect it
 * exists for.
 */
export async function beginStepRecord(
  identity: StepRecordIdentity,
  params: { startedAt: Date }
): Promise<string> {
  return writeStepRow(identity, {
    stepId: crypto.randomUUID(),
    lifecycle: 'running',
    startedAt: params.startedAt,
    completedAt: null,
    resultStatus: 'running',
    resultJson: {},
    latencyMs: 0,
    actionLogId: null,
    errorJson: null,
  })
}

/**
 * Outcome half of the durable step contract: records what the tool answered and closes the
 * execution window. Never inserts — the row is guaranteed to exist because `beginStepRecord` ran
 * first; if it somehow does not, the update is a no-op and the step stays `running`, which
 * recovery treats conservatively rather than as a silent success.
 */
type SettleStepRecordInput = AgentSessionStepSettleInput

/**
 * Settle an already-open step using the caller's transaction. The owner must hold the same live
 * run lease fence that protects ordinary settlement; this variant exists for a business commit
 * that must include the step result in its own transaction.
 */
export async function settleStepRecordInTransaction(
  params: SettleStepRecordInput & {
    db: Transaction<Database>
  }
): Promise<string> {
  const { chat_program_evidence: programEvidence, ...stepResult } = params.resultJson
  // Preserve the refusal's original step link even when the result body is compacted.
  if (params.resultStatus === 'error' && typeof stepResult.tool_result === 'string') {
    const replay = safeParseStepToolResult(stepResult.tool_result)
    if (typeof replay?.prior_attempt_ref === 'string')
      stepResult.prior_attempt_ref = replay.prior_attempt_ref
  }
  const boundedResultJson = enforceCanonicalAgentStepResultPersistenceBudget({
    toolName: params.toolKey,
    resultJson: stepResult,
  })
  const durabilityReady = await isAgentRuntimeDurabilityReady({ db: params.db })
  const trx = params.db
  const writeAt = new Date()
  // The open-step window is expressed on whichever column `beginStepRecord` just wrote it to, and
  // the two must move together: a settle that required `status = 'running'` while begin stopped
  // setting `status` would reject every step it was meant to close. Both branches keep settle
  // idempotent — a second settle finds a terminal state and raises the same mismatch error.
  const updateResult = await settleFencedAgentSessionStep(
    { tenantId: params.tenantId, trx }, params, boundedResultJson, durabilityReady, writeAt,
  )
  const updated = updateResult.rows[0]
  if (!updated) {
    // Preserve the distinction between a lost lease / finished run and a mismatched or already
    // closed step row.
    await lockForegroundRunLease(
      trx,
      {
        runId: params.runId,
        tenantId: params.tenantId,
        owner: params.runLeaseOwner,
        generation: params.runLeaseGeneration,
      },
      durabilityReady
    )
    throw new Error(`STEP_SETTLE_FENCE_MISMATCH: step ${params.stepId} is not open on its run`)
  }
  if (params.toolKey === 'code.run' && programEvidence)
    await persistChatProgramMemoryEvidence(trx, { tenantId: params.tenantId, stepId: params.stepId,
      generation: params.runLeaseGeneration, evidence: programEvidence as ChatProgramMemoryEvidence })
  const { recordCanonicalDispatchCounters } = await import('./tool-execution/canonicalToolDispatch')
  await recordCanonicalDispatchCounters({ db: trx, tenantId: params.tenantId,
    runId: params.runId, stepId: params.stepId, resultStatus: params.resultStatus, resultJson: stepResult })
  return params.stepId
}

export async function settleStepRecord(
  params: SettleStepRecordInput & { db: Db }
): Promise<string> {
  return params.db
    .transaction()
    .execute((trx) => settleStepRecordInTransaction({ ...params, db: trx }))
}

/**
 * Post-hoc step write, for outcomes that were decided without ever dispatching a tool — argument
 * validation rejections and policy refusals. There is no execution window to protect, so the row
 * is written once, already terminal.
 */
export async function appendStepRecord(params: {
  db: Db
  sessionId: string
  tenantId: string
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  stepIndex: number
  toolCallId: string
  toolKey: string
  resultStatus: string
  inputJson: Record<string, unknown>
  normalizedInputJson: Record<string, unknown>
  resultJson: Record<string, unknown>
  latencyMs: number
  actionLogId?: string | null
  errorJson?: Record<string, unknown> | null
}): Promise<string> {
  const now = new Date()
  return writeStepRow(params, {
    stepId: crypto.randomUUID(),
    lifecycle: params.resultStatus === 'error' ? 'failed' : 'completed',
    startedAt: new Date(now.getTime() - Math.max(0, params.latencyMs)),
    completedAt: now,
    resultStatus: params.resultStatus,
    resultJson: params.resultJson,
    latencyMs: params.latencyMs,
    actionLogId: params.actionLogId ?? null,
    errorJson: params.errorJson,
  })
}

function safeParseStepToolResult(result: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(result))
  } catch {
    return null
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function toDurableStepStatus(value: string): DurableStepStatus {
  return value === 'running' || value === 'completed' || value === 'failed' ? value : 'unknown'
}

/**
 * Renders the blocked steps of a run as the human-facing question the ask comment carries.
 *
 * Shaped exactly like the `person_question_ask` tool's comment (`taskTools.ts:625-641`):
 * question, then reasons, then a recommended next step — so an operator reading the task cannot
 * tell a recovery ask from an ask the agent itself raised.
 */
function renderSideEffectUnknownAsk(error: SideEffectUnknownError): {
  question: string
  reasons: string[]
  recommendedNextStep: string
  commentBody: string
} {
  const question = error.ask_human.question
  /**
   * The typed identity travels in the reasons, not only in prose. `createAsk` stores them in
   * `resume_payload`, and `renderSessionAsk` (task/prompt.ts:533) renders that payload back into
   * the prompt, so this is the channel by which the model sees SIDE_EFFECT_UNKNOWN after the human
   * answers. Changing the shape here changes what the model is told.
   */
  const reasons = [
    `${error.error_code} (${error.tool_key}, step ${error.step_id}, attempt ${error.attempt}, cause ${error.cause}): ${error.what_went_wrong}`,
  ]
  const recommendedNextStep =
    'Reply with the structured recovery choice confirm_completed or confirm_not_executed for this exact step. Do not repeat the call while this ask is open.'
  const commentBody = [
    question,
    `Reasons:\n${reasons.map((reason) => `- ${reason}`).join('\n')}`,
    `Recommended next step: ${recommendedNextStep}`,
  ].join('\n\n')
  return { question, reasons, recommendedNextStep, commentBody }
}

/** What the sweep did about a run it could not resolve without a human. */
export interface SideEffectUnknownAskOutcome {
  askId: string
  commentId: string
  /** False when the session has no task comment surface to ask on; the run stays blocked. */
  raised: boolean
}

/**
 * Raises the human question for a blocked run, on the one seam that a human reply can resolve.
 *
 * `agent_session_ask` has exactly one writer (`AgentSessionService.createAsk`) and one resolver
 * (`resolveAsksFromTaskComment`), which matches a reply against `surface_ref.comment_id`. So the
 * comment must exist first and its id must be handed to `createAsk` — a question posted without
 * that row can never resume the session.
 *
 * `AgentSessionService` is imported lazily: it imports the canonical tool registry, so a static
 * import from inside the canonical runtime would close an import cycle.
 */
async function raiseSideEffectUnknownAsk(params: {
  db: Db
  tenantId: string
  sessionId: string
  runId: string
  agentId: string
  recoveryLease: RunLease
  error: SideEffectUnknownError
}): Promise<SideEffectUnknownAskOutcome | null> {
  const rendered = renderSideEffectUnknownAsk(params.error)
  const committed = await withRecoveryRunLease({
    db: params.db,
    tenantId: params.tenantId,
    sessionId: params.sessionId,
    lease: params.recoveryLease,
    execute: async (trx) => {
      const session = await getAgentSession({ tenantId: params.tenantId, trx }, params.sessionId)
      if (!session || session.source_entity_type !== 'task') {
        // Only task sessions have a comment surface a human reply can be matched against. A chat
        // session stays blocked and is reported; it is not silently resumed.
        return { outcome: null, openedWaitEvent: null }
      }
      const taskId = session.source_entity_id

      // Serialize the recovery ask with task writers before reading or touching the task. The
      // Kysely PostgreSQL timestamp parser exposes `updated_at` as a millisecond Date, while the
      // column can retain microseconds; a Date equality predicate below would therefore reject an
      // unchanged row. The row lock is the actual concurrency fence for this transaction.
      const lockedTask = await trx
        .selectFrom('task')
        .select('id')
        .where('tenant_id', '=', params.tenantId)
        .where('id', '=', taskId)
        .where('deleted_at', 'is', null)
        .forUpdate()
        .executeTakeFirst()
      if (!lockedTask) {
        throw new Error(`Task ${taskId} no longer exists; cannot raise the recovery ask.`)
      }

      // Do not emit a second comment for the same exact step. Unrelated recovery asks do not
      // suppress this one: confirmation authority is per step, not per session.
      const openAsks = await trx
        .selectFrom('agent_session_ask')
        .select(['id', 'tool_call_id', 'resume_payload', 'surface_ref'])
        .where('tenant_id', '=', params.tenantId)
        .where('session_id', '=', params.sessionId)
        .where('status', '=', 'open')
        .orderBy('created_at', 'desc')
        .execute()
      for (const openAsk of openAsks) {
        const resumePayload = asRecord(openAsk.resume_payload)
        const recovery = asRecord(resumePayload?.recovery)
        const surfaceRef = asRecord(openAsk.surface_ref)
        if (
          recovery?.step_id === params.error.step_id &&
          openAsk.tool_call_id === params.error.tool_call_id &&
          typeof surfaceRef?.comment_id === 'string'
        ) {
          return {
            outcome: {
              askId: openAsk.id,
              commentId: surfaceRef.comment_id,
              raised: false,
            },
            openedWaitEvent: null,
          }
        }
      }

      const commentId = await insertCommentWithMentions({
        trx,
        tenantId: params.tenantId,
        taskId,
        agentId: params.agentId,
        body: rendered.commentBody,
      })
      // The row lock above is held through this transaction, so this update cannot race another
      // Task writer; the version bump keeps the task's own change feed aware of the question.
      const touched = await trx
        .updateTable('task')
        .set({ updated_at: new Date() })
        .where('id', '=', taskId)
        .where('tenant_id', '=', params.tenantId)
        .returning(['id'])
        .executeTakeFirst()
      if (!touched) throw new Error(`Task ${taskId} changed while raising the recovery ask.`)
      const { agentSessionService } = await import('../../../services/AgentSessionService')
      const created = await agentSessionService.createRecoveryAskInTransaction(
        {
          sessionId: params.sessionId,
          tenantId: params.tenantId,
          runId: params.runId,
          // The blocked step's own tool_call_id, so the ask and step correlate exactly.
          toolCallId: params.error.tool_call_id,
          taskId,
          sourceCommentId: commentId,
          decisionState: 'waiting_for_human',
          reasons: rendered.reasons,
          recommendedNextStep: rendered.recommendedNextStep,
          recovery: {
            schema: 'sara.step-recovery.confirmation.v1',
            runId: params.runId,
            stepId: params.error.step_id,
            options: ['confirm_completed', 'confirm_not_executed'],
          },
        },
        trx
      )

      // The same waiting state the loop's ask-human stop action leaves behind. It shares the
      // claimant's locked run transaction with comment/ask/wait creation.
      const parked = await parkAgentSessionForRecovery({ tenantId: params.tenantId, trx }, params.sessionId, params.runId, {
          status: 'yielding',
          decision_state: 'waiting_for_human',
          awaiting_input: true,
          lock_status: 'yielding',
          next_recheck_at: null,
          last_forced_yield_reason: 'ask_human',
          updated_at: new Date(),
        },
      )
      if (!parked) throw new Error('STEP_RECOVERY_SESSION_FENCE_MISMATCH')

      return {
        outcome: { askId: created.ask.id, commentId, raised: true },
        openedWaitEvent: created.openedWaitEvent,
      }
    },
  })
  if (committed.openedWaitEvent) {
    await fanoutRuntimeEvent(committed.openedWaitEvent, {
      fanout: createRuntimeEventDualWriteFanout(params.db),
      onFanoutError: createRuntimeEventFanoutErrorReporter('step_recovery_ask_wait_opened'),
    })
  }
  return committed.outcome
}

/** One interrupted run, with the outcome of applying the C1 decision table to its open steps. */
export interface RunStepRecoveryOutcome {
  runId: string
  sessionId: string
  tenantId: string
  plan: StepRecoveryPlan
  /** True when at least one step needs a human or lacks an exact continuation owner. */
  blocked: boolean
  /** The ask raised for a blocked run, or null when none could be raised. */
  ask: SideEffectUnknownAskOutcome | null
}

export interface StepRecoverySweepResult {
  /** True when an existing bounded candidate sweep has another repository page. */
  hasMore?: boolean
  scannedRuns: number
  recoveredSteps: number
  blockedRuns: string[]
  asksRaised: number
  outcomes: RunStepRecoveryOutcome[]
}

/**
 * Repairs only the journal tail of an already-finished canonical assistant reply. This is a
 * separate eligibility arm from unfinished-run recovery: it never claims, renews, releases, or
 * reopens the run, and the normal expired-run processor remains the only owner of timeouts/work.
 */
async function recoverQueuedCanonicalChatFinalizerTails(input: {
  db: Db
  repositoryDb?: Db
  tenantId: string
  limit: number
}): Promise<{ repaired: number; hasMore: boolean }> {
  const candidates = await readRecoveryRepository(input.tenantId, input.repositoryDb, scope =>
    listCanonicalChatFinalizerTailsPage(scope, { size: input.limit }),
  )
  let repaired = 0
  // Eligible tails remain durably queued for the next sweep when this page has a continuation.
  for (const reference of candidates.rows) {
    const persistedStep = await readRecoveryRepository(input.tenantId, input.repositoryDb, scope =>
      getAgentSessionStep(scope, reference.id),
    )
    if (!persistedStep) continue
    const candidate = { ...persistedStep, ...reference }
    const leaseGenerationToken = candidate.candidate_lease_generation
    const leaseGeneration =
      typeof leaseGenerationToken === 'string' && /^(0|[1-9][0-9]*)$/.test(leaseGenerationToken)
        ? Number(leaseGenerationToken)
        : Number.NaN
    if (
      !candidate.candidate_owner_user_id ||
      !candidate.candidate_agent_id ||
      !candidate.candidate_lease_owner ||
      !Number.isSafeInteger(leaseGeneration) ||
      !candidate.candidate_lease_expires_at_token
    ) {
      continue
    }
    const step: DurableStepRecord = {
      id: candidate.id,
      runId: candidate.run_id,
      stepIndex: candidate.step_index,
      toolCallId: candidate.tool_call_id,
      toolKey: candidate.tool_key,
      attempt: candidate.attempt,
      status: toDurableStepStatus(candidate.status),
      inputHash: candidate.input_hash,
      checkpointJson: asRecord(candidate.checkpoint_json),
      startedAt: candidate.started_at,
      completedAt: candidate.completed_at,
      errorJson: asRecord(candidate.error_json),
      resultJson: candidate.result_json,
      normalizedInputJson: asRecord(candidate.normalized_input_json),
      actionLogId: candidate.action_log_id,
      coreEngineIdempotencyKey: candidate.core_engine_idempotency_key,
    }
    const reconciler = new ActionLogStepReconciler({
      db: input.db,
      agentId: candidate.candidate_agent_id,
    })
    try {
      const outcome = await runWithDatabaseTenantContext(
        {
          tenantId: candidate.tenant_id,
          userId: candidate.candidate_owner_user_id,
          tenantRole: 'worker',
          isPlatformAdmin: false,
        },
        () =>
          reconciler.reconcile({
            tenantId: candidate.tenant_id,
            step,
            expiredLeaseSnapshot: {
              owner: candidate.candidate_lease_owner!,
              generation: leaseGeneration,
              expiresAtToken: candidate.candidate_lease_expires_at_token!,
            },
          })
      )
      if (outcome.kind === 'landed') repaired += 1
    } catch (error) {
      // The assistant reply and run are already terminal. A failed journal repair stays queued;
      // the next existing runtime-reentry pass can try the exact same reservation again.
      console.warn('CANONICAL_CHAT_FINALIZER_JOURNAL_TAIL_RECOVERY_FAILED', {
        tenant_id: candidate.tenant_id,
        run_id: candidate.run_id,
        step_id: candidate.id,
        failure_class: error instanceof Error ? error.name : 'UnknownError',
      })
    }
  }
  return { repaired, hasMore: candidates.next !== null }
}

const cachedArtifactEnvelope = z
  .object({
    schema: z.literal('sara.artifact-receipt.v1'),
    receipt: z
      .object({
        artifact_ref: z
          .string()
          .regex(new RegExp(`^art_[${PUBLIC_ID_ALPHABET}]{${PUBLIC_ID_BODY_LENGTH}}$`)),
        revision_ref: z.string().uuid(),
        operation_ref: z.string().uuid().nullable(),
        state: z.enum(['ready', 'queued', 'rendering', 'partial', 'failed', 'cancelled']),
        outputs: z.array(
          z.object({
            format: z.enum(['svg', 'png', 'pdf', 'docx', 'pptx']),
            state: z.enum(['queued', 'rendering', 'validating', 'ready', 'failed', 'cancelled']),
            output_ref: z.string().uuid().nullable(),
          })
        ),
        warnings: z.array(z.object({ code: z.string(), message: z.string() })),
      })
      .passthrough(),
    message_part: z.object({
      type: z.literal('artifact'),
      artifact_ref: z.string(),
      revision_ref: z.string(),
      operation_ref: z.string().nullable(),
    }),
  })
  .passthrough()

/** Delivery only. The recovery caller already holds session/run locks and the exact live lease. */
export async function repairCompletedArtifactCard(input: {
  trx: Transaction<Database>
  tenantId: string
  sessionId: string
  runId: string
  stepId: string
  ownerUserId: string
}): Promise<boolean> {
  const { trx, tenantId, sessionId, runId, stepId } = input
  const step = await getCompletedArtifactRecoveryStep({ tenantId, trx }, sessionId, runId, stepId)
  const result = asRecord(step?.result_json)
  if (!step || typeof result?.tool_result !== 'string') return false
  let envelope: z.infer<typeof cachedArtifactEnvelope>
  try {
    envelope = cachedArtifactEnvelope.parse(JSON.parse(result.tool_result))
  } catch {
    throw new Error('ARTIFACT_CARD_RECOVERY_RECEIPT_INVALID')
  }
  const { receipt, message_part: part } = envelope
  if (!receipt.warnings.some((warning) => warning.code === 'CARD_PERSIST_FAILED')) return false
  if (
    part.artifact_ref !== receipt.artifact_ref ||
    part.revision_ref !== receipt.revision_ref ||
    part.operation_ref !== receipt.operation_ref
  )
    throw new Error('ARTIFACT_CARD_RECOVERY_RECEIPT_INVALID')
  const session = await getAgentSession({ tenantId, trx }, sessionId)
  if (
    !session ||
    session.active_run_id !== runId ||
    session.status !== 'active' ||
    session.source_entity_type !== 'chat_thread'
  ) {
    throw new CanonicalAgentExecutorRuntimeStoppedError(
      'Artifact card recovery session is no longer active.'
    )
  }
  const turn = await trx
    .selectFrom('chat_turn')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('thread_id', '=', session.source_entity_id)
    .where('agent_session_id', '=', sessionId)
    .where('active_run_id', '=', runId)
    // Cancellation locks turn before session/run; never wait on that turn with recovery locks held.
    .forNoKeyUpdate()
    .noWait()
    .executeTakeFirst()
  if (!turn?.requested_by_user_id || turn.requested_by_user_id !== input.ownerUserId) {
    throw new CanonicalAgentExecutorRuntimeStoppedError(
      'Artifact card recovery has no authorized turn requester.'
    )
  }
  // Verify the stored creation and original relation, not just strings in a cached tool result.
  const artifacts = trx as unknown as Kysely<ArtifactDatabase>
  const revision = await artifacts
    .selectFrom('artifact_revision as revision')
    .innerJoin('artifact_instance as instance', (join) =>
      join
        .onRef('instance.id', '=', 'revision.artifact_id')
        .onRef('instance.tenant_id', '=', 'revision.tenant_id')
    )
    .innerJoin('artifact_relation as relation', (join) =>
      join
        .onRef('relation.to_id', '=', 'revision.id')
        .onRef('relation.tenant_id', '=', 'revision.tenant_id')
    )
    .select('revision.id')
    .where('revision.tenant_id', '=', tenantId)
    .where('revision.id', '=', receipt.revision_ref)
    .where('instance.public_id', '=', receipt.artifact_ref)
    .where('instance.owner_user_id', '=', turn.requested_by_user_id)
    .where('instance.deleted_at', 'is', null)
    .where('revision.created_by_user_id', '=', turn.requested_by_user_id)
    .where('revision.causative_session_id', '=', sessionId)
    .where('revision.causative_run_id', '=', runId)
    .where('revision.causative_step_id', '=', stepId)
    .where('relation.from_kind', '=', 'message_part')
    .where('relation.from_id', '=', turn.id)
    .where('relation.to_kind', '=', 'artifact_revision')
    .where('relation.relation_type', '=', 'attached_to')
    .where('relation.causative_tool_call_id', '=', stepId)
    .executeTakeFirst()
  if (!revision) throw new Error('ARTIFACT_CARD_RECOVERY_REFERENCE_NOT_ACCESSIBLE')
  if (receipt.operation_ref !== null) {
    const operation = await artifacts
      .selectFrom('artifact_render_operation')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', receipt.operation_ref)
      .where('revision_id', '=', receipt.revision_ref)
      .where('causative_step_id', '=', stepId)
      .where('causative_session_id', '=', sessionId)
      .where('causative_run_id', '=', runId)
      .executeTakeFirst()
    if (!operation) throw new Error('ARTIFACT_CARD_RECOVERY_REFERENCE_NOT_ACCESSIBLE')
  }
  const delivered = await persistCanonicalArtifactCard({
    db: trx,
    tenantId,
    receipt,
    runtime: {
      sessionId,
      runId,
      stepId,
      toolCallId: step.tool_call_id,
      chatThreadId: turn.thread_id,
      chatTurnId: turn.id,
    },
    operationKey: canonicalArtifactCreateOperationKey({
      sessionId,
      runId,
      toolCallId: step.tool_call_id,
    }),
  })
  if (delivered.warnings.some((warning) => warning.code === 'CARD_PERSIST_FAILED')) return false
  await markRecoveredArtifactCard(
    { tenantId, trx }, stepId, runId,
    { ...result, tool_result: JSON.stringify({ ...envelope, receipt: delivered }) },
  )
  return true
}

/**
 * A worker can disappear between two model calls, after its last read-only tool step completed.
 * P06's open-step sweep cannot find that run. Re-enter only when a resolved subprocess wait is
 * still in the same session's durable wake inbox and every persisted step is confirmed read-only;
 * a completed write, an unknown tool, or an unconfirmed step must never be replayed as a new run.
 */
async function recoverExpiredReadOnlyWaitRuns(input: {
  db: Db
  repositoryDb?: Db
  tenantId: string
  limit: number
}): Promise<boolean> {
  if (!(await isAgentRuntimeDurabilityReady({ db: input.db }))) return false
  const now = new Date()
  const candidates = await readRecoveryRepository(input.tenantId, input.repositoryDb, scope =>
    listExpiredReadOnlyWaitRunsPage(scope, now, { size: input.limit }),
  )

  for (const candidate of candidates.rows) {
    await runWithDatabaseTenantContext(
      {
        tenantId: candidate.tenant_id,
        userId: null,
        tenantRole: 'worker',
        isPlatformAdmin: false,
      },
      async () => {
        const leaseService = new RunLeaseService(input.db)
        const lease = await leaseService.claimExpired(
          candidate.run_id,
          new Date(),
          candidate.tenant_id
        )
        if (!lease) return
        let recovered = false
        let failure: unknown = null
        try {
          recovered = await input.db.transaction().execute(async (trx) => {
            const session = await lockAgentSessionForReadOnlyRecovery({ tenantId: candidate.tenant_id, trx }, candidate.session_id)
            const run = await lockAgentRunForReadOnlyRecovery({ tenantId: candidate.tenant_id, trx }, candidate.run_id)
            const settledAt = new Date()
            if (
              !session ||
              !run ||
              session.active_run_id !== run.id ||
              session.status !== 'active' ||
              session.source_entity_type !== 'task' ||
              session.lock_status !== 'processing' ||
              session.next_recheck_at !== null ||
              run.finished_at !== null ||
              run.lease_owner !== lease.owner ||
              Number(run.lease_generation) !== lease.generation ||
              !run.lease_expires_at ||
              run.lease_expires_at <= settledAt
            ) {
              return false
            }

            const steps: Array<{ status: string; result_status: string; tool_key: string }> = []
            let after: string | null = null
            do {
              const page = await listAgentRunRecoveryStepStatesPage(
                { tenantId: candidate.tenant_id, trx }, run.id, { after },
              )
              steps.push(...page.rows)
              after = page.next
            } while (after !== null)
            if (
              steps.length === 0 ||
              steps.some(
                (step) =>
                  step.status !== 'completed' ||
                  step.result_status !== 'success' ||
                  (metadataMap as Record<string, { side_effects: boolean }>)[normalizeLegacyToolName(step.tool_key)]
                    ?.side_effects !== false
              )
            ) {
              return false
            }

            const causeRows = await trx
              .selectFrom('agent_session_pending_event')
              .select(['id', 'event_type', 'event_payload', 'created_at'])
              .where('tenant_id', '=', candidate.tenant_id)
              .where('session_id', '=', candidate.session_id)
              .where('event_type', '=', 'wait.resolved')
              .where('processed_at', 'is', null)
              .execute()
            const causes = dueSessionWakeCausesFromRows(causeRows, {
              tenantId: candidate.tenant_id,
              sessionId: candidate.session_id,
              now: settledAt,
            })
            if (causes.length !== 1 || causes[0]?.reason !== 'wait.resolved') return false
            const waitId = causes[0].payload.request_id
            if (typeof waitId !== 'string') return false
            const wait = await trx
              .selectFrom('agent_session_wait')
              .select(['status', 'kind', 'run_id', 'resolution_json'])
              .where('tenant_id', '=', candidate.tenant_id)
              .where('session_id', '=', candidate.session_id)
              .where('request_id', '=', waitId)
              .executeTakeFirst()
            if (
              wait?.status !== 'resolved' ||
              wait.kind !== 'dependency' ||
              wait.run_id !== causes[0].sourceRunId
            )
              return false
            const resolution = asRecord(wait.resolution_json)
            if (
              resolution?.outcome !== 'subprocess_result_available' ||
              typeof resolution.subprocess_id !== 'string' ||
              typeof resolution.result_id !== 'string' ||
              causes[0].payload.subprocess_id !== resolution.subprocess_id ||
              causes[0].payload.result_id !== resolution.result_id
            )
              return false
            const terminal = await finishReadOnlyRecoveryRun({ tenantId: candidate.tenant_id, trx }, run.id, lease, settledAt)
            if (!terminal) throw new RunLeaseLostError(run.id)
            const rescheduled = await rescheduleReadOnlyRecoverySession({ tenantId: candidate.tenant_id, trx }, candidate.session_id, run.id, settledAt)
            if (!rescheduled) throw new RunLeaseLostError(run.id)
            return true
          })
        } catch (error) {
          failure = error
        }
        if (!recovered) {
          try {
            await leaseService.release(lease, new Date(), input.tenantId)
          } catch (error) {
            if (!(error instanceof RunLeaseLostError) && failure === null) {
              failure = error
            }
          }
        }
        if (failure !== null) throw failure
      }
    )
  }
  return candidates.next !== null
}

/**
 * Retire only historical, step-less runs that have neither a lease nor the session's active
 * pointer. Do not claim them: a claim would renew updated_at and erase the original age proof.
 * Session -> run locks and a second eligibility read share the normal terminal-winner fence.
 */
async function retireHistoricalOrphanRuns(input: {
  db: Db
  repositoryDb?: Db
  tenantId: string
  limit: number
}): Promise<boolean> {
  if (!(await isAgentRuntimeDurabilityReady({ db: input.db }))) return false
  const candidates = await readRecoveryRepository(input.tenantId, input.repositoryDb, scope =>
    listHistoricalOrphanRunsPage(scope, { size: input.limit }),
  )
  for (const candidate of candidates.rows) {
    try {
      await runWithDatabaseTenantContext(
        {
          tenantId: candidate.tenant_id,
          userId: null,
          tenantRole: 'worker',
          isPlatformAdmin: false,
        },
        () =>
          input.db.transaction().execute(async (trx) => {
            const session = await lockHistoricalOrphanSession({ tenantId: candidate.tenant_id, trx }, candidate.session_id)
            if (!session || session.active_run_id === candidate.run_id) return

            const run = await lockHistoricalOrphanRun({ tenantId: candidate.tenant_id, trx }, candidate.session_id, candidate.run_id)
            if (!run) return
            const step = await getAnyAgentRunStep({ tenantId: candidate.tenant_id, trx }, run.id)
            if (step) return

            await writeRunTerminalState({ tenantId: candidate.tenant_id,
              db: trx,
              runId: run.id,
              patch: {
                stop_reason: 'historical_orphan_retired',
                decision_state_after: 'blocked',
                finished_at: sql<Date>`statement_timestamp()`,
                updated_at: sql<Date>`statement_timestamp()`,
                error_json: {
                  error_code: 'HISTORICAL_ORPHAN_RUN_RETIRED',
                  previous_state: {
                    decision_state_before: run.decision_state_before,
                    decision_state_after: run.decision_state_after,
                    stop_reason: run.stop_reason,
                    error_json: run.error_json,
                    updated_at: run.updated_at,
                  },
                },
              },
            })
          })
      )
    } catch (error) {
      // One historical row must never prevent normal step/wait recovery or other tenants' work.
      console.warn('HISTORICAL_ORPHAN_RETIREMENT_FAILED', {
        tenant_id: candidate.tenant_id,
        run_id: candidate.run_id,
        failure_class: error instanceof Error ? error.name : 'UnknownError',
      })
    }
  }
  return candidates.next !== null
}

/**
 * Loads the open steps of interrupted runs, resolves each through the decision table, and writes
 * the resolution back before anything resumes.
 *
 * Ordering is the contract: recovery settles a run's steps first, and only then may the run be
 * re-dispatched. A blocked run is reported so the caller can withhold that dispatch.
 *
 * Attempt semantics are preserved: nothing here increments `attempt`. Until a separate owner can
 * continue the exact persisted run and tool_call_id, retry/reexecute decisions terminalize with
 * STEP_CONTINUATION_UNAVAILABLE instead of launching a fresh run.
 */
export async function recoverInterruptedAgentRunSteps(params: {
  db?: Db
  tenantId: string
  limit?: number
  /** Deterministic early-exit seam immediately after claiming. Refused outside tests. */
  testOnlyAfterClaim?: (lease: RunLease) => Promise<void>
  /** Deterministic lease-expiry/takeover seam after evidence planning. Refused outside tests. */
  testOnlyAfterPlan?: (lease: RunLease) => Promise<void>
  /** Deterministic release-race seam after an early exit. Refused outside tests. */
  testOnlyBeforeRelease?: (lease: RunLease) => Promise<void>
}): Promise<StepRecoverySweepResult> {
  const db = params.db ?? resolveTenantConnection(params.tenantId)
  const limit = params.limit ?? 50

  // Completed writes stay completed. Only an explicitly undelivered artifact card joins recovery,
  // and only while its original session/turn still authorizes this unfinished expired run.
  const openRuns = await readRecoveryRepository(params.tenantId, params.db, scope =>
    listInterruptedAgentRunsPage(scope, new Date(), { size: limit }),
  )

  const outcomes: RunStepRecoveryOutcome[] = []
  let recoveredSteps = 0
  let asksRaised = 0

  for (const run of openRuns.rows) {
    const leaseService = new RunLeaseService(db)
    let recoveryLease = await leaseService.claimExpired(run.run_id, new Date(), params.tenantId)
    if (!recoveryLease) continue
    let ownsLease = true
    let leaseLost = false
    let primaryError: unknown = null
    let releaseError: unknown = null
    try {
      await (async () => {
        if (params.testOnlyAfterClaim) {
          if (process.env.NODE_ENV !== 'test') {
            throw new Error('STEP_RECOVERY_TEST_HOOK_FORBIDDEN')
          }
          await params.testOnlyAfterClaim(recoveryLease)
        }
        const session = await readRecoveryRepository(run.tenant_id, params.db, scope =>
          getAgentSession(scope, run.session_id),
        )
        const agentId = session?.agent_id
        // Without the acting agent there is no way to attribute landing evidence. Return from this
        // per-run operation so the exact release and its result are still handled below.
        if (!agentId) return

        const rows: NonNullable<Awaited<ReturnType<typeof getAgentSessionStep>>>[] = []
        let after: string | null = null
        do {
          const page = await readRecoveryRepository(params.tenantId, params.db, scope =>
            listRecoverableAgentStepIdsPage(scope, run.run_id, { after }),
          )
          for (const reference of page.rows) {
            const row = await readRecoveryRepository(params.tenantId, params.db, scope =>
              getAgentSessionStep(scope, reference.id),
            )
            if (row) rows.push(row)
          }
          after = page.next
        } while (after !== null)
        if (rows.length === 0) return

        const steps: DurableStepRecord[] = rows
          .filter((row) => row.status !== 'completed')
          .map((row) => ({
            id: row.id,
            runId: row.run_id,
            stepIndex: row.step_index,
            toolCallId: row.tool_call_id,
            toolKey: normalizeLegacyToolName(row.tool_key),
            attempt: row.attempt,
            status: toDurableStepStatus(row.status),
            inputHash: row.input_hash,
            checkpointJson: asRecord(row.checkpoint_json),
            startedAt: row.started_at,
            completedAt: row.completed_at,
            errorJson: asRecord(row.error_json),
            resultJson: row.result_json,
            normalizedInputJson: asRecord(row.normalized_input_json),
            actionLogId: row.action_log_id,
            coreEngineIdempotencyKey: row.core_engine_idempotency_key,
          }))

        const service = buildCanonicalStepRecoveryService({ db, agentId })
        const plan = await service.plan({
          tenantId: run.tenant_id,
          runId: run.run_id,
          steps,
        })
        if (params.testOnlyAfterPlan) {
          if (process.env.NODE_ENV !== 'test') {
            throw new Error('STEP_RECOVERY_TEST_HOOK_FORBIDDEN')
          }
          await params.testOnlyAfterPlan(recoveryLease)
        }
        // Evidence planning may perform several database reads. Renew before the first write; if the
        // claim expired and another worker took over, renewal fails and no old decision is applied.
        recoveryLease = await leaseService.renew(recoveryLease, new Date(), params.tenantId)

        for (const row of rows.filter((step) => step.status === 'completed')) {
          recoveryLease = await leaseService.renew(recoveryLease, new Date(), params.tenantId)
          // The tenant-context callback below cannot see the loop's narrowing of the mutable lease.
          const repairLease = recoveryLease
          const turn = await getRunTurnRequester(agentSessionScope(run.tenant_id, db), {
            sessionId: run.session_id, runId: run.run_id,
          })
          if (!turn?.requested_by_user_id) {
            throw new CanonicalAgentExecutorRuntimeStoppedError(
              'Artifact card recovery has no authorized requester.'
            )
          }
          const ownerUserId = turn.requested_by_user_id
          await runWithDatabaseTenantContext(
            {
              tenantId: run.tenant_id,
              userId: ownerUserId,
              tenantRole: 'worker',
              isPlatformAdmin: false,
            },
            () =>
              withRecoveryRunLease({
                db,
                tenantId: run.tenant_id,
                sessionId: run.session_id,
                lease: repairLease,
                execute: async (trx) => {
                  await repairCompletedArtifactCard({
                    trx,
                    tenantId: run.tenant_id,
                    sessionId: run.session_id,
                    runId: run.run_id,
                    stepId: row.id,
                    ownerUserId,
                  })
                },
              })
          )
        }

        for (const decision of plan.decisions) {
          recoveryLease = await leaseService.renew(recoveryLease, new Date(), params.tenantId)
          const verdict = decision.verdict
          if (verdict.kind === 'skip') {
            const landed = verdict.reason === 'reconciled_landed'
            const completed = landed || verdict.reason === 'already_completed'
            await withRecoveryRunLease({
              db,
              tenantId: run.tenant_id,
              sessionId: run.session_id,
              lease: recoveryLease,
              execute: async (trx) => {
                const updated = await settleRecoveringAgentStep(
                  { tenantId: run.tenant_id, trx }, decision.stepId, run.run_id, {
                    status: completed ? 'completed' : 'failed',
                    completed_at: new Date(),
                    ...(landed ? { result_status: 'success' } : {}),
                    ...(landed && verdict.actionLogId
                      ? { action_log_id: verdict.actionLogId }
                      : {}),
                    ...(verdict.surfacedError ? { error_json: verdict.surfacedError } : {}),
                  },
                )
                if (!updated) throw new Error('STEP_RECOVERY_STEP_FENCE_MISMATCH')
              },
            })
            recoveredSteps += 1
            continue
          }
          if (verdict.kind === 'stop_side_effect_unknown') {
            await withRecoveryRunLease({
              db,
              tenantId: run.tenant_id,
              sessionId: run.session_id,
              lease: recoveryLease,
              execute: async (trx) => {
                const updated = await settleRecoveringAgentStep(
                  { tenantId: run.tenant_id, trx }, decision.stepId, run.run_id, { status: 'unknown', error_json: verdict.error },
                )
                if (!updated) throw new Error('STEP_RECOVERY_STEP_FENCE_MISMATCH')
              },
            })
            continue
          }
          if (verdict.kind === 'stop_continuation_unavailable') {
            await withRecoveryRunLease({
              db,
              tenantId: run.tenant_id,
              sessionId: run.session_id,
              lease: recoveryLease,
              execute: async (trx) => {
                const updated = await settleRecoveringAgentStep(
                  { tenantId: run.tenant_id, trx }, decision.stepId, run.run_id, {
                    status: 'failed',
                    result_status: 'error',
                    completed_at: new Date(),
                    error_json: verdict.error,
                  },
                )
                if (!updated) throw new Error('STEP_RECOVERY_STEP_FENCE_MISMATCH')
              },
            })
            recoveredSteps += 1
          }
        }

        if (plan.continuationUnavailableErrors.length > 0) {
          recoveryLease = await leaseService.renew(recoveryLease, new Date(), params.tenantId)
          await withRecoveryRunLease({
            db,
            tenantId: run.tenant_id,
            sessionId: run.session_id,
            lease: recoveryLease,
            execute: async (trx) => {
              const parked = await parkAgentSessionForRecovery({ tenantId: run.tenant_id, trx }, run.session_id, run.run_id, {
                  decision_state: 'recovery_blocked_continuation',
                  awaiting_input: true,
                  next_recheck_at: null,
                  last_forced_yield_reason: 'step_continuation_unavailable',
                  lock_status: 'idle',
                  updated_at: new Date(),
                },
      )
              if (!parked) throw new Error('STEP_RECOVERY_SESSION_FENCE_MISMATCH')
            },
          })
        }

        let ask: SideEffectUnknownAskOutcome | null = null
        if (
          plan.sideEffectUnknownErrors.length > 0 &&
          plan.continuationUnavailableErrors.length === 0
        ) {
          for (const error of plan.sideEffectUnknownErrors) {
            recoveryLease = await leaseService.renew(recoveryLease, new Date(), params.tenantId)
            const raised = await raiseSideEffectUnknownAsk({
              db,
              tenantId: run.tenant_id,
              sessionId: run.session_id,
              runId: run.run_id,
              agentId,
              recoveryLease,
              error,
            })
            ask ??= raised
            if (raised?.raised) asksRaised += 1
          }
        }

        outcomes.push({
          runId: run.run_id,
          sessionId: run.session_id,
          tenantId: run.tenant_id,
          plan,
          blocked: plan.blocked,
          ask,
        })
      })()
    } catch (error) {
      if (error instanceof RunLeaseLostError) {
        ownsLease = false
        leaseLost = true
      } else {
        primaryError = error
      }
    } finally {
      if (ownsLease) {
        if (params.testOnlyBeforeRelease) {
          if (process.env.NODE_ENV !== 'test') {
            releaseError = new Error('STEP_RECOVERY_TEST_HOOK_FORBIDDEN')
          } else {
            try {
              await params.testOnlyBeforeRelease(recoveryLease)
            } catch (error) {
              releaseError = error
            }
          }
        }
        try {
          await leaseService.release(recoveryLease, new Date(), params.tenantId)
        } catch (error) {
          releaseError = releaseError
            ? new AggregateError(
                [releaseError, error],
                `The before-release hook and exact lease release both failed for ${run.run_id}.`
              )
            : error
        }
      }
    }
    if (releaseError) {
      if (!primaryError) throw releaseError
      throw new AggregateError(
        [primaryError, releaseError],
        `Step recovery failed and the exact lease release also failed for ${run.run_id}.`
      )
    }
    if (primaryError) throw primaryError
    if (leaseLost) continue
  }

  const finalizerRecovery = await recoverQueuedCanonicalChatFinalizerTails({
    db,
    repositoryDb: params.db,
    tenantId: params.tenantId,
    limit,
  })

  recoveredSteps += finalizerRecovery.repaired
  const expiredWaitHasMore = await recoverExpiredReadOnlyWaitRuns({ db, repositoryDb: params.db, tenantId: params.tenantId, limit })
  let historicalHasMore = false
  try {
    historicalHasMore = await retireHistoricalOrphanRuns({ db, repositoryDb: params.db, tenantId: params.tenantId, limit })
  } catch (error) {
    console.warn('HISTORICAL_ORPHAN_RETIREMENT_SWEEP_FAILED', {
      failure_class: error instanceof Error ? error.name : 'UnknownError',
    })
  }

  return {
    hasMore: openRuns.next !== null || finalizerRecovery.hasMore || expiredWaitHasMore || historicalHasMore,
    scannedRuns: outcomes.length,
    recoveredSteps,
    blockedRuns: outcomes.filter((outcome) => outcome.blocked).map((outcome) => outcome.runId),
    asksRaised,
    outcomes,
  }
}
