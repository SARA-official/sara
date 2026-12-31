import { afterEach, describe, expect, it, vi } from 'vitest'
import { createChatStreamSession } from '../stream-session'

vi.mock('@/lib/auth-utils', () => ({ getAuthHeaders: async () => ({}) }))
vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'http://core.test', getSupabaseUrl: () => 'http://supabase.test' }))
vi.mock('@/lib/supabase/client', () => ({ supabase: () => ({ auth: {} }) }))

const user = '3de90da0-6c66-46c9-8087-ed16859d11e2'
const scope = { tenant_id: 'tenant', thread_id: 'thread', chat_turn_id: 'turn', user_message_id: user }
const request = { threadId: 'thread', message_request_key: 'submit-key-1', messages: [] }
const sse = (event: string, value: unknown) => `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`
const accepted = sse('turn_accepted', { ...scope, message_request_key: request.message_request_key })
const handoff = sse('working_state', {
  ...scope, session_id: 'session', run_id: 'run', tool_name: 'chat_background_handoff',
  label: 'Continuing in background', phase: 'started', status: 'running', step_index: 0,
  created_at: '2026-12-23T18:00:00Z',
})
const done = sse('done', {})
const answer = { id: 'answer', thread_id: 'thread', chat_turn_id: 'turn', chat_turn_user_message_id: user,
  role: 'assistant', semantic_type: 'plain', content: 'One complete answer.' }
const persisted = sse('persisted_message', { ...scope, terminal: true, message: answer })
function response(body: string) {
  const part = new TextEncoder().encode(body)
  return { ok: true, status: 200, body: new ReadableStream({ start(c) { c.enqueue(part); c.close() } }) }
}
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('committed chat through the SSE transport and web session', () => {
  it.each(['handoff', 'notice failed', 'socket EOF'])('reattaches the same accepted turn after %s with no draft', async mode => {
    vi.useFakeTimers()
    const first = accepted + (mode === 'handoff' ? handoff : '') + (mode === 'socket EOF' ? '' : done)
    const fetch = vi.fn().mockResolvedValueOnce(response(first)).mockResolvedValueOnce(response(persisted + done))
    vi.stubGlobal('fetch', fetch)
    const onPersistedRow = vi.fn()
    const session = createChatStreamSession({ delay: async () => undefined })
    const completed: unknown[] = []
    const drafts: string[] = []
    session.subscribe(state => {
      if (state.phase === 'completed') completed.push(state.persistedMessage?.id)
      if (state.draft) drafts.push(state.draft)
    })
    const result = session.start({ ...request, onPersistedRow })
    await vi.runAllTimersAsync()
    await result
    expect(fetch).toHaveBeenCalledTimes(2)
    const resumed = fetch.mock.calls[1]![1] as RequestInit
    expect(new Headers(resumed.headers).get('X-Chat-Stream-Resume')).toBe('1')
    expect(JSON.parse(String(resumed.body))).toMatchObject({ thread_id: 'thread', message_id: user })
    expect(JSON.parse(String(resumed.body))).not.toHaveProperty('message_request_key')
    expect(completed).toEqual(['answer'])
    expect(drafts).toEqual([])
    expect(onPersistedRow).toHaveBeenCalledOnce()
    expect(session.getState()).toMatchObject({ phase: 'completed', persistedMessage: answer })
    expect(await session.resume()).toBe('refused_completed')
  })

  it.each(['no_reply', 'cancelled'])('stops cleanly on the explicit %s terminal outcome', async outcome => {
    const fetch = vi.fn().mockResolvedValueOnce(response(accepted + sse('done', { outcome })))
    vi.stubGlobal('fetch', fetch)
    const session = createChatStreamSession({ delay: async () => undefined })
    await session.start(request)
    expect(fetch).toHaveBeenCalledOnce()
    expect(session.getState()).toMatchObject({
      phase: outcome === 'no_reply' ? 'completed' : 'cancelled', persistedMessage: null, error: null,
    })
  })
})
