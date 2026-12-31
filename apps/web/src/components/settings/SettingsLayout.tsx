'use client'

import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { createContext, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Avatar,
  Button,
  EmptyState,
  ListRail,
  ListRailGroup,
  ListRailItem,
  SaraIcon,
  Skeleton,
  cn,
  type IconName,
} from '@/design-system'
import { welcomeContinueHref } from '@/features/onboarding/entry-routing'
import { useWelcomeAccess } from '@/features/onboarding/use-welcome-reminder'
import { useAuth } from '@/lib/supabase/auth-context'
import { getCurrentTenant, type CurrentTenant } from '@/lib/api/current-tenant'
import type { SettingsReleaseMetadata } from '@/lib/release-metadata.server'
import {
  isWorkspaceAdminTenant,
  normalizeSettingsPath,
  requiresWorkspaceAdmin,
} from './settings-route-policy'
import {
  ACCOUNT_RAIL_ITEMS,
  SETTINGS_NAV_ITEMS,
  SETTINGS_PROCESSES_HREF,
  settingsNavigationDescriptionKey,
  settingsNavigationLabelKey,
  type AccountNavigationId,
  type SettingsNavigationId,
} from './settings-navigation'
import { SettingsReleaseFooter } from './SettingsReleaseFooter'
import styles from './SettingsLayout.module.css'

export { SETTINGS_PROCESSES_HREF }

export const SettingsWorkspaceContext = createContext<{
  isWorkspaceAdmin: boolean | null
  roleLabel: string | null
}>({ isWorkspaceAdmin: null, roleLabel: null })

interface SettingsLayoutProps {
  children: React.ReactNode
  releaseMetadata?: SettingsReleaseMetadata
}

/** The settings path this layout is showing; anything it does not own reads as the overview. */
function settingsLayoutPath(pathname: string): string {
  const trimmed = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
  if (trimmed === SETTINGS_PROCESSES_HREF) return SETTINGS_PROCESSES_HREF
  return normalizeSettingsPath(pathname) ?? '/settings'
}

const SETTINGS_NAV_ICONS: Record<SettingsNavigationId, IconName> = {
  workspace: 'navigation.settings',
  briefing: 'entity.article',
  calendars: 'navigation.calendar',
  appearance: 'action.changeTemplate',
  sara: 'entity.employee',
  'semantic-memory': 'navigation.knowledge',
  'wiki-editor': 'navigation.knowledgeBase',
  processes: 'navigation.behaviors',
  modules: 'entity.package',
  'data-model': 'entity.database',
  'inbound-email': 'navigation.email',
  'mail-voice': 'status.prepared',
  integrations: 'entity.integration',
  routes: 'entity.map',
}

type SettingsNavItem = (typeof SETTINGS_NAV_ITEMS)[number] & {
  icon: IconName
  label: string
  description: string
}

const ACCOUNT_RAIL_ICONS: Record<AccountNavigationId, IconName> = {
  profile: 'navigation.profile',
  security: 'navigation.approvals',
  notifications: 'navigation.notifications',
  data: 'action.archive',
}
const PROFILE_HREF = ACCOUNT_RAIL_ITEMS[0].href
const SETUP_HREF = welcomeContinueHref('/settings')
const SETUP_ICON: IconName = 'action.approve'

function ListRowContent({
  leading,
  title,
  description,
}: {
  leading: ReactNode
  title: string
  description?: string
}) {
  return (
    <>
      <span className={styles.listIcon}>{leading}</span>
      <span className={styles.listText}>
        <span className={styles.listTitle}>{title}</span>
        {description ? <span className={styles.listDescription}>{description}</span> : null}
      </span>
      <span className={styles.listChevron}>
        <SaraIcon name="navigation.chevronRight" size="lg" decorative />
      </span>
    </>
  )
}

function ListIcon({ name }: { name: IconName }) {
  return (
    <span className={styles.listIconTile}>
      <SaraIcon name={name} size="lg" decorative />
    </span>
  )
}

