import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import * as React from 'react'
import { createRoot, hydrateRoot, type Root } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useReaderGivenName } from '@/features/chat/model/reader-name'
import type { AssetListItem } from '@/lib/api/assets'
import { authFetch } from '@/lib/auth-utils'
import { DamMobilePresentation } from '@/components/dam/DamMobilePresentation'
import enNavigation from '../../../messages/en/navigation.json'
import deNavigation from '../../../messages/de/navigation.json'

import {
  deriveRouteTitle,
  deriveVisibleNavigationAreas,
  formatShellClock,
  matchesThreadQuery,
  ShellNavigationProvider,
  startNewConversation,
  THREAD_UNDO_WINDOW_MS,
  useShellNavigation,
} from './ShellNavigationContext'

const state = vi.hoisted(() => ({
  clientTimezone: 'UTC',
  locale: 'en',
  pathname: '/tasks',
  pushed: [] as string[],
  user: { id: 'user-1' } as {
    id: string
    email?: string
    user_metadata?: Record<string, unknown>
  } | null,
  catalog: [
    { key: 'home', href: '/today' },
    { key: 'inbox', href: '/inbox' },
    { key: 'work', href: '/work' },
    { key: 'tasks', href: '/tasks' },
    { key: 'notifications', href: '/notifications' },
    { key: 'initiatives', href: '/initiatives' },
    { key: 'contacts', href: '/contacts' },
    { key: 'companies', href: '/companies' },
    { key: 'notes', href: '/notes' },
    { key: 'proposals', href: '/proposals' },
    { key: 'feed', href: '/feed' },
    { key: 'approvals', href: '/approvals' },
    { key: 'learnings', href: '/learnings' },
    { key: 'emails', href: '/emails' },
    { key: 'runtime', href: '/operations/runtime' },
    { key: 'behaviors', href: '/automations' },
    { key: 'timeline', href: '/timeline' },
    { key: 'chat', href: '/chat' },
    { key: 'forum', href: '/forum' },
    { key: 'calendar', href: '/calendar' },
    { key: 'media', href: '/dam' },
  ],
  hidden: new Set<string>(),
  modules: {} as Record<string, { active: boolean; show: boolean; placement?: 'top' | 'more' }>,
  unread: 4,
  activeIssueCount: 4,
  activeWorkspace: 'tenant-1' as string | null,
  tenantsOk: true,
  meOk: true,
  hatsOk: true,
  tenants: [
    { id: 'tenant-1', name: 'Acme Workspace' },
    { id: 'tenant-2', name: 'R&D Workspace' },
  ],
  me: { current_tenant: { id: 'tenant-1' } },
  profileOk: true,
  profile: null as Record<string, unknown> | null,
  hatsPayload: [] as Array<Record<string, unknown>>,
  hats: [
    {
      id: 'hat-1',
      tenant_id: 'tenant-1',
      name: 'Customer Advocate',
      description: null,
      icon: 'Briefcase',
      color: 'blue',
      sort_order: 0,
      prompt_fragment: null,
      is_default: true,
      created_at: '2026-01-01',
      updated_at: '2026-01-01',
    },
  ],
  activeHat: null as Record<string, unknown> | null,
  search: '',
  mobileViewport: false,
  threads: [] as Array<{
    id: string
    title: string | null
    last_message: { content: string | null } | null
  }>,
  boards: [] as Array<{ id: string; name: string | null; archived_at: string | null }>,
  pluginEntries: [] as Array<Record<string, unknown>>,
}))

const mocks = vi.hoisted(() => ({
  signOut: vi.fn(async () => undefined),
  setActiveHat: vi.fn((hat: Record<string, unknown> | null) => {
    state.activeHat = hat
  }),
  setHats: vi.fn((hats: Array<Record<string, unknown>>) => {
    state.hats = hats as typeof state.hats
  }),
  globalNavigation: vi.fn(),
  topHeader: vi.fn(),
  updateThread: vi.fn(),
  deleteThread: vi.fn(),
  infiniteThreads: vi.fn(),
  companionMount: vi.fn(),
  taskBoards: vi.fn(),
  chatHistoryDrawer: vi.fn(),
  roleSwitcher: vi.fn(),
  contextualHelp: vi.fn(),
  toast: vi.fn((_toast: { title?: unknown; action?: unknown }) => ({ dismiss: () => undefined })),
}))

vi.mock('@/lib/toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/toast')>()),
  useToast: () => ({ toast: mocks.toast }),
}))

vi.mock('next-intl', () => ({
  useLocale: () => state.locale,
  useTimeZone: () => state.clientTimezone,
  useTranslations: () => (key: string, values?: { title?: string }) =>
    `${state.locale}:${key}${values?.title ? `:${values.title}` : ''}`,
}))

vi.mock('next/navigation', () => ({
  usePathname: () => state.pathname,
  useSearchParams: () => new URLSearchParams(state.search),
  useRouter: () => ({
    push: (href: string) => state.pushed.push(href),
  }),
}))

// Transport only: the read model and its mutations are exercised by their own tests. What this
// file checks is what the shell does with them.
vi.mock('@/lib/chat-queries', () => ({
  usePinnedChatThreads: () => ({ data: [], isFetching: false, isError: false, refetch: vi.fn() }),
  chatQueryKeys: { threads: ['chat', 'threads'], thread: (id: string) => ['chat', 'threads', id] },
  renameThreadInCache: vi.fn(),
  useInfiniteChatThreads: (options: { archived?: boolean; limit?: number }, enabled = true) => {
    if (enabled) mocks.infiniteThreads(options)
    return { data: { pages: [{ threads: state.threads }] } }
  },
  useUpdateThread: () => ({ mutate: mocks.updateThread }),
  useSetThreadSharing: () => ({ mutateAsync: vi.fn() }),
  useDeleteThread: () => ({ mutate: mocks.deleteThread }),
  useCurrentChatTenantId: () => ({ data: 'tenant-1', isSuccess: true }),
}))

// The rail's pin/folder organization is the read model's own concern, and this suite never
// exercises it. Core's absent-tables answer is the shape every surface has to tolerate, so the
// rail under test draws no PINNED/FOLDERS markup and no dead pin/folder menu items.
vi.mock('@/lib/api/chat-thread-organization', () => ({
  chatThreadOrganizationApi: {
    getOrganization: vi.fn(async () => ({
      supported: false,
      pins: [],
      folders: [],
      placements: [],
      files_from_chats: null,
    })),
    createFolder: vi.fn(),
    renameFolder: vi.fn(),
    setFolderPosition: vi.fn(),
    reorderFolders: vi.fn(),
    deleteFolder: vi.fn(),
    restoreFolder: vi.fn(),
    setReaderState: vi.fn(),
  },
}))

// The sidebar no longer lists boards on any route (decided 2026-10-08: boards are reached
// through "Views"). The hook stays mocked so a test can prove the shell never asks for them.
vi.mock('@/features/tasks/data/use-task-boards', () => ({
  useTaskBoards: () => {
    mocks.taskBoards()
    return { data: state.boards }
  },
}))

vi.mock('@/components/modules/ModulesProvider', () => ({
  useModules: () => ({
    catalog: state.catalog,
    modules: state.modules,
    isVisible: (key: string) => !state.hidden.has(key),
  }),
}))

vi.mock('@/components/notifications/NotificationProvider', () => ({
  useNotifications: () => ({ summary: { unread_count: state.unread, active_issue_count: state.activeIssueCount } }),
}))

vi.mock('@/lib/supabase/auth-context', () => ({
  useAuth: () => ({ user: state.user, signOut: mocks.signOut }),
  getTenantId: () => {
    if (!state.activeWorkspace) throw new Error('tenant missing')
    return state.activeWorkspace
  },
}))

vi.mock('@/lib/hat-context', () => ({
  getSavedHatId: () => window.localStorage.getItem('sara_active_hat_id'),
  useHats: () => ({
    activeHat: state.activeHat,
    hats: state.hats,
    setActiveHat: mocks.setActiveHat,
    setHats: mocks.setHats,
  }),
}))

vi.mock('@/lib/active-workspace', () => ({
  getActiveWorkspaceId: () => state.activeWorkspace,
}))

vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://core.test' }))

vi.mock('@/lib/locale-cookie', () => ({
  resolveClientTimezone: () => state.clientTimezone,
  subscribeToTimezoneChange: (listener: () => void) => {
    window.addEventListener('sara:timezone-change', listener)
    return () => window.removeEventListener('sara:timezone-change', listener)
  },
}))

vi.mock('@/lib/auth-utils', () => ({
  getAuthenticatedAuthHeaders: vi.fn(async () => null),
  getAuthHeaders: vi.fn(async () => ({})),
  authFetch: vi.fn(async (url: string) => {
    if (url.endsWith('/api/tenants')) {
      return { ok: state.tenantsOk, json: async () => state.tenants }
    }
    if (url.endsWith('/api/me')) {
      return { ok: state.meOk, json: async () => state.me }
    }
    if (url.endsWith('/api/plugins/installations/surfaces')) {
      return { ok: true, json: async () => ({ entries: state.pluginEntries }) }
    }
    if (url.endsWith('/api/user/profile')) {
      return { ok: state.profileOk, json: async () => ({ data: state.profile }) }
    }
    return { ok: state.hatsOk, json: async () => state.hatsPayload }
  }),
}))

