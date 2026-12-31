'use client'

/**
 * The sources rail — `SplitLayout`'s secondary pane.
 *
 * `SplitLayout` owns the geometry and the scroller: 340px at ≥1440px where it pushes the
 * conversation, 280px below where it overlays it, and the mobile sheet under 768px (00-D §2.4
 * Rev 3). This file therefore carries no width, no position and no viewport offset of its own — it
 * flows inside whichever of those three boxes it is given, which is what lets the same markup work
 * in the mobile sheet. Its header sticks instead of being pinned, because the scroll owner is the
 * pane above it, not this element.
 *
 * Source titles and excerpts are shown in their source language. Quotations and evidence are never
 * localised (6C.4); only the rail's own chrome is translated.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'

import { Button, ListRow, SaraIcon, SegmentedControl, Skeleton } from '@/design-system'
import { useNarrowViewport } from '@/design-system/utilities'

import type { ChatSourceView } from '../../model/read-model'
import { GapPanel, type GapPanelItem } from './GapPanel'
import styles from './SourcesRail.module.css'
import {
  SOURCE_KIND_FILTERS,
  SOURCE_PAGE_SIZE,
  SOURCE_PREFETCH_DISTANCE_PX,
  countSourceKinds,
  coverageGapSources,
  filterSourcesByKind,
  nextRevealCount,
  sourceKindIcon,
  type SourceKindFilter,
} from './source-model'

/** Why the rail has nothing to show. Naming what is missing is required; "empty" alone is not. */
export type SourcesRailEmptyReason = 'no_turn_selected' | 'no_sources' | 'partial_coverage'

export interface SourcesRailProps {
  /** Sources of the selected turn, in backend order. `ordinal` renders as `#14`. */
  sources: ChatSourceView[]
  /** The turn the rail is showing, or null when no turn is selected. */
  messageId: string | null
  activeSourceId: string | null
  onSelectSource: (sourceId: string) => void
  /** Opens the 412px peek: role="dialog", aria-modal, focus trap and return, Esc closes. */
  onOpenPeek: (sourceId: string) => void
  /** Closes the rail. On mobile this is the sheet dismissal. */
  onClose: () => void
  /** Loading names what loads: a 12–13px loader circle at 900ms beside a sentence. No skeleton. */
  isLoading: boolean
  emptyReason: SourcesRailEmptyReason | null

  /* ---- additive extensions (T3) ---- */

  /**
   * Fired when the reader reaches within 300px of the last loaded row, and when the `+10`
   * affordance is activated. The rail reveals its own rows; this callback exists so the screen can
   * warm what the next ten rows will need. Presentational only — it never gates the reveal.
   */
  onPrefetchMore?: ((visibleCount: number) => void) | null
  /** Replaces the `+10` affordance with the loader circle and a sentence naming what loads. */
  isLoadingMore?: boolean
  /** A backend sentence naming what partial coverage is missing. Verbatim, never translated. */
  partialCoverageDetail?: string | null
  /** The one action offered on partial coverage. Null when the backend says it is not retryable. */
  onRetryCoverage?: (() => void) | null
}

function toGapItem(source: ChatSourceView): GapPanelItem {
  return { id: source.id, missing: source.title, detail: source.excerpt }
}

