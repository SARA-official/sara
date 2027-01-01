import { beforeEach, describe, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ inTransaction: false, notice: vi.fn(), source: vi.fn(), dispatch: vi.fn(), thread: vi.fn() }))
vi.mock('./chatSemanticMessages', async importOriginal => ({
  ...await importOriginal<typeof import('./chatSemanticMessages')>(), persistChatSemanticNotice: state.notice,
}))
vi.mock('./memory-pass/ChatMemoryPassBackground', () => ({ backgroundMemoryPassSource: state.source }))
vi.mock('./memory-pass/ChatMemoryPassTrigger', () => ({ dispatchChatMemoryPassAfterCommit: state.dispatch }))
vi.mock('./ChatRunStateFence', () => ({ updateChatThreadForCurrentRun: state.thread }))
import { ChatTurnLifecycleService } from './ChatTurnLifecycleService'

const input = { tenantId: 'tenant', turnId: 'turn', sessionId: 'session', originRunId: 'origin',
  dependencyType: 'workplanner' as const, dependencyRunId: 'workplanner', brokerRunId: 'broker' }
function database() {
  let turn: any = { id: 'turn', thread_id: 'thread', status: 'running', final_message_id: null,
    agent_session_id: 'session', active_run_id: 'origin', user_message_id: 'owner-message', requested_by_user_id: 'owner' }
  const db: any = { transaction: () => ({ execute: async (work: any) => {
    state.inTransaction = true
    try { return await work(db) } finally { state.inTransaction = false }
  } }), selectFrom: () => {
    const q: any = { selectAll: () => q, where: () => q, forUpdate: () => q, forNoKeyUpdate: () => q, executeTakeFirst: async () => turn }
    return q
  }, updateTable: () => {
    let patch: any
    const q: any = { set: (value: any) => { patch = value; return q }, where: () => q, returningAll: () => q,
      executeTakeFirstOrThrow: async () => { turn = { ...turn, ...patch }; return turn } }
    return q
  } }
  return db
}
beforeEach(() => {
  vi.clearAllMocks(); state.inTransaction = false
  state.thread.mockResolvedValue(undefined)
  state.notice.mockImplementation(async () => {
    expect(state.inTransaction).toBe(false)
    return { id: 'existing-keyed-handoff' }
  })
  state.source.mockImplementation(async () => {
    expect(state.inTransaction).toBe(false)
    return { backgroundCheckpointId: 'existing-keyed-handoff' }
  })
})

describe('background transition memory checkpoint ordering', () => {
  it('commits the real background transition before reusing the canonical notice and dispatching memory', async () => {
    const db = database()
    expect(await new ChatTurnLifecycleService(db).markBackgroundDependency(input)).toMatchObject({ status: 'background' })
    expect(state.notice).toHaveBeenCalledWith(expect.objectContaining({ db, tenantId: 'tenant', turnId: 'turn',
      runId: 'origin', fields: expect.objectContaining({ semantic_type: 'background_handoff',
        message_key: 'chat.runtime.backgroundHandoff', message_params: { runId: 'origin' } }) }))
    expect(state.source).toHaveBeenCalledWith(db, input)
    expect(state.dispatch).toHaveBeenCalledWith(db, { backgroundCheckpointId: 'existing-keyed-handoff' })
    expect(state.inTransaction).toBe(false)
  })
  it('does not duplicate or undo the background state when notice admission is denied', async () => {
    state.notice.mockResolvedValue(null)
    expect(await new ChatTurnLifecycleService(database()).markBackgroundDependency(input)).toMatchObject({ status: 'background' })
    expect(state.source).not.toHaveBeenCalled(); expect(state.dispatch).not.toHaveBeenCalled()
  })
})