vi.mock('@/design-system', async () => ({
  // The shell's own parts are mocked below. What the DAM selection test renders beside the shell is
  // the real part, read by its path: the whole barrel would pull in the layouts mocked further down.
  ...(await vi.importActual<object>('@/design-system/icons')),
  ...(await vi.importActual<object>('@/design-system/patterns/ActionRow')),
  ...(await vi.importActual<object>('@/design-system/patterns/FloatingAction')),
  ...(await vi.importActual<object>('@/design-system/patterns/PhoneFooterAction')),
  ...(await vi.importActual<object>('@/design-system/patterns/StateNotice')),
  ...(await vi.importActual<object>('@/design-system/primitives/Checkbox')),
  ...(await vi.importActual<object>('@/design-system/primitives/EmptyState')),
  ...(await vi.importActual<object>('@/design-system/primitives/Input')),
  ...(await vi.importActual<object>('@/design-system/primitives/SearchField')),
  ...(await vi.importActual<object>('@/design-system/primitives/Sheet')),
  ...(await vi.importActual<object>('@/design-system/primitives/Skeleton')),
  useToast: () => ({ toast: mocks.toast }),
  Avatar: ({ src }: { src?: string }) => <span aria-hidden="true" data-avatar-src={src} />,
  Button: React.forwardRef<
    HTMLButtonElement,
    {
      children?: React.ReactNode
      'aria-label'?: string
      onClick?: () => void
      asChild?: boolean
      iconOnly?: boolean
      icon?: string
      avatar?: React.ReactNode
      variant?: string
      size?: string
    } & React.AriaAttributes
  >(function MockButton(
    { children, 'aria-label': ariaLabel, onClick, asChild, iconOnly, icon, avatar, variant, size, ...rest },
    ref
  ) {
    if (asChild && React.isValidElement(children)) {
      return React.cloneElement(children as React.ReactElement<{ onClick?: () => void }>, {
        onClick,
      })
    }
    // The real Button forwards the ARIA state the shell hands it — the mock has to as well, or a
    // control's `aria-expanded` would look correct here and be missing in the product.
    return (
      <button {...rest} ref={ref} type="button" aria-label={ariaLabel} onClick={onClick}>
        {children ?? avatar ?? ariaLabel}
      </button>
    )
  }),
  PhoneFooter: ({
    children,
    items,
    moreItems = [],
    labels,
    onOpenChange,
  }: {
    children: React.ReactNode
    items: Array<{ id: string; href: string; label: string; active?: boolean }>
    moreItems?: Array<{ id: string; href: string; label: string; active?: boolean }>
    labels: { region: string; menu: string; close: string; drawer: string }
    onOpenChange?: (open: boolean) => void
  }) => {
    const [open, setOpen] = React.useState(false)
    const changeOpen = (next: boolean) => {
      setOpen(next)
      onOpenChange?.(next)
    }
    return (
      <nav aria-label={labels.region} data-testid="phone-footer">
        {children}
        <button
          type="button"
          aria-label={open ? labels.close : labels.menu}
          aria-expanded={open}
          onClick={() => changeOpen(!open)}
        />
        {open ? (
          <div role="dialog" aria-label={labels.drawer}>
            <button type="button" onClick={() => changeOpen(false)}>
              {labels.close}
            </button>
            {[...items, ...moreItems].map((item) => (
              <a key={item.id} href={item.href} aria-current={item.active ? 'page' : undefined}>
                {item.label}
              </a>
            ))}
          </div>
        ) : null}
      </nav>
    )
  },
  Field: ({
    label,
    error,
    children,
  }: {
    label: React.ReactNode
    error?: React.ReactNode
    children: React.ReactNode
  }) => (
    <div>
      <span>{label}</span>
      {children}
      {error ? <p role="alert">{error}</p> : null}
    </div>
  ),
  // The phone's bell is a popover trigger. Closed is the only state these tests look at, so the
  // trigger passes its button through and the panel stays unrendered.
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: () => null,
}))

vi.mock('@/components/notifications/NotificationBellPanel', () => ({
  NotificationBellPanel: () => null,
}))

// The role switcher's own menu — search, keyboard, tiles — belongs to the design system. What the
// shell owns is which roles it hands over and what a choice does, so a plain select stands in.
vi.mock('@/design-system/layout/GlobalNavigation/RoleSwitcher', () => ({
  RoleSwitcher: (props: {
    copy: { label: string; error: string; retry: string; empty: string }
    options: Array<{ id: string; name: string; kind?: string }>
    value: string
    onValueChange: (id: string) => void
    disabled?: boolean
    loading?: boolean
    error?: boolean
    onRetry?: () => void
    manageHref?: string
  }) => {
    mocks.roleSwitcher(props)
    const hasRoles = props.options.some((option) => option.kind !== 'all')
    return (
      <>
        <select
          aria-label={props.copy.label}
          value={props.value}
          disabled={props.disabled}
          onChange={(event) => props.onValueChange(event.target.value)}
        >
          {props.options.map((option) => (
            <option key={option.id} value={option.id} data-kind={option.kind ?? 'role'}>
              {option.name}
            </option>
          ))}
        </select>
        {props.error ? (
          <>
            <p role="alert">{props.copy.error}</p>
            <button type="button" onClick={props.onRetry}>
              {props.copy.retry}
            </button>
          </>
        ) : null}
        {!props.loading && !props.error && !hasRoles ? (
          <p role="status">{props.copy.empty}</p>
        ) : null}
      </>
    )
  },
}))

vi.mock('@/design-system/layout/GlobalNavigation', () => ({
  GlobalNavigation: (props: {
    activeModule: string | null
    visibleAreas: string[]
    workspaceControl: React.ReactNode
    footerControl: React.ReactNode
    hatContext: React.ReactNode
    legacyItems: Array<{ id: string; href: string; title: string; active: boolean }>
    footerItems: Array<{ href: string; label: string; title?: string }>
    contextItems?: Array<{ id: string; href: string; title: string; active?: boolean }>
    contextPending?: Array<{ id: string; title: string; action: string }>
  }) => {
    mocks.globalNavigation(props)
    return (
      <nav
        aria-label="desktop-navigation"
        data-active-module={props.activeModule ?? ''}
        data-visible-areas={props.visibleAreas.join(',')}
      >
        {props.workspaceControl}
        {props.hatContext}
        <div data-testid="desktop-legacy-items">
          {props.legacyItems.map((item) => (
            <a key={item.id} href={item.href} aria-current={item.active ? 'page' : undefined}>
              {item.title}
            </a>
          ))}
        </div>
        <div data-testid="desktop-context-items">
          {(props.contextItems ?? []).map((item) => (
            <a key={item.id} href={item.href} aria-current={item.active ? 'page' : undefined}>
              {item.title}
            </a>
          ))}
        </div>
        <div data-testid="desktop-context-pending">
          {(props.contextPending ?? []).map((item) => (
            <span key={item.id}>{`${item.action}:${item.title}`}</span>
          ))}
        </div>
        <div data-testid="desktop-footer-control">{props.footerControl}</div>
        {props.footerItems.map((item) => (
          <a key={item.href} href={item.href} aria-label={item.label}>
            {item.title ?? item.label}
          </a>
        ))}
      </nav>
    )
  },
}))

vi.mock('@/design-system/layout/TopHeader', () => ({
  TopHeader: (props: {
    areaLabel: string
    documentTitle: string
    clockText: string
    onToggleSidebar: () => void
    onNewConversation: () => void
    notificationPanel: React.ReactNode
    notificationsOpen: boolean
    onNotificationsOpenChange: (open: boolean) => void
    onSearch?: () => void
    onToggleQuiet?: () => void
  }) => {
    mocks.topHeader(props)
    return (
      <header>
        <span>{props.areaLabel}</span>
        <span>{props.documentTitle}</span>
        <time>{props.clockText}</time>
        <button type="button" onClick={props.onToggleSidebar}>
          toggle-navigation
        </button>
        <button type="button" onClick={props.onNewConversation}>
          new-conversation
        </button>
        <button
          type="button"
          aria-expanded={props.notificationsOpen}
          onClick={() => props.onNotificationsOpenChange(!props.notificationsOpen)}
        >
          notifications
        </button>
        {props.onSearch ? <button type="button">search</button> : null}
        {props.onToggleQuiet ? <button type="button">quiet</button> : null}
      </header>
    )
  },
}))

vi.mock('@/design-system/layout/MobileNavigation', () => ({
  useMobileNavigationViewport: () => state.mobileViewport,
  MobileBar: ({
    title,
    leading,
    actions,
  }: {
    title: string
    leading?: React.ReactNode
    actions: React.ReactNode[]
  }) => (
    <div data-testid="mobile-bar">
      <div data-testid="mobile-bar-leading">{leading}</div>
      {title}
      {actions}
    </div>
  ),
  MobileNavigation: ({
    activeModule,
    visibleAreas,
    menu,
  }: {
    activeModule: string | null
    visibleAreas: string[]
    menu?: {
      label: string
      expanded: boolean
      onSelect: () => void
      triggerRef?: React.Ref<HTMLButtonElement>
    }
  }) => (
    <nav
      aria-label="mobile-navigation"
      data-active-module={activeModule ?? ''}
      data-visible-areas={visibleAreas.join(',')}
    >
      {menu ? (
        <button
          ref={menu.triggerRef}
          type="button"
          aria-label={menu.label}
          aria-expanded={menu.expanded}
          onClick={menu.onSelect}
        />
      ) : null}
    </nav>
  ),
}))

// The drawer's own behaviour — the reused Recents section, the row actions, the focus contract —
// belongs to `ChatHistorySheet.test.tsx`, which renders the real thing. What this file owns is
// whether the shell puts it on the right surface with the right state.
vi.mock('@/components/layout/ChatHistorySheet', () => ({
  CHAT_HISTORY_DRAWER_ID: 'chat-history-drawer',
  ChatHistorySheet: (props: {
    open: boolean
    title: string
    closeLabel: string
    routeKey?: string
    recents: {
      items: Array<{ id: string; title: string; active?: boolean }>
      pending: Array<{ id: string; title: string; action: string }>
      scope: string
    }
  }) => {
    mocks.chatHistoryDrawer(props)
    return props.open ? (
      <div id="chat-history-drawer" role="dialog" aria-label={props.title}>
        <span data-testid="drawer-scope">{props.recents.scope}</span>
        {props.recents.items.map((item) => (
          <span key={item.id} data-testid="drawer-item">
            {item.title}
          </span>
        ))}
      </div>
    ) : null
  },
}))

