'use client'

import * as React from 'react'
import dynamic from 'next/dynamic'
import { useLocale, useTranslations } from 'next-intl'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'

import { AppFooter } from '@/components/layout/AppFooter'
import { ChatFooterControls, ChatFooterLead } from '@/components/layout/ChatFooterControls'
import { AreaFooterControls, type AreaFooterEntry } from '@/components/layout/AreaFooterControls'
import { EmailsFooterControls } from '@/components/layout/EmailsFooterControls'
import { NotesFooterControls } from '@/components/layout/NotesFooterControls'
import { useNotesPhoneUi } from '@/components/notes/notes-phone-ui-store'
import { setEmailsPhoneSheet } from '@/components/emails-v2/emails-phone-ui-store'
import { CHAT_HISTORY_DRAWER_ID, ChatHistorySheet } from '@/components/layout/ChatHistorySheet'
import {
  ChatRecentsContext,
  useChatRecents,
  useChatRecentsSurface,
  type ChatDateGroup,
  type ChatRecentsCopy,
} from '@/components/layout/chat-recents'
import { ChatRail, type ChatRailCopy } from '@/components/layout/chat-rail/ChatRail'
import type { ChatRailListCopy } from '@/components/layout/chat-rail/ChatRailList'
import { useChatRailResize } from '@/components/layout/chat-rail/useChatRailResize'
import { routeOwnsScroll } from '@/components/layout/route-scroll-ownership'
import { useModules } from '@/components/modules/ModulesProvider'
import { NotificationBellPanel } from '@/components/notifications/NotificationBellPanel'
import { useNotifications } from '@/components/notifications/NotificationProvider'
import {
  Avatar,
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  type AppFrameNavigationMode,
  type ComboboxOption,
  type IconName,
  type DrawerPoint,
} from '@/design-system'
import { Dialog, DialogContent } from '@/design-system/primitives/Dialog'
import { useToast } from '@/design-system/primitives/Toast'
import { GlobalNavigation } from '@/design-system/layout/GlobalNavigation'
import {
  RoleSwitcher,
  type RoleSwitcherOption,
} from '@/design-system/layout/GlobalNavigation/RoleSwitcher'
import type {
  GlobalNavigationContextPendingItem,
  GlobalNavigationContextScope,
  GlobalNavigationProps,
} from '@/design-system/layout/GlobalNavigation'
import {
  SEARCH_NAVIGATION_ITEM,
  MODULE_AREA_MAP,
  MODULE_NAVIGATION_ICON_MAP,
  NAVIGATION_AREAS,
  resolveNavigationArea,
  type NavigationArea,
  type NavigationModuleKey,
} from '@/design-system/layout/GlobalNavigation/navigation-model'
import { MobileBar, useMobileNavigationViewport } from '@/design-system/layout/MobileNavigation'
import { WorkspaceSearch } from '@/components/search/WorkspaceSearch'
import { PageTitleTopHeader } from './BrowserPageTitle'
import topHeaderStyles from '@/design-system/layout/TopHeader/TopHeader.module.css'
import {
  ReaderGivenNameContext,
  resolveProfileGivenName,
  resolveReaderDisplayName,
} from '@/features/chat/model/reader-name'
import { ContextualHelp } from '@/features/help/ContextualHelp'
import type { CompanionDraftMemory, CompanionDraftRequest } from '@/features/companion/CompanionPanel'
import {
  cancelHandoff,
  usePendingHandoffThreadId,
  useRenderedThreadId,
} from '@/features/companion/companion-handoff'
import { SARA_PORTRAIT_SRC } from '@/lib/sara-portrait'
import { isUiLocale } from '@/i18n/config'
import { formatDisplayTime } from '@/i18n/formats'
import { getActiveWorkspaceId } from '@/lib/active-workspace'
import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'
import {
  clampChatRailWidth,
  DEFAULT_CHAT_RAIL_WIDTH,
  writeChatRailOpenCookie,
  clampCompanionWidth,
  DEFAULT_COMPANION_WIDTH,
  MAX_COMPANION_WIDTH,
  MIN_COMPANION_WIDTH,
  writeCompanionOpenCookie,
  writeCompanionSheetHeightCookie,
  writeCompanionWidthCookie,
} from '@/lib/chat-rail-cookie'
import { ColumnResizeHandle } from '@/components/layout/ColumnResizeHandle'
import {
  pluginAppHref,
  pluginNavigationKey,
  pluginNavigationLabel,
  usePluginNavigationEntries,
} from '@/lib/api/plugin-navigation'
import { ChatListContext } from '@/features/chat/panes/menu/chat-list'
import { startNewConversation } from '@/lib/chat-navigation'
import {
  CurrentUserProfileContext,
  resolveCurrentUserAvatarUrl,
  useCurrentUserProfileQuery,
} from '@/lib/current-user-profile'
import { getSavedHatId, useHats } from '@/lib/hat-context'
import type { HatBootstrapHint } from '@/lib/hat-bootstrap'
import { resolveClientTimezone, subscribeToTimezoneChange } from '@/lib/locale-cookie'
import {
  findModuleByPath,
  resolveModuleNavigationGroup,
  type ModuleCatalogItem,
  type ModuleKey,
} from '@/lib/modules/catalog'
import { useAuth } from '@/lib/supabase/auth-context'
import { loadCode } from '@/lib/load-code'
import { whenIdle } from '@/lib/when-idle'
import type { Hat } from '@/types/hats'

/* The companion is a whole conversation. A page that does not show it on opening does not wait for it. */
const CompanionPanel = dynamic(() => loadCode(() => import('@/features/companion/CompanionPanel')).then((module) => module.CompanionPanel), { loading: () => null })

const NAVIGATION_MODE_STORAGE_KEY = 'sara.shell.navigation-mode'
const ALL_HATS_VALUE = '__all-hats__'
const UNASSIGNED_HAT_NAME = 'Unassigned'
const NO_HAT_SCOPE = '__no-hat-scope__'

const AREA_DESTINATION_MODULE = {
  ask: 'chat',
  today: 'home',
  work: 'work',
  relations: 'contacts',
  knowledge: 'notes',
} as const satisfies Record<NavigationArea, NavigationModuleKey>

interface WorkspaceOption {
  id: string
  name: string
}

export interface ShellNavigationValue {
  navigation: React.ReactNode
  commandBar: React.ReactNode
  mobileBar: React.ReactNode
  mobileNavigation: React.ReactNode
  /** The shell uses the shared phone footer in the mobile navigation slot. */
  mobileNavigationKind: 'footer'
  /** Opens the always-on SARA companion (a sheet on phones, a column on wide screens). */
  openCompanion: () => void
  companionOpen: boolean
  toggleCompanion: () => void
  /** Opens the current Companion and adds a reference to the user's draft without sending it. */
  openCompanionWithDraft: (text: string, todayCard?: CompanionDraftRequest['todayCard']) => boolean
  navigationMode: AppFrameNavigationMode
  navigationLabel: string
  mainLabel: string
  skipLinkLabel: string
  navigationKey: string
  routeAnnouncement: string
  /** True when the current route brings its own scroll containers (see `route-scroll-ownership`). */
  routeOwnsScroll: boolean
  /**
   * The chat rail (SPEC §2): a second column between the app navigation and the conversation, on
   * the chat surface only. `undefined` everywhere else, where the frame keeps its two-column grid.
   */
  leadingPanel?: React.ReactNode
  /** The rail's resolved track width in px — 0 while collapsed. Absent with the panel. */
  leadingPanelWidth?: number
  /** True while the rail's resize handle is dragged, so the frame drops the width transition. */
  leadingPanelDragging?: boolean
  trailingPanel?: React.ReactNode
  /** The companion column's dragged width in px; absent keeps the 420px measure. */
  trailingPanelWidth?: number
  /**
   * The reader's given name from the authoritative `user_profiles` row, or `null`.
   *
   * The shell is the one place that fetches it, so every surface that greets or names the reader
   * reads the same word. It is published to the routes through `ReaderGivenNameContext`.
   */
  readerGivenName: string | null
  closeTransientNavigation: () => void
  setDamMobileSelectionActive: (active: boolean) => void
}

// The Recents state moved to `chat-recents` so the mobile history drawer and this sidebar section
// read one inventory. These names keep their old home as a re-export.
export {
  matchesThreadQuery,
  SIDEBAR_THREAD_PAGE_SIZE,
  THREAD_UNDO_WINDOW_MS,
} from '@/components/layout/chat-recents'

// `startNewConversation` moved to `@/lib/chat-navigation` so the chat route can call the same
// function without crossing the `features/**` → `components/**` import boundary. Kept as a
// re-export here so this module's existing public surface — and its test's import line — stay put.
export { startNewConversation } from '@/lib/chat-navigation'

