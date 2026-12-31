'use client'

import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from 'react'
import { useTranslations } from 'next-intl'
import { SaraIcon, TableSortButton } from '@/design-system'
import { ListLoadMore } from '@/components/layout/ListLoadMore'
import type { ContactsV2ListItem, ContactsV2ListRead } from '@/lib/api/contacts'
import { useMailWindow, type ContactsMailCoverage } from '../shared/MailWindow'
import type { ContactsListUrlState, ContactsSort } from '../model/url-state'
import { ContactRow, type ContactColumns } from './ContactRow'
import {
  MIN_COLUMN_WIDTH,
  RESIZABLE_COLUMNS,
  clampWidth,
  columnVariable,
  useColumnWidths,
  type ColumnWidths,
  type ResizableColumn,
} from './column-widths'
import styles from './contacts-index.module.css'

type Count = { relation: 'exact' | 'lower_bound' | 'unknown'; value: number | null }

interface Props {
  data: NonNullable<ContactsV2ListRead['data']>
  groups?: ReadonlyArray<{ key: string; label: string; item_ids: string[]; count: Count }>
  /** The window the mail columns hold for (decision D2); stated in a line above the table. */
  mail?: ContactsMailCoverage | null
  mailPending?: boolean
  mode: ContactColumns
  structure: 'favourites' | 'none' | 'activity_age'
  sort: ContactsListUrlState['sort']
  order: ContactsListUrlState['order']
  serverNow: string
  returnHref: string
  selectedIds?: readonly string[]
  favouritePendingIds?: readonly string[]
  onSelect?: (id: string, selected: boolean) => void
  onQuickPeek?: (id: string) => void
  onToggleFavourite?: (item: ContactsV2ListItem) => void
  onActivate?: (item: ContactsV2ListItem) => void
  onSort?: (sort: ContactsSort) => void
  /** Continuous loading: more rows exist in Core; the sentinel below the list asks for them. */
  hasMore?: boolean
  loadingMore?: boolean
  onLoadMore?: () => void
}

const ACTIVITY_SECTIONS = new Set([
  'this_week',
  'last_three_months',
  'gone_quiet',
  'never',
  'unknown',
])

