import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import navigation from '../../../messages/en/navigation.json'
import { ChatApiRequestError } from '@/lib/chat-queries'

import {
  CHAT_DATE_GROUPS,
  chatThreadActivityAt,
  groupChatRecents,
  resolveChatDateGroup,
  THREAD_UNDO_WINDOW_MS,
  useChatRecents,
  type ChatDateGroup,
  type ChatRecentsCopy,
} from './chat-recents'
import type { GlobalNavigationContextItem } from '@/design-system/layout/GlobalNavigation'

type MockThread = {
  id: string
  title: string | null
  created_at: string | null
  updated_at: string | null
  last_message: { content: string | null; created_at: string | null } | null
}

const state = vi.hoisted(() => ({
  search: '',
  pinnedThreads: [] as MockThread[],
  pinsQuery: {} as Record<string, unknown>,
  threads: [] as Array<{
    id: string
    title: string | null
    last_message: { content: string | null } | null
  }>,
}))

const mocks = vi.hoisted(() => ({
  router: { push: vi.fn() },
  dismiss: vi.fn(),
  toast: vi.fn(),
  updateThread: vi.fn(),
  deleteThread: vi.fn(),
  flushDelete: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => mocks.router,
  useSearchParams: () => new URLSearchParams(state.search),
}))

vi.mock('@/lib/toast', () => ({ useToast: () => ({ toast: mocks.toast }) }))

// Transport only, as in ChatHistorySheet.recents.test.tsx: what this file checks is what the read model
// does with the threads it is handed, not how they are fetched.
vi.mock('@/lib/chat-queries', () => ({
  ChatApiRequestError: class extends Error {
    constructor(message: string, readonly status: number, readonly payload: unknown) { super(message) }
  },
  usePinnedChatThreads: () => ({ data: state.pinnedThreads, isFetching: false, isError: false, failureCount: 0, refetch: vi.fn(), ...state.pinsQuery }),
  chatQueryKeys: { threads: ['chat', 'threads'] },
  renameThreadInCache: vi.fn(),
  useInfiniteChatThreads: (options: { archived?: boolean; limit?: number }) => ({
    data: { pages: [{ threads: options.archived ? [] : state.threads }] },
  }),
  useUpdateThread: () => ({ mutate: mocks.updateThread }),
  useSetThreadSharing: () => ({ mutateAsync: vi.fn() }),
  useDeleteThread: () => ({ mutate: mocks.deleteThread, mutateAsync: mocks.flushDelete }),
  // The organization query partitions its cache by tenant like every other chat query.
  useCurrentChatTenantId: () => ({ data: 'tenant-1', isSuccess: true }),
}))

// Pinned so a bucket never depends on the host's own timezone, which is what the hook reads.
vi.mock('@/lib/locale-cookie', () => ({
  resolveClientTimezone: () => 'UTC',
  subscribeToTimezoneChange: () => () => undefined,
}))

/**
 * The headings the shell resolves from its catalogue, spelled out here. The hook and the section
 * both carry no locale, so the words are data handed in by the caller — these stand in for the
 * caller's `navigation.context.groups.*`.
 */
const groupLabels: Readonly<Record<ChatDateGroup, string>> = {
  today: 'Today',
  yesterday: 'Yesterday',
  week: 'This week',
  earlier: 'Earlier',
}

/** 2027-01-01 is a Friday, so the Monday of its week is 2026-12-28. */
const NOW = new Date('2027-01-01T12:00:00Z')

/**
 * The read model now carries the organization query, so it needs a query client around it even
 * in a hook-only test. The organization transport is not mocked: with no fetch in jsdom the query
 * simply settles as an error, which is exactly the "no pins and folders here" state.
 */
function renderRecents(
  callback: () => ReturnType<typeof useChatRecents>,
  options?: Parameters<typeof renderHook>[1]
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return renderHook(callback, {
    ...options,
    wrapper: ({ children }: { children: React.ReactNode }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children),
  })
}

const copy = { ...navigation.context.rail, ...navigation.context } as ChatRecentsCopy

const item = (id: string): GlobalNavigationContextItem => ({
  id,
  href: `/chat?conversation=${id}`,
  title: id,
})