// Contextual help portals its trigger into the header and mobile-bar action slots, so the real
// component renders nothing until those slots exist — which is the layout's job, not this file's.
// Its panel, its article lookup and its portals belong to the help feature; what the shell owns is
// that it mounts the surface and tells it which route the reader is on.
vi.mock('@/features/help/ContextualHelp', () => ({
  ContextualHelp: (props: { pathname: string }) => {
    mocks.contextualHelp(props)
    return null
  },
}))

vi.mock('@/features/companion/CompanionPanel', () => ({
  CompanionPanel: () => {
    React.useEffect(() => {
      mocks.companionMount()
    }, [])
    return <div data-testid="companion-conversation">SARA conversation</div>
  },
}))

function Harness() {
  const shell = useShellNavigation()
  // Read through the feature-owned context the routes actually use, not through the shell value,
  // so the published chain is what is under test rather than the field that feeds it.
  const readerGivenName = useReaderGivenName(null)
  return (
    <>
      <output data-testid="reader-given-name">{readerGivenName ?? ''}</output>
      <output data-testid="mode">{shell.navigationMode}</output>
      <output data-testid="key">{shell.navigationKey}</output>
      <output data-testid="scroll-owner">{String(shell.routeOwnsScroll)}</output>
      {shell.navigation}
      {shell.commandBar}
      {shell.mobileBar}
      {shell.mobileNavigation}
      {/* The app frame's leading-panel slot (`AppShell.tsx` hands `shell.leadingPanel` to
          `AppFrame`): on the chat surface this is where the conversation rail mounts. */}
      <div data-testid="chat-rail-panel">{shell.leadingPanel}</div>
      <div data-testid="companion-panel">{shell.trailingPanel}</div>
      <div data-sara-app-frame="">
        <main>Main route</main>
      </div>
    </>
  )
}

function TestShell({ children = <Harness /> }: { children?: React.ReactNode }) {
  const [queryClient] = React.useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  )
  return (
    <QueryClientProvider client={queryClient}>
      <ShellNavigationProvider>{children}</ShellNavigationProvider>
    </QueryClientProvider>
  )
}

function renderShell() {
  return render(<TestShell />)
}

function phoneFooterNavigation() {
  return screen.getByRole('navigation', { name: 'en:mobile.tabListLabel' })
}

function lastNavigationProps() {
  const calls = mocks.globalNavigation.mock.calls
  // Only the two context props the shell still hands the navigation: since the conversation list
  // moved into the frame's leading panel, every route answers "no context section" (SPEC §0
  // REPLACE, never stack), and the tests assert exactly that — nothing else is passed any more.
  return calls[calls.length - 1]?.[0] as {
    showContext?: boolean
    contextItems?: Array<{ id: string; href: string; title: string; active?: boolean }>
  }
}

function profileFooterItem(props: {
  footerItems: Array<{ href: string; label: string; title?: string }>
}) {
  return props.footerItems.find((item) => item.href === '/settings/profile') as {
    href: string
    label: string
    title?: string
  }
}

function renderChatShell(
  threads: Array<{
    id: string
    title: string | null
    last_message: { content: string | null } | null
  }>
) {
  state.pathname = '/chat'
  state.threads = threads
  return renderShell()
}

/**
 * The conversation rail, scoped to the frame slot it is mounted in.
 *
 * Since the chat surface's conversation list moved out of the app navigation and into the frame's
 * leading panel (SPEC §2 REPLACE, never stack), the rail is where a reader sees the inventory — so
 * it is where these tests read it. Scoping matters: the navigation's own links and the rail's must
 * never be confusable, or a second list would pass for the first.
 */
function railPanel() {
  return within(screen.getByTestId('chat-rail-panel'))
}

/**
 * Radix menus open on pointer or keyboard, not on a synthetic click, so the keyboard path is the
 * one a jsdom test can drive — and it is the path a keyboard reader takes anyway. The opened
 * content is portalled out of the panel, so menu items are found on `screen`, not inside it.
 *
 * The queries are synchronous on purpose: the delete tests hold a plain fake clock, which nothing
 * may advance for a polling `findByRole`, and Radix has rendered the opened menu by the time the
 * keydown returns from `act`.
 */
function openRailMenu(label: string) {
  const trigger = screen.getByRole('button', { name: label })
  trigger.focus()
  fireEvent.keyDown(trigger, { key: 'ArrowDown' })
  return trigger
}

/** A row's "…" menu, named for the row it acts on (`context.rowActions` in the catalogue). */
function chooseRowAction(title: string, action: string) {
  const name = `en:context.rowActions: ${title}`
  fireEvent.click(railPanel().getByRole('button', { name }))
  fireEvent.click(within(screen.getByRole('dialog', { name })).getByRole('button', { name: action }))
}

/** The toast of the last archive or delete, and what its button does. */
function lastToast() {
  const toast = mocks.toast.mock.calls.at(-1)![0] as { title: string; action: React.ReactElement<{ onClick: () => void }> }
  return { title: toast.title, undo: () => act(() => toast.action.props.onClick()) }
}

/** The rail's scope menu, named for the scope the reader is currently in. */
function chooseRailScope(current: string, next: string) {
  openRailMenu(`en:context.scopeLabel: en:context.scopes.${current}`)
  fireEvent.click(screen.getByRole('menuitem', { name: `en:context.scopes.${next}` }))
}

function railSearchField() {
  return railPanel().getByRole('searchbox', { name: 'en:context.rail.searchLabel' })
}

/** The rail's scope control, whichever scope its name currently reports. */
function railScopeTrigger() {
  return railPanel().getByRole('button', { name: /^en:context\.scopeLabel: / })
}

function resetShellState() {
  document.cookie = 'SARA_COMPANION_OPEN=; Max-Age=0; Path=/'
  mocks.companionMount.mockClear()
  state.locale = 'en'
  state.pathname = '/tasks'
  state.pushed = []
  state.user = { id: 'user-1' }
  state.hidden = new Set()
  state.modules = {}
  state.unread = 4
  state.activeIssueCount = 4
  state.activeWorkspace = 'tenant-1'
  state.tenantsOk = true
  state.meOk = true
  state.hatsOk = true
  state.tenants = [
    { id: 'tenant-1', name: 'Acme Workspace' },
    { id: 'tenant-2', name: 'R&D Workspace' },
  ]
  state.me = { current_tenant: { id: 'tenant-1' } }
  state.profileOk = true
  state.profile = null
  state.hatsPayload = []
  state.hats = [
    {
      id: 'hat-1',
      tenant_id: 'tenant-1',
      name: 'Customer Advocate',
      description: null,
      icon: 'Briefcase',
      color: 'blue',
      sort_order: 0,
      prompt_fragment: null,
      is_default: true,
      created_at: '2026-01-01',
      updated_at: '2026-01-01',
    },
  ]
  state.hatsPayload = [...state.hats]
  state.activeHat = null
  state.search = ''
  state.mobileViewport = false
  state.threads = []
  state.boards = []
  state.pluginEntries = []
  window.localStorage.clear()
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  )
  mocks.setActiveHat.mockClear()
  mocks.setHats.mockClear()
  mocks.globalNavigation.mockClear()
  mocks.topHeader.mockClear()
  mocks.updateThread.mockClear()
  mocks.deleteThread.mockClear()
  mocks.infiniteThreads.mockClear()
  mocks.taskBoards.mockClear()
  mocks.chatHistoryDrawer.mockClear()
  mocks.roleSwitcher.mockClear()
  mocks.contextualHelp.mockClear()
  mocks.toast.mockClear()
}

