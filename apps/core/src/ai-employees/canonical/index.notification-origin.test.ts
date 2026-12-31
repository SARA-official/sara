import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ loop: vi.fn(), notify: vi.fn() }))
vi.mock('./runtime/loop', () => ({ executeCanonicalAgentLoop: state.loop }))
vi.mock('./sources/chat/context', () => ({ withCanonicalAgentChatPromptTurn: (_input: unknown, run: () => unknown) => run() }))
vi.mock('./sources', () => ({ getCanonicalAgentSourceAdapter: vi.fn(), canonicalAgentSourceAdapters: {}, canonicalAgentChatAdapter: {}, canonicalAgentChoreAdapter: {} }))
vi.mock('./sources/task/adapter', () => ({ canonicalAgentTaskAdapter: {} }))
vi.mock('../../services/CompanySetupService', () => ({ companySetupService: { notifyIfTerminalAfterAgentRun: state.notify } }))

import { canonicalAgentLoopStrategy } from '.'
const input = { tenantId: 'tenant', taskId: 'setup-task', agentSessionId: 'incoming-session', agentId: 'agent',
  versionId: 'canonical' as const, source: 'manual' as const, requestedByUserId: 'owner', triggerId: null,
  reason: 'test', overrideVersionId: null }
const result = { sessionId: 'actual-session', runId: 'actual-producing-run', versionId: 'canonical', status: 'completed', actionLogId: null }
beforeEach(() => { state.loop.mockReset().mockResolvedValue(result); state.notify.mockReset().mockResolvedValue(undefined) })

describe('Company Setup completed-run notification source', () => {
  it.each(['completed', 'failed'])('passes only the actual returned run to terminal notification (%s)', async status => {
    state.loop.mockResolvedValue({ ...result, status })
    expect(await canonicalAgentLoopStrategy.execute(input)).toEqual({ ...result, status })
    expect(state.notify).toHaveBeenCalledWith('tenant', 'setup-task', { recheckAfterGrace: true, sourceRunId: result.runId })
  })
  it('a notification failure cannot fail an already completed run', async () => {
    state.notify.mockRejectedValue(new Error('lookup unavailable'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try { expect(await canonicalAgentLoopStrategy.execute(input)).toEqual(result); expect(warn).toHaveBeenCalledTimes(1) }
    finally { warn.mockRestore() }
  })
  it('does not invent a producing run when execution throws before returning one', async () => {
    state.loop.mockRejectedValue(new Error('run unavailable'))
    await expect(canonicalAgentLoopStrategy.execute(input)).rejects.toThrow('run unavailable')
    expect(state.notify).toHaveBeenCalledWith('tenant', 'setup-task', { recheckAfterGrace: true, sourceRunId: undefined })
  })
})