export function SourcesRail(props: SourcesRailProps) {
  const t = useTranslations('chat')
  const inDrawer = useNarrowViewport()
  const {
    sources,
    messageId,
    activeSourceId,
    onSelectSource,
    onOpenPeek,
    onClose,
    isLoading,
    emptyReason,
    onPrefetchMore = null,
    isLoadingMore = false,
    partialCoverageDetail = null,
    onRetryCoverage = null,
  } = props

  const [kind, setKind] = useState<SourceKindFilter>('all')
  const [visibleCount, setVisibleCount] = useState(SOURCE_PAGE_SIZE)
  const [shownTurn, setShownTurn] = useState<string | null>(messageId)

  // A different turn is a different list: the segment and the reveal window start over.
  if (shownTurn !== messageId) {
    setShownTurn(messageId)
    setKind('all')
    setVisibleCount(SOURCE_PAGE_SIZE)
  }

  const counts = useMemo(() => countSourceKinds(sources), [sources])
  const filtered = useMemo(() => filterSourcesByKind(sources, kind), [sources, kind])
  const visible = useMemo(() => filtered.slice(0, visibleCount), [filtered, visibleCount])
  const gapItems = useMemo(() => coverageGapSources(sources).map(toGapItem), [sources])

  const hasMore = filtered.length > visible.length
  const revealCount = nextRevealCount(filtered.length, visible.length)

  const revealMore = useCallback(() => {
    const next = Math.min(filtered.length, visibleCount + SOURCE_PAGE_SIZE)
    if (next === visibleCount) return
    setVisibleCount(next)
    onPrefetchMore?.(next)
  }, [filtered.length, visibleCount, onPrefetchMore])

  const selectKind = useCallback((next: SourceKindFilter) => {
    setKind(next)
    setVisibleCount(SOURCE_PAGE_SIZE)
  }, [])

  const sentinelRef = useRef<HTMLDivElement>(null)

  // The rail is not the scroll owner, so proximity to the end is observed rather than measured.
  // Where IntersectionObserver is unavailable the `+10` affordance stays the whole mechanism.
  useEffect(() => {
    const node = sentinelRef.current
    if (!hasMore || !node || typeof IntersectionObserver === 'undefined') return

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) revealMore()
      },
      { rootMargin: `${SOURCE_PREFETCH_DISTANCE_PX}px` }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasMore, revealMore])

  return (
    <div
      className={styles.rail}
      data-empty-reason={emptyReason ?? undefined}
      data-loading={isLoading}
      data-sara-chat-pane="sources"
      data-source-count={sources.length}
    >
      <div className={styles.header}>
        {/* SplitLayout supplies the title and close action in its phone drawer. */}
        {!inDrawer ? (
          <div className={styles.headerRow}>
            <h2 className={styles.heading}>{t('screen.sourcesLabel')}</h2>
            <Button
              aria-label={t('screen.closeSourcesLabel')}
              icon="action.close"
              iconOnly
              onClick={onClose}
              size="xs"
              variant="ghost"
            />
          </div>
        ) : null}

        <SegmentedControl
          fullWidth
          label={t('sources.kinds.groupLabel')}
          onValueChange={(next) => selectKind(next as SourceKindFilter)}
          options={SOURCE_KIND_FILTERS.map((option) => ({
            value: option,
            label: t(`sources.kinds.${option}`),
            count: counts[option],
            countLabel: t('sources.kinds.countLabel', { count: counts[option] }),
          }))}
          semantics="group"
          size="compact"
          value={kind}
        />
      </div>

      <div className={styles.body}>
        {isLoading ? (
          <div aria-hidden="true" className={styles.list}>
            {[0, 1, 2, 3].map((row) => (
              <span className={styles.skeletonRow} key={row}>
                <Skeleton size="sm" />
                <Skeleton size="xs" />
              </span>
            ))}
          </div>
        ) : null}
        {isLoading ? (
          <p aria-busy="true" className={styles.visuallyHidden} role="status">
            <span>{t('sources.loading')}</span>
          </p>
        ) : (
          <>
            {emptyReason === 'no_turn_selected' ? (
              <p className={styles.empty} role="status">
                {t('sources.empty.noTurnSelected')}
              </p>
            ) : null}

            {emptyReason === 'no_sources' ? (
              <p className={styles.empty} role="status">
                {t('sources.empty.noSources')}
              </p>
            ) : null}

            {emptyReason === 'partial_coverage' ? (
              <GapPanel
                className={styles.gaps}
                items={gapItems}
                note={
                  partialCoverageDetail ??
                  (gapItems.length > 0 ? null : t('sources.empty.partialCoverage'))
                }
                onRetry={onRetryCoverage}
              />
            ) : null}

            {visible.length > 0 ? (
              <ul className={styles.list}>
                {visible.map((source) => (
                  <li key={source.id}>
                    <ListRow
                      divider="none"
                      leading={
                        <>
                          <span className={styles.visuallyHidden}>
                            {t('sources.row.number', { ordinal: source.ordinal })}
                          </span>
                          <span aria-hidden="true" className={styles.ordinal}>
                            #{source.ordinal}
                          </span>
                        </>
                      }
                      onClick={() => {
                        onSelectSource(source.id)
                        onOpenPeek(source.id)
                      }}
                      preview={source.excerpt}
                      selected={source.id === activeSourceId}
                      title={source.title}
                      trailing={<SaraIcon decorative name={sourceKindIcon(source)} size="xs" />}
                    >
                      {source.purpose === 'limitation' || source.purpose === 'exclusion' ? (
                        <span className={styles.rowPurpose}>
                          {t(`sources.row.purpose.${source.purpose}`)}
                        </span>
                      ) : null}
                    </ListRow>
                  </li>
                ))}
              </ul>
            ) : null}

            {hasMore ? <div className={styles.sentinel} ref={sentinelRef} /> : null}

            {visible.length === 0 ? null : hasMore ? (
              isLoadingMore ? (
                <p aria-busy="true" className={styles.loading} role="status">
                  <SaraIcon className={styles.loader} decorative name="status.running" size="xs" />
                  <span>{t('sources.more.loading', { count: revealCount })}</span>
                </p>
              ) : (
                <div className={styles.more}>
                  <Button onClick={revealMore} size="md" variant="ghost">
                    <span aria-hidden="true">+{revealCount}</span>
                    <span className={styles.visuallyHidden}>
                      {t('sources.more.action', { count: revealCount })}
                    </span>
                  </Button>
                </div>
              )
            ) : (
              <p className={styles.balance}>
                {kind === 'all'
                  ? t('sources.balance.all', {
                      total: counts.all,
                      emails: counts.email,
                      files: counts.file,
                      notes: counts.note,
                    })
                  : t('sources.balance.filtered', { shown: filtered.length, total: counts.all })}
              </p>
            )}
          </>
        )}
      </div>
    </div>
  )
}
