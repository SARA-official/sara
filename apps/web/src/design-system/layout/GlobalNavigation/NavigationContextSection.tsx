'use client'

import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../primitives/DropdownMenu'
import styles from './GlobalNavigation.module.css'
import { NavigationLink } from './NavigationLink'

/**
 * Which slice of the caller's context inventory the section lists.
 *
 * The component neither fetches nor filters: the caller owns the read model and answers the
 * scope change by handing back a different `items` list. `deleted` therefore means
 * whatever the caller decides is deleted, not a state this component tracks.
 */
export const GLOBAL_NAVIGATION_CONTEXT_SCOPES = ['recents', 'archived', 'deleted'] as const

export type GlobalNavigationContextScope = (typeof GLOBAL_NAVIGATION_CONTEXT_SCOPES)[number]

/**
 * Accessible names for the context section. Every field is a required string: this component
 * never falls back to an English literal, and the caller (the runtime shell) resolves the
 * `navigation` catalog keys.
 */
export interface GlobalNavigationContextCopy {
  searchLabel: string
  searchPlaceholder: string
  noMatch: string
  empty: Readonly<Record<GlobalNavigationContextScope, string>>
  scopeLabel: string
  scopes: Readonly<Record<GlobalNavigationContextScope, string>>
  rowActions: string
  rename: string
  renameLabel: string
  renameSubmit: string
  renameCancel: string
  archive: string
  restore: string
  delete: string
  undo: string
  archivedNotice: string
  deletedNotice: string
}

export interface GlobalNavigationContextItem {
  id: string
  href: string
  title: string
  meta?: string
  active?: boolean
}

/**
 * One dated bucket of the inventory, heading included.
 *
 * The caller owns the heading's words exactly as it owns `sectionLabel`, so this component carries
 * no locale. `groups` must be a complete partition of `items` — every row in exactly one bucket —
 * because a grouped view that quietly dropped a row would hide a record the reader is entitled to
 * see. A caller that cannot partition honestly passes no groups and gets the flat list back.
 */
export interface GlobalNavigationContextGroup {
  key: string
  label: string
  items: readonly GlobalNavigationContextItem[]
}

/**
 * A row action the caller already performed, held visible for its undo window.
 *
 * The row is gone from `items` the moment the action is taken — no confirm dialog — and
 * this entry is what makes the action reversible. The caller owns the window and drops the
 * entry when it closes.
 */
export interface GlobalNavigationContextPendingItem {
  id: string
  title: string
  action: 'archived' | 'deleted'
}

export interface GlobalNavigationContextRowActions {
  onRename: (id: string, title: string) => void
  onArchive: (id: string) => void
  onRestore: (id: string) => void
  onDelete: (id: string) => void
}

export interface GlobalNavigationContextSearch {
  value: string
  onValueChange: (value: string) => void
  /**
   * Changing this number moves keyboard focus into the field. It lets a control outside this
   * component — the command bar search button — open the search without owning the input.
   */
  focusSignal?: number
}

