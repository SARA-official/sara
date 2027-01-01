/**
 * Stop before Core has confirmed the message.
 *
 * The real hook, stream session and transport run against a small Core whose confirmation is held back
 * on purpose. It stores a message under its Idempotency-Key and stops by that key, as Core does.
 */
import { createElement } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const getSession = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/client', () => ({ supabase: () => ({ auth: { getSession, refreshSession: getSession } }) }))
vi.mock('@/lib/locale-cookie', () => ({ readLocaleCookie: () => null, resolveClientTimezone: () => 'Europe/Vienna' }))
vi.mock('@/lib/api-config', () => ({
  getApiBaseUrl: () => 'http://core.test', getSupabaseUrl: () => 'http://supabase.test',
}))

import { stopSentChatMessage } from '@/lib/chat-queries'
import { createChatStreamSession } from './stream-session'
import { useChatSend } from './use-chat-send'

const THREAD = 'c75c085a-e369-4710-a618-9f4aecfde070'
type Turn = { key: string; content: string; status: 'running' | 'cancelled' }

/** `hold` keeps the answer to a message request back; the test decides when and how it ends. */
function fakeCore() {
  const turns: Turn[] = []
  const log: string[] = []
  const held: { arrive: () => void; answer: () => void; lose: () => void }[] = []
  const core = { turns, log, held, hold: true, cancelReachable: true, cancelBodies: [] as unknown[] }
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (url.includes('/messages?')) {
      const key = new Headers(init?.headers).get('Idempotency-Key')!
      log.push(`post ${body.content}`)
      const arrive = () => {
        if (!turns.some(turn => turn.key === key)) turns.push({ key, content: body.content, status: 'running' })
      }
      const saved = () => {
        arrive()
        const nth = turns.findIndex(turn => turn.key === key) + 1
        return Response.json({ id: `00000000-0000-4000-8000-00000000000${nth}`, thread_id: THREAD, role: 'user',
          content: body.content, created_at: new Date().toISOString() }, { status: 201 })
      }
      if (!core.hold) return Promise.resolve(saved())
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
        held.push({ arrive, answer: () => resolve(saved()), lose: () => reject(new TypeError('Failed to fetch')) })
      })
    }
    if (url.endsWith('/cancel-active')) {
      log.push('stop')
      core.cancelBodies.push(body)
      if (!core.cancelReachable) return Promise.reject(new TypeError('Failed to fetch'))
      const turn = turns.find(candidate => candidate.key === body.message_request_key)
      const cancelled = turn?.status === 'running'
      if (turn) turn.status = 'cancelled'
      return Promise.resolve(Response.json({ ok: true, cancelled, message_accepted: Boolean(turn) }))
    }
    if (url.endsWith('/api/chat/stream')) {
      // An open answer: it ends only when the browser closes it.
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`event: connected\ndata: {"thread_id":"${THREAD}"}\n\n`))
          init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason))
        },
      })))
    }
    return Promise.resolve(Response.json({}))
  }))
  return core
}

function open() {
  const client = new QueryClient()
  const session = createChatStreamSession()
  const onSendFailed = vi.fn()
  const onSendAccepted = vi.fn()
  const view = renderHook(() => useChatSend({
    threadId: THREAD, tenantScopeId: 'tenant-1', session, history: [], enginePresetKey: null,
    isOffline: false, isTurnInFlight: false, persistedMessage: null, streamThreadId: null, streamPhase: 'idle',
    onThreadCreated: vi.fn(), onProvisionalThreadDeleted: vi.fn(), onDraftWithdrawn: vi.fn(),
    onSendFailed, onSendAccepted,
    stopSentMessage: async (threadId, key) => {
      const outcome = await stopSentChatMessage(threadId, key)
      if (outcome.cancelled) session.cancel()
      return outcome.message_accepted
    },
  }), { wrapper: ({ children }: { children: React.ReactNode }) =>
    createElement(QueryClientProvider, { client }, children) })
  return { ...view, session, onSendFailed, onSendAccepted }
}

