import type { Kysely, Transaction } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import type {
  DelegateWorkRequest,
  DelegationAuthority,
  DelegationTeamEligibilitySnapshot,
} from '../coordination/delegation'
import { EMPLOYEE_DELEGATION_INTENT } from '../coordination/delegation'
import type { Database } from '../config/database'
import { TASK_CLOSED_STATUSES, type TaskStatus } from '../config/workspaceTaskReadLimits'
import type { CreateTaskInput, TaskService } from '../services/TaskService'
import type { RequestActorContext } from '../services/logging/types'
import {
  COREENGINE_DELEGATION_CAPACITY_LIMIT_REACHED,
  CoreEngineDelegationAuthority,
  type CoreEngineDelegateWorkCommand,
  type CoreEngineDelegationAuthoritySnapshot,
  type CoreEngineDelegationTransaction,
  type CoreEngineDelegationTransactionPort,
} from './delegationAuthority'
import {
  createCoreEngineDelegationPersistencePort,
  type CoreEngineDelegationPersistenceDependencies,
} from './delegationPersistencePorts'
import * as delegationAdmissionSnapshot from './delegationAdmissionSnapshot'

const IDS = {
  tenant: '20000000-0000-4000-8000-000000000001',
  otherTenant: '20000000-0000-4000-8000-000000000002',
  requester: '20000000-0000-4000-8000-000000000003',
  responsible: '20000000-0000-4000-8000-000000000004',
  otherResponsible: '20000000-0000-4000-8000-000000000014',
  hat: '20000000-0000-4000-8000-000000000005',
  session: '20000000-0000-4000-8000-000000000006',
  run: '20000000-0000-4000-8000-000000000007',
  step: '20000000-0000-4000-8000-000000000008',
  rootTask: '20000000-0000-4000-8000-000000000009',
  parentTask: '20000000-0000-4000-8000-000000000010',
  delegation: '20000000-0000-4000-8000-000000000011',
  childTask: '20000000-0000-4000-8000-000000000012',
  actionLog: '20000000-0000-4000-8000-000000000013',
} as const

interface StagedWrite {
  table: string
  values: Record<string, unknown>
}

interface TransactionState {
  trx: Transaction<Database>
  writes: StagedWrite[]
}

interface ExistingDelegatedTaskRow {
  taskId: string
  tenantId: string
  responsibleEmployeeId: string
  taskTenantId: string
  taskStatus: TaskStatus
  delegatedWorkType: 'task' | 'ai_chore'
}

function authority(overrides: Partial<DelegationAuthority> = {}): DelegationAuthority {
  return {
    mandateScopes: ['research'],
    allowedTools: ['search', 'task_result_create'],
    deniedTools: ['admin_delete'],
    dataScopes: ['case:1'],
    writeScopes: ['artifact:create'],
    budget: { inputTokens: 1000, outputTokens: 500, toolCalls: 10, costMicros: 5000 },
    ...overrides,
  }
}

function eligibility(
  employeeId: string,
  overrides: Partial<DelegationTeamEligibilitySnapshot> = {}
): DelegationTeamEligibilitySnapshot {
  return {
    source: 'authoritative_team_registry',
    tenantId: IDS.tenant,
    employeeId,
    agentStatus: 'active',
    membershipEnabled: true,
    canDelegateWork: true,
    canReceiveDelegatedWork: true,
    capacityAvailable: true,
    conflictFreeForReview: true,
    teamConfigId: 'active-team-7',
    teamConfigVersion: 7,
    teamConfigHash: 'sha256:active-team-7',
    effectiveAuthority: authority(),
    ...overrides,
  }
}

function request(overrides: Partial<DelegateWorkRequest> = {}): DelegateWorkRequest {
  return {
    target_employee_id: IDS.responsible,
    work_kind: 'accountable_task',
    title: 'Prepare source review',
    objective: 'Prepare a source-backed review for the delegating employee.',
    definition_of_done: ['Persist a cited result.', 'Return the result to the requester.'],
    expected_output_schema_json: { type: 'object', required: ['answer_ref'] },
    context_refs: [{ ref_type: 'task', ref_id: IDS.rootTask, version_ref: '7' }],
    evidence_refs: [],
    mandate_scopes: ['research'],
    allowed_tools: ['search'],
    denied_tools: [],
    data_scopes: ['case:1'],
    write_scopes: ['artifact:create'],
    budget_requested: {
      input_tokens: 900,
      output_tokens: 400,
      tool_calls: 8,
      cost_micros: 4000,
    },
    deadline_at: '2099-08-15T12:00:00.000Z',
    ...overrides,
  }
}

