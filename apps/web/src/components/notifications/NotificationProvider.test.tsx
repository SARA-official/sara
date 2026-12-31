import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UserNotification } from '@/lib/api/notifications'
const { summaryMock, claimMock, toastMock, user, router, state } = vi.hoisted(() => ({
  summaryMock: vi.fn(), claimMock: vi.fn(), toastMock: vi.fn(),
  user: { id: '84485db2-0c69-411a-bb35-39eeb31349f1' }, router: { push: vi.fn() },
  state: { onEvent: (() => {}) as () => void, workspace: 'owner' },
}))
vi.mock('@/lib/active-workspace', () => ({ getActiveWorkspaceId: () => state.workspace, ACTIVE_WORKSPACE_CHANGE_EVENT: 'workspace-test' }))
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string, values?: { count: number }) => values ? `${values.count} ${key}` : key }))
vi.mock('@/design-system', async (original) => ({
  ...(await original<typeof import('@/design-system')>()),
  useToast: () => ({ toast: toastMock }),
}))
vi.mock('@/lib/supabase/auth-context', () => ({ useAuth: () => ({ user, loading: false }) }))
vi.mock('@/lib/task-events', () => ({ subscribeToTaskEvents: ({ onEvent }: { onEvent: () => void }) => { state.onEvent = onEvent; return () => {} } }))
vi.mock('@/lib/api/notifications', () => ({ getNotificationSummary: summaryMock, claimNotificationToasts: claimMock, markNotificationRead: vi.fn() }))
import { NotificationProvider, useNotifications } from './NotificationProvider'
import { useNotifications as canonicalHook } from '@/lib/hooks/useNotifications'
function Probe() { return <span data-testid="count">{useNotifications().summary.unread_count}</span> }
const boundary = '2026-11-07T08:00:00.000Z'
const notification = { id: 'notification-1', tenant_id: '00000000-0000-4000-8000-000000000001', user_id: user.id,
  type: 'sara.info', severity: 'info', title: 'TEST 10.73', body: 'Saved result', href: null,
  metadata: {}, created_at: '2026-11-07T08:01:00.000Z' } as UserNotification
function mount() { return render(<NotificationProvider><Probe /></NotificationProvider>) }
async function refresh() { act(() => state.onEvent()); await waitFor(() => expect(summaryMock).toHaveBeenCalled()) }

