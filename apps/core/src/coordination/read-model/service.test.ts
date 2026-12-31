import { describe, expect, it, vi } from 'vitest'

import type {
  CapabilityProducerAvailability,
  ClaimCandidateProjectionSource,
  EmployeeProjectionSource,
  MailboxMessageProjectionSource,
  SubprocessProjectionSource,
  TaskCoordinationProjectionSource,
} from './contracts'
import type {
  TeamCapabilityReadPort,
  TeamReadAuthorizationPort,
  TeamReadModelSourcePort,
} from './ports'
import { compareCodeUnits } from './ordering'
import { TeamReadModelService } from './service'

const context = { tenantId: 'tenant-1', actorId: 'operator-1' }

function employee(employeeId: string): EmployeeProjectionSource {
  return {
    tenantId: context.tenantId,
    employeeId,
    displayName: employeeId,
    roleKey: 'employee.role.test',
    state: 'active',
    activeWorkRefs: [],
  }
}

function subprocess(ownerEmployeeId = 'employee-a'): SubprocessProjectionSource {
  return {
    tenantId: context.tenantId,
    subprocessRef: 'subprocess:one',
    ownerEmployeeId,
    workRef: 'task:root',
    parentSubprocessRef: null,
    state: 'delivery_blocked',
    resultRef: 'result:one',
    deliveryState: 'delivery_blocked',
    deliveryBlockedReasonCode: 'PARENT_SESSION_MISSING',
  }
}

function mailboxMessage(): MailboxMessageProjectionSource {
  return {
    tenantId: context.tenantId,
    messageRef: 'message:one',
    conversationRef: 'conversation:one',
    senderEmployeeId: 'employee-a',
    recipientEmployeeId: 'employee-b',
    kind: 'blocker',
    safeDisplayText: 'Delivery needs operator inspection.',
    interactionState: 'open',
    deliveryState: 'delivery_blocked',
    deliveryBlockedReasonCode: 'RECIPIENT_SESSION_MISSING',
    expectsReply: true,
    replyWait: {
      waitRef: 'wait:reply',
      state: 'open',
      deadlineAt: null,
      escalation: 'notify',
    },
    createdAt: '2026-08-14T10:00:00.000Z',
    relatedObjectRef: 'task:root',
  }
}

function taskSource(): TaskCoordinationProjectionSource {
  return {
    tenantId: context.tenantId,
    taskRef: 'task:root',
    requesterEmployeeId: 'employee-a',
    responsibleEmployeeId: 'employee-b',
    reviewerEmployeeId: 'employee-a',
    responseOwnerEmployeeId: 'employee-a',
    delegatedChildRefs: ['task:child'],
    subprocessRefs: ['subprocess:one'],
    waits: [{ waitRef: 'wait:reply', kind: 'message_reply', state: 'open' }],
    results: [{ resultRef: 'result:child', state: 'delivery_blocked' }],
    dependencies: [
      {
        dependencyRef: 'dependency:child',
        state: 'open',
        blockingReasonCode: 'CHILD_RESULT_PENDING',
      },
    ],
    review: {
      reviewRef: 'review:child',
      state: 'revision_requested',
      blockerRefs: ['evidence:missing'],
    },
    completionBlockers: [
      { code: 'SUBPROCESS_RESULT_PENDING', ref: 'subprocess:one' },
      { code: 'DELEGATED_RESULT_DELIVERY_BLOCKED', ref: 'result:child' },
    ],
    claimBlockers: [{ code: 'DEPENDENCY_OPEN', ref: 'dependency:child' }],
    liveness: {
      schemaVersion: 'task_liveness.v1',
      tenantId: context.tenantId,
      taskRef: 'task:root',
      responsibilityRef: 'responsibility:task-runtime',
      responsibleEmployeeId: 'employee-b',
      mandateVersion: 1,
      observedAt: '2026-08-14T10:00:00.000Z',
      terminal: false,
      state: 'waiting',
      evidence: [{ kind: 'typed_wait', ref: 'wait:reply', reasonRef: null, reevaluateAt: null }],
    },
  }
}

function producers(
  overrides: Partial<CapabilityProducerAvailability> = {}
): CapabilityProducerAvailability[] {
  return [
    {
      capability: 'team_self_claim',
      producerId: 'claim-producer-v1',
      featureEnabled: true,
      authorityReady: true,
      producerAvailable: true,
      projectionReady: true,
      ...overrides,
    },
  ]
}

