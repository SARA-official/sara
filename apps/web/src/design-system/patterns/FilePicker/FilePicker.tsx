'use client'

/**
 * The canonical file picker (DAM files and upload). Presentational and data-agnostic: it shows the
 * items it gets, reports what the user did and never fetches. Search, type filter, sections and
 * paging are the consumer's (server side); the pattern does not filter or sort.
 *
 * - `layer`: a second layer inside a drawer (back arrow header, title, no close X).
 * - `column`: no header, for the full width right column.
 * - Rows: 52 px (56 px on touch), 32 px type tile, one line title, meta from `formatMeta`, a themed
 *   check box. Rows are `role="checkbox"` with `aria-checked`; arrow keys move between them.
 * - Large lists are windowed (fixed heights), so 5,000 rows render about twenty nodes.
 * - Infinite scroll: `onLoadMore` fires 160 px before the end while `hasMore` and not `loading`.
 *   Loading shows skeleton rows, never text. No page numbers.
 * - Upload: a drop row (click or drop). The consumer returns the new item(s); they appear selected
 *   at the top (`labels.uploaded` section) and `onToggle` is called for them once.
 * All text arrives as props.
 */

import * as React from 'react'

import { SaraIcon } from '../../icons'
import { Button } from '../../primitives/Button'
import { Badge } from '../../primitives/Badge'
import { SearchField } from '../../primitives/SearchField'
import { SegmentedControl } from '../../primitives/SegmentedControl'
import { Skeleton } from '../../primitives/Skeleton'
import { cn } from '../../utilities/cn'
import { StateNotice } from '../StateNotice'
import styles from './FilePicker.module.css'
import { computeWindow, useMeasuredSize } from './useWindowedList'
import type { WindowedEntry } from './useWindowedList'

export type FilePickerLayout = 'layer' | 'column'

export interface FilePickerItem {
  id: string
  /** Readable title, never an internal id. */
  title: string
  /** File extension without the dot, shown in the type tile. */
  ext: string
  /** Optional coarse type for the consumer's own filter. */
  type?: string
  sizeBytes: number
  createdAt: string | number | Date
  thumbnailUrl?: string
  /** Linked to the contact or company (shows the `contactRelated` badge when that label is set). */
  contactRelated?: boolean
}

export interface FilePickerSection {
  id: string
  label: string
  items: readonly FilePickerItem[]
}

export interface FilePickerFilter {
  value: string
  label: string
}

export interface FilePickerLabels {
  /** Layer header title. */
  title?: string
  /** Accessible name of the back arrow (layer). */
  back?: string
  /** Accessible name of the clear button in the search field. */
  clearSearch: string
  /** Accessible name of the filter chips. */
  filters?: string
  /** Accessible name of the file list. */
  list: string
  /** "Datei hochladen oder hierher ziehen". */
  upload: string
  /** Section title of freshly uploaded files. */
  uploaded: string
  /** Badge on rows that belong to the contact (optional). */
  contactRelated?: string
  done: string
  /** Tray line while nothing is selected, for example "Nichts ausgewählt, Limit 25 MB pro Mail". */
  trayEmpty: string
  /** Tray line, for example "2 ausgewählt, 3,2 MB von 25 MB". */
  tray: (count: number, totalBytes: number, maxTotalBytes: number | undefined) => string
  /** Shown when there are no items and no query. */
  empty: string
  /** Shown when a query or filter matches nothing. */
  filteredEmpty: string
}

export interface FilePickerProps {
  /** Flat list. Ignored when `sections` is given. */
  items?: readonly FilePickerItem[]
  /** Already sectioned data. */
  sections?: readonly FilePickerSection[]
  selectedIds: readonly string[]
  onToggle: (id: string) => void
  query: string
  onQueryChange: (query: string) => void
  /** For example "4.519 Dateien durchsuchen". */
  placeholder: string
  filters?: readonly FilePickerFilter[]
  filter?: string
  onFilterChange?: (value: string) => void
  onLoadMore?: () => void
  hasMore?: boolean
  loading?: boolean
  /** Skeleton rows while loading. Default 6. */
  skeletonRows?: number
  /** Resolves with the new item(s). They are shown selected at the top. */
  onUpload?: (files: File[]) => Promise<FilePickerItem | readonly FilePickerItem[] | void>
  /** Native picker filter; dropped files still need consumer-side validation. */
  accept?: string
  /** Whether the native picker may select multiple files. Defaults to true. */
  multiple?: boolean
  /** Disable completion while the consumer has no usable selection. Defaults to false. */
  doneDisabled?: boolean
  /** Show the existing button loading state while completion runs. Defaults to false. */
  doneLoading?: boolean
  maxTotalBytes?: number
  /** Total of the selection when some selected files are not loaded in the list. */
  selectedTotalBytes?: number
  onDone: () => void
  layout?: FilePickerLayout
  onBack?: () => void
  /** "TYPE, size, age". */
  formatMeta: (item: FilePickerItem) => string
  labels: FilePickerLabels
  className?: string
  'data-testid'?: string
}

