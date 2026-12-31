import React from 'react'
import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TodayResponse } from '@sara/contracts'

const user = { id: 'owner' }
vi.mock('@/lib/active-workspace', () => ({ ACTIVE_WORKSPACE_CHANGE_EVENT: 'scope-change', getActiveWorkspaceId: () => 'tenant' }))
vi.mock('@/lib/supabase/auth-context', () => ({ useAuth: () => ({ user, loading: false, session: null }) }))
vi.mock('@/lib/api/start', () => ({ recordStartVisit: vi.fn(async () => undefined) }))
vi.mock('@/lib/api/today', () => ({ getToday: vi.fn(), getTodayPage: vi.fn() }))

import { getToday } from '@/lib/api/today'
import { useToday, todayQueryKey } from './use-today'
import { emptyTodayPage } from './empty-page'

const answer = (edition: string, refreshing: boolean, recent: string[] = []): TodayResponse => ({
  page: { ...emptyTodayPage(), atHand: { ...emptyTodayPage().atHand, recent: recent.map(id => ({ id })) as never } },
  as_of: edition, state: 'ready', stale_since: null, parts: {}, source_reads: 0,
  pagination: { edition, totals: {}, omitted: [], item_ids: [], full_href: '' },
  ...(refreshing ? { refreshing: { as_of: '2026-12-23T17:00:00Z' } } : {}),
})
const old = '2026-12-23T17:00:00Z', fresh = '2026-12-24T08:00:00Z'
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
const open = () => renderHook(() => useToday(), { wrapper: ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> })
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

beforeEach(() => { vi.useFakeTimers(); vi.mocked(getToday).mockReset(); client.clear(); window.localStorage.clear() })
afterEach(() => { vi.useRealTimers() })

it('fetches the finished stand by itself, keeps loaded rows until then, and then stops asking', async () => {
  vi.mocked(getToday).mockResolvedValueOnce(answer(old, true, ['a'])).mockResolvedValueOnce(answer(old, true, ['a']))
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValue(answer(fresh, false, ['b']))
  const hook = open()
  await pass(10)
  expect(hook.result.current.data?.refreshing).toEqual({ as_of: old })
  // The reader has opened more rows of the shown stand.
  act(() => { client.setQueryData(todayQueryKey('owner', 'tenant'), answer(old, true, ['a', 'more'])) })
  await pass(3_100)
  expect(getToday).toHaveBeenCalledTimes(2)
  expect(hook.result.current.data?.page.atHand.recent).toHaveLength(2)
  await pass(3_100)
  expect(hook.result.current.data?.as_of).toBe(old)
  await pass(10_000)
  expect(hook.result.current.data).toMatchObject({ as_of: fresh })
  expect(hook.result.current.data?.refreshing).toBeUndefined()
  const asked = vi.mocked(getToday).mock.calls.length
  await pass(600_000)
  expect(getToday).toHaveBeenCalledTimes(asked)
  hook.unmount()
})

it('does not ask while nobody looks, and never without a running rebuild', async () => {
  const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  vi.mocked(getToday).mockResolvedValue(answer(old, true))
  const hook = open()
  await pass(60_000)
  expect(getToday).toHaveBeenCalledTimes(1)
  visible.mockRestore()
  await pass(60_000)
  expect(vi.mocked(getToday).mock.calls.length).toBeGreaterThan(1)
  hook.unmount()
})

it('replaces raw items when the overview arrives for the same raw snapshot', async () => {
  const page = answer(old, false)
  const published = { ...page, page: { ...page.page, items: [{ id: 'editorial:one' }] } } as TodayResponse
  vi.mocked(getToday).mockResolvedValueOnce({ ...page, editorial_status: 'preparing' })
    .mockResolvedValue({ ...published, editorial_status: 'available' })
  const hook = open()
  await pass(10)
  await pass(3_100)
  expect(hook.result.current.data?.page.items).toEqual([{ id: 'editorial:one' }])
  hook.unmount()
})