function command(
  overrides: Partial<CoreEngineDelegateWorkCommand> = {}
): CoreEngineDelegateWorkCommand {
  return {
    tenantId: IDS.tenant,
    actorEmployeeId: IDS.requester,
    activeHatId: IDS.hat,
    sessionId: IDS.session,
    expectedSessionVersion: 4,
    runId: IDS.run,
    runLeaseOwner: 'worker-1',
    runLeaseGeneration: 3,
    stepId: IDS.step,
    toolCallId: 'delegate-call-1',
    subprocessId: null,
    request: request(),
    ...overrides,
  }
}

function snapshot(): CoreEngineDelegationAuthoritySnapshot {
  const requesterEligibility = eligibility(IDS.requester)
  return {
    tenantId: IDS.tenant,
    requesterEmployeeId: IDS.requester,
    activeHatId: IDS.hat,
    sessionId: IDS.session,
    sessionVersion: 4,
    runId: IDS.run,
    runLeaseOwner: 'worker-1',
    runLeaseGeneration: 3,
    runLeaseExpiresAt: '2099-08-15T13:00:00.000Z',
    runFinishedAt: null,
    stepId: IDS.step,
    toolCallId: 'delegate-call-1',
    subprocessId: null,
    agentLoopVersion: 'canonical',
    rootWorkRef: { type: 'task', id: IDS.rootTask },
    parentWorkRef: { type: 'task', id: IDS.parentTask },
    rootDelegationId: null,
    parentDelegationId: null,
    nextDelegationDepth: 1,
    ancestorResponsibleEmployeeIds: [IDS.requester],
    requesterEligibility,
    responsibleEligibility: eligibility(IDS.responsible, {
      effectiveAuthority: authority({
        deniedTools: ['admin_delete', 'raw_provider_send'],
        budget: { inputTokens: 800, outputTokens: 450, toolCalls: 7, costMicros: 3500 },
      }),
    }),
    reviewerEmployeeId: IDS.requester,
    reviewerEligibility: requesterEligibility,
    responseOwnerEmployeeId: IDS.requester,
    responseOwnerEligibility: requesterEligibility,
    backgroundChoreAllowed: false,
    maxDelegationDepth: 3,
    latestDeadlineAt: '2099-08-16T12:00:00.000Z',
  }
}

async function trustedPersistenceInput() {
  const trustedSnapshot = snapshot()
  let captured: Parameters<CoreEngineDelegationTransaction['persistDelegation']>[0] | null = null
  const testPolicyPort: CoreEngineDelegationTransactionPort = {
    transaction: <T>(operation: (trx: CoreEngineDelegationTransaction) => Promise<T>) =>
      operation({
        findPersistedDelegation: async () => null,
        loadAuthoritativeSnapshot: async () => trustedSnapshot,
        persistDelegation: async (input) => {
          captured = input
        },
      }),
  }
  const ids = [IDS.delegation, IDS.childTask, IDS.actionLog]
  const testAuthority = new CoreEngineDelegationAuthority({
    creationReady: true,
    transactionPort: testPolicyPort,
    now: () => new Date('2026-08-14T12:00:00.000Z'),
    idFactory: () => ids.shift() ?? IDS.actionLog,
  })
  const intent = { type: EMPLOYEE_DELEGATION_INTENT, command: command() } as const
  await expect(testAuthority.execute(intent)).resolves.toMatchObject({ status: 'accepted' })
  if (!captured) throw new Error('trusted test authority did not produce a persistence input')
  return captured
}

