import { createElement, StrictMode } from 'react'
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  chatQueryKeys,
  chatSettingsLineValues,
  createEvidenceResearchExport,
  finishEvidenceResearchRun,
  provideEvidenceResearchInput,
  ensureMessageIdempotencyKey,
  ChatApiRequestError,
  setChatStreamOpen,
  watchChatTurn,
  streamChatCompletion,
  updateEvidenceResearchCoverageGoal,
  useChatMessages,
  useChatThread,
  useCurrentChatTenantId,
  useToggleMessageContext,
  type CapabilityExecutionEvent,
  type ChatMessage,
  type ChatWorkingStateEvent,
  type CapabilityHandoffEvent,
} from './chat-queries'

const authGetUser = vi.hoisted(() => vi.fn())

describe('chat query cache partitions', () => {
  it('scopes engine presets to the authoritative active tenant', () => {
    expect(chatQueryKeys.enginePresets('tenant-a')).not.toEqual(
      chatQueryKeys.enginePresets('tenant-b')
    )
  })
})

vi.mock('./auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test-token' })),
  getAuthenticatedSession: vi.fn(async () => null),
}))

vi.mock('./supabase/client', () => ({
  supabase: () => ({ auth: { getUser: authGetUser } }),
}))

// (ef4040abc9): useChatMessages reads `useAuth()`, which throws outside an AuthProvider.
// These hooks run without a provider, as they always did for the tenant/snapshot scope
// (`useContext(AuthContext)` is undefined there). Keep the real AuthContext, and let `useAuth`
// answer from it when a test mounts one, otherwise with no signed-in user: exactly the scope the
// unprovided context already gave `useCurrentChatTenantId` and `useChatSnapshotScope`.
vi.mock('./supabase/auth-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./supabase/auth-context')>()
  const { useContext } = await import('react')
  return {
    ...actual,
    useAuth: () => useContext(actual.AuthContext) ?? { user: null },
  }
})

vi.mock('./api-config', () => ({
  getApiBaseUrl: () => 'http://core.test',
  getSupabaseUrl: () => 'http://supabase.test',
}))

afterEach(() => {
  focusManager.setFocused(undefined)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function CurrentTenantConsumers({ threadId }: { threadId: string }) {
  useCurrentChatTenantId()
  useCurrentChatTenantId()
  useChatThread(threadId)
  useChatMessages(threadId)
  return null
}

describe('current Chat tenant query ownership', () => {
  it('deduplicates StrictMode consumers and reuses the tenant when thread queries activate', async () => {
    authGetUser.mockClear()
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const body = url.endsWith('/api/tenant/current')
        ? { id: 'tenant-a' }
        : url.includes('/messages')
          ? []
          : { id: 'thread-1' }

      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => body,
      }
    })
    vi.stubGlobal('fetch', fetchMock)

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const renderTree = (threadId: string) =>
      createElement(
        StrictMode,
        null,
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(CurrentTenantConsumers, { threadId })
        )
      )

    const view = render(renderTree(''))
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/api/tenant/current'))
      ).toHaveLength(1)
    })

    view.rerender(renderTree('thread-1'))
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/messages'))).toBe(true)
      expect(
        fetchMock.mock.calls.some(([input]) =>
          String(input).includes('/api/chat/threads/thread-1?tenant_id=tenant-a')
        )
      ).toBe(true)
    })

    expect(
      fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/api/tenant/current'))
    ).toHaveLength(1)
    expect(authGetUser).not.toHaveBeenCalled()
  })
})

