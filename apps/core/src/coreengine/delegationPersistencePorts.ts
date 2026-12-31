import { randomUUID } from 'node:crypto'

import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely'
import { z } from 'zod'

import { getDatabase, type Database } from '../config/database'
import { TASK_OPEN_STATUSES } from '../config/workspaceTaskReadLimits'
import {
  EMPLOYEE_DELEGATION_ACTION,
  EMPLOYEE_DELEGATION_INTENT,
  prepareEmployeeDelegation,
} from '../coordination/delegation'
import { TaskService } from '../services/TaskService'
import type { RequestActorContext } from '../services/logging/types'
import { DEFAULT_MAX_ACTIVE_SUBPROCESS_SIBLINGS } from '../ai-employees/canonical/subprocess/policy'
import { loadCoreEngineDelegationAdmissionSnapshotInTransaction } from './delegationAdmissionSnapshot'
import {
  COREENGINE_DELEGATION_CAPACITY_LIMIT_REACHED,
  coreEngineDelegationCorrelationId,
  coreEngineDelegationIdempotencyKey,
  coreEngineDelegationRecord,
  coreEngineDelegationRequestFingerprint,
  type CoreEngineDelegateWorkAction,
  type CoreEngineDelegateWorkCommand,
  type CoreEngineDelegationAuthoritySnapshot,
  type CoreEngineDelegationRecord,
  type CoreEngineDelegationTransaction,
  type CoreEngineDelegationTransactionPort,
  type CoreEngineDelegateWorkIntent,
  type PersistedCoreEngineDelegation,
} from './delegationAuthority'

type TaskCreationService = Pick<TaskService, 'createWithinTransaction' | 'afterTaskCreateCommitted'>

/** Test seams accept only a transaction-capable database and the existing canonical Task writer. */
export interface CoreEngineDelegationPersistenceDependencies {
  database?: Kysely<Database>
  taskService?: TaskCreationService
  /** Unit-test seam; production uses PostgreSQL's transaction-scoped advisory lock. */
  acquireIdempotencyLock?: (trx: Transaction<Database>, lockKey: string) => Promise<void>
  /** Unit-test seam; production serializes capacity checks by tenant and target employee. */
  acquireCapacityLock?: (trx: Transaction<Database>, lockKey: string) => Promise<void>
  /** Unit-test seam for fail-closed schema-readiness cases; production probes PostgreSQL. */
  authorityRelationsReady?: (trx: Transaction<Database>) => Promise<boolean>
}

type DelegationDatabase = Database & { agent_work_delegation: CoreEngineDelegationRecord }

const uuid = z.string().uuid()
const idempotencyKeySchema = z.string().regex(/^[a-f0-9]{64}$/)
const persistedActionSchema = z
  .object({
    type: z.literal(EMPLOYEE_DELEGATION_ACTION),
    actionLogId: uuid,
    idempotencyKey: idempotencyKeySchema,
    requestFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    correlationId: z.string().min(1).max(768),
    originFence: z
      .object({
        tenantId: uuid,
        actorEmployeeId: uuid,
        activeHatId: uuid,
        sessionId: uuid,
        sessionVersion: z.number().int().nonnegative(),
        runId: uuid,
        runLeaseOwner: z.string().min(1).max(256),
        runLeaseGeneration: z.number().int().positive(),
        stepId: uuid,
        toolCallId: z.string().min(1).max(256),
      })
      .strict(),
    delegation: z
      .object({
        tenantId: uuid,
        delegationId: uuid,
        identities: z
          .object({
            requesterEmployeeId: uuid,
            responsibleEmployeeId: uuid,
          })
          .passthrough(),
        lineage: z
          .object({
            delegatedWorkRef: z.object({ type: z.enum(['task', 'ai_chore']), id: uuid }).strict(),
          })
          .passthrough(),
      })
      .passthrough(),
  })
  .passthrough()

const persistedJournalResultSchema = z
  .object({
    delegation_authority: z.object({ action: persistedActionSchema }).strict(),
  })
  .strict()

function jsonValue<T>(value: T): RawBuilder<T> {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) {
    throw new Error('COREENGINE_DELEGATION_CONTRACT_INVALID: value is not JSON-serializable')
  }
  return sql<T>`${serialized}::jsonb`
}

