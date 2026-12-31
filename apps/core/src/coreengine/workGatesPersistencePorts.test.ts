import { expect, it, vi } from 'vitest'
import type { CoreEngineWorkGateAction } from './workGatesAuthority'

const testTenantId = '00000000-0000-4000-8000-000000000001'
const testActorId = '00000000-0000-4000-8000-000000000002'
const testReviewerId = '00000000-0000-4000-8000-000000000003'
const testSessionId = '00000000-0000-4000-8000-000000000004'
const testRunId = '00000000-0000-4000-8000-000000000005'
const testStepId = '00000000-0000-4000-8000-000000000006'
const testWorkId = '00000000-0000-4000-8000-000000000007'
const testResultId = '00000000-0000-4000-8000-000000000008'
const testActionId = '00000000-0000-4000-8000-000000000009'
const testHatId = '00000000-0000-4000-8000-000000000010'
const testLeaseOwner = 'test-lease-owner'

const testFence = {
  tenantId: testTenantId,
  actorEmployeeId: testActorId,
  activeHatId: testHatId,
  sessionId: testSessionId,
  sessionVersion: 4,
  runId: testRunId,
  runLeaseOwner: testLeaseOwner,
  runLeaseGeneration: 3,
  stepId: testStepId,
  toolCallId: 'call-test-review-request',
  workRef: `task:${testWorkId}` as const,
  workVersion: 7,
}

const testPersistedIntent = (intent: string) => ({
  intent,
  command: {
    tenantId: testFence.tenantId,
    actorEmployeeId: testFence.actorEmployeeId,
    activeHatId: testFence.activeHatId,
    sessionId: testFence.sessionId,
    expectedSessionVersion: testFence.sessionVersion,
    runId: testFence.runId,
    runLeaseOwner: testFence.runLeaseOwner,
    runLeaseGeneration: testFence.runLeaseGeneration,
    stepId: testFence.stepId,
    toolCallId: testFence.toolCallId,
    subprocessId: null,
    workRef: testFence.workRef,
    expectedWorkVersion: testFence.workVersion,
    reviewerEmployeeId: testReviewerId,
    resultRefs: [`result:${testResultId}`],
    evidenceRefs: [],
    dodAssessments: [],
  },
})

vi.mock('../config/database', () => ({
  getDatabase: vi.fn(() => {
    throw new Error('test database accessor called')
  }),
}))

vi.mock('../services/TaskContextService', () => ({
  TaskContextService: class TaskContextService {},
}))

vi.mock('../services/TaskService', () => ({
  TaskService: class TaskService {},
}))

it('defers default database resolution until the first transaction', async () => {
  const databaseModule = await import('../config/database')
  const { CoreEngineWorkGatePersistencePort, coreEngineWorkGatePersistencePort } =
    await import('./workGatesPersistencePorts')
  const getDatabase = vi.mocked(databaseModule.getDatabase)

  expect(coreEngineWorkGatePersistencePort).toBeInstanceOf(CoreEngineWorkGatePersistencePort)
  const port = new CoreEngineWorkGatePersistencePort()
  expect(port).toBeInstanceOf(CoreEngineWorkGatePersistencePort)
  expect(getDatabase).not.toHaveBeenCalled()

  await expect(port.transaction(async () => null)).rejects.toThrow('test database accessor called')
  expect(getDatabase).toHaveBeenCalledTimes(1)
})

it('renders an unavailable delegation context when its source query fails', async () => {
  const { loadCoreEngineDelegationContextProjection } = await import('./workGatesPersistencePorts')
  let query: any
  query = new Proxy(
    {},
    {
      get: (_target, property) =>
        property === 'execute' ? () => Promise.reject(new Error('query failed')) : () => query,
    }
  )
  const database = { selectFrom: () => query } as any

  await expect(
    loadCoreEngineDelegationContextProjection(database, {
      tenantId: '00000000-0000-4000-8000-000000000001',
      taskId: '00000000-0000-4000-8000-000000000002',
      parentTaskId: null,
      assignedAgentId: null,
      agentId: '00000000-0000-4000-8000-000000000003',
      updatedAtExact: null,
    })
  ).resolves.toEqual({
    status: 'unavailable',
    reason: 'delegation_context_unavailable',
  })
})