function harness(
  input: {
    authorized?: boolean
    producerRows?: readonly CapabilityProducerAvailability[]
    overviewEmployees?: readonly EmployeeProjectionSource[]
  } = {}
): {
  service: TeamReadModelService
  authorization: TeamReadAuthorizationPort
  sources: TeamReadModelSourcePort
  capabilities: TeamCapabilityReadPort
} {
  const authorization: TeamReadAuthorizationPort = {
    canRead: vi.fn(async () => input.authorized ?? true),
  }
  const sources: TeamReadModelSourcePort = {
    loadOverview: vi.fn(async ({ page }) => {
      const allEmployees = [
        ...(input.overviewEmployees ?? [employee('employee-a'), employee('employee-b')]),
      ].sort((left, right) => compareCodeUnits(left.employeeId, right.employeeId))
      const cursorIndex =
        page.cursor === null
          ? -1
          : allEmployees.findIndex(({ employeeId }) => employeeId === page.cursor)
      const employees = allEmployees.slice(cursorIndex + 1, cursorIndex + 1 + page.limit)
      const hasMore = cursorIndex + 1 + employees.length < allEmployees.length
      return {
        employees,
        delegatedWork: [],
        subprocesses: employees.some(({ employeeId }) => employeeId === 'employee-a')
          ? [subprocess()]
          : [],
        appliedCursor: page.cursor,
        nextCursor: hasMore ? (employees.at(-1)?.employeeId ?? null) : null,
      }
    }),
    loadMailbox: vi.fn(async ({ page }) => ({
      items: [mailboxMessage()],
      appliedCursor: page.cursor,
      nextCursor: null,
    })),
    loadTaskCoordination: vi.fn(async () => taskSource()),
    loadSubprocess: vi.fn(async () => ({
      sources: [subprocess()],
      subprocessRef: 'subprocess:one',
      requesterEmployeeId: 'employee-b',
      responseOwnerEmployeeId: 'employee-a',
    })),
    loadClaimCandidates: vi.fn(async ({ page }) => {
      const items: ClaimCandidateProjectionSource[] = [
        {
          tenantId: context.tenantId,
          employeeId: 'employee-a',
          taskRef: 'task:available',
          routingKeys: ['research'],
          eligibilityReasons: ['CAPABILITY_MATCH'],
          blockingReasons: [],
          priority: 80,
          dueAt: null,
          expectedUpdatedAt: '2026-08-14T10:00:00.000Z',
        },
        {
          tenantId: context.tenantId,
          employeeId: 'employee-a',
          taskRef: 'task:blocked',
          routingKeys: ['research'],
          eligibilityReasons: ['CAPABILITY_MATCH'],
          blockingReasons: ['DEPENDENCY_OPEN'],
          priority: 70,
          dueAt: null,
          expectedUpdatedAt: '2026-08-14T10:00:00.000Z',
        },
      ]
      return {
        items: items.slice(0, page.limit),
        appliedCursor: page.cursor,
        nextCursor: null,
      }
    }),
  }
  const capabilities: TeamCapabilityReadPort = {
    loadProducerAvailability: vi.fn(async () => input.producerRows ?? producers()),
  }
  return {
    service: new TeamReadModelService({ authorization, sources, capabilities }),
    authorization,
    sources,
    capabilities,
  }
}

