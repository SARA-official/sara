import { afterEach, describe, expect, it, vi } from 'vitest'

import { loadCode } from './load-code'

describe('loadCode', () => {
  afterEach(() => vi.useRealTimers())

  it('tries again after a lost file and gives up in the end', async () => {
    vi.useFakeTimers()
    const once = vi.fn().mockRejectedValueOnce(new Error('lost')).mockResolvedValue('code')
    const loaded = loadCode(once)
    await vi.runAllTimersAsync()
    await expect(loaded).resolves.toBe('code')

    const gone = vi.fn().mockRejectedValue(new Error('gone'))
    const failed = expect(loadCode(gone)).rejects.toThrow('gone')
    await vi.runAllTimersAsync()
    await failed
    expect(gone).toHaveBeenCalledTimes(5)
  })
})
