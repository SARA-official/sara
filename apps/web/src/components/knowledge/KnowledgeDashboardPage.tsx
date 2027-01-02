'use client'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { OperationsPage } from '@/app/operations/_parts/OperationsParts'
import {
  Alert,
  Badge,
  Button,
  Card,
  PanelCard,
  Skeleton,
  StatTile,
  StateNotice,
} from '@/design-system'
import {
  getKnowledgeOverview,
  getKnowledgeRecordOriginPage,
  listKnowledgeEmbeddingBatches,
  listKnowledgeJobs,
  type KnowledgeEmbeddingBatchRow,
  type KnowledgeJobRow,
  type KnowledgeOverview,
  type KnowledgeRecordOriginPage,
} from '@/lib/api/knowledge'
import { readUnitGeneratedDisclosure } from '@/lib/knowledge/unit-generated-disclosure'

import { KnowledgeBackfillPanel } from '@/components/knowledge/KnowledgeBackfillPanel'
import { KnowledgeSemanticStatusPanel } from '@/components/knowledge/KnowledgeSemanticStatusPanel'
import { KnowledgeTracePanel } from '@/components/knowledge/KnowledgeTracePanel'
import { KnowledgeUnitInspectorPanel } from '@/components/knowledge/KnowledgeUnitInspectorPanel'
import styles from './knowledge.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const DESCRIPTION =
  'Canonical AI knowledge records, freshness, retrieval traces, and background generation jobs.'

const ACTIVE_REFRESH_INTERVAL_MS = 3000
const IDLE_REFRESH_INTERVAL_MS = 12000

type OriginBrowseState = {
  status: 'loading' | 'loaded' | 'error'
  page: KnowledgeRecordOriginPage | null
  pageNumber: number
  cursors: Array<string | null>
  error: string | null
}

const isReading = (state: OriginBrowseState) => state.status === 'loading'
const hasFailed = (state: OriginBrowseState) => state.status === 'error'

type WriterControl = KnowledgeOverview['by_primary_entity_type'][number]['writer_control']

function isUnreadable(
  control: WriterControl
): control is Extract<NonNullable<WriterControl>, { state: 'error' }> {
  return control?.state === 'error'
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat('de-DE').format(value)
}

function formatTs(value: string | null): string {
  if (!value) return 'n/a'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'n/a'
  return formatDisplayStamp(null, date, undefined, { style: STAMP.full })
}

function getBatchPhase(batch: KnowledgeEmbeddingBatchRow): string | null {
  const phase = batch.metadata_json?.phase
  return typeof phase === 'string' && phase ? phase : null
}

