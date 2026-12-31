'use client'

/**
 * "Aus Dateien" — the DAM list as a sub-view of the  palette (U5, 2026-10-10).
 *
 * The list is the DAM's own `GET /api/assets` through `assetsAPI.listAssets`. If an audio row has
 * no typed duration, the browser reads metadata from that listed version's existing signed media
 * URL; it does not play or process the file. The panel used to be a dialog beside the palette; it
 * is now one of the palette's sub-views, so a pick stays in the surface it started in. A pick
 * leaves as asset ids and becomes an ordinary composer chip through the screen's one attach path.
 *
 * The first request shows the newest page; "Weitere laden" follows the server cursor until the
 * API reports exhaustion. Search stays in the palette's field and is sent to the list API.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { useLocale, useTranslations } from 'next-intl'

import { Button, SaraIcon } from '@/design-system'
import { assetsAPI, type AssetListItem } from '@/lib/api/assets'
import { formatClockTime, formatFileSize } from '@/lib/file-size'
import { formatDisplayDate, formatDisplayTime } from '@/i18n/formats'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'

import type { ChatAssetPick } from '../../data/use-chat-asset-picks'
import styles from './ComposerAssetPicker.module.css'

/** One request-sized page; the picker keeps exposing pages until the API has no next cursor. */
const ASSET_PAGE_SIZE = 20

export type AssetPickerFilter = 'audio' | 'all'

export interface ComposerAssetPickerPanelProps {
  /** False stops the list query: a closed palette reads nothing. */
  active: boolean
  /** The palette's search field, untrimmed; an empty query lists the newest first. */
  search: string
  /** The confirmed picks, in tick order. Absent leaves the confirm button inert. */
  onPick?: (picks: readonly ChatAssetPick[]) => void
}

/** Duration from the current version's typed media metadata, if the list already has it. */
function durationSecondsOf(asset: AssetListItem): number | null {
  const seconds =
    asset.current_version_info?.metadata?.capture_media?.duration_seconds ??
    asset.current_version_info?.metadata?.duration_seconds
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds : null
}