const ShellNavigationContext = React.createContext<ShellNavigationValue | null>(null)

/** One destination of the shared phone footer menu. */
export interface ShellMobileMenuEntry {
  id: string
  href: string
  icon: IconName
  label: string
  active: boolean
  /** An action instead of a page. */
  onSelect?: () => void
}

/**
 * The complete phone menu for routes that bring their own footer (Today): main destinations,
 * everything else, the workspace search and the role (hat) control. It sits in its own context so
 * that only the routes that use it re-render when it changes.
 */
export interface ShellMobileMenu {
  items: ShellMobileMenuEntry[]
  moreItems: ShellMobileMenuEntry[]
  openSearch: () => void
  role: {
    label: string
    value: string
    options: { value: string; label: string }[]
    disabled: boolean
    onChange: (value: string) => void
  } | null
}

const ShellMobileMenuContext = React.createContext<ShellMobileMenu | null>(null)

/** The phone menu entries, or `null` outside the shell. */
export function useShellMobileMenu(): ShellMobileMenu | null {
  return React.useContext(ShellMobileMenuContext)
}

function isNavigationModuleKey(value: string): value is NavigationModuleKey {
  return Object.prototype.hasOwnProperty.call(MODULE_AREA_MAP, value)
}

export function deriveVisibleNavigationAreas(
  catalog: readonly ModuleCatalogItem[],
  isVisible: (key: ModuleKey) => boolean
): NavigationArea[] {
  return NAVIGATION_AREAS.flatMap(({ area }) => {
    const destinationModule = AREA_DESTINATION_MODULE[area]
    const hasDestination = catalog.some((module) => module.key === destinationModule)
    return hasDestination && isVisible(destinationModule as ModuleKey) ? [area] : []
  })
}

export function formatShellClock(
  locale: string,
  value: Date | number | string,
  timeZone?: string | null
): string {
  return formatDisplayTime(isUiLocale(locale) ? locale : 'en', value, timeZone)
}

function parseWorkspaceOptions(payload: unknown): WorkspaceOption[] {
  if (!Array.isArray(payload)) return []
  return payload.flatMap((candidate) => {
    if (
      typeof candidate !== 'object' ||
      candidate === null ||
      typeof (candidate as { id?: unknown }).id !== 'string' ||
      typeof (candidate as { name?: unknown }).name !== 'string'
    ) {
      return []
    }
    const id = (candidate as { id: string }).id.trim()
    const name = (candidate as { name: string }).name.trim()
    return id && name ? [{ id, name }] : []
  })
}

function readCurrentWorkspaceId(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null
  const currentTenant = (payload as { current_tenant?: unknown }).current_tenant
  if (typeof currentTenant !== 'object' || currentTenant === null) return null
  const id = (currentTenant as { id?: unknown }).id
  return typeof id === 'string' && id.trim() ? id : null
}

function parseHats(payload: unknown): Hat[] {
  if (!Array.isArray(payload)) return []
  return payload.filter(
    (candidate): candidate is Hat =>
      typeof candidate === 'object' &&
      candidate !== null &&
      typeof (candidate as { id?: unknown }).id === 'string' &&
      typeof (candidate as { name?: unknown }).name === 'string'
  )
}

function currentAreaDefinition(activeModule: NavigationModuleKey | null) {
  const area = resolveNavigationArea(activeModule) ?? 'today'
  return NAVIGATION_AREAS.find((definition) => definition.area === area) ?? NAVIGATION_AREAS[1]
}

/**
 * Titles a route the module catalog does not know.
 *
 * The area fallback above resolves to "today", so an unmatched route used to claim the
 * "Today" label as its heading and breadcrumb. The first path segment is the honest name;
 * `null` means there is no segment to name (the root path), and the caller falls back to
 * the product name.
 */
export function deriveRouteTitle(pathname: string): string | null {
  const [segment] = pathname.split('/').filter(Boolean)
  if (!segment) return null
  const words = decodeURIComponent(segment).replace(/[-_]+/gu, ' ').trim()
  if (!words) return null
  return `${words.charAt(0).toLocaleUpperCase()}${words.slice(1)}`
}

interface AreaCrumb {
  label: string
  href: string
}

/**
 * The first crumb of the command bar: the route's area, unless that would only repeat the title.
 *
 * A module that is its area's namesake (`/work` in "Arbeit", `/contacts` in "Kontakte") used to
 * read "Arbeit / Arbeit": the area crumb said nothing the title did not. Such a route, like a route
 * with no area at all (`/settings`), is placed under the product instead -- "SARA / Arbeit".
 * Compared as rendered, because the area and module names are separate catalogue entries that
 * coincide in one locale and not in another.
 */
export function resolveAreaCrumb(
  area: AreaCrumb | null,
  documentTitle: string,
  product: AreaCrumb
): AreaCrumb {
  if (!area) return product
  const repeatsTitle =
    area.label.localeCompare(documentTitle, undefined, { sensitivity: 'accent' }) === 0
  return repeatsTitle ? product : area
}

type ShellGlobalNavigationProps = Omit<
  GlobalNavigationProps,
  | 'contextGroups'
  | 'contextItems'
  | 'contextPending'
  | 'contextRowActions'
  | 'contextScope'
  | 'contextSearch'
  | 'onContextScopeChange'
  | 'onContextUndo'
>

/**
 * The one `useChatRecents` call for the chat surface, published through `ChatRecentsContext`.
 *
 * The rail (desktop column), the history drawer (phone) and the app navigation all read this same
 * object, so one undo window, one scope and one search serve every surface. It is a separate
 * component so its query activation follows the chat surface while the surrounding tree stays
 * mounted across routes, including the companion conversation in the app frame.
 */
function ChatRecentsStateProvider({
  children,
  untitledLabel,
  noticeCopy,
  groupLabels,
  searchFocusSignal,
  active,
}: {
  children: React.ReactNode
  untitledLabel: string
  noticeCopy: ChatRecentsCopy
  groupLabels: Readonly<Record<ChatDateGroup, string>>
  searchFocusSignal: number
  active: boolean
}) {
  const recents = useChatRecents(untitledLabel, noticeCopy, searchFocusSignal, groupLabels, active)
  return (
    <ChatRecentsContext.Provider value={active ? recents : null}>
      <ChatListContext.Provider value={active ? recents : null}>{children}</ChatListContext.Provider>
    </ChatRecentsContext.Provider>
  )
}

/**
 * The rail host: the chat surface's leading panel. It reads the shared Recents state rather than
 * owning one, and renders nothing until that state exists.
 */
function ChatRecentsRailHost({
  copy,
  open,
  onOpenChange,
  width,
  onWidthChange,
  onNewChat,
}: {
  copy: ChatRailCopy
  open: boolean
  onOpenChange: (open: boolean) => void
  width: number
  onWidthChange: (width: number) => void
  onNewChat: () => void
}) {
  const recents = useChatRecentsSurface()
  if (!recents) return null
  return (
    <ChatRail
      recents={recents}
      copy={copy}
      open={open}
      onOpenChange={onOpenChange}
      width={width}
      onWidthChange={onWidthChange}
      onNewChat={onNewChat}
    />
  )
}

/** The phone's replacement for the rail: the same list, inside the history drawer. */
function ChatRecentsDrawerHost({
  railCopy,
  history,
}: {
  railCopy: ChatRailListCopy
  history: {
    open: boolean
    onOpenChange: (open: boolean) => void
    title: string
    closeLabel: string
    resizeLabel: string
    pointLabels: Record<'compact' | 'half' | 'full', string>
    routeKey: string
  } | null
}) {
  const recents = useChatRecentsSurface()
  if (!recents || !history) return null
  return (
    <ChatHistorySheet
      open={history.open}
      onOpenChange={history.onOpenChange}
      title={history.title}
      closeLabel={history.closeLabel}
      resizeLabel={history.resizeLabel}
      pointLabels={history.pointLabels}
      railCopy={railCopy}
      recents={recents}
      routeKey={history.routeKey}
    />
  )
}