describe('P20 tenant-authorized team read-model service', () => {
  it('uses only the authenticated tenant and stops before reads when authorization denies', async () => {
    const denied = harness({ authorized: false })
    await expect(denied.service.overview(context)).rejects.toMatchObject({
      code: 'READ_MODEL_UNAUTHORIZED',
    })
    expect(denied.sources.loadOverview).not.toHaveBeenCalled()
    expect(denied.capabilities.loadProducerAvailability).not.toHaveBeenCalled()

    const allowed = harness()
    await allowed.service.taskCoordination(context, 'root')
    expect(allowed.authorization.canRead).toHaveBeenCalledWith({
      ...context,
      subject: { kind: 'task_coordination', taskId: 'root' },
    })
    expect(allowed.sources.loadTaskCoordination).toHaveBeenCalledWith({
      tenantId: context.tenantId,
      taskId: 'root',
    })
  })

  it('forwards stable bounded cursor pagination to the adapter without loading the full set', async () => {
    const { service, sources } = harness({
      overviewEmployees: [employee('employee-c'), employee('employee-a'), employee('employee-b')],
    })
    const first = await service.overview(context, { limit: 2 })
    expect(sources.loadOverview).toHaveBeenNthCalledWith(1, {
      tenantId: context.tenantId,
      page: { limit: 2, cursor: null },
      relatedLimitPerEmployee: 100,
    })
    expect(first.employees.map(({ employeeId }) => employeeId)).toEqual([
      'employee-a',
      'employee-b',
    ])
    expect(first.pageInfo).toEqual({ limit: 2, nextCursor: 'employee-b' })

    const second = await service.overview(context, { limit: 2, cursor: first.pageInfo.nextCursor })
    expect(sources.loadOverview).toHaveBeenNthCalledWith(2, {
      tenantId: context.tenantId,
      page: { limit: 2, cursor: 'employee-b' },
      relatedLimitPerEmployee: 100,
    })
    expect(second.employees.map(({ employeeId }) => employeeId)).toEqual(['employee-c'])
    expect(second.pageInfo).toEqual({ limit: 2, nextCursor: null })
    await expect(service.overview(context, { limit: 101 })).rejects.toMatchObject({
      code: 'READ_MODEL_INVALID_QUERY',
    })
  })

  it('rejects adapter over-return and cursor inconsistency', async () => {
    const overReturn = harness()
    vi.mocked(overReturn.sources.loadOverview).mockResolvedValueOnce({
      employees: [employee('employee-a'), employee('employee-b')],
      delegatedWork: [],
      subprocesses: [subprocess()],
      appliedCursor: null,
      nextCursor: null,
    })
    await expect(overReturn.service.overview(context, { limit: 1 })).rejects.toMatchObject({
      code: 'READ_MODEL_INVALID_SOURCE',
    })

    const ignoredCursor = harness()
    vi.mocked(ignoredCursor.sources.loadMailbox).mockResolvedValueOnce({
      items: [mailboxMessage()],
      appliedCursor: null,
      nextCursor: null,
    })
    await expect(
      ignoredCursor.service.mailbox(context, 'employee-a', { cursor: 'message:previous' })
    ).rejects.toMatchObject({ code: 'READ_MODEL_INVALID_SOURCE' })
  })

  it('keeps mailbox delivery blockers and exact reply-wait semantics inspectable', async () => {
    const mailbox = await harness().service.mailbox(context, 'employee-a')
    expect(mailbox.conversations[0]?.messages[0]).toMatchObject({
      deliveryState: 'delivery_blocked',
      deliveryBlockedReasonCode: 'RECIPIENT_SESSION_MISSING',
      expectsReply: true,
      replyWait: { deadlineAt: null, escalation: 'notify', state: 'open' },
    })
  })

  it('projects delegation routing plus dependency, result, review, completion, and claim blockers', async () => {
    const task = await harness().service.taskCoordination(context, 'root')
    expect(task).toMatchObject({
      requesterEmployeeId: 'employee-a',
      responsibleEmployeeId: 'employee-b',
      reviewerEmployeeId: 'employee-a',
      responseOwnerEmployeeId: 'employee-a',
      results: [{ state: 'delivery_blocked' }],
      dependencies: [{ state: 'open', blockingReasonCode: 'CHILD_RESULT_PENDING' }],
      review: { state: 'revision_requested', blockerRefs: ['evidence:missing'] },
      completionBlockers: [
        { code: 'DELEGATED_RESULT_DELIVERY_BLOCKED' },
        { code: 'SUBPROCESS_RESULT_PENDING' },
      ],
      claimBlockers: [{ code: 'DEPENDENCY_OPEN' }],
      liveness: {
        responsibilityRef: 'responsibility:task-runtime',
        mandateVersion: 1,
        state: 'waiting',
        evidence: [{ kind: 'typed_wait', ref: 'wait:reply' }],
      },
    })
  })

  it('keeps subprocesses nested under their owner and never turns them into employees', async () => {
    const { service } = harness()
    const overview = await service.overview(context)
    expect(overview.employees).toHaveLength(2)
    expect(overview.employees.flatMap(({ subprocesses }) => subprocesses)).toEqual([
      expect.objectContaining({
        kind: 'subprocess',
        ownerEmployeeId: 'employee-a',
        deliveryBlockedReasonCode: 'PARENT_SESSION_MISSING',
      }),
    ])
    const detail = await service.subprocess(context, 'one')
    expect(detail.reportingLine).toEqual([
      { kind: 'subprocess', ref: 'subprocess:one' },
      { kind: 'employee', employeeId: 'employee-a' },
      { kind: 'response_owner', employeeId: 'employee-a' },
    ])
  })

  it.each([
    { featureEnabled: false },
    { authorityReady: false },
    { producerAvailable: false },
    { projectionReady: false },
    { producerId: '' },
  ])('does not claim a capability when a server readiness fact is false: %o', async (override) => {
    const { service } = harness({ producerRows: producers(override) })
    const overview = await service.overview(context)
    expect(overview.capabilities.team_self_claim).toBe(false)
    const claims = await service.claimExplanation(context, 'employee-a')
    expect(claims.capabilityAvailable).toBe(false)
    expect(claims.candidates.every(({ claimAvailable }) => !claimAvailable)).toBe(true)
    expect(claims.candidates.find(({ taskRef }) => taskRef === 'task:blocked')).toMatchObject({
      blockingReasons: ['DEPENDENCY_OPEN'],
      claimAvailable: false,
    })
  })
})
