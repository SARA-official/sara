/**
 * One focused claim: the send payload carries `asset_ids` for files picked from the DAM, and omits
 * the field entirely when nothing was picked — the same convention `upload_draft_ids` already
 * follows, so Core sees no empty list it has to interpret.
 *
 * Harness style copied from `use-chat-send.session-fetch.test.tsx`: the real `useChatSend` hook,
 * the real `useCreateMessage` transport, and a `fetch` stand-in that records the request bodies.
 */
import { createElement } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const getSession = vi.hoisted(() => vi.fn())
const refreshSession = vi.hoisted(() => vi.fn())

vi.mock('@/lib/supabase/client', () => ({
  supabase: () => ({ auth: { getSession, refreshSession } }),
}))

vi.mock('@/lib/locale-cookie', () => ({
  readLocaleCookie: () => null,
  resolveClientTimezone: () => 'Europe/Vienna',
}))

vi.mock('@/lib/api-config', () => ({
  getApiBaseUrl: () => 'http://core.test',
  getSupabaseUrl: () => 'http://supabase.test',
}))

import { chatQueryKeys } from '@/lib/chat-queries'

import { useChatSend } from '../use-chat-send'
import { createChatStreamSession } from '../stream-session'

const THREAD_ID = 'thread-1'

interface RecordedMessage {
  url: string
  body: Record<string, unknown>
}

function streamFromText(text: string) {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text))
      controller.close()
    },
  })
}

function doneStreamBody(messageId: string) {
  return streamFromText(
    [
      'event: connected',
      `data: ${JSON.stringify({ thread_id: THREAD_ID })}`,
      '',
      'event: persisted_message',
      `data: ${JSON.stringify({ message: { id: messageId, thread_id: THREAD_ID, role: 'assistant', content: 'ok', created_at: new Date().toISOString() } })}`,
      '',
      'event: done',
      'data: {}',
      '',
    ].join('\n')
  )
}

/** Records the body of every message persistence and answers it, plus the stream it opens. */
function makeFetchMock(recorded: RecordedMessage[]) {
  let messageCount = 0
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'

    if (method === 'POST' && /\/messages(\?|$)/.test(url)) {
      messageCount += 1
      const id = `message-${messageCount}`
      recorded.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> })
      return new Response(
        JSON.stringify({
          id,
          thread_id: THREAD_ID,
          role: 'user',
          content: 'Hello',
          created_at: new Date().toISOString(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    if (method === 'POST' && /\/api\/chat\/stream$/.test(url)) {
      return { ok: true, status: 200, body: doneStreamBody('assistant-1') }
    }
    return new Response(JSON.stringify({ id: THREAD_ID, title: 'Hello' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  })
}

beforeEach(() => {
  vi.restoreAllMocks()
  getSession.mockResolvedValue({
    data: { session: { access_token: 'test-token', user: { id: 'user-1' } } },
    error: null,
  })
  refreshSession.mockResolvedValue({
    data: { session: { access_token: 'refreshed-token', user: { id: 'user-1' } } },
    error: null,
  })
})

async function renderSend(overrides: Record<string, unknown> = {}) {
  const queryClient = new QueryClient()
  queryClient.setQueryData(chatQueryKeys.currentTenant, 'tenant-1')
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children)
  const recorded: RecordedMessage[] = []
  vi.stubGlobal('fetch', makeFetchMock(recorded))

  const session = createChatStreamSession()
  const { result } = renderHook(
    () =>
      useChatSend({
        threadId: THREAD_ID,
        tenantScopeId: 'tenant-1',
        session,
        history: [],
        enginePresetKey: null,
        isOffline: false,
        isTurnInFlight: false,
        persistedMessage: null,
        streamThreadId: null,
        streamPhase: 'idle',
        onThreadCreated: vi.fn(),
        onProvisionalThreadDeleted: vi.fn(), stopSentMessage: vi.fn(async () => false),
        onSendFailed: vi.fn(),
        ...overrides,
      }),
    { wrapper }
  )
  return { result, recorded, session }
}

describe('asset_ids on the send payload', () => {
  it('returns a refused file-only pick to the draft together with the text', async () => {
    const onUploadsReturned = vi.fn()
    const onSendFailed = vi.fn()
    const { result } = await renderSend({ onUploadsReturned, onSendFailed })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: { code: 'CHAT_ASSET_REFERENCE_NO_AI_USAGE', message: 'refused', retryable: false } }),
      { status: 403, headers: { 'Content-Type': 'application/json' } }
    )))

    act(() => {
      result.current.send('Look at this', [], ['asset-a'])
    })

    await waitFor(() => expect(onSendFailed).toHaveBeenCalled())
    expect(onUploadsReturned).toHaveBeenCalledWith([], THREAD_ID, 'tenant-1')
  })

  it('carries the picked DAM asset ids', async () => {
    const { result, recorded, session } = await renderSend()

    act(() => {
      result.current.send('Please summarise', [], ['asset-a', 'asset-b'])
    })

    await waitFor(() => expect(recorded).toHaveLength(1))
    expect(recorded[0]?.body.asset_ids).toEqual(['asset-a', 'asset-b'])
    /* A pick alone is not an upload: no draft list appears beside it. */
    expect(recorded[0]?.body).not.toHaveProperty('upload_draft_ids')
    await waitFor(() => expect(session.getState().phase).toBe('completed'))
  })

  it('omits asset_ids when nothing was picked', async () => {
    const { result, recorded } = await renderSend()

    act(() => {
      result.current.send('Just words')
    })

    await waitFor(() => expect(recorded).toHaveLength(1))
    expect(recorded[0]?.body).not.toHaveProperty('asset_ids')
    expect(recorded[0]?.body).not.toHaveProperty('upload_draft_ids')
  })

  it('omits asset_ids for an empty pick list, and still sends a file-only turn', async () => {
    const { result, recorded } = await renderSend()

    act(() => {
      expect(result.current.send('', [], [])).toBe('empty')
    })
    expect(recorded).toHaveLength(0)

    act(() => {
      /* No text at all: the picked file alone is the turn. */
      expect(result.current.send('', [], ['asset-c'])).toBe('sent')
    })

    await waitFor(() => expect(recorded).toHaveLength(1))
    expect(recorded[0]?.body.asset_ids).toEqual(['asset-c'])
    expect(recorded[0]?.body.content).toBe('')
  })
})

it('retries the question through one normal message request with turn-only model/thinking/effort', async () => {
  const { result, recorded, session } = await renderSend()
  const resume = vi.spyOn(session, 'resume')
  act(() => { result.current.send('Die ursprüngliche Frage', [], [], undefined,
    { model: 'deepseek-flash', thinking: 'on', effort: 'max' }) })
  await waitFor(() => expect(recorded).toHaveLength(1))
  expect(recorded[0]?.body).toMatchObject({ content: 'Die ursprüngliche Frage', model: 'deepseek-flash',
    thinking: 'on', effort: 'max', preserve_thread_settings: true })
  expect(recorded[0]?.body).not.toHaveProperty('engine_preset')
  expect(resume).not.toHaveBeenCalled()
})
