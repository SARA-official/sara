import React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ data: null as unknown, request: vi.fn(async () => undefined), failed: false, invalidate: vi.fn(async () => undefined) }))

vi.mock('next-intl', () => ({ useLocale: () => 'de', useTranslations: () => (key: string) => key }))
// The install offer has its own test.
vi.mock('@/components/pwa/PWAInstallPrompt', () => ({ PWAInstallPrompt: () => null }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ invalidateQueries: state.invalidate }) }))
vi.mock('./data/use-today', () => ({
  useToday: () => ({ data: state.data, prepareOverview: state.request, failed: state.failed, pending: new Set(), loadMore: vi.fn() }),
}))
vi.mock('@/lib/api/notifications', () => ({ dismissNotification: vi.fn(), reopenNotification: vi.fn() }))
vi.mock('@/lib/api/outbound', () => ({ outboundApi: {} }))
vi.mock('@/lib/user-preferences-query', () => ({ useUserPreferencesQuery: () => ({ data: undefined }) }))
vi.mock('@/lib/supabase/auth-context', () => ({ useAuth: () => ({ user: null }) }))
vi.mock('@/features/chat/model/reader-name', () => ({ useReaderGivenName: () => null }))
vi.mock('@/components', () => ({
  AppFooter: () => null,
  ColumnResizeHandle: () => null,
  TestDataDisclosure: () => null,
  useChatRailResize: () => ({ dragging: false, onPointerDown: vi.fn(), reset: vi.fn() }),
  useShellNavigation: () => ({ openCompanion: vi.fn(), openCompanionWithDraft: vi.fn(() => true) }),
}))
vi.mock('@/components/layout/ChatFooterControls', () => ({ ChatFooterLead: () => null }))
vi.mock('@/components/layout/PhoneFooterStyleProvider', () => ({ usePhoneFooterStyle: () => ({ style: 'classic' }) }))
vi.mock('@/design-system', async () => ({
  // The real notice: its sentence, its role and its one action are what this test is about.
  ...(await vi.importActual<object>('@/design-system/patterns/StateNotice')),
  Avatar: () => null,
  Button: ({ children, onClick }: any) => <button onClick={onClick}>{children}</button>,
  InputDock: React.forwardRef(({ children }: any, ref: any) => <div ref={ref}>{children}</div>),
  useInputDock: () => ({ read: vi.fn(), viewMoves: vi.fn() }),
  MobileDrawer: () => null,
  SaraIcon: () => null,
  SectionHeading: () => null,
  SideRail: ({ children }: any) => <aside>{children}</aside>,
  Skeleton: () => <span data-testid="placeholder" />,
  ToastAction: () => null,
  toast: { error: vi.fn(), confirmation: vi.fn() },
}))
vi.mock('./components', async () => {
  const { createContext } = await vi.importActual<typeof import('react')>('react')
  const none = () => null
  return {
    AtHandPanel: ({ unread }: any) => <div data-testid="at-hand" data-unread={unread} />,
    DayCard: ({ awaiting }: any) => <div data-testid="day-card" data-awaiting={String(awaiting)} />,
    BriefItem: none, DoneRow: none, EveningView: none, FocusBand: none, IndexChips: none, LearnedSection: none,
    MailBanner: none, SetupCard: none, StandInfo: ({ inline }: { inline?: string }) => <span>{inline}</span>, TodayComposer: none, TodayFooterControls: none, WorkSection: none,
    TodayStandContext: createContext(null),
  }
})

import { emptyTodayPage } from './data/empty-page'
import { TodayScreen } from './TodayScreen'

beforeEach(() => {
  state.data = null
  state.invalidate.mockClear()
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }))
})

describe('Today without a page', () => {
  it('says that the read failed, offers one retry and leaves no placeholder behind', () => {
    state.failed = true
    render(<TodayScreen />)
    expect(screen.getByRole('alert')).toHaveTextContent('loadFailed')
    expect(screen.queryAllByTestId('placeholder')).toHaveLength(0)
    expect(screen.queryByTestId('day-card')).toBeNull()
    expect(screen.getAllByTestId('at-hand')[0]).toHaveAttribute('data-unread', 'failed')

    fireEvent.click(screen.getByRole('button', { name: 'retry' }))
    expect(state.invalidate).toHaveBeenCalledOnce()
    expect(state.invalidate).toHaveBeenCalledWith({ queryKey: ['today'] })
  })

  it('keeps the placeholders, and no message, while the first read is under way', () => {
    state.failed = false
    render(<TodayScreen />)
    expect(screen.getByTestId('day-card')).toHaveAttribute('data-awaiting', 'true')
    expect(screen.queryAllByTestId('placeholder').length).toBeGreaterThan(0)
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

it('shows why an overview is missing and offers preparation on a connected self-hosted page only', async () => {
  const page = emptyTodayPage()
  state.data = { page, state: 'ready' }
  const view = render(<TodayScreen />)
  expect(screen.queryByText('stand.prepare')).toBeNull()
  state.data = { page, state: 'ready', editorial_status: 'no_model' }
  view.rerender(<TodayScreen />)
  expect(screen.getByText('stand.noModel')).toBeVisible()
  expect(screen.queryByText('stand.prepare')).toBeNull()
  state.data = { page, state: 'ready', editorial_status: 'available' }
  view.rerender(<TodayScreen />)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'stand.prepare' })) })
  expect(state.request).toHaveBeenCalledOnce()
})
