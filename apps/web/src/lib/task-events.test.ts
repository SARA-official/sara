import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { authHeaders } = vi.hoisted(() => ({ authHeaders: vi.fn() }))
vi.mock('./auth-utils', () => ({ getAuthHeaders: authHeaders }))
vi.mock('./api-config', () => ({ getApiBaseUrl: () => 'https://demo.example.invalid' }))

import { subscribeToTaskEvents } from './task-events'

const encode = (text: string) => new TextEncoder().encode(text)
const streamResponse = (text = '', open = false, onCancel = () => {}) => new Response(
  new ReadableStream<Uint8Array>({
    start(controller) {
      if (text) controller.enqueue(encode(text))
      if (!open) controller.close()
    },
    cancel: onCancel,
  }),
  { headers: { 'Content-Type': 'text/event-stream' } }
)

describe('task-event stream reconnect lifecycle', () => {
  let visibility: DocumentVisibilityState
  let fetchMock: ReturnType<typeof vi.fn>
  let stops: Array<() => void>
  const flush = () => vi.advanceTimersByTimeAsync(0)
  const visible = (value: DocumentVisibilityState) => {
    visibility = value
    document.dispatchEvent(new Event('visibilitychange'))
  }
  const subscribe = (options: Parameters<typeof subscribeToTaskEvents>[0] = { onEvent: vi.fn() }) => {
    const stop = subscribeToTaskEvents(options)
    stops.push(stop)
    return stop
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    visibility = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
    authHeaders.mockReset().mockResolvedValue({ Authorization: 'Bearer TEST' })
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    stops = []
  })
  afterEach(async () => {
    for (const stop of stops) stop()
    await flush()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it.each([0, 0.5, 1])('backs off six failures with jitter input %s and caps the base at30s', async random => {
    vi.mocked(Math.random).mockReturnValue(random)
    const opened: number[] = []
    fetchMock.mockImplementation(async () => {
      opened.push(Date.now())
      throw new Error('TEST offline')
    })
    subscribe()
    await flush()
    const jitter = 0.7 + random * 0.6
    for (const base of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
      const count = opened.length
      const delay = Math.floor(base * jitter)
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(opened).toHaveLength(count)
      await vi.advanceTimersByTimeAsync(1)
      expect(opened).toHaveLength(count + 1)
      expect(opened.at(-1)! - opened.at(-2)!).toBe(delay)
      expect(delay).toBeGreaterThanOrEqual(700)
    }
  })

  it('waits the first jittered second after a clean end without a line', async () => {
    fetchMock.mockImplementation(async () => streamResponse())
    subscribe()
    await flush()
    expect(fetchMock).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(999)
    expect(fetchMock).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('resets the retry base after a complete comment heartbeat', async () => {
    fetchMock.mockRejectedValue(new Error('TEST offline'))
      .mockRejectedValueOnce(new Error('TEST offline'))
      .mockRejectedValueOnce(new Error('TEST offline'))
      .mockRejectedValueOnce(new Error('TEST offline'))
      .mockResolvedValueOnce(streamResponse(': heartbeat\n'))
    subscribe()
    await flush()
    await vi.advanceTimersByTimeAsync(7000)
    expect(fetchMock).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(999)
    expect(fetchMock).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it('does not reset the failure count for an incomplete line', async () => {
    fetchMock.mockRejectedValue(new Error('TEST offline'))
      .mockRejectedValueOnce(new Error('TEST offline'))
      .mockRejectedValueOnce(new Error('TEST offline'))
      .mockResolvedValueOnce(streamResponse(': incomplete'))
    subscribe()
    await flush()
    await vi.advanceTimersByTimeAsync(3000)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(3999)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('starts no auth, request or retry while initially hidden, then opens once on visible', async () => {
    visibility = 'hidden'
    fetchMock.mockImplementation(async () => streamResponse('', true))
    subscribe()
    await vi.advanceTimersByTimeAsync(5000)
    expect(authHeaders).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
    visible('visible')
    await flush()
    expect(fetchMock).toHaveBeenCalledOnce()
    visible('visible')
    await flush()
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('aborts a hidden stream silently and rapidly hide/show never overlaps connections', async () => {
    const onError = vi.fn()
    let active = 0, maximum = 0
    fetchMock.mockImplementation(async () => {
      active++
      maximum = Math.max(maximum, active)
      return streamResponse('', true, () => { active-- })
    })
    subscribe({ onEvent: vi.fn(), onError })
    await flush()
    const firstSignal = fetchMock.mock.calls[0][1].signal as AbortSignal
    expect(active).toBe(1)
    visible('hidden')
    expect(firstSignal.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(5000)
    expect(active).toBe(0)
    expect(fetchMock).toHaveBeenCalledOnce()
    for (let index = 0; index < 3; index++) {
      visible('visible')
      await flush()
      expect(active).toBe(1)
      visible('hidden')
      visible('visible')
      await flush()
      expect(active).toBe(1)
      visible('hidden')
      await flush()
    }
    expect(maximum).toBe(1)
    expect(onError).not.toHaveBeenCalled()
  })

  it('ends a pending retry when hidden and resumes once without waiting for the old timer', async () => {
    fetchMock.mockRejectedValueOnce(new Error('TEST offline'))
      .mockImplementation(async () => streamResponse('', true))
    subscribe()
    await flush()
    expect(vi.getTimerCount()).toBe(1)
    visible('hidden')
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    visible('visible')
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('discards auth resolved after hide/show and never fetches with an aborted attempt', async () => {
    let finish!: (value: Record<string, string>) => void
    authHeaders.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    fetchMock.mockImplementation(async () => streamResponse('', true))
    subscribe()
    visible('hidden')
    visible('visible')
    finish({ Authorization: 'Bearer OLD TEST' })
    await flush()
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock.mock.calls[0][1].headers).toEqual({ Authorization: 'Bearer TEST' })
    expect((fetchMock.mock.calls[0][1].signal as AbortSignal).aborted).toBe(false)
  })

  it('preserves the task_id stream and task_event callback', async () => {
    const event = { tenantId: 'TEST tenant', taskId: 'TEST task', kind: 'changed', createdAt: '2026-11-11T00:00:00Z' }
    const onEvent = vi.fn()
    fetchMock.mockResolvedValue(streamResponse(`: heartbeat\nevent: task_event\ndata: ${JSON.stringify(event)}\n\n`, true))
    subscribe({ taskId: 'TEST task', onEvent })
    await flush()
    expect(new URL(fetchMock.mock.calls[0][0]).searchParams.get('task_id')).toBe('TEST task')
    expect(onEvent).toHaveBeenCalledOnce()
    expect(onEvent).toHaveBeenCalledWith(event)
  })

  it('supports the explicit visibility opt-out without another subscribe path', async () => {
    visibility = 'hidden'
    fetchMock.mockImplementation(async () => streamResponse('', true))
    subscribe({ pauseWhenHidden: false, onEvent: vi.fn() })
    await flush()
    expect(fetchMock).toHaveBeenCalledOnce()
    visible('visible')
    await flush()
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('unsubscribe clears the retry and its visibility listener', async () => {
    fetchMock.mockRejectedValue(new Error('TEST offline'))
    const stop = subscribe()
    await flush()
    stop()
    expect(vi.getTimerCount()).toBe(0)
    visible('hidden')
    visible('visible')
    await vi.advanceTimersByTimeAsync(100000)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('unsubscribe closes an active reader and never reconnects', async () => {
    const cancelled = vi.fn()
    fetchMock.mockImplementation(async () => streamResponse('', true, cancelled))
    const stop = subscribe()
    await flush()
    const signal = fetchMock.mock.calls[0][1].signal as AbortSignal
    stop()
    await flush()
    expect(signal.aborted).toBe(true)
    expect(cancelled).toHaveBeenCalledOnce()
    visible('hidden')
    visible('visible')
    await vi.advanceTimersByTimeAsync(100000)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('unsubscribe during auth prevents a late fetch', async () => {
    let finish!: (value: Record<string, string>) => void
    authHeaders.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const stop = subscribe()
    stop()
    finish({ Authorization: 'Bearer TEST' })
    await flush()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})