function getJobMetadataNumber(job: KnowledgeJobRow, key: string): number | null {
  const value = job.metadata_json?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function getRelatedBatch(
  job: KnowledgeJobRow,
  batches: KnowledgeEmbeddingBatchRow[]
): KnowledgeEmbeddingBatchRow | null {
  return batches.find((batch) => batch.knowledge_job_id === job.id) || null
}

export function KnowledgeDashboardPage() {
  const [overview, setOverview] = useState<KnowledgeOverview | null>(null)
  const [jobs, setJobs] = useState<KnowledgeJobRow[]>([])
  const [embeddingBatches, setEmbeddingBatches] = useState<KnowledgeEmbeddingBatchRow[]>([])
  const [loading, setLoading] = useState(true)
  const [reloading, setReloading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [lastLoadedAt, setLastLoadedAt] = useState<string | null>(null)
  /* The instant, not the rendered string: the status panel needs an age to call the view stale. */
  const [lastLoadedInstant, setLastLoadedInstant] = useState<Date | null>(null)
  const [openOriginFamily, setOpenOriginFamily] = useState<string | null>(null)
  const [originPages, setOriginPages] = useState<Record<string, OriginBrowseState>>({})

  const loadOriginPage = useCallback(
    async (
      family: string,
      cursor: string | null,
      pageNumber: number,
      cursors: Array<string | null>
    ) => {
      setOriginPages((current) => ({
        ...current,
        [family]: {
          status: 'loading',
          page: current[family]?.page || null,
          pageNumber,
          cursors,
          error: null,
        },
      }))
      try {
        const page = await getKnowledgeRecordOriginPage(family, cursor)
        setOriginPages((current) => ({
          ...current,
          [family]: { status: 'loaded', page, pageNumber, cursors, error: null },
        }))
      } catch (err) {
        setOriginPages((current) => ({
          ...current,
          [family]: {
            status: 'error',
            page: current[family]?.page || null,
            pageNumber,
            cursors,
            error: err instanceof Error ? err.message : 'Failed to load current record origins',
          },
        }))
      }
    },
    []
  )

  const toggleOriginFamily = useCallback(
    (family: string) => {
      if (openOriginFamily === family) {
        setOpenOriginFamily(null)
        return
      }
      setOpenOriginFamily(family)
      if (!originPages[family]) {
        void loadOriginPage(family, null, 1, [null])
      }
    },
    [loadOriginPage, openOriginFamily, originPages]
  )

  const navigateOriginFamily = useCallback(
    (family: string, cursor: string | null, pageNumber: number, cursors: Array<string | null>) => {
      void loadOriginPage(family, cursor, pageNumber, cursors)
    },
    [loadOriginPage]
  )

  const load = useCallback(async (mode: 'initial' | 'reload' = 'reload') => {
    if (mode === 'initial') {
      setLoading(true)
    } else {
      setReloading(true)
    }
    setError(null)
    try {
      const [nextOverview, nextJobs, nextEmbeddingBatches] = await Promise.all([
        getKnowledgeOverview(),
        listKnowledgeJobs({ limit: 20 }),
        listKnowledgeEmbeddingBatches(12),
      ])
      setOverview(nextOverview)
      setJobs(nextJobs)
      setEmbeddingBatches(nextEmbeddingBatches)
      setLastLoadedAt(new Date().toISOString())
      setLastLoadedInstant(new Date())
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load knowledge dashboard')
    } finally {
      setLoading(false)
      setReloading(false)
    }
  }, [])

  useEffect(() => {
    void load('initial')
  }, [load])

  const activeJob = useMemo(
    () =>
      jobs.find((job) => job.status === 'pending' || job.status === 'running') ||
      embeddingBatches.find((batch) => batch.status === 'pending' || batch.status === 'running') ||
      null,
    [embeddingBatches, jobs]
  )

  const refreshIntervalMs = activeJob ? ACTIVE_REFRESH_INTERVAL_MS : IDLE_REFRESH_INTERVAL_MS

  useEffect(() => {
    const timer = window.setInterval(() => void load(), refreshIntervalMs)
    return () => window.clearInterval(timer)
  }, [load, refreshIntervalMs])

  if (loading && !overview) {
    return (
      <OperationsPage wide title="Knowledge Dashboard" description={DESCRIPTION}>
        <div
          className={styles.stack}
          role="status"
          aria-busy="true"
          aria-label="Reading the knowledge dashboard"
        >
          <div className={styles.metrics}>
            {Array.from({ length: 8 }, (_, index) => (
              <Card key={index} size="sm">
                <div className={styles.stackTight}>
                  <div className="w-1/2">
                    <Skeleton size="xs" />
                  </div>
                  <div className="w-1/3">
                    <Skeleton size="sm" />
                  </div>
                </div>
              </Card>
            ))}
          </div>
          <Card>
            <div className={styles.stack}>
              <div className="w-1/3">
                <Skeleton size="sm" />
              </div>
              <Skeleton size="lg" />
              <Skeleton size="lg" />
            </div>
          </Card>
        </div>
      </OperationsPage>
    )
  }

  if (error || !overview) {
    /*
     * A failed overview read used to blank the whole page. It must not: the Unit, source and trace
     * sections below read their own endpoints and are perfectly capable of answering. This is the
     * `partial` state -- one section is down, named, with a retry, and the rest still works.
     */
    return (
      <OperationsPage wide title="Knowledge Dashboard" description={DESCRIPTION}>
        <div className={styles.page} data-testid="knowledge-dashboard-partial">
          <Alert
            tone="danger"
            icon="status.danger"
            title="Knowledge metrics unavailable"
            description={`${error || 'No data returned from the knowledge API.'} The sections below read their own sources and are still live.`}
          >
            <Button variant="neutral" size="sm" onClick={() => void load()}>
              Retry
            </Button>
          </Alert>
          {/*
           * The status panel is fed by the overview read that just failed, so it cannot render its
           * scope, passive scopes or workload numbers. Dropping the section would tell the reader
           * this page has no such thing; naming it tells them it exists and is not loaded.
           */}
          <Card data-testid="knowledge-status-placeholder" data-state="not-loaded">
            <StateNotice
              kind="partial"
              message="Semantic memory status — scope, passive scopes, workload, cost and errors — is not loaded. It reads from the same metrics call that just failed, so I would rather say nothing about it than guess."
              action={{ label: 'Try again', onAction: () => void load() }}
            />
          </Card>
          <KnowledgeUnitInspectorPanel />
          <KnowledgeTracePanel />
        </div>
      </OperationsPage>
    )
  }

  return (
    <OperationsPage
      wide
      title="Knowledge Dashboard"
      description={DESCRIPTION}
      actions={
        <>
          <Button variant="neutral" size="sm" leadingIcon="action.search" asChild>
            <Link href="/search">Open Semantic Search</Link>
          </Button>
          <Button variant="neutral" size="sm" asChild>
            <Link href="/operations/communication">Open Communication View</Link>
          </Button>
          <Button
            size="sm"
            leadingIcon="action.refresh"
            onClick={() => void load()}
            loading={reloading}
          >
            Reload View
          </Button>
        </>
      }
    >
      <div className={`${styles.meta} ${styles.spread} text-sara-color-text-muted`}>
        <span>
          {lastLoadedAt
            ? `Last updated: ${formatDisplayStamp(null, lastLoadedAt, undefined, { style: STAMP.full })}`
            : 'Waiting for first dashboard refresh...'}
        </span>
        <span>
          Reload View refreshes dashboard data only. Use refresh or backfill jobs to generate new
          knowledge.
        </span>
      </div>

      <PanelCard
        size="lg"
        title="Embedding Runtime"
        description="Embeddings are generated only for tenant-visible knowledge records. Contact records may use mail aggregates, never mail content."
      >
        <div className="flex flex-wrap items-center gap-2">
          <Badge size="xs" tone={overview.embedding_runtime.ready ? 'success' : 'warning'}>
            {overview.embedding_runtime.ready ? 'Embeddings enabled' : 'Embeddings disabled'}
          </Badge>
          {overview.embedding_runtime.model ? (
            <Badge size="xs" icon={false}>
              {overview.embedding_runtime.model}
            </Badge>
          ) : null}
        </div>
        <p className={`${styles.text} text-sara-color-text-muted`}>
          {overview.embedding_runtime.ready
            ? `An active ${overview.embedding_runtime.provider || 'embedding'} runtime is available for this user. New eligible records can generate vectors.`
            : overview.embedding_runtime.reason === 'no_active_embedding_runtime'
              ? 'No active embedding runtime is available for this user, so vector generation is skipped.'
              : 'No authenticated user context was available for embedding generation.'}
        </p>
        <p className={`${styles.meta} text-sara-color-text-muted`}>
          Policy: {overview.embedding_runtime.policy.replace(/_/g, ' ')}.
        </p>
      </PanelCard>

      <div className={styles.metrics}>
        <StatTile
          label="Current Records"
          value={formatNumber(overview.current_records)}
          hint={`${formatNumber(overview.total_records)} total canonical records`}
        />
        <StatTile
          label="Stale Current"
          value={formatNumber(overview.stale_current_records)}
          hint={`${formatNumber(overview.fresh_current_records)} still fresh`}
        />
        <StatTile
          label="Current Embeddings"
          value={formatNumber(overview.current_embeddings)}
          hint={`${formatNumber(overview.total_embeddings)} total vector rows`}
        />
        <StatTile
          label="Retrieval Traces"
          value={formatNumber(overview.total_traces)}
          hint={`Latest generation: ${formatTs(overview.latest_generated_at)}`}
        />
      </div>

      <div className={styles.metrics}>
        <StatTile
          label="Running Jobs"
          value={formatNumber(overview.jobs.running)}
          hint={`${formatNumber(overview.jobs.pending)} pending`}
        />
        <StatTile
          label="Completed Jobs"
          value={formatNumber(overview.jobs.completed)}
          hint={`${formatNumber(overview.jobs.failed)} failed`}
        />
        <StatTile
          label="Refresh Jobs"
          value={formatNumber(overview.jobs.refresh_entity)}
          hint="entity refresh runs"
        />
        <StatTile
          label="Backfill Jobs"
          value={formatNumber(overview.jobs.backfill_legacy)}
          hint={`${formatNumber(overview.invalidated_records)} invalidated records`}
        />
      </div>

      <div className={styles.metrics}>
        <StatTile
          label="Embedding Batches"
          value={formatNumber(overview.embedding_batches.total)}
          hint={`${formatNumber(overview.embedding_batches.running)} running`}
        />
        <StatTile
          label="Completed Batches"
          value={formatNumber(overview.embedding_batches.completed)}
          hint={`${formatNumber(overview.embedding_batches.failed)} failed`}
        />
        <StatTile
          label="Pending Batches"
          value={formatNumber(overview.embedding_batches.pending)}
          hint={`${formatNumber(overview.embedding_batches.cancelled)} cancelled`}
        />
        <StatTile
          label="Embedded Records"
          value={formatNumber(overview.current_embeddings)}
          hint="records with current vectors"
        />
      </div>

      <KnowledgeSemanticStatusPanel
        load={{
          runningJobs: overview.jobs.running,
          pendingJobs: overview.jobs.pending,
          failedJobs: overview.jobs.failed,
          embeddingsReady: overview.embedding_runtime.ready,
          embeddingModel: overview.embedding_runtime.model,
          embeddingPolicy: overview.embedding_runtime.policy,
          currentEmbeddings: overview.current_embeddings,
        }}
        lastLoadedAt={lastLoadedInstant}
        refreshIntervalMs={refreshIntervalMs}
      />

      <KnowledgeUnitInspectorPanel />

      <KnowledgeTracePanel />

      <KnowledgeBackfillPanel />

      <div className={styles.columns}>
        <PanelCard
          size="lg"
          title="Current Coverage by Record Type"
          description="Which canonical AI artifacts already exist and how many of them are stale."
        >
          {overview.by_record_type.length === 0 ? (
            <StateNotice kind="empty" message="No canonical knowledge records yet." />
          ) : (
            overview.by_record_type.map((row) => (
              <Card key={row.key} size="sm" className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className={styles.strong}>{row.key}</div>
                  <div className={`${styles.meta} text-sara-color-text-muted`}>
                    {formatNumber(row.current_records)} current ·{' '}
                    {formatNumber(row.stale_current_records)} stale
                  </div>
                </div>
                <Badge size="xs" icon={false}>
                  {formatNumber(row.total_records)}
                </Badge>
              </Card>
            ))
          )}
        </PanelCard>

        <PanelCard
          size="lg"
          title="Current Coverage by Primary Entity"
          description="Which business entities already have canonical AI knowledge attached."
        >
          {overview.by_primary_entity_type.length === 0 ? (
            <StateNotice kind="empty" message="No scoped AI knowledge records yet." />
          ) : (
            overview.by_primary_entity_type.map((row) => (
              <Card
                key={row.key}
                size="sm"
                className="space-y-3"
                data-testid={`knowledge-origin-family-${row.key}`}
              >
                <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    <div className={styles.strong}>{row.key}</div>
                    <div className={`${styles.meta} text-sara-color-text-muted`}>
                      {formatNumber(row.current_records)} current ·{' '}
                      {formatNumber(row.stale_current_records)} stale
                    </div>
                    {row.writer_control?.state === 'available' &&
                      row.writer_control.stage !== 'legacy_primary' && (
                        <div className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
                          Writer stage: {row.writer_control.stage.replace(/_/g, ' ')}
                        </div>
                      )}
                    {row.writer_control?.state === 'unknown' && (
                      <div
                        role="status"
                        className={`${styles.meta} mt-1 text-sara-color-text-muted`}
                      >
                        Writer stage unavailable: control is not configured.
                      </div>
                    )}
                    {isUnreadable(row.writer_control) && (
                      <div
                        role="status"
                        className={`${styles.meta} mt-1 text-sara-color-status-danger-text`}
                      >
                        Writer stage could not be read ({row.writer_control.code}).
                      </div>
                    )}
                    {row.writer_control?.state === 'not_applicable' && (
                      <div className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
                        Writer stage not applicable to unscoped records.
                      </div>
                    )}
                    {!row.writer_control && (
                      <div
                        role="status"
                        className={`${styles.meta} mt-1 text-sara-color-text-muted`}
                      >
                        Writer stage was not included in this overview response.
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-col items-start gap-2 sm:items-end">
                    <Badge size="xs" icon={false}>
                      {formatNumber(row.total_records)}
                    </Badge>
                    <Button
                      variant="neutral"
                      size="sm"
                      aria-expanded={openOriginFamily === row.key}
                      onClick={() => toggleOriginFamily(row.key)}
                    >
                      {openOriginFamily === row.key ? 'Hide record origins' : 'View record origins'}
                    </Button>
                  </div>
                </div>
                {!originPages[row.key] ? (
                  <p
                    className={`${styles.meta} text-sara-color-text-muted`}
                    data-state="not-loaded"
                  >
                    <span data-testid="knowledge-origin-not-loaded">
                      Current record origins are not loaded. Overview currently reports{' '}
                      {formatNumber(row.current_records)} current.
                    </span>
                  </p>
                ) : null}
                {openOriginFamily === row.key && originPages[row.key] ? (
                  <div className="space-y-3 border-t border-sara-color-border-quiet pt-3">
                    {isReading(originPages[row.key]) ? (
                      <div
                        className={styles.stackTight}
                        role="status"
                        aria-busy="true"
                        aria-label="Reading current record origins"
                      >
                        <Skeleton size="lg" />
                        <Skeleton size="lg" />
                      </div>
                    ) : null}
                    {hasFailed(originPages[row.key]) ? (
                      <Alert
                        tone="danger"
                        density="compact"
                        icon="status.danger"
                        title={originPages[row.key].error}
                      >
                        <div className="flex flex-wrap gap-2">
                          {originPages[row.key].pageNumber > 1 ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => navigateOriginFamily(row.key, null, 1, [null])}
                            >
                              Return to first page
                            </Button>
                          ) : null}
                          <Button
                            variant="neutral"
                            size="sm"
                            onClick={() =>
                              navigateOriginFamily(
                                row.key,
                                originPages[row.key].cursors.at(-1) || null,
                                originPages[row.key].pageNumber,
                                originPages[row.key].cursors
                              )
                            }
                          >
                            Retry this page
                          </Button>
                        </div>
                      </Alert>
                    ) : null}
                    {originPages[row.key].status === 'loaded' && originPages[row.key].page ? (
                      <>
                        <div
                          className={`${styles.meta} flex flex-col gap-2 text-sara-color-text-muted sm:flex-row sm:items-center sm:justify-between`}
                        >
                          <span>
                            Page {originPages[row.key].pageNumber} · live current records read{' '}
                            {formatTs(originPages[row.key].page!.observed_at)}
                          </span>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              navigateOriginFamily(
                                row.key,
                                originPages[row.key].cursors.at(-1) || null,
                                originPages[row.key].pageNumber,
                                originPages[row.key].cursors
                              )
                            }
                          >
                            Refresh this page
                          </Button>
                        </div>
                        {originPages[row.key].page!.records.length === 0 ? (
                          <StateNotice
                            kind="empty"
                            data-state="empty-page"
                            message="No current records were returned for this page."
                          />
                        ) : (
                          <ul className="space-y-2">
                            {originPages[row.key].page!.records.map((record) => {
                              const unitOrigin = readUnitGeneratedDisclosure({
                                projection_origin: record.projection_origin,
                              })
                              return (
                                <li
                                  key={record.id}
                                  className="flex min-w-0 flex-col gap-1 border-t border-sara-color-border-quiet pt-2 sm:flex-row sm:items-center sm:justify-between"
                                >
                                  <div className="min-w-0 break-words">
                                    <span className={styles.strong}>{record.record_type}</span>
                                    {record.primary_entity_id ? (
                                      <span className="text-sara-color-text-muted">
                                        {' '}
                                        · {row.key} {record.primary_entity_id}
                                      </span>
                                    ) : null}
                                    <div className={`${styles.meta} text-sara-color-text-muted`}>
                                      Record ID {record.id}
                                    </div>
                                  </div>
                                  {unitOrigin ? (
                                    <Badge size="xs" icon={false} className="w-fit shrink-0">
                                      Unit-generated
                                    </Badge>
                                  ) : record.projection_origin !== null ? (
                                    <Badge size="xs" icon={false} className="w-fit shrink-0">
                                      Unknown origin
                                    </Badge>
                                  ) : null}
                                </li>
                              )
                            })}
                          </ul>
                        )}
                        <div className="flex flex-wrap gap-2">
                          {originPages[row.key].pageNumber > 1 ? (
                            <>
                              <Button
                                variant="neutral"
                                size="sm"
                                onClick={() =>
                                  navigateOriginFamily(
                                    row.key,
                                    originPages[row.key].cursors.at(-2) || null,
                                    originPages[row.key].pageNumber - 1,
                                    originPages[row.key].cursors.slice(0, -1)
                                  )
                                }
                              >
                                Previous page
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => navigateOriginFamily(row.key, null, 1, [null])}
                              >
                                Return to first page
                              </Button>
                            </>
                          ) : null}
                          {originPages[row.key].page!.next_cursor ? (
                            <Button
                              variant="neutral"
                              size="sm"
                              onClick={() =>
                                navigateOriginFamily(
                                  row.key,
                                  originPages[row.key].page!.next_cursor,
                                  originPages[row.key].pageNumber + 1,
                                  [
                                    ...originPages[row.key].cursors,
                                    originPages[row.key].page!.next_cursor,
                                  ]
                                )
                              }
                            >
                              Next page
                            </Button>
                          ) : (
                            <p className={`${styles.meta} self-center text-sara-color-text-muted`}>
                              No next page was returned for this live view.
                            </p>
                          )}
                        </div>
                      </>
                    ) : null}
                  </div>
                ) : null}
              </Card>
            ))
          )}
        </PanelCard>
      </div>

      <PanelCard
        size="lg"
        title="Recent Embedding Batches"
        description="Segmented OpenAI Batch runs for semantic-memory embeddings. Parent batches appear immediately; segments are emitted as each 1% or 10% chunk fills."
      >
        {embeddingBatches.length === 0 ? (
          <StateNotice kind="empty" message="No embedding batches yet." />
        ) : (
          embeddingBatches.map((batch) => (
            <Card key={batch.id} size="sm">
              <div className="flex flex-wrap items-center gap-2">
                <Badge size="xs" tone={batch.status === 'failed' ? 'danger' : 'neutral'}>
                  {batch.status}
                </Badge>
                <Badge size="xs" icon={false}>
                  {batch.scope}
                </Badge>
                {getBatchPhase(batch) ? (
                  <Badge size="xs" icon={false}>
                    {getBatchPhase(batch)?.replace(/_/g, ' ')}
                  </Badge>
                ) : null}
                <Badge size="xs" icon={false}>
                  {batch.progress_percentage}%
                </Badge>
                <Badge size="xs" icon={false}>
                  {formatNumber(batch.processed_records)} / {formatNumber(batch.eligible_records)}{' '}
                  records
                </Badge>
                <Badge size="xs" icon={false}>
                  {formatNumber(batch.completed_segments)} / {formatNumber(batch.total_segments)}{' '}
                  segments
                </Badge>
              </div>
              <div className={`${styles.mono} mt-2`}>{batch.id}</div>
              <div className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
                embedded: {formatNumber(batch.embedded_records)} · failed:{' '}
                {formatNumber(batch.failed_records)} · model: {batch.embedding_model}
              </div>
              <div className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
                started: {formatTs(batch.started_at)} · finished: {formatTs(batch.finished_at)}
              </div>
              {batch.error_message ? (
                <div className={`${styles.meta} mt-1 text-sara-color-status-danger-text`}>
                  {batch.error_message}
                </div>
              ) : null}
            </Card>
          ))
        )}
      </PanelCard>

      <PanelCard
        size="lg"
        title="Recent Knowledge Jobs"
        description="Background refresh and backfill runs for canonical knowledge generation."
      >
        {jobs.length === 0 ? (
          <StateNotice kind="empty" message="No knowledge jobs yet." />
        ) : (
          jobs.map((job) => (
            <Card key={job.id} size="sm">
              <div className="flex flex-wrap items-center gap-2">
                <Badge size="xs" tone={job.status === 'failed' ? 'danger' : 'neutral'}>
                  {job.status}
                </Badge>
                <Badge size="xs" icon={false}>
                  {job.job_type}
                </Badge>
                <Badge size="xs" icon={false}>
                  {job.progress_percentage}%
                </Badge>
                <Badge size="xs" icon={false}>
                  {formatNumber(job.processed_items)} / {formatNumber(job.total_items || 0)} items
                </Badge>
              </div>
              <div className={`${styles.mono} mt-2`}>{job.id}</div>
              <div className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
                entity: {job.entity_type || 'global'} {job.entity_id ? `· ${job.entity_id}` : ''}
              </div>
              {(() => {
                const processingMode =
                  typeof job.metadata_json?.processing_mode === 'string'
                    ? String(job.metadata_json.processing_mode)
                    : null
                const relatedBatch = getRelatedBatch(job, embeddingBatches)
                const buffered = getJobMetadataNumber(job, 'embedding_buffered_records')
                const segmentSize = getJobMetadataNumber(job, 'embedding_segment_size')
                const staged = getJobMetadataNumber(job, 'embedding_staged_records')
                const createdSegments = getJobMetadataNumber(job, 'embedding_created_segments')
                const totalSegments = getJobMetadataNumber(job, 'embedding_total_segments')

                if (processingMode !== 'batch' && !relatedBatch) return null

                return (
                  <div
                    className={`${styles.meta} mt-2 space-y-1 border-t border-sara-color-border-quiet pt-2 text-sara-color-text-muted`}
                  >
                    <div className={`${styles.strong} text-sara-color-text-primary`}>
                      Embedding progress
                    </div>
                    <div>mode: {processingMode || 'n/a'}</div>
                    {buffered !== null && segmentSize !== null ? (
                      <div>
                        buffering next segment: {formatNumber(buffered)} /{' '}
                        {formatNumber(segmentSize)} records
                      </div>
                    ) : null}
                    {staged !== null ? (
                      <div>staged for batching: {formatNumber(staged)} records</div>
                    ) : null}
                    {createdSegments !== null && totalSegments !== null ? (
                      <div>
                        created segments: {formatNumber(createdSegments)} /{' '}
                        {formatNumber(totalSegments)}
                      </div>
                    ) : null}
                    {relatedBatch ? (
                      <>
                        <div>
                          batch phase:{' '}
                          {(getBatchPhase(relatedBatch) || relatedBatch.status).replace(/_/g, ' ')}
                        </div>
                        <div>
                          batch records: {formatNumber(relatedBatch.processed_records)} /{' '}
                          {formatNumber(relatedBatch.eligible_records)}
                        </div>
                        <div>
                          batch segments: {formatNumber(relatedBatch.completed_segments)} /{' '}
                          {formatNumber(relatedBatch.total_segments)}
                        </div>
                      </>
                    ) : null}
                  </div>
                )
              })()}
              <div className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
                started: {formatTs(job.started_at)} · finished: {formatTs(job.finished_at)}
              </div>
              {job.error_message ? (
                <div className={`${styles.meta} mt-1 text-sara-color-status-danger-text`}>
                  {job.error_message}
                </div>
              ) : null}
            </Card>
          ))
        )}
      </PanelCard>
    </OperationsPage>
  )
}
