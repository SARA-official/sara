import { describe, expect, it, vi } from 'vitest'

import type { ActiveTeamMembershipInput, SharedWorkTaskSnapshot } from '../coordination/shared-work'
import {
  CoreEngineSharedWorkAuthority,
  compareSharedWorkCodeUnits,
  type CoreEngineSharedWorkAction,
  type CoreEngineSharedWorkClaimCommand,
  type CoreEngineSharedWorkOriginSnapshot,
  type CoreEngineSharedWorkReleaseCommand,
  type CoreEngineSharedWorkTransaction,
  type CoreEngineSharedWorkTransactionPort,
  type PersistedCoreEngineSharedWorkAction,
} from './sharedWorkAuthority'

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const EMPLOYEE_A = '10000000-0000-4000-8000-000000000002'
const EMPLOYEE_B = '10000000-0000-4000-8000-000000000003'
const HAT_ID = '10000000-0000-4000-8000-000000000004'
const SESSION_ID = '10000000-0000-4000-8000-000000000005'
const RUN_ID = '10000000-0000-4000-8000-000000000006'
const STEP_ID = '10000000-0000-4000-8000-000000000007'
const TEAM_ID = '10000000-0000-4000-8000-000000000008'
const TASK_ID = '10000000-0000-4000-8000-000000000010'
const DELEGATION_ID = '10000000-0000-4000-8000-000000000011'
const TASK_REF = `task:${TASK_ID}` as const
const UPDATED_AT = '2026-08-14T10:00:00.000Z'
const CLAIMED_AT = '2026-08-14T10:01:00.000Z'
const NOW = '2026-08-14T10:00:30.000Z'

function membership(employeeId = EMPLOYEE_A): ActiveTeamMembershipInput {
  return {
    source: 'authoritative_team_registry',
    tenantId: TENANT_ID,
    employeeId,
    agentStatus: 'active',
    membershipEnabled: true,
    teamConfigId: TEAM_ID,
    teamConfigVersion: 7,
    teamConfigHash: 'team-config-v7',
    capacity: { available: true, activeWorkCount: 1, maximumActiveWork: 3 },
    mandate: {
      routingKeys: ['research'],
      canDiscoverTeamWork: true,
      canClaimTeamWork: true,
      canReleaseTeamWork: true,
    },
  }
}

function task(overrides: Partial<SharedWorkTaskSnapshot> = {}): SharedWorkTaskSnapshot {
  return {
    tenantId: TENANT_ID,
    taskRef: TASK_REF,
    assignmentMode: 'team_queue',
    assignedEmployeeId: null,
    assignmentSource: 'explicit',
    state: 'active',
    blocked: false,
    routingKeys: ['research'],
    priority: 80,
    dueAt: null,
    updatedAt: UPDATED_AT,
    version: 4,
    reviewerEmployeeId: null,
    ...overrides,
  }
}

function runtime(employeeId = EMPLOYEE_A) {
  return {
    tenantId: TENANT_ID,
    actorEmployeeId: employeeId,
    activeHatId: HAT_ID,
    sessionId: SESSION_ID,
    expectedSessionVersion: 11,
    runId: RUN_ID,
    runLeaseOwner: 'worker-1',
    runLeaseGeneration: 3,
    stepId: STEP_ID,
    toolCallId: `claim-${employeeId}`,
    subprocessId: null,
  }
}

function claimCommand(employeeId = EMPLOYEE_A): CoreEngineSharedWorkClaimCommand {
  return {
    ...runtime(employeeId),
    selection: {
      intent: 'agent_coordination.work.claim',
      action: 'work.claim',
      taskRef: TASK_REF,
      expectedUpdatedAt: UPDATED_AT,
      expectedVersion: 4,
      expectedTeamConfigVersion: 7,
    },
  }
}

function delegatedTask(overrides: Partial<SharedWorkTaskSnapshot> = {}): SharedWorkTaskSnapshot {
  return task({
    assignmentMode: 'explicit',
    assignedEmployeeId: EMPLOYEE_A,
    assignedUserProfileId: null,
    delegationId: DELEGATION_ID,
    delegationResponsibleEmployeeId: EMPLOYEE_A,
    ...overrides,
  })
}

function delegatedClaimCommand(employeeId = EMPLOYEE_A): CoreEngineSharedWorkClaimCommand {
  const command = claimCommand(employeeId)
  return {
    ...command,
    selection: { ...command.selection, candidateDelegationId: DELEGATION_ID },
  }
}

