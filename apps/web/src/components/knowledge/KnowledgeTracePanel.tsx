'use client'

import { useCallback, useEffect, useState } from 'react'

import { Card, Badge, Button, PanelCard } from '@/design-system'

import {
  KnowledgeTraceApiError,
  listKnowledgeTraces,
  type KnowledgeTraceProjection,
  type KnowledgeTraceStageName,
} from '@/lib/api/knowledge-traces'
import { PanelState } from './units/PanelState'
import styles from './knowledge.module.css'

/**
 * Retrieval traces, redacted at the server.
 *
 * What a reader gets: which of the four stages ran, how much each returned, how complete the
 * record is, and which limitations the projector hit. What no reader gets, at any authority level:
 * the query, the stored results, or a raw trace id -- the projection simply does not contain them.
 *
 * `/operations/knowledge` is behind `AuthGuard` only while this data is manager-only by contract,
 * so an ordinary member seeing `blocked` here is the system working. The rest of the page keeps
 * rendering around it.
 */

const STAGE_ORDER: KnowledgeTraceStageName[] = ['lexical', 'vector', 'fused', 'selected']

const STAGE_LABELS: Record<KnowledgeTraceStageName, string> = {
  lexical: 'Keyword search',
  vector: 'Meaning search',
  fused: 'Merged ranking',
  selected: 'Handed to the model',
}

const CONSUMER_LABELS: Record<string, string> = {
  chat: 'Chat',
  ai_employee: 'AI colleague',
  semantic_search: 'Semantic search',
  workflow: 'Workflow',
  builder_preview: 'Builder preview',
  unknown: 'Unrecognised consumer',
}

const COVERAGE_LABELS: Record<string, string> = {
  complete: 'All four stages recorded',
  partial: 'Some stages were not recorded',
  unavailable: 'No stage was recorded',
}

const STAGE_STATUS_LABELS: Record<string, string> = {
  available: 'ran',
  empty: 'ran, returned nothing',
  unavailable: 'not recorded',
  invalid: 'recorded unreadably',
}

function label(map: Record<string, string>, code: string): string {
  return map[code] ?? code
}

function formatInstant(value: string | null): string {
  if (!value) return 'time unknown'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return `${date.toISOString().slice(0, 16).replace('T', ' ')}Z`
}

export interface KnowledgeTracePanelProps {
  loadTraces?: typeof listKnowledgeTraces
  limit?: number
}

function TraceCard({ trace }: { trace: KnowledgeTraceProjection }) {
  return (
    <Card size="sm" data-testid="knowledge-trace-row">
      <div className="flex flex-wrap items-center gap-2">
        <Badge size="xs" icon={false}>
          {label(CONSUMER_LABELS, trace.consumer_classification)}
        </Badge>
        <span className={`${styles.meta} text-sara-color-text-muted`}>
          {formatInstant(trace.created_at)}
        </span>
        <Badge size="xs" tone={trace.coverage.status === 'complete' ? 'success' : 'warning'}>
          {label(COVERAGE_LABELS, trace.coverage.status)}
        </Badge>
      </div>
      <dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2">
        {STAGE_ORDER.map((stage) => (
          <div key={stage} className={`${styles.text} flex items-baseline justify-between gap-2`}>
            <dt className="text-sara-color-text-muted">{STAGE_LABELS[stage]}</dt>
            <dd data-testid={`knowledge-trace-stage-${stage}`}>
              {trace.stages[stage].result_count} ·{' '}
              {label(STAGE_STATUS_LABELS, trace.stages[stage].status)}
            </dd>
          </div>
        ))}
      </dl>
      <p className={`${styles.meta} mt-2 text-sara-color-text-muted`}>
        {trace.selected_count} record{trace.selected_count === 1 ? '' : 's'} reached the model
        {trace.token_estimate === null
          ? ' · token estimate not recorded'
          : ` · about ${trace.token_estimate} tokens`}
      </p>
      <p
        className={`${styles.meta} mt-1 text-sara-color-text-muted`}
        data-testid="knowledge-trace-fingerprint"
      >
        The query itself is never stored here ({trace.query_fingerprint_status}).
      </p>
      {trace.coverage.limitations.length > 0 ? (
        <p
          className={`${styles.mono} mt-1 text-sara-color-text-muted`}
          data-testid="knowledge-trace-limitations"
        >
          limitations: {trace.coverage.limitations.join(', ')}
        </p>
      ) : null}
      {trace.errors.count > 0 ? (
        <p
          className={`${styles.meta} mt-1 text-sara-color-status-danger-text`}
          data-testid="knowledge-trace-errors"
        >
          {trace.errors.count} projection problem{trace.errors.count === 1 ? '' : 's'}:{' '}
          {trace.errors.codes.join(', ')}
        </p>
      ) : null}
      <p className={`${styles.mono} mt-1 text-sara-color-text-muted`}>
        {trace.trace_ref ?? 'trace reference unavailable'}
      </p>
    </Card>
  )
}

