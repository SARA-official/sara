import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NextIntlClientProvider, type AbstractIntlMessages } from 'next-intl'
import { CheckSquare } from 'lucide-react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import navigationDe from '../../messages/de/navigation.json'
import navigationEn from '../../messages/en/navigation.json'
import settingsDe from '../../messages/de/settings.json'
import settingsEn from '../../messages/en/settings.json'
import { AppFooter } from '../components/layout/AppFooter'
import { ShellNavigationProvider, useShellNavigation } from '../components/layout/ShellNavigationContext'
import { loadMessages } from '../i18n/load-messages'
import { LocaleSwitcher } from '../i18n/LocaleSwitcher'
import { TimezoneSwitcher } from '../i18n/TimezoneSwitcher'
import type { ModuleCatalogItem } from '../lib/modules/catalog'

const state = vi.hoisted(() => ({
  catalog: [] as ModuleCatalogItem[],
  refresh: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  usePathname: () => '/tasks',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), refresh: state.refresh }),
}))
vi.mock('@/components/modules/ModulesProvider', () => ({
  useModules: () => ({ catalog: state.catalog, modules: {}, isVisible: () => true }),
}))
vi.mock('@/components/notifications/NotificationProvider', () => ({
  useNotifications: () => ({ summary: { unread_count: 0, active_issue_count: 0 } }),
}))
vi.mock('@/lib/supabase/auth-context', () => ({
  useAuth: () => ({ user: null, loading: false }),
  getTenantId: () => 'tenant-1',
}))
// Beside the live navigation: transport and the surfaces the shell mounts next to it.
vi.mock('@/lib/hat-context', () => ({
  getSavedHatId: () => null,
  useHats: () => ({ activeHat: null, hats: [], setActiveHat: vi.fn(), setHats: vi.fn() }),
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
vi.mock('@/components/notifications/NotificationBellPanel', () => ({ NotificationBellPanel: () => null }))
vi.mock('@/features/help/ContextualHelp', () => ({ ContextualHelp: () => null }))
vi.mock('@/features/companion/CompanionPanel', () => ({ CompanionPanel: () => null }))
vi.mock('@/design-system/patterns/MobileDrawer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/design-system/patterns/MobileDrawer')>()),
  MobileDrawer: () => null,
}))
vi.mock('@/design-system', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/design-system')>()),
  useToast: () => ({ toast: vi.fn() }),
}))
vi.mock('@/lib/locale-cookie', () => ({
  readLocaleCookie: () => 'en',
  writeLocaleCookie: vi.fn(),
  readTimezoneCookie: () => 'Europe/Vienna',
  readDeviceTimezone: () => 'Europe/Vienna',
  writeTimezoneCookie: vi.fn(),
  clearTimezoneCookie: vi.fn(),
  resolveClientTimezone: () => 'Europe/Vienna',
  subscribeToTimezoneChange: () => () => undefined,
}))
vi.mock('@/design-system/providers/AppearanceSynchronizer', () => ({
  updatePreferencesWithCanonicalAppearance: vi.fn(),
}))

const localeCases = [
  {
    locale: 'en',
    navigation: navigationEn,
    settings: settingsEn,
  },
  {
    locale: 'de',
    navigation: navigationDe,
    settings: settingsDe,
  },
] as const

function LiveDesktopNavigation() {
  return <>{useShellNavigation().navigation}</>
}

describe('locale-independent pilot surface selectors', () => {
  beforeEach(() => {
    localStorage.clear()
    HTMLElement.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    )
    state.refresh.mockReset()
    state.catalog = [
      {
        key: 'tasks',
        label: 'fixture-fallback-not-used',
        href: '/tasks',
        description: 'fixture',
        icon: CheckSquare,
      },
    ]
  })

  it.each(localeCases)(
    'keeps navigation and language behavior addressable in $locale',
    async ({ locale, navigation, settings }) => {
      const messages = { navigation, settings }
      const shellMessages = (await loadMessages(locale)) as AbstractIntlMessages

      // The live shell names the row itself, from the catalogue entry and its own translation. The
      // fixture's label is the fallback it must not use.
      const desktop = render(
        <NextIntlClientProvider
          locale={locale}
          messages={shellMessages}
          timeZone="Europe/Vienna"
        >
          <QueryClientProvider client={new QueryClient()}>
            <ShellNavigationProvider>
              <LiveDesktopNavigation />
            </ShellNavigationProvider>
          </QueryClientProvider>
        </NextIntlClientProvider>
      )
      if (!desktop.container.querySelector('nav a[href="/tasks"]')) {
        fireEvent.click(screen.getByRole('button', { name: navigation.controls.expandMore }))
      }
      const desktopTasks = desktop.container.querySelector('nav a[href="/tasks"]')
      expect(desktopTasks).toHaveAccessibleName(navigation.modules.tasks)
      desktop.unmount()

      const mobile = render(
        <NextIntlClientProvider locale={locale} messages={shellMessages} timeZone="Europe/Vienna">
          <QueryClientProvider client={new QueryClient()}>
            <ShellNavigationProvider>
              <AppFooter>{null}</AppFooter>
            </ShellNavigationProvider>
          </QueryClientProvider>
        </NextIntlClientProvider>
      )
      fireEvent.click(screen.getByRole('button', { name: navigation.footerMenu.menu }))
      expect(screen.getByRole('dialog', { name: navigation.footerMenu.drawer })).toBeInTheDocument()
      const mobileTasks = mobile.container.querySelector('nav a[href="/tasks"]')
      expect(mobileTasks).toHaveAccessibleName(navigation.modules.tasks)
      mobile.unmount()

      const language = render(
        <NextIntlClientProvider locale={locale} messages={messages} timeZone="Europe/Vienna">
          <LocaleSwitcher value={locale} />
        </NextIntlClientProvider>
      )
      const select = language.container.querySelector('#interface-language')
      expect(select).toHaveAccessibleName(settings.interfaceLanguage.label)
      expect(select).toHaveTextContent(settings.interfaceLanguage.options[locale])
      // Both languages are offered, in this order, each under its catalogue text; the current one is chosen.
      fireEvent.keyDown(select as HTMLElement, { key: 'ArrowDown' })
      const options = screen.getAllByRole('option')
      expect(options.map((option) => option.textContent)).toEqual([
        settings.interfaceLanguage.options.en,
        settings.interfaceLanguage.options.de,
      ])
      expect(
        options.filter((option) => option.dataset.state === 'checked').map((option) => option.textContent)
      ).toEqual([settings.interfaceLanguage.options[locale]])
      language.unmount()

      const timezone = render(
        <NextIntlClientProvider locale={locale} messages={messages} timeZone="Europe/Vienna">
          <TimezoneSwitcher value="Europe/Vienna" />
        </NextIntlClientProvider>
      )
      const picker = timezone.container.querySelector('[data-testid="interface-timezone"]')
      expect(picker).toHaveAccessibleName(settings.interfaceTimezone.label)
      expect(picker).toHaveTextContent('Europe/Vienna')
      expect(timezone.container).toHaveTextContent(settings.interfaceTimezone.description)
    }
  )
})
