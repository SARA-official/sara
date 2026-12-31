import { authFetch } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'
import type { WelcomeTurn } from './model'

export async function welcomeCore(path: string, signal: AbortSignal, method = 'GET', body?: unknown) {
  const response = await authFetch(`${getApiBaseUrl()}${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
    cache: 'no-store',
  })
  return response
}

export async function welcomePayload<T>(response: Response): Promise<T> {
  const payload = await response.json().catch(() => undefined)
  if (!response.ok || payload === undefined) {
    throw Object.assign(new Error(payload?.error?.code ?? payload?.code ?? 'WELCOME_STATE_UNAVAILABLE'), { reason: payload?.reason })
  }
  return payload as T
}

function messagePath(threadId: string) {
  return `/api/chat/threads/${encodeURIComponent(threadId)}/messages`
}

export async function readWelcomeTurns(threadId: string, signal: AbortSignal): Promise<WelcomeTurn[]> {
  const pages: WelcomeTurn[][] = []
  const cursors = new Set<string>()
  let before: string | null = null
  for (;;) {
    const response = await welcomeCore(
      before ? `${messagePath(threadId)}?${new URLSearchParams({ before })}` : messagePath(threadId),
      signal,
    )
    const rows = await welcomePayload<Array<{ id: string; role: string; content?: string }>>(response)
    pages.unshift(rows.flatMap(row =>
      (row.role === 'assistant' || row.role === 'user') && row.content
        ? [{ id: row.id, role: row.role, content: row.content }] : []
    ))
    if (response.headers.get('x-chat-has-older') !== 'true') break
    before = response.headers.get('x-chat-older-cursor')
    if (!before || cursors.has(before)) throw new Error('WELCOME_TRANSCRIPT_UNAVAILABLE')
    cursors.add(before)
  }
  return pages.flat()
}

export async function sendWelcomeTurn(
  threadId: string,
  message: Record<string, unknown> & { idempotency_key: string },
  signal: AbortSignal,
) {
  const { idempotency_key: requestKey, ...body } = message
  const admitted = await authFetch(`${getApiBaseUrl()}${messagePath(threadId)}`, {
    method: 'POST',
    headers: { 'idempotency-key': requestKey, 'x-client-route': '/welcome' },
    body: JSON.stringify(body),
    signal,
  })
  const { id } = await welcomePayload<{ id: string }>(admitted)
  await streamWelcomeTurn(threadId, id, signal, requestKey)
}

export async function streamWelcomeTurn(threadId: string, messageId: string, signal: AbortSignal, requestKey?: string) {
  const { streamChatCompletion } = await import('@/lib/chat-queries')

  await new Promise<void>((resolve, reject) => {
    let dispose: (() => void) | undefined
    let finished = false
    function settle(error?: Error) {
      if (finished) return
      finished = true
      signal.removeEventListener('abort', abort)
      dispose?.()
      if (error) reject(error)
      else resolve()
    }
    function abort() {
      settle(new DOMException('The operation was aborted.', 'AbortError'))
    }
    if (signal.aborted) {
      abort()
      return
    }
    signal.addEventListener('abort', abort, { once: true })
    void streamChatCompletion({
      threadId,
      message_id: messageId,
      message_request_key: requestKey,
      resume_active_run: true,
      client_route: '/welcome',
      context_type: 'none',
      messages: [],
      abortSignal: signal,
      onContent: () => undefined,
      onError: (message, detail) => {
        if (detail?.code === 'CHAT_RESUME_NOT_AVAILABLE') settle()
        else settle(new Error(detail?.code ?? message))
      },
      onDone: () => settle(),
    }).then(cleanup => {
      dispose = cleanup
      if (finished) cleanup()
    }, error => settle(error instanceof Error ? error : new Error('WELCOME_STATE_UNAVAILABLE')))
  })
}