function idempotencyLockKey(input: {
  tenantId: string
  requesterEmployeeId: string
  idempotencyKey: string
}): string {
  // JSON tuple encoding avoids delimiter ambiguity in the caller-controlled idempotency key.
  return JSON.stringify([
    'coreengine.agent_coordination.work.delegate.v1',
    input.tenantId,
    input.requesterEmployeeId,
    input.idempotencyKey,
  ])
}

function capacityLockKey(input: { tenantId: string; targetEmployeeId: string }): string {
  return JSON.stringify([
    'coreengine.agent_coordination.work.delegate.capacity.v1',
    input.tenantId,
    input.targetEmployeeId,
  ])
}

async function acquirePostgresAdvisoryXactLock(
  trx: Transaction<Database>,
  lockKey: string
): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(trx)
}

function sameTeamVersion(
  left: CoreEngineDelegationAuthoritySnapshot['requesterEligibility'],
  right: CoreEngineDelegationAuthoritySnapshot['responsibleEligibility']
): boolean {
  return (
    left.teamConfigId === right.teamConfigId &&
    left.teamConfigVersion === right.teamConfigVersion &&
    left.teamConfigHash === right.teamConfigHash
  )
}

function assertPersistable(input: {
  intent: CoreEngineDelegateWorkIntent
  action: CoreEngineDelegateWorkAction
  snapshot: CoreEngineDelegationAuthoritySnapshot
}): void {
  const { intent, action, snapshot } = input
  const command = intent.command
  const mutation = action.workMutation

  if (intent.type !== EMPLOYEE_DELEGATION_INTENT || action.type !== EMPLOYEE_DELEGATION_ACTION) {
    throw new Error('COREENGINE_DELEGATION_CONTRACT_INVALID: unsupported action')
  }
  if (mutation.canonicalOwner !== 'task' || mutation.operation !== 'create_child_task') {
    throw new Error('COREENGINE_DELEGATION_BACKGROUND_CHORE_UNSUPPORTED')
  }
  if (
    snapshot.tenantId !== command.tenantId ||
    snapshot.requesterEmployeeId !== command.actorEmployeeId ||
    snapshot.activeHatId !== command.activeHatId ||
    snapshot.sessionId !== command.sessionId ||
    snapshot.sessionVersion !== command.expectedSessionVersion ||
    snapshot.runId !== command.runId ||
    snapshot.runLeaseOwner !== command.runLeaseOwner ||
    snapshot.runLeaseGeneration !== command.runLeaseGeneration ||
    snapshot.stepId !== command.stepId ||
    snapshot.toolCallId !== command.toolCallId ||
    snapshot.subprocessId !== command.subprocessId ||
    action.originFence.tenantId !== command.tenantId ||
    action.originFence.actorEmployeeId !== command.actorEmployeeId ||
    action.originFence.activeHatId !== command.activeHatId ||
    action.originFence.sessionId !== command.sessionId ||
    action.originFence.sessionVersion !== command.expectedSessionVersion ||
    action.originFence.runId !== command.runId ||
    action.originFence.runLeaseOwner !== command.runLeaseOwner ||
    action.originFence.runLeaseGeneration !== command.runLeaseGeneration ||
    action.originFence.stepId !== command.stepId ||
    action.originFence.toolCallId !== command.toolCallId
  ) {
    throw new Error('COREENGINE_DELEGATION_TENANT_OR_RUNTIME_FENCE_MISMATCH')
  }

  if (
    action.idempotencyKey !== coreEngineDelegationIdempotencyKey(command) ||
    action.requestFingerprint !== coreEngineDelegationRequestFingerprint(command.request) ||
    action.correlationId !== coreEngineDelegationCorrelationId(command) ||
    action.delegation.tenantId !== command.tenantId ||
    action.delegation.identities.requesterEmployeeId !== command.actorEmployeeId ||
    action.delegation.identities.responsibleEmployeeId !== command.request.target_employee_id ||
    action.delegation.identities.reviewerEmployeeId !== command.actorEmployeeId ||
    action.delegation.identities.responseOwnerEmployeeId !== command.actorEmployeeId ||
    mutation.tenantId !== command.tenantId ||
    mutation.assignedEmployeeId !== command.request.target_employee_id ||
    mutation.taskId !== action.delegation.lineage.delegatedWorkRef.id ||
    action.delegation.lineage.delegatedWorkRef.type !== 'task' ||
    mutation.parentTaskId !== snapshot.parentWorkRef.id ||
    snapshot.parentWorkRef.type !== 'task' ||
    mutation.hatId !== command.activeHatId ||
    action.policyEvidence.decision !== 'allow' ||
    action.policyEvidence.policy_key !== 'core.agent_coordination.work.delegate.v1' ||
    action.policyEvidence.authority !== 'coreengine' ||
    action.policyEvidence.requester_employee_id !== command.actorEmployeeId ||
    action.policyEvidence.responsible_employee_id !== command.request.target_employee_id ||
    action.policyEvidence.reviewer_employee_id !== command.actorEmployeeId ||
    action.policyEvidence.response_owner_employee_id !== command.actorEmployeeId
  ) {
    throw new Error('COREENGINE_DELEGATION_ACTION_SNAPSHOT_MISMATCH')
  }

  const requester = snapshot.requesterEligibility
  const responsible = snapshot.responsibleEligibility
  if (
    requester.tenantId !== command.tenantId ||
    requester.employeeId !== command.actorEmployeeId ||
    responsible.tenantId !== command.tenantId ||
    responsible.employeeId !== command.request.target_employee_id ||
    requester.agentStatus !== 'active' ||
    responsible.agentStatus !== 'active' ||
    !requester.membershipEnabled ||
    !responsible.membershipEnabled ||
    !sameTeamVersion(requester, responsible) ||
    snapshot.reviewerEmployeeId !== command.actorEmployeeId ||
    snapshot.responseOwnerEmployeeId !== command.actorEmployeeId ||
    snapshot.reviewerEligibility?.employeeId !== command.actorEmployeeId ||
    snapshot.responseOwnerEligibility.employeeId !== command.actorEmployeeId
  ) {
    throw new Error('COREENGINE_DELEGATION_TEAM_OR_ACCOUNTABILITY_MISMATCH')
  }

  // Reuse the canonical contract validator at the persistence boundary. The authority has already
  // performed admission checks, but this guards this writer against a forged/stale action object.
  prepareEmployeeDelegation({
    context: {
      tenantId: command.tenantId,
      actorEmployeeId: command.actorEmployeeId,
      principalType: 'agent',
      subprocessId: command.subprocessId,
    },
    envelope: action.delegation,
    requesterAuthority: requester.effectiveAuthority,
    existingEnvelope: null,
    maxDepth: snapshot.maxDelegationDepth,
  })
}

