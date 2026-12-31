'use client'

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import {
  AtomicContextApiError,
  atomicContextContradictions,
  atomicContextUnits,
  getAtomicContextForSubject,
  getAtomicContextPage,
  isAtomicContextV2,
  withAtomicContextUnits,
  type AtomicContextObjectType,
  type AtomicContextResult,
} from '@/lib/api/atomic-context'
import {
  AtomicContextPanel,
  type AtomicContextPanelVariant,
} from '@/components/knowledge/AtomicContextPanel'

export interface AtomicContextLoadInput {
  objectType: AtomicContextObjectType
  objectId: string
}

export interface AtomicContextBoundaryProps extends AtomicContextLoadInput {
  enabled: boolean
  legacyFallback: ReactNode
  variant?: AtomicContextPanelVariant
  loadContext?: (input: AtomicContextLoadInput) => Promise<AtomicContextResult>
  loadContextPage?: (
    objectRefId: string,
    options: { after?: string; limit?: number }
  ) => Promise<AtomicContextResult>
}

function errorMessage(error: unknown): string {
  if (error instanceof AtomicContextApiError) return error.message
  if (error instanceof Error && error.message.trim()) return error.message
  return 'Atomic context could not be loaded.'
}

/**
 * Merges a continuation page into the page already on screen. Version-agnostic: units and
 * contradictions are read through the accessors and written back into whichever slot the NEXT
 * page's version uses, so merging two v2 pages keeps `current`, the timeline, and both optional
 * sections instead of flattening them into a v1-shaped object.
 */
export function mergeAtomicContextPages(
  current: AtomicContextResult,
  next: AtomicContextResult
): AtomicContextResult {
  const units = new Map(
    atomicContextUnits(current).map((unit) => [unit.assertion.unit_id, unit] as const)
  )
  for (const unit of atomicContextUnits(next)) units.set(unit.assertion.unit_id, unit)

  const contradictions = new Map(
    atomicContextContradictions(current).map(
      (contradiction) => [contradiction.contradiction_group_id, contradiction] as const
    )
  )
  for (const contradiction of atomicContextContradictions(next)) {
    contradictions.set(contradiction.contradiction_group_id, contradiction)
  }

  const merged = withAtomicContextUnits(
    { ...next, subject_refs: current.subject_refs },
    [...units.values()],
    [...contradictions.values()]
  )
  if (!isAtomicContextV2(merged)) return merged

  const previousRelations = isAtomicContextV2(current) ? current.relations : undefined
  const nextRelations = merged.relations
  if (!previousRelations && !nextRelations) return merged

  const entries = new Map<string, NonNullable<typeof merged.relations>['entries'][number]>()
  for (const entry of [...(previousRelations?.entries ?? []), ...(nextRelations?.entries ?? [])]) {
    const key = JSON.stringify([
      entry.relation_class,
      entry.owner,
      entry.unit_id,
      entry.related_unit_id,
      entry.related_object_ref_id,
      entry.reason_code,
      entry.observed_at,
    ])
    entries.set(key, entry)
  }

  const states = [previousRelations?.coverage.state, nextRelations?.coverage.state]
  const state: 'complete' | 'partial' | 'unknown' =
    states.includes(undefined) || states.includes('unknown')
      ? 'unknown'
      : states.includes('partial')
        ? 'partial'
        : 'complete'
  const limitations = new Set([
    ...(previousRelations?.limitations ?? []),
    ...(nextRelations?.limitations ?? []),
  ])
  if (!previousRelations || !nextRelations) limitations.add('RELATION_PAGE_NOT_LOADED')
  // The same object-level candidate may appear on both pages. Omission counts here count page
  // occurrences, not unique unseen edges; the complete state is possible only when both are zero.
  return {
    ...merged,
    relations: {
      schema: 'sara.semantic-unit-relation-view-result.v1',
      entries: [...entries.values()],
      coverage: {
        state,
        scanned_count:
          (previousRelations?.coverage.scanned_count ?? 0) +
          (nextRelations?.coverage.scanned_count ?? 0),
        returned_count: entries.size,
        omitted_count:
          (previousRelations?.coverage.omitted_count ?? 0) +
          (nextRelations?.coverage.omitted_count ?? 0),
      },
      limitations: [...limitations],
    },
  }
}

export function AtomicContextBoundary({
  enabled,
  objectType,
  objectId,
  legacyFallback,
  variant = 'card',
  loadContext = getAtomicContextForSubject,
  loadContextPage = getAtomicContextPage,
}: AtomicContextBoundaryProps) {
  const [context, setContext] = useState<AtomicContextResult | null>(null)
  const [mode, setMode] = useState<'loading' | 'ready' | 'error' | 'disabled'>('loading')
  const [message, setMessage] = useState<string | null>(null)
  const [retryKey, setRetryKey] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const [continuationError, setContinuationError] = useState<string | null>(null)

  useEffect(() => {
    if (!enabled) return
    let active = true
    setMode('loading')
    setContext(null)
    setMessage(null)
    setContinuationError(null)

    void loadContext({ objectType, objectId })
      .then((response) => {
        if (!active) return
        setContext(response)
        setMode('ready')
      })
      .catch((error: unknown) => {
        if (!active) return
        setMode(error instanceof AtomicContextApiError && error.disabled ? 'disabled' : 'error')
        setMessage(errorMessage(error))
      })

    return () => {
      active = false
    }
  }, [enabled, loadContext, objectId, objectType, retryKey])

  const retry = useCallback(() => setRetryKey((value) => value + 1), [])
  const loadMore = useCallback(async () => {
    if (!context?.continuation_ref || loadingMore) return
    const objectRefId = context.subject_refs[0]?.object_ref_id
    if (!objectRefId) return

    setLoadingMore(true)
    setContinuationError(null)
    try {
      const next = await loadContextPage(objectRefId, {
        after: context.continuation_ref,
        limit: 20,
      })
      setContext((current) => (current ? mergeAtomicContextPages(current, next) : next))
    } catch (error) {
      if (error instanceof AtomicContextApiError && (error.disabled || error.status === 404)) {
        setContext(null)
        setMode(error.disabled ? 'disabled' : 'error')
        setMessage(errorMessage(error))
        return
      }
      setContinuationError(errorMessage(error))
    } finally {
      setLoadingMore(false)
    }
  }, [context, loadContextPage, loadingMore])

  if (!enabled) return <>{legacyFallback}</>

  const showLegacyFallback = mode !== 'ready' || Boolean(continuationError)
  return (
    <div className="min-w-0 space-y-4">
      <AtomicContextPanel
        mode={mode}
        context={context}
        message={message}
        onRetry={mode === 'error' || mode === 'disabled' ? retry : undefined}
        onLoadMore={context?.continuation_ref ? loadMore : undefined}
        loadingMore={loadingMore}
        continuationError={continuationError}
        variant={variant}
      />
      {showLegacyFallback ? legacyFallback : null}
    </div>
  )
}
