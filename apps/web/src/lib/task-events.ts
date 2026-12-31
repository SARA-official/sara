'use client'

import { getApiBaseUrl } from './api-config'
import { getAuthHeaders } from './auth-utils'

export type TaskRealtimeEvent = {
  tenantId: string
  taskId: string
  kind: string
  source?: string
  payload?: Record<string, unknown>
  createdAt: string
}

type SubscribeTaskEventsOptions = {
  taskId?: string
  onEvent: (event: TaskRealtimeEvent) => void
  onError?: (message: string) => void
  pauseWhenHidden?: boolean
}

export function subscribeToTaskEvents(options: SubscribeTaskEventsOptions): () => void {
  let cancelled = false
  let failures = 0
  let controller: AbortController | null = null
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let wake: (() => void) | null = null
  const pauseWhenHidden = options.pauseWhenHidden !== false && typeof document !== 'undefined'
  const hidden = () => pauseWhenHidden && document.visibilityState === 'hidden'

  // Both the retry timer and the hidden-tab wait can be ended by visibility or unsubscribe.
  const wait = (milliseconds?: number) => new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = () => {
      if (timer !== undefined) clearTimeout(timer)
      if (wake === finish) wake = null
      resolve()
    }
    wake = finish
    if (milliseconds !== undefined) timer = setTimeout(finish, milliseconds)
  })
  const interrupt = () => {
    controller?.abort()
    void activeReader?.cancel().catch(() => {})
    wake?.()
  }
  const visibilityChanged = () => {
    if (hidden()) interrupt()
    else wake?.()
  }
  if (pauseWhenHidden) document.addEventListener('visibilitychange', visibilityChanged)

  const connect = async () => {
    while (!cancelled) {
      if (hidden()) {
        await wait()
        continue
      }
      const attempt = new AbortController()
      controller = attempt
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
      let receivedLine = false

      try {
        const headers = await getAuthHeaders()
        if (cancelled || attempt.signal.aborted || hidden()) continue
        const url = new URL(`${getApiBaseUrl()}/api/tasks/events`)
        if (options.taskId) url.searchParams.set('task_id', options.taskId)

        const response = await fetch(url.toString(), {
          method: 'GET',
          headers,
          cache: 'no-store',
          signal: attempt.signal,
        })
        reader = response.body?.getReader() ?? null
        activeReader = reader
        if (cancelled || attempt.signal.aborted || hidden()) continue
        if (!response.ok) {
          throw new Error(`Task event stream failed: ${response.statusText || response.status}`)
        }
        if (!reader) throw new Error('Task event stream returned no body')

        const decoder = new TextDecoder()
        let buffer = ''
        let currentEvent = ''
        while (!cancelled && !attempt.signal.aborted && !hidden()) {
          const { done, value } = await reader.read()
          if (cancelled || attempt.signal.aborted || hidden() || done) break
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() || ''
          for (const rawLine of lines) {
            if (cancelled || attempt.signal.aborted || hidden()) break
            // A complete line, including a comment heartbeat, proves a healthy read.
            receivedLine = true
            failures = 0
            const line = rawLine.trimEnd()
            if (!line || line.startsWith(':')) continue
            if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim()
              continue
            }
            if (!line.startsWith('data:')) continue

            const payload = line.slice(5).trim()
            try {
              const parsed = JSON.parse(payload) as unknown
              if (currentEvent === 'task_event') options.onEvent(parsed as TaskRealtimeEvent)
            } catch (error) {
              options.onError?.(
                error instanceof Error ? error.message : 'Failed to parse task event payload'
              )
            }
          }
        }
      } catch (error) {
        if (!cancelled && !attempt.signal.aborted && !hidden()) {
          options.onError?.(error instanceof Error ? error.message : 'Task event stream error')
        }
      } finally {
        try {
          await reader?.cancel()
        } catch {
          // Cancelling a closed or aborted stream needs no user feedback.
        }
        if (activeReader === reader) activeReader = null
        if (controller === attempt) controller = null
      }

      if (cancelled) break
      if (attempt.signal.aborted || hidden()) continue
      const delay = Math.min(30_000, 1000 * 2 ** failures) * (0.7 + Math.random() * 0.6)
      if (!receivedLine) failures = Math.min(failures + 1, 5)
      await wait(delay)
    }
  }

  void connect()

  return () => {
    cancelled = true
    if (pauseWhenHidden) document.removeEventListener('visibilitychange', visibilityChanged)
    interrupt()
  }
}
