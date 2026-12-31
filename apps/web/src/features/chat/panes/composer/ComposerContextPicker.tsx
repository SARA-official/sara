'use client'

/**
 * "Kontext anhängen" (decided 2026-12-09, K1): records the next turn should carry as context.
 *
 * The list reads the owner's record search (`GET /api/search/records` through `onSearchContext`)
 * debounced, filtered by type on the server, a further page at a time while Core says more exist,
 * so a filter or the page size never hides a record without saying so. Picks are multi-select with
 * a check mark and show as pills in the box. Core's record search covers contacts, companies,
 * projects and initiatives and tasks; E-Mail, Notiz and Board have no search there yet, so they are
 * not offered rather than offered dead.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'

import { SaraIcon } from '@/design-system'

import { CONTEXT_TYPE_ICONS } from './composer-door'
import type {
  ComposerContextHit,
  ComposerContextPick,
  ComposerContextSearch,
  ComposerContextType,
} from './contract'
import styles from './ComposerPalette.module.css'

export type ComposerContextFilter = 'all' | 'contact' | 'company' | 'project' | 'task'

export const CONTEXT_FILTERS: readonly ComposerContextFilter[] = ['all', 'contact', 'company', 'project', 'task']

/** "Projekt" covers both planning records Core keeps: projects and initiatives. */
export const CONTEXT_FILTER_TYPES: Record<ComposerContextFilter, readonly ComposerContextType[]> = {
  all: ['contact', 'company', 'project', 'initiative', 'task'],
  contact: ['contact'],
  company: ['company'],
  project: ['project', 'initiative'],
  task: ['task'],
}

const SEARCH_DEBOUNCE_MS = 250
/** Core's record search accepts at most this many characters (`q.max(200)`). */
const MAX_QUERY_LENGTH = 200

interface ContextResult {
  items: ComposerContextHit[]
  hasMore: boolean
  nextOffset: number | null
}

/** The filter chips. Rendered by the palette above its search field, outside the scrolling list. */
export function ComposerContextFilters({
  filter,
  onFilterChange,
}: {
  filter: ComposerContextFilter
  onFilterChange: (filter: ComposerContextFilter) => void
}) {
  const t = useTranslations('chat')
  return (
    <div className={styles.filters} role="group" aria-label={t('composer.context.filterLabel')}>
      {CONTEXT_FILTERS.map((candidate) => (
        <button
          key={candidate}
          type="button"
          className={styles.filter}
          aria-pressed={candidate === filter}
          onClick={() => onFilterChange(candidate)}
        >
          {t(`composer.context.filters.${candidate}`)}
        </button>
      ))}
    </div>
  )
}

export interface ComposerContextListProps {
  active: boolean
  query: string
  filter: ComposerContextFilter
  search: ComposerContextSearch
  picks: readonly ComposerContextPick[]
  onTogglePick: (pick: ComposerContextPick) => void
}

export function ComposerContextList({ active, query, filter, search, picks, onTogglePick }: ComposerContextListProps) {
  const t = useTranslations('chat')
  const [result, setResult] = useState<ContextResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [failed, setFailed] = useState(false)
  const moreControllerRef = useRef<AbortController | null>(null)
  const trimmed = query.trim().slice(0, MAX_QUERY_LENGTH)
  const types = CONTEXT_FILTER_TYPES[filter]

  useEffect(() => {
    if (!active) return undefined
    const controller = new AbortController()
    moreControllerRef.current?.abort()
    /* Rows of the previous query or filter are not tappable while the new answer is on its way. */
    setResult(null)
    setLoading(true)
    setFailed(false)
    setLoadingMore(false)
    const timer = window.setTimeout(() => {
      search(trimmed, { types, offset: 0, signal: controller.signal })
        .then((page) => {
          if (controller.signal.aborted) return
          setResult(page)
          setLoading(false)
        })
        .catch(() => {
          if (controller.signal.aborted) return
          setFailed(true)
          setLoading(false)
        })
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [active, search, trimmed, types])

  const loadMore = () => {
    if (!result?.hasMore || result.nextOffset === null) return
    const controller = new AbortController()
    moreControllerRef.current = controller
    setLoadingMore(true)
    search(trimmed, { types, offset: result.nextOffset, signal: controller.signal })
      .then((page) => {
        if (controller.signal.aborted) return
        setResult((current) => ({
          items: [...(current?.items ?? []), ...page.items],
          hasMore: page.hasMore,
          nextOffset: page.nextOffset,
        }))
        setLoadingMore(false)
      })
      .catch(() => {
        if (controller.signal.aborted) return
        setFailed(true)
        setLoadingMore(false)
      })
  }

  const picked = useMemo(() => new Set(picks.map((pick) => `${pick.type}:${pick.id}`)), [picks])
  const items = result?.items ?? []

  return (
    <>
      <p className={styles.srOnly} role="status">
        {loading ? t('composer.context.loading') : t('composer.palette.resultCount', { count: items.length })}
      </p>
      {items.map((hit) => {
        const isPicked = picked.has(`${hit.type}:${hit.id}`)
        const typeLabel = t(`composer.context.types.${hit.type}`)
        return (
          <button
            key={`${hit.type}:${hit.id}`}
            type="button"
            className={styles.row}
            data-selected={isPicked ? 'true' : undefined}
            aria-pressed={isPicked}
            onClick={() => onTogglePick({ type: hit.type, id: hit.id, name: hit.name })}
          >
            <span className={styles.iconTile}>
              <SaraIcon name={CONTEXT_TYPE_ICONS[hit.type]} size="md" decorative />
            </span>
            <span className={styles.rowText}>
              <span className={styles.rowTitle}>{hit.name}</span>
              <span className={styles.rowDescription}>
                {hit.extra ? t('composer.context.rowDetail', { type: typeLabel, extra: hit.extra }) : typeLabel}
              </span>
            </span>
            {isPicked ? (
              <span className={styles.rowCheck}>
                <SaraIcon name="action.approve" size="md" decorative />
              </span>
            ) : null}
          </button>
        )
      })}
      {loading && items.length === 0 ? <p className={styles.unconfigured}>{t('composer.context.loading')}</p> : null}
      {failed ? <p className={styles.unconfigured}>{t('composer.context.failed')}</p> : null}
      {!loading && !failed && result && items.length === 0 ? (
        <p className={styles.unconfigured}>{t('composer.context.empty')}</p>
      ) : null}
      {result?.hasMore ? (
        <button type="button" className={styles.moreButton} onClick={loadMore} disabled={loadingMore}>
          {loadingMore ? t('composer.context.loadingMore') : t('composer.context.loadMore')}
        </button>
      ) : null}
    </>
  )
}