function ContextRow({
  copy,
  item,
  actions,
  scope,
  onSelect,
}: {
  copy: GlobalNavigationContextCopy
  item: GlobalNavigationContextItem
  actions: GlobalNavigationContextRowActions
  scope: GlobalNavigationContextScope
  onSelect?: (id: string) => void
}) {
  const [editing, setEditing] = React.useState(false)
  const [draft, setDraft] = React.useState(item.title)
  const triggerRef = React.useRef<HTMLButtonElement>(null)
  const restoreFocusRef = React.useRef(false)

  // The row control is unmounted while the field is open, so focus can only return to it once
  // the row has been rendered again.
  React.useEffect(() => {
    if (editing || !restoreFocusRef.current) return
    restoreFocusRef.current = false
    triggerRef.current?.focus()
  }, [editing])

  const stopEditing = React.useCallback(() => {
    restoreFocusRef.current = true
    setEditing(false)
  }, [])

  if (editing) {
    return (
      <form
        className={styles.contextRename}
        onSubmit={(event) => {
          event.preventDefault()
          const nextTitle = draft.trim()
          if (nextTitle && nextTitle !== item.title) actions.onRename(item.id, nextTitle)
          stopEditing()
        }}
      >
        {/* The row was replaced by this field on an explicit rename command, so focus has to
            follow the control the reader just opened. */}
        <input
          autoFocus
          className={styles.contextRenameField}
          aria-label={copy.renameLabel}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return
            event.preventDefault()
            setDraft(item.title)
            stopEditing()
          }}
        />
        <button type="submit" className={styles.contextAction} aria-label={copy.renameSubmit}>
          <SaraIcon name="action.approve" size="sm" decorative />
        </button>
        <button
          type="button"
          className={styles.contextAction}
          aria-label={copy.renameCancel}
          onClick={() => {
            setDraft(item.title)
            stopEditing()
          }}
        >
          <SaraIcon name="action.close" size="sm" decorative />
        </button>
      </form>
    )
  }

  return (
    <div className={styles.contextRow}>
      <NavigationLink
        className={styles.contextItem}
        href={item.href}
        aria-current={item.active ? 'page' : undefined}
        aria-label={item.title}
        title={item.title}
        onClick={onSelect ? () => onSelect(item.id) : undefined}
      >
        <span className={styles.contextItemTitle}>{item.title}</span>
        {item.meta ? <span className={styles.contextItemMeta}>{item.meta}</span> : null}
      </NavigationLink>
      <DropdownMenu>
        <DropdownMenuTrigger
          ref={triggerRef}
          variant="ghost"
          className={styles.contextAction}
          aria-label={`${copy.rowActions}: ${item.title}`}
        >
          <SaraIcon name="action.more" size="sm" decorative />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem
            variant="ghost"
            onSelect={() => {
              setDraft(item.title)
              setEditing(true)
            }}
          >
            {copy.rename}
          </DropdownMenuItem>
          {scope === 'archived' ? (
            <DropdownMenuItem variant="ghost" onSelect={() => actions.onRestore(item.id)}>
              {copy.restore}
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem variant="ghost" onSelect={() => actions.onArchive(item.id)}>
              {copy.archive}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem variant="danger" onSelect={() => actions.onDelete(item.id)}>
            {copy.delete}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

export interface NavigationContextSectionProps {
  copy: GlobalNavigationContextCopy
  /**
   * The section's accessible name and visible heading.
   *
   * A scope-controlled section is named by the scope it is showing; a caller without a scope
   * menu passes its own section name instead.
   */
  sectionLabel: string
  items?: readonly GlobalNavigationContextItem[]
  /**
   * The same rows as `items`, already partitioned into dated buckets by the caller.
   *
   * Optional and additive: a caller that passes none gets the flat list this section has always
   * drawn, so no surface changes by this prop existing. See `GlobalNavigationContextGroup` for the
   * completeness the partition owes.
   */
  groups?: readonly GlobalNavigationContextGroup[] | null
  pending?: readonly GlobalNavigationContextPendingItem[]
  scope?: GlobalNavigationContextScope
  search?: GlobalNavigationContextSearch | null
  rowActions?: GlobalNavigationContextRowActions | null
  onScopeChange?: (scope: GlobalNavigationContextScope) => void
  onUndo?: (id: string) => void
  /**
   * Called with the item id when a row is chosen, in addition to the row's own navigation.
   *
   * The row stays a real link — this is how a caller that renders the section inside a
   * transient surface (the mobile chat history drawer) learns it may close.
   */
  onSelect?: (id: string) => void
  /** Hides the list while keeping the header and search reachable. */
  collapsed?: boolean
  onCollapsedChange?: (collapsed: boolean) => void
  onMore?: () => void
  /** Required only when the matching handler is passed; unused labels stay absent. */
  moreLabel?: string
  collapseLabel?: string
  expandLabel?: string
  className?: string
  /**
   * Drops the header's own top padding.
   *
   * Defaults to `false`, which renders the section's own top gap — correct when the section is
   * not already sitting inside a container that provides one (the desktop sidebar, where this
   * section follows other sidebar content). Pass `true` for a caller whose own wrapper already
   * pads every edge (the mobile chat history drawer's `.sara-sheet__body`), where the header's
   * own top padding would otherwise stack with the wrapper's into extra dead space above the
   * heading.
   */
  flushTop?: boolean
}

/**
 * The navigation's context inventory: scope menu, search, undo notices, and the item rows.
 *
 * It is its own component because two surfaces render the same inventory — the sidebar section
 * inside `GlobalNavigation`, and the mobile chat history drawer — and a second copy of the row
 * grammar would be a second set of rules for renaming, archiving and deleting a conversation.
 * It owns no data: every list, scope and action is the caller's.
 */
export function NavigationContextSection({
  copy,
  sectionLabel,
  items = [],
  groups: buckets = [],
  pending = [],
  scope = 'recents',
  search,
  rowActions,
  onScopeChange,
  onUndo,
  onSelect,
  collapsed = false,
  onCollapsedChange,
  onMore,
  moreLabel,
  collapseLabel,
  expandLabel,
  className,
  flushTop = false,
}: NavigationContextSectionProps) {
  const searchFieldRef = React.useRef<HTMLInputElement>(null)
  const searchFocusSignal = search?.focusSignal ?? 0

  // An explicit `null` means the same as "none": the caller could not partition its inventory
  // honestly, so the flat list is what renders. The parameter default only covers `undefined`,
  // because a caller is free to hand `null` straight through from its own optional state.
  const groups = buckets ?? []

  React.useEffect(() => {
    if (!searchFocusSignal) return
    searchFieldRef.current?.focus()
    searchFieldRef.current?.select()
  }, [searchFocusSignal])

  // Only a caller that actually manages an inventory here gets an empty line. Without one, an
  // empty section is simply an empty section, exactly as before.
  const managesContext = Boolean(search || rowActions)
  const emptyNotice =
    !managesContext || items.length > 0 || pending.length > 0
      ? null
      : search?.value.trim()
        ? copy.noMatch
        : copy.empty[scope]

  // One row grammar, used by the flat list and by every dated bucket alike: grouping changes where
  // a row sits, never what a row is or what it can do.
  const renderRow = (item: GlobalNavigationContextItem) =>
    rowActions ? (
      <ContextRow
        key={item.id}
        copy={copy}
        item={item}
        actions={rowActions}
        scope={scope}
        onSelect={onSelect}
      />
    ) : (
      <NavigationLink
        key={item.id}
        className={styles.contextItem}
        href={item.href}
        aria-current={item.active ? 'page' : undefined}
        aria-label={item.title}
        title={item.title}
        onClick={onSelect ? () => onSelect(item.id) : undefined}
      >
        <span className={styles.contextItemTitle}>{item.title}</span>
        {item.meta ? <span className={styles.contextItemMeta}>{item.meta}</span> : null}
      </NavigationLink>
    )

  return (
    <section
      className={className ? `${styles.contextSection} ${className}` : styles.contextSection}
      aria-label={sectionLabel}
    >
      <header
        className={
          flushTop ? `${styles.contextHeader} ${styles.contextHeaderFlush}` : styles.contextHeader
        }
      >
        {onScopeChange ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              variant="ghost"
              className={styles.contextScopeTrigger}
              aria-label={`${copy.scopeLabel}: ${sectionLabel}`}
            >
              <span className={styles.contextTitle}>{sectionLabel}</span>
              <SaraIcon name="action.expand" size="sm" decorative />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {GLOBAL_NAVIGATION_CONTEXT_SCOPES.map((option) => (
                <DropdownMenuItem
                  key={option}
                  variant="ghost"
                  aria-current={option === scope ? 'true' : undefined}
                  onSelect={() => onScopeChange(option)}
                >
                  {copy.scopes[option]}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <span className={styles.contextTitle}>{sectionLabel}</span>
        )}
        <span className={styles.contextCount}>{items.length}</span>
        {onMore && moreLabel ? (
          <button
            type="button"
            className={styles.contextAction}
            aria-label={moreLabel}
            onClick={onMore}
          >
            <SaraIcon name="action.more" size="sm" decorative />
          </button>
        ) : null}
        {onCollapsedChange && collapseLabel && expandLabel ? (
          <button
            type="button"
            className={styles.contextAction}
            aria-expanded={!collapsed}
            aria-label={collapsed ? expandLabel : collapseLabel}
            onClick={() => onCollapsedChange(!collapsed)}
          >
            <SaraIcon name="action.expand" size="sm" className={styles.contextChevron} decorative />
          </button>
        ) : null}
      </header>

      {search ? (
        <div className={styles.contextSearchBlock}>
          <div className={styles.contextSearch}>
            <SaraIcon name="action.search" size="sm" decorative />
            {/* iOS Chrome injects the non-product `__gcruniqueid` attribute before hydration. Limit
                compatibility to this exact conversation-search field; real mismatches elsewhere
                must keep surfacing. */}
            <input
              ref={searchFieldRef}
              type="search"
              suppressHydrationWarning
              className={styles.contextSearchField}
              aria-label={copy.searchLabel}
              placeholder={copy.searchPlaceholder}
              value={search.value}
              onChange={(event) => search.onValueChange(event.target.value)}
            />
          </div>
        </div>
      ) : null}

      {!collapsed ? (
        <div className={styles.contextList}>
          {pending.map((entry) => (
            <div key={entry.id} className={styles.contextUndo} role="status">
              <span className={styles.contextUndoText}>
                {`${
                  entry.action === 'archived' ? copy.archivedNotice : copy.deletedNotice
                }: ${entry.title}`}
              </span>
              {onUndo ? (
                <button
                  type="button"
                  className={styles.contextUndoAction}
                  onClick={() => onUndo(entry.id)}
                >
                  {copy.undo}
                </button>
              ) : null}
            </div>
          ))}
          {groups.length > 0
            ? groups.map((group) => (
                <div
                  key={group.key}
                  className={styles.contextGroup}
                  role="group"
                  aria-label={group.label}
                >
                  {/* The wrapper already carries this heading as its accessible name, so the painted
                      one stays out of the tree instead of being announced a second time. */}
                  <div className={styles.contextGroupHeader} aria-hidden="true">
                    <span className={styles.contextGroupLabel}>{group.label}</span>
                    <span className={styles.contextGroupCount}>{group.items.length}</span>
                  </div>
                  {group.items.map(renderRow)}
                </div>
              ))
            : items.map(renderRow)}
          {emptyNotice ? <p className={styles.contextEmpty}>{emptyNotice}</p> : null}
        </div>
      ) : null}
    </section>
  )
}