type Entry =
  | (WindowedEntry & { kind: 'header'; key: string; label: string })
  | (WindowedEntry & { kind: 'item'; key: string; item: FilePickerItem })

const LOAD_THRESHOLD = 160
const FALLBACK_ROW = 52
const FALLBACK_HEADER = 32
const FALLBACK_VIEWPORT = 600

function toList(value: FilePickerItem | readonly FilePickerItem[] | void): FilePickerItem[] {
  if (!value) return []
  return Array.isArray(value) ? [...value] : [value as FilePickerItem]
}

export function FilePicker({
  className,
  filter,
  filters,
  formatMeta,
  hasMore = false,
  items,
  labels,
  layout = 'layer',
  loading = false,
  maxTotalBytes,
  onBack,
  onDone,
  onFilterChange,
  onLoadMore,
  onQueryChange,
  onToggle,
  onUpload,
  accept,
  multiple = true,
  doneDisabled = false,
  doneLoading = false,
  placeholder,
  query,
  sections,
  selectedIds,
  selectedTotalBytes,
  skeletonRows = 6,
  'data-testid': testId,
}: FilePickerProps) {
  const scrollRef = React.useRef<HTMLDivElement>(null)
  const rowProbeRef = React.useRef<HTMLDivElement>(null)
  const headerProbeRef = React.useRef<HTMLDivElement>(null)
  const fileInputRef = React.useRef<HTMLInputElement>(null)
  const focusPending = React.useRef(false)
  const loadRequestedFor = React.useRef(-1)

  const [scrollTop, setScrollTop] = React.useState(0)
  const [viewport, setViewport] = React.useState(FALLBACK_VIEWPORT)
  const [uploaded, setUploaded] = React.useState<FilePickerItem[]>([])
  const [uploading, setUploading] = React.useState(false)
  const [dragOver, setDragOver] = React.useState(false)
  const [activeKey, setActiveKey] = React.useState<string | null>(null)

  const rowHeight = useMeasuredSize(rowProbeRef, 'height', FALLBACK_ROW)
  const headerHeight = useMeasuredSize(headerProbeRef, 'height', FALLBACK_HEADER)

  const selected = React.useMemo(() => new Set(selectedIds), [selectedIds])

  const entries = React.useMemo<Entry[]>(() => {
    const out: Entry[] = []
    const seenUploaded = new Set(uploaded.map((item) => item.id))
    if (uploaded.length > 0) {
      out.push({ kind: 'header', key: 'h:__uploaded', label: labels.uploaded })
      for (const item of uploaded) out.push({ kind: 'item', key: `__uploaded:${item.id}`, item })
    }
    const source: readonly FilePickerSection[] = sections ?? [
      { id: '__flat', label: '', items: items ?? [] },
    ]
    for (const section of source) {
      const rows = section.items.filter((item) => !seenUploaded.has(item.id))
      if (rows.length === 0) continue
      if (section.label) out.push({ kind: 'header', key: `h:${section.id}`, label: section.label })
      for (const item of rows) out.push({ kind: 'item', key: `${section.id}:${item.id}`, item })
    }
    return out
  }, [items, sections, uploaded, labels.uploaded])

  const itemKeys = React.useMemo(
    () => entries.filter((entry) => entry.kind === 'item').map((entry) => entry.key),
    [entries]
  )
  const tabKey = activeKey && itemKeys.includes(activeKey) ? activeKey : (itemKeys[0] ?? null)

  const windowed = React.useMemo(
    () =>
      computeWindow({
        entries,
        headerHeight,
        itemHeight: rowHeight,
        scrollTop,
        viewportHeight: viewport,
      }),
    [entries, headerHeight, rowHeight, scrollTop, viewport]
  )

  // Viewport height.
  React.useLayoutEffect(() => {
    const node = scrollRef.current
    if (!node) return
    const read = () => {
      if (node.clientHeight > 0) setViewport(node.clientHeight)
    }
    read()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(read)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  // Infinite scroll: ask for more 160 px before the end, once per list length.
  const maybeLoadMore = React.useCallback(
    (top: number) => {
      if (!onLoadMore || !hasMore || loading) return
      const node = scrollRef.current
      const height = node?.clientHeight ?? viewport
      if (top + height < windowed.total - LOAD_THRESHOLD) return
      if (loadRequestedFor.current === entries.length) return
      loadRequestedFor.current = entries.length
      onLoadMore()
    },
    [entries.length, hasMore, loading, onLoadMore, viewport, windowed.total]
  )

  React.useEffect(() => {
    if (!loading) maybeLoadMore(scrollRef.current?.scrollTop ?? 0)
  }, [loading, maybeLoadMore])

  React.useEffect(() => {
    // A new query or filter starts the list over.
    loadRequestedFor.current = -1
    scrollRef.current?.scrollTo?.({ top: 0 })
    setScrollTop(0)
  }, [query, filter])

  React.useEffect(() => {
    if (!focusPending.current || !tabKey) return
    focusPending.current = false
    scrollRef.current
      ?.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(tabKey)}"]`)
      ?.focus()
  }, [tabKey, windowed.start, windowed.end])

  function moveFocus(fromKey: string, delta: number | 'first' | 'last') {
    const at = itemKeys.indexOf(fromKey)
    const target =
      delta === 'first'
        ? 0
        : delta === 'last'
          ? itemKeys.length - 1
          : Math.min(itemKeys.length - 1, Math.max(0, at + delta))
    const key = itemKeys[target]
    if (!key) return
    const entryIndex = entries.findIndex((entry) => entry.key === key)
    const node = scrollRef.current
    if (node && entryIndex >= 0) {
      const top = windowed.tops[entryIndex]
      const bottom = windowed.tops[entryIndex + 1]
      if (top < node.scrollTop) node.scrollTop = top
      else if (bottom > node.scrollTop + node.clientHeight) node.scrollTop = bottom - node.clientHeight
    }
    focusPending.current = true
    setActiveKey(key)
  }

  async function handleFiles(files: File[]) {
    if (!onUpload || files.length === 0 || uploading) return
    setUploading(true)
    try {
      const created = toList(await onUpload(files))
      if (created.length > 0) {
        setUploaded((current) => [
          ...created,
          ...current.filter((old) => !created.some((item) => item.id === old.id)),
        ])
        for (const item of created) if (!selected.has(item.id)) onToggle(item.id)
        if (scrollRef.current) scrollRef.current.scrollTop = 0
      }
    } finally {
      setUploading(false)
    }
  }

  const known = React.useMemo(() => {
    const map = new Map<string, FilePickerItem>()
    for (const entry of entries) if (entry.kind === 'item') map.set(entry.item.id, entry.item)
    return map
  }, [entries])
  const totalBytes =
    selectedTotalBytes ??
    selectedIds.reduce((sum, id) => sum + (known.get(id)?.sizeBytes ?? 0), 0)
  const overLimit = maxTotalBytes !== undefined && totalBytes > maxTotalBytes
  const trayText =
    selectedIds.length === 0
      ? labels.trayEmpty
      : labels.tray(selectedIds.length, totalBytes, maxTotalBytes)
  const meterPercent =
    maxTotalBytes && maxTotalBytes > 0 ? Math.min(100, (totalBytes / maxTotalBytes) * 100) : 0

  const showEmpty = !loading && entries.length === 0
  const visible = entries.slice(windowed.start, windowed.end)

  return (
    <div
      className={cn(styles.root, className)}
      data-layout={layout}
      data-testid={testId}
    >
      {layout === 'layer' ? (
        <div className={styles.header}>
          <Button
            iconOnly
            icon="navigation.chevronLeft"
            variant="ghost"
            size="sm"
            aria-label={labels.back ?? ''}
            onClick={onBack}
          />
          <h2 className={styles.title}>{labels.title}</h2>
        </div>
      ) : null}

      <div className={styles.top}>
        <SearchField
          value={query}
          onChange={onQueryChange}
          placeholder={placeholder}
          clearLabel={labels.clearSearch}
        />
        {filters && filters.length > 0 && onFilterChange ? (
          <div className={styles.filters}>
            <SegmentedControl
              label={labels.filters ?? ''}
              options={filters.map((entry) => ({ value: entry.value, label: entry.label }))}
              value={filter ?? filters[0].value}
              onValueChange={onFilterChange}
              size="sm"
            />
          </div>
        ) : null}
        {onUpload ? (
          <>
            <button
              type="button"
              className={styles.upload}
              data-over={dragOver || undefined}
              disabled={uploading}
              aria-busy={uploading || undefined}
              onClick={() => fileInputRef.current?.click()}
              onDragOver={(event) => {
                event.preventDefault()
                setDragOver(true)
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(event) => {
                event.preventDefault()
                setDragOver(false)
                void handleFiles(Array.from(event.dataTransfer.files))
              }}
            >
              <SaraIcon decorative name="action.upload" size="sm" />
              <span className={styles.uploadText}>{labels.upload}</span>
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept={accept}
              multiple={multiple}
              hidden
              tabIndex={-1}
              onChange={(event) => {
                const files = Array.from(event.target.files ?? [])
                event.target.value = ''
                void handleFiles(files)
              }}
            />
          </>
        ) : null}
      </div>

      <div
        ref={scrollRef}
        className={styles.scroll}
        role="group"
        aria-label={labels.list}
        aria-busy={loading || undefined}
        onScroll={(event) => {
          const top = event.currentTarget.scrollTop
          setScrollTop(top)
          maybeLoadMore(top)
        }}
      >
        <div ref={rowProbeRef} className={cn(styles.probe, styles.rowSize)} aria-hidden="true" />
        <div ref={headerProbeRef} className={cn(styles.probe, styles.headerSize)} aria-hidden="true" />

        {uploading ? (
          <div className={styles.skeletonRow} aria-hidden="true">
            <Skeleton className={styles.skeletonTile} />
            <Skeleton className={styles.skeletonLine} />
          </div>
        ) : null}

        {showEmpty ? (
          <StateNotice
            kind={query || (filter && filters && filter !== filters[0]?.value) ? 'filteredEmpty' : 'empty'}
            message={query || (filter && filters && filter !== filters[0]?.value) ? labels.filteredEmpty : labels.empty}
          />
        ) : (
          <div className={styles.inner} style={{ blockSize: windowed.total }}>
            {visible.map((entry, offset) => {
              const index = windowed.start + offset
              const top = windowed.tops[index]
              if (entry.kind === 'header') {
                return (
                  <div
                    key={entry.key}
                    className={styles.sectionHeader}
                    role="presentation"
                    style={{ insetBlockStart: top }}
                  >
                    {entry.label}
                  </div>
                )
              }
              const { item } = entry
              const checked = selected.has(item.id)
              return (
                <button
                  key={entry.key}
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  data-row-key={entry.key}
                  className={styles.row}
                  style={{ insetBlockStart: top }}
                  tabIndex={entry.key === tabKey ? 0 : -1}
                  onFocus={() => setActiveKey(entry.key)}
                  onClick={() => onToggle(item.id)}
                  onKeyDown={(event) => {
                    const map: Record<string, number | 'first' | 'last'> = {
                      ArrowDown: 1,
                      ArrowUp: -1,
                      PageDown: 8,
                      PageUp: -8,
                      Home: 'first',
                      End: 'last',
                    }
                    if (event.key in map) {
                      event.preventDefault()
                      moveFocus(entry.key, map[event.key])
                    }
                  }}
                >
                  <span className={styles.tile} aria-hidden="true">
                    {item.thumbnailUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img className={styles.thumb} src={item.thumbnailUrl} alt="" loading="lazy" />
                    ) : (
                      item.ext.toUpperCase().slice(0, 4)
                    )}
                  </span>
                  <span className={styles.text}>
                    <span className={styles.name}>{item.title}</span>
                    <span className={styles.meta}>{formatMeta(item)}</span>
                  </span>
                  {item.contactRelated && labels.contactRelated ? (
                    <Badge size="xs" tone="info">
                      {labels.contactRelated}
                    </Badge>
                  ) : null}
                  <span className={styles.box} data-checked={checked || undefined} aria-hidden="true">
                    {checked ? <SaraIcon decorative name="action.approve" size="sm" /> : null}
                  </span>
                </button>
              )
            })}
          </div>
        )}

        {loading ? (
          <div aria-hidden="true">
            {Array.from({ length: skeletonRows }, (_, index) => (
              <div key={index} className={styles.skeletonRow}>
                <Skeleton className={styles.skeletonTile} />
                <Skeleton className={styles.skeletonLine} />
              </div>
            ))}
          </div>
        ) : null}
      </div>

      <div className={styles.tray}>
        <div className={styles.trayRow}>
          <span className={styles.trayText} data-over={overLimit || undefined}>
            {trayText}
          </span>
          <Button size="sm" variant="primary" disabled={doneDisabled} loading={doneLoading} onClick={onDone}>
            {labels.done}
          </Button>
        </div>
        {maxTotalBytes ? (
          <div
            className={styles.meter}
            role="meter"
            aria-label={trayText}
            aria-valuemin={0}
            aria-valuemax={maxTotalBytes}
            aria-valuenow={Math.min(totalBytes, maxTotalBytes)}
          >
            <i
              className={styles.meterFill}
              data-over={overLimit || undefined}
              style={{ inlineSize: `${meterPercent}%` }}
            />
          </div>
        ) : null}
      </div>
    </div>
  )
}
