'use client'

import { DamDeletedMailSources } from './DamDeletedMailSources'
import {
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
  type RefObject,
} from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import type { AssetFolder, AssetListItem } from '@/lib/api/assets'
import {
  ActionRow,
  ActionRowList,
  Button,
  Checkbox,
  EmptyState,
  FloatingAction,
  Input,
  SaraIcon,
  SearchField,
  Sheet,
  SheetContent,
  Skeleton,
  StateNotice,
  useToast,
  type IconName,
} from '@/design-system'
import { cn } from '@/lib/utils'
import { useOptionalShellNavigation } from '@/components/layout/ShellNavigationContext'
import { DamAssetImage } from './DamAssetImage'
import { damAssetIcon } from './damAssetIcon'
import { assetLifecycleKey } from './damAssetStatus'
import styles from './DamMobilePresentation.module.css'

type DateGroup = { key: string; label: string }
type MoveIntent =
  | { kind: 'single'; id: string; label: string }
  | { kind: 'selection'; ids: string[] }

function orderedMoveFolders(folders: AssetFolder[]) {
  const knownIds = new Set(folders.map((folder) => folder.id))
  const childrenByParent = new Map<string | null, AssetFolder[]>()
  for (const folder of folders) {
    const parentId =
      folder.parent_id && folder.parent_id !== folder.id && knownIds.has(folder.parent_id)
        ? folder.parent_id
        : null
    const siblings = childrenByParent.get(parentId) ?? []
    siblings.push(folder)
    childrenByParent.set(parentId, siblings)
  }

  const ordered: Array<{ folder: AssetFolder; depth: number }> = []
  const seen = new Set<string>()
  const visit = (folder: AssetFolder, depth: number) => {
    if (seen.has(folder.id)) return
    seen.add(folder.id)
    ordered.push({ folder, depth })
    for (const child of childrenByParent.get(folder.id) ?? []) visit(child, depth + 1)
  }
  for (const root of childrenByParent.get(null) ?? []) visit(root, 0)
  for (const folder of folders) visit(folder, 0)
  return ordered
}

type RowGesture = {
  id: string
  pointerId: number
  x: number
  y: number
  time: number
  lastX: number
  lastTime: number
  velocity: number
  base: number
  leading: number
  trailing: number
  axis: 'pending' | 'horizontal' | 'vertical'
}

const SWIPE_SLOP = 7
const SWIPE_FLICK_VELOCITY = 0.45 // pixels per millisecond

function swipeBounds(row: HTMLElement) {
  const actions = row.previousElementSibling
  return {
    leading:
      actions?.querySelector<HTMLElement>('[data-swipe-leading]')?.getBoundingClientRect().width ??
      0,
    trailing:
      actions?.querySelector<HTMLElement>('[data-swipe-trailing]')?.getBoundingClientRect().width ??
      0,
  }
}

function resistedOffset(offset: number, leading: number, trailing: number) {
  if (offset > leading) return leading + 32 * Math.tanh((offset - leading) / 72)
  if (offset < -trailing) return -trailing + 32 * Math.tanh((offset + trailing) / 72)
  return offset
}

function settledOffset(start: RowGesture, delta: number, velocity: number) {
  if (start.base > 0) {
    return delta < -start.leading * 0.4 || velocity < -SWIPE_FLICK_VELOCITY ? 0 : start.leading
  }
  if (start.base < 0) {
    return delta > start.trailing * 0.4 || velocity > SWIPE_FLICK_VELOCITY ? 0 : -start.trailing
  }
  if (delta > start.leading * 0.4 || (delta > SWIPE_SLOP && velocity > SWIPE_FLICK_VELOCITY)) {
    return start.leading
  }
  if (delta < -start.trailing * 0.4 || (delta < -SWIPE_SLOP && velocity < -SWIPE_FLICK_VELOCITY)) {
    return -start.trailing
  }
  return 0
}

function getInlineExtension(filename: string, title: string): string {
  const extension = filename.match(/\.[^.]+$/)?.[0] ?? ''
  return extension && !title.toLowerCase().endsWith(extension.toLowerCase()) ? extension : ''
}