function releaseCommand(
  overrides: Partial<CoreEngineSharedWorkReleaseCommand> = {}
): CoreEngineSharedWorkReleaseCommand {
  return {
    ...runtime(),
    toolCallId: 'release-work',
    selection: {
      intent: 'agent_coordination.work.release',
      action: 'work.release',
      taskRef: TASK_REF,
      expectedUpdatedAt: CLAIMED_AT,
      expectedVersion: 5,
      expectedTeamConfigVersion: 7,
      reasonRef: 'reason:scope-change',
      preservedPartialRefs: ['artifact:partial-1'],
    },
    ...overrides,
  }
}

function origin(
  command: CoreEngineSharedWorkClaimCommand | CoreEngineSharedWorkReleaseCommand,
  overrides: Partial<CoreEngineSharedWorkOriginSnapshot> = {}
): CoreEngineSharedWorkOriginSnapshot {
  return {
    tenantId: command.tenantId,
    actorEmployeeId: command.actorEmployeeId,
    activeHatId: command.activeHatId,
    sessionId: command.sessionId,
    sessionVersion: command.expectedSessionVersion,
    runId: command.runId,
    runLeaseOwner: command.runLeaseOwner,
    runLeaseGeneration: command.runLeaseGeneration,
    runLeaseExpiresAt: '2099-08-14T10:00:00.000Z',
    runFinishedAt: null,
    stepId: command.stepId,
    toolCallId: command.toolCallId,
    subprocessId: command.subprocessId,
    agentLoopVersion: 'canonical',
    ...overrides,
  }
}

function idFactory() {
  let value = 100
  return () => `10000000-0000-4000-8000-${String(value++).padStart(12, '0')}`
}