describe('evidence research finish control transport', () => {
  it('sends only the versioned command and stable request key, then requires its persisted receipt', async () => {
    const receipt = {
      commandId: 'command-1',
      kind: 'finish_now',
      state: 'applied',
      expectedVersion: 7,
      acceptedVersion: 8,
      requestKey: 'evidence-research-finish-now:run/1:request-1',
    }
    const response = {
      id: 'run/1',
      tenant_id: 'tenant-1',
      status: 'running',
      control_version: 8,
      control_receipt: receipt,
    }
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => response,
    }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      finishEvidenceResearchRun({
        runId: 'run/1',
        requestKey: ' request-1 ',
        expectedVersion: 7,
      })
    ).resolves.toMatchObject(response)

    expect(fetchMock).toHaveBeenCalledOnce()
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'http://core.test/api/evidence-research/runs/run%2F1/control'
    )
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({
      schema: 'sara.research-control.v1',
      requestKey: 'request-1',
      expectedVersion: 7,
      payload: { kind: 'finish_now' },
    })
    expect(JSON.parse(String(init.body))).not.toHaveProperty('tenantId')
    expect(JSON.parse(String(init.body))).not.toHaveProperty('actorId')
  })

  it('preserves the typed stale-version response for the caller', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 409,
      statusText: 'Conflict',
      json: async () => ({ error: { code: 'CONTROL_VERSION_CONFLICT' } }),
    }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      finishEvidenceResearchRun({
        runId: 'run-1',
        requestKey: 'request-1',
        expectedVersion: 7,
      })
    ).rejects.toMatchObject({
      name: 'ChatApiRequestError',
      status: 409,
      payload: { error: { code: 'CONTROL_VERSION_CONFLICT' } },
    })
  })

  it('treats a mismatched receipt as unverifiable rather than acknowledging HTTP success', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          id: 'run-1',
          tenant_id: 'tenant-1',
          status: 'running',
          control_receipt: {
            commandId: 'command-1',
            kind: 'finish_now',
            state: 'applied',
            expectedVersion: 7,
            acceptedVersion: 8,
            requestKey: 'some-other-request',
          },
        }),
      }))
    )

    await expect(
      finishEvidenceResearchRun({ runId: 'run-1', requestKey: 'request-1', expectedVersion: 7 })
    ).rejects.toThrow('acknowledgement did not match')
  })

  it('rejects request keys beyond the server contract limit before dispatch', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      finishEvidenceResearchRun({
        runId: 'run-1',
        requestKey: 'x'.repeat(129),
        expectedVersion: 7,
      })
    ).rejects.toThrow('request is not valid')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('evidence research input control transport', () => {
  it('posts only the exact current request id, answer, version, and stable key and verifies its receipt', async () => {
    const response = {
      id: 'run/1',
      tenant_id: 'tenant-1',
      status: 'running',
      control_version: 8,
      input_request: null,
      control_receipt: {
        commandId: 'command-1',
        kind: 'provide_input',
        state: 'applied',
        expectedVersion: 7,
        acceptedVersion: 8,
        requestKey: 'evidence-research-provide-input:run/1:answer-1',
      },
    }
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => response,
    }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      provideEvidenceResearchInput({
        runId: 'run/1',
        requestKey: ' answer-1 ',
        expectedVersion: 7,
        inputRequestId: 'ask-9',
        text: '  The answer, exactly as entered. \n',
      })
    ).resolves.toMatchObject(response)

    expect(fetchMock).toHaveBeenCalledOnce()
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'http://core.test/api/evidence-research/runs/run%2F1/control'
    )
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(init.method).toBe('POST')
    const body = JSON.parse(String(init.body))
    expect(body).toEqual({
      schema: 'sara.research-control.v1',
      requestKey: 'answer-1',
      expectedVersion: 7,
      payload: {
        kind: 'provide_input',
        inputRequestId: 'ask-9',
        text: '  The answer, exactly as entered. \n',
      },
    })
    expect(body).not.toHaveProperty('tenantId')
    expect(body).not.toHaveProperty('actorId')
    expect(body.payload).not.toHaveProperty('nodeId')
    expect(body.payload).not.toHaveProperty('leaseGeneration')
    expect(body.payload).not.toHaveProperty('scopeRevision')
  })

  it('preserves both typed stale control and stale request errors for the RunCard', async () => {
    for (const code of ['CONTROL_VERSION_CONFLICT', 'INPUT_REQUEST_STALE']) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
          ok: false,
          status: 409,
          statusText: 'Conflict',
          json: async () => ({ error: { code } }),
        }))
      )

      await expect(
        provideEvidenceResearchInput({
          runId: 'run-1',
          requestKey: 'answer-1',
          expectedVersion: 7,
          inputRequestId: 'ask-9',
          text: 'Answer',
        })
      ).rejects.toMatchObject({
        name: 'ChatApiRequestError',
        status: 409,
        payload: { error: { code } },
      })
    }
  })

  it('rejects an unverifiable acknowledgement and invalid text before dispatch', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        id: 'run-1',
        tenant_id: 'tenant-1',
        control_receipt: {
          commandId: 'command-1',
          kind: 'provide_input',
          state: 'applied',
          expectedVersion: 7,
          acceptedVersion: 8,
          requestKey: 'a-different-request',
        },
      }),
    }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      provideEvidenceResearchInput({
        runId: 'run-1',
        requestKey: 'answer-1',
        expectedVersion: 7,
        inputRequestId: 'ask-9',
        text: 'Answer',
      })
    ).rejects.toThrow('acknowledgement did not match')

    await expect(
      provideEvidenceResearchInput({
        runId: 'run-1',
        requestKey: 'answer-2',
        expectedVersion: 7,
        inputRequestId: 'ask-9',
        text: '   ',
      })
    ).rejects.toThrow('is not valid')
    await expect(
      provideEvidenceResearchInput({
        runId: 'run-1',
        requestKey: 'answer-3',
        expectedVersion: 7,
        inputRequestId: 'ask-9',
        text: 'x'.repeat(4001),
      })
    ).rejects.toThrow('is not valid')
    expect(fetchMock).toHaveBeenCalledOnce()
  })
})

function durableMessage(
  id: string,
  role: ChatMessage['role'],
  extra: Partial<ChatMessage> = {}
): ChatMessage {
  return {
    id,
    thread_id: 'thread-1',
    role,
    content: id,
    reasoning_content: null,
    used_snippets: [],
    sources: [],
    created_at: '2026-10-02T01:29:00.000Z',
    ...extra,
  }
}

const durableArtifactCard = {
  ...durableMessage('card-1', 'system'),
  semantic_type: 'artifact_revision',
  message_key: 'chat.artifact.card.label',
  message_params: {
    artifact_ref: 'art-original',
    artifact_revision_ref: 'revision-original',
    artifact_operation_ref: 'operation-original',
    artifact_state: 'queued',
  },
}