export function ShellNavigationProvider({
  children,
  initialHatDisplay,
  initialChatRailWidth,
  initialChatRailOpen,
  initialCompanionWidth,
  initialCompanionOpen,
  initialCompanionSheetHeight,
}: {
  children: React.ReactNode
  initialHatDisplay?: HatBootstrapHint | null
  /**
   * The chat rail's width and open state read server-side from their cookies, so this client
   * component's very first render (during SSR) already agrees with the client's — the same
   * hydration-mismatch argument `initialNavigationWidth` carries for the shell column.
   */
  initialChatRailWidth?: number
  initialChatRailOpen?: boolean
  /** The companion panel's cookies, read server-side so its first frame is already final. */
  initialCompanionWidth?: number
  initialCompanionOpen?: boolean
  initialCompanionSheetHeight?: import('@/lib/chat-rail-cookie').CompanionSheetHeight | null
}) {
  const t = useTranslations('navigation')
  const helpT = useTranslations('help')
  const companionT = useTranslations('companion')
  const locale = useLocale()
  const pathname = usePathname() || '/'
  const router = useRouter()
  const { user, loading: authLoading, signOut } = useAuth()
  const { toast } = useToast()
  const currentUserId = user?.id ?? null
  const { catalog, modules, isVisible } = useModules()
  const { summary } = useNotifications()
  const { activeHat, hats, setActiveHat, setHats, bootstrapUserId } = useHats()
  const activeModuleItem = React.useMemo(() => findModuleByPath(pathname), [pathname])
  const activeModule =
    activeModuleItem && isNavigationModuleKey(activeModuleItem.key) ? activeModuleItem.key : null
  const areaDefinition = currentAreaDefinition(activeModule)
  const visibleAreas = React.useMemo(
    // Visibility is discovery/UX only. ModulesRouteBoundary and Core remain the authorities.
    () => deriveVisibleNavigationAreas(catalog, isVisible),
    [catalog, isVisible]
  )

  const [navigationMode, setNavigationMode] = React.useState<AppFrameNavigationMode>('auto')
  const subscribeToWideNavigation = React.useCallback((onChange: () => void) => {
    if (typeof window.matchMedia !== 'function') return () => undefined
    const query = window.matchMedia('(width >= 1440px)')
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  const navigationAutoOpen = React.useSyncExternalStore(
    subscribeToWideNavigation,
    () => typeof window.matchMedia === 'function' ? window.matchMedia('(width >= 1440px)').matches : true,
    () => true
  )
  const navigationOpen = navigationMode === 'open' || (navigationMode === 'auto' && navigationAutoOpen)

  const [searchOpen, setSearchOpen] = React.useState(false)
  const searchReturnFocus = React.useRef<HTMLElement | null>(null)
  const openWorkspaceSearch = React.useCallback(() => {
    if (searchOpen) return
    searchReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setSearchOpen(true)
  }, [searchOpen])
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey ||
          !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return
      // Bubble after the field/editor's own handler: a claimed shortcut has already prevented
      // the event (or stopped propagation). Unclaimed fields, including Chat, keep global search.
      event.preventDefault()
      openWorkspaceSearch()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [openWorkspaceSearch])
  const [searchFocusSignal, setSearchFocusSignal] = React.useState(0)
  React.useEffect(() => whenIdle(() => void loadCode(() => import('@/features/companion/CompanionPanel'))), [])
  const [historyOpen, setHistoryOpen] = React.useState(false)
  const [companionOpen, setCompanionOpenState] = React.useState(initialCompanionOpen ?? false)
  const [companionDraft, setCompanionDraft] = React.useState<(CompanionDraftRequest & { cardRoute?: string }) | null>(null)
  const companionDraftSequence = React.useRef(0)
  const consumeCompanionDraft = React.useCallback((id: number) => {
    setCompanionDraft((current) => current?.id === id ? null : current)
  }, [])
  const [companionWidth, setCompanionWidth] = React.useState(() =>
    clampCompanionWidth(initialCompanionWidth ?? DEFAULT_COMPANION_WIDTH)
  )
  const [companionSheetHeight, setCompanionSheetHeightState] = React.useState(
    initialCompanionSheetHeight ?? null
  )
  const setCompanionSheetHeight = React.useCallback((point: DrawerPoint) => {
    setCompanionSheetHeightState(point)
    try {
      writeCompanionSheetHeightCookie(point)
    } catch {
      // The height is a convenience; a blocked cookie jar keeps it for this visit only.
    }
  }, [])
  const companionResize = useChatRailResize(
    companionWidth,
    setCompanionWidth,
    {
      clamp: (value) => clampCompanionWidth(value, typeof window === 'undefined' ? undefined : window.innerWidth),
      persist: writeCompanionWidthCookie,
      edge: 'start',
      resetWidth: DEFAULT_COMPANION_WIDTH,
    }
  )
  const setCompanionOpen = React.useCallback((open: boolean) => {
    // Any deliberate open/close by the reader retires a pending "Open in Chat" handoff.
    cancelHandoff()
    if (open) setHistoryOpen(false)
    setCompanionOpenState(open)
    if (!open) setCompanionDraft(null)
    try {
      writeCompanionOpenCookie(open)
    } catch {
      // The panel remains usable when the browser disallows persistent preferences.
    }
  }, [])
  const closeCompanion = React.useCallback(() => setCompanionOpen(false), [setCompanionOpen])
  // "Open in Chat": close only when the chat page reports the requested thread as painted. The
  // request lapses if the route leaves /chat after arriving there. No timer anywhere.
  const pendingHandoff = usePendingHandoffThreadId()
  const renderedThread = useRenderedThreadId()
  const handoffSawChat = React.useRef(false)
  React.useEffect(() => {
    if (!pendingHandoff) {
      handoffSawChat.current = false
      return
    }
    if (pathname === '/chat') handoffSawChat.current = true
    else if (handoffSawChat.current) cancelHandoff()
  }, [pendingHandoff, pathname])
  React.useEffect(() => {
    if (pendingHandoff && renderedThread === pendingHandoff && pathname === '/chat') closeCompanion()
  }, [pendingHandoff, renderedThread, pathname, closeCompanion])
  const toggleCompanion = React.useCallback(
    () => setCompanionOpen(!companionOpen),
    [companionOpen, setCompanionOpen]
  )
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.altKey ||
        event.shiftKey ||
        !(event.ctrlKey || event.metaKey) ||
        event.key !== '.'
      )
        return
      event.preventDefault()
      toggleCompanion()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [toggleCompanion])
  const subscribeToCompanionViewport = React.useCallback((onChange: () => void) => {
    if (typeof window.matchMedia !== 'function') return () => undefined
    const query = window.matchMedia('(width < 1024px)')
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  const companionOnMobile = React.useSyncExternalStore(
    subscribeToCompanionViewport,
    () => typeof window.matchMedia === 'function' && window.matchMedia('(width < 1024px)').matches,
    () => false
  )
  /**
   * The chat rail's width and open state (SPEC §2). Shell-level rather than rail-level because the
   * app frame sizes its middle grid track from the width: the state has to live above the frame,
   * exactly as `initialNavigationWidth` does for the shell column. The gesture and the cookie
   * write live in `useChatRailResize`; the open state persists here, where it is decided.
   */
  const [chatRailWidth, setChatRailWidth] = React.useState(() =>
    clampChatRailWidth(initialChatRailWidth ?? DEFAULT_CHAT_RAIL_WIDTH)
  )
  const [chatRailOpen, setChatRailOpenState] = React.useState(initialChatRailOpen ?? true)
  const setChatRailOpen = React.useCallback((open: boolean) => {
    setChatRailOpenState(open)
    try {
      writeChatRailOpenCookie(open)
    } catch {
      // A blocked cookie jar leaves the rail usable for this session; the next visit reopens it.
    }
  }, [])
  const chatRailResize = useChatRailResize(chatRailWidth, setChatRailWidth)
  const [damMobileSelectionActive, setDamMobileSelectionActive] = React.useState(false)
  // The bell only ever opens and closes its panel. The desktop header and the phone's top bar each
  // carry their own bell, so each keeps its own open state.
  const [notificationsOpen, setNotificationsOpen] = React.useState(false)
  const [mobileNotificationsOpen, setMobileNotificationsOpen] = React.useState(false)
  const onMobileNavigation = useMobileNavigationViewport()
  const [now, setNow] = React.useState<Date | null>(null)
  const [timeZone, setTimeZone] = React.useState<string | null>(null)
  const [activeWorkspaceId, setActiveWorkspaceIdState] = React.useState<string | null>(null)
  const [workspaceOwnerUserId, setWorkspaceOwnerUserId] = React.useState<string | null>(null)
  const [workspaceReady, setWorkspaceReady] = React.useState(false)
  const [hatOwnerScope, setHatOwnerScope] = React.useState<string | null>(null)
  const [hatsLoading, setHatsLoading] = React.useState(false)
  const [hatsError, setHatsError] = React.useState(false)
  const readerProfileQuery = useCurrentUserProfileQuery(user)
  const readerProfile = readerProfileQuery.data ?? null
  const requestedHatScopeRef = React.useRef<string | null>(null)
  const initialHatDisplayPendingRef = React.useRef(true)
  // Capture the preference before bootstrap clears unverified role state. It is restored only
  // when the authenticated hats response confirms that this role belongs to the current scope.
  const initialHatIdRef = React.useRef<string | null | undefined>(undefined)
  if (initialHatIdRef.current === undefined) initialHatIdRef.current = getSavedHatId()
  const previousHatUserIdRef = React.useRef(currentUserId)
  const hatActionsRef = React.useRef({ activeHat, setActiveHat, setHats })
  hatActionsRef.current = { activeHat, setActiveHat, setHats }

  React.useEffect(() => {
    if ((!authLoading && !currentUserId) ||
      (previousHatUserIdRef.current && previousHatUserIdRef.current !== currentUserId)) {
      initialHatIdRef.current = null
    }
    previousHatUserIdRef.current = currentUserId
  }, [currentUserId, authLoading])

  React.useEffect(() => {
    try {
      const stored = window.localStorage.getItem(NAVIGATION_MODE_STORAGE_KEY)
      if (stored === 'open' || stored === 'collapsed') setNavigationMode(stored)
    } catch {
      // A blocked storage backend leaves the responsive automatic mode intact.
    }
  }, [])

  React.useEffect(() => {
    const updateClock = () => setNow(new Date())
    updateClock()
    const intervalId = window.setInterval(updateClock, 60_000)
    return () => window.clearInterval(intervalId)
  }, [])

  React.useEffect(() => {
    const applyTimezone = () => setTimeZone(resolveClientTimezone())
    applyTimezone()
    return subscribeToTimezoneChange(applyTimezone)
  }, [])

  /**
   * The reader's own profile row — the one name source a reader can actually correct.
   *
   * The session's `user_metadata` is whatever signup stamped on the account and is never revised,
   * so a login-derived placeholder there outlives the real name the account page later wrote. The
   * shell retains the authoritative tenant/user row and every surface reads that one answer: the
   * sidebar profile row below, and the chat greeting through `ReaderGivenNameContext`. A failed
   * request is not an error state here — the metadata derivation is still a correct fallback, so
   * the shell simply keeps no profile.
   */
  const loadWorkspaces = React.useCallback(
    async (signal?: AbortSignal) => {
      if (!currentUserId) {
        setActiveWorkspaceIdState(null)
        setWorkspaceOwnerUserId(null)
        setWorkspaceReady(true)
        return
      }
      const requestUserId = currentUserId
      setWorkspaceReady(false)
      try {
        const [tenantsResponse, meResponse] = await Promise.all([
          authFetch(`${getApiBaseUrl()}/api/tenants`, { cache: 'no-store', signal }),
          authFetch(`${getApiBaseUrl()}/api/me`, { cache: 'no-store', signal }),
        ])
        if (!tenantsResponse.ok || !meResponse.ok) throw new Error('workspace-context-failed')
        const [tenantsPayload, mePayload] = await Promise.all([
          tenantsResponse.json(),
          meResponse.json(),
        ])
        if (signal?.aborted) return
        const authorizedWorkspaces = parseWorkspaceOptions(tenantsPayload)
        const stored = getActiveWorkspaceId(requestUserId)
        const current = readCurrentWorkspaceId(mePayload)
        const selected = [stored, current].find(
          (candidate): candidate is string =>
            Boolean(candidate) &&
            authorizedWorkspaces.some((workspace) => workspace.id === candidate)
        )
        setActiveWorkspaceIdState(selected ?? null)
        setWorkspaceOwnerUserId(requestUserId)
      } catch {
        if (signal?.aborted) return
        setActiveWorkspaceIdState(null)
        setWorkspaceOwnerUserId(requestUserId)
      } finally {
        if (!signal?.aborted) {
          setWorkspaceReady(true)
        }
      }
    },
    [currentUserId]
  )

  const loadHats = React.useCallback(async (scope: string, signal?: AbortSignal) => {
    setHatsLoading(true)
    setHatsError(false)
    try {
      const response = await authFetch(`${getApiBaseUrl()}/api/hats`, {
        cache: 'no-store',
        signal,
      })
      if (!response.ok) throw new Error('hat-context-failed')
      const nextHats = parseHats(await response.json())
      if (signal?.aborted || requestedHatScopeRef.current !== scope) return
      initialHatDisplayPendingRef.current = false
      const preferredId = initialHatIdRef.current ?? hatActionsRef.current.activeHat?.id
      const initialHat = nextHats.find((hat) => hat.id === preferredId)
      initialHatIdRef.current = null
      hatActionsRef.current.setHats(nextHats)
      hatActionsRef.current.setActiveHat(initialHat ?? nextHats.find((hat) => hat.is_default) ?? null)
      setHatOwnerScope(scope)
    } catch {
      if (signal?.aborted || requestedHatScopeRef.current !== scope) return
      initialHatDisplayPendingRef.current = false
      hatActionsRef.current.setHats([])
      hatActionsRef.current.setActiveHat(null)
      setHatOwnerScope(scope)
      setHatsError(true)
    } finally {
      if (!signal?.aborted && requestedHatScopeRef.current === scope) setHatsLoading(false)
    }
  }, [])

  React.useEffect(() => {
    const controller = new AbortController()
    void loadWorkspaces(controller.signal)
    return () => controller.abort()
  }, [loadWorkspaces])

  const workspaceStateMatchesUser = Boolean(currentUserId && workspaceOwnerUserId === currentUserId)
  const safeActiveWorkspaceId = workspaceStateMatchesUser ? activeWorkspaceId : null
  const companionRoute = `${pathname}?${useSearchParams().toString()}`
  // No storage or shared cache. Changing the account, workspace or route discards this editor.
  const discussionMemory = React.useMemo<CompanionDraftMemory>(() => ({ current: null }),
    [companionRoute, currentUserId, safeActiveWorkspaceId])
  const openCompanionWithDraft = React.useCallback((text: string, todayCard?: CompanionDraftRequest['todayCard']) => {
    /* An empty text only opens the companion with its field focused (Today's field hands over). */
    if (!currentUserId || !safeActiveWorkspaceId) return false
    const request = {
      id: ++companionDraftSequence.current,
      userId: currentUserId,
      tenantId: safeActiveWorkspaceId,
      text,
      ...(todayCard ? { todayCard, cardRoute: companionRoute } : {}),
    }
    setCompanionDraft(request)
    setCompanionOpen(true)
    return true
  }, [currentUserId, safeActiveWorkspaceId, setCompanionOpen, companionRoute])
  const scopedCompanionDraft = companionDraft && companionDraft.userId === currentUserId &&
    companionDraft.tenantId === safeActiveWorkspaceId &&
    (!companionDraft.todayCard || companionDraft.cardRoute === companionRoute) ? companionDraft : null
  // Navigation can precede the first thread read. Returning later must not revive the old selection.
  React.useEffect(() => {
    if (companionDraft?.todayCard && !scopedCompanionDraft) consumeCompanionDraft(companionDraft.id)
  }, [companionDraft, scopedCompanionDraft, consumeCompanionDraft])
  const hatScope =
    currentUserId && workspaceReady && workspaceStateMatchesUser
      ? `${currentUserId}:${safeActiveWorkspaceId ?? 'no-workspace'}`
      : null
  const safeHats = hatOwnerScope === hatScope ? hats : []
  const safeActiveHat =
    hatOwnerScope === hatScope && activeHat && safeHats.some((hat) => hat.id === activeHat.id)
      ? activeHat
      : null

  const hatsVerified = Boolean(hatScope && hatOwnerScope === hatScope && !hatsError &&
    (safeHats.length > 0 || !hatsLoading))
  const pendingHatScope = !hatsVerified && !hatsError
  const matchesPendingTenant = (tenantId: string) =>
    !workspaceReady || !workspaceStateMatchesUser || safeActiveWorkspaceId === tenantId
  const cachedRole = pendingHatScope && currentUserId && activeHat &&
    (bootstrapUserId === currentUserId || hatOwnerScope === `${currentUserId}:${activeHat.tenant_id}`) &&
    matchesPendingTenant(activeHat.tenant_id) ? { id: activeHat.id, name: activeHat.name } : null
  // This server/client-identical hint is presentation only; role actions wait for the fresh API.
  const serverRole = pendingHatScope && initialHatDisplayPendingRef.current && initialHatDisplay &&
    (currentUserId ? initialHatDisplay.userId === currentUserId : authLoading) &&
    matchesPendingTenant(initialHatDisplay.tenantId)
      ? { id: initialHatDisplay.hatId, name: initialHatDisplay.name } : null
  const retainedRole = cachedRole ?? serverRole
  const pendingRoleValue = '__hat_bootstrap__'
  const displayedHatId = safeActiveHat?.id ?? retainedRole?.id ??
    (pendingHatScope || hatsError ? pendingRoleValue : ALL_HATS_VALUE)
  const pendingRoleOption = pendingHatScope
    ? { id: retainedRole?.id ?? pendingRoleValue, name: retainedRole?.name ?? t('hats.label') }
    : null

  React.useEffect(() => {
    if (!hatScope) {
      // Bootstrap is not logout: keep the previous selection until the current scope is checked.
      if (authLoading || currentUserId && !workspaceReady) return
      if (requestedHatScopeRef.current !== NO_HAT_SCOPE) {
        requestedHatScopeRef.current = NO_HAT_SCOPE
        setHatOwnerScope(null)
        hatActionsRef.current.setHats([])
        hatActionsRef.current.setActiveHat(null)
        setHatsLoading(false)
        setHatsError(false)
      }
      return
    }
    if (requestedHatScopeRef.current === hatScope) return
    requestedHatScopeRef.current = hatScope
    setHatOwnerScope(null)
    if (!(bootstrapUserId === currentUserId && activeHat?.tenant_id === safeActiveWorkspaceId)) {
      hatActionsRef.current.setHats([])
      hatActionsRef.current.setActiveHat(null)
    }
    const controller = new AbortController()
    void loadHats(hatScope, controller.signal)
    return () => controller.abort()
  }, [hatScope, loadHats, authLoading, currentUserId, workspaceReady, bootstrapUserId, activeHat?.tenant_id, safeActiveWorkspaceId])

  const toggleNavigation = React.useCallback(() => {
    setNavigationMode((current) => {
      const narrow = window.matchMedia?.('(width < 1440px)').matches ?? false
      const next = current === 'collapsed' || (current === 'auto' && narrow) ? 'open' : 'collapsed'
      try {
        window.localStorage.setItem(NAVIGATION_MODE_STORAGE_KEY, next)
      } catch {
        // Persistence failure must not make the control unusable.
      }
      return next
    })
  }, [])

  const selectHat = React.useCallback(
    (hatId: string | null) => {
      if (!hatsVerified || hatsLoading) return
      if (!hatId || hatId === ALL_HATS_VALUE) {
        setActiveHat(null)
        return
      }
      const selected = safeHats.find((hat) => hat.id === hatId)
      if (selected) setActiveHat(selected)
    },
    [safeHats, setActiveHat, hatsVerified, hatsLoading]
  )

  const closeTransientNavigation = React.useCallback(() => {
    setHistoryOpen(false)
  }, [])
  // The command bar search button owns no input of its own: it asks the sidebar's thread search
  // to take focus. A counter carries the request because the same button may be pressed twice.
  const requestContextSearchFocus = React.useCallback(
    () => setSearchFocusSignal((signal) => signal + 1),
    []
  )
  const onChatSurface = activeModule === 'chat'

  /**
   * The four date headings the conversation list groups under.
   *
   * Resolved here, in the shell that owns the message catalogue, and handed down as data: the read
   * model groups by them and the section paints them, and neither one carries a locale or a literal.
   */
  const contextGroupLabels = React.useMemo<Readonly<Record<ChatDateGroup, string>>>(
    () => ({
      today: t('context.groups.today'),
      yesterday: t('context.groups.yesterday'),
      week: t('context.groups.week'),
      earlier: t('context.groups.earlier'),
    }),
    [t]
  )

  /**
   * The rail's words (SPEC §2). Everything new lives under `context.rail.*`; the words the shell
   * section already had — rename, archive, delete, undo, the scopes, the date headings — are
   * reused from `context.*` so one catalogue entry keeps one meaning across both surfaces.
   */
  const chatRailCopy = React.useMemo<ChatRailCopy>(
    () => ({
      label: t('context.rail.label'),
      countAria: (count: number) => t('context.rail.countAria', { count }),
      newChat: t('context.rail.newChat'),
      collapse: t('controls.collapseSidebar'),
      reopenLabel: t('controls.expandSidebar'),
      resize: t('context.rail.resize'),
      resizeReset: t('context.rail.resizeReset'),
      searchLabel: t('context.rail.searchLabel'),
      searchPlaceholder: t('context.rail.searchPlaceholder'),
      searchClear: t('context.rail.searchClear'),
      searchPlaceholderCount: (count: number) => t('context.rail.searchPlaceholderCount', { count }),
      scopeLabel: t('context.scopeLabel'),
      scopes: {
        recents: t('context.scopes.recents'),
        archived: t('context.scopes.archived'),
        deleted: t('context.scopes.deleted'),
      },
      empty: {
        recents: t('context.empty.recents'),
        archived: t('context.empty.archived'),
        deleted: t('context.empty.deleted'),
      },
      noMatch: (query: string) => t('context.rail.noMatch', { query }),
      pinned: t('context.rail.pinned'),
      pinnedLoading: t('context.rail.pinnedLoading'),
      pinnedLoadError: t('context.rail.pinnedLoadError'),
      retryPins: t('context.rail.retryPins'),
      folders: t('context.rail.folders'),
      folderCreate: t('context.rail.folderCreate'),
      folderCreateDefaultName: t('context.rail.folderCreateDefaultName'),
      folderExpand: t('context.rail.folderExpand'),
      folderCollapse: t('context.rail.folderCollapse'),
      folderRowActions: t('context.rail.folderRowActions'),
      folderRename: t('context.rail.folderRename'),
      folderRenameLabel: t('context.rail.folderRenameLabel'),
      folderRenameSubmit: t('context.rail.folderRenameSubmit'),
      folderRenameCancel: t('context.rail.folderRenameCancel'),
      folderDelete: t('context.rail.folderDelete'),
      folderDeletedNotice: t('context.rail.folderDeletedNotice'),
      folderUndo: t('context.rail.folderUndo'),
      dropHint: t('context.rail.dropHint'),
      emptyFolderDrop: t('context.rail.emptyFolderDrop'),
      filesFromChats: t('context.rail.filesFromChats'),
      rowActions: t('context.rowActions'),
      renameLabel: t('context.renameLabel'),
      renameSubmit: t('context.renameSubmit'),
      renameCancel: t('context.renameCancel'),
      undo: t('context.undo'),
      deletedNotice: t('context.deletedNotice'),
      groups: contextGroupLabels,
    }),
    [contextGroupLabels, t]
  )
  const recentsNoticeCopy = React.useMemo<ChatRecentsCopy>(
    () => ({
      sharedNotice: t('context.rail.sharedNotice'),
      unsharedNotice: t('context.rail.unsharedNotice'),
      shareFailed: t('context.rail.shareFailed'),
      archivedNotice: t('context.archivedNotice'),
      deletedNotice: t('context.deletedNotice'),
      undo: t('context.undo'),
      changeFailed: t('context.changeFailed'),
      scratchpadDeleteForbidden: t('context.scratchpadDeleteForbidden'),
    }),
    [t]
  )

  /**
   * The chat history drawer is chat-surface chrome on a phone, and nowhere else.
   *
   * It is decided in JavaScript rather than in CSS because a hidden control is still a control:
   * a `display: none` button stays in the accessibility tree's markup and, worse, keeps a second
   * conversation list mounted behind the desktop sidebar that already shows one. The burger tab
   * is untouched — that one is global navigation, this one is the chat's own history.
   */
  const showChatHistory = onChatSurface && onMobileNavigation

  React.useEffect(() => {
    // Leaving the chat surface, or growing past the mobile breakpoint, takes the drawer with it.
    if (!showChatHistory) setHistoryOpen(false)
  }, [showChatHistory])
  // An unmatched route has no area, so neither the heading nor the breadcrumb may borrow an
  // area label: doing so titled every foreign route "Today".
  const documentTitle =
    pathname === '/today' || pathname === '/today/'
      ? t('areas.today')
      : pathname === '/help' || pathname.startsWith('/help/')
      ? helpT('shell.title')
      : activeModuleItem
        ? t(`modules.${activeModuleItem.key}`)
        : pathname === '/settings' || pathname.startsWith('/settings/')
          ? t('settings')
          : pathname === '/objects' || pathname.startsWith('/objects/')
            ? t('modules.objects')
            : (deriveRouteTitle(pathname) ?? t('shell.productName'))
  const productCrumb = { label: t('shell.productName'), href: currentAreaDefinition(null).href }
  const areaCrumb = resolveAreaCrumb(
    activeModule && activeModule !== 'companies'
      ? { label: t(`areas.${areaDefinition.area}`), href: areaDefinition.href }
      : null,
    documentTitle,
    productCrumb
  )
  const areaIsProductRoot = areaCrumb === productCrumb
  const areaLabel = areaCrumb.label
  const clockText = React.useMemo(
    () => (now ? formatShellClock(locale, now, timeZone) : '--:--'),
    [locale, now, timeZone]
  )
  const notificationLabel = summary.active_issue_count
    ? `${t('controls.notifications')}: ${summary.active_issue_count}`
    : t('controls.notifications')
  const hatOptions: ComboboxOption[] = [
    ...(pendingRoleOption ? [{ label: pendingRoleOption.name, value: pendingRoleOption.id }] : []),
    { label: t('hats.all'), value: ALL_HATS_VALUE },
    ...safeHats.map((hat) => ({ label: hat.name, searchText: hat.name, value: hat.id })),
  ]
  const moduleLabel = (key: string, fallback: string) => {
    const translationKey = `modules.${key}` as Parameters<typeof t>[0]
    return key in MODULE_AREA_MAP ? t(translationKey) : fallback
  }

  const navigationItems = catalog.flatMap((item) => {
    if (!isNavigationModuleKey(item.key)) return []
    if (!isVisible(item.key as ModuleKey)) return []
    return [
      {
        id: item.key,
        href: item.href,
        icon: MODULE_NAVIGATION_ICON_MAP[item.key],
        title: moduleLabel(item.key, item.label),
        active: activeModuleItem?.key === item.key,
      },
    ]
  })

  const primaryItems = navigationItems.filter(
    (item) =>
      resolveModuleNavigationGroup(item.id as ModuleKey, modules?.[item.id as ModuleKey]) === 'top'
  )
  const legacyItems = navigationItems.filter(
    (item) =>
      resolveModuleNavigationGroup(item.id as ModuleKey, modules?.[item.id as ModuleKey]) === 'more'
  )

  // Active plugin installations with a UI surface get their own main-navigation entry. Hiding one
  // reuses the tenant module settings (`plugin:<installationId>`), the same switch that hides a
  // module; visibility is discovery only -- the plugin page and Core remain the authorities.
  const pluginNavigationQuery = usePluginNavigationEntries()
  const pluginItems = (pluginNavigationQuery.data ?? []).flatMap((entry) => {
    if (!isVisible(pluginNavigationKey(entry.installationId) as ModuleKey)) return []
    const href = pluginAppHref(entry.installationId)
    return [
      {
        id: pluginNavigationKey(entry.installationId),
        href,
        icon: 'navigation.plugin' as const,
        title: pluginNavigationLabel(entry),
        active: pathname === href || pathname.startsWith(`${href}/`),
      },
    ]
  })

  // One resolution, two shapes: the whole name for the identity row, its first word for the
  // greeting. Both live in `features/chat/model/reader-name` so the sidebar and the entry pane can
  // never again disagree about who the reader is.
  const userDisplayName =
    resolveReaderDisplayName(readerProfile, user) ?? user?.email ?? t('account.profile')
  const readerGivenName = React.useMemo(
    () => resolveProfileGivenName(readerProfile, user?.email),
    [readerProfile, user?.email]
  )

  // The desktop role switcher. The roles and the switch itself are the shell's (`safeHats`,
  // `selectHat`); the control only draws them. Load failures and the empty workspace are reported
  // inside its menu rather than under the trigger, so the trigger keeps one height in every state
  // and nothing below it moves — open sidebar or collapsed rail.
  const roleOptions: RoleSwitcherOption[] = [
    ...(pendingRoleOption ? [pendingRoleOption] : []),
    {
      id: ALL_HATS_VALUE,
      name: t('hats.all'),
      description: t('hats.allDescription'),
      kind: 'all',
    },
    ...safeHats.map(
      (hat): RoleSwitcherOption =>
        // Core names the system role for work that belongs to no role exactly this
        // (`HatService`, `hat-context.ts`); it is not one of the reader's own roles.
        hat.name === UNASSIGNED_HAT_NAME
          ? {
              id: hat.id,
              name: t('hats.unassigned'),
              description: t('hats.unassignedDescription'),
              kind: 'unassigned',
            }
          : { id: hat.id, name: hat.name, description: hat.description?.trim() || null }
    ),
  ]
  const desktopHatControl = (
    <RoleSwitcher
      copy={{
        label: t('hats.switch'),
        searchLabel: t('hats.searchLabel'),
        searchPlaceholder: t('hats.find'),
        escapeKey: t('hats.escapeKey'),
        keyboardHint: t('hats.keyboardHint'),
        noMatch: (query) => t('hats.noMatch', { query }),
        loading: t('hats.loading'),
        error: t('hats.error'),
        retry: t('hats.retry'),
        empty: t('hats.empty'),
        manage: t('hats.manage'),
      }}
      options={hatsError ? [] : roleOptions}
      value={displayedHatId}
      onValueChange={selectHat}
      loading={false}
      busy={pendingHatScope || hatsLoading}
      disabled={pendingHatScope || hatsLoading}
      error={hatsError}
      onRetry={() => {
        if (hatScope) void loadHats(hatScope)
      }}
      manageHref="/hats"
    />
  )

  const signOutHere = () => {
    signOut().catch(() => toast({ title: t('account.signOutFailed'), variant: 'destructive' }))
  }

  const globalNavigationProps: ShellGlobalNavigationProps = {
    search: { label: t('search.label'), onOpen: openWorkspaceSearch, active: pathname === SEARCH_NAVIGATION_ITEM.href },
    copy: {
      navigationLabel: t('mobile.tabListLabel'),
      areas: {
        ask: t('areas.ask'),
        today: t('areas.today'),
        work: t('areas.work'),
        relations: t('areas.relations'),
        knowledge: t('modules.notes'),
      },
      sections: { recents: t('sections.recents'), boards: t('sections.boards') },
      switchWorkspace: t('workspace.switchWorkspace'),
      noWorkspace: t('workspace.noWorkspace'),
      moreContext: t('controls.moreContext'),
      collapseContext: t('controls.collapseContext'),
      expandContext: t('controls.expandContext'),
      more: t('controls.more'),
      less: t('controls.less'),
      collapseMore: t('controls.collapseMore'),
      expandMore: t('controls.expandMore'),
      context: {
        searchLabel: t('context.searchLabel'),
        searchPlaceholder: t('context.searchPlaceholder'),
        noMatch: t('context.noMatch'),
        empty: {
          recents: t('context.empty.recents'),
          archived: t('context.empty.archived'),
          deleted: t('context.empty.deleted'),
        },
        scopeLabel: t('context.scopeLabel'),
        scopes: {
          recents: t('context.scopes.recents'),
          archived: t('context.scopes.archived'),
          deleted: t('context.scopes.deleted'),
        },
        rowActions: t('context.rowActions'),
        rename: t('context.rename'),
        renameLabel: t('context.renameLabel'),
        renameSubmit: t('context.renameSubmit'),
        renameCancel: t('context.renameCancel'),
        archive: t('context.archive'),
        restore: t('context.restore'),
        delete: t('context.delete'),
        undo: t('context.undo'),
        archivedNotice: t('context.archivedNotice'),
        deletedNotice: t('context.deletedNotice'),
      },
    },
    activeModule,
    visibleAreas,
    areaOrder: ['today', 'ask', 'knowledge', 'work', 'relations'],
    showMore: true,
    hatContext: desktopHatControl,
    primaryItems,
    legacyItems,
    pluginItems,
    // One row: the reader's name is the way into the profile and, from there, into every other
    // Settings page, so it carries the active state for all of Settings. The phone keeps its own
    // "Profile" and "Settings" entries in the footer menu.
    footerItems: [
      {
        href: '/settings/profile',
        icon: 'navigation.profile',
        label: t('account.profileAndSettingsFor', { name: userDisplayName }),
        title: userDisplayName,
        tooltip: t('account.profileAndSettings'),
        avatarUrl: resolveCurrentUserAvatarUrl(readerProfile, user),
        active: pathname === '/settings' || pathname.startsWith('/settings/'),
        menu: [
          {
            id: 'profile',
            label: t('account.profileAndSettings'),
            icon: 'navigation.settings',
            onSelect: () => router.push('/settings/profile'),
          },
          { id: 'sign-out', label: t('account.signOut'), icon: 'action.signOut', onSelect: signOutHere },
        ],
      },
    ],
    collapsed: navigationMode === 'collapsed',
    // The list under the menu belongs to the chat surface alone (its Recents), which switches it
    // on itself. Every other route draws no section: no board list — boards are reached through
    // "Views" — and no "Recents 0" heading with nothing under it.
    showContext: false,
  }

  const chatHistory = showChatHistory
    ? {
        open: historyOpen,
        onOpenChange: setHistoryOpen,
        title: t('controls.chatHistory'),
        closeLabel: t('controls.closeChatHistory'),
        resizeLabel: t('chatFooter.resize'),
        pointLabels: {
          compact: t('chatFooter.sizeCompact'),
          half: t('chatFooter.sizeHalf'),
          full: t('chatFooter.sizeFull'),
        },
        routeKey: pathname,
      }
    : null

  const navigation = (
    <>
      {onChatSurface ? (
        // REPLACE, never stack (SPEC §0): the conversation list leaves the app navigation on the
        // chat surface and moves into the rail, so the app nav draws no context section here — no
        // context props at all, not a second list next to the rail's.
        <>
          <GlobalNavigation {...globalNavigationProps} />
          <ChatRecentsDrawerHost railCopy={chatRailCopy} history={chatHistory} />
        </>
      ) : (
        <GlobalNavigation {...globalNavigationProps} />
      )}
      <ContextualHelp pathname={pathname} />
    </>
  )

  const commandBar = (
    <PageTitleTopHeader
      copy={{
        toggleSidebar: t(navigationOpen ? 'controls.collapseSidebar' : 'controls.expandSidebar'),
        search: t('controls.search'),
        clock: t('controls.clock'),
        toggleQuiet: t('controls.toggleQuiet'),
        notifications: t('controls.notifications'),
      }}
      areaLabel={areaLabel}
      areaHref={areaCrumb.href}
      areaIsProductRoot={areaIsProductRoot}
      areaRootLabel={t('shell.home')}
      documentTitle={documentTitle}
      clockText={clockText}
      // The shell binds no global shortcut for this control. ⌘J opens the composer palette on the
      // chat surface, so naming it here would point at a different door.
      searchShortcut=""
      notificationCount={summary.active_issue_count}
      sidebarOpen={navigationOpen}
      onToggleSidebar={toggleNavigation}
      // Offered only where a thread list exists to search; elsewhere the control stays absent
      // rather than advertising a capability the route does not have.
      onSearch={onChatSurface ? requestContextSearchFocus : undefined}
      notificationsOpen={notificationsOpen}
      onNotificationsOpenChange={setNotificationsOpen}
      notificationPanel={<NotificationBellPanel onNavigate={() => setNotificationsOpen(false)} />}
      trailingAction={
        <Button
          iconOnly
          avatar={<Avatar size="xs" variant="primary" decorative src={SARA_PORTRAIT_SRC ?? undefined} />}
          variant="ghost"
          size="xs"
          className={topHeaderStyles.iconButton}
          aria-label="SARA"
          title={companionT('title')}
          aria-expanded={companionOpen}
          onClick={toggleCompanion}
        />
      }
    />
  )

  const notesPhoneUi = useNotesPhoneUi()
  const notesNoteOpen =
    (pathname === '/notes' || pathname.startsWith('/notes/')) && onMobileNavigation && notesPhoneUi.active && !notesPhoneUi.listOpen

  const mobileBar = (
    <MobileBar
      copy={{ barLabel: t('mobile.barLabel') }}
      title={documentTitle}
      arrangement={showChatHistory ? 'chat' : undefined}
      // No leading link (decided 15.12.2026: the top bar carries no links any more).
      // The menu moved out of this bar and into the tab bar (owner feedback round 2): a thumb
      // reaches the bottom edge, and the top-right corner of a phone is the one place it does not.
      actions={[
        <Popover
          key="notifications"
          open={mobileNotificationsOpen}
          onOpenChange={setMobileNotificationsOpen}
        >
          <PopoverTrigger asChild>
            <Button
              iconOnly
              icon="navigation.notifications"
              variant="ghost"
              size="md"
              data-sara-bar-kind="notifications"
              aria-label={notificationLabel}
            />
          </PopoverTrigger>
          <PopoverContent
            align="end"
            sideOffset={4}
            collisionPadding={8}
            className={topHeaderStyles.notificationPanel}
            aria-label={t('controls.notifications')}
          >
            <NotificationBellPanel onNavigate={() => setMobileNotificationsOpen(false)} />
          </PopoverContent>
        </Popover>,
      ]}
      // On the chat surface SARA, search, new chat and history sit in the phone footer. An open note
      // leaves the room to its own "..." (SARA stays in the footer).
      trailingAction={
        showChatHistory || notesNoteOpen ? undefined : (
          <Button
            iconOnly
            avatar={<Avatar size="xs" variant="primary" decorative src={SARA_PORTRAIT_SRC ?? undefined} />}
            variant="ghost"
            size="xs"
            aria-label="SARA"
            title={companionT('title')}
            aria-haspopup="dialog"
            aria-expanded={companionOpen}
            aria-controls={companionOpen ? 'sara-companion-panel' : undefined}
            onClick={toggleCompanion}
          />
        )
      }
    />
  )

  React.useEffect(() => {
    if (pathname !== '/dam') setDamMobileSelectionActive(false)
  }, [pathname])

  // `/today` brings its own phone footer (`AppFooter`, with `features/today/components/TodayFooterControls` as its content).
  // The chat surface gets the same canonical footer from the shell (five equal cells, its own controls),
  // because what its controls do (history drawer, thread search, new chat, companion) lives here.
  const chatFooter = showChatHistory ? (
    <AppFooter
      pill
      lead={<ChatFooterLead label={companionT('title')} onSara={toggleCompanion} saraOpen={companionOpen} />}
      surface="surface"
      label={t('chatFooter.region')}
      // One surface at a time: the menu drawer covers the bar, so an open history closes when it opens.
      onMenuOpenChange={(menuOpen) => {
        if (menuOpen) setHistoryOpen(false)
      }}
    >
      <ChatFooterControls
        labels={{
          search: t('chatFooter.search'),
          newChat: t('chatFooter.newChat'),
          history: t('chatFooter.history'),
        }}
        onSearch={() => {
          if (companionOpen) closeCompanion()
          setHistoryOpen(true)
          requestContextSearchFocus()
        }}
        onNewChat={() => startNewConversation(router)}
        onHistory={() => {
          if (companionOpen) closeCompanion()
          setHistoryOpen(!historyOpen)
        }}
        historyOpen={historyOpen}
        saraOpen={companionOpen}
        historyControls={CHAT_HISTORY_DRAWER_ID}
      />
    </AppFooter>
  ) : null
  // /emails gets the same canonical footer on a phone (five equal cells, like the chat's): SARA,
  // search, new mail, filter, menu. Search and filter open drawers the e-mail route renders.
  const emailsFooter =
    (pathname === '/emails' || pathname.startsWith('/emails/')) && onMobileNavigation ? (
      <AppFooter
        pill
        lead={
          <ChatFooterLead
            label={companionT('title')}
            onSara={() => {
              setEmailsPhoneSheet(null)
              toggleCompanion()
            }}
            saraOpen={companionOpen}
          />
        }
        surface="surface"
        label={t('emailsFooter.region')}
        // One surface at a time: the menu drawer covers the bar, so an open drawer closes when it opens.
        onMenuOpenChange={(menuOpen) => {
          if (menuOpen) setEmailsPhoneSheet(null)
        }}
      >
        <EmailsFooterControls
          labels={{
            search: t('emailsFooter.search'),
            newMail: t('emailsFooter.newMail'),
            filter: t('emailsFooter.filter'),
          }}
          onBeforeSheet={() => {
            if (companionOpen) setCompanionOpen(false)
          }}
        />
      </AppFooter>
    ) : null
  // /notes gets the same pill footer on a phone: SARA, editor mode, new note (the disc), notes list, menu.
  // The workspace publishes its state and actions through the notes phone store; the footer is not
  // drawn while the on-screen keyboard is open, so it never floats above the keyboard.
  const notesFooter =
    (pathname === '/notes' || pathname.startsWith('/notes/')) && onMobileNavigation && notesPhoneUi.active ? (
      notesPhoneUi.keyboardOpen ? null : (
        <AppFooter
          pill
          lead={<ChatFooterLead label={companionT('title')} onSara={toggleCompanion} saraOpen={companionOpen} />}
          surface="surface"
          label={t('notesFooter.region')}
        >
          <NotesFooterControls
            labels={{
              visualMode: t('notesFooter.visualMode'),
              markdownMode: t('notesFooter.markdownMode'),
              newNote: t('notesFooter.newNote'),
              edit: t('notesFooter.edit'),
              search: t('notesFooter.search'),
              filter: t('notesFooter.filter'),
              filterActive: (count) => t('notesFooter.filterActive', { count }),
            }}
          />
        </AppFooter>
      )
    ) : null
  // Every other route gets the same canonical footer on a phone (SARA, the three main areas in the pill, menu),
  // so the footer is one bar everywhere. It replaces the old tab bar (`MobileNavigation`).
  // /tasks and the board routes that render the same screen bring their own footer (TasksPhoneFooter).
  const noFooterRoute =
    (pathname === '/dam' && damMobileSelectionActive) || pathname === '/today' || pathname.startsWith('/today/') ||
    pathname === '/tasks' || pathname.startsWith('/boards/')
  const areaFooterEntries: AreaFooterEntry[] = (['today', 'work', 'relations'] as const).flatMap((area) => {
    const definition = NAVIGATION_AREAS.find((entry) => entry.area === area)
    if (!definition || !visibleAreas.includes(area)) return []
    const active =
      area === 'relations'
        ? activeModule === 'contacts'
          : resolveNavigationArea(activeModule) === area
    return [{ area, href: definition.href, icon: definition.icon, label: t(`areas.${area}`), active }]
  })
  const areaFooter =
    !noFooterRoute && onMobileNavigation ? (
      <AppFooter
        pill
        lead={<ChatFooterLead label={companionT('title')} onSara={toggleCompanion} saraOpen={companionOpen} />}
        surface="surface"
        label={t('mobile.tabListLabel')}
      >
        <AreaFooterControls areas={areaFooterEntries} />
      </AppFooter>
    ) : null
  const notesActive = (pathname === '/notes' || pathname.startsWith('/notes/')) && onMobileNavigation && notesPhoneUi.active
  const mobileNavigation = chatFooter ?? emailsFooter ?? (notesActive ? notesFooter : areaFooter)

  /**
   * The chat rail as the app frame's leading panel. It is an element here and a mounted component
   * only inside the frame, and it reads the one shared Recents state through
   * `ChatRecentsContext` — whose provider wraps the route tree below, so the rail, the drawer and
   * any other chat-surface consumer agree on one inventory.
   */
  const leadingPanel = onChatSurface ? (
    <ChatRecentsRailHost
      copy={chatRailCopy}
      open={chatRailOpen}
      onOpenChange={setChatRailOpen}
      width={chatRailWidth}
      onWidthChange={setChatRailWidth}
      onNewChat={() => startNewConversation(router)}
    />
  ) : undefined
  const trailingPanel =
    companionOpen && !companionOnMobile ? (
      <React.Suspense fallback={null}>
        <CompanionPanel
          onClose={closeCompanion}
          draft={scopedCompanionDraft}
          discussionMemory={discussionMemory}
          onDraftConsumed={consumeCompanionDraft}
        />
        <ColumnResizeHandle
          edge="start"
          dragging={companionResize.dragging}
          onPointerDown={companionResize.onPointerDown}
          onDoubleClick={companionResize.reset}
          min={MIN_COMPANION_WIDTH}
          max={MAX_COMPANION_WIDTH}
          value={companionWidth}
          label={companionT('resize')}
          title={companionT('resizeReset')}
        />
      </React.Suspense>
    ) : undefined

  /**
   * The Recents state provider stays above the route tree so that it
   * is a common ancestor of every slot that renders the inventory (the frame's leading panel and
   * the navigation's drawer). Its queries run only on the chat surface. Keeping this wrapper
   * stable also preserves the companion when entering or leaving /chat.
   * No Suspense boundary around it, although it reads `useSearchParams`: every page is rendered per
   * request (the root layout reads the request), so nothing suspends. A boundary here holds the whole
   * page, and the server then draws the page twice, once as the fallback and once hidden, and the
   * browser swaps them 300 ms after its first picture.
   */
  const recentsSurface = (
    <ChatRecentsStateProvider
      active={onChatSurface}
      untitledLabel={t('context.untitled')}
      noticeCopy={recentsNoticeCopy}
      groupLabels={contextGroupLabels}
      searchFocusSignal={searchFocusSignal}
    >
      {children}
    </ChatRecentsStateProvider>
  )

  const toMobileMenuEntry = (item: {
    id: string
    href: string
    icon: IconName
    title: string
    active: boolean
  }): ShellMobileMenuEntry => ({
    id: item.id,
    href: item.href,
    icon: item.icon,
    label: item.title,
    active: item.active,
  })
  // The phone footer shares the shell destinations, workspace search and role control.
  const mobileMenu: ShellMobileMenu = {
    items: primaryItems.map(toMobileMenuEntry),
    moreItems: [
      ...legacyItems.map(toMobileMenuEntry),
      ...pluginItems.map(toMobileMenuEntry),
      {
        id: 'help',
        href: '/help',
        icon: 'navigation.help',
        label: helpT('shell.title'),
        active: pathname === '/help' || pathname.startsWith('/help/'),
      },
      {
        id: 'profile',
        href: '/settings/profile',
        icon: 'navigation.profile',
        label: t('account.profile'),
        active: false,
      },
      { id: 'settings', href: '/settings', icon: 'navigation.settings', label: t('settings'), active: false },
      { id: 'sign-out', href: '/login', icon: 'action.signOut', label: t('account.signOut'), active: false, onSelect: signOutHere },
    ],
    openSearch: openWorkspaceSearch,
    role: {
      label: t('hats.label'),
      value: displayedHatId,
      options: hatOptions.map((option) => ({ value: option.value, label: option.label })),
      disabled: pendingHatScope || hatsLoading,
      onChange: selectHat,
    },
  }

  const value = React.useMemo<ShellNavigationValue>(
    () => ({
      navigation,
      commandBar,
      mobileBar,
      mobileNavigation,
      mobileNavigationKind: 'footer',
      openCompanion: () => setCompanionOpen(true),
      companionOpen,
      toggleCompanion,
      openCompanionWithDraft,
      navigationMode,
      navigationLabel: t('mobile.tabListLabel'),
      mainLabel: t('shell.mainLabel'),
      skipLinkLabel: t('shell.skipLink'),
      navigationKey: pathname,
      routeAnnouncement: t('shell.routeAnnouncement', { title: documentTitle }),
      routeOwnsScroll: routeOwnsScroll(pathname),
      leadingPanel,
      leadingPanelWidth: onChatSurface ? (chatRailOpen ? chatRailWidth : 0) : undefined,
      leadingPanelDragging: onChatSurface ? chatRailResize.dragging : undefined,
      trailingPanel,
      trailingPanelWidth: companionWidth,
      readerGivenName,
      closeTransientNavigation,
      setDamMobileSelectionActive,
    }),
    [
      chatRailOpen,
      chatRailResize.dragging,
      chatRailWidth,
      companionWidth,
      companionOpen,
      toggleCompanion,
      closeTransientNavigation,
      commandBar,
      documentTitle,
      leadingPanel,
      trailingPanel,
      mobileBar,
      mobileNavigation,
      navigation,
      navigationMode,
      onChatSurface,
      openCompanionWithDraft,
      pathname,
      readerGivenName,
      setCompanionOpen,
      t,
    ]
  )

  return (
    <ShellNavigationContext.Provider value={value}>
      {/* The routes read the reader's name through the feature-owned context, because
          `features/**` may not import `components/**`. See `reader-name.ts`. */}
      <ReaderGivenNameContext.Provider value={readerGivenName}>
        <CurrentUserProfileContext.Provider value={readerProfile}>
          <ShellMobileMenuContext.Provider value={mobileMenu}>{recentsSurface}</ShellMobileMenuContext.Provider>
          {companionOpen && companionOnMobile ? (
            <React.Suspense fallback={null}>
              <CompanionPanel
                onClose={closeCompanion}
                drawer={{
                  initialPoint: companionSheetHeight ?? undefined,
                  onPointChange: setCompanionSheetHeight,
                }}
                draft={scopedCompanionDraft}
                discussionMemory={discussionMemory}
                onDraftConsumed={consumeCompanionDraft}
              />
            </React.Suspense>
          ) : null}
          <Dialog open={searchOpen} onOpenChange={setSearchOpen}>
            <DialogContent title={t('search.label')} closeLabel={t('search.close')}
              onCloseAutoFocus={(event) => {
                event.preventDefault()
                if (searchReturnFocus.current?.isConnected) {
                  searchReturnFocus.current.focus({ preventScroll: true })
                }
              }}>
              <WorkspaceSearch onNavigate={() => setSearchOpen(false)} />
            </DialogContent>
          </Dialog>
        </CurrentUserProfileContext.Provider>
      </ReaderGivenNameContext.Provider>
    </ShellNavigationContext.Provider>
  )
}

export function useShellNavigation(): ShellNavigationValue {
  const context = React.useContext(ShellNavigationContext)
  if (!context) {
    throw new Error('useShellNavigation must be used within ShellNavigationProvider')
  }
  return context
}

export function useOptionalShellNavigation(): ShellNavigationValue | null {
  return React.useContext(ShellNavigationContext)
}
