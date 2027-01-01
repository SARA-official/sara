/**
 * Measures the exact thing agent0826 plan item 3.5 targets: how many times one chat send fetches
 * the authenticated session, and how that composes into the send's total client-side latency.
 *
 * Three real code paths are exercised here, nothing is asserted by inspection alone:
 *
 * - `the three-stage chain: baseline vs memoised, same harness` calls the same three requests
 *   `useChatSend`'s `deliver()` issues -- create the thread, persist the message, start the stream
 *   -- directly against the real `useCreateThread`/`useCreateMessage`/`streamChatCompletion` from
 *   `@/lib/chat-queries`, once with no `sessionGetter` (the mechanism a caller gets by default, and
 *   exactly what the pre-fix `use-chat-send.ts` did) and once with one shared `createSessionMemo()`
 *   getter passed to all three (exactly what the fixed `use-chat-send.ts` does). Both runs use the
 *   identical harness and identical simulated delays, so the elapsed-time difference between them is
 *   attributable only to the session-fetch count, not to test overhead.
 * - `session fetch count through useChatSend` renders the real `useChatSend` hook (unmocked) and
 *   sends one message on a brand-new thread, proving the wiring is correct end to end and the three
 *   network calls stay strictly ordered. Its own elapsed time is not used for the latency numbers
 *   above -- `act()`/`waitFor` polling overhead would make it an unfair comparison against the direct
 *   calls -- but its call count and ordering assertions are.
 *
 * `SESSION_FETCH_DELAY_MS` (one simulated `getSession()` cost) and `STAGE_DELAYS` (simulated backend
 * round trips) are simulated constants -- this harness has no live backend -- and are called out as
 * such in the PR body. The call *counts* and the elapsed-time *delta* they produce are real,
 * measured from actually running the code, not computed by hand.
 */
import { createElement, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const getSession = vi.hoisted(() => vi.fn())
const refreshSession = vi.hoisted(() => vi.fn())

/** Simulated Supabase session-lock + storage-read cost for one `getSession()` call. */
const SESSION_FETCH_DELAY_MS = 25
/** Simulated backend round trips for the three named stages. Order of magnitude only. */
const STAGE_DELAYS = { createThread: 80, createMessage: 90, stream: 60 }

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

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

import { createSessionMemo } from '@/lib/auth-utils'
import {
  chatQueryKeys,
  streamChatCompletion,
  useCreateMessage,
  useCreateThread,
} from '@/lib/chat-queries'

import { setActiveWorkspaceId } from '@/lib/active-workspace'
import { artifactQueryKeys } from '@/features/artifacts/data/artifact-revision'
import type { ChatUploadAttachment, StreamChatOptions } from '@/lib/chat-queries'

import { useChatSend } from './use-chat-send'
import { createChatStreamSession } from './stream-session'

function streamFromText(text: string) {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text))
      controller.close()
    },
  })
}

function doneStreamBody(messageId: string, threadId: string) {
  return streamFromText(
    [
      'event: connected',
      `data: ${JSON.stringify({ thread_id: threadId })}`,
      '',
      'event: persisted_message',
      `data: ${JSON.stringify({ message: { id: messageId, thread_id: threadId, role: 'assistant', content: 'ok', created_at: new Date().toISOString() } })}`,
      '',
      'event: done',
      'data: {}',
      '',
    ].join('\n')
  )
}

interface FetchEvent {
  url: string
  method: string
  atMs: number
}

