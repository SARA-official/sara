'use client'

import * as React from 'react'

import { SaraIcon, type IconName } from '../../icons'
import { SearchField } from '../../primitives/SearchField'
import { cn } from '../../utilities/cn'
import type { DrawerPoint } from '../DrawerHandle'
import { DrawerHeader, MobileDrawer } from '../MobileDrawer'
import styles from './MobileSelectSheet.module.css'

export interface MobileSelectSheetOption {
  id: string
  label: string
  /** Right-aligned quiet value, e.g. a count. */
  meta?: React.ReactNode
  icon?: IconName
  /** Further words the search matches besides the label. */
  keywords?: readonly string[]
}

export interface MobileSelectSheetGroup {
  id: string
  /** Uppercase group label; without it the group has no header row. */
  label?: string
  options: readonly MobileSelectSheetOption[]
}

/** A quiet row after the groups ("All projects", "New project"). Always shown, also while searching. */
export interface MobileSelectSheetAction {
  id: string
  label: string
  icon?: IconName
  onSelect: () => void
}

export interface MobileSelectSheetProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  id?: string
  /** Accessible name of the drawer and the list. */
  title: string
  /** Visible text of the drawer header (default `title`). */
  heading?: React.ReactNode
  /** Optional control or value on the right of the header row. */
  headerEnd?: React.ReactNode
  closeLabel: string
  groups: readonly MobileSelectSheetGroup[]
  selectedId?: string | null
  onSelect: (option: MobileSelectSheetOption, group: MobileSelectSheetGroup) => void
  actions?: readonly MobileSelectSheetAction[]
  /** Closes the drawer after a pick or an action (default true). */
  closeOnSelect?: boolean
  searchLabel: string
  searchPlaceholder: string
  clearLabel: string
  /** Shown in the list when nothing matches the search. */
  emptyLabel: string | ((query: string) => string)
  /** Controlled search text; uncontrolled when omitted (cleared on close). */
  query?: string
  onQueryChange?: (query: string) => void
  /** Match rule; default: every word of the query occurs in the label or keywords, case-insensitive. */
  filter?: (option: MobileSelectSheetOption, query: string) => boolean
  resizeLabel: string
  pointLabels: Record<DrawerPoint, string>
}

export function matchesMobileSelectQuery(option: MobileSelectSheetOption, query: string): boolean {
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return true
  const haystack = [option.label, ...(option.keywords ?? [])].join(' ').toLocaleLowerCase()
  return words.every((word) => haystack.includes(word))
}

type Entry =
  | { kind: 'option'; option: MobileSelectSheetOption; group: MobileSelectSheetGroup }
  | { kind: 'action'; action: MobileSelectSheetAction }

/**
 * The canonical phone selection (decided 2026-12-04): the chat history sheet's look and behaviour
 * for every phone choice that is not a small dropdown. The shared resizable drawer with its handle,
 * a drawer header, a grouped list straight on the sheet (no inner box), and the search field at
 * the bottom, at the thumb, where the list stays visible above it and the keyboard.
 */