const thread = (id: string, at: string | null, title = id): MockThread => ({
  id,
  title,
  created_at: at,
  updated_at: at,
  last_message: at ? { content: `${title} body`, created_at: at } : null,
})

describe('resolveChatDateGroup', () => {
  it('buckets the new-year boundary by the reader’s own calendar day, not by the year', () => {
    expect(resolveChatDateGroup('2027-01-01T00:30:00Z', NOW, 'UTC')).toBe('today')
    expect(resolveChatDateGroup('2026-12-31T23:59:59Z', NOW, 'UTC')).toBe('yesterday')
    // Monday of the reader's current week, and the day before it.
    expect(resolveChatDateGroup('2026-12-28T00:00:00Z', NOW, 'UTC')).toBe('week')
    expect(resolveChatDateGroup('2026-12-30T09:00:00Z', NOW, 'UTC')).toBe('week')
    expect(resolveChatDateGroup('2026-12-27T23:59:59Z', NOW, 'UTC')).toBe('earlier')
  })

  it('reads the day in the reader’s timezone, so 23:30 UTC is not the same day everywhere', () => {
    const lateEveningUtc = '2026-12-31T23:30:00Z'

    expect(resolveChatDateGroup(lateEveningUtc, NOW, 'UTC')).toBe('yesterday')
    // Vienna is UTC+1 in winter: the same instant is already 00:30 on New Year's Day there.
    expect(resolveChatDateGroup(lateEveningUtc, NOW, 'Europe/Vienna')).toBe('today')
  })

  it('takes “yesterday” over “this week” when yesterday belonged to the previous week', () => {
    const sunday = new Date('2026-12-28T12:00:00Z') // a Monday: its week starts the same day

    expect(resolveChatDateGroup('2026-12-27T09:00:00Z', sunday, 'UTC')).toBe('yesterday')
  })

  it('accepts an epoch number as well as an ISO string', () => {
    expect(resolveChatDateGroup(Date.parse('2026-12-31T12:00:00Z'), NOW, 'UTC')).toBe('yesterday')
  })

  it('reads a clock ahead of the server as today rather than as something older than it looks', () => {
    expect(resolveChatDateGroup('2027-06-01T09:00:00Z', NOW, 'UTC')).toBe('today')
  })

  it('returns null instead of guessing a bucket for a value it cannot read', () => {
    expect(resolveChatDateGroup(null, NOW, 'UTC')).toBeNull()
    expect(resolveChatDateGroup(undefined, NOW, 'UTC')).toBeNull()
    expect(resolveChatDateGroup('', NOW, 'UTC')).toBeNull()
    expect(resolveChatDateGroup('not a timestamp', NOW, 'UTC')).toBeNull()
    // A broken timezone cookie is a broken cookie, not a broken conversation.
    expect(resolveChatDateGroup('2026-12-31T12:00:00Z', NOW, 'Mars/Olympus')).toBeNull()
  })
})

describe('chatThreadActivityAt', () => {
  it('prefers the thread’s own update, then its last message, then its creation', () => {
    expect(
      chatThreadActivityAt({
        updated_at: '2027-01-01T10:00:00Z',
        created_at: '2026-01-01T10:00:00Z',
        last_message: { created_at: '2026-12-31T10:00:00Z' },
      })
    ).toBe('2027-01-01T10:00:00Z')
    expect(
      chatThreadActivityAt({
        updated_at: null,
        created_at: '2026-01-01T10:00:00Z',
        last_message: { created_at: '2026-12-31T10:00:00Z' },
      })
    ).toBe('2026-12-31T10:00:00Z')
    expect(
      chatThreadActivityAt({ updated_at: null, created_at: '2026-01-01T10:00:00Z', last_message: null })
    ).toBe('2026-01-01T10:00:00Z')
  })

  it('reports null when the read model carries no timestamp at all', () => {
    expect(chatThreadActivityAt({ updated_at: null, created_at: null, last_message: null })).toBeNull()
  })
})