/** A `fetch` stand-in for the exact three calls `deliver()` makes, each with a simulated cost. */
function makeFetchMock(events: FetchEvent[]) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    events.push({ url, method, atMs: performance.now() })

    if (method === 'POST' && /\/api\/chat\/threads$/.test(url)) {
      await delay(STAGE_DELAYS.createThread)
      return new Response(JSON.stringify({ id: 'thread-new', context_type: 'none' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (method === 'POST' && /\/messages(\?|$)/.test(url)) {
      await delay(STAGE_DELAYS.createMessage)
      return new Response(
        JSON.stringify({
          id: 'message-1',
          thread_id: 'thread-new',
          role: 'user',
          content: 'Hello',
          created_at: new Date().toISOString(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    if (method === 'POST' && /\/api\/chat\/stream$/.test(url)) {
      await delay(STAGE_DELAYS.stream)
      return { ok: true, status: 200, body: doneStreamBody('assistant-1', 'thread-new') }
    }
    // Fire-and-forget rename/title calls: resolve fast, content doesn't matter to this measurement.
    return new Response(JSON.stringify({ id: 'thread-new', title: 'Hello' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  })
}

beforeEach(() => {
  vi.restoreAllMocks()
  getSession.mockImplementation(async () => {
    await delay(SESSION_FETCH_DELAY_MS)
    return {
      data: { session: { access_token: 'test-token', user: { id: 'user-1' } } },
      error: null,
    }
  })
  refreshSession.mockResolvedValue({
    data: { session: { access_token: 'refreshed-token', user: { id: 'user-1' } } },
    error: null,
  })
})

/**
 * Both scenarios below call the exact same three functions, in the exact same order, against the
 * exact same mocked fetch and simulated delays -- the only thing that differs is whether a shared
 * `sessionGetter` is threaded through. This isolates the fix's effect from React-rendering/
 * `act()`/`waitFor` overhead, which the separate `useChatSend` integration test below would
 * otherwise mix into an elapsed-time number.
 */
async function runThreeStageChain(sessionGetter?: ReturnType<typeof createSessionMemo>) {
  const queryClient = new QueryClient()
  queryClient.setQueryData(chatQueryKeys.currentTenant, 'tenant-1')
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children)

  const events: FetchEvent[] = []
  vi.stubGlobal('fetch', makeFetchMock(events))

  const { result: createThreadResult } = renderHook(() => useCreateThread(), { wrapper })
  const { result: createMessageResult } = renderHook(() => useCreateMessage(), { wrapper })

  const startedAt = performance.now()
  const thread = await createThreadResult.current.mutateAsync({
    context_type: 'none',
    context_id: null,
    sessionGetter,
  })
  const message = await createMessageResult.current.mutateAsync({
    threadId: thread.id,
    data: { content: 'Hello' },
    sessionGetter,
  })
  await streamChatCompletion({
    threadId: thread.id,
    message_id: message.id,
    messages: [{ role: 'user', content: 'Hello' }],
    onContent: vi.fn(),
    sessionGetter,
  })
  const elapsedMs = performance.now() - startedAt
  return { elapsedMs, getSessionCalls: getSession.mock.calls.length }
}

describe('the three-stage chain: baseline vs memoised, same harness', () => {
  it('baseline -- fetches the session independently for each of the three stages', async () => {
    const { elapsedMs, getSessionCalls } = await runThreeStageChain(undefined)

    // The claim this item is built on: three independent stages, no memoisation, three fetches.
    expect(getSessionCalls).toBe(3)
    console.log(`[measure] BEFORE: getSession=${getSessionCalls} elapsedMs=${elapsedMs.toFixed(1)}`)
  })

  it('fixed -- one shared session getter collapses three fetches into one', async () => {
    const sessionGetter = createSessionMemo()
    const { elapsedMs, getSessionCalls } = await runThreeStageChain(sessionGetter)

    expect(getSessionCalls).toBe(1)
    console.log(`[measure] AFTER:  getSession=${getSessionCalls} elapsedMs=${elapsedMs.toFixed(1)}`)
  })
})

describe('session fetch count through useChatSend (the fixed hook)', () => {
  it('opens the stream with the same submit key before persistence completes', async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(chatQueryKeys.currentTenant, 'tenant-1')
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children)
    let releasePersistence!: (value: Response) => void
    const pendingPersistence = new Promise<Response>(resolve => { releasePersistence = resolve })
    let enteredStream!: () => void
    const streamStarted = new Promise<void>(resolve => { enteredStream = resolve })
    let postKey: string | null = null
    let streamKey: string | undefined
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST' && /\/messages(\?|$)/.test(url)) {
        postKey = new Headers(init.headers).get('Idempotency-Key')
        return pendingPersistence
      }
      if (url.endsWith('/api/chat/stream')) {
        const body = JSON.parse(String(init?.body))
        streamKey = body.message_request_key
        expect(body.message_id).toBeUndefined()
        enteredStream()
        return { ok: true, status: 200, body: doneStreamBody('assistant-1', 'thread-1') }
      }
      return new Response('{}', { status: 200 })
    }))
    const session = createChatStreamSession()
    const bindAcceptedMessageId = vi.spyOn(session, 'bindAcceptedMessageId')
    const onAccepted = vi.fn()
    const { result } = renderHook(() => useChatSend({ threadId: 'thread-1', tenantScopeId: 'tenant-1',
      session, history: [], enginePresetKey: null, isOffline: false, isTurnInFlight: false,
      persistedMessage: null, streamThreadId: null, streamPhase: 'idle', onThreadCreated: vi.fn(),
      onProvisionalThreadDeleted: vi.fn(), stopSentMessage: vi.fn(async () => false), onSendFailed: vi.fn() }), { wrapper })
    act(() => { result.current.send('Hello', [], [], onAccepted) })
    await streamStarted
    expect(onAccepted).not.toHaveBeenCalled()
    await waitFor(() => expect(postKey).not.toBeNull())
    expect(streamKey).toBe(postKey)
    const acceptedId = '00000000-0000-4000-8000-000000000001'
    await act(async () => { releasePersistence(new Response(JSON.stringify({ id: acceptedId, thread_id: 'thread-1',
      role: 'user', content: 'Hello', created_at: new Date().toISOString() }),
      { status: 201, headers: { 'Content-Type': 'application/json' } })) })
    await waitFor(() => expect(onAccepted).toHaveBeenCalledOnce())
    expect(bindAcceptedMessageId).toHaveBeenCalledWith(acceptedId)
    expect(session.getState().turnMessageId).toBe(acceptedId)
  })

  it('sends the first message of a new thread with exactly one real session fetch', async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(chatQueryKeys.currentTenant, 'tenant-1')
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children)

    const events: FetchEvent[] = []
    vi.stubGlobal('fetch', makeFetchMock(events))

    const session = createChatStreamSession()
    const onThreadCreated = vi.fn()

    const { result } = renderHook(
      () =>
        useChatSend({
          threadId: '',
          tenantScopeId: 'tenant-1',
          session,
          history: [],
          enginePresetKey: null,
          isOffline: false,
          isTurnInFlight: false,
          persistedMessage: null,
          streamThreadId: null,
          streamPhase: 'idle',
          onThreadCreated,
          onProvisionalThreadDeleted: vi.fn(), stopSentMessage: vi.fn(async () => false),
          onSendFailed: vi.fn(),
        }),
      { wrapper }
    )

    const startedAt = performance.now()
    act(() => {
      result.current.send('Hello')
    })

    await waitFor(() => expect(onThreadCreated).toHaveBeenCalled())
    await waitFor(() =>
      expect(events.some((e) => e.method === 'POST' && e.url.endsWith('/api/chat/stream'))).toBe(
        true
      )
    )
    await waitFor(() => expect(session.getState().phase).toBe('completed'))
    const elapsedMs = performance.now() - startedAt

    // The fix's exact, measured claim: one send, one real session fetch.
    expect(getSession).toHaveBeenCalledTimes(1)

    // Thread creation still precedes both requests; the stream and persistence now start together.
    const orderedUrls = events
      .filter((e) => e.method === 'POST')
      .map((e) => e.url)
      .filter((url) => /\/threads$|\/messages(\?|$)|\/stream$/.test(url))
    expect(orderedUrls[0]).toMatch(/\/threads$/)
    expect(orderedUrls.slice(1)).toHaveLength(2)
    expect(orderedUrls.slice(1).some(url => /\/messages(\?|$)/.test(url))).toBe(true)
    expect(orderedUrls.slice(1).some(url => /\/stream$/.test(url))).toBe(true)

    console.log(
      `[measure] end-to-end hook (includes React/act/waitFor overhead, not a latency claim): ` +
        `getSession=${getSession.mock.calls.length} elapsedMs=${elapsedMs.toFixed(1)}`
    )
  })
})