describe('ShellNavigationContext', () => {
  beforeEach(resetShellState)

  it('opens companion by shortcut and preserves its conversation through all route changes', async () => {
    const { rerender } = renderShell()
    expect(screen.queryByTestId('companion-conversation')).not.toBeInTheDocument()
    fireEvent.keyDown(window, { key: '.', ctrlKey: true })
    // Its code is not part of the shell's first load.
    const conversation = await screen.findByTestId('companion-conversation')
    expect(document.cookie).toContain('SARA_COMPANION_OPEN=1')
    for (const route of ['/contacts/person', '/tasks', '/chat', '/']) {
      state.pathname = route
      rerender(<TestShell />)
      expect(screen.getByTestId('companion-conversation')).toBe(conversation)
    }
    expect(mocks.companionMount).toHaveBeenCalledOnce()
    fireEvent.keyDown(window, { key: '.', metaKey: true })
    await waitFor(() =>
      expect(screen.queryByTestId('companion-conversation')).not.toBeInTheDocument()
    )
    expect(document.cookie).toContain('SARA_COMPANION_OPEN=0')
  })

  it.each([
    ['en', 'Objects', enNavigation],
    ['de', 'Objekte', deNavigation],
  ] as const)(
    'localizes only canonical object-route shell titles in %s',
    (locale, label, messages) => {
      expect(messages.modules.objects).toBe(label)
      state.locale = locale
      state.pathname = '/objects'
      const rendered = renderShell()
      let header = mocks.topHeader.mock.calls.at(-1)?.[0]
      expect(header.documentTitle).toBe(`${locale}:modules.objects`)
      expect(screen.getByTestId('mobile-bar')).toHaveTextContent(`${locale}:modules.objects`)

      state.pathname = '/objects/deal/record-id'
      rendered.rerender(<TestShell />)
      header = mocks.topHeader.mock.calls.at(-1)?.[0]
      expect(header.documentTitle).toBe(`${locale}:modules.objects`)
      expect(screen.getByTestId('mobile-bar')).toHaveTextContent(`${locale}:modules.objects`)

      state.pathname = '/objects-extra'
      rendered.rerender(<TestShell />)
      header = mocks.topHeader.mock.calls.at(-1)?.[0]
      expect(header.documentTitle).toBe('Objects extra')

      state.pathname = '/tasks'
      rendered.rerender(<TestShell />)
      header = mocks.topHeader.mock.calls.at(-1)?.[0]
      expect(header.documentTitle).toBe(`${locale}:modules.tasks`)
    }
  )

  it('replaces DAM mobile tabs with loaded-file actions and restores them on cancel and unmount', () => {
    state.pathname = '/dam'
    state.mobileViewport = true
    const item: AssetListItem = {
      id: 'loaded-one',
      owner_id: 'owner-1',
      title: 'One',
      description: null,
      original_filename: 'one.pdf',
      mime: 'application/pdf',
      size_bytes: 100,
      current_version: 1,
      status: 'ready',
      created_at: '2026-10-02T12:00:00.000Z',
      updated_at: '2026-10-02T12:00:00.000Z',
      type: 'document',
      tags: [],
      folders: [],
      entity_links: [],
      current_version_info: null,
    }
    const onDeleteSelected = vi.fn()
    const onMoveSelected = vi.fn()
    const loaded = [item]

    function SelectionHarness({ show }: { show: boolean }) {
      const shell = useShellNavigation()
      const [selected, setSelected] = React.useState<Set<string>>(new Set())
      return (
        <>
          {shell.mobileNavigation}
          {show ? (
            <DamMobilePresentation
              title="Files"
              summary="1 loaded"
              searchLabel="Search files"
              searchPlaceholder="Search"
              viewLabel="View"
              listLabel="List"
              gridLabel="Grid"
              selectLabel="Select files"
              sortLabel="Sort"
              uploadLabel="Upload"
              cancelSelectionLabel="Cancel"
              selectedCountLabel={(count) => `${count} selected`}
              locale="en"
              search=""
              onSearchChange={vi.fn()}
              viewMode="list"
              onViewModeChange={vi.fn()}
              filterControls={null}
              onSelectLoaded={() => setSelected(new Set(loaded.map((asset) => asset.id)))}
              onClearSelection={() => setSelected(new Set())}
              onSortUpdated={vi.fn()}
              onUpload={vi.fn()}
              assets={loaded}
              folders={[]}
              selectedAssetId={null}
              selectedAssetIds={selected}
              assetTitle={(asset) => asset.title ?? asset.original_filename}
              selectAssetLabel={() => 'Select one'}
              typeLabelForAsset={() => 'Document'}
              formatBytes={() => '100 B'}
              formatDate={() => 'Oct 2'}
              getDateGroup={() => ({ key: 'today', label: 'Today' })}
              groupDateField="created_at"
              loadMoreRef={React.createRef<HTMLDivElement>()}
              onPrefetchAsset={vi.fn()}
              onOpenAsset={vi.fn()}
              onQuickLook={vi.fn()}
              onDownloadAsset={vi.fn()}
              onMoveAsset={vi.fn()}
              onMoveSelected={onMoveSelected}
              onCreateAndMove={vi.fn()}
              onDeleteAsset={vi.fn()}
              onDeleteSelected={onDeleteSelected}
              onToggleSelection={(id, checked) => setSelected(checked ? new Set([id]) : new Set())}
              isLoading={false}
              isListSettled
              listError={null}
              loadingLabel="Loading"
              emptyLabel="Empty"
              emptyDescription="No matches"
              retryLabel="Retry"
              onRetry={vi.fn()}
              hasMore
              isLoadingMore={false}
              loadMoreLabel="More"
              noMoreFilesLabel="End"
              onLoadMore={vi.fn()}
            />
          ) : null}
        </>
      )
    }

    const view = render(
      <TestShell>
        <SelectionHarness show />
      </TestShell>
    )
    expect(phoneFooterNavigation()).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Upload' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Select files' }))
    const actions = screen.getByRole('toolbar', { name: 'en:mobile.selectionActions' })
    expect(screen.queryByTestId('phone-footer')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Upload' })).toBeNull()
    expect(within(actions).getAllByRole('button')).toHaveLength(5)
    expect(within(actions).getByRole('button', { name: 'en:mobile.move' })).toBeDisabled()
    expect(within(actions).getByRole('button', { name: 'en:mobile.delete' })).toBeDisabled()
    expect(screen.getByText('Select files')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'en:mobile.selectLoaded' }))
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    expect(within(actions).getByRole('button', { name: 'en:mobile.move' })).toBeEnabled()
    expect(within(actions).getByRole('button', { name: 'en:mobile.delete' })).toBeEnabled()
    expect(within(actions).getByRole('button', { name: 'en:mobile.share' })).toHaveAttribute(
      'aria-disabled',
      'true'
    )
    fireEvent.click(within(actions).getByRole('button', { name: 'en:mobile.share' }))
    expect(mocks.toast).toHaveBeenCalledWith({ title: 'en:mobile.shareUnavailable' })
    expect(onDeleteSelected).not.toHaveBeenCalled()
    expect(onMoveSelected).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(phoneFooterNavigation()).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Upload' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Select files' }))
    view.rerender(
      <TestShell>
        <SelectionHarness show={false} />
      </TestShell>
    )
    expect(phoneFooterNavigation()).toBeInTheDocument()
  })

  it.each([
    ['/chat', 'chat'],
    ['/today', 'home'],
    ['/work', 'work'],
    ['/tasks/board', 'tasks'],
    ['/contacts/contact', 'contacts'],
    ['/notes/note', 'notes'],
  ])('adapts %s to the expected active navigation module', (pathname, moduleKey) => {
    state.pathname = pathname
    state.mobileViewport = true
    renderShell()
    expect(screen.getByLabelText('desktop-navigation')).toHaveAttribute(
      'data-active-module',
      moduleKey
    )
    expect(screen.getByTestId('mobile-bar')).toHaveTextContent(`en:modules.${moduleKey}`)
  })

  it.each([
    ['/contacts', 'contacts'],
    ['/contacts/contact-id', 'contacts'],
    ['/companies', 'companies'],
    ['/companies/company-id', 'companies'],
  ])('marks only the owning navigation entry active for %s', (pathname, moduleKey) => {
    state.pathname = pathname
    state.mobileViewport = true
    renderShell()
    const props = mocks.globalNavigation.mock.calls.at(-1)?.[0]
    expect(props.activeModule).toBe(moduleKey)
    expect(mocks.topHeader.mock.calls.at(-1)?.[0].documentTitle).toBe(`en:modules.${moduleKey}`)
    if (moduleKey === 'companies')
      expect(mocks.topHeader.mock.calls.at(-1)?.[0].areaLabel).toBe('en:shell.productName')
    expect(props.primaryItems.filter((item: { active: boolean }) => item.active)).toEqual([
      expect.objectContaining({ id: moduleKey }),
    ])
    fireEvent.click(within(phoneFooterNavigation()).getByRole('button', { name: 'en:footerMenu.menu' }))
    const menu = screen.getByRole('dialog', { name: 'en:footerMenu.drawer' })
    expect(menu.querySelectorAll('[aria-current="page"]')).toHaveLength(1)
    expect(within(menu).getByRole('link', { name: `en:modules.${moduleKey}` })).toHaveAttribute(
      'aria-current',
      'page'
    )
  })

  it.each(['hidden', 'inactive', 'show-false', 'more'])(
    'preserves Companies module controls when %s',
    (mode) => {
      state.pathname = '/companies'
      if (mode === 'hidden') state.hidden.add('companies')
      else
        state.modules.companies = {
          active: mode !== 'inactive',
          show: mode !== 'show-false',
          ...(mode === 'more' ? { placement: 'more' as const } : {}),
        }
      renderShell()
      const props = mocks.globalNavigation.mock.calls.at(-1)?.[0]
      expect(props.primaryItems.some((item: { id: string }) => item.id === 'companies')).toBe(false)
      expect(props.legacyItems.some((item: { id: string }) => item.id === 'companies')).toBe(
        mode === 'more'
      )
      expect(
        props.primaryItems.find((item: { id: string }) => item.id === 'contacts')?.active
      ).toBe(false)
    }
  )

  it('keeps Work and Views as separate destinations within the Work area', () => {
    state.pathname = '/work'
    const view = renderShell()

    expect(screen.getByLabelText('desktop-navigation')).toHaveAttribute(
      'data-active-module',
      'work'
    )
    expect(screen.getByLabelText('desktop-navigation')).toHaveAttribute(
      'data-visible-areas',
      'ask,today,work,relations,knowledge'
    )
    expect(screen.getByRole('link', { name: 'en:modules.tasks' })).toHaveAttribute('href', '/tasks')

    state.pathname = '/tasks'
    view.rerender(<TestShell />)

    expect(screen.getByLabelText('desktop-navigation')).toHaveAttribute(
      'data-active-module',
      'tasks'
    )
    expect(screen.getByRole('link', { name: 'en:modules.tasks' })).toHaveAttribute('href', '/tasks')
  })

  it('filters module areas as UX visibility while continuing to render the route content', () => {
    state.hidden.add('work')
    renderShell()

    expect(screen.getByLabelText('desktop-navigation')).toHaveAttribute(
      'data-visible-areas',
      'ask,today,relations,knowledge'
    )
    expect(screen.getByText('Main route')).toBeInTheDocument()
  })

  it('derives all five areas from visible mapped modules and ignores unknown catalogue entries', () => {
    const areas = deriveVisibleNavigationAreas(
      [...state.catalog, { key: 'unknown', href: '/unknown' }] as never,
      () => true
    )
    expect(areas).toEqual(['ask', 'today', 'work', 'relations', 'knowledge'])
  })

  it('hides an area when its canonical destination is hidden even if a secondary module is visible', () => {
    const catalog = [...state.catalog, { key: 'feed', href: '/feed' }] as never
    const areas = deriveVisibleNavigationAreas(catalog, (key) => key !== 'home')

    expect(areas).toEqual(['ask', 'work', 'relations', 'knowledge'])
  })

  it('persists manual collapse, toggles the bell panel without navigating, and omits fake search and quiet controls', async () => {
    window.localStorage.setItem('sara.shell.navigation-mode', 'collapsed')
    renderShell()
    await waitFor(() => expect(screen.getByTestId('mode')).toHaveTextContent('collapsed'))

    fireEvent.click(screen.getByRole('button', { name: 'toggle-navigation' }))
    expect(screen.getByTestId('mode')).toHaveTextContent('open')
    expect(window.localStorage.getItem('sara.shell.navigation-mode')).toBe('open')

    // The bell only opens and closes its panel; the menu entry is the way to the page.
    const bell = screen.getByRole('button', { name: 'notifications' })
    fireEvent.click(bell)
    expect(bell).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(bell)
    expect(bell).toHaveAttribute('aria-expanded', 'false')
    expect(state.pushed).toEqual([])
    expect(screen.queryByRole('button', { name: 'search' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'quiet' })).not.toBeInTheDocument()
    const topHeaderProps = mocks.topHeader.mock.calls[mocks.topHeader.mock.calls.length - 1]?.[0]
    // Search is offered on the chat surface only, where a thread list exists to search. A route
    // without one hands over no handler, so the control is not rendered at all.
    expect(topHeaderProps.onSearch).toBeUndefined()
    expect(topHeaderProps).not.toHaveProperty('onToggleQuiet')
  })

  it('starts a new conversation with client navigation even from an active chat URL', () => {
    const router = { push: vi.fn() }

    startNewConversation(router)

    expect(router.push).toHaveBeenCalledOnce()
    expect(router.push).toHaveBeenCalledWith('/chat', { scroll: false })
  })

  it('formats the shell clock through the central EN and DE display-time contract', () => {
    const instant = new Date('2026-08-08T13:05:00Z')

    expect(formatShellClock('en', instant, 'UTC')).toBe('13:05')
    expect(formatShellClock('de', instant, 'UTC')).toBe('13:05')
  })

  it('keeps server and hydration clock markup stable across a minute boundary', async () => {
    state.user = null
    // A route with no context seam. The clock is what this test is about, and the Ask and Work
    // areas both mount their context list inside a Suspense boundary — hydrating one while the
    // clock takes its first real value is a boundary-level client re-render, not a clock defect.
    state.pathname = '/notes'
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-08T13:05:59Z'))
    const tree = <TestShell />
    const serverMarkup = renderToString(tree)
    const container = document.createElement('div')
    container.innerHTML = serverMarkup
    expect(container.querySelector('time')).toHaveTextContent('--:--')
    document.body.append(container)
    vi.setSystemTime(new Date('2026-08-08T13:06:01Z'))
    const recoverableErrors: unknown[] = []
    let root: Root | null = null

    try {
      await act(async () => {
        root = hydrateRoot(container, tree, {
          onRecoverableError: (error) => recoverableErrors.push(error),
        })
        await Promise.resolve()
      })

      expect(recoverableErrors).toEqual([])
      expect(container.querySelector('time')).toHaveTextContent('13:06')
      await act(async () => vi.advanceTimersByTime(60_000))
      expect(container.querySelector('time')).toHaveTextContent('13:07')
    } finally {
      await act(async () => root?.unmount())
      container.remove()
      vi.useRealTimers()
    }
  })

  it('retimes the shell clock when the account timezone changes, without a reload', async () => {
    state.user = null
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-08T13:05:00Z'))
    state.clientTimezone = 'UTC'
    const container = document.createElement('div')
    document.body.append(container)
    let root: Root | null = null

    try {
      await act(async () => {
        root = createRoot(container)
        root.render(<TestShell />)
      })
      expect(container.querySelector('time')).toHaveTextContent('13:05')

      state.clientTimezone = 'Europe/Vienna'
      await act(async () => {
        window.dispatchEvent(new Event('sara:timezone-change'))
      })

      expect(container.querySelector('time')).toHaveTextContent('15:05')
    } finally {
      await act(async () => root?.unmount())
      container.remove()
      vi.useRealTimers()
      state.clientTimezone = 'UTC'
    }
  })

  it('loads hats and switches the stored hat context', async () => {
    renderShell()

    const hat = screen.getByRole('combobox', { name: 'en:hats.switch' })
    await waitFor(() => expect(hat).toBeEnabled())
    expect(hat).toHaveTextContent('Customer Advocate')
    fireEvent.change(hat, { target: { value: 'hat-1' } })
    expect(mocks.setActiveHat).toHaveBeenCalledWith(expect.objectContaining({ id: 'hat-1' }))
  })

  it('keeps workspace selection out of the main navigation', async () => {
    renderShell()

    expect(
      screen.queryByRole('combobox', { name: 'en:workspace.switchWorkspace' })
    ).not.toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'en:hats.switch' })).toBeInTheDocument()
    )
    expect(screen.getByTestId('desktop-footer-control')).toBeEmptyDOMElement()
  })

  it('does not render workspace selection in the main navigation with one workspace either', async () => {
    state.tenants = [{ id: 'tenant-1', name: 'Acme Workspace' }]
    renderShell()

    expect(
      screen.queryByRole('combobox', { name: 'en:workspace.switchWorkspace' })
    ).not.toBeInTheDocument()
  })

  it('keeps workspace loading errors out of the main navigation', async () => {
    state.tenantsOk = false
    renderShell()

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps the desktop hat control independent without opening a mobile sheet', async () => {
    renderShell()

    const hat = screen.getByRole('combobox', { name: 'en:hats.switch' })
    fireEvent.focus(hat)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('keeps Views and Files in the primary navigation and publishes other modules under More', () => {
    renderShell()

    const props = mocks.globalNavigation.mock.calls.at(-1)?.[0]
    expect(props.legacyItems.map((item: { id: string }) => item.id)).toEqual([
      'inbox',
      'tasks',
      'notifications',
      'initiatives',
      'proposals',
      'feed',
      'approvals',
      'learnings',
      'emails',
      'runtime',
      'behaviors',
      'timeline',
      'forum',
      'calendar',
    ])
    expect(props.legacyItems.find((item: { id: string }) => item.id === 'tasks')?.title).toBe(
      'en:modules.tasks'
    )
    expect(props.primaryItems.map((item: { id: string }) => item.id)).toEqual([
      'home',
      'work',
      'contacts',
      'companies',
      'notes',
      'chat',
      'media',
    ])
    // One footer row: the reader's name leads to the profile and so into Settings. There is no
    // separate Settings row on the desktop.
    expect(props.footerItems.map((item: { href: string }) => item.href)).toEqual([
      '/settings/profile',
    ])
  })

  it('offers signing out in the profile menu', () => {
    renderShell()
    const [row] = mocks.globalNavigation.mock.calls.at(-1)?.[0].footerItems
    expect(row.menu.map((entry: { id: string }) => entry.id)).toEqual(['profile', 'sign-out'])
    row.menu[1].onSelect()
    expect(mocks.signOut).toHaveBeenCalledOnce()
  })

  it('marks the profile row active on every Settings page and names it for the reader', () => {
    state.pathname = '/settings/security'
    renderShell()

    const row = profileFooterItem(mocks.globalNavigation.mock.calls.at(-1)?.[0])
    expect(row.label).toBe('en:account.profileAndSettingsFor')
    expect(row).toMatchObject({ tooltip: 'en:account.profileAndSettings', active: true })
  })

  it('hands the role switcher every role, the all-roles view first and the system role apart', async () => {
    state.hatsPayload = [
      ...state.hats,
      { ...state.hats[0], id: 'hat-none', name: 'Unassigned', is_default: false },
    ]
    renderShell()

    await waitFor(() => {
      const props = mocks.roleSwitcher.mock.calls.at(-1)?.[0]
      expect(props.options.at(-1)).toMatchObject({ id: 'hat-none', kind: 'unassigned' })
    })
    const props = mocks.roleSwitcher.mock.calls.at(-1)?.[0]
    expect(props.options[0]).toMatchObject({ kind: 'all', name: 'en:hats.all' })
    expect(props.manageHref).toBe('/hats')
  })

  it('uses the same complete placement groups for desktop and mobile Menu', () => {
    state.pathname = '/contacts'
    state.mobileViewport = true
    state.modules = {
      tasks: { active: true, show: true, placement: 'top' },
      work: { active: true, show: true, placement: 'more' },
    }
    renderShell()
    const props = mocks.globalNavigation.mock.calls.at(-1)?.[0]
    expect(props.primaryItems.some((item: { id: string }) => item.id === 'tasks')).toBe(true)
    expect(props.primaryItems.some((item: { id: string }) => item.id === 'work')).toBe(false)
    expect(props.legacyItems.some((item: { id: string }) => item.id === 'work')).toBe(true)
    fireEvent.click(within(phoneFooterNavigation()).getByRole('button', { name: 'en:footerMenu.menu' }))
    const menu = screen.getByRole('dialog', { name: 'en:footerMenu.drawer' })
    for (const item of state.catalog)
      expect(within(menu).getByRole('link', { name: `en:modules.${item.key}` })).toHaveAttribute(
        'href',
        item.href
      )
    state.modules = {}
  })

  it('mounts contextual help on the route the reader is on', () => {
    state.pathname = '/contacts'
    renderShell()

    // Help is a shell surface, not a route's own: every route gets it, and the route it is told
    // about is the one that decides which article the trigger opens.
    expect(mocks.contextualHelp).toHaveBeenCalledWith({ pathname: '/contacts' })
  })

  it('filters More as UX visibility and preserves the active legacy route', () => {
    state.pathname = '/automations'
    state.hidden.add('forum')
    renderShell()

    const props = mocks.globalNavigation.mock.calls.at(-1)?.[0]
    expect(props.legacyItems.some((item: { id: string }) => item.id === 'forum')).toBe(false)
    expect(props.legacyItems.find((item: { id: string }) => item.id === 'behaviors')).toEqual(
      expect.objectContaining({ href: '/automations', active: true })
    )
  })

  it('lists an active plugin installation in the main navigation and drops it once hidden', async () => {
    const installationId = '00000000-0000-4000-8000-0000000000aa'
    state.pathname = `/plugins/${installationId}`
    state.pluginEntries = [
      {
        installationId,
        pluginName: 'SARA Dev Control',
        pluginSlug: 'dev-control',
        surface: {
          id: 'sessions',
          title: 'plugins.devControl.surfaces.sessions',
          entry: '/dev-control/sessions',
          kind: 'page',
        },
        surfaceGranted: true,
      },
    ]
    const view = renderShell()

    await waitFor(() =>
      expect(mocks.globalNavigation.mock.calls.at(-1)?.[0].pluginItems).toEqual([
        {
          id: `plugin:${installationId}`,
          href: `/plugins/${installationId}`,
          icon: 'navigation.plugin',
          title: 'SARA Dev Control',
          active: true,
        },
      ])
    )
    // A plugin entry is a main-navigation row, never a More row.
    expect(
      mocks.globalNavigation.mock.calls
        .at(-1)?.[0]
        .legacyItems.some((item: { id: string }) => item.id.startsWith('plugin:'))
    ).toBe(false)

    // The stored module settings now say "hidden": with the entries still loaded, the row is gone.
    state.hidden.add(`plugin:${installationId}`)
    view.rerender(<TestShell />)
    await waitFor(() =>
      expect(mocks.globalNavigation.mock.calls.at(-1)?.[0].pluginItems).toEqual([])
    )
  })

  it('loads hats through the authenticated API into useHats state', async () => {
    state.hats = []
    state.hatsPayload = [
      {
        id: 'hat-loaded',
        name: 'Research Lead',
        is_default: true,
      },
    ]
    renderShell()

    await waitFor(() =>
      expect(mocks.setHats).toHaveBeenCalledWith([
        expect.objectContaining({ id: 'hat-loaded', name: 'Research Lead' }),
      ])
    )
    expect(mocks.setActiveHat).toHaveBeenCalledWith(expect.objectContaining({ id: 'hat-loaded' }))
  })

  it('restores the initial saved role only when the authenticated hats response allows it', async () => {
    window.localStorage.setItem('sara_active_hat_id', 'hat-2')
    state.hatsPayload = [
      ...state.hats,
      { ...state.hats[0], id: 'hat-2', name: 'Research Lead', is_default: false },
    ]
    renderShell()
    await waitFor(() =>
      expect(mocks.setActiveHat).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'hat-2' }))
    )
  })

  it('falls back to the authorized default when the saved role is outside the current scope', async () => {
    window.localStorage.setItem('sara_active_hat_id', 'foreign-scope-hat')
    renderShell()
    await waitFor(() =>
      expect(mocks.setActiveHat).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'hat-1' }))
    )
    expect(mocks.setActiveHat).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: 'foreign-scope-hat' })
    )
  })

  it('keeps a non-default role and workspace requests stable across ten same-user objects', async () => {
    state.hatsPayload = [
      ...state.hats,
      { ...state.hats[0], id: 'hat-2', name: 'Research Lead', is_default: false },
    ]
    const view = renderShell()
    const role = screen.getByRole('combobox', { name: 'en:hats.switch' })
    await waitFor(() => expect(role).toHaveTextContent('Research Lead'))
    fireEvent.change(role, { target: { value: 'hat-2' } })
    view.rerender(<TestShell />)
    expect(role).toHaveValue('hat-2')
    const contextRequests = () => vi.mocked(authFetch).mock.calls.filter(
      ([url]) => /\/api\/(hats|tenants|me)$/.test(String(url))
    ).length
    const initialRequests = contextRequests()
    mocks.setActiveHat.mockClear()
    mocks.setHats.mockClear()
    mocks.roleSwitcher.mockClear()

    for (let index = 0; index < 10; index++) {
      state.user = { ...state.user!, id: 'user-1' }
      await act(async () => view.rerender(<TestShell />))
      expect(role).toHaveValue('hat-2')
      expect(contextRequests()).toBe(initialRequests)
    }
    expect(mocks.setActiveHat).not.toHaveBeenCalled()
    expect(mocks.setHats).not.toHaveBeenCalled()
    expect(mocks.roleSwitcher.mock.calls.every(([props]) => !props.loading)).toBe(true)
  })

  it('clears stale hats on logout and fetches a fresh scope for the next user', async () => {
    const view = renderShell()
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'en:hats.switch' })).toHaveTextContent(
        'Customer Advocate'
      )
    )

    state.user = null
    view.rerender(<TestShell />)

    await waitFor(() => expect(mocks.setHats).toHaveBeenCalledWith([]))
    expect(screen.getByRole('combobox', { name: 'en:hats.switch' })).not.toHaveTextContent(
      'Customer Advocate'
    )

    state.user = { id: 'user-2' }
    state.activeWorkspace = 'tenant-2'
    state.tenants = [{ id: 'tenant-2', name: 'Second Workspace' }]
    state.me = { current_tenant: { id: 'tenant-2' } }
    state.hatsPayload = [
      {
        id: 'hat-user-2',
        tenant_id: 'tenant-2',
        name: 'Second User Role',
        description: null,
        icon: 'Briefcase',
        color: 'blue',
        sort_order: 0,
        prompt_fragment: null,
        is_default: true,
        created_at: '2026-01-01',
        updated_at: '2026-01-01',
      },
    ]
    view.rerender(<TestShell />)

    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'en:hats.switch' })).toHaveTextContent(
        'Second User Role'
      )
    )
    expect(screen.getByRole('combobox', { name: 'en:hats.switch' })).not.toHaveTextContent(
      'Customer Advocate'
    )
  })

  it('renders distinct workspace and hat failure states with retry actions', async () => {
    state.tenantsOk = false
    state.hats = []
    state.hatsOk = false
    renderShell()

    expect(await screen.findByText('en:hats.error')).toHaveAttribute('role', 'alert')
    expect(screen.getByRole('button', { name: 'en:hats.retry' })).toBeInTheDocument()
  })

  it('renders a truthful empty hat state separately from loading and failure', async () => {
    state.hats = []
    state.hatsPayload = []
    renderShell()

    expect(await screen.findByText('en:hats.empty')).toHaveAttribute('role', 'status')
    expect(screen.queryByText('en:hats.error')).not.toBeInTheDocument()
  })

  it('uses locale copy while preserving workspace and hat names verbatim', async () => {
    state.locale = 'de'
    state.activeHat = state.hats[0]
    renderShell()

    expect(screen.getAllByText('de:areas.work').length).toBeGreaterThan(0)
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'de:hats.switch' })).toHaveTextContent(
        'Customer Advocate'
      )
    )
  })

  it('titles a route the catalog does not know from its segment, never from an area', () => {
    state.pathname = '/rapid-review/queue'
    renderShell()

    const header = mocks.topHeader.mock.calls.at(-1)?.[0]
    expect(header.documentTitle).toBe('Rapid review')
    expect(header.areaLabel).toBe('en:shell.productName')
    expect(screen.queryByText('en:areas.today')).not.toBeInTheDocument()
    expect(screen.getByTestId('mobile-bar')).toHaveTextContent('Rapid review')
  })

  it('uses localized shell copy for Settings routes outside the module catalog', () => {
    state.locale = 'de'
    state.pathname = '/settings/appearance'
    renderShell()

    const header = mocks.topHeader.mock.calls.at(-1)?.[0]
    expect(header.documentTitle).toBe('de:settings')
    expect(screen.getByTestId('mobile-bar')).toHaveTextContent('de:settings')
  })

  it('keeps the menu trigger in the phone footer and out of the top bar', () => {
    // Tasks supplies its own footer. The contacts list uses the shared shell footer.
    state.pathname = '/contacts'
    state.mobileViewport = true
    renderShell()

    // Owner feedback round 2: the mobile top bar keeps notifications and nothing else.
    const bar = screen.getByTestId('mobile-bar')
    expect(within(bar).getAllByRole('button')).toHaveLength(1)
    expect(within(bar).getByRole('button')).toHaveAttribute(
      'aria-label',
      'en:controls.notifications: 4'
    )
    expect(within(bar).queryByRole('button', { name: 'en:footerMenu.menu' })).not.toBeInTheDocument()

    const menu = within(phoneFooterNavigation()).getByRole('button', { name: 'en:footerMenu.menu' })
    expect(menu).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(menu)
    expect(screen.getByRole('dialog', { name: 'en:footerMenu.drawer' })).toBeInTheDocument()
    expect(menu).toHaveAttribute('aria-expanded', 'true')

    fireEvent.click(
      within(screen.getByRole('dialog', { name: 'en:footerMenu.drawer' })).getByRole('button', {
        name: 'en:footerMenu.close',
      })
    )
    expect(menu).toHaveAttribute('aria-expanded', 'false')
  })

  it('shows the active issue total without using the unread total or a 99 cap', () => {
    state.unread = 2
    state.activeIssueCount = 124
    renderShell()

    const bar = screen.getByTestId('mobile-bar')
    expect(within(bar).getByRole('button')).toHaveAttribute(
      'aria-label',
      'en:controls.notifications: 124'
    )
  })
})

