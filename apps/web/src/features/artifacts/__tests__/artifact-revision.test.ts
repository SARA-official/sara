/**
 * The one documented artifact read (PPW-104).
 *
 * The endpoint is the contract shape `{ receipt, source_json, instance.title }` on
 * `GET /api/artifacts/:ref`; these tests pin the transport to that agreement: one GET, the
 * persisted uuid ref in the path, a typed parse of the body (never a cast), the backend's own
 * failure copy on a refusal, and the polling rule — live while a projection can still change,
 * sealed once it cannot.
 */

import { createElement, type ContextType, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query'
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'

import chatMessages from '../../../../messages/en/chat.json'
import { AuthContext } from '@/lib/supabase/auth-context'
import { getActiveWorkspaceId, setActiveWorkspaceId } from '@/lib/active-workspace'
import { PageView } from '@/app/pages/[pageRef]/_components/PageView'

import {
  ARTIFACT_POLL_INTERVAL_MS,
  artifactQueryKeys,
  artifactReceiptIsTerminal,
  artifactRevisionRefetchInterval,
  artifactRevisionStaleTime,
  getArtifactRevision,
  refreshArtifactPreview,
  useArtifactRevision,
} from '../data/artifact-revision'
import { ArtifactReadError, type ArtifactReceipt, type ArtifactRevisionRead } from '../types'
import { VALID_ARTIFACT_REF, VALID_REVISION_REF } from './harness'

const authTransport = vi.hoisted(() => ({ session: null as unknown }))
vi.mock('@/lib/supabase/client', () => ({
  supabase: () => ({ auth: { getSession: async () => ({ data: { session: null } }) } }),
}))
vi.mock('@/lib/auth-utils', () => ({
  getAuthenticatedSession: async () => authTransport.session,
  getAuthHeaders: async (options?: { session?: () => Promise<unknown> }) => {
    const session = (options?.session ? await options.session() : authTransport.session) as {
      user: { id: string }
      access_token: string
    } | null
    const workspace = session ? getActiveWorkspaceId(session.user.id) : null
    return {
      Authorization: `Bearer ${session?.access_token ?? 'test-session'}`,
      ...(workspace ? { 'X-SARA-Tenant-ID': workspace } : {}),
    }
  },
}))

const receipt: ArtifactReceipt = {
  artifact_ref: VALID_ARTIFACT_REF,
  revision_ref: VALID_REVISION_REF,
  operation_ref: null,
  state: 'ready',
  outputs: [],
  warnings: [],
}

/** The viewer takes its sentences from the chat catalogue. */
function localizedPage() {
  return createElement(NextIntlClientProvider, {
    locale: 'en',
    timeZone: 'UTC',
    messages: { chat: chatMessages },
    children: createElement(PageView, { pageRef: VALID_REVISION_REF }),
  })
}

interface StubResponse {
  ok: boolean
  status: number
  statusText: string
  json: () => Promise<unknown>
}

function jsonResponse(
  body: unknown,
  init: { ok?: boolean; status?: number; statusText?: string } = {}
): StubResponse {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    statusText: init.statusText ?? 'OK',
    json: async () => body,
  }
}

function stubFetch(response: StubResponse) {
  const fetchSpy = vi.fn(async (_url: RequestInfo, _init: { headers: HeadersInit }) => response)
  vi.stubGlobal('fetch', fetchSpy)
  return fetchSpy
}