function fakeDatabase(
  options: {
    failOn?: string
    existingDelegatedTasks?: readonly ExistingDelegatedTaskRow[]
  } = {}
) {
  const committedWrites: StagedWrite[] = []
  const actionLogRows: Array<Record<string, unknown>> = []
  const transactionStates: TransactionState[] = []
  const events: string[] = []
  let rollbackCount = 0
  const statesByTrx = new WeakMap<object, TransactionState>()

  const database = {
    transaction: () => ({
      execute: async <T>(operation: (trx: Transaction<Database>) => Promise<T>) => {
        const state: TransactionState = { trx: null as never, writes: [] }
        const trx = {
          selectFrom: (table: string) => {
            const filters = new Map<string, { operator: string; value: unknown }>()
            let rowLimit = Number.MAX_SAFE_INTEGER
            const builder = {
              select: () => builder,
              innerJoin: () => builder,
              limit: (value: number) => {
                rowLimit = value
                return builder
              },
              where: (field: string, operator: string, value: unknown) => {
                filters.set(field, { operator, value })
                return builder
              },
              orderBy: () => builder,
              forUpdate: () => builder,
              forNoKeyUpdate: () => builder,
              executeTakeFirst: async () => {
                if (table !== 'action_log') return undefined
                return actionLogRows.find((row) =>
                  [...filters].every(([field, filter]) => row[field] === filter.value)
                )
              },
              execute: async () => {
                if (table !== 'agent_work_delegation as delegation') return []
                events.push('capacity-query')
                const valueFor = (row: ExistingDelegatedTaskRow, field: string): unknown => {
                  switch (field) {
                    case 'delegation.tenant_id':
                      return row.tenantId
                    case 'delegation.responsible_employee_id':
                      return row.responsibleEmployeeId
                    case 'delegation.delegated_work_type':
                      return row.delegatedWorkType
                    case 'delegated_task.tenant_id':
                      return row.taskTenantId
                    case 'delegated_task.status':
                      return row.taskStatus
                    default:
                      return undefined
                  }
                }
                return (options.existingDelegatedTasks ?? [])
                  .filter((row) =>
                    [...filters].every(([field, filter]) => {
                      const actual = valueFor(row, field)
                      if (filter.operator === 'in') {
                        return (
                          Array.isArray(filter.value) && filter.value.includes(actual as string)
                        )
                      }
                      return actual === filter.value
                    })
                  )
                  .slice(0, rowLimit)
                  .map((row) => ({ id: row.taskId }))
              },
            }
            return builder
          },
          insertInto: (table: string) => {
            let values: Record<string, unknown> = {}
            const builder = {
              values: (next: Record<string, unknown>) => {
                values = next
                return builder
              },
              execute: async () => {
                if (options.failOn === table) throw new Error(`simulated ${table} write failure`)
                state.writes.push({ table, values })
                return []
              },
            }
            return builder
          },
        } as unknown as Transaction<Database>
        state.trx = trx
        statesByTrx.set(trx as object, state)
        transactionStates.push(state)
        try {
          const result = await operation(trx)
          committedWrites.push(...state.writes)
          for (const write of state.writes) {
            if (write.table === 'action_log') actionLogRows.push(write.values)
          }
          return result
        } catch (error) {
          rollbackCount += 1
          throw error
        }
      },
    }),
  } as unknown as Kysely<Database>

  return {
    database,
    committedWrites,
    actionLogRows,
    transactionStates,
    statesByTrx,
    events,
    get rollbackCount() {
      return rollbackCount
    },
  }
}

function taskWriter(database: ReturnType<typeof fakeDatabase>) {
  const createWithinTransaction = vi.fn(
    async (
      trx: Transaction<Database>,
      input: CreateTaskInput,
      actorContext?: RequestActorContext,
      options: { taskId?: string } = {}
    ) => {
      const state = database.statesByTrx.get(trx as object)
      if (!state) throw new Error('TaskService received a transaction it did not own')
      database.events.push('task-write')
      state.writes.push({
        table: 'task',
        values: { id: options.taskId, input, actorContext },
      })
      return { id: options.taskId ?? '', created: true }
    }
  )
  const afterTaskCreateCommitted = vi.fn(async () => {
    if (database.committedWrites.length === 0) {
      throw new Error('TaskService post-commit hook ran before commit')
    }
  })
  return { createWithinTransaction, afterTaskCreateCommitted }
}