describe('groupChatRecents', () => {
  it('partitions every row into exactly one bucket and orders the buckets newest first', () => {
    const groups = groupChatRecents(
      [
        { item: item('earlier-row'), at: '2026-12-20T08:00:00Z' },
        { item: item('today-row'), at: '2027-01-01T08:00:00Z' },
        { item: item('week-row'), at: '2026-12-29T08:00:00Z' },
        { item: item('yesterday-row'), at: '2026-12-31T08:00:00Z' },
      ],
      groupLabels,
      NOW,
      'UTC'
    )

    expect(groups.map((group) => group.key)).toEqual([...CHAT_DATE_GROUPS])
    expect(groups.flatMap((group) => group.items.map((row) => row.id))).toEqual([
      'today-row',
      'yesterday-row',
      'week-row',
      'earlier-row',
    ])
    expect(groups.map((group) => group.label)).toEqual([
      'Today',
      'Yesterday',
      'This week',
      'Earlier',
    ])
  })

  it('drops the whole grouping when one row has no usable timestamp — and never the row', () => {
    const entries = [
      { item: item('dated'), at: '2027-01-01T08:00:00Z' },
      { item: item('undated'), at: null },
    ]

    // No honest bucket exists for the undated row, so the buckets go away entirely instead of
    // quietly hiding it (UI-007: a visible collection says the truth about what it holds).
    expect(groupChatRecents(entries, groupLabels, NOW, 'UTC')).toEqual([])
  })

  it('omits a bucket with no rows instead of drawing an empty heading with a zero', () => {
    const groups = groupChatRecents(
      [
        { item: item('today-a'), at: '2027-01-01T08:00:00Z' },
        { item: item('today-b'), at: '2027-01-01T09:00:00Z' },
      ],
      groupLabels,
      NOW,
      'UTC'
    )

    expect(groups).toEqual([{ key: 'today', label: 'Today', items: [item('today-a'), item('today-b')] }])
  })

  it('returns no groups for a caller that passed no headings, so the flat list is what renders', () => {
    const entries = [{ item: item('today-row'), at: '2027-01-01T08:00:00Z' }]

    expect(groupChatRecents(entries, null, NOW, 'UTC')).toEqual([])
    expect(groupChatRecents(entries, undefined, NOW, 'UTC')).toEqual([])
    expect(groupChatRecents([], groupLabels, NOW, 'UTC')).toEqual([])
  })
})

