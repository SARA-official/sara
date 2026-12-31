'use client'

import { folderDisplayName } from './damFolderNames'
import { DamDeletedMailSources } from './DamDeletedMailSources'
import { useLocale, useTranslations } from 'next-intl'
import type { ReactNode, RefObject } from 'react'
import {
  Button,
  Checkbox,
  EmptyState,
  SaraIcon,
  ScrollArea,
  Skeleton,
  StateNotice,
} from '@/design-system'
import type { AssetListItem } from '@/lib/api/assets'
import { cn } from '@/lib/utils'
import { DamAssetImage } from './DamAssetImage'
import { assetLifecycleKey } from './damAssetStatus'
import { damAssetIcon } from './damAssetIcon'
import styles from './DamDesktopLibrary.module.css'

type ViewMode = 'list' | 'grid'
type SortField = 'title' | 'updated' | 'type'
type SortDirection = 'asc' | 'desc'
type DateGroup = { key: string; label: string }

export interface DamDesktopLibraryProps {
  items: AssetListItem[]
  viewMode: ViewMode
  selectedAssetIds: ReadonlySet<string>
  detailAssetId: string | null
  sortField: SortField | null
  sortDirection: SortDirection | null
  hasActiveFilters: boolean
  isLoading: boolean
  listError: string | null
  isLoadingMore: boolean
  hasNextPage: boolean
  allVisibleSelected: boolean
  someVisibleSelected: boolean
  listScrollRef: RefObject<HTMLDivElement | null>
  loadMoreRef: RefObject<HTMLDivElement | null>
  getDateGroup: (value: string) => DateGroup
  dateGroupCounts: ReadonlyMap<string, number>
  assetTitle: (asset: AssetListItem) => string
  formatBytes: (value: number | string | null | undefined) => string
  formatShortDate: (value: string, locale: string) => string
  onListScroll: () => void
  onClearFilters: () => void
  onUpload: () => void
  onRetry: () => void
  onLoadMore: () => void
  onToggleSort: (field: SortField) => void
  onToggleVisibleSelection: (checked: boolean) => void
  onToggleAssetSelection: (assetId: string, checked: boolean) => void
  onPrefetchAsset: (assetId: string) => void
  onOpenAsset: (assetId: string) => void
  onQuickLook: (assetId: string) => void
  renderActionMenu: (asset: AssetListItem) => ReactNode
}

/** The title without its extension, which the row prints in a quieter tone behind it. */
function splitTitle(asset: AssetListItem, title: string) {
  const filenameParts = asset.original_filename.split('.')
  const extension = filenameParts.length > 1 ? filenameParts.at(-1) : null
  return {
    extension,
    displayedTitle:
      extension && title.toLowerCase().endsWith(`.${extension.toLowerCase()}`)
        ? title.slice(0, -(extension.length + 1))
        : title,
  }
}

