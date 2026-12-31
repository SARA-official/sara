'use client'

import { useRef, useState, type RefObject } from 'react'
import { useTranslations } from 'next-intl'
import {
  Button,
  Input,
  ListRail,
  ListRailGroup,
  ListRailItem,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SaraIcon,
  SearchField,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Spinner,
  StateNotice,
} from '@/design-system'
import { cn } from '@/lib/utils'
import type { AssetFolder, AssetTypeFilter, LinkTarget } from '@/lib/api/assets'
import { DamFilterChip, DamFilterGroup } from './DamFilterGroup'
import { EntityLinkPicker } from './EntityLinkPicker'
import { DamStorageUsage } from './DamStorageUsage'
import { folderDisplayName } from './damFolderNames'
import { DamDetailInspector, type DamDetailInspectorProps } from './DamDetailInspector'
import { DamDesktopLibrary, type DamDesktopLibraryProps } from './DamDesktopLibrary'
import styles from './DamDesktopPresentation.module.css'

type ViewMode = 'list' | 'grid'

type DamDesktopPresentationProps = {
  foldersLabel: string
  folders: AssetFolder[]
  selectedFolderId: string
  onFolderSelect: (folderId: string) => void
  allFilesLabel: string
  centerTitle: string
  allFilesSummary: string
  listPaneRef: RefObject<HTMLElement | null>
  library: DamDesktopLibraryProps
  inspector: DamDetailInspectorProps
  searchInput: string
  searchLabel: string
  searchPlaceholder: string
  typeFilter: '' | AssetTypeFilter
  addedPreset: '' | 'week' | 'month' | 'year'
  typeLabels: Record<AssetTypeFilter | '', string>
  viewMode: ViewMode
  onSearchChange: (value: string) => void
  onTypeFilterChange: (value: '' | AssetTypeFilter) => void
  onAddedPresetChange: (preset: '' | 'week' | 'month' | 'year') => void
  onViewModeChange: (mode: ViewMode) => void
  onUpload: () => void
  onCreateFolder: (name: string) => Promise<boolean>
  selectedCount: number
  foldersLoaded: boolean
  bulkTagInput: string
  bulkFolderId: string
  onBulkTagInputChange: (value: string) => void
  onBulkFolderIdChange: (value: string) => void
  onBulkTag: () => Promise<unknown>
  onBulkMoveFolder: () => Promise<unknown>
  onBulkMoveTo: (folderId: string) => Promise<unknown>
  onBulkDelete: () => void
  /** Adds one link to every selected file; existing links stay. */
  onBulkLink: (target: LinkTarget) => Promise<unknown>
  onClearSelection: () => void
}

/** The folder tree as the flat, indented list the rail draws: siblings by name, children below. */
function folderRows(
  folders: AssetFolder[],
  parentId: string | null = null,
  depth = 0
): Array<{ folder: AssetFolder; depth: number }> {
  return folders
    .filter((folder) => (folder.parent_id || null) === parentId)
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((folder) => [{ folder, depth }, ...folderRows(folders, folder.id, depth + 1)])
}

