'use client'

import { type RefObject, useEffect, useState, useSyncExternalStore, type ReactNode, type Ref } from 'react'
import { createPortal } from 'react-dom'

import { SaraIcon } from '../../icons/SaraIcon'
import {
  NAVIGATION_AREAS,
  resolveNavigationArea,
  type NavigationArea,
  type NavigationModuleKey,
} from '../GlobalNavigation/navigation-model'
import { NavigationLink } from '../GlobalNavigation/NavigationLink'
import styles from './MobileNavigation.module.css'

const MOBILE_AREA_ORDER = [
  'today',
  'work',
  'relations',
  'ask',
] as const satisfies readonly NavigationArea[]

/**
 * Where a route may hang its own bar action, in the right-hand action group.
 *
 * The bar is shell chrome, and the shell knows nothing about what a given route can do. A
 * route-owned action therefore cannot arrive as a prop without the shell first learning the route's
 * business; it is portalled into this node instead, so the shell keeps owning the bar, the route
 * keeps owning its handler, and neither imports the other. Only the trailing edge is claimable —
 * the leading edge and the title stay the shell's.
 */
export const MOBILE_BAR_ACTION_SLOT = '[data-sara-bar-actions]'

/**
 * Where a route may place its one contextual back control, immediately before the title.
 *
 * Unlike the trailing action slot, this node stays empty on collection routes. Detail routes can
 * portal a back control into it without teaching the shell about product-specific route shapes.
 */
export const MOBILE_BAR_LEADING_SLOT = '[data-sara-bar-leading]'

/**
 * Where a route may put a second, quieter title after the bar's own (the chat surface: the
 * conversation's name after "Chat"). The node is empty until a route fills it; when it has text it
 * shows a middot first and truncates with an ellipsis.
 */
export const MOBILE_BAR_SUBTITLE_SLOT = '[data-sara-bar-subtitle]'

/**
 * Where a route may edit its title in place (the chat surface: the conversation's name). Empty until a
 * route fills it; then it takes the whole bar and everything else in the bar is out of the way.
 */
export const MOBILE_BAR_EDIT_SLOT = '[data-sara-bar-edit]'

/**
 * Where a list may say how many entries it holds, right behind the bar's title and inside its
 * heading. Empty on every other route. The title is cut before the number is.
 */
export const MOBILE_BAR_COUNT_SLOT = '[data-sara-bar-count]'

/**
 * Where a list page may turn the bar's title into a switcher of what the list shows (notes: the folder).
 * While it has content it stands in place of the static title.
 */
export const MOBILE_BAR_TITLE_SLOT = '[data-sara-bar-title]'

/**
 * The bar's title as a switcher: the name of what the list shows, a chevron and the quiet number of entries.
 * One button, still the page heading. With no known number none is drawn.
 */
export function MobileBarTitleSwitcher({ label, count, expanded, onClick, container }: {
  label: string
  count?: number | string | null
  expanded: boolean
  onClick: () => void
  /** Where to look for the bar; the document (the shell's bar) by default. A preview passes its own frame. */
  container?: RefObject<ParentNode | null>
}) {
  const [slot, setSlot] = useState<Element | null>(null)
  useEffect(() => {
    setSlot((container?.current ?? document).querySelector(MOBILE_BAR_TITLE_SLOT))
  }, [container])
  if (!slot) return null
  return createPortal(
    <>
      <h1 className={styles.title} title={label}>
        <button type="button" className={styles.switcher} aria-haspopup="dialog" aria-expanded={expanded} onClick={onClick}>
          <span className={styles.titleText}>{label}</span>
          <SaraIcon name="action.expand" size="md" decorative />
        </button>
      </h1>
      {count === null || count === undefined ? null : <span className={styles.titleCount}>{count}</span>}
    </>,
    slot
  )
}

/** The number behind the phone bar's title; with no known number it draws nothing. */
export function MobileBarCount({ count }: { count: number | string | null | undefined }) {
  const [slot, setSlot] = useState<Element | null>(null)
  useEffect(() => {
    setSlot(document.querySelector(MOBILE_BAR_COUNT_SLOT))
  }, [])
  if (!slot || count === null || count === undefined) return null
  // The comma is for screen readers: the heading reads "Contacts, 112".
  return createPortal(
    <>
      <span className={styles.spoken}>, </span>
      {count}
    </>,
    slot
  )
}

/**
 * The width at which the frame swaps the sidebar and command bar for the mobile bar and tab bar.
 *
 * It is the same number `AppFrame.module.css` uses. It is exported because a caller that renders
 * something *only* into the mobile chrome — the chat surface's history drawer — has to make that
 * decision in JavaScript: a CSS-hidden control is still a control in the accessibility tree and
 * in the tab order.
 */
export const MOBILE_NAVIGATION_QUERY = '(width < 768px)'

function subscribeToMobileNavigationViewport(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function')
    return () => undefined
  const query = window.matchMedia(MOBILE_NAVIGATION_QUERY)
  query.addEventListener('change', onChange)
  return () => query.removeEventListener('change', onChange)
}

function getMobileNavigationViewportSnapshot(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(MOBILE_NAVIGATION_QUERY).matches
  )
}

/**
 * True while the mobile bar and tab bar are the shell's chrome.
 *
 * The server snapshot is `false`: the first paint is the desktop composition, and the mobile-only
 * control appears on hydration. That is the honest order — the server has no viewport — and it
 * matches how `SplitLayout` decides the same question.
 */