/**
 * Kysely-backed atomic persistence for the CoreEngine employee-delegation port.
 *
 * The admission snapshot is loaded from transaction-locked runtime, task, active Team Registry,
 * per-agent policy, lineage, and subprocess-ceiling sources. Capacity is serialized in the same
 * transaction and rechecked immediately before the canonical Task write. P11/P16 readiness remains
 * a separate activation gate in the authority composition.
 */
export class CoreEngineDelegationPersistencePort implements CoreEngineDelegationTransactionPort {
  private taskService: TaskCreationService | null
  private readonly acquireIdempotencyLock: (
    trx: Transaction<Database>,
    lockKey: string
  ) => Promise<void>
  private readonly acquireCapacityLock: (
    trx: Transaction<Database>,
    lockKey: string
  ) => Promise<void>

  constructor(private readonly dependencies: CoreEngineDelegationPersistenceDependencies = {}) {
    this.taskService = dependencies.taskService ?? null
    this.acquireIdempotencyLock =
      dependencies.acquireIdempotencyLock ?? acquirePostgresAdvisoryXactLock
    this.acquireCapacityLock = dependencies.acquireCapacityLock ?? acquirePostgresAdvisoryXactLock
  }

  private getTaskService(): TaskCreationService {
    // The exported composition is created at module load. Resolve the productive writer only
    // when a delegation actually creates a Task; unrelated consumers may mock TaskService.
    return (this.taskService ??= new TaskService(this.dependencies.database))
  }