function harness(
  input: {
    task?: SharedWorkTaskSnapshot
    memberships?: ActiveTeamMembershipInput[]
    commitFence?: 'valid' | 'expired' | 'takeover'
    persisted?: PersistedCoreEngineSharedWorkAction | null
    sourceUnavailable?: boolean
  } = {}
) {
  let currentTask = input.task ?? task()
  let persisted = input.persisted ?? null
  const sessions = new Map<string, string>()
  if (currentTask.assignedEmployeeId) {
    sessions.set(
      `${currentTask.assignedEmployeeId}:${currentTask.taskRef}`,
      '10000000-0000-4000-8000-000000000050'
    )
  }
  const memberships = new Map(
    (input.memberships ?? [membership(EMPLOYEE_A), membership(EMPLOYEE_B)]).map((value) => [
      value.employeeId,
      value,
    ])
  )
  const order: string[] = []
  let transactionTail = Promise.resolve()

  const trx: CoreEngineSharedWorkTransaction = {
    tasks: {
      lockTaskForAssignment: vi.fn(async () => {
        order.push('task:lock')
        return { ...currentTask }
      }),
    },
    team: {
      loadActiveMembership: vi.fn(async ({ employeeId }) => memberships.get(employeeId) ?? null),
    },
    findPersistedAction: vi.fn(async ({ idempotencyKey }) =>
      persisted?.action &&
      typeof persisted.action === 'object' &&
      (persisted.action as { idempotencyKey?: string }).idempotencyKey === idempotencyKey
        ? persisted
        : null
    ),
    lockOriginForMutation: vi.fn(async (command) => {
      order.push('origin:lock')
      if (input.sourceUnavailable) {
        return {
          status: 'source_unavailable' as const,
          code: 'SOURCE_TYPE_UNAVAILABLE' as const,
          message: 'source type not available' as const,
        }
      }
      return origin(command)
    }),
    loadCanonicalTaskSession: vi.fn(async ({ employeeId, taskRef }) => {
      order.push('task-session:lock')
      const sessionId = sessions.get(`${employeeId}:${taskRef}`)
      return sessionId
        ? {
            tenantId: TENANT_ID,
            employeeId,
            taskRef,
            sessionId,
            disposition: 'existing' as const,
            agentLoopVersion: 'canonical' as const,
          }
        : null
    }),
    ensureCanonicalTaskSession: vi.fn(async ({ tenantId, employeeId, taskRef }) => {
      order.push('task-session:ensure')
      const key = `${employeeId}:${taskRef}`
      const existing = sessions.get(key)
      const sessionId = existing ?? '10000000-0000-4000-8000-000000000051'
      sessions.set(key, sessionId)
      return {
        tenantId,
        employeeId,
        taskRef,
        sessionId,
        disposition: existing ? ('existing' as const) : ('created' as const),
        agentLoopVersion: 'canonical' as const,
      }
    }),
    commitClaimWithRuntimeFenceAndOcc: vi.fn(async ({ action }) => {
      order.push('claim:commit')
      if (input.commitFence === 'expired' || input.commitFence === 'takeover') {
        return 'runtime_fence_mismatch'
      }
      if (action.claimKind === 'delegated_accept') {
        if (
          currentTask.assignmentMode !== 'explicit' ||
          currentTask.assignedEmployeeId !== action.taskTransition.assignedEmployeeId ||
          currentTask.assignedUserProfileId !== null ||
          currentTask.delegationId !== action.delegationId ||
          currentTask.delegationResponsibleEmployeeId !==
            action.taskTransition.assignedEmployeeId ||
          currentTask.version !== action.taskTransition.expectedVersion ||
          currentTask.updatedAt !== action.taskTransition.expectedUpdatedAt
        ) {
          return 'claim_conflict'
        }
        sessions.set(
          `${action.canonicalSession.employeeId}:${action.canonicalSession.taskRef}`,
          action.canonicalSession.sessionId
        )
        persisted = { actionLogId: action.actionLogId, action }
        return 'persisted'
      }
      if (
        currentTask.assignedEmployeeId !== null ||
        currentTask.version !== action.taskTransition.expectedVersion ||
        currentTask.updatedAt !== action.taskTransition.expectedUpdatedAt
      ) {
        return 'claim_conflict'
      }
      currentTask = {
        ...currentTask,
        assignedEmployeeId: action.taskTransition.assignedEmployeeId,
        assignmentSource: 'self_claim',
        version: action.taskTransition.nextVersion,
        updatedAt: CLAIMED_AT,
      }
      sessions.set(
        `${action.canonicalSession.employeeId}:${action.canonicalSession.taskRef}`,
        action.canonicalSession.sessionId
      )
      persisted = { actionLogId: action.actionLogId, action }
      return 'persisted'
    }),
    commitReleaseWithRuntimeFenceAndOcc: vi.fn(async ({ action }) => {
      order.push('release:commit')
      if (input.commitFence === 'expired' || input.commitFence === 'takeover') {
        return 'runtime_fence_mismatch'
      }
      if (
        currentTask.assignedEmployeeId !== action.taskTransition.previousAssignedEmployeeId ||
        currentTask.assignmentSource !== 'self_claim' ||
        currentTask.version !== action.taskTransition.expectedVersion ||
        currentTask.updatedAt !== action.taskTransition.expectedUpdatedAt
      ) {
        return 'release_conflict'
      }
      currentTask = {
        ...currentTask,
        assignedEmployeeId: null,
        assignmentSource: 'explicit',
        version: action.taskTransition.nextVersion,
        updatedAt: '2026-08-14T10:02:00.000Z',
      }
      persisted = { actionLogId: action.actionLogId, action }
      return 'persisted'
    }),
  }

  const runTransaction = async <T>(
    operation: (value: CoreEngineSharedWorkTransaction) => Promise<T>
  ): Promise<T> => {
    const execute = async () => {
      const taskBefore = currentTask
      const persistedBefore = persisted
      const sessionsBefore = new Map(sessions)
      try {
        return await operation(trx)
      } catch (error) {
        currentTask = taskBefore
        persisted = persistedBefore
        sessions.clear()
        for (const [key, value] of sessionsBefore) sessions.set(key, value)
        throw error
      }
    }
    const result = transactionTail.then(execute)
    transactionTail = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
  const transaction = vi.fn(runTransaction) as CoreEngineSharedWorkTransactionPort['transaction']

  return {
    order,
    port: { transaction },
    trx,
    task: () => currentTask,
    persisted: () => persisted,
    sessionCount: () => sessions.size,
    corruptPersisted(mutator: (action: CoreEngineSharedWorkAction) => void) {
      if (!persisted || !persisted.action || typeof persisted.action !== 'object') {
        throw new Error('no persisted action')
      }
      mutator(persisted.action as CoreEngineSharedWorkAction)
    },
    replaceTask(task: SharedWorkTaskSnapshot) {
      currentTask = task
    },
  }
}

function authority(testHarness: ReturnType<typeof harness>) {
  return new CoreEngineSharedWorkAuthority({
    discoveryReady: false,
    mutationReady: true,
    claimEventProducerReady: true,
    releaseEventProducerReady: true,
    transactionPort: testHarness.port,
    now: () => new Date(NOW),
    idFactory: idFactory(),
  })
}

describe('P19 CoreEngine shared-work discovery', () => {
  it('uses locale-independent UTF-16 code-unit comparison', () => {
    expect(compareSharedWorkCodeUnits('z', 'ä')).toBe(-1)
    expect(compareSharedWorkCodeUnits('ä', 'z')).toBe(1)
    expect(compareSharedWorkCodeUnits('ä', 'ä')).toBe(0)
  })

  it('returns the same deterministic tie order for every adapter permutation', async () => {
    const refs = [
      'task:10000000-0000-4000-8000-000000000013',
      'task:10000000-0000-4000-8000-000000000011',
      'task:10000000-0000-4000-8000-000000000012',
    ] as const
    const permutations = [refs, [...refs].reverse(), [refs[1], refs[2], refs[0]]] as const
    for (const values of permutations) {
      const command = { ...runtime(), toolCallId: 'discover', limit: 3 }
      const result = await new CoreEngineSharedWorkAuthority({
        discoveryReady: true,
        mutationReady: false,
        claimEventProducerReady: false,
        releaseEventProducerReady: false,
        now: () => new Date(NOW),
        discoveryPort: {
          loadBoundedSnapshot: vi.fn(async () => ({
            origin: origin({ ...claimCommand(), ...command }),
            membership: membership(),
            tasks: values.map((taskRef) => task({ taskRef })),
          })),
        },
      }).discover(command)
      expect(result.status).toBe('accepted')
      if (result.status === 'accepted') {
        expect(result.candidates.map(({ taskRef }) => taskRef)).toEqual([...refs].sort())
      }
    }
  })

  it.each([
    ['over-bound rows', [task(), task({ taskRef: 'task:10000000-0000-4000-8000-000000000011' })]],
    ['duplicate refs', [task(), task()]],
    ['cross-tenant row', [task({ tenantId: '10000000-0000-4000-8000-000000000099' })]],
    ['noncanonical routing key', [task({ routingKeys: [' research'] })]],
    ['non-finite priority', [task({ priority: Number.NaN })]],
  ])('rejects malformed adapter snapshot: %s', async (_label, tasks) => {
    const command = { ...runtime(), toolCallId: 'discover', limit: 1 }
    const result = await new CoreEngineSharedWorkAuthority({
      discoveryReady: true,
      mutationReady: false,
      claimEventProducerReady: false,
      releaseEventProducerReady: false,
      now: () => new Date(NOW),
      discoveryPort: {
        loadBoundedSnapshot: vi.fn(async () => ({
          origin: origin({ ...claimCommand(), ...command }),
          membership: membership(),
          tasks,
        })),
      },
    }).discover(command)
    expect(result).toMatchObject({ status: 'rejected', code: 'DISCOVERY_SNAPSHOT_INVALID' })
  })
})

describe('P19 CoreEngine atomic shared-work claim', () => {
  it('keeps the production-shaped authority fail-closed without real adapters/producers', async () => {
    const result = await new CoreEngineSharedWorkAuthority({
      discoveryReady: false,
      mutationReady: false,
      claimEventProducerReady: false,
      releaseEventProducerReady: false,
    }).claim({ type: 'agent_coordination.work.claim', command: claimCommand() })
    expect(result).toMatchObject({ status: 'rejected', code: 'CLAIM_FEATURE_DISABLED' })
  })

  it('persists one exact action/session and replays the same idempotent claim', async () => {
    const testHarness = harness()
    const command = claimCommand()
    const service = authority(testHarness)
    const first = await service.claim({ type: 'agent_coordination.work.claim', command })
    const second = await service.claim({ type: 'agent_coordination.work.claim', command })

    expect(first).toMatchObject({
      status: 'accepted',
      code: 'CLAIMED',
      claimKind: 'team_queue',
    })
    expect(second).toMatchObject({
      status: 'duplicate',
      code: 'CLAIMED',
      actionLogId: first.status === 'accepted' ? first.actionLogId : undefined,
    })
    expect(testHarness.task()).toMatchObject({
      assignedEmployeeId: EMPLOYEE_A,
      assignmentSource: 'self_claim',
      version: 5,
    })
    expect(testHarness.sessionCount()).toBe(1)
    expect(testHarness.trx.commitClaimWithRuntimeFenceAndOcc).toHaveBeenCalledTimes(1)
    expect(testHarness.order.slice(0, 3)).toEqual(['origin:lock', 'task-session:lock', 'task:lock'])
  })

  it('replays the prior team-queue journal shape as team_queue without weakening its exact checks', async () => {
    const testHarness = harness()
    const command = claimCommand()
    const service = authority(testHarness)
    const first = await service.claim({ type: 'agent_coordination.work.claim', command })
    testHarness.corruptPersisted((action) => {
      delete (action as unknown as Record<string, unknown>).claimKind
    })

    const replay = await service.claim({ type: 'agent_coordination.work.claim', command })
    expect(first).toMatchObject({ status: 'accepted', claimKind: 'team_queue' })
    expect(replay).toMatchObject({ status: 'duplicate', claimKind: 'team_queue' })
    expect(testHarness.trx.commitClaimWithRuntimeFenceAndOcc).toHaveBeenCalledTimes(1)
  })

  it('accepts the exact owned delegation once without changing Task assignment or version', async () => {
    const before = delegatedTask()
    const testHarness = harness({ task: before })
    const service = authority(testHarness)
    const command = delegatedClaimCommand()
    const first = await service.claim({ type: 'agent_coordination.work.claim', command })
    const retryCommand: CoreEngineSharedWorkClaimCommand = {
      ...command,
      runId: '10000000-0000-4000-8000-000000000061',
      runLeaseOwner: 'worker-2',
      runLeaseGeneration: 4,
      stepId: '10000000-0000-4000-8000-000000000062',
      toolCallId: 'claim-retry-from-next-run',
    }
    const retry = await service.claim({
      type: 'agent_coordination.work.claim',
      command: retryCommand,
    })

    expect(first).toMatchObject({
      status: 'accepted',
      code: 'CLAIMED',
      claimKind: 'delegated_accept',
      delegationId: DELEGATION_ID,
    })
    expect(retry).toMatchObject({
      status: 'duplicate',
      code: 'CLAIMED',
      claimKind: 'delegated_accept',
      delegationId: DELEGATION_ID,
      actionLogId: first.status === 'accepted' ? first.actionLogId : undefined,
    })
    expect(testHarness.task()).toEqual(before)
    expect(testHarness.persisted()?.action).toMatchObject({
      claimKind: 'delegated_accept',
      delegationId: DELEGATION_ID,
      taskTransition: {
        previousAssignedEmployeeId: EMPLOYEE_A,
        assignedEmployeeId: EMPLOYEE_A,
        expectedVersion: before.version,
        nextVersion: before.version,
        assignmentSource: before.assignmentSource,
      },
    })
    expect(testHarness.trx.commitClaimWithRuntimeFenceAndOcc).toHaveBeenCalledTimes(1)
    expect(testHarness.sessionCount()).toBe(1)
  })

  it('does not replay an accepted delegation after its current binding is revoked', async () => {
    const testHarness = harness({ task: delegatedTask() })
    const service = authority(testHarness)
    const command = delegatedClaimCommand()
    const first = await service.claim({ type: 'agent_coordination.work.claim', command })
    expect(first).toMatchObject({ status: 'accepted', claimKind: 'delegated_accept' })

    testHarness.replaceTask(
      delegatedTask({ delegationId: null, delegationResponsibleEmployeeId: null })
    )
    const replay = await service.claim({ type: 'agent_coordination.work.claim', command })

    expect(replay).toMatchObject({
      status: 'rejected',
      code: 'CLAIM_CONFLICT',
      blockingReasons: ['DELEGATION_NOT_OWNED'],
    })
    expect(testHarness.trx.tasks.lockTaskForAssignment).toHaveBeenCalledTimes(2)
    expect(testHarness.trx.commitClaimWithRuntimeFenceAndOcc).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a foreign employee', delegatedTask(), EMPLOYEE_B, 'DELEGATION_NOT_OWNED'],
    [
      'an ordinary explicit assignment without a delegation row',
      delegatedTask({ delegationId: null, delegationResponsibleEmployeeId: null }),
      EMPLOYEE_A,
      'DELEGATION_NOT_OWNED',
    ],
    [
      'a Task assigned through a user profile',
      delegatedTask({ assignedUserProfileId: EMPLOYEE_A }),
      EMPLOYEE_A,
      'DELEGATION_NOT_OWNED',
    ],
    [
      'a mismatched delegation identity',
      delegatedTask({ delegationId: '10000000-0000-4000-8000-000000000099' }),
      EMPLOYEE_A,
      'DELEGATION_NOT_OWNED',
    ],
  ])(
    'denies %s without creating a claim action or changing its assignment',
    async (_label, taskSnapshot, employeeId, blockingReason) => {
      const before = taskSnapshot as SharedWorkTaskSnapshot
      const testHarness = harness({ task: before })
      const result = await authority(testHarness).claim({
        type: 'agent_coordination.work.claim',
        command: delegatedClaimCommand(employeeId as string),
      })

      expect(result).toMatchObject({
        status: 'rejected',
        code: 'CLAIM_INELIGIBLE',
        blockingReasons: expect.arrayContaining([blockingReason]),
      })
      expect(testHarness.task()).toEqual(before)
      expect(testHarness.persisted()).toBeNull()
      expect(testHarness.trx.commitClaimWithRuntimeFenceAndOcc).not.toHaveBeenCalled()
    }
  )

  it.each(['claim', 'release'] as const)(
    'returns a typed source-unavailable refusal for chore %s without task mutation',
    async (operation) => {
      const before =
        operation === 'claim'
          ? task()
          : task({
              assignedEmployeeId: EMPLOYEE_A,
              assignmentSource: 'self_claim',
              version: 5,
              updatedAt: CLAIMED_AT,
            })
      const testHarness = harness({ task: before, sourceUnavailable: true })
      const service = authority(testHarness)
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const result =
        operation === 'claim'
          ? await service.claim({ type: 'agent_coordination.work.claim', command: claimCommand() })
          : await service.release({
              type: 'agent_coordination.work.release',
              command: releaseCommand(),
            })

      expect(result).toMatchObject({
        status: 'rejected',
        code: 'SOURCE_TYPE_UNAVAILABLE',
        message: 'source type not available',
      })
      expect(warning).toHaveBeenCalledWith('[CoreEngine] Shared-work source type unavailable', {
        event: 'shared_work_source_type_unavailable',
        error_code: 'SOURCE_TYPE_UNAVAILABLE',
        operation,
        source_type: 'chore',
      })
      expect(testHarness.task()).toEqual(before)
      expect(testHarness.persisted()).toBeNull()
      expect(testHarness.trx.loadCanonicalTaskSession).not.toHaveBeenCalled()
      expect(testHarness.trx.ensureCanonicalTaskSession).not.toHaveBeenCalled()
      expect(testHarness.trx.tasks.lockTaskForAssignment).not.toHaveBeenCalled()
      expect(testHarness.trx.commitClaimWithRuntimeFenceAndOcc).not.toHaveBeenCalled()
      expect(testHarness.trx.commitReleaseWithRuntimeFenceAndOcc).not.toHaveBeenCalled()
      warning.mockRestore()
    }
  )

  it('serializes two claimers to one winner and one typed CLAIM_CONFLICT without duplicates', async () => {
    const testHarness = harness()
    const service = authority(testHarness)
    const results = await Promise.all(
      [EMPLOYEE_A, EMPLOYEE_B].map((employeeId) =>
        service.claim({ type: 'agent_coordination.work.claim', command: claimCommand(employeeId) })
      )
    )
    expect(results.map(({ code }) => code).sort()).toEqual(['CLAIMED', 'CLAIM_CONFLICT'])
    expect(results.filter(({ status }) => status === 'accepted')).toHaveLength(1)
    expect(testHarness.sessionCount()).toBe(1)
    expect(testHarness.trx.commitClaimWithRuntimeFenceAndOcc).toHaveBeenCalledTimes(1)
  })

  it.each(['expired', 'takeover'] as const)(
    'rolls back task, session, pending event, and action log on lease %s at commit',
    async (commitFence) => {
      const testHarness = harness({ commitFence })
      const result = await authority(testHarness).claim({
        type: 'agent_coordination.work.claim',
        command: claimCommand(),
      })
      expect(result).toMatchObject({ status: 'rejected', code: 'CLAIM_RUNTIME_FENCE_MISMATCH' })
      expect(testHarness.task()).toEqual(task())
      expect(testHarness.sessionCount()).toBe(0)
      expect(testHarness.persisted()).toBeNull()
    }
  )

  it.each([
    ['padded lease owner', { runLeaseOwner: ' worker-1' }],
    ['padded tool call', { toolCallId: 'claim-padded ' }],
  ])('rejects %s without normalizing authoritative identity bytes', async (_label, override) => {
    const testHarness = harness()
    expect(
      await authority(testHarness).claim({
        type: 'agent_coordination.work.claim',
        command: { ...claimCommand(), ...override },
      })
    ).toMatchObject({ status: 'rejected', code: 'CLAIM_CONTRACT_INVALID' })
    expect(testHarness.port.transaction).not.toHaveBeenCalled()
  })

  it.each([
    [
      'cross-tenant membership',
      membership(EMPLOYEE_A),
      'TENANT_MISMATCH',
      { tenantId: '10000000-0000-4000-8000-000000000099' },
    ],
    [
      'disabled membership',
      membership(EMPLOYEE_A),
      'TEAM_MEMBERSHIP_INACTIVE',
      { agentStatus: 'disabled' },
    ],
    ['stale team version', membership(EMPLOYEE_A), 'TEAM_VERSION_STALE', { teamConfigVersion: 8 }],
    [
      'claim policy denial',
      membership(EMPLOYEE_A),
      'CLAIM_NOT_AUTHORIZED',
      { mandate: { ...membership().mandate, canClaimTeamWork: false } },
    ],
    [
      'capacity exhaustion',
      membership(EMPLOYEE_A),
      'CAPACITY_UNAVAILABLE',
      { capacity: { available: false, activeWorkCount: 3, maximumActiveWork: 3 } },
    ],
  ])(
    'fails closed on exact Team Registry evidence: %s',
    async (_label, base, expectedBlocker, override) => {
      const authoritativeMembership = { ...base, ...override } as ActiveTeamMembershipInput
      const testHarness = harness({ memberships: [authoritativeMembership] })
      const result = await authority(testHarness).claim({
        type: 'agent_coordination.work.claim',
        command: claimCommand(),
      })
      expect(result).toMatchObject({
        status: 'rejected',
        blockingReasons: expect.arrayContaining([expectedBlocker]),
      })
      expect(testHarness.trx.commitClaimWithRuntimeFenceAndOcc).not.toHaveBeenCalled()
    }
  )

  it('allows a self-claim above four when the shared-work capacity ceiling is unset', async () => {
    const unsetCapacity = {
      ...membership(EMPLOYEE_A),
      capacity: { available: true, activeWorkCount: 5, maximumActiveWork: null },
    }
    const testHarness = harness({ memberships: [unsetCapacity] })
    const service = authority(testHarness)
    const command = claimCommand()

    const result = await service.claim({
      type: 'agent_coordination.work.claim',
      command,
    })
    const replay = await service.claim({ type: 'agent_coordination.work.claim', command })

    expect(result).toMatchObject({ status: 'accepted', code: 'CLAIMED' })
    expect(replay).toMatchObject({ status: 'duplicate', code: 'CLAIMED' })
    expect(testHarness.trx.commitClaimWithRuntimeFenceAndOcc).toHaveBeenCalledWith(
      expect.objectContaining({
        action: expect.objectContaining({
          policyEvidence: expect.objectContaining({
            active_work_count: 5,
            maximum_active_work: null,
          }),
        }),
      })
    )
  })

  it('rejects subprocess and malformed cyclic commands before opening a transaction', async () => {
    const testHarness = harness()
    const service = authority(testHarness)
    expect(
      await service.claim({
        type: 'agent_coordination.work.claim',
        command: {
          ...claimCommand(),
          subprocessId: '10000000-0000-4000-8000-000000000099',
        },
      })
    ).toMatchObject({ code: 'CLAIM_FORBIDDEN', blockingReasons: ['SUBPROCESS_PROHIBITED'] })

    const cyclic = { ...claimCommand() } as CoreEngineSharedWorkClaimCommand & {
      unexpected?: unknown
    }
    cyclic.unexpected = cyclic
    expect(
      await service.claim({ type: 'agent_coordination.work.claim', command: cyclic })
    ).toMatchObject({ code: 'CLAIM_CONTRACT_INVALID' })
    expect(testHarness.port.transaction).not.toHaveBeenCalled()
  })

  it('rejects a corrupted journal replay instead of trusting a cast', async () => {
    const testHarness = harness()
    const command = claimCommand()
    const service = authority(testHarness)
    await service.claim({ type: 'agent_coordination.work.claim', command })
    testHarness.corruptPersisted((action) => {
      action.policyEvidence.team_config_version = 999
    })
    expect(await service.claim({ type: 'agent_coordination.work.claim', command })).toMatchObject({
      status: 'rejected',
      code: 'CLAIM_IDEMPOTENCY_MISMATCH',
    })
  })
})

describe('P19 CoreEngine atomic shared-work release and recovery boundary', () => {
  const claimedTask = () =>
    task({
      assignedEmployeeId: EMPLOYEE_A,
      assignmentSource: 'self_claim',
      version: 5,
      updatedAt: CLAIMED_AT,
    })

  it('releases only the owning self-claim with exact action-log evidence and partial refs', async () => {
    const testHarness = harness({ task: claimedTask() })
    const command = releaseCommand()
    const service = authority(testHarness)
    const first = await service.release({ type: 'agent_coordination.work.release', command })
    const second = await service.release({ type: 'agent_coordination.work.release', command })
    expect(first).toMatchObject({
      status: 'accepted',
      code: 'RELEASED',
      preservedPartialRefs: ['artifact:partial-1'],
    })
    expect(second).toMatchObject({ status: 'duplicate', code: 'RELEASED' })
    expect(testHarness.task()).toMatchObject({
      assignedEmployeeId: null,
      assignmentSource: 'explicit',
      version: 6,
    })
    expect(testHarness.trx.loadCanonicalTaskSession).toHaveBeenCalledTimes(1)
    expect(testHarness.trx.ensureCanonicalTaskSession).not.toHaveBeenCalled()
    expect(testHarness.trx.commitReleaseWithRuntimeFenceAndOcc).toHaveBeenCalledTimes(1)
  })

  it.each(['explicit', 'delegated'] as const)(
    'protects a %s assignment from voluntary release',
    async (assignmentSource) => {
      const testHarness = harness({ task: task({ ...claimedTask(), assignmentSource }) })
      expect(
        await authority(testHarness).release({
          type: 'agent_coordination.work.release',
          command: releaseCommand(),
        })
      ).toMatchObject({
        status: 'rejected',
        code: 'RELEASE_FORBIDDEN',
        blockingReasons: ['ASSIGNMENT_PROTECTED'],
      })
      expect(testHarness.trx.commitReleaseWithRuntimeFenceAndOcc).not.toHaveBeenCalled()
    }
  )

  it('fails closed on a cross-tenant locked task before release mutation', async () => {
    const testHarness = harness({
      task: claimedTask(),
    })
    testHarness.trx.tasks.lockTaskForAssignment = vi.fn(async () => ({
      ...claimedTask(),
      tenantId: '10000000-0000-4000-8000-000000000099',
    }))
    expect(
      await authority(testHarness).release({
        type: 'agent_coordination.work.release',
        command: releaseCommand(),
      })
    ).toMatchObject({
      status: 'rejected',
      code: 'RELEASE_FORBIDDEN',
      blockingReasons: ['TENANT_MISMATCH'],
    })
    expect(testHarness.trx.commitReleaseWithRuntimeFenceAndOcc).not.toHaveBeenCalled()
  })

  it.each(['expired', 'takeover'] as const)(
    'rolls back release, pending event, and action log on lease %s at commit',
    async (commitFence) => {
      const before = claimedTask()
      const testHarness = harness({ task: before, commitFence })
      const result = await authority(testHarness).release({
        type: 'agent_coordination.work.release',
        command: releaseCommand(),
      })
      expect(result).toMatchObject({ status: 'rejected', code: 'RELEASE_RUNTIME_FENCE_MISMATCH' })
      expect(testHarness.task()).toEqual(before)
      expect(testHarness.persisted()).toBeNull()
    }
  )

  it('rejects a padded reason ref without normalizing idempotency bytes', async () => {
    const testHarness = harness({ task: claimedTask() })
    const command = releaseCommand()
    const padded = {
      ...command,
      selection: { ...command.selection, reasonRef: 'reason:scope-change ' },
    } as CoreEngineSharedWorkReleaseCommand
    expect(
      await authority(testHarness).release({
        type: 'agent_coordination.work.release',
        command: padded,
      })
    ).toMatchObject({ status: 'rejected', code: 'RELEASE_CONTRACT_INVALID' })
    expect(testHarness.port.transaction).not.toHaveBeenCalled()
  })

  it('limits recovery to release or escalation with no successor selection', () => {
    const service = new CoreEngineSharedWorkAuthority({
      discoveryReady: false,
      mutationReady: false,
      claimEventProducerReady: false,
      releaseEventProducerReady: false,
    })
    expect(
      service.planRecovery({
        taskRef: TASK_REF,
        safeToRelease: false,
        reasonRef: 'recovery:disabled-owner',
        preservedPartialRefs: ['artifact:partial-1'],
      })
    ).toEqual({
      disposition: 'escalate',
      taskRef: TASK_REF,
      reasonRef: 'recovery:disabled-owner',
      preservedPartialRefs: ['artifact:partial-1'],
    })
  })
})