describe('ShellNavigationContext reader name', () => {
  beforeEach(resetShellState)

  it('names the sidebar row from the profile row rather than stale session metadata', async () => {
    state.user = {
      id: 'user-1',
      email: 'office@example.invalid',
      user_metadata: { full_name: 'office' },
    }
    state.profile = { first_name: 'Erika', last_name: 'Muster' }
    renderShell()

    await waitFor(() => {
      const props = mocks.globalNavigation.mock.calls.at(-1)?.[0]
      expect(profileFooterItem(props).title).toBe('Erika Muster')
    })
  })

  it('publishes the first word of the profile name to the routes', async () => {
    state.user = {
      id: 'user-1',
      email: 'office@example.invalid',
      user_metadata: { full_name: 'office' },
    }
    state.profile = { display_name: 'Erika Muster' }
    renderShell()

    await waitFor(() => expect(screen.getByTestId('reader-given-name')).toHaveTextContent('Erika'))
  })

  it('keeps the login out of the row when nothing but the login exists', async () => {
    state.user = {
      id: 'user-1',
      email: 'office@example.invalid',
      user_metadata: { full_name: 'office' },
    }
    // What core synthesises for a reader with no profile row of their own.
    state.profile = { full_name: 'office', display_name: 'office', email: 'office@example.invalid' }
    renderShell()

    await waitFor(() => {
      const props = mocks.globalNavigation.mock.calls.at(-1)?.[0]
      expect(profileFooterItem(props).title).toBe('office@example.invalid')
    })
    expect(screen.getByTestId('reader-given-name')).toBeEmptyDOMElement()
  })

  it('falls back to the session metadata when the profile request fails', async () => {
    state.user = {
      id: 'user-1',
      email: 'ada@example.invalid',
      user_metadata: { full_name: 'Ada Example' },
    }
    state.profileOk = false
    renderShell()

    await waitFor(() => {
      const props = mocks.globalNavigation.mock.calls.at(-1)?.[0]
      expect(profileFooterItem(props).title).toBe('Ada Example')
    })
    // The shell publishes nothing, and the route's own metadata derivation stands.
    expect(screen.getByTestId('reader-given-name')).toBeEmptyDOMElement()
  })
})