/** Items remain in the order supplied by Core, including stable equal-name ties. */
export function ContactsTable({
  data,
  groups = [],
  mail,
  mailPending,
  mode,
  structure,
  sort,
  order,
  serverNow,
  returnHref,
  selectedIds = [],
  favouritePendingIds = [],
  onSelect,
  onQuickPeek,
  onToggleFavourite,
  onActivate,
  onSort,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
}: Props) {
  const t = useTranslations('crm.contactsV2.index')
  const mailWindow = useMailWindow(mailPending ? null : mail)
  const selecting = selectedIds.length > 0
  const listRef = useRef<HTMLDivElement>(null)
  const { widths, setWidth } = useColumnWidths(mode)
  const resizable = RESIZABLE_COLUMNS[mode]
  // A column the reader has not resized still has a width on screen, and a slider handle without
  // aria-valuenow tells a screen reader nothing. The rendered widths are measured and kept current.
  const [measured, setMeasured] = useState<ColumnWidths>({})
  useEffect(() => {
    const list = listRef.current
    if (!list || typeof ResizeObserver === 'undefined') return
    const cells = resizable
      .map((column) => [column, list.querySelector(`[data-col="${column}"]`)] as const)
      .filter((entry): entry is [ResizableColumn, HTMLElement] => entry[1] instanceof HTMLElement)
    if (!cells.length) return
    const read = () =>
      setMeasured((current) => {
        const next: ColumnWidths = { ...current }
        let changed = false
        for (const [column, cell] of cells) {
          const width = Math.round(cell.getBoundingClientRect().width)
          if (width > 0 && next[column] !== width) {
            next[column] = width
            changed = true
          }
        }
        return changed ? next : current
      })
    read()
    const observer = new ResizeObserver(read)
    for (const [, cell] of cells) observer.observe(cell)
    return () => observer.disconnect()
  }, [resizable])

  const widthStyle = Object.fromEntries(
    resizable
      .filter((column) => widths[column] !== undefined)
      .map((column) => [columnVariable(column), `${widths[column]}px`])
  ) as CSSProperties

  /** Dragging writes the CSS variable directly; the row list re-renders once, on release. */
  function startResize(column: ResizableColumn, event: PointerEvent<HTMLSpanElement>) {
    if (event.button !== 0) return
    event.preventDefault()
    const cell = event.currentTarget.parentElement
    const list = listRef.current
    if (!cell || !list) return
    const startX = event.clientX
    const startWidth = cell.getBoundingClientRect().width
    const handle = event.currentTarget
    handle.setPointerCapture(event.pointerId)
    handle.dataset.dragging = 'true'
    let latest = startWidth
    const move = (moveEvent: globalThis.PointerEvent) => {
      latest = clampWidth(startWidth + moveEvent.clientX - startX)
      list.style.setProperty(columnVariable(column), `${latest}px`)
    }
    const end = () => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', end)
      handle.removeEventListener('pointercancel', end)
      delete handle.dataset.dragging
      if (Math.abs(latest - startWidth) >= 1) setWidth(column, latest)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', end)
    handle.addEventListener('pointercancel', end)
  }

  function resizeByKey(column: ResizableColumn, event: KeyboardEvent<HTMLSpanElement>) {
    const cell = event.currentTarget.parentElement
    const current = widths[column] ?? cell?.getBoundingClientRect().width ?? 0
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      setWidth(column, current + (event.key === 'ArrowRight' ? 16 : -16))
    } else if (event.key === 'Enter' || event.key === 'Home') {
      event.preventDefault()
      setWidth(column, null)
    }
  }

  const resizer = (column: ResizableColumn, label: string) =>
    resizable.includes(column) ? (
      <span
        role="separator"
        aria-orientation="vertical"
        aria-label={t('resizeColumn', { column: label })}
        aria-valuemin={110}
        aria-valuemax={720}
        aria-valuenow={widths[column] ?? measured[column] ?? MIN_COLUMN_WIDTH}
        title={t('resizeColumn', { column: label })}
        tabIndex={0}
        className={styles.resizer}
        data-customised={widths[column] !== undefined}
        onPointerDown={(event) => startResize(column, event)}
        onDoubleClick={() => {
          listRef.current?.style.removeProperty(columnVariable(column))
          setWidth(column, null)
        }}
        onKeyDown={(event) => resizeByKey(column, event)}
      />
    ) : null

  const sectionLabel = (key: string, label: string) =>
    key === 'favourites'
      ? t('sections.favourites')
      : ACTIVITY_SECTIONS.has(key)
        ? t(`sections.${key}`)
        : label
  const sectionCount = (key: string) => {
    const count = groups.find((group) => group.key === key)?.count
    if (!count || count.relation === 'unknown' || count.value === null) return ''
    return count.relation === 'lower_bound' ? `${count.value}+` : String(count.value)
  }

  const head = (
    column: 'name' | 'email' | 'phone' | 'org' | 'last' | 'relationship' | 'work',
    target: ContactsSort | null,
    align: 'start' | 'end' = 'start'
  ) => {
    const active = target !== null && sort === target
    const label = t(`columns.${column}`)
    const key: ResizableColumn | null =
      column === 'relationship' ? 'flow' : column === 'last' ? null : column
    const dataCol =
      column === 'relationship'
        ? 'flow'
        : column === 'name' || column === 'last'
          ? undefined
          : column
    return (
      <div
        role="columnheader"
        data-col={dataCol}
        className={styles.headSlot}
        aria-sort={active ? (order === 'asc' ? 'ascending' : 'descending') : undefined}
      >
        {!target || !onSort ? (
          <span className={styles.headCell} data-align={align}>
            {label}
          </span>
        ) : (
          <span className={styles.headSort} data-align={align}>
            <TableSortButton
              align={align}
              sortDirection={active ? (order === 'asc' ? 'ascending' : 'descending') : 'none'}
              title={t('sortBy', { column: label })}
              onClick={() => onSort(target)}
            >
              {label}
            </TableSortButton>
          </span>
        )}
        {key ? resizer(key, label) : null}
      </div>
    )
  }

  let previous: string | null = null
  return (
    <>
      {/* Keep the mail window's line in place while the first rows have no mail figures. */}
      {mailWindow || mailPending ? (
        <p className={styles.tableWindow} aria-hidden={mailPending || undefined}>
          {mailWindow?.full ?? <br />}
        </p>
      ) : null}
      <ListLoadMore
        hasMore={hasMore}
        loading={loadingMore}
        onLoadMore={onLoadMore ?? (() => undefined)}
        label={t('loadingMore')}
      >
        <div
          role="table"
          aria-label={t('railMain')}
          aria-rowcount={data.count.relation === 'exact' ? data.count.value : undefined}
          ref={listRef}
          className={styles.list}
          data-columns={mode}
          data-selecting={selecting}
          style={widthStyle}
        >
          <div role="row" className={styles.head}>
            {head('name', sort === 'last_name' ? 'last_name' : 'name')}
            {mode === 'details' ? (
              <>
                {head('email', null)}
                {head('phone', null)}
                {head('org', 'company')}
              </>
            ) : (
              <>
                {head('relationship', 'volume')}
                {head('work', null)}
              </>
            )}
            {head('last', 'last_contact', 'end')}
          </div>
          <div role="rowgroup">
            {data.items.map((item) => {
              const key =
                structure === 'none'
                  ? 'all'
                  : (item.group_key ?? (structure === 'favourites' ? '#' : 'all'))
              const label = structure === 'none' ? t('sections.all') : (item.group_label ?? key)
              const startsSection = key !== previous
              previous = key
              return (
                <Fragment key={item.id}>
                  {startsSection ? (
                    <div role="row" className={styles.section}>
                      <span role="columnheader" aria-colspan={mode === 'details' ? 5 : 4}>
                        {key === 'favourites' ? (
                          <SaraIcon name="action.favourite" size="xs" decorative />
                        ) : null}{' '}
                        {sectionLabel(key, label)}{' '}
                        <span className={styles.sectionCount}>
                          {structure === 'none'
                            ? sectionCount('all') || ''
                            : key === 'favourites' || ACTIVITY_SECTIONS.has(key)
                              ? sectionCount(key)
                              : ''}
                        </span>
                      </span>
                    </div>
                  ) : null}
                  <ContactRow
                    item={item}
                    mode={mode}
                    serverNow={serverNow}
                    mailPending={mailPending}
                    href={`/contacts/${encodeURIComponent(item.id)}?return=${encodeURIComponent(returnHref)}`}
                    selected={selectedIds.includes(item.id)}
                    selecting={selecting}
                    favouritePending={favouritePendingIds.includes(item.id)}
                    onSelect={onSelect}
                    onQuickPeek={onQuickPeek}
                    onToggleFavourite={onToggleFavourite}
                    onActivate={onActivate}
                  />
                </Fragment>
              )
            })}
          </div>
        </div>
      </ListLoadMore>
    </>
  )
}