it('binds review-request work through its canonical nested snapshot without weakening other actions', async () => {
  const [{ actionLogIntentMatchesAction }, { planReviewRequest }] = await Promise.all([
    import('./workGatesPersistencePorts'),
    import('../coordination/work-gates/review'),
  ])
  const requestPlan = planReviewRequest({
    reviewRef: `review:${testActionId}`,
    workRef: testFence.workRef,
    actorEmployeeId: testActorId,
    responsibleEmployeeId: testActorId,
    reviewerEmployeeId: testReviewerId,
    responseOwnerEmployeeId: testReviewerId,
    resultRefs: [`result:${testResultId}`],
    evidenceRefs: [],
    dodAssessments: [],
    childResultBindings: [],
    expectedWorkVersion: testFence.workVersion,
    selfApprovalPolicy: 'forbid',
    workRisk: 'standard',
  })
  if (requestPlan.action !== 'review.request') throw new Error('unexpected review plan')
  expect(requestPlan).not.toHaveProperty('workRef')

  const requestAction = {
    type: 'review.request',
    intentType: 'agent_coordination.review.request',
    actionLogId: testActionId,
    idempotencyKey: 'review-request-idempotency',
    correlationId: 'review-request-correlation',
    commandFingerprint: 'review-request-fingerprint',
    executionFence: testFence,
    plan: requestPlan,
    resultContentHashes: [],
    reviewDefinitionOfDone: [],
    policyEvidence: {
      decision: 'allow',
      policy_key: 'core.agent_coordination.work_gate.v1',
      authority: 'coreengine',
      actor_employee_id: testActorId,
      responsible_employee_id: testActorId,
    },
  } satisfies CoreEngineWorkGateAction
  const requestRow = { id: testActionId, agent_id: testActorId, status: 'success' }
  expect(
    actionLogIntentMatchesAction(
      testPersistedIntent(requestAction.intentType),
      requestAction,
      requestRow
    )
  ).toBe(true)

  const mismatchedRequestAction = {
    ...requestAction,
    plan: {
      ...requestPlan,
      snapshot: { ...requestPlan.snapshot, workRef: `task:${testResultId}` as const },
    },
  } satisfies CoreEngineWorkGateAction
  expect(
    actionLogIntentMatchesAction(
      testPersistedIntent(requestAction.intentType),
      mismatchedRequestAction,
      requestRow
    )
  ).toBe(false)

  const completeIntent = 'agent_coordination.work.complete'
  const completeAction = {
    ...requestAction,
    type: 'work.complete',
    intentType: completeIntent,
    plan: {
      action: 'work.complete',
      workRef: testFence.workRef,
      expectedWorkVersion: testFence.workVersion,
      fromState: 'in_review',
      toState: 'done',
      completion: {
        outcome: 'allowed',
        requestedTransition: 'done',
        blockerFingerprint: null,
        blockers: [],
        recommendedTools: [],
      },
    },
  } satisfies CoreEngineWorkGateAction
  expect(
    actionLogIntentMatchesAction(testPersistedIntent(completeIntent), completeAction, requestRow)
  ).toBe(true)
  const mismatchedCompleteAction = {
    ...completeAction,
    plan: { ...completeAction.plan, workRef: `task:${testResultId}` as const },
  } satisfies CoreEngineWorkGateAction
  expect(
    actionLogIntentMatchesAction(
      testPersistedIntent(completeIntent),
      mismatchedCompleteAction,
      requestRow
    )
  ).toBe(false)
})