describe('CoreEngine delegation persistence port', () => {
  it('writes the canonical preallocated Task, action_log, and P17 row in one transaction', async () => {
    const input = await trustedPersistenceInput()
    const fakeDb = fakeDatabase()
    const taskService = taskWriter(fakeDb)
    const port = createCoreEngineDelegationPersistencePort({
      database: fakeDb.database,
      taskService:
        taskService as unknown as CoreEngineDelegationPersistenceDependencies['taskService'],
      acquireIdempotencyLock: async () => undefined,
      acquireCapacityLock: async () => {
        fakeDb.events.push('capacity-lock')
      },
    })

    await port.transaction((trx) => trx.persistDelegation(input))

    expect(taskService.createWithinTransaction).toHaveBeenCalledTimes(1)
    const [taskTrx, taskInput, actorContext, taskOptions] =
      taskService.createWithinTransaction.mock.calls[0]!
    expect(taskTrx).toBe(fakeDb.transactionStates[0]!.trx)
    expect(taskOptions).toEqual({ taskId: IDS.childTask })
    expect(taskInput).toMatchObject({
      tenantId: IDS.tenant,
      parentTaskId: IDS.parentTask,
      assignedAgentId: IDS.responsible,
      hatId: IDS.hat,
      agentLoopVersion: 'canonical',
      status: 'todo',
    })
    expect(actorContext).toMatchObject({
      actorType: 'ai_employee',
      actorId: IDS.requester,
      tenantId: IDS.tenant,
    })
    expect(fakeDb.committedWrites.map((write) => write.table)).toEqual([
      'task',
      'action_log',
      'agent_work_delegation',
    ])
    expect(fakeDb.committedWrites[1]!.values).toMatchObject({
      id: IDS.actionLog,
      tenant_id: IDS.tenant,
      agent_id: IDS.requester,
      source: 'agent',
      actor_type: 'agent',
      status: 'success',
    })
    expect(fakeDb.committedWrites[2]!.values).toMatchObject({
      id: IDS.delegation,
      tenant_id: IDS.tenant,
      delegated_work_type: 'task',
      delegated_work_id: IDS.childTask,
      action_log_id: IDS.actionLog,
      requester_employee_id: IDS.requester,
      responsible_employee_id: IDS.responsible,
      reviewer_employee_id: IDS.requester,
      response_owner_employee_id: IDS.requester,
    })
    expect(taskService.afterTaskCreateCommitted).toHaveBeenCalledTimes(1)
    expect(taskService.afterTaskCreateCommitted).toHaveBeenCalledWith(IDS.childTask, IDS.tenant)
  })

  it('serializes and admits fewer than four open Tasks only within the target tenant and employee', async () => {
    const input = await trustedPersistenceInput()
    const delegatedTask = (
      taskId: string,
      tenantId: string,
      responsibleEmployeeId: string,
      taskStatus: TaskStatus,
      overrides: Partial<ExistingDelegatedTaskRow> = {}
    ): ExistingDelegatedTaskRow => ({
      taskId,
      tenantId,
      responsibleEmployeeId,
      taskTenantId: tenantId,
      taskStatus,
      delegatedWorkType: 'task',
      ...overrides,
    })
    const outsideTargetScope = [
      delegatedTask('other-tenant', IDS.otherTenant, IDS.responsible, 'todo'),
      delegatedTask('other-target', IDS.tenant, IDS.otherResponsible, 'todo'),
      delegatedTask('other-task-tenant', IDS.tenant, IDS.responsible, 'todo', {
        taskTenantId: IDS.otherTenant,
      }),
      delegatedTask('other-work-type', IDS.tenant, IDS.responsible, 'todo', {
        delegatedWorkType: 'ai_chore',
      }),
      ...TASK_CLOSED_STATUSES.map((status) =>
        delegatedTask(`closed-${status}`, IDS.tenant, IDS.responsible, status)
      ),
    ]
    const threeOpenTasks = [
      delegatedTask('open-1', IDS.tenant, IDS.responsible, 'todo'),
      delegatedTask('open-2', IDS.tenant, IDS.responsible, 'in_progress'),
      delegatedTask('open-3', IDS.tenant, IDS.responsible, 'review'),
    ]

    const belowCapacityDb = fakeDatabase({
      existingDelegatedTasks: [...threeOpenTasks, ...outsideTargetScope],
    })
    const belowCapacityTaskService = taskWriter(belowCapacityDb)
    const belowCapacityLockKeys: string[] = []
    const belowCapacityPort = createCoreEngineDelegationPersistencePort({
      database: belowCapacityDb.database,
      taskService:
        belowCapacityTaskService as unknown as CoreEngineDelegationPersistenceDependencies['taskService'],
      acquireIdempotencyLock: async () => undefined,
      acquireCapacityLock: async (_trx, lockKey) => {
        belowCapacityDb.events.push('capacity-lock')
        belowCapacityLockKeys.push(lockKey)
      },
    })

    await belowCapacityPort.transaction((trx) => trx.persistDelegation(input))

    expect(belowCapacityLockKeys).toEqual([
      JSON.stringify([
        'coreengine.agent_coordination.work.delegate.capacity.v1',
        IDS.tenant,
        IDS.responsible,
      ]),
    ])
    expect(belowCapacityDb.events).toEqual(['capacity-lock', 'capacity-query', 'task-write'])
    expect(belowCapacityDb.committedWrites.map((write) => write.table)).toEqual([
      'task',
      'action_log',
      'agent_work_delegation',
    ])

    const atCapacityDb = fakeDatabase({
      existingDelegatedTasks: [
        ...threeOpenTasks,
        delegatedTask('open-4', IDS.tenant, IDS.responsible, 'backlog'),
        ...outsideTargetScope,
      ],
    })
    const atCapacityTaskService = taskWriter(atCapacityDb)
    const atCapacityPort = createCoreEngineDelegationPersistencePort({
      database: atCapacityDb.database,
      taskService:
        atCapacityTaskService as unknown as CoreEngineDelegationPersistenceDependencies['taskService'],
      acquireIdempotencyLock: async () => undefined,
      acquireCapacityLock: async () => {
        atCapacityDb.events.push('capacity-lock')
      },
    })

    await expect(atCapacityPort.transaction((trx) => trx.persistDelegation(input))).rejects.toThrow(
      COREENGINE_DELEGATION_CAPACITY_LIMIT_REACHED
    )

    expect(atCapacityDb.events).toEqual(['capacity-lock', 'capacity-query'])
    expect(atCapacityDb.rollbackCount).toBe(1)
    expect(atCapacityDb.committedWrites).toEqual([])
    expect(atCapacityTaskService.createWithinTransaction).not.toHaveBeenCalled()
    expect(atCapacityTaskService.afterTaskCreateCommitted).not.toHaveBeenCalled()
  })

  it('rolls back Task and action_log when the immutable P17 insert fails', async () => {
    const input = await trustedPersistenceInput()
    const fakeDb = fakeDatabase({ failOn: 'agent_work_delegation' })
    const taskService = taskWriter(fakeDb)
    const port = createCoreEngineDelegationPersistencePort({
      database: fakeDb.database,
      taskService:
        taskService as unknown as CoreEngineDelegationPersistenceDependencies['taskService'],
      acquireIdempotencyLock: async () => undefined,
      acquireCapacityLock: async () => {
        fakeDb.events.push('capacity-lock')
      },
    })

    await expect(port.transaction((trx) => trx.persistDelegation(input))).rejects.toThrow(
      'simulated agent_work_delegation write failure'
    )

    expect(fakeDb.rollbackCount).toBe(1)
    expect(fakeDb.committedWrites).toEqual([])
    expect(taskService.createWithinTransaction).toHaveBeenCalledTimes(1)
    expect(taskService.afterTaskCreateCommitted).not.toHaveBeenCalled()
  })

  it('denies a tenant-mismatched snapshot before calling the canonical Task writer', async () => {
    const input = await trustedPersistenceInput()
    const fakeDb = fakeDatabase()
    const taskService = taskWriter(fakeDb)
    const port = createCoreEngineDelegationPersistencePort({
      database: fakeDb.database,
      taskService:
        taskService as unknown as CoreEngineDelegationPersistenceDependencies['taskService'],
      acquireIdempotencyLock: async () => undefined,
    })

    await expect(
      port.transaction((trx) =>
        trx.persistDelegation({
          ...input,
          snapshot: { ...input.snapshot, tenantId: IDS.otherTenant },
        })
      )
    ).rejects.toThrow('COREENGINE_DELEGATION_TENANT_OR_RUNTIME_FENCE_MISMATCH')

    expect(taskService.createWithinTransaction).not.toHaveBeenCalled()
    expect(fakeDb.committedWrites).toEqual([])
  })

  it('serializes only the tenant/requester/idempotency tuple and safely extracts a persisted action', async () => {
    const input = await trustedPersistenceInput()
    const fakeDb = fakeDatabase()
    fakeDb.actionLogRows.push({
      id: IDS.actionLog,
      tenant_id: IDS.tenant,
      source: 'agent',
      agent_id: IDS.requester,
      idempotency_key: input.action.idempotencyKey,
      result_json: { delegation_authority: { action: input.action } },
    })
    const acquireIdempotencyLock = vi.fn(async () => undefined)
    const port = createCoreEngineDelegationPersistencePort({
      database: fakeDb.database,
      acquireIdempotencyLock,
    })

    const persisted = await port.transaction((trx) =>
      trx.findPersistedDelegation({
        tenantId: IDS.tenant,
        requesterEmployeeId: IDS.requester,
        idempotencyKey: input.action.idempotencyKey,
      })
    )

    expect(persisted).toMatchObject({ actionLogId: IDS.actionLog, action: input.action })
    expect(acquireIdempotencyLock).toHaveBeenCalledWith(
      fakeDb.transactionStates[0]!.trx,
      JSON.stringify([
        'coreengine.agent_coordination.work.delegate.v1',
        IDS.tenant,
        IDS.requester,
        input.action.idempotencyKey,
      ])
    )
    expect(fakeDb.committedWrites).toEqual([])
  })

  it('fails closed on unavailable authoritative admission with no Task, action_log, or P17 writes', async () => {
    const fakeDb = fakeDatabase()
    const taskService = taskWriter(fakeDb)
    const port = createCoreEngineDelegationPersistencePort({
      database: fakeDb.database,
      taskService:
        taskService as unknown as CoreEngineDelegationPersistenceDependencies['taskService'],
      acquireIdempotencyLock: async () => undefined,
      authorityRelationsReady: async () => false,
    })
    const delegationAuthority = new CoreEngineDelegationAuthority({
      creationReady: true,
      transactionPort: port,
      now: () => new Date('2026-08-14T12:00:00.000Z'),
    })

    await expect(
      delegationAuthority.execute({
        type: EMPLOYEE_DELEGATION_INTENT,
        command: command(),
      })
    ).resolves.toMatchObject({ status: 'rejected', code: 'DELEGATION_RUNTIME_FENCE_MISMATCH' })

    expect(taskService.createWithinTransaction).not.toHaveBeenCalled()
    expect(taskService.afterTaskCreateCommitted).not.toHaveBeenCalled()
    expect(fakeDb.committedWrites).toEqual([])
  })

  it('wires the transaction-bound authoritative loader and capacity check into admission', async () => {
    const fakeDb = fakeDatabase()
    const capacityLock = vi.fn(async () => {
      fakeDb.events.push('capacity-lock')
    })
    const loader = vi
      .spyOn(delegationAdmissionSnapshot, 'loadCoreEngineDelegationAdmissionSnapshotInTransaction')
      .mockResolvedValue(null)
    const port = createCoreEngineDelegationPersistencePort({
      database: fakeDb.database,
      acquireIdempotencyLock: async () => undefined,
      acquireCapacityLock: capacityLock,
    })
    const inputCommand = command()

    const result = await port.transaction((trx) => trx.loadAuthoritativeSnapshot(inputCommand))

    expect(result).toBeNull()
    expect(loader).toHaveBeenCalledTimes(1)
    expect(loader.mock.calls[0]?.[0]).toBe(fakeDb.transactionStates[0]!.trx)
    expect(loader.mock.calls[0]?.[1]).toBe(inputCommand)
    expect(loader.mock.calls[0]?.[2]?.assertCapacityAvailable).toEqual(expect.any(Function))
    expect(capacityLock).not.toHaveBeenCalled()
    expect(fakeDb.committedWrites).toEqual([])
    loader.mockRestore()
  })
})