// Phone: the list of all settings pages (shown only on /settings)
function MobileCategoriesList({
  roleLabel,
  navItems,
  settingsLabel,
  releaseMetadata,
}: {
  roleLabel: string | null
  navItems: SettingsNavItem[]
  settingsLabel: string
  releaseMetadata?: SettingsReleaseMetadata
}) {
  const { user } = useAuth()
  const t = useTranslations('settings.navigation')
  const railT = useTranslations('settings.navigation.rail')
  const { data: setup } = useWelcomeAccess()
  const displayName = user?.user_metadata?.display_name || user?.email || t('userFallback')

  return (
    <div className={styles.mobileList}>
      {/* The phone bar already shows this title; assistive technology still gets the page heading. */}
      <h1 className="sr-only">{settingsLabel}</h1>

      <div>
        <Link href={PROFILE_HREF} className={styles.listRow}>
          <ListRowContent
            leading={
              <Avatar
                src={user?.user_metadata?.avatar_url || undefined}
                name={displayName}
                decorative
                size="lg"
              />
            }
            title={t('myProfile')}
            description={roleLabel ? `${displayName} · ${roleLabel}` : displayName}
          />
        </Link>
        {ACCOUNT_RAIL_ITEMS.filter((item) => item.id !== 'profile').map((item) => (
          <Link key={item.id} href={item.href} className={styles.listRow}>
            <ListRowContent
              leading={<ListIcon name={ACCOUNT_RAIL_ICONS[item.id]} />}
              title={railT(item.id)}
            />
          </Link>
        ))}
        {setup?.eligible ? (
          <Link href={SETUP_HREF} className={styles.listRow}>
            <ListRowContent leading={<ListIcon name={SETUP_ICON} />} title={railT(`setup.${setup.flow ?? 'saas'}`)} />
          </Link>
        ) : null}
      </div>

      <div className={styles.listGroup}>
        {navItems.map((item) => (
          <Link key={item.id} href={item.href} className={styles.listRow}>
            <ListRowContent
              leading={<ListIcon name={item.icon} />}
              title={item.label}
              description={item.description}
            />
          </Link>
        ))}
      </div>
      {releaseMetadata ? (
        <SettingsReleaseFooter metadata={releaseMetadata} className={styles.listRelease} />
      ) : null}
    </div>
  )
}

/**
 * Phone: the way back and the settings sections on one line. The page below names itself
 * with its own h1, so the title is not repeated here. Route content is rendered by SettingsLayout.
 */
function MobileDetailChrome({
  pathname,
  navItems,
  settingsLabel,
  backLabel,
}: {
  pathname: string
  navItems: SettingsNavItem[]
  settingsLabel: string
  backLabel: string
}) {
  const router = useRouter()
  const normalizedPathname = settingsLayoutPath(pathname)
  const tabsRef = useRef<HTMLElement>(null)

  // The open section stands in view: the bar is longer than the phone. Fonts and late entries change
  // the widths, so it is placed again whenever a size changes, never while the reader scrolls.
  useEffect(() => {
    const tabs = tabsRef.current
    if (!tabs) return
    const place = () => {
      const current = tabs.querySelector<HTMLElement>('[aria-current="page"]')
      if (current) {
        tabs.scrollLeft = current.offsetLeft - (tabs.clientWidth - current.offsetWidth) / 2
      }
    }
    place()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(place)
    observer.observe(tabs)
    for (const entry of Array.from(tabs.children)) observer.observe(entry)
    return () => observer.disconnect()
  }, [normalizedPathname, navItems.length])

  return (
    <div className={styles.mobileBar}>
      <Button
        variant="ghost"
        size="lg"
        iconOnly
        icon="navigation.back"
        aria-label={backLabel}
        // Always the overview, never the browser history.
        onClick={() => router.push('/settings')}
      />
      <nav
        ref={tabsRef}
        aria-label={settingsLabel}
        data-settings-mobile-tabs
        className={styles.mobileTabs}
      >
        {navItems.map((item) => (
          <Button key={item.id} asChild variant="neutral" size="sm" leadingIcon={item.icon}>
            <Link
              href={item.href}
              aria-current={normalizedPathname.startsWith(item.href) ? 'page' : undefined}
            >
              {item.label}
            </Link>
          </Button>
        ))}
      </nav>
    </div>
  )
}

function DesktopSettingsRail({
  pathname,
  navItems,
  settingsLabel,
  releaseMetadata,
}: {
  pathname: string
  navItems: SettingsNavItem[]
  settingsLabel: string
  releaseMetadata?: SettingsReleaseMetadata
}) {
  const normalizedPathname = settingsLayoutPath(pathname)
  const t = useTranslations('settings.navigation.rail')
  const tNavigation = useTranslations('navigation')
  const [open, setOpen] = useState(true)
  const workspaceItems = navItems.filter((item) => item.id !== 'integrations')
  const integrationsItem = navItems.find((item) => item.id === 'integrations')
  const { data: setup } = useWelcomeAccess()

  function renderItem(item: { id: string; icon: IconName; href: string; label: string }) {
    const isActive =
      normalizedPathname === item.href || normalizedPathname.startsWith(`${item.href}/`)
    return (
      <ListRailItem
        key={item.id}
        as={Link}
        href={item.href}
        icon={item.icon}
        label={item.label}
        current={isActive}
      />
    )
  }

  return (
    <aside data-settings-rail data-open={open || undefined} className={styles.railBox}>
      {!open ? (
        <span className={styles.railReopen}>
          <Button
            variant="ghost"
            size="xs"
            iconOnly
            icon="action.openLeftPanel"
            aria-label={tNavigation('controls.expandSidebar')}
            aria-expanded={false}
            onClick={() => setOpen(true)}
          />
        </span>
      ) : (
        <>
          <header className={styles.railHeader}>
            <Button
              variant="ghost"
              size="xs"
              iconOnly
              icon="action.closeLeftPanel"
              aria-label={tNavigation('controls.collapseSidebar')}
              aria-expanded
              onClick={() => setOpen(false)}
            />
            <Link href="/settings" className={styles.railTitle}>
              {settingsLabel}
            </Link>
          </header>
          <div className={styles.railPane}>
            <ListRail label={settingsLabel}>
              <ListRailGroup heading={t('account')}>
                {ACCOUNT_RAIL_ITEMS.map((item) =>
                  renderItem({ ...item, icon: ACCOUNT_RAIL_ICONS[item.id], label: t(item.id) })
                )}
                {setup?.eligible
                  ? renderItem({ id: 'setup', icon: SETUP_ICON, href: SETUP_HREF, label: t(`setup.${setup.flow ?? 'saas'}`) })
                  : null}
              </ListRailGroup>
              <ListRailGroup heading={t('workspace')}>
                {workspaceItems.map(renderItem)}
              </ListRailGroup>
              {integrationsItem ? (
                <ListRailGroup heading={t('groups.connections')}>
                  {renderItem(integrationsItem)}
                </ListRailGroup>
              ) : null}
              {releaseMetadata ? (
                <SettingsReleaseFooter metadata={releaseMetadata} className={styles.railRelease} />
              ) : null}
            </ListRail>
          </div>
        </>
      )}
    </aside>
  )
}

