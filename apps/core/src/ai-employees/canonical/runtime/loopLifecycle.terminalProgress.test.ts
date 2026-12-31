import { afterEach, describe, expect, it, vi } from 'vitest'
import { emitChatWorkingStateEvents } from './DeferredChatWorkingState'
import { emitChatWorkingStateEvent, finishChatProgress, trackChatRunProgress } from './loopLifecycle'

vi.mock('./DeferredChatWorkingState', async importOriginal => ({
  ...await importOriginal<typeof import('./DeferredChatWorkingState')>(),
  emitChatWorkingStateEvents: vi.fn(),
}))

const write = vi.mocked(emitChatWorkingStateEvents)
const scope = { tenantId: 'tenant', sessionId: 'session', runId: 'run', threadId: 'thread', stepIndex: 2 }

function trace(tool: string, phase = 'started', status = 'running') {
  const query = {
    withTables: vi.fn().mockReturnThis(), selectFrom: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(),
    unionAll: vi.fn().mockReturnThis(), orderBy: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(),
    executeTakeFirst: vi.fn().mockResolvedValue({ id: 'open-frame', event_payload: { tool_name: tool, phase, status } }),
  }
  return { ...scope, db: query as never }
}

const heartbeat = { ...trace('chat_runtime_heartbeat'), toolName: 'chat_runtime_heartbeat',
  presentationScope: 'debug', phase: 'started', status: 'running' } as const
const delivered = { ...heartbeat, toolName: 'chat_reply_delivered', presentationScope: 'primary',
  phase: 'completed', status: 'complete' } as const

let release: (() => void) | undefined
afterEach(() => {
  release?.()
  release = undefined
  vi.restoreAllMocks()
  write.mockReset()
})

describe('stored chat progress after delivery', () => {
  it('drains a delayed heartbeat before the committed event and ignores late ticks and repeated closure', async () => {
    const stop = vi.fn()
    release = trackChatRunProgress(scope, stop)
    let settle!: () => void
    write.mockImplementationOnce(() => new Promise<void>(resolve => { settle = resolve }))
    const pending = emitChatWorkingStateEvent(heartbeat)
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce())
    const end = emitChatWorkingStateEvent(delivered)
    await emitChatWorkingStateEvent(heartbeat)
    expect(stop).toHaveBeenCalledOnce()
    expect(write).toHaveBeenCalledOnce()
    settle()
    await Promise.all([pending, end, finishChatProgress(delivered)])
    await emitChatWorkingStateEvent(delivered)
    expect(write.mock.calls.map(([input]) => input.events[0]?.status)).toEqual(['running', 'complete'])
  })

  it.each(['workplanner_runtime', 'chat_runtime_heartbeat'])('closes a persisted %s on re-entry once', async tool => {
    release = trackChatRunProgress(scope, vi.fn())
    const input = trace(tool)
    await finishChatProgress(input)
    await finishChatProgress(input)
    expect(write).toHaveBeenCalledOnce()
    expect(write.mock.calls[0]?.[0].events[0]).toMatchObject({
      runId: scope.runId, toolName: 'chat_reply_delivered', progressKey: 'close:open-frame', phase: 'completed', status: 'complete',
    })
  })

  it('reuses an existing terminal event after restart and suppresses a late heartbeat', async () => {
    release = trackChatRunProgress(scope, vi.fn())
    await finishChatProgress(trace('chat_reply_delivered', 'completed', 'complete'))
    await emitChatWorkingStateEvent(heartbeat)
    expect(write).not.toHaveBeenCalled()
  })

  it('leaves cancellation alone and never infers delivery from cleanup', async () => {
    const stop = vi.fn()
    release = trackChatRunProgress(scope, stop)
    await emitChatWorkingStateEvent({ ...delivered, toolName: 'chat_user_cancelled' })
    release()
    expect(stop).not.toHaveBeenCalled()
    expect(write.mock.calls.map(([input]) => input.events[0]?.toolName)).toEqual(['chat_user_cancelled'])
  })

  it('keeps a delivered answer when the progress write fails', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    write.mockRejectedValueOnce(new Error('progress unavailable'))
    await expect(emitChatWorkingStateEvent(delivered)).resolves.toBeUndefined()
    expect(warning).toHaveBeenCalledWith('chat_terminal_progress_failed', expect.anything())
  })
})