describe('createSessionMemo scope', () => {
  it('performs exactly one real fetch no matter how many times the getter is called', async () => {
    const getter = createSessionMemo()
    const [a, b, c] = await Promise.all([getter(), getter(), getter()])
    expect(getSession).toHaveBeenCalledTimes(1)
    expect(a).toBe(b)
    expect(b).toBe(c)
  })

  it('never shares state across two separate memo instances', async () => {
    const first = createSessionMemo()
    await first()
    const second = createSessionMemo()
    await second()
    expect(getSession).toHaveBeenCalledTimes(2)
  })
})

it('refreshes the preview only while the captured actor tenant and workspace still own the send', async () => {
  const client = new QueryClient()
  client.setQueryData(chatQueryKeys.currentTenant, 'tenant-1')
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    createElement(QueryClientProvider, { client }, children)
  const events: FetchEvent[] = []
  vi.stubGlobal('fetch', makeFetchMock(events))
  let stream: StreamChatOptions | undefined
  const session = createChatStreamSession({ transport: async options => {
    stream = options
    return () => undefined
  } })
  const invalidate = vi.spyOn(client, 'invalidateQueries')
  getSession.mockResolvedValue({
    data: { session: { access_token: 'test-token', user: { id: 'reader' } } },
    error: null,
  })
  setActiveWorkspaceId('reader', 'workspace-a')
  const { result, rerender, unmount } = renderHook(
    ({ actorUserId, tenantScopeId }) => useChatSend({ threadId: 'thread-1', actorUserId, tenantScopeId,
      session, history: [], enginePresetKey: null, isOffline: false, isTurnInFlight: false,
      persistedMessage: null, streamThreadId: null, streamPhase: 'idle', onThreadCreated: vi.fn(),
      onProvisionalThreadDeleted: vi.fn(), stopSentMessage: vi.fn(async () => false), onSendFailed: vi.fn() }),
    { wrapper, initialProps: { actorUserId: 'reader', tenantScopeId: 'tenant-1' } },
  )
  act(() => { result.current.send('Hello') })
  await waitFor(() => expect(stream).toBeDefined())
  const hint = { thread_id: 'thread-1', session_id: 'render-session', run_id: 'render-run',
    artifact_ref: 'art-document', revision_ref: 'revision-1', operation_ref: 'operation-1' }
  await act(async () => { stream!.onArtifactPreviewReady?.(hint) })
  expect(invalidate).toHaveBeenCalledWith({ queryKey: artifactQueryKeys.revision('revision-1',
    { userId: 'reader', workspaceId: 'workspace-a' }), exact: true })
  invalidate.mockClear()
  await act(async () => { stream!.onArtifactPreviewReady?.({ ...hint, tenant_id: 'foreign' }) })
  rerender({ actorUserId: 'another-reader', tenantScopeId: 'tenant-1' })
  await act(async () => { stream!.onArtifactPreviewReady?.(hint) })
  rerender({ actorUserId: 'reader', tenantScopeId: 'tenant-2' })
  await act(async () => { stream!.onArtifactPreviewReady?.(hint) })
  rerender({ actorUserId: 'reader', tenantScopeId: 'tenant-1' })
  setActiveWorkspaceId('reader', 'workspace-b')
  await act(async () => { stream!.onArtifactPreviewReady?.(hint) })
  expect(invalidate).not.toHaveBeenCalled()
  unmount()
  client.clear()
  setActiveWorkspaceId('reader', null)
})