  async transaction<T>(
    operation: (trx: CoreEngineDelegationTransaction) => Promise<T>
  ): Promise<T> {
    const database = this.dependencies.database ?? getDatabase()
    const createdTasks: Array<{ taskId: string; tenantId: string }> = []

    const result = await database.transaction().execute(async (trx) => {
      const portTransaction: CoreEngineDelegationTransaction = {
        findPersistedDelegation: (input) => this.findPersistedDelegation(trx, input),
        loadAuthoritativeSnapshot: (command) =>
          loadCoreEngineDelegationAdmissionSnapshotInTransaction(trx, command, {
            ...(this.dependencies.authorityRelationsReady
              ? { authorityRelationsReady: this.dependencies.authorityRelationsReady }
              : {}),
            assertCapacityAvailable: () =>
              this.assertTargetCapacity(trx, {
                tenantId: command.tenantId,
                targetEmployeeId: command.request.target_employee_id,
              }),
          }),
        persistDelegation: async (input) => {
          const persisted = await this.persistDelegation(trx, input)
          createdTasks.push(persisted)
        },
      }
      return operation(portTransaction)
    })

    // TaskService owns the established commit-dependent follow-up. It is invoked only after the
    // encompassing delegation transaction commits and only when this transaction inserted a Task.
    for (const createdTask of createdTasks) {
      await this.getTaskService().afterTaskCreateCommitted(createdTask.taskId, createdTask.tenantId)
    }
    return result
  }

  private async findPersistedDelegation(
    trx: Transaction<Database>,
    input: Parameters<CoreEngineDelegationTransaction['findPersistedDelegation']>[0]
  ): Promise<PersistedCoreEngineDelegation | null> {
    if (
      !uuid.safeParse(input.tenantId).success ||
      !uuid.safeParse(input.requesterEmployeeId).success ||
      !idempotencyKeySchema.safeParse(input.idempotencyKey).success
    ) {
      return null
    }

    await this.acquireIdempotencyLock(trx, idempotencyLockKey(input))
    const row = await trx
      .selectFrom('action_log')
      .select(['id', 'result_json'])
      .where('tenant_id', '=', input.tenantId)
      .where('source', '=', 'agent')
      .where('agent_id', '=', input.requesterEmployeeId)
      .where('idempotency_key', '=', input.idempotencyKey)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(1)
      .executeTakeFirst()
    if (!row) return null

    const parsed = persistedJournalResultSchema.safeParse(row.result_json)
    if (!parsed.success) return null
    const action = parsed.data.delegation_authority
      .action as unknown as CoreEngineDelegateWorkAction
    if (
      action.actionLogId !== row.id ||
      action.idempotencyKey !== input.idempotencyKey ||
      action.originFence.tenantId !== input.tenantId ||
      action.originFence.actorEmployeeId !== input.requesterEmployeeId ||
      action.delegation.tenantId !== input.tenantId ||
      action.delegation.identities.requesterEmployeeId !== input.requesterEmployeeId
    ) {
      return null
    }
    return { actionLogId: row.id, action }
  }

  private async assertTargetCapacity(
    trx: Transaction<Database>,
    input: { tenantId: string; targetEmployeeId: string }
  ): Promise<void> {
    // Serialize all admissions to this tenant/employee bucket before reading its current Tasks.
    // The advisory transaction lock remains held through the P17 insert and commit.
    await this.acquireCapacityLock(trx, capacityLockKey(input))

    const delegationTrx = trx as unknown as Transaction<DelegationDatabase>
    const openDelegatedTasks = await delegationTrx
      .selectFrom('agent_work_delegation as delegation')
      .innerJoin('task as delegated_task', 'delegated_task.id', 'delegation.delegated_work_id')
      .select('delegated_task.id')
      .where('delegation.tenant_id', '=', input.tenantId)
      .where('delegation.responsible_employee_id', '=', input.targetEmployeeId)
      .where('delegation.delegated_work_type', '=', 'task')
      .where('delegated_task.tenant_id', '=', input.tenantId)
      .where('delegated_task.status', 'in', TASK_OPEN_STATUSES)
      .limit(DEFAULT_MAX_ACTIVE_SUBPROCESS_SIBLINGS)
      .execute()

    if (openDelegatedTasks.length >= DEFAULT_MAX_ACTIVE_SUBPROCESS_SIBLINGS) {
      throw new Error(COREENGINE_DELEGATION_CAPACITY_LIMIT_REACHED)
    }
  }