function sizeBytesOf(asset: AssetListItem): number | null {
  const size = asset.size_bytes
  if (typeof size === 'number') return size
  if (typeof size === 'string') {
    const parsed = Number(size)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/** The mime's type half, without touching the subtype: `audio/mpeg` and `audio/x-m4a` are audio. */
function isAudio(asset: AssetListItem): boolean {
  return asset.mime.split('/')[0] === 'audio'
}

export function ComposerAssetPickerPanel({
  active,
  search,
  onPick,
}: ComposerAssetPickerPanelProps) {
  const t = useTranslations('chat')
  const requestedLocale = useLocale()
  const locale = isUiLocale(requestedLocale) ? requestedLocale : DEFAULT_UI_LOCALE
  const [filter, setFilter] = useState<AssetPickerFilter>('audio')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [measuredDurations, setMeasuredDurations] = useState<Record<string, number | null>>({})

  const trimmedSearch = search.trim()
  useEffect(() => {
    setSelectedIds([])
  }, [filter, trimmedSearch])

  const query = useInfiniteQuery({
    queryKey: ['chat', 'asset-picker', filter, trimmedSearch] as const,
    queryFn: ({ pageParam }) =>
      assetsAPI.listAssets({
        limit: ASSET_PAGE_SIZE,
        ...(pageParam ? { cursor: pageParam } : {}),
        ...(filter === 'audio' ? { type: 'audio' as const } : {}),
        ...(trimmedSearch ? { search: trimmedSearch } : {}),
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
    enabled: active,
    staleTime: 30_000,
    retry: false,
  })

  const items = useMemo(() => {
    const seenIds = new Set<string>()
    const ordered = [...(query.data?.pages.flatMap((page) => page.items) ?? [])]
      .filter((asset) => {
        if (
          asset.is_audio_derived === true ||
          asset.work_capture_derived_from_asset_id ||
          seenIds.has(asset.id)
        ) {
          return false
        }
        seenIds.add(asset.id)
        return true
      })
      .sort(
        (left, right) =>
          Date.parse(right.created_at) - Date.parse(left.created_at) ||
          right.id.localeCompare(left.id)
      )
    const groups = new Map<string, AssetListItem[]>()
    for (const asset of ordered) {
      const checksum = asset.current_version_info?.checksum?.trim().toLowerCase()
      const key = checksum ? `checksum:${checksum}` : `asset:${asset.id}`
      const group = groups.get(key)
      if (group) group.push(asset)
      else groups.set(key, [asset])
    }
    return [...groups.values()].map((assets) => ({ asset: assets[0]!, assets }))
  }, [query.data?.pages])

  // Only rendered audio representatives without typed list duration are measured, through the
  // same signed download URL the audio player uses. The browser loads metadata only; it never
  // plays the file, reads hidden copies, or starts a provider job.
  const durationProbeAssets = useMemo(
    () =>
      items.flatMap(({ asset }) =>
        isAudio(asset) && durationSecondsOf(asset) === null
          ? [{ id: asset.id, version: asset.current_version }]
          : []
      ),
    [items]
  )

  useEffect(() => {
    if (!active || durationProbeAssets.length === 0) return undefined

    let alive = true
    const cleanups = new Map<HTMLAudioElement, () => void>()
    for (const asset of durationProbeAssets) {
      const assetId = asset.id
      void assetsAPI
        .createDownloadUrl(asset.id, { version: asset.version })
        .then(({ url, requires_auth }) => {
          // Chat bytes need an authenticated read. Their measured length appears when played;
          // a metadata hint must not buffer the entire recording just by opening the picker.
          if (!alive || requires_auth) return
          const audio = new Audio()
          audio.preload = 'metadata'
          const cleanup = () => {
            audio.removeEventListener('loadedmetadata', onLoadedMetadata)
            audio.removeEventListener('error', onError)
            audio.pause()
            audio.removeAttribute('src')
            audio.load()
            cleanups.delete(audio)
          }
          const finish = (seconds: number | null) => {
            if (alive) setMeasuredDurations((current) => ({ ...current, [assetId]: seconds }))
            cleanup()
          }
          const onLoadedMetadata = () => {
            const seconds =
              Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : null
            finish(seconds)
          }
          const onError = () => finish(null)
          cleanups.set(audio, cleanup)
          audio.addEventListener('loadedmetadata', onLoadedMetadata)
          audio.addEventListener('error', onError)
          audio.src = url
          audio.load()
        })
        .catch(() => {
          if (alive) setMeasuredDurations((current) => ({ ...current, [assetId]: null }))
        })
    }

    return () => {
      alive = false
      for (const cleanup of cleanups.values()) cleanup()
      cleanups.clear()
    }
  }, [active, durationProbeAssets])

  const toggle = useCallback((assetId: string) => {
    setSelectedIds((current) =>
      current.includes(assetId) ? current.filter((id) => id !== assetId) : [...current, assetId]
    )
  }, [])

  const handleConfirm = useCallback(() => {
    /* Ticking order, not list order, so the chips read the way the reader picked them. */
    const picked = selectedIds
      .map((id) => items.flatMap((item) => item.assets).find((asset) => asset.id === id))
      .filter((item): item is AssetListItem => Boolean(item))
      .map((asset) => ({
        assetId: asset.id,
        name: asset.original_filename,
        mime: asset.mime,
        sizeBytes: sizeBytesOf(asset),
        durationSeconds: durationSecondsOf(asset) ?? measuredDurations[asset.id] ?? null,
      }))
    if (picked.length === 0) return
    onPick?.(picked)
    setSelectedIds([])
  }, [items, measuredDurations, onPick, selectedIds])

  return (
    <div className={styles.panel} data-sara-chat-asset-picker="">
      <div
        className={styles.filters}
        role="group"
        aria-label={t('composer.palette.assetPicker.filterLabel')}
      >
        {(['audio', 'all'] as const).map((candidate) => (
          <button
            key={candidate}
            type="button"
            className={styles.filterButton}
            aria-pressed={candidate === filter}
            onClick={() => setFilter(candidate)}
          >
            {t(
              candidate === 'audio'
                ? 'composer.palette.assetPicker.filterAudio'
                : 'composer.palette.assetPicker.filterAll'
            )}
          </button>
        ))}
      </div>

      {query.data ? (
        <p className={styles.limit} role="status">
          {query.hasNextPage
            ? t('composer.palette.assetPicker.moreAvailable', { count: items.length })
            : t('composer.palette.assetPicker.allLoaded', { count: items.length })}
        </p>
      ) : null}

      {query.isError ? (
        <p className={styles.notice} role="alert">
          {t('composer.palette.assetPicker.loadFailed')}
        </p>
      ) : null}
      {query.isLoading ? (
        <p className={styles.notice}>{t('composer.palette.assetPicker.loading')}</p>
      ) : null}
      {!query.isLoading && !query.isError && !query.hasNextPage && items.length === 0 ? (
        <p className={styles.notice}>{t('composer.palette.assetPicker.empty')}</p>
      ) : null}

      {items.map(({ asset, assets }) => {
        const selected = selectedIds.includes(asset.id)
        const size = sizeBytesOf(asset)
        const measured = measuredDurations[asset.id]
        const seconds = durationSecondsOf(asset) ?? (typeof measured === 'number' ? measured : null)
        const durationUnavailable =
          measured === null && Object.prototype.hasOwnProperty.call(measuredDurations, asset.id)
        const detail = [
          size === null ? null : formatFileSize(locale, size),
          seconds === null
            ? null
            : t('composer.palette.assetPicker.duration', {
                duration: formatClockTime(Math.round(seconds)),
              }),
          durationUnavailable ? t('composer.palette.assetPicker.durationUnavailable') : null,
          assets.length > 1
            ? t('composer.palette.assetPicker.copies', { count: assets.length })
            : null,
          t('composer.palette.assetPicker.addedAt', {
            date: formatDisplayDate(locale, asset.created_at),
            time: formatDisplayTime(locale, asset.created_at),
          }),
        ]
          .filter(Boolean)
          .join(' · ')
        return (
          <div key={asset.id} className={styles.assetGroup}>
            <button
              type="button"
              className={styles.row}
              aria-pressed={selected}
              onClick={() => toggle(asset.id)}
            >
              <span className={styles.iconTile}>
                <SaraIcon
                  name={isAudio(asset) ? 'action.record' : 'entity.file'}
                  size="sm"
                  decorative
                />
              </span>
              <span className={styles.rowText}>
                <span className={styles.name} title={asset.original_filename}>
                  {asset.original_filename}
                </span>
                {detail ? <span className={styles.detail}>{detail}</span> : null}
              </span>
              {selected ? <SaraIcon name="action.approve" size="sm" decorative /> : null}
            </button>
            {assets.length > 1 ? (
              <details className={styles.copies}>
                <summary>
                  {t('composer.palette.assetPicker.copyAccess', { count: assets.length })}
                </summary>
                <div className={styles.copyList}>
                  {assets.slice(1).map((copy) => (
                    <button
                      key={copy.id}
                      type="button"
                      className={styles.copyButton}
                      aria-pressed={selectedIds.includes(copy.id)}
                      onClick={() => toggle(copy.id)}
                    >
                      <span className={styles.name}>{copy.original_filename}</span>
                      <span className={styles.detail}>
                        {t('composer.palette.assetPicker.addedAt', {
                          date: formatDisplayDate(locale, copy.created_at),
                          time: formatDisplayTime(locale, copy.created_at),
                        })}
                      </span>
                    </button>
                  ))}
                </div>
              </details>
            ) : null}
          </div>
        )
      })}

      {query.hasNextPage ? (
        <Button
          type="button"
          size="sm"
          onClick={() => void query.fetchNextPage()}
          disabled={query.isFetchingNextPage}
        >
          {query.isFetchingNextPage
            ? t('composer.palette.assetPicker.loadingMore')
            : query.isFetchNextPageError
              ? t('composer.palette.assetPicker.retry')
              : t('composer.palette.assetPicker.loadMore')}
        </Button>
      ) : null}

      {query.isError && !query.data ? (
        <Button type="button" size="sm" onClick={() => void query.refetch()}>
          {t('composer.palette.assetPicker.retry')}
        </Button>
      ) : null}

      {selectedIds.length > 0 ? (
        <div className={styles.confirmFooter}>
          <Button type="button" size="sm" onClick={handleConfirm}>
            {t('composer.palette.assetPicker.confirm', { count: selectedIds.length })}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
