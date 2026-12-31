import React from 'react'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { expect, it, vi } from 'vitest'
import type { TodayDeferredResponse, TodayResponse } from '@sara/contracts'

vi.mock('@/lib/active-workspace', () => ({
  ACTIVE_WORKSPACE_CHANGE_EVENT: 'scope-change',
  getActiveWorkspaceId: () => 'tenant',
}))
vi.mock('@/lib/supabase/auth-context', () => ({
  useAuth: () => ({ user: { id: 'owner' }, loading: false, session: null }),
}))
vi.mock('@/lib/api/today', () => ({
  getToday: vi.fn(),
  getTodayPart: vi.fn(),
  TodayApiRequestError: class extends Error {
    constructor(message: string, readonly status: number) { super(message) }
  },
}))

import { getToday, getTodayPart, TodayApiRequestError } from '@/lib/api/today'
import { useToday, todayQueryKey } from './use-today'
import { emptyTodayPage } from './empty-page'

const response = (snapshot?: string): TodayResponse => ({
  page: emptyTodayPage(),
  as_of: '2026-11-10T12:00:00Z',
  state: 'ready', stale_since: null, parts: {}, source_reads: 0,
  ...(snapshot ? { deferred: { snapshot, parts: {
    done: { path: 'page.done', href: 'done', item_count: 1, initial_count: 0 },
    learned: { path: 'page.learned', href: 'learned', item_count: 1, initial_count: 0 },
  } } } : {}),
})

it('cancels a conflicted batch before the new initial answer arrives and ignores late responses', async () => {
  const old = response('old')
  const fresh = response()
  fresh.page.greeting.name = 'Fresh page'
  let resolveFresh!: (value: TodayResponse) => void
  vi.mocked(getToday).mockResolvedValueOnce(old).mockImplementationOnce(
    () => new Promise(resolve => { resolveFresh = resolve }),
  )
  let rejectDone!: (error: unknown) => void
  let resolveLate!: (value: TodayDeferredResponse) => void
  const signals: AbortSignal[] = []
  vi.mocked(getTodayPart).mockImplementation(({ href, signal }) => {
    signals.push(signal!)
    return new Promise((resolve, reject) => {
      if (href === 'done') rejectDone = reject
      else resolveLate = resolve
    })
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const hook = renderHook(() => useToday(), { wrapper })
  try {
    await waitFor(() => expect(getTodayPart).toHaveBeenCalledTimes(2))
    await act(async () => rejectDone(new TodayApiRequestError('Page rebuilt', 409)))
    await waitFor(() => expect(getToday).toHaveBeenCalledTimes(2))
    // The refreshed initial response is still pending: cancellation must be immediate.
    expect(signals.every(signal => signal.aborted)).toBe(true)
    await act(async () => resolveLate({
      part: 'learned', path: 'page.learned', snapshot: 'old', value: [],
      as_of: old.as_of, state: old.state, source_reads: 0,
    }))
    expect(client.getQueryData(todayQueryKey('owner', 'tenant'))).toEqual(old)
    await act(async () => resolveFresh(fresh))
    await waitFor(() => expect(hook.result.current.data?.page.greeting.name).toBe('Fresh page'))
    expect(getToday).toHaveBeenCalledTimes(2)
    expect(hook.result.current.failed).toBe(false)
    expect(hook.result.current.pending.size).toBe(0)
  } finally {
    hook.unmount()
    client.clear()
  }
})