describe('getArtifactRevision', () => {
  it('performs the single documented GET and parses the shape into typed form', async () => {
    const fetchSpy = stubFetch(
      jsonResponse({
        receipt,
        source_json: { mark: 'bar' },
        revision: { template_pin: null },
        instance: { title: 'Orders by month' },
      })
    )

    const read = await getArtifactRevision(VALID_REVISION_REF)

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const url = fetchSpy.mock.calls[0][0]
    const init = fetchSpy.mock.calls[0][1]
    expect(String(url)).toContain(`/api/artifacts/${VALID_REVISION_REF}`)
    expect(init.headers).toMatchObject({ Authorization: 'Bearer test-session' })
    expect(read.receipt.state).toBe('ready')
    expect(read.source_json).toEqual({ mark: 'bar' })
    expect(read.instance.title).toBe('Orders by month')
    vi.unstubAllGlobals()
  })

  it('refuses a body that is not the documented shape instead of trusting it', async () => {
    stubFetch(
      jsonResponse({
        receipt,
        source_json: 'rev_abcdef',
        instance: { title: 'Monthly sales' },
      })
    )
    await expect(getArtifactRevision(VALID_REVISION_REF)).rejects.toBeInstanceOf(ArtifactReadError)

    stubFetch(jsonResponse({ receipt, source_json: {}, instance: {} }))
    await expect(getArtifactRevision(VALID_REVISION_REF)).rejects.toThrow(/instance\.title/u)

    stubFetch(
      jsonResponse({
        receipt: { ...receipt, state: 'pending' },
        source_json: {},
        instance: { title: 'Monthly sales' },
      })
    )
    await expect(getArtifactRevision(VALID_REVISION_REF)).rejects.toThrow(/state/u)
    vi.unstubAllGlobals()
  })

  it('surfaces the backend failure copy on a refusal', async () => {
    stubFetch(
      jsonResponse(
        { error: { message: 'Reference is not accessible.' } },
        { ok: false, status: 403, statusText: 'Forbidden' }
      )
    )
    await expect(getArtifactRevision(VALID_REVISION_REF)).rejects.toThrow(
      'Reference is not accessible.'
    )
    vi.unstubAllGlobals()
  })
})

describe('revision read pacing', () => {
  const live: ArtifactRevisionRead = {
    receipt: { ...receipt, state: 'rendering' },
    source_json: {},
    instance: { title: 'Orders by month' },
  }
  const sealed = {
    receipt,
    source_json: {},
    instance: { title: 'Orders by month' },
  }

  it('polls while the projection can still change and stops once it cannot', () => {
    expect(artifactRevisionRefetchInterval(live)).toBe(ARTIFACT_POLL_INTERVAL_MS)
    expect(artifactRevisionRefetchInterval(sealed)).toBe(false)
    expect(artifactRevisionRefetchInterval(undefined)).toBe(ARTIFACT_POLL_INTERVAL_MS)
  })

  it('caches a terminal read forever and a live read not at all', () => {
    expect(artifactRevisionStaleTime(sealed)).toBe(Infinity)
    expect(artifactRevisionStaleTime(live)).toBe(0)
  })

  it.each([
    ['ready', true],
    ['failed', true],
    ['cancelled', true],
    ['queued', false],
    ['rendering', false],
    ['partial', false],
  ] as const)('receipt state %s is terminal: %s', (state, terminal) => {
    expect(artifactReceiptIsTerminal({ ...receipt, state })).toBe(terminal)
  })

  it('has no opinion about a receipt it never got', () => {
    expect(artifactReceiptIsTerminal(undefined)).toBe(false)
  })
})

type AuthState = NonNullable<ContextType<typeof AuthContext>>
function authenticated(userId: string): AuthState {
  const user = {
    id: userId,
    app_metadata: {},
    user_metadata: {},
    aud: 'authenticated',
    created_at: '',
  }
  return {
    user,
    session: {
      user,
      access_token: 'test-session',
      refresh_token: '',
      token_type: 'bearer',
      expires_in: 3600,
    },
    loading: false,
    signIn: async () => {},
    signUp: async () => {},
    signOut: async () => {},
    resetPassword: async () => {},
  }
}
function privateRead(title: string, state: ArtifactReceipt['state'] = 'ready') {
  return {
    receipt: { ...receipt, state },
    source_json: { mark: 'bar', data: { values: [{ private: title }] } },
    instance: { title },
  }
}
function denied(status = 403) {
  return jsonResponse(
    { error: { message: 'Reference is not accessible.' } },
    { ok: false, status, statusText: 'Forbidden' }
  )
}
async function flush(ms = 1) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}
function mountRevision(initial = authenticated('owner-a'), duplicate = false) {
  let auth = initial
  authTransport.session = auth.session
  const client = new QueryClient({ defaultOptions: { queries: { retry: 1, gcTime: Infinity } } })
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(
      AuthContext.Provider,
      { value: auth },
      createElement(QueryClientProvider, { client }, children)
    )
  const view = renderHook(
    () => {
      const first = useArtifactRevision(VALID_REVISION_REF)
      const second = useArtifactRevision(duplicate ? VALID_REVISION_REF : null)
      return { first, second }
    },
    { wrapper }
  )
  return {
    ...view,
    client,
    wrapper,
    setAuth(next: AuthState) {
      auth = next
      authTransport.session = next.session
      view.rerender()
    },
  }
}