describe('useChatRecents date grouping', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    state.search = ''
  })

  afterEach(() => {
    vi.useRealTimers()
    state.threads = []
    state.pinnedThreads = []
    state.pinsQuery = {}
  })

  it('reports the pins as loading during the first attempt only', () => {
    state.pinsQuery = { data: undefined, isFetching: true }
    const { result } = renderRecents(() => useChatRecents('Untitled', copy, undefined, groupLabels))
    expect(result.current.pinsLoading).toBe(true)
    expect(result.current.pinLoadError).toBe(false)
  })

  it('never reports loading while a failed first attempt is retrying or data is present', () => {
    state.pinsQuery = { data: undefined, isFetching: true, failureCount: 1 }
    const retrying = renderRecents(() => useChatRecents('Untitled', copy, undefined, groupLabels))
    expect(retrying.result.current.pinsLoading).toBe(false)
    state.pinsQuery = { data: [], isFetching: true }
    const refetching = renderRecents(() => useChatRecents('Untitled', copy, undefined, groupLabels))
    expect(refetching.result.current.pinsLoading).toBe(false)
  })

  it('keeps older pins outside the first twenty recent rows and deduplicates overlapping pins', () => {
    state.threads = Array.from({ length: 20 }, (_, i) => thread(`recent-${i}`, '2027-01-01T08:00:00Z'))
    state.pinnedThreads = [
      { ...thread('old-pin', '2026-10-10T08:00:00Z'), context_type: null } as MockThread,
      thread('recent-0', '2026-10-09T08:00:00Z', 'Stale cached title'),
    ]
    const { result } = renderRecents(() => useChatRecents('Untitled', copy, undefined, groupLabels))
    expect(result.current.railRows).toHaveLength(21)
    expect(result.current.items.find(row => row.id === 'old-pin')?.title).toBe('old-pin')
    expect(result.current.items.filter(row => row.id === 'recent-0')).toHaveLength(1)
    expect(result.current.items.find(row => row.id === 'recent-0')?.title).toBe('recent-0')
  })

  it('keeps every row in the flat list when one thread has no timestamp to group by', () => {
    state.threads = [
      thread('dated-today', '2027-01-01T08:00:00Z'),
      thread('undated', null),
      thread('dated-yesterday', '2026-12-31T08:00:00Z'),
    ]

    const { result } = renderRecents(() => useChatRecents('Untitled', copy, undefined, groupLabels))

    expect(result.current.groups).toEqual([])
    // The grouping is what is lost, never a conversation.
    expect(result.current.items.map((row) => row.id)).toEqual([
      'dated-today',
      'undated',
      'dated-yesterday',
    ])
  })

  it('regroups from the filtered rows, so a search reaches every bucket and hides nothing else', () => {
    state.threads = [
      thread('report-today', '2027-01-01T08:00:00Z', 'Q4 report draft'),
      thread('report-earlier', '2026-11-02T08:00:00Z', 'Report archive'),
      thread('unrelated-today', '2027-01-01T09:00:00Z', 'Lunch order'),
      thread('unrelated-week', '2026-12-29T09:00:00Z', 'Standup notes'),
    ]

    const { result } = renderRecents(() => useChatRecents('Untitled', copy, undefined, groupLabels))

    expect(result.current.groups.map((group) => group.key)).toEqual([
      'today',
      'week',
      'earlier',
    ])

    act(() => result.current.search.onValueChange('report'))

    // One match sits in "today" and one in "earlier": the filter is applied to the rows before
    // they are bucketed, so the buckets are rebuilt from the filtered list rather than searched
    // bucket by bucket, and the two non-matching rows are gone from both views.
    expect(result.current.groups.map((group) => group.key)).toEqual(['today', 'earlier'])
    expect(result.current.groups.flatMap((group) => group.items.map((row) => row.id))).toEqual([
      'report-today',
      'report-earlier',
    ])
    expect(result.current.items.map((row) => row.id)).toEqual(['report-today', 'report-earlier'])
  })

  it('renders the flat list unchanged for a caller that passes no headings', () => {
    state.threads = [
      thread('today-row', '2027-01-01T08:00:00Z'),
      thread('earlier-row', '2026-11-02T08:00:00Z'),
    ]

    const { result } = renderRecents(() => useChatRecents('Untitled', copy))

    expect(result.current.groups).toEqual([])
    expect(result.current.items.map((row) => row.id)).toEqual(['today-row', 'earlier-row'])
  })
})