describe('chat durable completion after reload', () => {
  async function flushQueries(milliseconds = 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(milliseconds)
    })
    // Query notifications trigger the lifecycle effect, which then starts the
    // messages read. Commit each React/Query notification stage separately.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
  }

  function setup(threadId = 'thread-1', inFlight = false) {
    vi.useFakeTimers()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
    client.setQueryData(chatQueryKeys.currentTenant, 'tenant-a')
    let status: 'processing' | 'yielding' | 'idle' = 'processing'
    let rows = [durableMessage('user-1', 'user')]
    let deferredThread: Promise<unknown> | null = null
    let deferredMessages: Promise<ChatMessage[]> | null = null
    let threadError: number | null = null
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const id = url.includes('thread-2') ? 'thread-2' : 'thread-1'
      if (!url.includes('/messages?') && threadError) {
        return { ok: false, status: threadError, json: async () => ({ error: 'denied' }) }
      }
      let messageRows = rows.map((row) => ({ ...row, thread_id: id }))
      if (url.includes('/messages?') && deferredMessages) {
        const pending = deferredMessages
        deferredMessages = null
        messageRows = await pending
      }
      const body = url.includes('/messages?')
        ? messageRows
        : deferredThread
          ? await deferredThread
          : {
              id,
              tenant_id: 'tenant-a',
              agent_status: status,
              last_agent_run_id: null,
            }
      return { ok: true, status: 200, json: async () => body }
    })
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      createElement(QueryClientProvider, { client }, children)
    const view = renderHook(
      ({ id }) => {
        // ChatScreen already consumes this same detail query; observers must deduplicate it.
        useChatThread(id)
        return useChatMessages(id, { inFlight })
      },
      { initialProps: { id: threadId }, wrapper }
    )
    return {
      client,
      fetchMock,
      view,
      setStatus: (next: typeof status) => {
        status = next
      },
      setRows: (next: ChatMessage[]) => {
        rows = next
      },
      deferThread: (next: Promise<unknown>) => {
        deferredThread = next
      },
      deferMessages: (next: Promise<ChatMessage[]>) => {
        deferredMessages = next
      },
      setThreadError: (next: number) => {
        threadError = next
      },
    }
  }

  it('asks for the stored state of exactly this turn when the page is seen again, and replaces a read that hangs', async () => {
    window.localStorage.clear()
    const h = setup('thread-1', true)
    await flushQueries()
    act(() => { setChatStreamOpen('thread-1', true); watchChatTurn('thread-1', 'user-1') })
    await flushQueries()
    const calls = (part: string) => h.fetchMock.mock.calls.filter(([url]) => String(url).includes(part)).length
    const messagesBefore = calls('/messages?')
    const descriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    const show = async (value: 'visible' | 'hidden') => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value })
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        window.dispatchEvent(new Event('pageshow'))
        window.dispatchEvent(new Event('focus'))
      })
    }
    try {
      // The socket of this read died while the page was frozen.
      h.deferThread(new Promise(() => undefined))
      await show('visible')
      expect(calls('turn_message_id=user-1')).toBe(1)
      await show('hidden')
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
      expect(calls('turn_message_id=user-1')).toBe(1)
      h.deferThread(null as unknown as Promise<unknown>)
      await show('visible')
      await flushQueries()
      expect(calls('turn_message_id=user-1')).toBe(2)
      // The state is enough to end the wait; the page of messages is not read for it.
      expect(calls('/messages?')).toBe(messagesBefore)
    } finally {
      if (descriptor) Object.defineProperty(document, 'visibilityState', descriptor)
      else Reflect.deleteProperty(document, 'visibilityState')
      act(() => { setChatStreamOpen('thread-1', false); watchChatTurn('thread-1', null) })
      h.view.unmount()
      h.client.clear()
    }
  })

  it('refreshes before an assistant exists, through completed tool progress and yielding, then stops after durable answer/card', async () => {
    const h = setup()
    await flushQueries()
    expect(h.view.result.current.data?.map((row) => row.id)).toEqual(['user-1'])
    expect(
      h.fetchMock.mock.calls.filter(([url]) => !String(url).includes('/messages?'))
    ).toHaveLength(1)
    h.setRows([
      durableMessage('user-1', 'user'),
      durableMessage('progress-1', 'assistant', {
        runtime_trace: {
          status: 'complete',
          currentLabel: null,
          currentToolName: 'artifact_create',
          currentPhase: 'completed',
          log: [],
        },
      }),
    ])
    await flushQueries(2001)
    expect(h.view.result.current.data?.map((row) => row.id)).toContain('progress-1')
    h.setStatus('yielding')
    await flushQueries(2001)
    const finalRows = [
      durableMessage('user-1', 'user'),
      durableArtifactCard,
      durableMessage('answer-1', 'assistant'),
    ]
    h.setRows(finalRows)
    h.setStatus('idle')
    await flushQueries(2001)
    expect(h.view.result.current.data?.map((row) => row.id)).toEqual([
      'user-1',
      'card-1',
      'answer-1',
    ])
    expect(h.view.result.current.data?.find((row) => row.id === 'card-1')).toEqual(
      durableArtifactCard
    )
    const completedCalls = h.fetchMock.mock.calls.length
    await flushQueries(10000)
    expect(h.fetchMock).toHaveBeenCalledTimes(completedCalls)
    expect(h.fetchMock.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(
      true
    )
    expect(h.fetchMock.mock.calls.every(([url]) => !String(url).includes('/stream'))).toBe(true)
    h.view.unmount()
    h.client.clear()
  })

  it('asks every two seconds while the thread works and no stream of this tab tells of it, and never after', async () => {
    const h = setup()
    await flushQueries()
    const threadQuery = h.client.getQueryCache().find({
      queryKey: [...chatQueryKeys.thread('thread-1'), 'detail', 'tenant-a'], exact: true,
    })!
    const interval = () =>
      (threadQuery.options.refetchInterval as (query: typeof threadQuery) => number | false)(threadQuery)
    expect(interval()).toBe(2000)
    // A read that got no answer does not end the asking; a refused one does.
    await act(async () => threadQuery.setState({ status: 'error', error: new Error('no answer') }))
    expect(interval()).toBe(2000)
    await act(async () => threadQuery.setState({ status: 'error', error: new ChatApiRequestError('denied', 403, null) }))
    expect(interval()).toBe(false)
    await act(async () => {
      h.client.setQueryData(threadQuery.queryKey, { ...(threadQuery.state.data as object), agent_status: 'idle' })
    })
    expect(interval()).toBe(false)
    h.view.unmount()
    h.client.clear()
  })

  it('reads canonical status on browser resume before reconciling fresh final rows', async () => {
    const h = setup()
    h.setStatus('idle')
    await flushQueries()
    const before = h.fetchMock.mock.calls.length
    let resolveThread!: (value: unknown) => void
    h.deferThread(new Promise((resolve) => { resolveThread = resolve }))
    h.setRows([durableMessage('user-1', 'user'), durableMessage('answer-1', 'assistant')])
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await flushQueries()
    const resumedCalls = h.fetchMock.mock.calls.slice(before)
    expect(resumedCalls).toHaveLength(1)
    expect(String(resumedCalls[0][0])).not.toContain('/messages?')
    expect(h.view.result.current.data?.map((row) => row.id)).toEqual(['user-1'])
    resolveThread({ id: 'thread-1', tenant_id: 'tenant-a', agent_status: 'idle', last_agent_run_id: 'run-1' })
    await flushQueries()
    expect(h.view.result.current.data?.map((row) => row.id)).toEqual(['user-1', 'answer-1'])
    h.view.unmount()
    h.client.clear()
    focusManager.setFocused(undefined)
  })

  it('does not reconcile a failed resume status read as completion', async () => {
    const h = setup()
    h.setStatus('idle')
    await flushQueries()
    const before = h.fetchMock.mock.calls.length
    h.setThreadError(403)
    h.setRows([durableMessage('user-1', 'user'), durableMessage('answer-1', 'assistant')])
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await flushQueries()
    expect(h.fetchMock.mock.calls.slice(before)).toHaveLength(1)
    expect(h.view.result.current.data?.map((row) => row.id)).toEqual(['user-1'])
    h.view.unmount()
    h.client.clear()
    focusManager.setFocused(undefined)
  })

  it('reconciles an initial terminal thread snapshot after an earlier pending messages read exactly once', async () => {
    let resolveThread!: (value: unknown) => void
    const pending = new Promise((resolve) => {
      resolveThread = resolve
    })
    const h = setup()
    // The query starts asynchronously, so delay its first authorized detail response.
    h.deferThread(pending)
    await flushQueries()
    expect(h.view.result.current.data?.map((row) => row.id)).toEqual(['user-1'])
    h.setRows([durableMessage('user-1', 'user'), durableMessage('answer-1', 'assistant')])
    resolveThread({
      id: 'thread-1',
      tenant_id: 'tenant-a',
      agent_status: 'idle',
      last_agent_run_id: 'run-1',
    })
    await flushQueries()
    expect(h.view.result.current.data?.map((row) => row.id)).toEqual(['user-1', 'answer-1'])
    const calls = h.fetchMock.mock.calls.length
    await flushQueries(10000)
    expect(h.fetchMock).toHaveBeenCalledTimes(calls)
    h.view.unmount()
    h.client.clear()
  })

  it('fetches fresh durable rows after a stale first messages request still in flight at terminal observation', async () => {
    let resolveMessages!: (value: ChatMessage[]) => void
    const pending = new Promise<ChatMessage[]>((resolve) => {
      resolveMessages = resolve
    })
    const h = setup()
    h.setStatus('idle')
    h.deferMessages(pending)
    await flushQueries()
    expect(h.view.result.current.data).toBeUndefined()
    h.setRows([
      durableMessage('user-1', 'user'),
      durableArtifactCard,
      durableMessage('answer-1', 'assistant'),
    ])
    resolveMessages([durableMessage('user-1', 'user')])
    await flushQueries()
    expect(h.view.result.current.data?.map((row) => row.id)).toEqual([
      'user-1',
      'card-1',
      'answer-1',
    ])
    const calls = h.fetchMock.mock.calls.length
    await flushQueries(10000)
    expect(h.fetchMock).toHaveBeenCalledTimes(calls)
    h.view.unmount()
    h.client.clear()
  })

  it.each([403, 404])(
    'stops polling after a previously active thread read returns %s',
    async (status) => {
      const h = setup()
      await flushQueries()
      h.setThreadError(status)
      await flushQueries(2001)
      const calls = h.fetchMock.mock.calls.length
      await flushQueries(10000)
      expect(h.fetchMock).toHaveBeenCalledTimes(calls)
      h.view.unmount()
      h.client.clear()
    }
  )

  it.each([
    null,
    { id: 'other-thread', tenant_id: 'tenant-a', agent_status: 'processing' },
    { id: 'thread-1', tenant_id: 'other-tenant', agent_status: 'processing' },
  ])('does not reconcile or poll absent or mismatched thread authority: %j', async (thread) => {
    const h = setup()
    h.deferThread(Promise.resolve(thread))
    await flushQueries()
    expect(
      h.fetchMock.mock.calls.filter(([url]) => String(url).includes('/messages?'))
    ).toHaveLength(1)
    const calls = h.fetchMock.mock.calls.length
    await flushQueries(10000)
    expect(h.fetchMock).toHaveBeenCalledTimes(calls)
    h.view.unmount()
    h.client.clear()
  })

  it.each(['', 'thread-1'])('does not poll an empty or settled conversation: %s', async (id) => {
    const h = setup(id)
    h.setStatus('idle')
    h.setRows([])
    await flushQueries()
    const calls = h.fetchMock.mock.calls.length
    if (!id) expect(calls).toBe(0)
    await flushQueries(10000)
    expect(h.fetchMock).toHaveBeenCalledTimes(calls)
    h.view.unmount()
    h.client.clear()
  })

  it('stops on cancellation/failure mapped to idle even when the latest user has no answer', async () => {
    const h = setup()
    await flushQueries()
    h.setStatus('idle')
    await flushQueries(2001)
    expect(h.view.result.current.data?.map((row) => row.id)).toEqual(['user-1'])
    const calls = h.fetchMock.mock.calls.length
    await flushQueries(10000)
    expect(h.fetchMock).toHaveBeenCalledTimes(calls)
    h.view.unmount()
    h.client.clear()
  })

  it('stops polling the old thread on a switch and releases timers on unmount', async () => {
    const h = setup()
    await flushQueries()
    h.view.rerender({ id: 'thread-2' })
    await flushQueries()
    const oldCalls = h.fetchMock.mock.calls.filter(([url]) =>
      String(url).includes('thread-1')
    ).length
    await flushQueries(4001)
    expect(h.fetchMock.mock.calls.filter(([url]) => String(url).includes('thread-1'))).toHaveLength(
      oldCalls
    )
    expect(h.view.result.current.data?.every((row) => row.thread_id === 'thread-2')).toBe(true)
    expect(
      h.fetchMock.mock.calls.every(([url]) => String(url).includes('tenant_id=tenant-a'))
    ).toBe(true)
    h.view.unmount()
    const calls = h.fetchMock.mock.calls.length
    await flushQueries(10000)
    expect(h.fetchMock).toHaveBeenCalledTimes(calls)
    h.client.clear()
  })
})