export function SettingsLayout({ children, releaseMetadata }: SettingsLayoutProps) {
  const t = useTranslations('settings')
  const pathname = usePathname()
  const normalizedPathname = settingsLayoutPath(pathname)
  const isMainRoute = normalizedPathname === '/settings'
  const isProactive = normalizedPathname === '/settings/sara/proactive'
  const [tenant, setTenant] = useState<CurrentTenant | null>()
  const isWorkspaceAdmin = tenant === undefined ? null : isWorkspaceAdminTenant(tenant)
  const roleLabel = tenant?.role === 'admin' ? t('navigation.adminRole')
    : tenant?.role === 'viewer' ? t('navigation.viewerRole')
    : tenant?.role ? t('navigation.memberFallback') : null
  const settingsLabel = t('navigation.title')

  useEffect(() => {
    let active = true
    void getCurrentTenant().then((tenant) => {
      if (!active) return
      setTenant(tenant)
    })
    return () => {
      active = false
    }
  }, [])

  const navItems = SETTINGS_NAV_ITEMS.filter(
    (item) => !('requiresAdmin' in item) || item.requiresAdmin !== true || isWorkspaceAdmin === true
  ).map((item) => {
    return {
      ...item,
      icon: SETTINGS_NAV_ICONS[item.id],
      label: t(settingsNavigationLabelKey(item.id) as never),
      description: t(settingsNavigationDescriptionKey(item.id) as never),
    }
  })
  const privilegedRoute = requiresWorkspaceAdmin(normalizedPathname)
  const guardedChildren = privilegedRoute ? (
    isWorkspaceAdmin === null ? (
      <div
        role="status"
        aria-label={t('navigation.access.loading')}
        className={styles.accessLoading}
      >
        <Skeleton size="md" className={styles.accessLoadingTitle} />
        <Skeleton size="lg" />
        <Skeleton size="lg" />
        <Skeleton size="lg" />
      </div>
    ) : isWorkspaceAdmin ? (
      children
    ) : (
      <div role="alert">
        <EmptyState
          state="forbidden"
          title={t('navigation.access.deniedTitle')}
          description={t('navigation.access.deniedDescription')}
        />
      </div>
    )
  ) : (
    children
  )

  if (isProactive) {
    return (
      <div data-proactive-workspace className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden">
        {guardedChildren}
      </div>
    )
  }

  const rail = (
    <DesktopSettingsRail
      pathname={normalizedPathname}
      navItems={navItems}
      settingsLabel={settingsLabel}
      releaseMetadata={releaseMetadata}
    />
  )

  if (isMainRoute) {
    return (
      <div className={styles.layout}>
        {rail}
        <div className={styles.phoneOnly}>
          <MobileCategoriesList
            roleLabel={roleLabel}
            navItems={navItems}
            settingsLabel={settingsLabel}
            releaseMetadata={releaseMetadata}
          />
        </div>
        <div className={styles.wideOnly}>
          <div className={styles.content}>{guardedChildren}</div>
        </div>
      </div>
    )
  }

  return (
    <div className={styles.layout}>
      {rail}
      <div className={styles.main}>
        <MobileDetailChrome
          pathname={normalizedPathname}
          navItems={navItems}
          settingsLabel={settingsLabel}
          backLabel={t('navigation.backToSettings')}
        />
        <div
          data-settings-content
          data-flush={normalizedPathname === SETTINGS_PROCESSES_HREF || undefined}
          className={styles.content}
        >
          <SettingsWorkspaceContext.Provider value={{ isWorkspaceAdmin, roleLabel }}>
            {guardedChildren}
          </SettingsWorkspaceContext.Provider>
        </div>
      </div>
    </div>
  )
}