async function sendAndStop(core: ReturnType<typeof fakeCore>, chat: ReturnType<typeof open>) {
  act(() => { chat.result.current.send('old') })
  await waitFor(() => expect(core.held).toHaveLength(1))
  await waitFor(() => expect(chat.result.current.awaitingAcceptance).toBe(true))
  act(() => { chat.result.current.cancelUnconfirmedSend() })
}

beforeEach(() => {
  getSession.mockResolvedValue({
    data: { session: { access_token: 'test-token', user: { id: 'user-1' } } }, error: null,
  })
})
afterEach(() => vi.unstubAllGlobals())

it('gives the text back when the message never arrived, and does not send it again', async () => {
  const core = fakeCore()
  const chat = open()
  await sendAndStop(core, chat)
  await act(async () => { core.held[0].lose() })
  await waitFor(() => expect(chat.onSendFailed).toHaveBeenCalledOnce())
  expect(chat.onSendFailed).toHaveBeenCalledWith('old', expect.objectContaining({ name: 'AbortError' }), THREAD, 'tenant-1')
  expect(chat.onSendAccepted).not.toHaveBeenCalled()
  expect(core.turns).toEqual([])
  expect(core.log).toEqual(['post old', 'stop'])
})

it('stops exactly this turn when the confirmation comes late, and keeps the text out of the field', async () => {
  const core = fakeCore()
  const chat = open()
  await sendAndStop(core, chat)
  expect(core.log).toEqual(['post old'])
  await act(async () => { core.held[0].answer() })
  await waitFor(() => expect(core.turns[0].status).toBe('cancelled'))
  await waitFor(() => expect(chat.session.getState().phase).toBe('cancelled'))
  expect(core.cancelBodies).toEqual([{ message_request_key: core.turns[0].key }])
  expect(chat.onSendAccepted).toHaveBeenCalledOnce()
  expect(chat.onSendFailed).not.toHaveBeenCalled()
})

it('stops the turn when the message arrived but its confirmation was lost', async () => {
  const core = fakeCore()
  const chat = open()
  await sendAndStop(core, chat)
  core.held[0].arrive()
  await act(async () => { core.held[0].lose() })
  await waitFor(() => expect(core.turns[0].status).toBe('cancelled'))
  await waitFor(() => expect(chat.result.current.hasPendingSend).toBe(false))
  expect(chat.onSendFailed).not.toHaveBeenCalled()
  expect(core.log).toEqual(['post old', 'stop'])
})

it.each(['new', 'old'])('never stops the message "%s" sent right after the stop', async (next) => {
  const core = fakeCore()
  const chat = open()
  await sendAndStop(core, chat)
  act(() => { expect(chat.result.current.send(next)).toBe('queued') })
  core.hold = false
  await act(async () => { core.held[0].answer() })
  await waitFor(() => expect(core.turns).toHaveLength(2))
  expect(core.turns.map(({ content, status }) => [content, status])).toEqual([['old', 'cancelled'], [next, 'running']])
  expect(core.turns[1].key).not.toBe(core.turns[0].key)
  // The stop is answered before the next message leaves.
  expect(core.log).toEqual(['post old', 'stop', `post ${next}`])
  expect(chat.onSendFailed).not.toHaveBeenCalled()
})

it('gives the text back when Core cannot be asked either', async () => {
  const core = fakeCore()
  core.cancelReachable = false
  const chat = open()
  await sendAndStop(core, chat)
  await act(async () => { core.held[0].lose() })
  await waitFor(() => expect(chat.onSendFailed).toHaveBeenCalledOnce())
})

it('leaves an arrived turn running when the tab closes before the confirmation', async () => {
  const core = fakeCore()
  const chat = open()
  act(() => { chat.result.current.send('old') })
  await waitFor(() => expect(core.held).toHaveLength(1))
  core.held[0].arrive()
  chat.unmount()
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  expect(core.turns[0].status).toBe('running')
  expect(core.log).toEqual(['post old'])
})
