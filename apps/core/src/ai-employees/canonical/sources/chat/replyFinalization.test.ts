import { describe, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({
  order: [] as string[],
  dispatchNext: vi.fn(async () => { mocks.order.push('dispatch'); return null }),
  updateRunStopState: vi.fn(async () => { mocks.order.push('finish-run') }),
  updateSessionState: vi.fn(async () => { mocks.order.push('release-session') }),
}))
vi.mock('../../../../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../../../../queues', () => ({ getWorkPlannerQueue: vi.fn() }))
vi.mock('../../../../workplanner/WorkPlannerChatHandoffService', () => ({ WorkPlannerChatHandoffService: class {} }))
vi.mock('../../../../workplanner/WorkPlannerQueueOutboxService', () => ({ WorkPlannerQueueOutboxService: class {} }))
vi.mock('../../runtime/run/sessionRunState', () => ({ updateRunStopState: mocks.updateRunStopState, updateSessionState: mocks.updateSessionState }))
vi.mock('../../../../services/chat/ChatTurnLifecycleService', () => ({ chatTurnLifecycleService: { dispatchNext: mocks.dispatchNext } }))
vi.mock('../../../../services/chat/ChatRunStateFence', () => ({ updateChatThreadForCurrentRun: async () => { mocks.order.push('idle-thread'); return true } }))
vi.mock('../../runtime/loopLifecycle', () => ({ emitChatWorkingStateEvent: vi.fn() }))
import { createChatReplyFinalization, chatLoopFailure } from './replyFinalization'

describe('scheduled Chat reply failure lifecycle', () => {
  it.each([false, true])('releases and drains an automatic reply failure when already finished is %s', async (finished) => {
    mocks.order.length = 0
    mocks.updateRunStopState.mockClear()
    const query: any = { select: () => query, where: () => query, executeTakeFirst: async () => ({ finished_at: finished ? new Date() : null }) }
    const finalizer = createChatReplyFinalization({
      db: { selectFrom: () => query } as any, tenantId: 'tenant-1', sourceType: 'chat', sourceEntityId: 'thread-1', chatTurnId: null,
      state: {
        session: { id: 'session-1', consecutive_failures: 0, compaction_generation: 0, last_compacted_at: null },
        run: { id: 'run-1', lease_owner: 'owner-1', lease_generation: 1 }, systemPrompt: 'test', toolCallsExecuted: 1,
        context: { task: { id: 'thread-1', updated_at: new Date() }, subtasks: [], comments: [], results: [] },
      },
      invokeHarnessHooks: async () => undefined, resultStatus: async () => ({} as any),
    })
    await finalizer.finalizeCurrentChatTurnFailure('chat_reply_persistence_failed', 'Response choices require a canonical turn.')
    expect(mocks.order).toEqual([...(finished ? [] : ['finish-run']), 'release-session', 'idle-thread', 'dispatch'])
    if (finished) expect(mocks.updateRunStopState).not.toHaveBeenCalled()
    else expect(mocks.updateRunStopState).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run-1', leaseOwner: 'owner-1', leaseGeneration: 1, stopReason: 'chat_reply_persistence_failed' }))
    expect(mocks.updateSessionState).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session-1', runId: 'run-1', status: 'failed', activeRunId: null }))
    expect(mocks.dispatchNext).toHaveBeenCalledWith({ tenantId: 'tenant-1', threadId: 'thread-1', sessionId: 'session-1' })
  })
})


describe('4.15 truthful closing causes', () => {
  it.each([[false, false, 'closing_delivery_failed'], [true, false, 'research_not_started'],
    [true, true, 'research_start_unconfirmed']] as const)(
    'does not label two MAINs plus failed closing MAX_ITERATIONS (%s, %s)', (researchRequested, researchHandoffAttempted, reason) => {
      const end = chatLoopFailure({ closingDeliveryUsed: true, completedMainCalls: 2, maxIterations: 30,
        researchRequested, researchHandoffAttempted })
      expect(end).toMatchObject({ reason, status: 'failed', decisionState: 'blocked' })
      expect(end.diagnostic).not.toContain('MAX_ITERATIONS')
      if (researchRequested) expect(end.message).toContain('ein Bericht wurde nicht geliefert')
      if (reason === 'research_not_started') expect(end.message).toContain('Die Recherche wurde nicht gestartet')
      if (reason === 'research_start_unconfirmed') expect(end.message).toContain('nicht bestätigt')
    })
  it('retains the actual thirty-MAIN circuit breaker and existing diagnostic', () => {
    expect(chatLoopFailure({ closingDeliveryUsed: true, completedMainCalls: 30, maxIterations: 30,
      researchRequested: true, researchHandoffAttempted: false })).toMatchObject({
        reason: 'max_iterations', status: 'escalated', diagnostic: 'MAX_ITERATIONS reached' })
  })
})