describe('private revision query scope', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    localStorage.clear()
    authTransport.session = null
  })

  it('PPW-602-T03/T04 hides a cached Page on reopen while its authorization read is pending before neutral denial', async () => {
    const auth = authenticated('owner-a')
    authTransport.session = auth.session
    setActiveWorkspaceId('owner-a', 'workspace-a')
    const pageRead: ArtifactRevisionRead = {
      receipt,
      source_json: {
        schema: 'page.v1',
        template: 'custom',
        title: 'Owner private Page',
        sections: [{ kind: 'text', text: '**Owner private body**' }],
      },
      instance: { title: 'Owner private Page' },
      revision: { template_pin: null, created_at: null },
    }
    let resolveDenied!: (response: StubResponse) => void
    const nextRead = new Promise<StubResponse>((resolve) => {
      resolveDenied = resolve
    })
    const fetchSpy = vi
      .fn<Parameters<typeof fetch>, Promise<StubResponse>>()
      .mockResolvedValueOnce(jsonResponse(pageRead))
      .mockReturnValue(nextRead)
    vi.stubGlobal('fetch', fetchSpy)
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    })
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(
        AuthContext.Provider,
        { value: auth },
        createElement(QueryClientProvider, { client }, children)
      )
    const page = localizedPage()
    const firstMount = render(page, { wrapper })
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Owner private Page' })).toBeInTheDocument()
    )
    expect(screen.getByText('Owner private body')).toBeInTheDocument()
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    firstMount.unmount()
    expect(
      client.getQueryData(
        artifactQueryKeys.revision(VALID_REVISION_REF, {
          userId: 'owner-a',
          workspaceId: 'workspace-a',
        })
      )
    ).toEqual(pageRead)
    render(page, { wrapper })
    expect(screen.queryByText('Owner private Page')).not.toBeInTheDocument()
    expect(screen.queryByText('Owner private body')).not.toBeInTheDocument()
    // Red until the sentence is text inside the status again; the privacy checks below still run.
    expect.soft(screen.queryByText('Loading page')).toBeInTheDocument()
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2))
    expect(String(fetchSpy.mock.calls[1][0])).toContain(`/api/artifacts/${VALID_REVISION_REF}`)
    expect(screen.queryByText('Owner private Page')).not.toBeInTheDocument()
    expect(screen.queryByText('Owner private body')).not.toBeInTheDocument()

    await act(async () => {
      resolveDenied(denied(404))
    })
    await waitFor(() =>
      expect(
        screen.getByText('This page does not exist, or you do not have access to it.')
      ).toBeInTheDocument()
    )
    expect(screen.queryByText('Owner private Page')).not.toBeInTheDocument()
    expect(screen.queryByText('Owner private body')).not.toBeInTheDocument()
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('PPW-602-T02/T04 revalidates a cached child on Page reopen and hides its DOCX download before neutral denial', async () => {
    const auth = authenticated('owner-a')
    authTransport.session = auth.session
    setActiveWorkspaceId('owner-a', 'workspace-a')
    const childRevisionRef = '4f2b7a10-9c4d-4e5f-8a6b-1d2c3e4f5a6b'
    const childArtifactRef = 'art_childdocument'
    const childRead: ArtifactRevisionRead = {
      receipt: {
        ...receipt,
        artifact_ref: childArtifactRef,
        revision_ref: childRevisionRef,
        outputs: [{ format: 'docx', state: 'ready', output_ref: 'out_childdocx' }],
      },
      source_json: { schema: 'document.v1' },
      instance: { title: 'Private child document' },
      revision: { template_pin: null, created_at: null },
    }
    const pageRead = {
      receipt,
      source_json: {
        schema: 'page.v1',
        template: 'custom',
        title: 'Allowed parent Page',
        sections: [
          {
            kind: 'document',
            artifact_ref: childArtifactRef,
            revision_ref: childRevisionRef,
            text: 'Private child caption',
          },
        ],
      },
      instance: { title: 'Allowed parent Page' },
    }
    let resolveDenied!: (response: StubResponse) => void
    const nextChildRead = new Promise<StubResponse>((resolve) => {
      resolveDenied = resolve
    })
    let parentReads = 0
    let childReads = 0
    const fetchSpy = vi.fn<Parameters<typeof fetch>, Promise<StubResponse>>(async (url) => {
      if (String(url).endsWith(`/api/artifacts/${VALID_REVISION_REF}`)) {
        parentReads += 1
        return jsonResponse(pageRead)
      }
      if (String(url).endsWith(`/api/artifacts/${childRevisionRef}`)) {
        childReads += 1
        return childReads === 1 ? jsonResponse(childRead) : nextChildRead
      }
      throw new Error(`Unexpected artifact request: ${String(url)}`)
    })
    vi.stubGlobal('fetch', fetchSpy)
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    })
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(
        AuthContext.Provider,
        { value: auth },
        createElement(QueryClientProvider, { client }, children)
      )
    const page = localizedPage()
    const firstMount = render(page, { wrapper })
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Download DOCX' })).toBeInTheDocument()
    )
    expect(screen.getByText('Private child caption')).toBeInTheDocument()
    expect(parentReads).toBe(1)
    expect(childReads).toBe(1)

    firstMount.unmount()
    expect(
      client.getQueryData(
        artifactQueryKeys.revision(childRevisionRef, {
          userId: 'owner-a',
          workspaceId: 'workspace-a',
        })
      )
    ).toEqual(childRead)
    render(page, { wrapper })
    expect(screen.queryByRole('button', { name: 'Download DOCX' })).not.toBeInTheDocument()
    expect(screen.queryByText('Private child caption')).not.toBeInTheDocument()
    await waitFor(() => {
      expect(parentReads).toBe(2)
      expect(childReads).toBe(2)
      expect(screen.getByRole('heading', { name: 'Allowed parent Page' })).toBeInTheDocument()
    })
    expect(screen.getByRole('heading', { name: 'Allowed parent Page' })).toBeInTheDocument()
    expect(screen.getByText('Loading content')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Download DOCX' })).not.toBeInTheDocument()

    await act(async () => {
      resolveDenied(denied(404))
    })
    await waitFor(() => expect(screen.getByText('Content not available.')).toBeInTheDocument())
    expect(screen.getByRole('heading', { name: 'Allowed parent Page' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Download DOCX' })).not.toBeInTheDocument()
    expect(screen.queryByText('Private child caption')).not.toBeInTheDocument()
    expect(fetchSpy).toHaveBeenCalledTimes(4)
  })

  it.each(['user', 'workspace'] as const)(
    'PPW-602-T03 client cache: hides the private Page immediately on a %s switch and reads the new scope before neutral denial',
    async (change) => {
      let auth = authenticated('owner-a')
      authTransport.session = auth.session
      setActiveWorkspaceId('owner-a', 'workspace-a')
      setActiveWorkspaceId('owner-b', 'workspace-b')
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(
          AuthContext.Provider,
          { value: auth },
          createElement(QueryClientProvider, { client }, children)
        )
      let resolveDenied!: (response: StubResponse) => void
      const nextRead = new Promise<StubResponse>((resolve) => {
        resolveDenied = resolve
      })
      const fetchSpy = vi
        .fn<Parameters<typeof fetch>, Promise<StubResponse>>()
        .mockResolvedValueOnce(
          jsonResponse({
            receipt,
            source_json: {
              schema: 'page.v1',
              template: 'custom',
              title: 'Owner A private Page',
              sections: [{ kind: 'text', text: 'Owner A private body' }],
            },
            instance: { title: 'Owner A private Page' },
          })
        )
        .mockReturnValue(nextRead)
      vi.stubGlobal('fetch', fetchSpy)
      const page = localizedPage()
      const view = render(page, { wrapper })
      await waitFor(() =>
        expect(screen.getByRole('heading', { name: 'Owner A private Page' })).toBeInTheDocument()
      )
      expect(screen.getByText('Owner A private body')).toBeInTheDocument()
      expect(fetchSpy).toHaveBeenCalledTimes(1)

      act(() => {
        if (change === 'user') {
          auth = authenticated('owner-b')
          auth.session!.access_token = 'owner-b-token'
          authTransport.session = auth.session
          view.rerender(page)
        } else {
          setActiveWorkspaceId('owner-a', 'workspace-b')
        }
      })
      expect(screen.queryByText('Owner A private Page')).not.toBeInTheDocument()
      expect(screen.queryByText('Owner A private body')).not.toBeInTheDocument()
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2))
      const [url, init] = fetchSpy.mock.calls[1]
      expect(String(url)).toContain(`/api/artifacts/${VALID_REVISION_REF}`)
      expect(init).toMatchObject({
        cache: 'no-store',
        headers: {
          Authorization: change === 'user' ? 'Bearer owner-b-token' : 'Bearer test-session',
          'X-SARA-Tenant-ID': 'workspace-b',
        },
      })

      await act(async () => {
        resolveDenied(denied(404))
      })
      await waitFor(() =>
        expect(
          screen.getByText('This page does not exist, or you do not have access to it.')
        ).toBeInTheDocument()
      )
      expect(screen.queryByText('Owner A private Page')).not.toBeInTheDocument()
      expect(screen.queryByText('Owner A private body')).not.toBeInTheDocument()
    }
  )

  it('does not reveal a ready private read to another user and performs their own authorized GET', async () => {
    vi.useFakeTimers()
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(privateRead('Owner A private')))
      .mockResolvedValue(denied())
    vi.stubGlobal('fetch', fetchSpy)
    const view = mountRevision()
    await flush()
    expect(view.result.current.first.data?.instance.title).toBe('Owner A private')
    view.setAuth(authenticated('owner-b'))
    expect(view.result.current.first.data).toBeUndefined()
    await flush(10_000)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(view.result.current.first.isError).toBe(true)
    expect(view.result.current.first.data).toBeUndefined()
  })

  it.each([401, 403, 404])(
    'hides retained ready data after a %s and stops retries and polling',
    async (status) => {
      vi.useFakeTimers()
      const fetchSpy = vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(privateRead('Private')))
        .mockResolvedValue(denied(status))
      vi.stubGlobal('fetch', fetchSpy)
      const view = mountRevision()
      await flush()
      act(() => {
        void view.result.current.first.refetch()
      })
      await flush(10_000)
      expect(view.result.current.first.data).toBeUndefined()
      expect(view.result.current.first.isError).toBe(true)
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    }
  )

  it('stops a first forbidden read instead of polling permission failures', async () => {
    vi.useFakeTimers()
    const fetchSpy = stubFetch(denied())
    const view = mountRevision()
    await flush(12_000)
    expect(view.result.current.first.isError).toBe(true)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('blanks cached private data during auth loading and after signout', async () => {
    vi.useFakeTimers()
    const fetchSpy = stubFetch(jsonResponse(privateRead('Private')))
    const view = mountRevision()
    await flush()
    view.setAuth({ ...authenticated('owner-a'), loading: true })
    expect(view.result.current.first.data).toBeUndefined()
    view.setAuth({ ...authenticated('owner-a'), user: null, session: null })
    expect(view.result.current.first.data).toBeUndefined()
    await flush(10_000)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('aborts an old scope request and does not cache its late response under the new user', async () => {
    vi.useFakeTimers()
    let resolveOld!: (response: StubResponse) => void
    const oldResponse = new Promise<StubResponse>((resolve) => {
      resolveOld = resolve
    })
    const fetchSpy = vi
      .fn()
      .mockReturnValueOnce(oldResponse)
      .mockResolvedValue(jsonResponse(privateRead('Owner B')))
    vi.stubGlobal('fetch', fetchSpy)
    const view = mountRevision()
    await flush()
    const oldSignal = fetchSpy.mock.calls[0][1].signal as AbortSignal | undefined
    view.setAuth(authenticated('owner-b'))
    await flush()
    expect(oldSignal?.aborted).toBe(true)
    resolveOld(jsonResponse(privateRead('Owner A private')))
    await flush()
    expect(view.result.current.first.data?.instance.title).toBe('Owner B')
    expect(
      view.client
        .getQueryCache()
        .getAll()
        .some(
          (query) =>
            (query.state.data as ReturnType<typeof privateRead> | undefined)?.instance.title ===
            'Owner A private'
        )
    ).toBe(false)
  })

  it('partitions a mounted workspace change using the existing selection event and headers', async () => {
    vi.useFakeTimers()
    setActiveWorkspaceId('owner-a', 'workspace-a')
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(privateRead('Workspace A')))
      .mockResolvedValue(jsonResponse(privateRead('Workspace B')))
    vi.stubGlobal('fetch', fetchSpy)
    const view = mountRevision()
    await flush()
    act(() => {
      setActiveWorkspaceId('owner-a', 'workspace-b')
    })
    expect(view.result.current.first.data).toBeUndefined()
    await flush()
    expect(view.result.current.first.data?.instance.title).toBe('Workspace B')
    expect(fetchSpy.mock.calls[1][1].headers['X-SARA-Tenant-ID']).toBe('workspace-b')
  })

  it('deduplicates same-user viewers, reuses their ready cache, and keeps live-to-terminal pacing', async () => {
    vi.useFakeTimers()
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(privateRead('Live', 'rendering')))
      .mockResolvedValue(jsonResponse(privateRead('Ready')))
    vi.stubGlobal('fetch', fetchSpy)
    const view = mountRevision(authenticated('owner-a'), true)
    await flush()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(view.result.current.second.data).toBe(view.result.current.first.data)
    await flush(ARTIFACT_POLL_INTERVAL_MS + 1)
    expect(view.result.current.first.data?.instance.title).toBe('Ready')
    await flush(10_000)
    const freshViewer = renderHook(() => useArtifactRevision(VALID_REVISION_REF), {
      wrapper: view.wrapper,
    })
    await flush()
    expect(freshViewer.result.current.data).toBe(view.result.current.first.data)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(view.result.current.second.data).toBe(view.result.current.first.data)
  })
})