function formatMobileDate(
  value: string,
  locale: string,
  formatDate: (value: string) => string,
  getDateGroup: (value: string) => DateGroup
): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return formatDate(value)

  const dateGroup = getDateGroup(value)
  if (dateGroup.key === 'today') {
    return new Intl.DateTimeFormat(locale, {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(date)
  }
  if (dateGroup.key === 'yesterday') return dateGroup.label
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(date)
}

export function groupContiguousAssetDates(
  assets: AssetListItem[],
  groupDateField: 'created_at' | 'updated_at' | null,
  getDateGroup: (value: string) => DateGroup
): Array<{ key: string | null; label: string; assets: AssetListItem[] }> {
  const sections: Array<{ key: string | null; label: string; assets: AssetListItem[] }> = []
  for (const asset of assets) {
    const group = groupDateField ? getDateGroup(asset[groupDateField]) : null
    const lastSection = sections[sections.length - 1]
    if (lastSection?.key === (group?.key ?? null)) {
      lastSection.assets.push(asset)
    } else {
      sections.push({ key: group?.key ?? null, label: group?.label ?? '', assets: [asset] })
    }
  }
  return sections
}

type DamMobilePresentationProps = {
  title: string
  summary: string
  searchLabel: string
  searchPlaceholder: string
  viewLabel: string
  listLabel: string
  gridLabel: string
  selectLabel: string
  sortLabel: string
  uploadLabel: string
  cancelSelectionLabel: string
  selectedCountLabel: (count: number) => string
  locale: string
  search: string
  onSearchChange: (value: string) => void
  viewMode: 'list' | 'grid'
  onViewModeChange: (mode: 'list' | 'grid') => void
  filterControls: ReactNode
  onSelectLoaded: () => void
  onClearSelection: () => void
  onSortUpdated: () => void
  onUpload: (files: File[]) => void
  uploadTarget?: string
  assets: AssetListItem[]
  folders: AssetFolder[]
  foldersLoaded?: boolean
  selectedAssetId: string | null
  selectedAssetIds: ReadonlySet<string>
  assetTitle: (asset: AssetListItem) => string
  selectAssetLabel: (asset: AssetListItem) => string
  typeLabelForAsset: (asset: AssetListItem) => string
  formatBytes: (value: number | string | null) => string
  formatDate: (value: string) => string
  getDateGroup: (value: string) => DateGroup
  groupDateField: 'created_at' | 'updated_at' | null
  loadMoreRef: RefObject<HTMLDivElement | null>
  onPrefetchAsset: (assetId: string) => void
  onOpenAsset: (id: string) => void
  onQuickLook: (id: string) => void
  onDownloadAsset: (id: string) => void
  onMoveAsset: (id: string, folderId: string) => Promise<boolean> | boolean | void
  onMoveSelected: (ids: string[], folderId: string) => Promise<string[]> | string[] | void
  onCreateAndMove: (
    name: string,
    intent: MoveIntent
  ) => Promise<{ folderId: string; failedIds: string[] } | null>
  onDeleteAsset: (id: string, label: string) => void
  onDeleteSelected: (ids: string[]) => void
  onToggleSelection: (id: string, selected: boolean) => void
  isLoading: boolean
  isListSettled: boolean
  listError: string | null
  loadingLabel: string
  emptyLabel: string
  emptyDescription: string
  retryLabel: string
  onRetry: () => void
  hasMore: boolean
  isLoadingMore: boolean
  loadMoreLabel: string
  noMoreFilesLabel: string
  onLoadMore: () => void
}

export function DamMobilePresentation({
  title,
  summary,
  searchLabel,
  searchPlaceholder,
  selectAssetLabel,
  viewLabel,
  listLabel,
  gridLabel,
  selectLabel,
  sortLabel,
  uploadLabel,
  cancelSelectionLabel,
  selectedCountLabel,
  locale,
  search,
  onSearchChange,
  viewMode,
  onViewModeChange,
  filterControls,
  onSelectLoaded,
  onClearSelection,
  onSortUpdated,
  onUpload,
  uploadTarget = '',
  assets,
  folders,
  foldersLoaded = true,
  selectedAssetId,
  selectedAssetIds,
  assetTitle,
  typeLabelForAsset,
  formatBytes,
  formatDate,
  getDateGroup,
  groupDateField,
  onOpenAsset,
  onQuickLook,
  onDownloadAsset,
  onMoveAsset,
  onMoveSelected,
  onCreateAndMove,
  onDeleteAsset,
  onDeleteSelected,
  onToggleSelection,
  isLoading,
  isListSettled,
  listError,
  loadingLabel,
  emptyLabel,
  emptyDescription,
  retryLabel,
  onRetry,
  hasMore,
  isLoadingMore,
  loadMoreLabel,
  noMoreFilesLabel,
  onLoadMore,
  loadMoreRef,
  onPrefetchAsset,
}: DamMobilePresentationProps) {
  const router = useRouter()
  const t = useTranslations('dam')
  const { toast } = useToast()
  const setDamMobileSelectionActive = useOptionalShellNavigation()?.setDamMobileSelectionActive
  const [selectionMode, setSelectionMode] = useState(false)
  const [addFilesOpen, setAddFilesOpen] = useState(false)
  const [selectedUploadFiles, setSelectedUploadFiles] = useState<File[] | null>(null)
  const photoPickerRef = useRef<HTMLInputElement>(null)
  const filePickerRef = useRef<HTMLInputElement>(null)
  const [searchFocused, setSearchFocused] = useState(false)
  const [recentSearches, setRecentSearches] = useState<string[]>([])
  const [swipe, setSwipe] = useState<{ id: string; dx: number } | null>(null)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [moveIntent, setMoveIntent] = useState<MoveIntent | null>(null)
  const [newMoveFolderName, setNewMoveFolderName] = useState<string | null>(null)
  const [createdMoveTarget, setCreatedMoveTarget] = useState<{ id: string; name: string } | null>(
    null
  )
  const [moveBusy, setMoveBusy] = useState(false)
  const moveBusyRef = useRef(false)
  const moveSessionRef = useRef(0)
  const [actionAssetId, setActionAssetId] = useState<string | null>(null)
  const actionAsset = assets.find((asset) => asset.id === actionAssetId) ?? null
  const gesture = useRef<RowGesture | null>(null)
  const suppressClickUntil = useRef(0)
  const presentationRef = useRef<HTMLElement>(null)
  const stickyHeaderRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const recentSearchesRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (addFilesOpen || !selectedUploadFiles) return
    setSelectedUploadFiles(null)
    onUpload(selectedUploadFiles)
  }, [addFilesOpen, onUpload, selectedUploadFiles])
  useEffect(() => {
    if (actionAssetId && !actionAsset) setActionAssetId(null)
  }, [actionAsset, actionAssetId])
  useEffect(() => {
    setDamMobileSelectionActive?.(selectionMode)
    return () => setDamMobileSelectionActive?.(false)
  }, [selectionMode, setDamMobileSelectionActive])
  useEffect(() => {
    const presentation = presentationRef.current
    const header = stickyHeaderRef.current
    if (!presentation || !header) return
    const updateHeight = () => {
      presentation.style.setProperty(
        '--dam-mobile-header-height',
        `${header.getBoundingClientRect().height}px`
      )
    }
    updateHeight()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(updateHeight)
    observer.observe(header)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (!swipe) return
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      const frame = target.closest<HTMLElement>('[data-swipe-frame]')
      if (frame?.dataset.swipeFrame === swipe.id) return
      if (frame) suppressClickUntil.current = Date.now() + 350
      setSwipe(null)
    }
    document.addEventListener('pointerdown', closeOnOutsidePointer)
    return () => document.removeEventListener('pointerdown', closeOnOutsidePointer)
  }, [swipe])
  const dateSections = groupContiguousAssetDates(assets, groupDateField, getDateGroup)
  const selectedLoadedIds = assets
    .filter((asset) => selectedAssetIds.has(asset.id))
    .map((asset) => asset.id)
  const moveIds = moveIntent
    ? moveIntent.kind === 'single'
      ? [moveIntent.id]
      : moveIntent.ids
    : []
  const outsideListCount = moveIds.filter((id) => !assets.some((asset) => asset.id === id)).length
  const isCurrentMoveDestination = (destinationId: string) =>
    moveIds.length > 0 &&
    moveIds.every((id) => {
      const current = assets.find((asset) => asset.id === id)
      return (
        current?.folders.length === (destinationId ? 1 : 0) &&
        (!destinationId || current.folders[0]?.id === destinationId)
      )
    })
  const currentMark = <span className={styles.currentFolder}>{t('mobile.currentFolder')}</span>
  const openMoveSheet = (intent: MoveIntent) => {
    moveSessionRef.current += 1
    moveBusyRef.current = false
    setMoveBusy(false)
    setNewMoveFolderName(null)
    setCreatedMoveTarget(null)
    setMoveIntent(intent)
  }
  const closeMoveSheet = () => {
    moveSessionRef.current += 1
    moveBusyRef.current = false
    setMoveBusy(false)
    setMoveIntent(null)
    setNewMoveFolderName(null)
    setCreatedMoveTarget(null)
  }
  const chooseMoveDestination = async (destinationId: string) => {
    if (!moveIntent || moveBusyRef.current) return
    const session = moveSessionRef.current
    if (destinationId !== createdMoveTarget?.id) setCreatedMoveTarget(null)
    moveBusyRef.current = true
    setMoveBusy(true)
    try {
      if (moveIntent.kind === 'single') {
        const moved = await onMoveAsset(moveIntent.id, destinationId)
        if (session !== moveSessionRef.current) return
        if (moved !== false) closeMoveSheet()
      } else {
        const failedIds = await onMoveSelected(moveIntent.ids, destinationId)
        if (session !== moveSessionRef.current) return
        if (!failedIds?.length) closeMoveSheet()
        else setMoveIntent({ kind: 'selection', ids: failedIds })
      }
    } finally {
      if (session === moveSessionRef.current) {
        moveBusyRef.current = false
        setMoveBusy(false)
      }
    }
  }
  const createAndMove = async () => {
    if (!moveIntent || !newMoveFolderName?.trim() || moveBusyRef.current) return
    const session = moveSessionRef.current
    const name = newMoveFolderName.trim()
    moveBusyRef.current = true
    setMoveBusy(true)
    try {
      const result = await onCreateAndMove(name, moveIntent)
      if (session !== moveSessionRef.current) return
      if (!result) return
      setNewMoveFolderName(null)
      if (result.failedIds.length === 0) closeMoveSheet()
      else {
        setCreatedMoveTarget({ id: result.folderId, name })
        if (moveIntent.kind === 'selection') {
          setMoveIntent({ kind: 'selection', ids: result.failedIds })
        }
      }
    } finally {
      if (session === moveSessionRef.current) {
        moveBusyRef.current = false
        setMoveBusy(false)
      }
    }
  }
  const searchMode = searchFocused || search.length > 0
  const showRecentSearches = searchFocused && search.length === 0 && !selectionMode
  const cancelSearch = () => {
    onSearchChange('')
    setSearchFocused(false)
    searchInputRef.current?.blur()
  }
  const addSelectedFiles = (files: FileList | null) => {
    if (!files?.length) return
    setSelectedUploadFiles(Array.from(files))
    setAddFilesOpen(false)
  }
  return (
    <section
      ref={presentationRef}
      className={cn(styles.presentation, selectionMode && styles.selectionActive)}
      aria-label={title}
    >
      <div ref={stickyHeaderRef} className={styles.stickyHeader}>
        <div className={styles.heading}>
          {selectionMode ? (
            <>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  onClearSelection()
                  setSelectionMode(false)
                }}
              >
                {cancelSelectionLabel}
              </Button>
              <span className={styles.selectionCount}>
                {selectedAssetIds.size > 0
                  ? selectedCountLabel(selectedAssetIds.size)
                  : selectLabel}
                {selectedAssetIds.size > selectedLoadedIds.length ? (
                  <small>
                    {t('mobile.selectedLoaded', {
                      loaded: selectedLoadedIds.length,
                      outside: selectedAssetIds.size - selectedLoadedIds.length,
                    })}
                  </small>
                ) : null}
              </span>
              <Button variant="ghost" size="sm" onClick={onSelectLoaded}>
                {t('mobile.selectLoaded')}
              </Button>
            </>
          ) : (
            <>
              <h1>{title}</h1>
              <span className={styles.summary}>{summary}</span>
              <Button
                variant="ghost"
                size="lg"
                iconOnly
                icon="field.checkbox"
                aria-label={selectLabel}
                onClick={() => setSelectionMode(true)}
              />
              <Button
                variant="ghost"
                size="lg"
                iconOnly
                icon="navigation.notifications"
                aria-label={t('mobile.notifications')}
                onClick={() => router.push('/notifications')}
              />
            </>
          )}
        </div>
        <div className={styles.tools}>
          <SearchField
            id="dam-search-mobile-presentation"
            ref={searchInputRef}
            aria-label={searchLabel}
            placeholder={searchPlaceholder}
            clearLabel={t('search.clear')}
            value={search}
            onChange={onSearchChange}
            onFocus={() => setSearchFocused(true)}
            onBlur={(event) => {
              if (!recentSearchesRef.current?.contains(event.relatedTarget as Node | null)) {
                setSearchFocused(false)
              }
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') cancelSearch()
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                const term = search.trim()
                if (!term) return
                event.preventDefault()
                setRecentSearches((current) => [term, ...current.filter((entry) => entry !== term)])
                searchInputRef.current?.blur()
              }
            }}
          />
          {searchMode ? (
            <Button
              variant="ghost"
              size="sm"
              onPointerDown={(event) => event.preventDefault()}
              onClick={cancelSearch}
            >
              {cancelSelectionLabel}
            </Button>
          ) : (
            <>
              <div className={styles.viewToggle} role="group" aria-label={viewLabel}>
                <Button
                  variant="neutral"
                  size="md"
                  iconOnly
                  icon={viewMode === 'list' ? 'navigation.overview' : 'navigation.list'}
                  aria-label={viewMode === 'list' ? gridLabel : listLabel}
                  aria-pressed={viewMode === 'grid'}
                  onClick={() => onViewModeChange(viewMode === 'list' ? 'grid' : 'list')}
                />
              </div>
              <Button
                variant="neutral"
                size="md"
                iconOnly
                icon="action.sortOrder"
                aria-label={sortLabel}
                onClick={onSortUpdated}
              />
              {filterControls}
            </>
          )}
        </div>
        {!searchMode && !selectionMode ? (
          <nav className={styles.scopes} aria-label={t('desktop.scopes')}>
            <Button
              variant="neutral"
              size="sm"
              shape="pill"
              leadingIcon="action.structureGrouped"
              aria-current="page"
            >
              {t('view.allFiles')}
              {isListSettled || assets.length > 0 ? (
                <span className={styles.scopeCount}>
                  {' '}
                  {assets.length}
                  {hasMore ? '+' : ''}
                </span>
              ) : null}
            </Button>
            {(
              [
                ['status.pending', 'desktop.recentlyOpened'],
                ['action.favourite', 'desktop.starred'],
                ['action.archive', 'desktop.unfiled'],
              ] as const
            ).map(([icon, label]) => (
              <Button
                key={label}
                variant="neutral"
                size="sm"
                shape="pill"
                leadingIcon={icon}
                disabled
                title={t('desktop.scopeUnavailable')}
              >
                {t(label)}
              </Button>
            ))}
          </nav>
        ) : null}
      </div>

      <div className={cn(styles.files, viewMode === 'grid' && !showRecentSearches && styles.grid)}>
        {showRecentSearches ? (
          <div
            ref={recentSearchesRef}
            onBlur={(event) => {
              if (
                !event.currentTarget.contains(event.relatedTarget as Node | null) &&
                event.relatedTarget !== searchInputRef.current
              ) {
                setSearchFocused(false)
              }
            }}
          >
            {recentSearches.length > 0 ? (
              <>
                <p className={styles.recentSearchesHeading}>{t('search.recent')}</p>
                <ActionRowList>
                  {recentSearches.map((term) => (
                    <ActionRow
                      key={term}
                      icon="status.pending"
                      label={term}
                      trailing={<SaraIcon name="action.fillIn" size="sm" decorative />}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => onSearchChange(term)}
                    />
                  ))}
                </ActionRowList>
              </>
            ) : null}
            <p className={styles.recentSearchesHint}>{t('search.hint')}</p>
          </div>
        ) : isLoading ? (
          <div role="status">
            <span className="sr-only">{loadingLabel}</span>
            {Array.from({ length: 7 }, (_, index) => (
              <div key={index} className={styles.loadingRow} aria-hidden="true">
                <Skeleton className={styles.loadingTile} />
                <span className={styles.loadingText}>
                  <Skeleton size="xs" className={styles.loadingTitle} />
                  <Skeleton size="xs" className={styles.loadingMeta} />
                </span>
              </div>
            ))}
          </div>
        ) : listError && assets.length === 0 ? (
          <div className={styles.listMessage}>
            <StateNotice
              kind="error"
              message={listError}
              action={{ label: retryLabel, onAction: onRetry }}
            />
          </div>
        ) : assets.length === 0 ? (
          <div className={styles.listMessage}>
            <EmptyState
              state="empty"
              presentation="first-use"
              icon="entity.files"
              title={emptyLabel}
              description={emptyDescription}
            />
          </div>
        ) : (
          dateSections.map((section, sectionIndex) => (
            <div
              className={styles.dateSection}
              key={`${section.key ?? 'ungrouped'}-${sectionIndex}`}
            >
              {section.key ? (
                <div className={styles.dateGroup}>
                  <span>{section.label}</span>
                  <span>
                    {section.assets.length}
                    {hasMore ? ` ${t('mobile.loaded')}` : ''}
                  </span>
                </div>
              ) : null}
              {section.assets.map((asset) => {
                const title = assetTitle(asset)
                const extension = getInlineExtension(asset.original_filename, title)
                return (
                  <div className={styles.fileGroup} key={asset.id}>
                    <div className={styles.swipeFrame} data-swipe-frame={asset.id}>
                      {!selectionMode && viewMode === 'list' ? (
                        <div className={styles.swipeActions}>
                          <div data-swipe-leading className={styles.swipeLeading}>
                            <SwipeAction
                              icon="action.favourite"
                              tone="star"
                              label={t('mobile.star')}
                              disabled
                              title={t('mobile.starUnavailable')}
                            />
                          </div>
                          <div data-swipe-trailing className={styles.swipeTrailing}>
                            <SwipeAction
                              icon="action.moveToFolder"
                              label={t('mobile.move')}
                              onClick={() => {
                                openMoveSheet({
                                  kind: 'single',
                                  id: asset.id,
                                  label: assetTitle(asset),
                                })
                                setSwipe(null)
                              }}
                            />
                            <SwipeAction
                              icon="action.share"
                              tone="share"
                              label={t('mobile.share')}
                              disabled
                              title={t('mobile.shareUnavailable')}
                            />
                            <SwipeAction
                              icon="action.delete"
                              tone="delete"
                              label={t('mobile.delete')}
                              onClick={() => {
                                onDeleteAsset(asset.id, title)
                                setSwipe(null)
                              }}
                            />
                          </div>
                        </div>
                      ) : null}
                      <article
                        data-dam-row={asset.id}
                        className={cn(
                          styles.fileRow,
                          draggingId === asset.id && styles.fileRowDragging,
                          selectedAssetId === asset.id && styles.fileRowActive,
                          viewMode === 'grid' && styles.fileRowGrid
                        )}
                        style={
                          viewMode === 'list' && !selectionMode && swipe?.id === asset.id
                            ? { transform: `translateX(${swipe.dx}px)`, touchAction: 'pan-y' }
                            : { touchAction: 'pan-y' }
                        }
                        onClickCapture={(event) => {
                          if (Date.now() < suppressClickUntil.current) {
                            event.preventDefault()
                            event.stopPropagation()
                          } else if (swipe?.id === asset.id && swipe.dx !== 0) {
                            setSwipe(null)
                            event.preventDefault()
                            event.stopPropagation()
                          }
                        }}
                        onPointerDown={(event) => {
                          if (event.pointerType !== 'touch' || selectionMode || viewMode !== 'list')
                            return
                          const bounds = swipeBounds(event.currentTarget)
                          if (!bounds.leading || !bounds.trailing) return
                          gesture.current = {
                            id: asset.id,
                            pointerId: event.pointerId,
                            x: event.clientX,
                            y: event.clientY,
                            time: event.timeStamp,
                            lastX: event.clientX,
                            lastTime: event.timeStamp,
                            velocity: 0,
                            base: swipe?.id === asset.id ? swipe.dx : 0,
                            ...bounds,
                            axis: 'pending',
                          }
                        }}
                        onPointerMove={(event) => {
                          const start = gesture.current
                          if (
                            !start ||
                            start.pointerId !== event.pointerId ||
                            start.id !== asset.id
                          )
                            return
                          const dx = event.clientX - start.x
                          const dy = event.clientY - start.y
                          if (start.axis === 'pending') {
                            if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_SLOP) return
                            start.axis =
                              Math.abs(dx) > Math.abs(dy) * 1.2 ? 'horizontal' : 'vertical'
                            if (start.axis === 'vertical') return
                            event.currentTarget.setPointerCapture(event.pointerId)
                            setDraggingId(asset.id)
                            suppressClickUntil.current = Date.now() + 350
                          }
                          if (start.axis !== 'horizontal') return
                          const elapsed = event.timeStamp - start.lastTime
                          if (elapsed > 0 && event.clientX !== start.lastX) {
                            start.velocity = (event.clientX - start.lastX) / elapsed
                            start.lastX = event.clientX
                            start.lastTime = event.timeStamp
                          }
                          setSwipe({
                            id: asset.id,
                            dx: resistedOffset(start.base + dx, start.leading, start.trailing),
                          })
                        }}
                        onPointerUp={(event) => {
                          const start = gesture.current
                          gesture.current = null
                          if (
                            !start ||
                            start.pointerId !== event.pointerId ||
                            start.id !== asset.id
                          )
                            return
                          if (start.axis !== 'horizontal') return
                          const dx = event.clientX - start.x
                          const elapsed = event.timeStamp - start.time
                          const velocity =
                            elapsed > 0 && elapsed < 180
                              ? dx / elapsed
                              : event.timeStamp - start.lastTime < 100
                                ? start.velocity
                                : 0
                          suppressClickUntil.current = Date.now() + 350
                          setDraggingId(null)
                          const offset = settledOffset(start, dx, velocity)
                          setSwipe(offset ? { id: asset.id, dx: offset } : null)
                        }}
                        onPointerCancel={() => {
                          const start = gesture.current
                          gesture.current = null
                          if (start?.id === asset.id && start.axis === 'horizontal') {
                            setDraggingId(null)
                            setSwipe(start.base ? { id: asset.id, dx: start.base } : null)
                          }
                        }}
                        onClick={(event) => {
                          const target = event.target
                          if (
                            !(target instanceof HTMLElement) ||
                            target.closest('button,[role="checkbox"],[role="menuitem"]')
                          ) {
                            return
                          }
                          onOpenAsset(asset.id)
                        }}
                        onMouseEnter={() => onPrefetchAsset(asset.id)}
                        onTouchStart={() => onPrefetchAsset(asset.id)}
                      >
                        {selectionMode && viewMode === 'list' ? (
                          <Checkbox
                            checked={selectedAssetIds.has(asset.id)}
                            onCheckedChange={(checked) =>
                              onToggleSelection(asset.id, checked === true)
                            }
                            aria-label={selectAssetLabel(asset)}
                          />
                        ) : null}
                        <button
                          type="button"
                          className={styles.fileOpen}
                          aria-label={assetTitle(asset)}
                          aria-current={selectedAssetId === asset.id ? 'true' : undefined}
                          onClick={() => onOpenAsset(asset.id)}
                          onKeyDown={(event) => {
                            if (event.key === ' ') {
                              event.preventDefault()
                              onQuickLook(asset.id)
                            }
                          }}
                        >
                          <DamAssetImage asset={asset} thumbnail className={styles.fileIcon}>
                            <SaraIcon name={damAssetIcon(asset)} size="toolbar" decorative />
                          </DamAssetImage>
                          <span className={styles.fileCopy}>
                            <span
                              className={styles.fileTitle}
                              title={`${title} · ${asset.original_filename}`}
                            >
                              <span className={styles.fileTitleText}>{title}</span>
                              {extension ? (
                                <span className={styles.fileExtension}>{extension}</span>
                              ) : null}
                            </span>
                            <DamDeletedMailSources sources={asset.deleted_mail_sources} />
                            <span className={styles.fileMeta}>
                              {viewMode === 'grid' ? (
                                <>
                                  <span>{formatBytes(asset.size_bytes)}</span>
                                  <span>
                                    {formatMobileDate(
                                      asset.updated_at,
                                      locale,
                                      formatDate,
                                      getDateGroup
                                    )}
                                  </span>
                                </>
                              ) : (
                                <span>{asset.folders?.[0]?.name ?? typeLabelForAsset(asset)}</span>
                              )}
                              {asset.status !== 'ready' ? (
                                <span
                                  className={
                                    asset.status === 'failed' ? styles.failed : styles.inProgress
                                  }
                                >
                                  {t(assetLifecycleKey(asset.status), { status: asset.status })}
                                </span>
                              ) : null}
                            </span>
                          </span>
                        </button>
                        <div className={styles.fileFacts}>
                          <span>
                            {formatMobileDate(asset.updated_at, locale, formatDate, getDateGroup)}
                          </span>
                          <span>{formatBytes(asset.size_bytes)}</span>
                        </div>
                        <div className={styles.rowActions}>
                          {selectionMode && viewMode === 'grid' ? (
                            <Checkbox
                              checked={selectedAssetIds.has(asset.id)}
                              onCheckedChange={(checked) =>
                                onToggleSelection(asset.id, checked === true)
                              }
                              aria-label={selectAssetLabel(asset)}
                            />
                          ) : null}
                          <Button
                            variant="ghost"
                            size="sm"
                            iconOnly
                            icon="action.more"
                            aria-label={`${t('actions.more')}: ${title}`}
                            onClick={(event) => {
                              event.stopPropagation()
                              setSwipe(null)
                              setActionAssetId(asset.id)
                            }}
                          />
                        </div>
                      </article>
                    </div>
                  </div>
                )
              })}
            </div>
          ))
        )}
        {!showRecentSearches &&
        !isLoading &&
        (isLoadingMore ||
          (listError && assets.length > 0) ||
          (isListSettled && assets.length > 0)) ? (
          <div className={styles.pagination} ref={loadMoreRef}>
            <Button
              variant={listError || hasMore ? 'neutral' : 'ghost'}
              size="sm"
              onClick={listError ? onRetry : onLoadMore}
              disabled={!listError && !hasMore}
              loading={isLoadingMore}
            >
              {listError ? retryLabel : hasMore ? loadMoreLabel : noMoreFilesLabel}
            </Button>
          </div>
        ) : null}
      </div>
      {selectionMode ? (
        <div
          className={styles.selectionBar}
          role="toolbar"
          aria-label={t('mobile.selectionActions')}
        >
          <Button
            layout="stacked"
            variant="ghost"
            leadingIcon="action.moveToFolder"
            disabledLook="dimmed"
            disabled={selectedAssetIds.size === 0}
            onClick={() => openMoveSheet({ kind: 'selection', ids: Array.from(selectedAssetIds) })}
          >
            {t('mobile.move')}
          </Button>
          {(
            [
              ['action.share', 'mobile.share', 'mobile.shareUnavailable'],
              ['action.download', 'mobile.download', 'mobile.downloadUnavailable'],
              ['action.favourite', 'mobile.star', 'mobile.starUnavailable'],
            ] as const
          ).map(([icon, label, unavailable]) => (
            // A tap says why the action is not there yet, so the button stays reachable.
            <Button
              key={label}
              layout="stacked"
              variant="ghost"
              leadingIcon={icon}
              aria-disabled="true"
              disabledLook="dimmed"
              disabled={selectedLoadedIds.length === 0}
              title={t(unavailable)}
              onClick={() => toast({ title: t(unavailable) })}
            >
              {t(label)}
            </Button>
          ))}
          <Button
            layout="stacked"
            variant="ghost"
            tone="alert"
            leadingIcon="action.delete"
            disabledLook="dimmed"
            disabled={selectedLoadedIds.length === 0}
            onClick={() => onDeleteSelected(selectedLoadedIds)}
          >
            {selectedAssetIds.size > selectedLoadedIds.length
              ? t('mobile.deleteLoaded')
              : t('mobile.delete')}
          </Button>
        </div>
      ) : !showRecentSearches ? (
        <FloatingAction
          icon="action.create"
          label={uploadLabel}
          onClick={() => setAddFilesOpen(true)}
        />
      ) : null}
      <Sheet open={addFilesOpen} onOpenChange={setAddFilesOpen}>
        <SheetContent
          mobileFit="content"
          side="bottom"
          size="lg"
          flush
          title={t('mobile.addFilesTitle')}
          description={uploadTarget}
          closeLabel={t('actions.cancel')}
        >
          <ActionRowList>
            <ActionRow
              icon="action.camera"
              iconFrame
              label={t('mobile.takePhoto')}
              description={t('mobile.cameraUnavailable')}
              disabled
            />
            <ActionRow
              icon="action.scan"
              iconFrame
              label={t('mobile.scanDocument')}
              description={t('mobile.scanUnavailable')}
              disabled
            />
            <ActionRow
              icon="entity.image"
              iconFrame
              label={t('mobile.photoLibrary')}
              description={t('mobile.photoLibraryHint')}
              onClick={() => photoPickerRef.current?.click()}
            />
            <ActionRow
              icon="entity.folderOpen"
              iconFrame
              label={t('mobile.browseFiles')}
              description={t('mobile.browseFilesHint')}
              onClick={() => filePickerRef.current?.click()}
            />
          </ActionRowList>
          <input
            ref={photoPickerRef}
            data-dam-upload-picker="photos"
            className="sr-only"
            type="file"
            accept="image/*,video/*"
            multiple
            tabIndex={-1}
            aria-hidden="true"
            onChange={(event) => {
              addSelectedFiles(event.target.files)
              event.target.value = ''
            }}
          />
          <input
            ref={filePickerRef}
            data-dam-upload-picker="files"
            className="sr-only"
            type="file"
            multiple
            tabIndex={-1}
            aria-hidden="true"
            onChange={(event) => {
              addSelectedFiles(event.target.files)
              event.target.value = ''
            }}
          />
        </SheetContent>
      </Sheet>
      <Sheet
        open={Boolean(actionAsset)}
        onOpenChange={(open) => {
          if (!open) setActionAssetId(null)
        }}
      >
        <SheetContent
          mobileFit="content"
          side="bottom"
          size="lg"
          flush
          title={t('table.actions')}
          description={actionAsset ? (
            <span className={styles.actionFile}>
              <span>{assetTitle(actionAsset)}</span>
              <span>{typeLabelForAsset(actionAsset)} · {formatBytes(actionAsset.size_bytes)}</span>
            </span>
          ) : undefined}
          closeLabel={t('actions.cancel')}
        >
          {actionAsset ? (
            <ActionRowList>
              <ActionRow
                icon="action.show"
                label={t('preview.title')}
                onClick={() => {
                  setActionAssetId(null)
                  onQuickLook(actionAsset.id)
                }}
              />
              <ActionRow
                icon="action.share"
                label={t('mobile.share')}
                description={t('mobile.shareUnavailableShort')}
                disabled
              />
              <ActionRow
                icon="entity.aiModel"
                label={t('desktop.askSARA')}
                description={t('mobile.askUnavailableShort')}
                disabled
              />
              <ActionRow
                icon="action.favourite"
                label={t('mobile.star')}
                description={t('mobile.starUnavailableShort')}
                disabled
              />
              <ActionRow
                icon="action.edit"
                label={t('mobile.editDisplayTitle')}
                description={t('mobile.editDisplayTitleInDetails')}
                onClick={() => {
                  setActionAssetId(null)
                  onOpenAsset(actionAsset.id)
                }}
              />
              <ActionRow
                icon="action.moveToFolder"
                label={t('mobile.move')}
                onClick={() => {
                  setActionAssetId(null)
                  openMoveSheet({
                    kind: 'single',
                    id: actionAsset.id,
                    label: assetTitle(actionAsset),
                  })
                }}
              />
              <ActionRow
                icon="action.download"
                label={t('mobile.download')}
                onClick={() => {
                  setActionAssetId(null)
                  onDownloadAsset(actionAsset.id)
                }}
              />
              <ActionRow
                icon="action.delete"
                tone="danger"
                label={t('mobile.delete')}
                onClick={() => {
                  setActionAssetId(null)
                  onDeleteAsset(actionAsset.id, assetTitle(actionAsset))
                }}
              />
            </ActionRowList>
          ) : null}
        </SheetContent>
      </Sheet>
      <Sheet
        open={Boolean(moveIntent)}
        onOpenChange={(open) => {
          if (!open) closeMoveSheet()
        }}
      >
        <SheetContent
          side="bottom"
          size="lg"
          flush
          title={
            moveIntent?.kind === 'selection'
              ? t('mobile.moveFiles', { count: moveIntent.ids.length })
              : t('mobile.moveFile')
          }
          description={
            moveIntent?.kind === 'single'
              ? <span className={styles.actionFile}>{moveIntent.label}</span>
              : t('mobile.chooseFolder')
          }
          closeLabel={t('actions.cancel')}
        >
          {outsideListCount > 0 ? (
            <p className={styles.moveHint}>
              {t('mobile.moveOutsideList', { count: outsideListCount })}
            </p>
          ) : null}
          <ActionRowList label={t('mobile.chooseFolder')}>
            {createdMoveTarget ? (
              <ActionRow
                icon="action.retry"
                label={t('mobile.retryCreatedMove', {
                  folder: createdMoveTarget.name,
                  count: moveIds.length,
                })}
                disabled={moveBusy}
                onClick={() => void chooseMoveDestination(createdMoveTarget.id)}
              />
            ) : null}
            <ActionRow
              icon="navigation.inbox"
              label={t('desktop.unfiled')}
              trailing={isCurrentMoveDestination('') ? currentMark : undefined}
              disabled={moveBusy || isCurrentMoveDestination('')}
              onClick={() => void chooseMoveDestination('')}
            />
            {orderedMoveFolders(folders).map(({ folder, depth }) => {
              const isCurrent = isCurrentMoveDestination(folder.id)
              return (
                <ActionRow
                  key={folder.id}
                  icon="entity.folder"
                  label={folder.name}
                  depth={depth}
                  trailing={isCurrent ? currentMark : undefined}
                  disabled={moveBusy || isCurrent}
                  onClick={() => void chooseMoveDestination(folder.id)}
                />
              )
            })}
            {!foldersLoaded ? (
              <div className={styles.foldersLoading}>
                <StateNotice kind="partial" message={t('mobile.foldersLoading')} />
              </div>
            ) : null}
            {newMoveFolderName === null ? (
              <ActionRow
                icon="action.newFolder"
                label={t('collections.newFolder')}
                disabled={moveBusy}
                onClick={() => setNewMoveFolderName('')}
              />
            ) : (
              <div className={styles.moveNewFolder}>
                <Input
                  autoFocus
                  aria-label={t('collections.name')}
                  value={newMoveFolderName}
                  disabled={moveBusy}
                  onChange={(event) => setNewMoveFolderName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      void createAndMove()
                    }
                    if (event.key === 'Escape') {
                      event.preventDefault()
                      setNewMoveFolderName(null)
                    }
                  }}
                  placeholder={t('collections.namePlaceholder')}
                />
                <Button
                  disabled={moveBusy || !newMoveFolderName.trim()}
                  onClick={() => void createAndMove()}
                >
                  {t('mobile.createAndMove')}
                </Button>
              </div>
            )}
          </ActionRowList>
        </SheetContent>
      </Sheet>
    </section>
  )
}

/** One coloured target behind a swiped row; its width is what the gesture opens. */
function SwipeAction({
  icon,
  label,
  tone,
  ...props
}: {
  icon: IconName
  label: string
  tone?: 'star' | 'share' | 'delete'
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button // design-guard-allow: coloured area behind a swiped row, its width is the swipe distance; no canonical control fills a row edge to edge
      type="button"
      {...props}
      className={styles.swipeAction}
      data-tone={tone}
    >
      <SaraIcon name={icon} size="lg" decorative />
      {label}
    </button>
  )
}