describe('chat stream owns the lifecycle poll', () => {
  it('asks seldom while this tab holds the stream open, and often again without it', async () => {
    vi.useFakeTimers()
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    })
    client.setQueryData(chatQueryKeys.currentTenant, 'tenant-a')
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const body = url.includes('/messages?')
        ? [durableMessage('user-1', 'user')]
        : { id: 'thread-1', tenant_id: 'tenant-a', agent_status: 'processing', last_agent_run_id: null }
      return { ok: true, status: 200, json: async () => body }
    })
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      createElement(QueryClientProvider, { client }, children)
    const view = renderHook(() => useChatThread('thread-1'), { wrapper })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    const threadCalls = () =>
      fetchMock.mock.calls.filter(([url]) =>
        String(url).includes('/api/chat/threads/thread-1?')
      ).length
    expect(threadCalls()).toBe(1)

    act(() => setChatStreamOpen('thread-1', true))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_900)
    })
    expect(threadCalls()).toBe(1)
    // A stream can fall silent without closing: the stored state is still asked for.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })
    expect(threadCalls()).toBe(2)

    act(() => setChatStreamOpen('thread-1', false))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100)
    })
    expect(threadCalls()).toBe(3)
    view.unmount()
    client.clear()
  })
})

function streamFromText(text: string) {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text))
      controller.close()
    },
  })
}