export function DamDesktopPresentation({
  foldersLabel,
  folders,
  selectedFolderId,
  onFolderSelect,
  allFilesLabel,
  centerTitle,
  allFilesSummary,
  listPaneRef,
  library,
  inspector,
  searchInput,
  searchLabel,
  searchPlaceholder,
  typeFilter,
  addedPreset,
  typeLabels,
  viewMode,
  onSearchChange,
  onTypeFilterChange,
  onAddedPresetChange,
  onViewModeChange,
  onUpload,
  onCreateFolder,
  selectedCount,
  foldersLoaded,
  bulkTagInput,
  bulkFolderId,
  onBulkTagInputChange,
  onBulkFolderIdChange,
  onBulkTag,
  onBulkMoveFolder,
  onBulkMoveTo,
  onBulkDelete,
  onBulkLink,
  onClearSelection,
}: DamDesktopPresentationProps) {
  const t = useTranslations('dam')
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [folderDraft, setFolderDraft] = useState<string | null>(null)
  const folderDraftInputRef = useRef<HTMLInputElement | null>(null)
  const folderCreatePendingRef = useRef(false)
  const skipFolderBlurRef = useRef(false)
  const bulkPendingRef = useRef(false)
  const [bulkPending, setBulkPending] = useState(false)
  const runBulkAction = async (action: () => Promise<unknown>) => {
    if (bulkPendingRef.current) return
    bulkPendingRef.current = true
    setBulkPending(true)
    try {
      await action()
    } finally {
      bulkPendingRef.current = false
      setBulkPending(false)
    }
  }
  const commitFolderDraft = async () => {
    if (folderCreatePendingRef.current || folderDraft === null) return
    const name = folderDraft.trim()
    if (!name) {
      setFolderDraft(null)
      return
    }
    folderCreatePendingRef.current = true
    try {
      if (await onCreateFolder(name)) setFolderDraft(null)
    } finally {
      folderCreatePendingRef.current = false
    }
  }
  const typeOptions: Array<{ value: '' | AssetTypeFilter }> = [
    { value: '' },
    { value: 'document' },
    { value: 'image' },
    { value: 'audio' },
    { value: 'video' },
    { value: 'other' },
  ]

  const moveToFolder = (folderId: string) => void runBulkAction(() => onBulkMoveTo(folderId))
  // The list may be incomplete (still loading or failed): say so instead of showing it as whole.
  const foldersPending = foldersLoaded ? null : (
    <StateNotice kind="partial" message={t('mobile.foldersLoading')} />
  )

  return (
    <div className={cn(styles.layout, library.detailAssetId && styles.hasInspector)}>
      <aside className={styles.sidebar} aria-label={foldersLabel}>
        <div className={styles.filesHeading}>{t('desktop.filesHeading')}</div>
        <div className={styles.scopes}>
          <ListRail label={t('desktop.scopes')}>
            <ListRailGroup>
              <ListRailItem
                icon="action.structureGrouped"
                label={allFilesLabel}
                current={!selectedFolderId}
                count={
                  library.hasActiveFilters || library.isLoading
                    ? undefined
                    : library.hasNextPage
                      ? `${library.items.length}+`
                      : library.items.length
                }
                countTitle={allFilesSummary}
                onClick={() => onFolderSelect('')}
              />
              <ListRailItem
                icon="status.pending"
                label={t('desktop.recentlyOpened')}
                title={t('desktop.scopeUnavailable')}
                disabled
              />
              <ListRailItem
                icon="action.favourite"
                label={t('desktop.starred')}
                title={t('desktop.scopeUnavailable')}
                disabled
              />
              <ListRailItem
                icon="navigation.inbox"
                label={t('desktop.unfiled')}
                title={t('desktop.scopeUnavailable')}
                disabled
              />
            </ListRailGroup>
          </ListRail>
        </div>

        <div className={styles.folderSection}>
          <div className={styles.sectionHeading}>
            <span>{foldersLabel}</span>
            <Button
              variant="ghost"
              size="xs"
              iconOnly
              icon="action.newFolder"
              aria-label={t('collections.newFolder')}
              onPointerDown={(event) => {
                if (folderDraft !== null) event.preventDefault()
              }}
              onClick={() => {
                if (folderCreatePendingRef.current) return
                if (folderDraft !== null) {
                  folderDraftInputRef.current?.focus()
                  return
                }
                skipFolderBlurRef.current = false
                setFolderDraft('')
              }}
            />
          </div>
          <ListRail label={foldersLabel} className={styles.folderTree}>
            <ListRailGroup>
              {folderRows(folders).map(({ folder, depth }) => {
                const name = folderDisplayName(folder.name, (key) => t(key))
                return (
                  <ListRailItem
                    key={folder.id}
                    icon="entity.folder"
                    label={name}
                    title={name}
                    depth={depth}
                    current={selectedFolderId === folder.id}
                    onClick={() => onFolderSelect(folder.id)}
                  />
                )
              })}
            </ListRailGroup>
            {folderDraft !== null ? (
              <div className={styles.folderDraft}>
                <SaraIcon name="entity.folder" size="md" decorative />
                <Input
                  appearance="bare"
                  autoFocus
                  ref={folderDraftInputRef}
                  aria-label={t('collections.name')}
                  placeholder={t('collections.namePlaceholder')}
                  value={folderDraft}
                  onChange={(event) => setFolderDraft(event.target.value)}
                  onBlur={() => {
                    if (skipFolderBlurRef.current) {
                      skipFolderBlurRef.current = false
                      return
                    }
                    void commitFolderDraft()
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      event.currentTarget.blur()
                    } else if (event.key === 'Escape') {
                      event.preventDefault()
                      skipFolderBlurRef.current = true
                      setFolderDraft(null)
                    }
                  }}
                />
              </div>
            ) : null}
          </ListRail>
        </div>

        <DamStorageUsage />
      </aside>

      <section ref={listPaneRef} className={styles.center} aria-label={centerTitle}>
        <div className={styles.toolbar}>
          <div className={cn('damDesktopToolbarHeading', styles.toolbarRow)}>
            <div className={styles.titleLine}>
              <h1 className={styles.title}>{centerTitle}</h1>
              {library.isLoading ? (
                <Skeleton size="xs" className={styles.summaryLoading} />
              ) : (
                <span className={styles.summary} title={allFilesSummary}>
                  {allFilesSummary}
                </span>
              )}
            </div>
            <SearchField
              id="dam-search-desktop-presentation"
              className={styles.search}
              aria-label={searchLabel}
              placeholder={searchPlaceholder}
              clearLabel={t('search.clear')}
              value={searchInput}
              onChange={onSearchChange}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  event.currentTarget.blur()
                }
              }}
            />
            <span className={styles.fixed}>
              <Button size="sm" leadingIcon="action.upload" onClick={onUpload}>
                {t('actions.upload')}
              </Button>
            </span>
          </div>

          <div className={cn(styles.toolbarRow, styles.filterRow)}>
            <SegmentedControl
              className={styles.typeFilters}
              semantics="group"
              size="compact"
              narrow="scroll"
              label={t('filters.typeLabel')}
              value={typeFilter}
              options={typeOptions.map(({ value }) => ({ value, label: typeLabels[value] }))}
              onValueChange={(value) => onTypeFilterChange(value as '' | AssetTypeFilter)}
            />
            <Popover modal={false} open={filtersOpen} onOpenChange={setFiltersOpen}>
              <span className={styles.filterAnchor}>
                <PopoverTrigger asChild>
                  <Button
                    variant="neutral"
                    appearance="toolbar"
                    leadingIcon="action.filterList"
                    className="damDesktopFilterButton"
                    title={
                      addedPreset
                        ? t('filters.addedSelected', { name: t(`filters.added.${addedPreset}`) })
                        : undefined
                    }
                  >
                    {t('filters.title')}
                  </Button>
                </PopoverTrigger>
                {addedPreset ? <span aria-hidden="true" className={styles.filterDot} /> : null}
              </span>
              <PopoverContent align="end" width="2xl" aria-label={t('filters.title')}>
                <div className={styles.filterGroups}>
                  <DamFilterGroup label={t('filters.typeGroup')}>
                    {typeOptions.map(({ value }) => (
                      <DamFilterChip
                        key={value || 'all'}
                        pressed={typeFilter === value}
                        onClick={() => onTypeFilterChange(value)}
                      >
                        {typeLabels[value]}
                      </DamFilterChip>
                    ))}
                  </DamFilterGroup>
                  {(
                    [
                      { group: 'source', options: ['email', 'upload', 'chat', 'notes', 'sara'] },
                      { group: 'linked', options: ['yes', 'no'] },
                      { group: 'updated', options: ['week', 'month', 'year'] },
                    ] as const
                  ).map(({ group, options }) => (
                    <DamFilterGroup
                      key={group}
                      label={t(`filters.${group}Group`)}
                      note={t(`filters.${group}Unavailable`)}
                    >
                      {options.map((option) => (
                        <DamFilterChip
                          key={option}
                          disabled
                          title={t(`filters.${group}Unavailable`)}
                        >
                          {t(`filters.${group}.${option}`)}
                        </DamFilterChip>
                      ))}
                    </DamFilterGroup>
                  ))}
                  {addedPreset ? (
                    <DamFilterGroup
                      label={t('filters.addedGroup')}
                      heading={t('filters.addedSelected', {
                        name: t(`filters.added.${addedPreset}`),
                      })}
                    >
                      <DamFilterChip onClick={() => onAddedPresetChange('')}>
                        {t('filters.added.any')}
                      </DamFilterChip>
                    </DamFilterGroup>
                  ) : null}
                  <DamFilterGroup label={t('collections.title')}>
                    <DamFilterChip pressed={!selectedFolderId} onClick={() => onFolderSelect('')}>
                      {t('collections.all')}
                    </DamFilterChip>
                    {folders.map((folder) => (
                      <DamFilterChip
                        key={folder.id}
                        pressed={selectedFolderId === folder.id}
                        onClick={() => onFolderSelect(folder.id)}
                      >
                        {folder.name}
                      </DamFilterChip>
                    ))}
                  </DamFilterGroup>
                  <DamFilterGroup label={t('sort.menu')}>
                    {(['title', 'type', 'updated'] as const).map((field) => (
                      <DamFilterChip key={field} onClick={() => library.onToggleSort(field)}>
                        {t(field === 'updated' ? 'table.updated' : `sort.${field}`)}
                      </DamFilterChip>
                    ))}
                  </DamFilterGroup>
                  <div className={styles.filterFooter}>
                    <Button size="sm" onClick={() => setFiltersOpen(false)}>
                      {t('filters.done')}
                    </Button>
                  </div>
                </div>
              </PopoverContent>
            </Popover>
            <SegmentedControl
              semantics="group"
              size="compact"
              label={t('view.title')}
              value={viewMode}
              options={[
                {
                  value: 'list',
                  label: '',
                  icon: 'navigation.list',
                  ariaLabel: t('view.list'),
                  title: t('view.list'),
                },
                {
                  value: 'grid',
                  label: '',
                  icon: 'navigation.overview',
                  ariaLabel: t('view.grid'),
                  title: t('view.grid'),
                },
              ]}
              onValueChange={(value) => onViewModeChange(value as ViewMode)}
            />
          </div>
        </div>

        {selectedCount > 0 ? (
          <div className={cn('damDesktopBulkActions', styles.bulkBar)} aria-busy={bulkPending}>
            <span className={styles.bulkCount}>
              {bulkPending ? <Spinner decorative /> : null}
              {t('selection.selected', { count: selectedCount })}
            </span>
            <span className={styles.bulkSeparator} aria-hidden="true" />
            <Popover modal={false}>
              <PopoverTrigger asChild>
                <Button
                  size="sm"
                  variant="ghost"
                  leadingIcon="action.moveToFolder"
                  aria-label={t('selection.moveToFolder')}
                  disabled={bulkPending}
                >
                  {t('selection.moveShort')}
                </Button>
              </PopoverTrigger>
              <PopoverContent
                side="top"
                align="start"
                width="xs"
                aria-label={t('selection.moveToFolder')}
              >
                <div className={styles.bulkPanel}>
                  <p className={styles.bulkPanelTitle}>{t('selection.moveToFolder')}</p>
                  <div className={styles.bulkFolders}>
                    <Button
                      size="sm"
                      variant="ghost"
                      align="start"
                      leadingIcon="navigation.inbox"
                      disabled={bulkPending}
                      onClick={() => moveToFolder('')}
                    >
                      {t('desktop.unfiled')}
                    </Button>
                    {foldersPending}
                    {foldersLoaded
                      ? folders.map((folder) => (
                          <Button
                            key={folder.id}
                            size="sm"
                            variant="ghost"
                            align="start"
                            leadingIcon="entity.folder"
                            disabled={bulkPending}
                            onClick={() => moveToFolder(folder.id)}
                          >
                            {folder.name}
                          </Button>
                        ))
                      : null}
                  </div>
                </div>
              </PopoverContent>
            </Popover>
            <Popover modal={false}>
              <PopoverTrigger asChild>
                <Button
                  size="sm"
                  variant="ghost"
                  leadingIcon="entity.label"
                  aria-label={t('selection.addTag')}
                  disabled={bulkPending}
                >
                  {t('selection.tagShort')}
                </Button>
              </PopoverTrigger>
              <PopoverContent
                side="top"
                align="start"
                width="xs"
                aria-label={t('selection.addTag')}
              >
                <div className={styles.bulkPanel}>
                  <Input
                    size="sm"
                    aria-label={t('selection.addTag')}
                    placeholder={t('selection.addTag')}
                    value={bulkTagInput}
                    disabled={bulkPending}
                    onChange={(event) => onBulkTagInputChange(event.target.value)}
                  />
                  <div>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={bulkPending || !bulkTagInput.trim()}
                      onClick={() => void runBulkAction(onBulkTag)}
                    >
                      {t('actions.applyTag')}
                    </Button>
                  </div>
                </div>
              </PopoverContent>
            </Popover>
            <Popover modal={false}>
              <PopoverTrigger asChild>
                <Button
                  size="sm"
                  variant="ghost"
                  leadingIcon="action.newFolder"
                  aria-label={t('selection.addToFolder')}
                  disabled={bulkPending}
                >
                  {t('selection.addToFolderShort')}
                </Button>
              </PopoverTrigger>
              <PopoverContent
                side="top"
                align="start"
                width="xs"
                aria-label={t('selection.addToFolder')}
              >
                <div className={styles.bulkPanel}>
                  {foldersPending}
                  <Select
                    value={bulkFolderId}
                    disabled={bulkPending || !foldersLoaded}
                    onValueChange={onBulkFolderIdChange}
                  >
                    <SelectTrigger size="sm" fill aria-label={t('selection.addToFolder')}>
                      <SelectValue placeholder={t('selection.addToFolder')} />
                    </SelectTrigger>
                    <SelectContent>
                      {folders.map((folder) => (
                        <SelectItem key={folder.id} value={folder.id} density="compact">
                          {folder.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <div>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={bulkPending || !bulkFolderId}
                      onClick={() => void runBulkAction(onBulkMoveFolder)}
                    >
                      {t('actions.applyFolder')}
                    </Button>
                  </div>
                </div>
              </PopoverContent>
            </Popover>
            <Popover modal={false}>
              <PopoverTrigger asChild>
                <Button
                  size="sm"
                  variant="ghost"
                  leadingIcon="action.link"
                  aria-label={t('links.bulkTitle')}
                  disabled={bulkPending}
                >
                  {t('links.bulkAction')}
                </Button>
              </PopoverTrigger>
              <PopoverContent side="top" align="start" width="xl" aria-label={t('links.bulkTitle')}>
                <div className={styles.bulkPanel}>
                  <p className={styles.bulkPanelTitle}>{t('links.bulkTitle')}</p>
                  <EntityLinkPicker
                    disabled={bulkPending}
                    onPick={(target) => void runBulkAction(() => onBulkLink(target))}
                  />
                  <p className={styles.bulkHint}>{t('links.bulkHint')}</p>
                </div>
              </PopoverContent>
            </Popover>
            <Button
              size="sm"
              variant="ghost"
              tone="alert"
              leadingIcon="action.delete"
              aria-label={t('actions.deleteSelected')}
              disabled={bulkPending}
              onClick={() => onBulkDelete()}
            >
              {t('selection.deleteShort')}
            </Button>
            <span className={styles.bulkSeparator} aria-hidden="true" />
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon="action.close"
              aria-label={t('selection.clearSelection')}
              title={t('selection.clearSelection')}
              disabled={bulkPending}
              onClick={onClearSelection}
            />
          </div>
        ) : null}

        <DamDesktopLibrary {...library} />
      </section>

      {library.detailAssetId ? (
        <aside className={cn('damDesktopInspector', styles.inspector)}>
          <DamDetailInspector {...inspector} />
        </aside>
      ) : null}
    </div>
  )
}