export function useMobileNavigationViewport(): boolean {
  return useSyncExternalStore(
    subscribeToMobileNavigationViewport,
    getMobileNavigationViewportSnapshot,
    () => false
  )
}

export interface MobileBarCopy {
  barLabel: string
}

export interface MobileNavigationCopy {
  tabListLabel: string
  areas: Readonly<Record<Extract<NavigationArea, 'today' | 'work' | 'relations' | 'ask'>, string>>
}

export interface MobileBarProps {
  copy: MobileBarCopy
  title: string
  /**
   * A single control at the bar's leading edge, before the title.
   *
   * The trailing `actions` are the shell's; this slot belongs to the current surface. The chat
   * surface puts its history control here, and every other route leaves it empty rather than
   * filling the corner with something global.
   */
  leading?: ReactNode
  actions?: readonly ReactNode[]
  /** A standing shell control after route-owned portals, at the far right. */
  trailingAction?: ReactNode
  /**
   * `chat` fixes the order of the trailing group to: the menu of the chat, help, notifications
   * (the bell last). Controls are matched by `data-sara-bar-kind`.
   */
  arrangement?: 'chat'
}

/**
 * The tab bar's fifth item: a four circles grid button that opens the shell's mobile sheet.
 *
 * It is a tab, not a bar action — same icon-over-label grammar, same column width, same hit
 * target — so the row still reads as one set of five destinations rather than four plus a
 * stowaway. `expanded` drives `aria-expanded`; the sheet itself is owned by the caller.
 */
export interface MobileNavigationMenu {
  label: string
  expanded: boolean
  onSelect: () => void
  /** The element focus returns to when the sheet closes, so the caller can hold it. */
  triggerRef?: Ref<HTMLButtonElement>
}

export interface MobileNavigationProps {
  copy: MobileNavigationCopy
  activeModule?: NavigationModuleKey | null
  visibleAreas?: readonly NavigationArea[]
  /** Replaces the Relations slot with a route-owned destination, such as DAM's Files tab. */
  relationsReplacement?: { href: string; label: string }
  menu?: MobileNavigationMenu
}

export function MobileBar({ copy, title, leading, actions = [], trailingAction, arrangement }: MobileBarProps) {
  if (process.env.NODE_ENV !== 'production' && actions.length > 3) {
    console.warn('[MobileBar] The mobile bar supports at most three actions.')
  }

  return (
    <header className={styles.bar} aria-label={copy.barLabel} data-arrangement={arrangement}>
      <div className={styles.edit} data-sara-bar-edit="" />
      <div className={styles.leading} data-sara-bar-leading="">
        {leading}
      </div>
      <div className={styles.titleGroup}>
        <div className={styles.switcherSlot} data-sara-bar-title="" />
        <h1 className={styles.title} title={title}>
          <span className={styles.titleText}>{title}</span>
          <span className={styles.titleCount} data-sara-bar-count="" />
        </h1>
        <span className={styles.subtitle} data-sara-bar-subtitle="" />
      </div>
      <div className={styles.trailingControls}>
        <div className={styles.actions} data-sara-bar-actions="">
          {actions.slice(0, 3)}
        </div>
        {trailingAction ? <div className={styles.leading}>{trailingAction}</div> : null}
      </div>
    </header>
  )
}

export function MobileNavigation({
  copy,
  activeModule,
  visibleAreas = MOBILE_AREA_ORDER,
  relationsReplacement,
  menu,
}: MobileNavigationProps) {
  const activeArea = resolveNavigationArea(activeModule)
  const visibleAreaSet = new Set(visibleAreas)
  const areaByName = new Map(NAVIGATION_AREAS.map((area) => [area.area, area]))

  return (
    <nav className={styles.tabs} aria-label={copy.tabListLabel}>
      {MOBILE_AREA_ORDER.filter((area) => visibleAreaSet.has(area)).map((area) => {
        if (area === 'relations' && relationsReplacement) {
          return (
            <NavigationLink
              key="files"
              className={styles.tab}
              href={relationsReplacement.href}
              aria-current="page"
              aria-label={relationsReplacement.label}
              data-area="files"
              data-active="true"
            >
              <SaraIcon name="navigation.files" size="lg" decorative />
              <span className={styles.tabLabel}>{relationsReplacement.label}</span>
            </NavigationLink>
          )
        }
        const definition = areaByName.get(area)
        if (!definition) return null
        const label = copy.areas[area]
        const active =
          area === 'relations'
            ? activeModule === 'contacts'
              : activeArea === area
        return (
          <NavigationLink
            key={area}
            className={styles.tab}
            href={definition.href}
            aria-current={active ? 'page' : undefined}
            aria-label={label}
            data-area={area}
            data-active={active || undefined}
          >
            <SaraIcon name={definition.icon} size="lg" decorative />
            <span className={styles.tabLabel}>{label}</span>
          </NavigationLink>
        )
      })}
      {menu ? (
        <button
          ref={menu.triggerRef}
          type="button"
          className={styles.tab}
          aria-expanded={menu.expanded}
          aria-haspopup="dialog"
          aria-label={menu.label}
          data-area="menu"
          onClick={menu.onSelect}
        >
          <SaraIcon name="navigation.layoutGridCircles" size="lg" decorative />
          <span className={styles.tabLabel}>{menu.label}</span>
        </button>
      ) : null}
    </nav>
  )
}

export { MOBILE_AREA_ORDER }