function streamThenFail(text: string, error: Error) {
  const encoder = new TextEncoder()
  let sent = false
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true
        controller.enqueue(encoder.encode(text))
        return
      }
      controller.error(error)
    },
  })
}

describe('chat message idempotency', () => {
  it('generates one key per mutation variables object and reuses it for retries', () => {
    const submission = {
      threadId: 'thread-1',
      data: { role: 'user' as const, content: 'Hello' },
    }

    const first = ensureMessageIdempotencyKey(submission)
    const retry = ensureMessageIdempotencyKey(submission)
    const nextSubmission = ensureMessageIdempotencyKey({
      threadId: 'thread-1',
      data: { role: 'user', content: 'Hello again' },
    })

    expect(retry).toBe(first)
    expect(nextSubmission).not.toBe(first)
    expect(first.length).toBeGreaterThanOrEqual(8)
  })
})

describe('Chat runtime trace contract', () => {
  it('accepts Core-derived running phases without narrowing them away', () => {
    const runningEvent: ChatWorkingStateEvent = {
      thread_id: 'thread-1',
      session_id: 'session-1',
      run_id: 'run-1',
      tool_name: 'search_emails',
      label: 'Search emails',
      phase: 'running',
      status: 'running',
      step_index: 1,
      created_at: '2026-08-12T17:26:00.000Z',
    }
    const message = {
      runtime_trace: {
        status: 'running',
        currentLabel: 'Search emails',
        currentToolName: 'search_emails',
        currentPhase: 'running',
        log: [runningEvent],
      },
    } satisfies Pick<ChatMessage, 'runtime_trace'>

    expect(message.runtime_trace.currentPhase).toBe('running')
    expect(message.runtime_trace.log[0].phase).toBe('running')
  })
})

