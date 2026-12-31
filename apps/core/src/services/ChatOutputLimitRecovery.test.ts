import { describe, expect, it, vi } from 'vitest'
import { recoverChatOutputLimit } from './ChatOutputLimitRecovery'

describe('one maximum-output retry', () => {
  it('discards cut text and native arguments, then returns only the complete replay', async () => {
    const cut = { content: 'cut', toolCalls: [{ arguments: { partial: true } }], stopReason: 'length' }
    const complete = { content: 'complete', toolCalls: [], stopReason: 'stop' }
    const dispatch = vi.fn().mockResolvedValueOnce(cut).mockResolvedValueOnce(complete)
    const fence = vi.fn(async () => undefined)
    expect(await recoverChatOutputLimit({ dispatch, maximumFor: () => 131072, beforeRetry: fence })).toBe(complete)
    expect(dispatch.mock.calls).toEqual([[], [131072]])
    expect(fence).toHaveBeenCalledOnce()
  })

  it('does not retry a complete result or a transport failure', async () => {
    const result = { content: 'done', stopReason: 'tool_calls' }
    const dispatch = vi.fn(async () => result)
    expect(await recoverChatOutputLimit({ dispatch, maximumFor: () => 1 })).toBe(result)
    expect(dispatch).toHaveBeenCalledOnce()
    const failed = vi.fn(async () => { throw new Error('provider unavailable') })
    await expect(recoverChatOutputLimit({ dispatch: failed, maximumFor: () => 131072 })).rejects.toThrow('provider unavailable')
    expect(failed).toHaveBeenCalledOnce()
  })

  it('fails without exposing a second cut answer and never makes a third attempt', async () => {
    const dispatch = vi.fn(async () => ({ content: 'private partial text', outputLimitReached: { limitTokens: 131072 } }))
    await expect(recoverChatOutputLimit({ dispatch, maximumFor: () => 131072 })).rejects.toMatchObject({ code: 'CHAT_OUTPUT_LIMIT_EXHAUSTED' })
    expect(dispatch).toHaveBeenCalledTimes(2)
  })

  it('never invents an undocumented maximum or bypasses a source/cancellation fence', async () => {
    const dispatch = vi.fn(async () => ({ stopReason: 'max_tokens' }))
    await expect(recoverChatOutputLimit({ dispatch, maximumFor: () => null })).rejects.toMatchObject({ code: 'CHAT_OUTPUT_LIMIT_MAXIMUM_UNAVAILABLE' })
    expect(dispatch).toHaveBeenCalledOnce()
    const fence = vi.fn(async () => { throw new Error('cancelled') })
    dispatch.mockClear()
    await expect(recoverChatOutputLimit({ dispatch, maximumFor: () => 131072, beforeRetry: fence })).rejects.toThrow('cancelled')
    expect(dispatch).toHaveBeenCalledOnce()
  })
})