describe('NotificationProvider foreground claims', () => {
  let visibility: DocumentVisibilityState
  beforeEach(() => {
    vi.clearAllMocks()
    visibility = 'visible'
    state.workspace = 'owner'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
    summaryMock.mockResolvedValue({ unread_count: 1, active_issue_count: 0, toast_pending_count: 1 })
    claimMock.mockResolvedValue({ notifications: [], visible_since: boundary })
    toastMock.mockImplementation(() => ({ dismiss: vi.fn() }))
  })
  afterEach(() => vi.restoreAllMocks())

  it('starts with a silent visit and only renders a server-claimed new row on the next refresh', async () => {
    mount()
    await waitFor(() => expect(claimMock).toHaveBeenCalledWith(null))
    expect(toastMock).not.toHaveBeenCalled()
    expect(screen.getByTestId('count')).toHaveTextContent('1')
    claimMock.mockResolvedValueOnce({ notifications: [notification], visible_since: boundary })
    await refresh()
    await waitFor(() => expect(toastMock).toHaveBeenCalledOnce())
    expect(claimMock).toHaveBeenLastCalledWith(boundary)
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ title: 'TEST 10.73', description: 'Saved result', kind: 'notice' }))
  })

  it('renders only one existing notice component for the acknowledged visit summary', async () => {
    claimMock.mockResolvedValueOnce({ notifications: [], visible_since: boundary, missed_count: 12 })
    mount()
    await waitFor(() => expect(toastMock).toHaveBeenCalledOnce())
    expect(toastMock.mock.calls[0][0]).toMatchObject({ title: '12 toast.sinceLastVisit', kind: 'notice', variant: 'info' })
    await refresh()
    await waitFor(() => expect(claimMock).toHaveBeenCalledTimes(2))
    expect(toastMock).toHaveBeenCalledOnce()
  })

  it('does not render before the atomic claim response, including a losing tab with zero returned rows', async () => {
    let finish!: (result: unknown) => void
    claimMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    mount()
    await waitFor(() => expect(claimMock).toHaveBeenCalledOnce())
    expect(toastMock).not.toHaveBeenCalled()
    await act(async () => finish({ notifications: [], visible_since: boundary }))
    expect(toastMock).not.toHaveBeenCalled()
  })

  it('keeps a hidden tab out of the claim path and opens a silent new visit on return', async () => {
    visibility = 'hidden'
    mount()
    await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('1'))
    expect(claimMock).not.toHaveBeenCalled()
    visibility = 'visible'; fireEvent(document, new Event('visibilitychange'))
    await waitFor(() => expect(claimMock).toHaveBeenCalledWith(null))
    expect(toastMock).not.toHaveBeenCalled()
  })

  it('discards a claim arriving after hiding and restarts with a fresh visit boundary', async () => {
    let finish!: (result: unknown) => void
    claimMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    mount()
    await waitFor(() => expect(claimMock).toHaveBeenCalledOnce())
    visibility = 'hidden'; fireEvent(document, new Event('visibilitychange'))
    visibility = 'visible'; fireEvent(document, new Event('visibilitychange'))
    await act(async () => finish({ notifications: [notification], visible_since: boundary }))
    await waitFor(() => expect(claimMock).toHaveBeenCalledTimes(2))
    expect(claimMock).toHaveBeenLastCalledWith(null)
    expect(toastMock).not.toHaveBeenCalled()
  })

  it('fails closed when claiming fails and retries without displaying the saved notification', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    claimMock.mockRejectedValueOnce(new Error('offline'))
    mount()
    await waitFor(() => expect(toastMock).toHaveBeenCalledOnce())
    expect(toastMock.mock.calls[0][0].title).toBe('bell.error')
    await refresh()
    await waitFor(() => expect(claimMock).toHaveBeenCalledTimes(2))
    expect(claimMock).toHaveBeenLastCalledWith(null)
    expect(toastMock.mock.calls.some(([o]) => o.title === notification.title)).toBe(false)
  })

  it('does not repeat a claim error on every refresh while the server remains unavailable', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    claimMock.mockRejectedValue(new Error('offline'))
    mount()
    await waitFor(() => expect(errors).toHaveBeenCalledOnce())
    await refresh()
    await waitFor(() => expect(errors).toHaveBeenCalledTimes(2))
    expect(toastMock).toHaveBeenCalledOnce()
  })

  it('starts a new silent visit when the authorized workspace changes', async () => {
    mount()
    await waitFor(() => expect(claimMock).toHaveBeenCalledOnce())
    state.workspace = 'other-authorized-workspace'
    fireEvent(window, new Event('workspace-test'))
    await waitFor(() => expect(claimMock).toHaveBeenCalledTimes(2))
    expect(claimMock).toHaveBeenLastCalledWith(null)
    expect(toastMock).not.toHaveBeenCalled()
  })

  it('keeps existing type/severity grouping and can render a later severity increase of the same row', async () => {
    claimMock.mockResolvedValueOnce({ notifications: [notification, { ...notification, id: 'notification-2' }], visible_since: boundary })
    mount()
    await waitFor(() => expect(toastMock).toHaveBeenCalledOnce())
    expect(toastMock.mock.calls[0][0].title).toBe('2 toast.groups.info')
    claimMock.mockResolvedValueOnce({ notifications: [{ ...notification, severity: 'error' }], visible_since: boundary })
    await refresh()
    await waitFor(() => expect(toastMock).toHaveBeenCalledTimes(2))
    expect(toastMock.mock.calls[1][0].variant).toBe('destructive')
  })

  it('dismisses queued claims on hide and ignores responses after unmount', async () => {
    claimMock.mockResolvedValueOnce({ notifications: [notification], visible_since: boundary })
    const view = mount()
    await waitFor(() => expect(toastMock).toHaveBeenCalledOnce())
    const dismiss = toastMock.mock.results[0].value.dismiss
    visibility = 'hidden'; fireEvent(document, new Event('visibilitychange'))
    expect(dismiss).toHaveBeenCalledOnce()
    view.unmount()
  })
})
it('preserves the canonical context hook export', () => expect(useNotifications).toBe(canonicalHook))