describe('Evidence Research coverage controls', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('updates the attached run coverage goal without creating another run', async () => {
    const updatedDetail = {
      id: 'evidence-run-1',
      coverage_goal: 'sufficient',
      coverage_status: 'in_progress',
    }
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => updatedDetail,
    }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      updateEvidenceResearchCoverageGoal('evidence-run-1', 'sufficient')
    ).resolves.toEqual(updatedDetail)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('http://core.test/api/evidence-research/runs/evidence-run-1/coverage')
    expect(init).toEqual(
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ coverage_goal: 'sufficient' }),
      })
    )
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-token')
    expect(new Headers(init?.headers).get('content-type')).toBe('application/json')
    expect(fetchMock).not.toHaveBeenCalledWith(
      'http://core.test/api/evidence-research/runs',
      expect.objectContaining({ method: 'POST' })
    )
  })

  it('normalizes export headers and returns the artifact URLs', async () => {
    const result = {
      report: {
        note_url: '/notes?note=evidence-note',
        pdf_url: '/dam?asset=evidence-pdf',
      },
      artifacts: [],
      sources: [],
    }
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => result,
    }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(createEvidenceResearchExport('evidence-run-1', ['markdown', 'pdf'])).resolves.toBe(
      result
    )

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('http://core.test/api/evidence-research/runs/evidence-run-1/exports')
    expect(new Headers(init?.headers).get('content-type')).toBe('application/json')
    expect(
      [...new Headers(init?.headers).keys()].filter((key) => key === 'content-type')
    ).toHaveLength(1)
  })
})