export function KnowledgeTracePanel({
  loadTraces = listKnowledgeTraces,
  limit = 5,
}: KnowledgeTracePanelProps) {
  const [traces, setTraces] = useState<KnowledgeTraceProjection[] | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [continuationRef, setContinuationRef] = useState<string | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<KnowledgeTraceApiError | Error | null>(null)

  const load = useCallback(async () => {
    setError(null)
    setTraces(null)
    try {
      const result = await loadTraces({ limit })
      setTraces(result.traces)
      setTruncated(result.truncated)
      setContinuationRef(result.continuation_ref)
    } catch (caught) {
      setError(
        caught instanceof Error ? caught : new Error('The retrieval traces could not be read.')
      )
    }
  }, [limit, loadTraces])

  useEffect(() => {
    void load()
  }, [load])

  const loadMore = useCallback(async () => {
    if (!continuationRef) return
    setLoadingMore(true)
    try {
      const next = await loadTraces({ limit, before: continuationRef })
      setTraces((current) => [...(current ?? []), ...next.traces])
      setTruncated(next.truncated)
      setContinuationRef(next.continuation_ref)
    } catch (caught) {
      setError(caught instanceof Error ? caught : new Error('The next page could not be read.'))
    } finally {
      setLoadingMore(false)
    }
  }, [continuationRef, limit, loadTraces])

  const kind = error instanceof KnowledgeTraceApiError ? error.kind : error ? 'failed' : null

  return (
    <PanelCard
      size="lg"
      data-testid="knowledge-trace-panel"
      title="Retrieval traces"
      description="Which retrieval stages ran for recent reads, and how much each returned. The query text and the retrieved records stay on the server; only stage counts and coverage are shown."
    >
      {kind === 'blocked' ? (
        <PanelState
          kind="blocked"
          testId="knowledge-trace-state"
          message="Retrieval traces are visible to workspace managers and platform admins only. The legacy trace records carry no per-user visibility, so I keep them closed rather than show you someone else's read. Everything else on this page is yours to see."
          code={error instanceof KnowledgeTraceApiError ? error.code : null}
        />
      ) : kind === 'unauthenticated' ? (
        <PanelState
          kind="blocked"
          testId="knowledge-trace-state"
          message="Your session has expired, so I could not read the traces. Sign in again and they will be here."
          code={error instanceof KnowledgeTraceApiError ? error.code : null}
        />
      ) : kind === 'not_wired' ? (
        <PanelState
          kind="not_wired"
          testId="knowledge-trace-state"
          message="Trace inspection is not switched on in this deployment. That is a wiring gap, not an empty workspace -- there may well be traces I simply cannot reach from here."
          code={error instanceof KnowledgeTraceApiError ? error.code : null}
          onRetry={() => void load()}
        />
      ) : kind === 'failed' ? (
        <PanelState
          kind="failed"
          testId="knowledge-trace-state"
          message={error?.message ?? 'The retrieval traces could not be read.'}
          code={error instanceof KnowledgeTraceApiError ? error.code : null}
          onRetry={() => void load()}
        />
      ) : traces === null ? (
        <PanelState
          kind="loading"
          testId="knowledge-trace-state"
          message="Reading the most recent retrieval traces…"
        />
      ) : traces.length === 0 ? (
        <PanelState
          kind="empty"
          testId="knowledge-trace-state"
          message="No retrieval trace has been recorded for this workspace yet. The surface is wired and reachable — there is simply nothing to show."
        />
      ) : (
        <>
          <div className="space-y-3">
            {traces.map((trace, index) => (
              <TraceCard key={`${trace.trace_ref ?? 'trace'}-${index}`} trace={trace} />
            ))}
          </div>
          {truncated ? (
            <div className="flex flex-col gap-2 border-t border-sara-color-border-quiet pt-3 sm:flex-row sm:items-center sm:justify-between">
              <p
                className={`${styles.meta} text-sara-color-text-muted`}
                data-testid="knowledge-trace-truncation"
              >
                Showing the {traces.length} most recent traces. Older traces are bounded from this
                view.
              </p>
              <Button
                variant="neutral"
                size="sm"
                loading={loadingMore}
                onClick={() => void loadMore()}
              >
                Load older traces
              </Button>
            </div>
          ) : (
            <p
              className={`${styles.meta} border-t border-sara-color-border-quiet pt-3 text-sara-color-text-muted`}
            >
              That is every recorded trace I can reach.
            </p>
          )}
        </>
      )}
    </PanelCard>
  )
}
