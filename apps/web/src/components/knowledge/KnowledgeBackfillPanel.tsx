'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Card,
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Badge,
  Button,
  PanelCard,
  Alert,
  CodeBlock,
  InfoPopover,
  Skeleton,
  StateNotice,
} from '@/design-system'
import {
  cancelKnowledgeJob,
  enqueueKnowledgeBackfill,
  listKnowledgeJobs,
  listKnowledgeEmbeddingBatches,
  getKnowledgeOverview,
  type KnowledgeEmbeddingBatchRow,
  type KnowledgeJobRow,
} from '@/lib/api/knowledge'
import styles from './knowledge.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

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

export function KnowledgeBackfillPanel() {
  const [jobs, setJobs] = useState<KnowledgeJobRow[]>([])
  const [embeddingBatches, setEmbeddingBatches] = useState<KnowledgeEmbeddingBatchRow[]>([])
  const [promptVersion, setPromptVersion] = useState<string>('knowledge.v1')
  const [promptText, setPromptText] = useState<string>('')
  const [loading, setLoading] = useState(true)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [nextJobs, nextEmbeddingBatches, overview] = await Promise.all([
        listKnowledgeJobs({ limit: 8 }),
        listKnowledgeEmbeddingBatches(8),
        getKnowledgeOverview(),
      ])
      setJobs(nextJobs.filter((job) => job.job_type === 'backfill_legacy'))
      setEmbeddingBatches(nextEmbeddingBatches)
      setPromptVersion(overview.generation_prompt.version)
      setPromptText(overview.generation_prompt.text)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load backfill jobs')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const activeJob = useMemo(
    () => jobs.find((job) => job.status === 'pending' || job.status === 'running') || null,
    [jobs]
  )

  useEffect(() => {
    const timer = window.setInterval(() => void load(), activeJob ? 3000 : 12000)
    return () => window.clearInterval(timer)
  }, [activeJob, load])

  const handleBackfill = async () => {
    setRunning(true)
    setError(null)
    try {
      await enqueueKnowledgeBackfill('all')
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to queue backfill')
    } finally {
      setRunning(false)
    }
  }

  const handleSemanticSeed = async (processingMode: 'batch' | 'single') => {
    setRunning(true)
    setError(null)
    try {
      await enqueueKnowledgeBackfill('semantic_memory_seed', processingMode)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to queue semantic memory seed')
    } finally {
      setRunning(false)
    }
  }

  const handleCancel = async (jobId: string) => {
    setRunning(true)
    setError(null)
    try {
      await cancelKnowledgeJob(jobId)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel knowledge job')
    } finally {
      setRunning(false)
    }
  }

  const errorText = error

  return (
    <PanelCard
      size="lg"
      title="Canonical Knowledge Backfill"
      icon="entity.database"
      description="Migrate legacy knowledge fragments and old entity AI summaries into the canonical AI knowledge layer."
      actions={
        <Button
          variant="secondary"
          size="sm"
          leadingIcon="action.refresh"
          onClick={handleBackfill}
          loading={running}
        >
          Full Backfill
        </Button>
      }
    >
      <div className={`${styles.stack} ${styles.text}`}>
        <Card size="sm">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className={`${styles.strong} text-sara-color-text-primary`}>
                Seed Semantic Memory
              </div>
              <div className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
                Refreshes durable rollups, cohorts, workstreams, and multi-message threads.
              </div>
            </div>
            <Badge size="xs" icon={false} className="shrink-0">
              Prompt {promptVersion}
            </Badge>
          </div>
          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <Card size="sm">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className={`${styles.strong} text-sara-color-text-primary`}>
                    Batch Process
                  </div>
                  <div className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
                    Cheaper for large runs. Uses segmented OpenAI Batch jobs.
                  </div>
                </div>
                <InfoPopover label="What this mode does">
                  Best for backfills and large refreshes. Records are prepared first, then
                  embeddings are submitted in segmented batches. Lower cost, slower first visible
                  vectors, stronger progress granularity for large runs.
                </InfoPopover>
              </div>
              <Button
                variant="secondary"
                size="sm"
                leadingIcon="action.refresh"
                onClick={() => void handleSemanticSeed('batch')}
                disabled={running}
                className="mt-3 w-full"
              >
                Batch Process
              </Button>
            </Card>
            <Card size="sm">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className={`${styles.strong} text-sara-color-text-primary`}>
                    Single Process
                  </div>
                  <div className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
                    Faster first results for small runs. Embeds items immediately.
                  </div>
                </div>
                <InfoPopover label="What this mode does">
                  Best for small or urgent refreshes. Eligible records are embedded immediately one
                  by one. Faster first visible vectors, but more expensive for large-scale
                  backfills.
                </InfoPopover>
              </div>
              <Button
                variant="secondary"
                size="sm"
                leadingIcon="entity.automation"
                onClick={() => void handleSemanticSeed('single')}
                disabled={running}
                className="mt-3 w-full"
              >
                Single Process
              </Button>
            </Card>
          </div>
          <Accordion type="single" collapsible variant="plain" className="mt-3">
            <AccordionItem value="prompt">
              <AccordionTrigger>Prompt details</AccordionTrigger>
              <AccordionContent contentClassName={styles.stackTight}>
                <div className={`${styles.meta} text-sara-color-text-muted`}>
                  Version: {promptVersion}
                </div>
                <CodeBlock label="Prompt details" maxHeight="md" wrap>
                  {promptText}
                </CodeBlock>
              </AccordionContent>
            </AccordionItem>
          </Accordion>
          <div className={`${styles.meta} mt-3 text-sara-color-text-muted`}>
            <span className={`${styles.strong} text-sara-color-text-primary`}>Full Backfill</span>{' '}
            migrates legacy fragments and old AI summaries into the canonical knowledge layer.
          </div>
        </Card>
        {errorText ? (
          <Alert tone="danger" density="compact" icon="status.danger" description={errorText} />
        ) : null}
        {loading && jobs.length === 0 ? (
          <div
            className={styles.stackTight}
            role="status"
            aria-busy="true"
            aria-label="Backfill jobs"
          >
            <Skeleton size="lg" />
            <Skeleton size="lg" />
          </div>
        ) : null}
        {jobs.length === 0 && !loading ? (
          <StateNotice kind="empty" message="No knowledge backfill jobs yet." />
        ) : null}
        {jobs.map((job) => (
          <Card key={job.id} size="sm">
            <div className={styles.meta}>
              <div className="flex flex-wrap items-center gap-2">
                <Badge size="xs" tone={job.status === 'failed' ? 'danger' : 'neutral'}>
                  {job.status}
                </Badge>
                <Badge size="xs" icon={false}>
                  {job.progress_percentage}%
                </Badge>
                <Badge size="xs" icon={false}>
                  {job.processed_items} / {job.total_items || 0} items
                </Badge>
                {job.status === 'pending' || job.status === 'running' ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => void handleCancel(job.id)}
                    disabled={running}
                  >
                    Cancel
                  </Button>
                ) : null}
              </div>
              <div className={`${styles.strong} mt-2`}>{job.id}</div>
              <div className="mt-1 text-sara-color-text-muted">
                started: {formatTs(job.started_at)} · finished: {formatTs(job.finished_at)}
              </div>
              {typeof job.metadata_json?.processing_mode === 'string' ? (
                <div className="mt-1 text-sara-color-text-muted">
                  processing mode: {String(job.metadata_json.processing_mode)}
                </div>
              ) : null}
              {(() => {
                const relatedBatch =
                  embeddingBatches.find((batch) => batch.knowledge_job_id === job.id) || null
                const processingMode =
                  typeof job.metadata_json?.processing_mode === 'string'
                    ? String(job.metadata_json.processing_mode)
                    : null
                const buffered = getJobMetadataNumber(job, 'embedding_buffered_records')
                const segmentSize = getJobMetadataNumber(job, 'embedding_segment_size')
                const staged = getJobMetadataNumber(job, 'embedding_staged_records')
                const createdSegments = getJobMetadataNumber(job, 'embedding_created_segments')
                const totalSegments = getJobMetadataNumber(job, 'embedding_total_segments')

                if (processingMode !== 'batch' && !relatedBatch) return null

                return (
                  <div className="mt-2 border-t border-sara-color-border-quiet pt-2 text-sara-color-text-muted">
                    <div className={`${styles.strong} text-sara-color-text-primary`}>
                      Embedding batch progress
                    </div>
                    {buffered !== null && segmentSize !== null ? (
                      <div className="mt-1">
                        buffering next segment: {buffered} / {segmentSize} records
                      </div>
                    ) : null}
                    {staged !== null ? <div>staged for batching: {staged} records</div> : null}
                    {createdSegments !== null && totalSegments !== null ? (
                      <div>
                        created segments: {createdSegments} / {totalSegments}
                      </div>
                    ) : null}
                    {relatedBatch ? (
                      <>
                        <div>
                          batch phase:{' '}
                          {(getBatchPhase(relatedBatch) || relatedBatch.status).replace(/_/g, ' ')}
                        </div>
                        <div>
                          batch records: {relatedBatch.processed_records} /{' '}
                          {relatedBatch.eligible_records}
                        </div>
                        <div>
                          batch segments: {relatedBatch.completed_segments} /{' '}
                          {relatedBatch.total_segments}
                        </div>
                      </>
                    ) : null}
                  </div>
                )
              })()}
              {job.error_message ? (
                <div className="mt-1 text-sara-color-status-danger-text">{job.error_message}</div>
              ) : null}
            </div>
          </Card>
        ))}
      </div>
    </PanelCard>
  )
}