describe('streamChatCompletion capability handoff events', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('emits capability handoff before reconciling the persisted run message', async () => {
    const persistedMessage: ChatMessage = {
      id: 'assistant-message-1',
      thread_id: 'thread-1',
      role: 'assistant',
      content:
        "I'm starting a Capability Run for this. The request requires a safe, tested workflow rather than direct chat execution.",
      reasoning_content: null,
      used_snippets: null,
      sources: null,
      attachments: [
        {
          id: 'assistant-message-1:run:run-1',
          type: 'run',
          ref_id: 'run-1',
          created_at: '2026-05-11T02:00:00.000Z',
        },
      ],
      created_at: '2026-05-11T02:00:00.000Z',
    }
    const handoffEvent: CapabilityHandoffEvent = {
      demand_id: 'demand-1',
      run_id: 'run-1',
      evaluation: {
        reason: 'high_volume_new_workflow_requires_state_and_new_tools',
        risk_level: 'low',
        side_effect_level: 'read_only',
        should_start_capability_run: true,
      },
    }
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      body: streamFromText(
        [
          'event: connected',
          'data: {"thread_id":"thread-1"}',
          '',
          'event: capability_handoff',
          `data: ${JSON.stringify(handoffEvent)}`,
          '',
          'event: persisted_message',
          `data: ${JSON.stringify({ message: persistedMessage })}`,
          '',
          'event: done',
          'data: {}',
          '',
        ].join('\n')
      ),
    }))
    vi.stubGlobal('fetch', fetchMock)

    const onCapabilityHandoff = vi.fn()
    const onPersistedMessage = vi.fn()
    const onDone = vi.fn()

    await streamChatCompletion({
      threadId: 'thread-1',
      message_id: 'user-message-1',
      messages: [{ role: 'user', content: 'Find all invoices and group them by project.' }],
      onContent: vi.fn(),
      onCapabilityHandoff,
      onPersistedMessage,
      onDone,
    })

    expect(onCapabilityHandoff).toHaveBeenCalledWith(handoffEvent)
    expect(onPersistedMessage).toHaveBeenCalledWith(persistedMessage)
    expect(onCapabilityHandoff.mock.invocationCallOrder[0]).toBeLessThan(
      onPersistedMessage.mock.invocationCallOrder[0]
    )
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(
      'http://core.test/api/chat/stream',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer test-token' }),
      })
    )
  })

  it('emits capability execution events from the chat stream', async () => {
    const executionEvent: CapabilityExecutionEvent = {
      tool_key: 'capability.test.private_readonly',
      capability_id: 'capability-1',
      capability_version_id: 'version-1',
      usage_id: 'usage-1',
      success: true,
      duration_ms: 18,
    }
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      body: streamFromText(
        [
          'event: connected',
          'data: {"thread_id":"thread-1"}',
          '',
          'event: capability_execution',
          `data: ${JSON.stringify(executionEvent)}`,
          '',
          'event: content',
          'data: {"content":"Done."}',
          '',
          'event: done',
          'data: {}',
          '',
        ].join('\n')
      ),
    }))
    vi.stubGlobal('fetch', fetchMock)

    const onCapabilityExecution = vi.fn()
    const onContent = vi.fn()

    await streamChatCompletion({
      threadId: 'thread-1',
      message_id: 'user-message-1',
      messages: [{ role: 'user', content: 'Summarize this contact.' }],
      onContent,
      onCapabilityExecution,
    })

    expect(onCapabilityExecution).toHaveBeenCalledWith(executionEvent)
    expect(onCapabilityExecution.mock.invocationCallOrder[0]).toBeLessThan(
      onContent.mock.invocationCallOrder[0]
    )
  })

  it('re-attaches after a browser transport TypeError with the same message and resume header', async () => {
    vi.useFakeTimers()
    const persistedMessage = {
      id: 'assistant-message-1',
      thread_id: 'thread-1',
      role: 'assistant',
      content: 'The complete authoritative answer.',
      reasoning_content: null,
      used_snippets: null,
      sources: null,
      created_at: '2026-08-22T06:00:00.000Z',
    } satisfies ChatMessage
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: streamThenFail(
          ['event: content', 'data: {"content":"A partial draft"}', ''].join('\n'),
          new TypeError('Load failed')
        ),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: streamFromText(
          [
            'event: persisted_message',
            `data: ${JSON.stringify({ message: persistedMessage })}`,
            '',
            'event: done',
            'data: {}',
            '',
          ].join('\n')
        ),
      })
    vi.stubGlobal('fetch', fetchMock)

    const onContent = vi.fn()
    const onPersistedMessage = vi.fn()
    const onError = vi.fn()
    const completion = streamChatCompletion({
      threadId: 'thread-1',
      message_id: 'user-message-1',
      messages: [{ role: 'user', content: 'Finish this answer.' }],
      onContent,
      onPersistedMessage,
      onError,
    })

    await vi.runAllTimersAsync()
    await completion

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const firstInit = fetchMock.mock.calls[0]?.[1] as RequestInit
    const resumedInit = fetchMock.mock.calls[1]?.[1] as RequestInit
    expect(JSON.parse(String(firstInit.body))).toMatchObject({ message_id: 'user-message-1' })
    expect(resumedInit.body).toBe(firstInit.body)
    expect(new Headers(firstInit.headers).get('X-Chat-Stream-Resume')).toBeNull()
    expect(new Headers(resumedInit.headers).get('X-Chat-Stream-Resume')).toBe('1')
    expect(onContent).toHaveBeenCalledWith('A partial draft')
    expect(onPersistedMessage).toHaveBeenCalledOnce()
    expect(onPersistedMessage).toHaveBeenCalledWith(persistedMessage)
    expect(onError).not.toHaveBeenCalled()
  })

  it('does not retry a backend-declared SSE error', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      body: streamThenFail(
        [
          'event: error',
          'data: {"error":"The worker stopped","error_code":"CHAT_WORKER_UNAVAILABLE"}',
          '',
        ].join('\n'),
        new TypeError('Load failed')
      ),
    }))
    vi.stubGlobal('fetch', fetchMock)
    const onError = vi.fn()

    await streamChatCompletion({
      threadId: 'thread-1',
      message_id: 'user-message-1',
      messages: [{ role: 'user', content: 'Finish this answer.' }],
      onContent: vi.fn(),
      onError,
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledOnce()
    expect(onError).toHaveBeenCalledWith('The worker stopped', { source: 'backend', code: 'CHAT_WORKER_UNAVAILABLE', retryable: false })
  })
})

it('routes scoped reply deltas to their structured callback without leaking them into legacy content', async () => {
  const event = { tenant_id: 'tenant-1', thread_id: 'thread-1', user_message_id: 'user-message-1',
    chat_turn_id: 'turn-1', session_id: 'session-1', run_id: 'run-1', stream_id: 'stream-1', offset: 0, content: 'Public answer' }
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, body: streamFromText([
    'event: reply_delta', `data: ${JSON.stringify({ ...event, thread_id: 'wrong-thread' })}`, '',
    'event: reply_delta', `data: ${JSON.stringify({ ...event, user_message_id: 'wrong-message' })}`, '',
    'event: reply_delta', `data: ${JSON.stringify(event)}`, '', 'event: done', 'data: {}', '',
  ].join('\n')) })))
  const onContent = vi.fn(), onReplyDelta = vi.fn()
  await streamChatCompletion({ threadId: 'thread-1', message_id: 'user-message-1', messages: [], onContent, onReplyDelta })
  expect(onContent).not.toHaveBeenCalled()
  expect(onReplyDelta).toHaveBeenCalledOnce()
  expect(onReplyDelta).toHaveBeenCalledWith(event)
})