export function DamDesktopLibrary({
  items,
  viewMode,
  selectedAssetIds,
  detailAssetId,
  sortField,
  sortDirection,
  hasActiveFilters,
  isLoading,
  listError,
  isLoadingMore,
  hasNextPage,
  allVisibleSelected,
  someVisibleSelected,
  listScrollRef,
  loadMoreRef,
  getDateGroup,
  dateGroupCounts,
  assetTitle,
  formatBytes,
  formatShortDate,
  onListScroll,
  onClearFilters,
  onUpload,
  onRetry,
  onLoadMore,
  onToggleSort,
  onToggleVisibleSelection,
  onToggleAssetSelection,
  onPrefetchAsset,
  onOpenAsset,
  onQuickLook,
  renderActionMenu,
}: DamDesktopLibraryProps) {
  const t = useTranslations('dam')
  const locale = useLocale()
  const scrollAreaProps = {
    quiet: true,
    viewportRef: listScrollRef,
    viewportProps: { onScroll: onListScroll, role: 'region', 'aria-label': t('page.title') },
    viewportClassName: styles.viewport,
  } as const
  const scrollClasses = cn(styles.files, selectedAssetIds.size > 0 && styles.hasSelection)

  const sortButton = (field: SortField, label: string) => (
    <Button
      variant="ghost"
      size="xs"
      trailingIcon={
        sortField === field
          ? sortDirection === 'asc'
            ? 'action.moveUp'
            : 'action.moveDown'
          : 'action.sortOrder'
      }
      onClick={() => onToggleSort(field)}
    >
      {label}
    </Button>
  )

  const pagination = (
    <div ref={loadMoreRef} className={styles.pagination}>
      {listError ? (
        <StateNotice
          kind="error"
          message={`${t('errors.loadFiles')}: ${listError}`}
          action={hasNextPage ? { label: t('page.retry'), onAction: onLoadMore } : null}
        />
      ) : (
        <Button
          variant={hasNextPage ? 'neutral' : 'ghost'}
          size="sm"
          onClick={onLoadMore}
          disabled={!hasNextPage}
          loading={isLoadingMore}
        >
          {hasNextPage ? t('page.loadMore') : t('page.noMoreFiles')}
        </Button>
      )}
    </div>
  )

  if (isLoading) {
    return (
      <ScrollArea
        {...scrollAreaProps}
        className={scrollClasses}
        role="status"
        aria-label={t('page.loading')}
      >
        <span className="sr-only">{t('page.loading')}</span>
        <div aria-hidden="true">
          {Array.from({ length: 8 }, (_, index) => (
            <div className={cn(styles.columns, styles.loadingRow)} key={index}>
              <span className={styles.loadingName}>
                <Skeleton size="md" className={styles.loadingTile} />
                <span className={styles.loadingText}>
                  <Skeleton size="xs" className={styles.loadingTitle} />
                  <Skeleton size="xs" className={styles.loadingMeta} />
                </span>
              </span>
              <Skeleton size="xs" />
              <Skeleton size="xs" />
            </div>
          ))}
        </div>
      </ScrollArea>
    )
  }

  if (listError && items.length === 0) {
    return (
      <div className={styles.stateArea}>
        <StateNotice
          kind="error"
          message={`${t('errors.loadFiles')}: ${listError}`}
          action={{ label: t('page.retry'), onAction: onRetry }}
        />
      </div>
    )
  }

  if (items.length === 0) {
    return (
      <div className={styles.stateArea}>
        <EmptyState
          state="empty"
          presentation="first-use"
          icon="entity.files"
          title={hasActiveFilters ? t('page.noMatches') : t('page.noFilesFound')}
          description={t('page.noMatchesDescription')}
          action={
            <>
              <Button variant="neutral" size="sm" onClick={onClearFilters}>
                {t('page.clearFilters')}
              </Button>
              <Button size="sm" leadingIcon="action.upload" onClick={onUpload}>
                {t('actions.uploadFile')}
              </Button>
            </>
          }
        />
      </div>
    )
  }

  const rowTitleButton = (asset: AssetListItem, className: string, children: ReactNode) => (
    <button
      type="button"
      onMouseEnter={() => onPrefetchAsset(asset.id)}
      onTouchStart={() => onPrefetchAsset(asset.id)}
      onClick={() => onOpenAsset(asset.id)}
      onKeyDown={(event) => {
        if (event.key === ' ') {
          event.preventDefault()
          onQuickLook(asset.id)
        }
      }}
      aria-label={assetTitle(asset)}
      aria-current={detailAssetId === asset.id ? 'true' : undefined}
      className={className}
    >
      {children}
    </button>
  )

  return viewMode === 'list' ? (
    <ScrollArea {...scrollAreaProps} className={scrollClasses}>
      <div className={cn(styles.columns, styles.columnHead)}>
        <div className={styles.nameHead}>
          <span className={styles.selectAll}>
            <Checkbox
              size="sm"
              checked={allVisibleSelected ? true : someVisibleSelected ? 'indeterminate' : false}
              onCheckedChange={(checked) => onToggleVisibleSelection(checked === true)}
              aria-label={t('selection.selectAll')}
            />
          </span>
          {sortButton('title', t('desktop.name'))}
        </div>
        <div className={styles.sizeHead}>{t('table.size')}</div>
        <div className={styles.dateHead}>{sortButton('updated', t('table.updated'))}</div>
        <span className="sr-only">{t('table.actions')}</span>
      </div>
      {items.map((asset, index) => {
        const isActive = detailAssetId === asset.id
        const groupValue =
          sortField === 'updated' ? asset.updated_at : sortField === null ? asset.created_at : null
        const previousGroupValue =
          index > 0
            ? sortField === 'updated'
              ? items[index - 1].updated_at
              : sortField === null
                ? items[index - 1].created_at
                : null
            : null
        const group = groupValue ? getDateGroup(groupValue) : null
        const previousGroup = previousGroupValue ? getDateGroup(previousGroupValue) : null
        const showGroup = Boolean(group && group.key !== previousGroup?.key)
        const { displayedTitle, extension } = splitTitle(asset, assetTitle(asset))
        const folderName = asset.folders?.[0]?.name
          ? folderDisplayName(asset.folders[0].name, (key) => t(key))
          : undefined
        const failed = asset.status === 'failed'
        return (
          <div key={asset.id}>
            {showGroup && group ? (
              <div className={styles.dateGroup}>
                <span>{group.label}</span>
                <span>{dateGroupCounts.get(group.key)}</span>
              </div>
            ) : null}
            <article
              data-dam-row
              className={cn(styles.columns, styles.row, isActive && styles.rowActive)}
            >
              <div className={styles.primary}>
                <div className={cn('damDesktopIconSlot', styles.iconSlot)}>
                  <DamAssetImage asset={asset} thumbnail className={styles.tile}>
                    <SaraIcon name={damAssetIcon(asset)} size="md" decorative />
                  </DamAssetImage>
                  <div
                    className={cn(
                      styles.rowSelection,
                      selectedAssetIds.has(asset.id) && styles.rowSelectionActive
                    )}
                  >
                    <Checkbox
                      size="sm"
                      checked={selectedAssetIds.has(asset.id)}
                      onCheckedChange={(checked) =>
                        onToggleAssetSelection(asset.id, checked === true)
                      }
                      aria-label={t('selection.selectAsset', { title: assetTitle(asset) })}
                    />
                  </div>
                </div>
                <div className={styles.copy}>
                  {rowTitleButton(
                    asset,
                    styles.title,
                    <>
                      {displayedTitle}
                      {extension ? <span className={styles.extension}>.{extension}</span> : null}
                    </>
                  )}
                  <DamDeletedMailSources sources={asset.deleted_mail_sources} />
                  <div data-dam-secondary-meta className={styles.provenance}>
                    <SaraIcon name="entity.folder" size="xs" decorative />
                    <span className={styles.provenanceText}>
                      {folderName
                        ? t('desktop.inFolder', { folder: folderName })
                        : t('desktop.unfiled')}
                      {asset.status !== 'ready' ? (
                        <span className={failed ? styles.failed : styles.inProgress}>
                          {` · ${t(assetLifecycleKey(asset.status), { status: asset.status })}`}
                        </span>
                      ) : null}
                    </span>
                  </div>
                </div>
              </div>
              <div className={styles.size}>{formatBytes(asset.size_bytes)}</div>
              <div className={styles.date}>{formatShortDate(asset.updated_at, locale)}</div>
              <div className={styles.rowActions} onClick={(event) => event.stopPropagation()}>
                {renderActionMenu(asset)}
              </div>
            </article>
          </div>
        )
      })}
      {pagination}
    </ScrollArea>
  ) : (
    <ScrollArea {...scrollAreaProps} className={scrollClasses}>
      <div className={styles.gridCards}>
        {items.map((asset) => {
          const isActive = detailAssetId === asset.id
          const { displayedTitle, extension } = splitTitle(asset, assetTitle(asset))
          return (
            <article
              key={asset.id}
              data-dam-row
              className={cn(styles.gridCard, isActive && styles.gridCardActive)}
            >
              {rowTitleButton(asset, styles.gridOpen, null)}
              <div className={styles.gridPreview}>
                <DamAssetImage asset={asset} thumbnail className={styles.gridImage}>
                  <SaraIcon name={damAssetIcon(asset)} size="toolbar" decorative />
                </DamAssetImage>
                <div
                  className={cn(
                    styles.gridSelection,
                    selectedAssetIds.has(asset.id) && styles.gridSelectionActive
                  )}
                >
                  <Checkbox
                    size="sm"
                    checked={selectedAssetIds.has(asset.id)}
                    onCheckedChange={(checked) =>
                      onToggleAssetSelection(asset.id, checked === true)
                    }
                    aria-label={t('selection.selectAsset', { title: assetTitle(asset) })}
                  />
                </div>
                <div className={styles.gridActions}>{renderActionMenu(asset)}</div>
              </div>
              <div className={styles.gridCopy}>
                <span className={styles.gridTitle}>
                  {displayedTitle}
                  {extension ? <span className={styles.extension}>.{extension}</span> : null}
                </span>
                <DamDeletedMailSources sources={asset.deleted_mail_sources} />
                <span className={styles.gridMeta}>
                  {formatBytes(asset.size_bytes)} · {formatShortDate(asset.updated_at, locale)}
                </span>
                {asset.status !== 'ready' ? (
                  <span
                    className={cn(
                      styles.gridStatus,
                      asset.status === 'failed' ? styles.failed : styles.inProgress
                    )}
                  >
                    {t(assetLifecycleKey(asset.status), { status: asset.status })}
                  </span>
                ) : null}
              </div>
            </article>
          )
        })}
      </div>
      {pagination}
    </ScrollArea>
  )
}