describe('useChatRecents archive, delete and undo', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    vi.clearAllMocks()
    mocks.toast.mockReturnValue({ dismiss: mocks.dismiss })
    state.search = 'conversation=open'
    state.threads = [thread('open', '2027-01-01T08:00:00Z'), thread('other', '2027-01-01T07:00:00Z')]
    window.history.replaceState(null, '', '/chat?conversation=open')
  })
  afterEach(() => {
    vi.useRealTimers()
    state.threads = []
    window.history.replaceState(null, '', '/')
  })
  const recents = () => renderRecents(() => useChatRecents('Untitled', copy)).result
  /** What the toast's button does when it is pressed, long after the render it was made in. */
  const pressUndo = () => act(() => { mocks.toast.mock.calls.at(-1)![0].action.props.onClick() })

  it('archives at once, says so by name, and the button of the toast writes the opposite', () => {
    const result = recents()
    act(() => result.current.onRemoveThread('other', 'archived', 'Offers'))
    expect(mocks.updateThread).toHaveBeenLastCalledWith({ id: 'other', data: { is_archived: true } }, expect.anything())
    expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Archived: Offers', duration: THREAD_UNDO_WINDOW_MS }))
    expect(result.current.items.map((row) => row.id)).toEqual(['open'])
    expect(mocks.router.push).not.toHaveBeenCalled()

    pressUndo()
    expect(mocks.updateThread).toHaveBeenLastCalledWith({ id: 'other', data: { is_archived: false } }, expect.anything())
    expect(result.current.items.map((row) => row.id)).toEqual(['open', 'other'])
  })

  it('sends a delete only when the toast is gone, and never after its button', () => {
    const result = recents()
    act(() => result.current.onRemoveThread('other', 'deleted', 'Offers'))
    act(() => { vi.advanceTimersByTime(THREAD_UNDO_WINDOW_MS - 1) })
    expect(mocks.deleteThread).not.toHaveBeenCalled()
    expect(mocks.dismiss).not.toHaveBeenCalled()
    pressUndo()
    act(() => { vi.advanceTimersByTime(THREAD_UNDO_WINDOW_MS) })
    expect(mocks.deleteThread).not.toHaveBeenCalled()

    mocks.dismiss.mockClear()
    act(() => result.current.onRemoveThread('other', 'deleted', 'Offers'))
    act(() => { vi.advanceTimersByTime(THREAD_UNDO_WINDOW_MS) })
    expect(mocks.dismiss).toHaveBeenCalledOnce()
    expect(mocks.deleteThread).toHaveBeenCalledWith('other', expect.anything())
    // Too late: the button does nothing any more.
    pressUndo()
    expect(mocks.updateThread).not.toHaveBeenCalled()
  })

  it('explains the scratchpad refusal only for the matching chat deletion error', () => {
    const result = recents()
    act(() => result.current.onRemoveThread('other', 'deleted', 'Offers'))
    act(() => { vi.advanceTimersByTime(THREAD_UNDO_WINDOW_MS) })
    const { onError } = mocks.deleteThread.mock.calls.at(-1)![1]
    const denied = (code: string) => new ChatApiRequestError('Denied', 403,
      { error: { code, message: 'Denied', retryable: false } })
    act(() => onError(denied('CHAT_SCRATCHPAD_DELETE_FORBIDDEN')))
    expect(mocks.toast).toHaveBeenLastCalledWith({
      variant: 'destructive',
      title: 'This chat contains scratchpad entries you cannot delete. You can archive the chat instead.',
    })
    expect(result.current.items.map(row => row.id)).toEqual(['open', 'other'])
    act(() => onError(denied('CHAT_FORBIDDEN')))
    expect(mocks.toast).toHaveBeenLastCalledWith({ variant: 'destructive', title: copy.changeFailed })
  })

  it('also explains a scratchpad refusal when leaving the chat during the undo window', async () => {
    const mounted = renderRecents(() => useChatRecents('Untitled', copy))
    mocks.flushDelete.mockRejectedValueOnce(new ChatApiRequestError('Denied', 403,
      { error: { code: 'CHAT_SCRATCHPAD_DELETE_FORBIDDEN', message: 'Denied', retryable: false } }))
    act(() => mounted.result.current.onRemoveThread('other', 'deleted', 'Offers'))
    await act(async () => mounted.unmount())
    expect(mocks.flushDelete).toHaveBeenCalledWith('other')
    expect(mocks.toast).toHaveBeenLastCalledWith({ variant: 'destructive', title: copy.scratchpadDeleteForbidden })
  })

  it('makes room for a new chat when the open one goes, and undo brings the reader back to it', () => {
    const result = recents()
    act(() => result.current.onRemoveThread('open', 'deleted', 'Offers'))
    expect(mocks.router.push).toHaveBeenLastCalledWith('/chat', { scroll: false })
    window.history.replaceState(null, '', '/chat')
    pressUndo()
    expect(mocks.router.push).toHaveBeenLastCalledWith('/chat?conversation=open', { scroll: false })

    mocks.router.push.mockClear()
    window.history.replaceState(null, '', '/chat?conversation=open')
    act(() => result.current.onRemoveThread('open', 'deleted', 'Offers'))
    window.history.replaceState(null, '', '/chat?conversation=other')
    mocks.router.push.mockClear()
    pressUndo()
    // The reader has gone on to another chat: the deleted one is back in the list, nothing more.
    expect(mocks.router.push).not.toHaveBeenCalled()
  })

  it('brings an archive back and says so when Core refuses it', () => {
    const result = recents()
    act(() => result.current.onRemoveThread('other', 'archived', 'Offers'))
    act(() => mocks.updateThread.mock.calls.at(-1)![1].onError())
    expect(result.current.items.map((row) => row.id)).toEqual(['open', 'other'])
    expect(mocks.toast).toHaveBeenLastCalledWith({ variant: 'destructive', title: copy.changeFailed })
  })
})