it('dispatches the document preview hint without replacing or completing the reply', async () => {
  const id = '11111111-1111-4111-8111-111111111111'
  const detail = { schema: 'sara.artifact-preview-ready.v1', artifact_ref: 'art-document',
    revision_ref: id, operation_ref: id, output_role: 'slide-page-001', output_state: 'ready' }
  const hint = { thread_id: 'thread-1', session_id: id, run_id: id, tool_name: 'artifact_create',
    phase: 'started', status: 'running', presentation_scope: 'debug', progress_key: 'tool-display-key',
    label: 'Vorschau bereit.', detail: JSON.stringify(detail) }
  const onArtifactPreviewReady = vi.fn(), onDone = vi.fn(), onContent = vi.fn()
  const events = [{ ...hint, detail: 'normal progress' }, { ...hint, thread_id: 'foreign' },
    { ...hint, detail: JSON.stringify({ ...detail, revision_ref: '../other' }) },
    { ...hint, detail: JSON.stringify({ ...detail, output_role: 'primary' }) }, hint, hint]
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200,
    body: streamFromText(events.map(event => `event: working_state\ndata: ${JSON.stringify(event)}\n\n`).join('') +
      'event: done\ndata: {}\n\n'),
  })))
  await streamChatCompletion({ threadId: 'thread-1', message_id: 'user-message-1', messages: [],
    onContent, onDone, onArtifactPreviewReady })
  expect(onArtifactPreviewReady).toHaveBeenCalledTimes(2)
  expect(onArtifactPreviewReady).toHaveBeenCalledWith(expect.objectContaining({ revision_ref: id }))
  expect(onContent).not.toHaveBeenCalled()
  expect(onDone).toHaveBeenCalledOnce()
})


describe('context mutation before the committed SSE row is hydrated', () => {
  it('retains the transcript and inserts the authoritative context response once', async () => {
    const own = { id: 'user-1', thread_id: 'thread-1', role: 'user', content: 'Frage' }
    const answer = { id: 'answer-1', thread_id: 'thread-1', role: 'assistant',
      content: 'Antwort', ai_context_enabled: false }
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, statusText: 'OK',
      json: async () => answer }))
    vi.stubGlobal('fetch', fetchMock)
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    queryClient.setQueryData(chatQueryKeys.currentTenant, 'tenant-a')
    queryClient.setQueryData(chatQueryKeys.messages('thread-1'), [own])
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children)
    const { result, unmount } = renderHook(() => useToggleMessageContext(), { wrapper })
    await act(async () => {
      await result.current.mutateAsync({ messageId: 'answer-1', threadId: 'thread-1', aiContextEnabled: false })
    })
    expect(queryClient.getQueryData(chatQueryKeys.messages('thread-1'))).toEqual([own, answer])
    await act(async () => {
      await result.current.mutateAsync({ messageId: 'answer-1', threadId: 'thread-1', aiContextEnabled: false })
    })
    expect(queryClient.getQueryData(chatQueryKeys.messages('thread-1'))).toEqual([own, answer])
    unmount()
    queryClient.clear()
  })
})


describe('stream failure metadata', () => {
  it.each([
    { status: 400, body: { error: 'Bad request' }, code: 'HTTP_400' },
    { status: 401, body: { error: 'Sign in required' }, code: 'HTTP_401' },
    { status: 403, body: { error: 'Forbidden' }, code: 'HTTP_403' },
    { status: 400, body: { error: 'Invalid command', code: 'CHAT_VALIDATION_FAILED' }, code: 'CHAT_VALIDATION_FAILED' },
  ])('preserves HTTP $status and $code before any reply content', async ({ status, body, code }) => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status, json: async () => body })
    vi.stubGlobal('fetch', fetchMock)
    const onError = vi.fn()
    await streamChatCompletion({ threadId: 'thread-1', messages: [], onContent: vi.fn(), onError })
    expect(onError).toHaveBeenCalledWith(body.error, { source: 'http', httpStatus: status, code, retryable: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('retains an unknown socket failure as transport without inventing a backend outcome', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('Load failed'))
    vi.stubGlobal('fetch', fetchMock)
    const onError = vi.fn()
    await streamChatCompletion({ threadId: 'thread-1', messages: [], onContent: vi.fn(), onError })
    expect(onError).toHaveBeenCalledWith('Load failed', { source: 'transport' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('chatSettingsLineValues', () => {
  it('names the provider default in the interface language and keeps a chosen effort', () => {
    const resolved = { model: 'm', model_label: 'qwen3:0.6b', provider: 'openai', provider_label: 'Local', route: 'direct',
      route_label: 'Direkt', thinking: 'off' as const, effort: null, effort_label: 'Anbieter-Standard' }
    expect(chatSettingsLineValues(resolved, 'On', 'Off', 'Provider default'))
      .toEqual({ model: 'qwen3:0.6b', thinking: 'Off', effort: 'Provider default' })
    expect(chatSettingsLineValues({ ...resolved, effort: 'high', effort_label: 'Hoch' }, 'On', 'Off', 'Provider default').effort)
      .toBe('Hoch')
  })
})
