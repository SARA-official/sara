import { fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type * as React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AppFooter } from './AppFooter'
import {
  ShellNavigationProvider,
  useShellMobileMenu,
  useShellNavigation,
} from './ShellNavigationContext'

const capability = vi.hoisted(() => ({ isPlatformAdmin: false }))

vi.mock('next/navigation', () => ({
  usePathname: () => '/tasks',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}))
vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTimeZone: () => 'UTC',
  useTranslations: () => {
    const translate = (key: string) => key
    translate.has = () => false
    return translate
  },
}))
// The real catalogue, everything visible: an entry added there must not slip past this test.
vi.mock('@/components/modules/ModulesProvider', async () => {
  const { MODULE_CATALOG } =
    await vi.importActual<typeof import('@/lib/modules/catalog')>('@/lib/modules/catalog')
  return { useModules: () => ({ catalog: MODULE_CATALOG, modules: {}, isVisible: () => true }) }
})
vi.mock('@/components/notifications/NotificationProvider', () => ({
  useNotifications: () => ({ summary: { unread_count: 0, active_issue_count: 0 } }),
}))
vi.mock('@/lib/hooks/usePlatformAdminCapability', () => ({
  usePlatformAdminCapability: () => ({
    isPlatformAdmin: capability.isPlatformAdmin,
    isChecking: false,
    error: null,
    retry: vi.fn(),
  }),
}))

// Transport and the surfaces beside the navigation. The navigation itself is the live one.
const signedIn = vi.hoisted(() => ({ user: { id: 'user-1', email: 'member@example.test' }, loading: false }))
vi.mock('@/lib/supabase/auth-context', () => ({
  useAuth: () => signedIn,
  getTenantId: () => 'tenant-1',
}))
vi.mock('@/lib/hat-context', () => ({
  getSavedHatId: () => null,
  useHats: () => ({ activeHat: null, hats: [], setActiveHat: vi.fn(), setHats: vi.fn() }),
}))
vi.mock('@/lib/active-workspace', () => ({
  getActiveWorkspaceId: () => 'tenant-1',
  setActiveWorkspaceId: vi.fn(),
}))
vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://core.test' }))
vi.mock('@/lib/auth-utils', () => ({
  getAuthenticatedAuthHeaders: vi.fn(async () => null),
  getAuthHeaders: vi.fn(async () => ({})),
  // Never answers: the navigation is complete without it, and no late update lands after the test.
  authFetch: vi.fn(() => new Promise(() => undefined)),
}))
vi.mock('@/lib/chat-queries', () => ({
  chatQueryKeys: { threads: ['chat', 'threads'] },
  usePinnedChatThreads: () => ({ data: [], isFetching: false, isError: false, refetch: vi.fn() }),
  useInfiniteChatThreads: () => ({ data: { pages: [{ threads: [] }] } }),
  useUpdateThread: () => ({ mutate: vi.fn() }),
  useSetThreadSharing: () => ({ mutateAsync: vi.fn() }),
  useDeleteThread: () => ({ mutate: vi.fn() }),
  useCurrentChatTenantId: () => ({ data: 'tenant-1', isSuccess: true }),
}))
vi.mock('@/components/notifications/NotificationBellPanel', () => ({
  NotificationBellPanel: () => null,
}))
vi.mock('@/features/help/ContextualHelp', () => ({ ContextualHelp: () => null }))
vi.mock('@/features/companion/CompanionPanel', () => ({ CompanionPanel: () => null }))
// Every sheet of the shell lies open here, so its links are checked too.
vi.mock('@/design-system/patterns/MobileDrawer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/design-system/patterns/MobileDrawer')>()),
  MobileDrawer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

/** What a signed-in reader is offered: the desktop navigation, the sheets, and the phone menu's entries. */
function LiveNavigation() {
  const shell = useShellNavigation()
  const menu = useShellMobileMenu()
  return (
    <>
      {shell.navigation}
      <ul aria-label="phone menu">
        {[...(menu?.items ?? []), ...(menu?.moreItems ?? [])].map((entry) => (
          <li key={entry.id}>
            <a href={entry.href}>{entry.label}</a>
          </li>
        ))}
      </ul>
    </>
  )
}

function renderLiveNavigation() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ShellNavigationProvider>
        <LiveNavigation />
      </ShellNavigationProvider>
    </QueryClientProvider>
  )
  const navigation = screen.getByRole('navigation', { name: 'mobile.tabListLabel' })
  // The entries under "More" are only in the document once the group is open.
  fireEvent.click(within(navigation).getByRole('button', { name: 'controls.expandMore' }))
  return navigation
}

function platformAdminLinks() {
  return [...document.querySelectorAll('a[href]')]
    .map((link) => link.getAttribute('href') ?? '')
    .filter((href) => /^(?:https?:\/\/[^/]+)?\/admin(?:[/?#]|$)/u.test(href))
}

describe('platform Admin navigation capability', () => {
  beforeEach(() => {
    capability.isPlatformAdmin = false
    localStorage.clear()
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    )
  })

  it.each([
    ['without', false],
    ['with', true],
  ])(
    'keeps platform administration out of the live navigation %s server-confirmed capability',
    (_case, isPlatformAdmin) => {
      capability.isPlatformAdmin = isPlatformAdmin
      const navigation = renderLiveNavigation()

      // The navigation is really there: a primary row, a row under "More" and the account row.
      for (const href of ['/work', '/approvals']) {
        expect(navigation.querySelector(`a[href="${href}"]`)).toBeInTheDocument()
      }
      expect(navigation.querySelector('button[aria-haspopup="menu"]')).toBeInTheDocument()
      const phoneMenu = screen.getByRole('list', { name: 'phone menu' })
      expect(phoneMenu.querySelector('a[href="/settings"]')).toBeInTheDocument()

      expect(platformAdminLinks()).toEqual([])
      expect(
        screen.queryByRole('link', { name: /platform admin/iu })
      ).not.toBeInTheDocument()
    }
  )

  it.each([
    ['without', false],
    ['with', true],
  ])(
    'keeps platform administration out of persistent mobile navigation %s the capability',
    (_case, isPlatformAdmin) => {
      capability.isPlatformAdmin = isPlatformAdmin
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <ShellNavigationProvider>
            <AppFooter>{null}</AppFooter>
          </ShellNavigationProvider>
        </QueryClientProvider>
      )
      fireEvent.click(screen.getByRole('button', { name: 'footerMenu.menu' }))
      const drawer = screen.getByRole('dialog', { name: 'footerMenu.drawer' })
      expect(drawer.querySelector('a[href="/work"]')).toBeInTheDocument()
      expect(drawer.querySelector('a[href="/settings"]')).toBeInTheDocument()
      expect(screen.queryByRole('link', { name: /platform admin/iu })).not.toBeInTheDocument()
      expect(platformAdminLinks()).toEqual([])
    }
  )
})
