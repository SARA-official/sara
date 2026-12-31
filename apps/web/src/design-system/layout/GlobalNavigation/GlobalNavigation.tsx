'use client'

import * as React from 'react'
import type { ReactNode } from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import type { IconName } from '../../icons/icon-types'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../primitives/DropdownMenu'
import styles from './GlobalNavigation.module.css'
import { NavigationContextSection } from './NavigationContextSection'
import { NavigationLink } from './NavigationLink'
import type {
  GlobalNavigationContextCopy,
  GlobalNavigationContextGroup,
  GlobalNavigationContextItem,
  GlobalNavigationContextPendingItem,
  GlobalNavigationContextRowActions,
  GlobalNavigationContextScope,
  GlobalNavigationContextSearch,
} from './NavigationContextSection'
import {
  NAVIGATION_AREAS,
  SEARCH_NAVIGATION_ITEM,
  resolveNavigationArea,
  sectionForArea,
  type NavigationArea,
  type NavigationModuleKey,
} from './navigation-model'

// The context inventory — scope menu, search, rows, undo — lives in `NavigationContextSection`
// because the mobile chat history drawer renders the same one. Its names are re-exported here so
// every existing import site keeps working.
export {
  GLOBAL_NAVIGATION_CONTEXT_SCOPES,
  NavigationContextSection,
} from './NavigationContextSection'
export type {
  GlobalNavigationContextCopy,
  GlobalNavigationContextGroup,
  GlobalNavigationContextItem,
  GlobalNavigationContextPendingItem,
  GlobalNavigationContextRowActions,
  GlobalNavigationContextScope,
  GlobalNavigationContextSearch,
  NavigationContextSectionProps,
} from './NavigationContextSection'

export interface GlobalNavigationCopy {
  navigationLabel: string
  areas: Readonly<Record<NavigationArea, string>>
  sections: Readonly<Record<'recents' | 'boards', string>>
  switchWorkspace: string
  noWorkspace: string
  moreContext: string
  collapseContext: string
  expandContext: string
  more: string
  /** The same row's label while the group is open. It says what the row shows, not what it does. */
  less: string
  collapseMore: string
  expandMore: string
  context: GlobalNavigationContextCopy
}

export interface GlobalNavigationWorkspace {
  name: string
  onSwitch: () => void
}

export interface GlobalNavigationLegacyItem {
  id: string
  href: string
  icon: IconName
  title: string
  active?: boolean
}

export interface GlobalNavigationFooterItem {
  href: string
  /** Drawn in the leading slot when there is no picture, or when the picture fails to load. */
  icon: IconName
  /** The accessible name of the row. */
  label: string
  /** The visible text of the row; `label` when left out. */
  title?: string
  /** The hover text; the visible text when left out. */
  tooltip?: string
  /** A picture for the leading slot — the reader's own avatar on the profile row. */
  avatarUrl?: string | null
  active?: boolean
  /** With entries, the row opens this menu instead of following `href`. */
  menu?: readonly { id: string; label: string; icon: IconName; onSelect: () => void }[]
}

export interface GlobalNavigationProps {
  copy: GlobalNavigationCopy
  search?: { label: string; onOpen: () => void; active?: boolean }
  activeModule?: NavigationModuleKey | null
  visibleAreas?: readonly NavigationArea[]
  areaOrder?: readonly NavigationArea[]
  showMore?: boolean
  areaCounts?: Partial<Readonly<Record<NavigationArea, number>>>
  workspace?: GlobalNavigationWorkspace | null
  workspaceControl?: ReactNode
  onSwitchWorkspace?: () => void
  hatContext?: ReactNode
  /** Ordered module destinations when tenant placement settings own the primary list. */
  primaryItems?: readonly GlobalNavigationLegacyItem[]
  legacyItems?: readonly GlobalNavigationLegacyItem[]
  /** One primary destination immediately after the Knowledge area. */
  knowledgeTrailingItem?: GlobalNavigationLegacyItem
  /**
   * Installed plugins' own entries, rendered in the main area list after the product areas (not
   * under "More"). The caller decides which are shown; this component only draws them.
   */
  pluginItems?: readonly GlobalNavigationLegacyItem[]
  /**
   * A control that belongs to the reader rather than to a route, rendered above the footer links.
   *
   * It exists so the caller can move the workspace switcher into the profile area when the
   * workspace block at the top of the sidebar has nothing to report (see `workspaceControl`).
   */
  footerControl?: ReactNode
  footerItems?: readonly GlobalNavigationFooterItem[]
  /**
   * Whether the route-owned list under the menu (the chat's Recents) is drawn at all. A route that
   * feeds it nothing passes `false`, so the sidebar shows no heading with a count of zero under
   * it. Defaults to `true`.
   */
  showContext?: boolean
  contextItems?: readonly GlobalNavigationContextItem[]
  /**
   * The same inventory pre-partitioned into dated buckets. Optional: a caller that passes none gets
   * the flat list, so no surface changes by this prop existing.
   */
  contextGroups?: readonly GlobalNavigationContextGroup[] | null
  contextPending?: readonly GlobalNavigationContextPendingItem[]
  contextScope?: GlobalNavigationContextScope
  contextSearch?: GlobalNavigationContextSearch | null
  contextRowActions?: GlobalNavigationContextRowActions | null
  onContextScopeChange?: (scope: GlobalNavigationContextScope) => void
  onContextUndo?: (id: string) => void
  collapsed?: boolean
  contextCollapsed?: boolean
  onContextCollapsedChange?: (collapsed: boolean) => void
  onContextMenu?: () => void
}

