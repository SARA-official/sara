import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => ({
  user: { id: 'TEST-1075-A' } as { id: string } | null,
  loading: false,
  router: { push: vi.fn() },
  toast: vi.fn(() => ({ dismiss: vi.fn() })),
  summary: vi.fn(), claim: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn(),
  event: (() => {}) as () => void,
}))
vi.mock('next/navigation', () => ({ useRouter: () => fixture.router }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('@/design-system', () => ({
  useToast: () => ({ toast: fixture.toast }),
  ToastAction: ({ children }: { children: unknown }) => children,
}))
vi.mock('@/lib/supabase/auth-context', () => ({ useAuth: () => ({ user: fixture.user, loading: fixture.loading }) }))
vi.mock('@/lib/active-workspace', () => ({ getActiveWorkspaceId: () => 'TEST-WORKSPACE', ACTIVE_WORKSPACE_CHANGE_EVENT: 'TEST-workspace' }))
vi.mock('@/lib/api/notifications', () => ({
  getNotificationSummary: fixture.summary, claimNotificationToasts: fixture.claim, markNotificationRead: vi.fn(),
}))
vi.mock('@/lib/task-events', () => ({ subscribeToTaskEvents: fixture.subscribe }))
import { NotificationProvider, useNotifications } from './NotificationProvider'

function Probe() {
  const { summary, refreshNotifications } = useNotifications()
  return <button onClick={() => void refreshNotifications()}>{summary.unread_count}</button>
}
const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve() })
const content = () => <NotificationProvider><Probe /></NotificationProvider>

describe('10.75 notification connection lifetime', () => {
  let visibility: DocumentVisibilityState
  beforeEach(() => {
    vi.useFakeTimers(); vi.clearAllMocks()
    fixture.user = { id: 'TEST-1075-A' }; fixture.loading = false
    fixture.router = { push: vi.fn() }; fixture.toast = vi.fn(() => ({ dismiss: vi.fn() }))
    visibility = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
    fixture.summary.mockResolvedValue({ unread_count: 1, active_issue_count: 0, toast_pending_count: 0 })
    fixture.claim.mockResolvedValue({ notifications: [], visible_since: '2026-11-11T12:00:00Z' })
    fixture.subscribe.mockImplementation(({ onEvent }) => { fixture.event = onEvent; return fixture.unsubscribe })
  })
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

  it('opens once across five router replacements, three refreshes and callback/user-object changes', async () => {
    const view = render(content()); await flush()
    expect(fixture.subscribe).toHaveBeenCalledOnce()
    for (let i = 0; i < 5; i++) {
      fixture.router = { push: vi.fn() }
      fixture.toast = vi.fn(() => ({ dismiss: vi.fn() }))
      fixture.user = { id: 'TEST-1075-A' }
      view.rerender(content()); await flush()
    }
    for (let i = 0; i < 3; i++) { fireEvent.click(screen.getByRole('button')); await flush() }
    expect(fixture.summary).toHaveBeenCalledTimes(4)
    expect(fixture.subscribe).toHaveBeenCalledOnce()
    expect(fixture.unsubscribe).not.toHaveBeenCalled()
  })

  it('uses the latest callback for an event, with no transport toast', async () => {
    const view = render(content()); await flush()
    fixture.toast = vi.fn(() => ({ dismiss: vi.fn() })); fixture.router = { push: vi.fn() }
    view.rerender(content()); await flush()
    fixture.summary.mockResolvedValueOnce({ unread_count: 2, active_issue_count: 0, toast_pending_count: 0 })
    act(() => fixture.event()); await flush()
    expect(screen.getByRole('button')).toHaveTextContent('2')
    expect(fixture.summary).toHaveBeenCalledTimes(2)
    expect(fixture.toast).not.toHaveBeenCalled()
    expect(fixture.subscribe).toHaveBeenCalledOnce()
    expect(fixture.subscribe.mock.calls[0][0].onError).toBeUndefined()
  })

  it('retains the60-second fallback with no event stream deliveries', async () => {
    render(content()); await flush()
    await act(async () => { await vi.advanceTimersByTimeAsync(59_999) }); await flush()
    expect(fixture.summary).toHaveBeenCalledOnce()
    await act(async () => { await vi.advanceTimersByTimeAsync(1) }); await flush()
    expect(fixture.summary).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) }); await flush()
    expect(fixture.summary).toHaveBeenCalledTimes(3)
    expect(fixture.subscribe).toHaveBeenCalledOnce()
  })

  it('reloads once on visible return without adding another subscription', async () => {
    render(content()); await flush()
    visibility = 'hidden'; fireEvent(document, new Event('visibilitychange')); await flush()
    expect(fixture.summary).toHaveBeenCalledOnce()
    visibility = 'visible'; fireEvent(document, new Event('visibilitychange')); await flush()
    expect(fixture.summary).toHaveBeenCalledTimes(2)
    expect(fixture.subscribe).toHaveBeenCalledOnce()
  })

  it('closes on logout and opens exactly one subscription for the next actor', async () => {
    const view = render(content()); await flush()
    fixture.user = null; view.rerender(content()); await flush()
    expect(fixture.unsubscribe).toHaveBeenCalledOnce()
    fixture.user = { id: 'TEST-1075-B' }; view.rerender(content()); await flush()
    expect(fixture.subscribe).toHaveBeenCalledTimes(2)
    view.unmount(); expect(fixture.unsubscribe).toHaveBeenCalledTimes(2)
  })
})