export function MobileSelectSheet({
  open,
  onOpenChange,
  id,
  title,
  heading,
  headerEnd,
  closeLabel,
  groups,
  selectedId = null,
  onSelect,
  actions = [],
  closeOnSelect = true,
  searchLabel,
  searchPlaceholder,
  clearLabel,
  emptyLabel,
  query: controlledQuery,
  onQueryChange,
  filter = matchesMobileSelectQuery,
  resizeLabel,
  pointLabels,
}: MobileSelectSheetProps) {
  const baseId = React.useId()
  const listId = `${baseId}-list`
  const optionId = (index: number) => `${baseId}-option-${index}`
  const [ownQuery, setOwnQuery] = React.useState('')
  const query = controlledQuery ?? ownQuery
  const setQuery = React.useCallback(
    (next: string) => {
      if (controlledQuery === undefined) setOwnQuery(next)
      onQueryChange?.(next)
    },
    [controlledQuery, onQueryChange]
  )
  const [activeIndex, setActiveIndex] = React.useState(-1)

  // A closed drawer forgets its search and keyboard position, like the chat history sheet.
  React.useEffect(() => {
    if (open) return
    setActiveIndex(-1)
    if (controlledQuery === undefined) setOwnQuery('')
  }, [controlledQuery, open])

  const querying = query.trim().length > 0
  const visibleGroups = React.useMemo(
    () =>
      groups
        .map((group) => ({ group, options: group.options.filter((option) => filter(option, query)) }))
        .filter((entry) => entry.options.length > 0),
    [filter, groups, query]
  )
  const entries = React.useMemo<Entry[]>(
    () => [
      ...visibleGroups.flatMap(({ group, options }) =>
        options.map((option) => ({ kind: 'option' as const, option, group }))
      ),
      ...actions.map((action) => ({ kind: 'action' as const, action })),
    ],
    [actions, visibleGroups]
  )

  // Typing puts the first match under Enter; an empty query has no active row.
  React.useEffect(() => {
    setActiveIndex(querying && entries.length > 0 ? 0 : -1)
  }, [query]) // eslint-disable-line react-hooks/exhaustive-deps -- only a new query resets the row

  React.useEffect(() => {
    if (activeIndex < 0) return
    const node = document.getElementById(optionId(activeIndex))
    node?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex]) // eslint-disable-line react-hooks/exhaustive-deps -- ids derive from the index

  const activate = (entry: Entry | undefined) => {
    if (!entry) return
    if (closeOnSelect) onOpenChange(false)
    if (entry.kind === 'option') onSelect(entry.option, entry.group)
    else entry.action.onSelect()
  }

  const onSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || entries.length === 0) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex((index) => Math.min(index + 1, entries.length - 1))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex((index) => Math.max(index - 1, 0))
    } else if (event.key === 'Enter' && activeIndex >= 0) {
      event.preventDefault()
      activate(entries[activeIndex])
    }
  }

  let index = -1
  const row = (entry: Entry) => {
    index += 1
    const current = index
    const option = entry.kind === 'option' ? entry.option : null
    const selected = option !== null && option.id === selectedId
    const label = entry.kind === 'option' ? entry.option.label : entry.action.label
    const icon = entry.kind === 'option' ? entry.option.icon : entry.action.icon
    return (
      <div
        key={entry.kind === 'option' ? `${entry.group.id}:${entry.option.id}` : `action:${entry.action.id}`}
        id={optionId(current)}
        role="option"
        aria-selected={selected}
        tabIndex={-1}
        className={cn(styles.row, entry.kind === 'action' && styles.action)}
        data-selected={selected || undefined}
        data-active={current === activeIndex || undefined}
        onClick={() => activate(entry)}
      >
        {icon ? <SaraIcon decorative name={icon} size="sm" className={styles.icon} /> : null}
        <span className={styles.label}>{label}</span>
        {option?.meta !== undefined && option.meta !== null ? <span className={styles.meta}>{option.meta}</span> : null}
        {selected ? <SaraIcon decorative name="action.approve" size="sm" className={styles.check} /> : null}
      </div>
    )
  }

  const empty = visibleGroups.length === 0 ? (typeof emptyLabel === 'function' ? emptyLabel(query) : emptyLabel) : null

  return (
    <MobileDrawer
      open={open}
      onOpenChange={onOpenChange}
      id={id}
      title={title}
      resizeLabel={resizeLabel}
      pointLabels={pointLabels}
      requestedPoint={querying ? 'full' : null}
      header={
        <DrawerHeader title={heading ?? title} closeLabel={closeLabel} onClose={() => onOpenChange(false)}
          actions={headerEnd ? <span className={styles.headerEnd}>{headerEnd}</span> : undefined} />
      }
      footer={
        <div className={styles.search}>
          <SearchField
            role="combobox"
            aria-label={searchLabel}
            aria-autocomplete="list"
            aria-controls={listId}
            aria-expanded
            aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
            clearLabel={clearLabel}
            placeholder={searchPlaceholder}
            value={query}
            onChange={setQuery}
            onKeyDown={onSearchKeyDown}
          />
        </div>
      }
    >
      <div data-sara-scroll="" className={styles.list}>
        {empty ? <p className={styles.empty} role="status">{empty}</p> : null}
        <div id={listId} role="listbox" aria-label={title}>
          {visibleGroups.map(({ group, options }) => {
            const labelId = `${baseId}-group-${group.id}`
            return (
              <div key={group.id} role="group" aria-labelledby={group.label ? labelId : undefined}>
                {group.label ? (
                  <div className={styles.groupHeader} id={labelId}>
                    <span className={styles.groupLabel}>{group.label}</span>
                    <span className={styles.groupCount}>{options.length}</span>
                  </div>
                ) : null}
                {options.map((option) => row({ kind: 'option', option, group }))}
              </div>
            )
          })}
          {actions.length > 0 ? (
            <div role="group" className={styles.actions}>
              {actions.map((action) => row({ kind: 'action', action }))}
            </div>
          ) : null}
        </div>
      </div>
    </MobileDrawer>
  )
}