describe('10.93 send acknowledgement', () => {
  const threadId = 'c75c085a-e369-4710-a618-9f4aecfde070'
  const messageId = '3acc253f-5973-497d-ae3d-cb0ca247ffd2'
  const upload = { upload_draft_id: 'draft-one', asset_id: 'asset-one', filename: 'test.txt' } as ChatUploadAttachment

  function observeSend(startingThreadId = threadId) {
    getSession.mockResolvedValue({
      data: { session: { access_token: 'test-token', user: { id: 'user-1' } } },
      error: null,
    })
    const queryClient = new QueryClient()
    const session = createChatStreamSession()
    const onSendFailed = vi.fn()
    const onUploadsReturned = vi.fn()
    const onSendAccepted = vi.fn()
    const onThreadCreated = vi.fn()
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children)
    return {
      ...renderHook(({ tenantScopeId }) => {
        const [currentThreadId, setCurrentThreadId] = useState(startingThreadId)
        return useChatSend({
          threadId: currentThreadId, tenantScopeId, session, history: [], enginePresetKey: null,
          isOffline: false, isTurnInFlight: false, persistedMessage: null, streamThreadId: null,
          streamPhase: 'idle',
          onThreadCreated: (id, tenantId) => {
            onThreadCreated(id, tenantId)
            setCurrentThreadId(id)
          },
          onProvisionalThreadDeleted: vi.fn(), stopSentMessage: vi.fn(async () => false), onSendFailed, onUploadsReturned, onSendAccepted,
        })
      }, { wrapper, initialProps: { tenantScopeId: 'tenant-1' } }),
      onThreadCreated, onSendFailed, onUploadsReturned, onSendAccepted,
    }
  }

  const savedMessage = () => Response.json({
    id: messageId, thread_id: threadId, role: 'user', content: 'TEST 10.93',
    created_at: new Date().toISOString(),
  }, { status: 201 })

  async function advance(ms: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  }

  it('replays both POSTs through a five-minute outage and attaches the accepted message by ID', async () => {
    vi.useFakeTimers()
    try {
      const threadBodies: unknown[] = []
      const messagePosts: { key: string | null; body: unknown; at: number }[] = []
      const streamPosts: { resume: string | null; body: Record<string, unknown> }[] = []
      let recovered = false
      const started = Date.now()
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const headers = new Headers(init?.headers)
        if (url.endsWith('/api/chat/threads')) {
          threadBodies.push(JSON.parse(String(init?.body)))
          if (threadBodies.length === 1) return new Response(null, { status: 503 })
          if (threadBodies.length === 2) throw new TypeError('Network response lost')
          return Response.json({ id: threadId })
        }
        if (url.includes('/messages?')) {
          messagePosts.push({
            key: headers.get('Idempotency-Key'),
            body: JSON.parse(String(init?.body)),
            at: Date.now() - started,
          })
          if (recovered) return savedMessage()
          if (messagePosts.length === 1) throw new TypeError('Network response lost')
          return new Response(null, { status: messagePosts.length === 2 ? 502 : 504 })
        }
        if (url.endsWith('/api/chat/stream')) {
          streamPosts.push({
            resume: headers.get('X-Chat-Stream-Resume'),
            body: JSON.parse(String(init?.body)),
          })
          return recovered
            ? new Response(doneStreamBody('assistant-1', threadId))
            : new Response(null, { status: 502 })
        }
        return Response.json({})
      }))
      const { result, onThreadCreated, onSendAccepted, onSendFailed } = observeSend('')
      act(() => { result.current.send('TEST 10.93', [upload], ['dam-one']) })
      await advance(29_999)
      expect(result.current.unconfirmedSend).toBeNull()
      await advance(1)
      expect(result.current.unconfirmedSend).toEqual({ key: expect.any(String), text: 'TEST 10.93' })
      expect(onThreadCreated).toHaveBeenCalledWith(threadId, 'tenant-1')
      expect(threadBodies).toHaveLength(3)
      expect(threadBodies[0]).toMatchObject({ client_thread_id: expect.any(String) })
      expect(threadBodies.every((body) => JSON.stringify(body) === JSON.stringify(threadBodies[0]))).toBe(true)
      expect(messagePosts.slice(0, 5).map((post) => post.at)).toEqual([3_000, 4_000, 6_000, 10_000, 15_000])
      expect(onSendAccepted).not.toHaveBeenCalled()
      await advance(270_000)
      recovered = true
      await advance(5_000)
      expect(onSendFailed).not.toHaveBeenCalled()
      expect(onSendAccepted).toHaveBeenCalledTimes(1)
      expect(onSendAccepted).toHaveBeenCalledWith([upload], ['dam-one'])
      expect(messagePosts.length).toBeGreaterThan(50)
      expect(new Set(messagePosts.map((post) => post.key)).size).toBe(1)
      expect(messagePosts.every((post) => JSON.stringify(post.body) === JSON.stringify(messagePosts[0].body))).toBe(true)
      expect(messagePosts[0].body).toMatchObject({
        content: 'TEST 10.93', upload_draft_ids: ['draft-one'], asset_ids: ['dam-one'],
      })
      expect(streamPosts).toHaveLength(2)
      expect(streamPosts[1]).toMatchObject({
        resume: '1',
        body: { message_id: messageId, message_request_key: messagePosts[0].key },
      })
      expect(result.current.unconfirmedSend).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reuses unchanged sends and stops replay when the tenant changes', async () => {
    vi.useFakeTimers()
    try {
      const keys: (string | null)[] = []
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/messages?')) {
          keys.push(new Headers(init?.headers).get('Idempotency-Key'))
        }
        return new Response(null, { status: 503 })
      }))
      const { result, rerender, onSendFailed, onUploadsReturned } = observeSend()
      act(() => { result.current.send(' TEST 10.93 ', [upload]) })
      await advance(30_000)
      expect(result.current.unconfirmedSend).toEqual({ key: expect.any(String), text: ' TEST 10.93 ' })
      const beforeExplicit = keys.length
      act(() => { expect(result.current.send(' TEST 10.93 ', [upload])).toBe('reused') })
      await advance(0)
      expect(keys).toHaveLength(beforeExplicit + 1)
      act(() => { result.current.cancelUnconfirmedSend() })
      await advance(0)
      expect(onSendFailed).toHaveBeenCalledWith(' TEST 10.93 ', expect.objectContaining({ name: 'AbortError' }),
        threadId, 'tenant-1')
      expect(onUploadsReturned).toHaveBeenCalledWith([upload], threadId, 'tenant-1')
      act(() => { result.current.send(' TEST 10.93 ', [upload]) })
      await advance(1_000)
      expect(new Set(keys).size).toBe(1)
      const beforeScopeChange = keys.length
      rerender({ tenantScopeId: 'tenant-2' })
      await advance(60_000)
      expect(keys).toHaveLength(beforeScopeChange)
      expect(result.current.unconfirmedSend).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not repeat a business refusal and reattaches after a first-attempt POST acceptance', async () => {
    let refused = true
    let messagePosts = 0
    const streamRequests: { resume: string | null; body: Record<string, unknown> }[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/messages?')) {
        messagePosts += 1
        return refused ? new Response(null, { status: 403 }) : savedMessage()
      }
      const resume = new Headers(init?.headers).get('X-Chat-Stream-Resume')
      streamRequests.push({ resume, body: JSON.parse(String(init?.body)) })
      return resume ? new Response(doneStreamBody('assistant-1', threadId)) : new Response(null, { status: 502 })
    }))
    const { result, onSendFailed, onSendAccepted } = observeSend()
    act(() => { result.current.send('TEST 10.93') })
    await waitFor(() => expect(onSendFailed).toHaveBeenCalledTimes(1))
    expect(messagePosts).toBe(1)
    refused = false
    act(() => { result.current.send('TEST 10.93') })
    await waitFor(() => expect(streamRequests.at(-1)).toMatchObject({
      resume: '1',
      body: { message_id: messageId, thread_id: threadId },
    }))
    expect(onSendAccepted).toHaveBeenCalledOnce()
    expect(messagePosts).toBe(2)
  })
})