  private async persistDelegation(
    trx: Transaction<Database>,
    input: Parameters<CoreEngineDelegationTransaction['persistDelegation']>[0]
  ): Promise<{ taskId: string; tenantId: string }> {
    assertPersistable(input)
    const { action, intent, snapshot } = input
    if (
      action.workMutation.canonicalOwner !== 'task' ||
      action.workMutation.operation !== 'create_child_task'
    ) {
      throw new Error('COREENGINE_DELEGATION_BACKGROUND_CHORE_UNSUPPORTED')
    }
    const mutation = action.workMutation
    await this.assertTargetCapacity(trx, {
      tenantId: intent.command.tenantId,
      targetEmployeeId: mutation.assignedEmployeeId,
    })
    const record = coreEngineDelegationRecord(action)
    const now = new Date(action.delegation.createdAt)

    const actorContext: RequestActorContext = {
      traceId: action.actionLogId,
      actorType: 'ai_employee',
      actorId: intent.command.actorEmployeeId,
      source: 'coreengine.work.delegate',
      tenantId: intent.command.tenantId,
    }
    const taskResult = await this.getTaskService().createWithinTransaction(
      trx,
      {
        tenantId: mutation.tenantId,
        parentTaskId: mutation.parentTaskId,
        assignedAgentId: mutation.assignedEmployeeId,
        hatId: mutation.hatId,
        agentLoopVersion: 'canonical',
        title: mutation.title,
        description: mutation.objective,
        status: 'todo',
        dueDate: new Date(mutation.deadlineAt),
      },
      actorContext,
      { taskId: mutation.taskId }
    )
    if (!taskResult.created || taskResult.id !== mutation.taskId) {
      throw new Error('COREENGINE_DELEGATION_TASK_WRITER_DID_NOT_CREATE_PREALLOCATED_TASK')
    }

    await trx
      .insertInto('action_log')
      .values({
        id: action.actionLogId,
        tenant_id: intent.command.tenantId,
        hat_id: snapshot.activeHatId,
        agent_id: intent.command.actorEmployeeId,
        agent_loop_version: 'canonical',
        trace_id: randomUUID(),
        source: 'agent',
        actor_type: 'agent',
        actor_id: intent.command.actorEmployeeId,
        injection_hash: null,
        tool_schema_hash: null,
        idempotency_key: action.idempotencyKey,
        intent_json: { intent: EMPLOYEE_DELEGATION_INTENT, command: intent.command },
        plan_json: {
          action: EMPLOYEE_DELEGATION_ACTION,
          policy_evidence: action.policyEvidence,
        },
        result_json: { delegation_authority: { action } },
        status: 'success',
        approval_state: 'none',
        approved_by: null,
        approved_at: null,
        approval_comment: null,
        error: null,
        created_at: now,
        updated_at: now,
      } as never)
      .execute()

    const delegationTrx = trx as unknown as Transaction<DelegationDatabase>
    await delegationTrx
      .insertInto('agent_work_delegation')
      .values({
        ...record,
        definition_of_done_json: jsonValue(record.definition_of_done_json),
        expected_output_schema_json: jsonValue(record.expected_output_schema_json),
        context_refs_json: jsonValue(record.context_refs_json),
        evidence_refs_json: jsonValue(record.evidence_refs_json),
        mandate_scopes_json: jsonValue(record.mandate_scopes_json),
        allowed_tools_json: jsonValue(record.allowed_tools_json),
        denied_tools_json: jsonValue(record.denied_tools_json),
        data_scopes_json: jsonValue(record.data_scopes_json),
        write_scopes_json: jsonValue(record.write_scopes_json),
        budget_json: jsonValue(record.budget_json),
        policy_evidence_json: jsonValue(record.policy_evidence_json),
      })
      .execute()

    return { taskId: mutation.taskId, tenantId: intent.command.tenantId }
  }
}

export function createCoreEngineDelegationPersistencePort(
  dependencies: CoreEngineDelegationPersistenceDependencies = {}
): CoreEngineDelegationTransactionPort {
  return new CoreEngineDelegationPersistencePort(dependencies)
}

/** P17's canonical Task/delegation transaction and commit follow-up are the production persistence owner. */
export const COREENGINE_DELEGATION_PERSISTENCE_READY = true

export const coreEngineDelegationPersistencePort = createCoreEngineDelegationPersistencePort()