describe('refreshArtifactPreview', () => {
  it('replaces an initial pre-seal GET and refreshes only the exact authorized active revision', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const scope = { userId: 'reader', workspaceId: 'workspace-a' }
    const key = artifactQueryKeys.revision(VALID_REVISION_REF, scope)
    const foreignKey = artifactQueryKeys.revision(VALID_REVISION_REF, { ...scope, workspaceId: 'workspace-b' })
    const otherKey = artifactQueryKeys.revision('other-revision', scope)
    client.setQueryData(foreignKey, 'foreign')
    client.setQueryData(otherKey, 'other')
    let initialSignal: AbortSignal | undefined
    const read = vi.fn(({ signal }: { signal: AbortSignal }): Promise<string> => {
      if (read.mock.calls.length === 1) {
        initialSignal = signal
        return new Promise(() => {})
      }
      return Promise.resolve('sealed-png')
    })
    const observer = new QueryObserver(client, { queryKey: key, queryFn: read })
    const unsubscribe = observer.subscribe(() => {})
    expect(read).toHaveBeenCalledOnce()
    expect(client.getQueryData(key)).toBeUndefined()
    await refreshArtifactPreview(client, VALID_REVISION_REF, scope, () => true)
    expect(initialSignal?.aborted).toBe(true)
    expect(read).toHaveBeenCalledTimes(2)
    expect(client.getQueryData(key)).toBe('sealed-png')
    expect(client.getQueryState(foreignKey)?.isInvalidated).toBe(false)
    expect(client.getQueryState(otherKey)?.isInvalidated).toBe(false)
    unsubscribe()
    client.clear()
  })

  it('ignores a revoked scope before cancellation and before refetch', async () => {
    const client = new QueryClient()
    const scope = { userId: 'reader', workspaceId: null }
    const cancel = vi.spyOn(client, 'cancelQueries')
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    await refreshArtifactPreview(client, VALID_REVISION_REF, scope, () => false)
    expect(cancel).not.toHaveBeenCalled()
    let current = true
    cancel.mockImplementation(async () => { current = false })
    await refreshArtifactPreview(client, VALID_REVISION_REF, scope, () => current)
    expect(invalidate).not.toHaveBeenCalled()
    client.clear()
  })
})
