'use client'

import { Fragment, type ReactNode } from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import { Popover, PopoverContent, PopoverTrigger } from '../../primitives/Popover'
import { NavigationLink } from '../GlobalNavigation/NavigationLink'
import styles from './TopHeader.module.css'

/**
 * The desktop twin of `MOBILE_BAR_ACTION_SLOT`: where a route hangs its own header action.
 *
 * Same reasoning, same ownership split — the header is shell chrome, the action's handler belongs
 * to the route, and a portal is what lets both stay true. It sits at the leading end of the right
 * zone, so a route action reads before the shell's standing controls rather than after them.
 */
export const TOP_HEADER_ACTION_SLOT = '[data-sara-header-actions]'

/** The desktop twin of `MOBILE_BAR_EDIT_SLOT`: a route edits its title in the title's own place. */
export const TOP_HEADER_EDIT_SLOT = '[data-sara-header-edit]'

export interface TopHeaderCopy {
  toggleSidebar: string
  /** Only with `onNewConversation`. */
  newConversation?: string
  search: string
  clock: string
  toggleQuiet: string
  notifications: string
}

export interface TopHeaderMeeting {
  label: string
  onSelect: () => void
}

export interface TopHeaderActivity {
  label: string
  portrait: ReactNode
}

export interface TopHeaderProps {
  copy: TopHeaderCopy
  areaLabel: string
  areaHref: string
  areaIsProductRoot?: boolean
  areaRootLabel?: string
  documentTitle: string
  /** Shared browser-title segments, in route/subroute/object order. */
  titleSegments?: readonly string[]
  documentMeta?: string
  clockText: string
  /**
   * Keyboard shortcut advertised on the search control. An empty string means the caller binds
   * no shortcut, and the control then promises none rather than naming a key that does nothing.
   */
  searchShortcut?: string
  meeting?: TopHeaderMeeting | null
  quiet?: boolean
  activity?: TopHeaderActivity | null
  notificationCount?: number
  sidebarOpen?: boolean
  onToggleSidebar: () => void
  /** Optional: the shell no longer links a new thought from its header (decided 15.12.2026). */
  onNewConversation?: () => void
  onSearch?: () => void
  onToggleQuiet?: () => void
  /**
   * The bell never navigates: it only opens and closes this panel. The header owns the trigger and
   * the popover chrome; what the panel says and where its rows lead belongs to the caller, which
   * is also why the open state is controlled — a row that navigates has to be able to close it.
   */
  notificationPanel: ReactNode
  notificationsOpen: boolean
  onNotificationsOpenChange: (open: boolean) => void
  trailingAction?: ReactNode
}

export interface HeaderIconButtonProps {
  label: string
  icon:
    | 'action.closeLeftPanel'
    | 'action.openLeftPanel'
    | 'action.newThought'
    | 'action.search'
    | 'action.toggleQuiet'
    | 'navigation.notifications'
    | 'navigation.calendar'
  onClick: () => void
  pressed?: boolean
  expanded?: boolean
  children?: ReactNode
}

export function HeaderIconButton({
  label,
  icon,
  onClick,
  pressed,
  expanded,
  children,
}: HeaderIconButtonProps) {
  return (
    <button
      type="button"
      className={styles.iconButton}
      aria-label={label}
      aria-pressed={pressed}
      aria-expanded={expanded}
      title={label}
      onClick={onClick}
    >
      <SaraIcon name={icon} size="md" decorative />
      {children}
    </button>
  )
}

export function TopHeader({
  copy,
  areaHref,
  documentTitle,
  titleSegments,
  clockText,
  searchShortcut = '⌘J',
  meeting,
  quiet = false,
  activity,
  notificationCount = 0,
  sidebarOpen = true,
  onToggleSidebar,
  onNewConversation,
  onSearch,
  onToggleQuiet,
  notificationPanel,
  notificationsOpen,
  onNotificationsOpenChange,
  trailingAction,
}: TopHeaderProps) {
  const visibleNotificationCount = Math.max(notificationCount, 0)
  const notificationLabel = visibleNotificationCount
    ? `${copy.notifications}: ${visibleNotificationCount}`
    : copy.notifications

  return (
    <div className={styles.root}>
      <div className={styles.leftZone} data-zone="left">
        <HeaderIconButton
          label={copy.toggleSidebar}
          icon={sidebarOpen ? 'action.closeLeftPanel' : 'action.openLeftPanel'}
          expanded={sidebarOpen}
          onClick={onToggleSidebar}
        />
        <span className={styles.divider} aria-hidden="true" />
        {onNewConversation && copy.newConversation ? (
          <HeaderIconButton
            label={copy.newConversation}
            icon="action.newThought"
            onClick={onNewConversation}
          />
        ) : null}
        {/* Icon only. The word and the shortcut stay in the accessible name and the tooltip, so
            nothing is lost to a reader who needs them — the bar just stops printing them. */}
        {onSearch ? (
          <HeaderIconButton
            label={searchShortcut ? `${copy.search}, ${searchShortcut}` : copy.search}
            icon="action.search"
            onClick={onSearch}
          />
        ) : null}
        <span className={styles.divider} aria-hidden="true" />
        <time className={styles.clock} aria-label={copy.clock}>
          {clockText}
        </time>
      </div>

      <div className={styles.centerZone} data-zone="center">
        <div className={styles.edit} data-sara-header-edit="" />
        {(titleSegments ?? [documentTitle]).filter((segment) => segment.trim()).map((segment, index) => (
          <Fragment key={`${index}-${segment}`}>
            {index > 0 ? <span className={styles.separator} aria-hidden="true">⋅</span> : null}
            {index === 0 ? (
              <NavigationLink className={styles.areaLink} href={areaHref} title={segment}>
                <span className={styles.segmentText}>{segment}</span>
              </NavigationLink>
            ) : (
              <span className={styles.documentTitle} title={segment}>{segment}</span>
            )}
          </Fragment>
        ))}
      </div>

      <div className={styles.rightZone} data-zone="right">
        <span className={styles.routeActions} data-sara-header-actions="" />
        {meeting ? (
          <HeaderIconButton
            label={meeting.label}
            icon="navigation.calendar"
            onClick={meeting.onSelect}
          />
        ) : null}
        {onToggleQuiet ? (
          <HeaderIconButton
            label={copy.toggleQuiet}
            icon="action.toggleQuiet"
            onClick={onToggleQuiet}
            pressed={quiet}
          />
        ) : null}
        {activity ? (
          <div className={styles.activity} aria-label={activity.label} title={activity.label}>
            <span className={styles.activityPortrait}>{activity.portrait}</span>
            <span className={styles.activityLabel}>{activity.label}</span>
          </div>
        ) : null}
        {/* Radix supplies aria-haspopup, aria-expanded and aria-controls on the trigger, closes on
            Escape, on a press outside and on a second press of the bell, and hands focus back to
            the bell afterwards. */}
        <Popover open={notificationsOpen} onOpenChange={onNotificationsOpenChange}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className={styles.iconButton}
              aria-label={notificationLabel}
              title={notificationLabel}
            >
              <SaraIcon name="navigation.notifications" size="md" decorative />
              {visibleNotificationCount ? (
                <span className={styles.notificationCount} aria-hidden="true">
                  {visibleNotificationCount}
                </span>
              ) : null}
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            sideOffset={4}
            collisionPadding={8}
            className={styles.notificationPanel}
            aria-label={copy.notifications}
          >
            {notificationPanel}
          </PopoverContent>
        </Popover>
        {trailingAction}
      </div>
    </div>
  )
}