describe('ShellNavigationContext chat recents seam', () => {
  beforeEach(resetShellState)

  it('lists loaded threads as canonical conversation links and marks the open one', () => {
    state.search = 'conversation=thread-2'
    renderChatShell([
      { id: 'thread-1', title: 'Launch plan', last_message: { content: 'first' } },
      { id: 'thread-2', title: 'Pricing', last_message: null },
    ])

    const items = railPanel().getAllByRole('link')
    expect(items.map((item) => item.getAttribute('href'))).toEqual([
      '/chat?conversation=thread-1',
      '/chat?conversation=thread-2',
    ])
    expect(items[1]).toHaveAttribute('aria-current', 'page')
    expect(items[0]).not.toHaveAttribute('aria-current')
    // REPLACE, never stack (SPEC §0): the list left the app navigation for the rail, so the nav
    // draws no context section beside it — one inventory, not two.
    expect(screen.getByTestId('desktop-context-items')).toBeEmptyDOMElement()
    expect(lastNavigationProps().contextItems).toBeUndefined()
  })

  it('names an untitled thread from the catalogue instead of leaving the row blank', () => {
    renderChatShell([{ id: 'thread-1', title: '   ', last_message: null }])

    expect(railPanel().getByRole('link')).toHaveTextContent('en:context.untitled')
  })

  it('asks for threads only on the chat surface', () => {
    // A route outside the chat surface manages no inventory at all: no request, no
    // `contextItems` prop, and the section under the menu is switched off rather than drawn empty.
    state.pathname = '/notes'
    renderShell()
    expect(mocks.infiniteThreads).not.toHaveBeenCalled()
    expect(mocks.taskBoards).not.toHaveBeenCalled()
    expect(lastNavigationProps().contextItems).toBeUndefined()
    expect(lastNavigationProps().showContext).toBe(false)
  })

  it('writes an archive immediately and reverses it from its toast', () => {
    renderChatShell([{ id: 'thread-1', title: 'Launch plan', last_message: null }])

    chooseRowAction('Launch plan', 'en:archive')

    expect(mocks.updateThread).toHaveBeenCalledWith({
      id: 'thread-1',
      data: { is_archived: true },
    }, expect.anything())
    // The row leaves the list at once and the toast, not a second notice in the list, offers the opposite.
    expect(railPanel().queryByRole('link', { name: 'Launch plan' })).toBeNull()
    expect(railPanel().queryByRole('status')).toBeNull()
    expect(lastToast().title).toBe('en:context.archivedNotice: Launch plan')

    lastToast().undo()
    expect(mocks.updateThread).toHaveBeenLastCalledWith({
      id: 'thread-1',
      data: { is_archived: false },
    }, expect.anything())
    expect(railPanel().queryByRole('status')).toBeNull()
    expect(railPanel().getByRole('link', { name: 'Launch plan' })).toBeInTheDocument()
  })

  it('holds a delete for the undo window and sends nothing when it is undone', () => {
    vi.useFakeTimers()
    try {
      renderChatShell([{ id: 'thread-1', title: 'Launch plan', last_message: null }])

      chooseRowAction('Launch plan', 'en:delete')

      // Held, not sent: a delete cascades the thread's messages and cannot be undone server-side.
      expect(mocks.deleteThread).not.toHaveBeenCalled()
      expect(railPanel().queryByRole('link', { name: 'Launch plan' })).toBeNull()

      // The held delete lives in the Deleted scope, which holds exactly the open undo windows.
      chooseRailScope('recents', 'deleted')
      const notice = railPanel().getByRole('status')
      expect(notice).toHaveTextContent('en:context.deletedNotice: Launch plan')

      fireEvent.click(within(notice).getByRole('button', { name: 'en:context.undo' }))
      act(() => {
        vi.advanceTimersByTime(THREAD_UNDO_WINDOW_MS * 2)
      })
      expect(mocks.deleteThread).not.toHaveBeenCalled()
      expect(railPanel().queryByRole('status')).toBeNull()

      // Undone means back in the list, not merely out of the notice.
      chooseRailScope('deleted', 'recents')
      expect(railPanel().getByRole('link', { name: 'Launch plan' })).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends the held delete once the undo window closes', () => {
    vi.useFakeTimers()
    try {
      renderChatShell([{ id: 'thread-1', title: 'Launch plan', last_message: null }])

      chooseRowAction('Launch plan', 'en:delete')
      chooseRailScope('recents', 'deleted')
      expect(railPanel().getByRole('status')).toHaveTextContent(
        'en:context.deletedNotice: Launch plan'
      )

      act(() => {
        vi.advanceTimersByTime(THREAD_UNDO_WINDOW_MS - 1)
      })
      expect(mocks.deleteThread).not.toHaveBeenCalled()
      // Still inside the window, so still reversible.
      expect(railPanel().getByRole('status')).toBeInTheDocument()

      act(() => {
        vi.advanceTimersByTime(1)
      })
      expect(mocks.deleteThread).toHaveBeenCalledTimes(1)
      expect(mocks.deleteThread).toHaveBeenCalledWith('thread-1', expect.anything())
      expect(railPanel().queryByRole('status')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('renames through the read model without leaving an undo entry behind', () => {
    renderChatShell([{ id: 'thread-1', title: 'Launch plan', last_message: null }])

    chooseRowAction('Launch plan', 'en:rename')
    const field = railPanel().getByRole('textbox', { name: 'en:context.renameLabel' })
    fireEvent.change(field, { target: { value: 'Launch plan v2' } })
    fireEvent.submit(field.closest('form') as HTMLFormElement)

    expect(mocks.updateThread).toHaveBeenCalledWith({
      id: 'thread-1',
      data: { title: 'Launch plan v2' },
    }, expect.anything())
    expect(railPanel().queryByRole('status')).toBeNull()
  })

  it('reads archived threads for the archived scope and lists nothing for deleted', () => {
    renderChatShell([{ id: 'thread-1', title: 'Launch plan', last_message: null }])
    expect(mocks.infiniteThreads).toHaveBeenCalledWith({ archived: false, limit: 20 })

    chooseRailScope('recents', 'archived')
    expect(mocks.infiniteThreads).toHaveBeenLastCalledWith({ archived: true, limit: 20 })
    // The scope the reader is in stays readable on the rail's own control.
    expect(railScopeTrigger()).toHaveAttribute(
      'aria-label',
      'en:context.scopeLabel: en:context.scopes.archived'
    )

    chooseRailScope('archived', 'deleted')
    // The Deleted scope holds exactly what is still inside its undo window — nothing here.
    expect(railPanel().queryAllByRole('link')).toEqual([])
    expect(screen.getByTestId('chat-rail-panel')).toHaveTextContent('en:context.empty.deleted')
  })

  it('filters the loaded threads by the search value and clears it on a scope change', () => {
    renderChatShell([
      { id: 'thread-1', title: 'Launch plan', last_message: { content: 'ship it' } },
      { id: 'thread-2', title: 'Pricing', last_message: null },
    ])

    fireEvent.change(railSearchField(), { target: { value: 'pric' } })
    expect(railPanel().queryByRole('link', { name: 'Launch plan' })).toBeNull()
    expect(railPanel().getByRole('link', { name: 'Pricing' })).toBeInTheDocument()

    // The last message counts, not only the title.
    fireEvent.change(railSearchField(), { target: { value: 'ship' } })
    expect(railPanel().queryByRole('link', { name: 'Pricing' })).toBeNull()
    expect(railPanel().getByRole('link', { name: 'Launch plan' })).toBeInTheDocument()

    chooseRailScope('recents', 'archived')
    expect(railSearchField()).toHaveValue('')
    expect(railPanel().getAllByRole('link')).toHaveLength(2)
  })

  it('offers the command-bar search only where a thread list exists and moves focus to it', () => {
    const notes = renderShell()
    expect(mocks.topHeader.mock.calls.at(-1)?.[0].onSearch).toBeUndefined()
    notes.unmount()

    mocks.topHeader.mockClear()
    renderChatShell([{ id: 'thread-1', title: 'Launch plan', last_message: null }])
    const onSearch = mocks.topHeader.mock.calls.at(-1)?.[0].onSearch as () => void
    expect(onSearch).toBeTypeOf('function')
    expect(mocks.topHeader.mock.calls.at(-1)?.[0].searchShortcut).toBe('')

    // The command bar owns no field of its own: the press moves focus into the rail's search.
    const field = railSearchField()
    expect(field).not.toHaveFocus()
    act(() => onSearch())
    expect(field).toHaveFocus()

    // The signal is a counter, not a flag: a second press reaches the field again after the reader
    // moved away, which is why the same button can be pressed twice.
    field.blur()
    expect(field).not.toHaveFocus()
    act(() => onSearch())
    expect(field).toHaveFocus()
  })

  it('reports scroll ownership for the migrated routes only', () => {
    state.pathname = '/notes'
    const { unmount } = renderShell()
    expect(screen.getByTestId('scroll-owner')).toHaveTextContent('false')
    unmount()

    const chat = renderChatShell([])
    expect(screen.getByTestId('scroll-owner')).toHaveTextContent('true')
    chat.unmount()

    // `/tasks` is a `workspace` layout as of 6B and owns its own scroll container too.
    state.pathname = '/tasks'
    renderShell()
    expect(screen.getByTestId('scroll-owner')).toHaveTextContent('true')
  })
})

describe('ShellNavigationContext sidebar without a board list', () => {
  beforeEach(resetShellState)

  it.each(['/work', '/tasks', '/calendar', '/'])(
    'draws no section under the menu and asks for no boards on %s',
    (pathname) => {
      state.pathname = pathname
      state.search = pathname === '/tasks' ? 'board=board-1' : ''
      state.boards = [{ id: 'board-1', name: 'Delivery', archived_at: null }]
      renderShell()

      // Boards are reached through "Views". The sidebar neither lists them nor requests them, and
      // it shows no heading with a count of zero in their place.
      expect(mocks.taskBoards).not.toHaveBeenCalled()
      expect(lastNavigationProps().showContext).toBe(false)
      expect(lastNavigationProps().contextItems).toBeUndefined()
      expect(screen.getByTestId('desktop-context-items')).toBeEmptyDOMElement()
    }
  )

  it("keeps the chat surface's own Recents", () => {
    renderChatShell([{ id: 'thread-1', title: 'Launch plan', last_message: null }])

    // The chat surface keeps its Recents, but not in the app navigation: they moved into the rail
    // the frame mounts as its leading panel, and the nav draws no second section beside them.
    expect(lastNavigationProps().showContext).toBe(false)
    expect(lastNavigationProps().contextItems).toBeUndefined()
    expect(screen.getByTestId('desktop-context-items')).toBeEmptyDOMElement()
    expect(railPanel().getByRole('link', { name: 'Launch plan' })).toHaveAttribute(
      'href',
      '/chat?conversation=thread-1'
    )
  })
})

describe('ShellNavigationContext mobile chat history', () => {
  beforeEach(resetShellState)

  function renderMobileChat(
    threads: Array<{
      id: string
      title: string | null
      last_message: { content: string | null } | null
    }> = []
  ) {
    state.mobileViewport = true
    return renderChatShell(threads)
  }

  function historyTrigger() {
    return screen.queryByRole('button', { name: 'en:chatFooter.history' })
  }

  it('offers the history control in the phone footer on the chat surface', () => {
    renderMobileChat()

    const trigger = historyTrigger()
    expect(trigger).not.toBeNull()
    expect(screen.getByTestId('phone-footer')).toContainElement(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog')
    // Closed, the control points at nothing: `aria-controls` may only name an element that exists.
    expect(trigger).not.toHaveAttribute('aria-controls')
  })

  it('keeps the control off the chat surface at desktop widths', () => {
    state.mobileViewport = false
    renderChatShell([])

    expect(historyTrigger()).toBeNull()
    expect(mocks.chatHistoryDrawer).not.toHaveBeenCalled()
  })

  it('keeps the control off every other route at mobile widths', () => {
    state.mobileViewport = true
    state.pathname = '/tasks'
    renderShell()

    expect(historyTrigger()).toBeNull()
    expect(mocks.chatHistoryDrawer).not.toHaveBeenCalled()
  })

  it('opens the drawer from the control and names the open dialog on it', () => {
    renderMobileChat([{ id: 'thread-1', title: 'Launch plan', last_message: null }])

    act(() => {
      fireEvent.click(historyTrigger() as HTMLElement)
    })

    const dialog = screen.getByRole('dialog', { name: 'en:controls.chatHistory' })
    expect(dialog).toBeInTheDocument()
    expect(historyTrigger()).toHaveAttribute('aria-expanded', 'true')
    expect(historyTrigger()).toHaveAttribute('aria-controls', 'chat-history-drawer')
  })

  it('feeds the drawer the same Recents state the rail reads', () => {
    renderMobileChat([
      { id: 'thread-1', title: 'Launch plan', last_message: null },
      { id: 'thread-2', title: 'Pricing', last_message: null },
    ])

    act(() => {
      fireEvent.click(historyTrigger() as HTMLElement)
    })

    const drawerProps = mocks.chatHistoryDrawer.mock.calls.at(-1)?.[0]
    expect(drawerProps.recents.items.map((item: { id: string }) => item.id)).toEqual([
      'thread-1',
      'thread-2',
    ])
    expect(drawerProps.routeKey).toBe('/chat')
    expect(drawerProps.closeLabel).toBe('en:controls.closeChatHistory')
    expect(screen.getAllByTestId('drawer-item').map((node) => node.textContent)).toEqual([
      'Launch plan',
      'Pricing',
    ])
    // One inventory on two surfaces: the phone's drawer and the frame's leading panel show the same
    // conversations with the same canonical targets — not two lists that could disagree.
    expect(
      railPanel()
        .getAllByRole('link')
        .map((link) => link.getAttribute('href'))
    ).toEqual(['/chat?conversation=thread-1', '/chat?conversation=thread-2'])
  })

  it('archives from the drawer and shows the undo entry in the shared inventory', () => {
    renderMobileChat([{ id: 'thread-1', title: 'Launch plan', last_message: null }])

    act(() => {
      fireEvent.click(historyTrigger() as HTMLElement)
    })
    const drawerProps = mocks.chatHistoryDrawer.mock.calls.at(-1)?.[0]
    act(() => {
      drawerProps.recents.rowActions.onArchive('thread-1')
    })

    expect(mocks.updateThread).toHaveBeenCalledWith({
      id: 'thread-1',
      data: { is_archived: true },
    })
    // One inventory: the row left the drawer and the rail at the same time, and the undo entry is
    // on both.
    const shared = mocks.chatHistoryDrawer.mock.calls.at(-1)?.[0].recents
    expect(shared.pending).toEqual([{ id: 'thread-1', title: 'Launch plan', action: 'archived' }])
    expect(shared.items).toEqual([])
    expect(screen.queryAllByTestId('drawer-item')).toEqual([])
    expect(railPanel().queryByRole('link', { name: 'Launch plan' })).toBeNull()
    expect(railPanel().getByRole('status')).toHaveTextContent(
      'en:context.archivedNotice: Launch plan'
    )
  })

  it('leaves the burger tab untouched — the drawer is chat navigation, not the global menu', () => {
    renderMobileChat()

    const menu = within(screen.getByTestId('phone-footer')).getByRole('button', {
      name: 'en:footerMenu.menu',
    })
    expect(menu).toHaveAttribute('aria-expanded', 'false')
    act(() => {
      fireEvent.click(historyTrigger() as HTMLElement)
    })
    // Opening the history drawer is not opening the shell menu.
    expect(menu).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('dialog', { name: 'en:footerMenu.drawer' })).not.toBeInTheDocument()
  })
})

describe('matchesThreadQuery', () => {
  const thread = { title: 'Launch plan', last_message: { content: 'Ship on Friday' } }

  it.each(['', '   ', 'launch', 'PLAN', 'friday'])('keeps the thread for %o', (query) => {
    expect(matchesThreadQuery(thread, query)).toBe(true)
  })

  it('drops a thread neither field mentions', () => {
    expect(matchesThreadQuery(thread, 'invoice')).toBe(false)
  })

  it('handles a thread with no title and no last message', () => {
    expect(matchesThreadQuery({ title: null, last_message: null }, 'anything')).toBe(false)
    expect(matchesThreadQuery({ title: null, last_message: null }, '')).toBe(true)
  })
})

describe('deriveRouteTitle', () => {
  it.each([
    ['/design-system', 'Design system'],
    ['/forgot-password', 'Forgot password'],
    ['/rapid-review/queue', 'Rapid review'],
    ['/auth_debug', 'Auth debug'],
  ])('names %s from its first segment', (pathname, expected) => {
    expect(deriveRouteTitle(pathname)).toBe(expected)
  })

  it.each(['/', '', '///'])(
    'reports %o as unnameable so the caller can use the product name',
    (pathname) => {
      expect(deriveRouteTitle(pathname)).toBeNull()
    }
  )
})

describe('global menu search shortcut', () => {
  beforeEach(() => {
    resetShellState()
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
  })
  it.each(['/chat', '/', '/work', '/contacts'])('opens focused search and restores the route on Escape from %s', async (pathname) => {
    state.pathname = pathname
    renderShell()
    const origin = screen.getByRole('button', { name: 'new-conversation' })
    origin.focus()
    fireEvent.keyDown(origin, { key: 'k', ctrlKey: true })
    const dialog = await screen.findByRole('dialog', { name: 'en:search.label' })
    expect(within(dialog).getByRole('searchbox')).toHaveFocus()
    fireEvent.keyDown(within(dialog).getByRole('searchbox'), { key: 'k', ctrlKey: true })
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'en:search.label' })).not.toBeInTheDocument())
    expect(state.pathname).toBe(pathname)
    expect(state.pushed).toEqual([])
    expect(origin).toHaveFocus()
  })
  it('respects a field-owned shortcut and supports unclaimed Command K inside a field', async () => {
    renderShell()
    const field = document.createElement('input')
    document.body.appendChild(field)
    field.addEventListener('keydown', (event) => event.preventDefault())
    fireEvent.keyDown(field, { key: 'k', ctrlKey: true, cancelable: true })
    field.remove()
    const claimed = new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true })
    claimed.preventDefault()
    fireEvent(window, claimed)
    expect(screen.queryByRole('dialog', { name: 'en:search.label' })).not.toBeInTheDocument()
    const unclaimed = document.createElement('input')
    document.body.appendChild(unclaimed)
    unclaimed.focus()
    fireEvent.keyDown(unclaimed, { key: 'k', metaKey: true })
    expect(await screen.findByRole('dialog', { name: 'en:search.label' })).toBeInTheDocument()
    unclaimed.remove()
  })
})