/**
 * The leading slot of a footer row: the picture when one is set and loads, the row's icon
 * otherwise. The picture is decorative — the row is already named by its label.
 */
function FooterLeading({ icon, avatarUrl }: { icon: IconName; avatarUrl: string | null }) {
  const [failedUrl, setFailedUrl] = React.useState<string | null>(null)
  const showAvatar = Boolean(avatarUrl) && failedUrl !== avatarUrl
  return (
    <span className={styles.footerLeading} data-leading={showAvatar ? 'avatar' : 'icon'}>
      {showAvatar && avatarUrl ? (
        // eslint-disable-next-line @next/next/no-img-element -- an authenticated, versioned proxy URL
        <img
          className={styles.footerAvatar}
          src={avatarUrl}
          alt=""
          draggable={false}
          onError={() => setFailedUrl(avatarUrl)}
        />
      ) : (
        <SaraIcon name={icon} size="md" decorative />
      )}
    </span>
  )
}

export function GlobalNavigation({
  copy,
  search,
  activeModule,
  visibleAreas = NAVIGATION_AREAS.map((item) => item.area),
  areaOrder = NAVIGATION_AREAS.map((item) => item.area),
  showMore = true,
  areaCounts,
  workspace,
  workspaceControl,
  onSwitchWorkspace,
  hatContext,
  primaryItems,
  legacyItems = [],
  knowledgeTrailingItem,
  pluginItems = [],
  footerControl,
  footerItems = [],
  showContext = true,
  contextItems = [],
  contextGroups = [],
  contextPending = [],
  contextScope = 'recents',
  contextSearch,
  contextRowActions,
  onContextScopeChange,
  onContextUndo,
  collapsed = false,
  contextCollapsed = false,
  onContextCollapsedChange,
  onContextMenu,
}: GlobalNavigationProps) {
  const [moreExpanded, setMoreExpanded] = React.useState(false)
  const moreId = React.useId()

  const activeArea = activeModule === 'media' ? null : resolveNavigationArea(activeModule)
  const sectionArea = activeArea ?? visibleAreas[0] ?? 'today'
  const section = sectionForArea(sectionArea)
  const visibleAreaSet = new Set(visibleAreas)
  const workspaceName = workspace?.name.trim() || copy.noWorkspace
  const switchWorkspace = workspace?.onSwitch ?? onSwitchWorkspace
  // A scope-controlled section is named by the scope it is showing; the area-derived section name
  // would otherwise keep saying "Recents" while the list shows archived items.
  const sectionLabel = onContextScopeChange
    ? copy.context.scopes[contextScope]
    : copy.sections[section]

  // No workspace control and no workspace at all is a caller saying the block has nothing to
  // report, not a caller forgetting one: it renders nothing rather than a "no workspace" placeholder
  // the reader cannot act on. The caller then owns where the switcher went — `footerControl` is the
  // slot the shell moves it into.
  const workspaceBlock =
    workspaceControl ??
    (switchWorkspace ? (
      <button
        type="button"
        className={styles.workspaceButton}
        aria-label={`${copy.switchWorkspace}: ${workspaceName}`}
        title={workspaceName}
        onClick={switchWorkspace}
      >
        <span className={styles.workspaceName}>{workspaceName}</span>
        <SaraIcon name="action.switchWorkspace" size="sm" decorative />
      </button>
    ) : workspace ? (
      <div className={styles.workspaceState} aria-label={workspaceName} title={workspaceName}>
        <span className={styles.workspaceName}>{workspaceName}</span>
      </div>
    ) : null)

  return (
    <nav
      className={styles.root}
      aria-label={copy.navigationLabel}
      data-collapsed={collapsed || undefined}
    >
      <div className={styles.body} data-sara-scroll-owner="global-navigation">
        {workspaceBlock || hatContext ? (
          <div className={styles.workspaceGroup}>
            {workspaceBlock}
            {hatContext ? <div className={styles.hatContext}>{hatContext}</div> : null}
          </div>
        ) : null}

        <div className={styles.areaList}>
          {search ? (
            <NavigationLink className={styles.areaHit} href={SEARCH_NAVIGATION_ITEM.href}
              aria-label={search.label} aria-haspopup="dialog" title={collapsed ? search.label : undefined} data-area="search"
              aria-current={search.active ? 'page' : undefined} data-active={search.active || undefined}
              onClick={(event) => {
                if (event.button || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
                event.preventDefault()
                search.onOpen()
              }}>
              <span className={styles.areaPainted}>
                <SaraIcon name={SEARCH_NAVIGATION_ITEM.icon} size="md" decorative />
                <span className={styles.areaLabel}>{search.label}</span>
              </span>
            </NavigationLink>
          ) : null}
          {primaryItems?.map((item) => (
            <NavigationLink
              key={item.id}
              className={styles.areaHit}
              href={item.href}
              aria-current={item.active ? 'page' : undefined}
              aria-label={item.title}
              title={collapsed ? item.title : undefined}
              data-area={item.id}
              data-active={item.active || undefined}
            >
              <span className={styles.areaPainted}>
                <SaraIcon name={item.icon} size="md" decorative />
                <span className={styles.areaLabel}>{item.title}</span>
                {item.active ? <span className={styles.activeMarker} aria-hidden="true" /> : null}
              </span>
            </NavigationLink>
          ))}
          {(primaryItems ? [] : areaOrder)
            .map((area) => NAVIGATION_AREAS.find((item) => item.area === area))
            .filter((item): item is (typeof NAVIGATION_AREAS)[number] => Boolean(item))
            .filter((item) => visibleAreaSet.has(item.area))
            .map((item) => {
              const label = copy.areas[item.area]
              const active = activeArea === item.area
              const count = areaCounts?.[item.area]
              return (
                <React.Fragment key={item.area}>
                  <NavigationLink
                    className={styles.areaHit}
                    href={item.href}
                    aria-current={active ? 'page' : undefined}
                    aria-label={label}
                    title={collapsed ? label : undefined}
                    data-area={item.area}
                    data-active={active || undefined}
                  >
                    <span className={styles.areaPainted}>
                      <SaraIcon name={item.icon} size="md" decorative />
                      <span className={styles.areaLabel}>{label}</span>
                      {typeof count === 'number' && count > 0 ? (
                        <span className={styles.areaCount} aria-label={`${label}: ${count}`}>
                          {Math.min(count, 99)}
                        </span>
                      ) : null}
                      {active ? <span className={styles.activeMarker} aria-hidden="true" /> : null}
                    </span>
                  </NavigationLink>
                  {item.area === 'knowledge' && knowledgeTrailingItem ? (
                    <NavigationLink
                      className={styles.areaHit}
                      href={knowledgeTrailingItem.href}
                      aria-current={knowledgeTrailingItem.active ? 'page' : undefined}
                      aria-label={knowledgeTrailingItem.title}
                      title={collapsed ? knowledgeTrailingItem.title : undefined}
                      data-area={knowledgeTrailingItem.id}
                      data-active={knowledgeTrailingItem.active || undefined}
                    >
                      <span className={styles.areaPainted}>
                        <SaraIcon name={knowledgeTrailingItem.icon} size="md" decorative />
                        <span className={styles.areaLabel}>{knowledgeTrailingItem.title}</span>
                        {knowledgeTrailingItem.active ? (
                          <span className={styles.activeMarker} aria-hidden="true" />
                        ) : null}
                      </span>
                    </NavigationLink>
                  ) : null}
                </React.Fragment>
              )
            })}
          {pluginItems.map((item) => (
            <NavigationLink
              key={item.id}
              className={styles.areaHit}
              href={item.href}
              aria-current={item.active ? 'page' : undefined}
              aria-label={item.title}
              title={collapsed ? item.title : undefined}
              data-plugin-entry={item.id}
              data-active={item.active || undefined}
            >
              <span className={styles.areaPainted}>
                <SaraIcon name={item.icon} size="md" decorative />
                <span className={styles.areaLabel}>{item.title}</span>
                {item.active ? <span className={styles.activeMarker} aria-hidden="true" /> : null}
              </span>
            </NavigationLink>
          ))}
        </div>

        {showMore ? (
          <div className={styles.moreGroup}>
            <button
              type="button"
              className={styles.moreButton}
              aria-expanded={moreExpanded}
              aria-controls={moreExpanded ? moreId : undefined}
              aria-label={moreExpanded ? copy.collapseMore : copy.expandMore}
              title={collapsed ? (moreExpanded ? copy.less : copy.more) : undefined}
              onClick={() => setMoreExpanded((expanded) => !expanded)}
            >
              {/* The row reads like every other menu row: leading icon, label, then the disclosure
                chevron pushed to the trailing edge. The leading glyph is the row's identity (a
                "more" affordance) and stays fixed; only the trailing chevron reflects state. */}
              <SaraIcon name="navigation.more" size="md" decorative />
              <span className={styles.areaLabel}>{moreExpanded ? copy.less : copy.more}</span>
              <SaraIcon
                name={moreExpanded ? 'action.expand' : 'action.collapse'}
                size="sm"
                className={styles.moreChevron}
                decorative
              />
            </button>
            {moreExpanded ? (
              <div id={moreId} className={styles.legacyList}>
                {legacyItems.map((item) => (
                  <NavigationLink
                    key={item.id}
                    className={styles.legacyItem}
                    href={item.href}
                    aria-current={item.active ? 'page' : undefined}
                    aria-label={item.title}
                    title={item.title}
                  >
                    <SaraIcon name={item.icon} size="sm" decorative />
                    <span>{item.title}</span>
                  </NavigationLink>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {showContext && !collapsed ? (
          <NavigationContextSection
            copy={copy.context}
            sectionLabel={sectionLabel}
            items={contextItems}
            groups={contextGroups}
            pending={contextPending}
            scope={contextScope}
            search={contextSearch}
            rowActions={contextRowActions}
            onScopeChange={onContextScopeChange}
            onUndo={onContextUndo}
            collapsed={contextCollapsed}
            onCollapsedChange={onContextCollapsedChange}
            onMore={onContextMenu}
            moreLabel={copy.moreContext}
            collapseLabel={copy.collapseContext}
            expandLabel={copy.expandContext}
          />
        ) : null}
      </div>

      {footerControl || footerItems.length > 0 ? (
        <div className={styles.footer}>
          {footerControl ? <div className={styles.footerControl}>{footerControl}</div> : null}
          {footerItems.map((item) => {
            const title = item.tooltip ?? item.title ?? item.label
            const content = (
              <>
                <FooterLeading icon={item.icon} avatarUrl={item.avatarUrl ?? null} />
                <span className={styles.footerLabel}>{item.title ?? item.label}</span>
              </>
            )
            return item.menu ? (
              <DropdownMenu key={item.href}>
                <DropdownMenuTrigger
                  variant="ghost"
                  appearance="bare"
                  className={styles.footerItem}
                  data-active={item.active || undefined}
                  aria-label={item.label}
                  title={title}
                >
                  {content}
                </DropdownMenuTrigger>
                <DropdownMenuContent side="top" align="start">
                  {item.menu.map((entry) => (
                    <DropdownMenuItem key={entry.id} variant="ghost" icon={entry.icon} onSelect={entry.onSelect}>
                      {entry.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <NavigationLink
                key={item.href}
                className={styles.footerItem}
                href={item.href}
                aria-current={item.active ? 'page' : undefined}
                aria-label={item.label}
                title={title}
              >
                {content}
              </NavigationLink>
            )
          })}
        </div>
      ) : null}
    </nav>
  )
}
