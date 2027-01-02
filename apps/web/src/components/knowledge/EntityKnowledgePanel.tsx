'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Alert,
  StateNotice,
  Skeleton,
  Card,
  Badge,
  Button,
  PanelCard,
  SaraIcon,
} from '@/design-system'
import {
  getEntityKnowledge,
  getKnowledgeOverview,
  listKnowledgeJobs,
  queueEntityKnowledgeRefresh,
  type EntityKnowledgePayload,
  type KnowledgeWriterControlStatus,
  type KnowledgeJobRow,
} from '@/lib/api/knowledge'
import { readUnitGeneratedDisclosure } from '@/lib/knowledge/unit-generated-disclosure'
import styles from './knowledge.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type WriterStageState =
  | { status: 'loading' }
  | { status: 'visible'; stage: string }
  | { status: 'hidden' }
  | { status: 'unknown' }
  | { status: 'error' }

const VISIBLE_WRITER_STAGES = new Set(['shadow', 'compatibility_primary', 'writer_freeze'])

function visibleWriterStage(control: KnowledgeWriterControlStatus | undefined): WriterStageState {
  if (!control) return { status: 'unknown' }
  if (control.state === 'not_applicable') return { status: 'hidden' }
  if (control.state === 'error') return { status: 'error' }
  if (control.state === 'unknown') return { status: 'unknown' }
  if (control.state !== 'available') return { status: 'unknown' }
  if (typeof control.stage !== 'string') return { status: 'unknown' }
  if (control.stage === 'legacy_primary') return { status: 'hidden' }
  if (!VISIBLE_WRITER_STAGES.has(control.stage)) return { status: 'unknown' }
  return { status: 'visible', stage: control.stage }
}

/**
 * The entity noun that appears inside the empty and not-loaded copy. The catalogue stores it
 * already inflected for the one grammatical slot each message uses, so a locale can decline it
 * (EN "this workstream", DE dative "diesem Workstream"). Any type without an entry falls back to
 * a neutral noun rather than to a missing key.
 */
const ENTITY_NOUN_KEYS: Record<string, string> = {
  company: 'company',
  hat: 'hat',
  initiative: 'initiative',
  asset: 'asset',
  email_thread: 'emailThread',
  communication_cohort: 'cohort',
  communication_workstream: 'workstream',
}

export function EntityKnowledgePanel({
  entityType,
  entityId,
  title = 'AI Knowledge',
  description = 'Derived AI summary, evidence, and refresh status.',
}: {
  entityType: string
  entityId: string
  title?: string
  description?: string
}) {
  const t = useTranslations('knowledge')
  const formatTs = (value: string | null): string => {
    if (!value) return t('entityPanel.notAvailable')
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return t('entityPanel.notAvailable')
    return formatDisplayStamp(null, date, undefined, { style: STAMP.medium, plain: true })
  }
  const [records, setRecords] = useState<EntityKnowledgePayload[]>([])
  const [jobs, setJobs] = useState<KnowledgeJobRow[]>([])
  const [loadState, setLoadState] = useState<'initial' | 'loaded' | 'failed'>('initial')
  const [writerStage, setWriterStage] = useState<WriterStageState>({ status: 'loading' })
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setError(null)
    try {
      const [nextRecords, nextJobs] = await Promise.all([
        getEntityKnowledge(entityType, entityId),
        listKnowledgeJobs({ entityType, entityId, limit: 5 }),
      ])
      setRecords(nextRecords)
      setJobs(nextJobs)
      setLoadState('loaded')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load AI knowledge')
      setLoadState('failed')
    }
  }, [entityId, entityType])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    let active = true
    setWriterStage({ status: 'loading' })
    void getKnowledgeOverview()
      .then((overview) => {
        if (!active) return
        const buckets = overview?.by_primary_entity_type
        if (!Array.isArray(buckets)) {
          setWriterStage({ status: 'unknown' })
          return
        }
        const bucket = buckets.find((item) => item?.key === entityType)
        setWriterStage(visibleWriterStage(bucket?.writer_control))
      })
      .catch(() => {
        if (active) setWriterStage({ status: 'error' })
      })
    return () => {
      active = false
    }
  }, [entityType])

  const activeJob = useMemo(
    () => jobs.find((job) => job.status === 'pending' || job.status === 'running') || null,
    [jobs]
  )

  useEffect(() => {
    const timer = window.setInterval(() => void load(), activeJob ? 3000 : 12000)
    return () => window.clearInterval(timer)
  }, [activeJob, load])

  const handleRefresh = async () => {
    setRefreshing(true)
    setError(null)
    try {
      await queueEntityKnowledgeRefresh(entityType, entityId)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to queue AI refresh')
    } finally {
      setRefreshing(false)
    }
  }

  /**
   * `GET /api/knowledge/entity/:entityType/:entityId` returns every record LINKED to this entity,
   * and by design that includes records whose own primary entity is a different one: a contact
   * rollup fans out links to the companies, threads, workstreams, cohorts and related contacts it
   * touches (`docs/knowledge-process-developer-guide-current.md`). The route is right to return
   * them. Only a record whose own `primary_entity_type`/`primary_entity_id` is THIS entity is a
   * statement about this entity, so only such a record may fill the canonical slot. The others are
   * counted and named in the empty state; they are never rendered as this entity's summary.
   */
  const ownRecords = useMemo(
    () =>
      records.filter(
        (entry) =>
          entry.record.primary_entity_type === entityType &&
          entry.record.primary_entity_id === entityId
      ),
    [records, entityType, entityId]
  )
  const relatedOnlyCount = records.length - ownRecords.length
  const entityNoun = t(`entityPanel.noun.${ENTITY_NOUN_KEYS[entityType] || 'fallback'}`)
  const currentJob = activeJob || jobs[0] || null

  const errorText = error

  return (
    <PanelCard
      size="lg"
      title={title}
      icon="navigation.knowledge"
      description={description}
      actions={
        <Button
          variant="neutral"
          size="sm"
          leadingIcon="action.refresh"
          onClick={handleRefresh}
          loading={refreshing}
        >
          {t('entityPanel.refresh')}
        </Button>
      }
    >
      <div className={`${styles.stack} ${styles.text}`}>
        {errorText ? (
          <Alert tone="danger" density="compact" icon="status.danger" description={errorText} />
        ) : null}

        {writerStage.status === 'loading' ? (
          <div data-testid="entity-knowledge-stage-loading">
            <StateNotice kind="loading" message={t('entityPanel.writerLoading')} />
          </div>
        ) : writerStage.status === 'visible' ? (
          <Badge size="xs" icon={false} data-testid="entity-knowledge-writer-stage">
            {t('entityPanel.writerStage', {
              stage: t(`entityPanel.writerStages.${writerStage.stage}`),
            })}
          </Badge>
        ) : writerStage.status === 'unknown' ? (
          <div data-testid="entity-knowledge-stage-unknown">
            <StateNotice kind="empty" message={t('entityPanel.writerUnknown')} />
          </div>
        ) : writerStage.status === 'error' ? (
          <div data-testid="entity-knowledge-stage-error">
            <StateNotice kind="error" message={t('entityPanel.writerError')} />
          </div>
        ) : null}

        {currentJob ? (
          <Card size="sm">
            <div className={`${styles.meta} flex flex-wrap items-center gap-2`}>
              <Badge size="xs" tone={currentJob.status === 'failed' ? 'danger' : 'neutral'}>
                {t(`entityPanel.jobStatus.${currentJob.status}`)}
              </Badge>
              <Badge size="xs" icon={false}>
                {currentJob.progress_percentage}%
              </Badge>
              <Badge size="xs" icon={false}>
                {t('entityPanel.items', {
                  processed: currentJob.processed_items,
                  total: currentJob.total_items || 1,
                })}
              </Badge>
            </div>
            <div className={`${styles.meta} mt-2 text-sara-color-text-muted`}>
              {t('entityPanel.started')}: {formatTs(currentJob.started_at)} ·{' '}
              {t('entityPanel.finished')}: {formatTs(currentJob.finished_at)}
            </div>
            {currentJob.error_message ? (
              <div className={`${styles.meta} mt-2 text-sara-color-status-danger-text`}>
                {currentJob.error_message}
              </div>
            ) : null}
          </Card>
        ) : null}

        {loadState === 'initial' ? (
          <div
            className={styles.stackTight}
            role="status"
            aria-busy="true"
            aria-label={t('entityPanel.loading')}
          >
            <Skeleton size="sm" />
            <Skeleton size="sm" />
            <div className="w-1/2">
              <Skeleton size="sm" />
            </div>
          </div>
        ) : null}

        {ownRecords.length > 0 ? (
          <div className="space-y-4">
            {ownRecords.map((entry) => {
              const metadata = entry.record.metadata_json
              const unitDisclosure = readUnitGeneratedDisclosure(metadata)
              const omissions = metadata?.omissions
              const hasKnownUnitCounts =
                unitDisclosure !== null &&
                Array.isArray(metadata?.included_unit_ids) &&
                typeof omissions === 'object' &&
                omissions !== null &&
                !Array.isArray(omissions) &&
                'count' in omissions &&
                typeof omissions.count === 'number' &&
                Number.isSafeInteger(omissions.count) &&
                omissions.count >= 0
              return (
                <div key={entry.record.id} className="space-y-3">
                  <div className={`${styles.meta} flex flex-wrap gap-2`}>
                    <Badge size="xs" icon={false}>
                      {entry.record.record_type}
                    </Badge>
                    <Badge size="xs" icon={false}>
                      {entry.record.generation_mode}
                    </Badge>
                    <Badge size="xs" icon="status.pending">
                      {formatTs(entry.record.generated_at)}
                    </Badge>
                    {typeof entry.record.source_count === 'number' ? (
                      <Badge size="xs" icon={false}>
                        {t('entityPanel.sources', { count: entry.record.source_count })}
                      </Badge>
                    ) : null}
                  </div>
                  <div className="space-y-2">
                    <div className={styles.strong}>
                      {entry.record.title || t('entityPanel.untitledSummary')}
                    </div>
                    {entry.record.status_text ? (
                      <div className={`${styles.meta} text-sara-color-text-muted`}>
                        {entry.record.status_text}
                      </div>
                    ) : null}
                    <div className={styles.reading}>
                      {entry.record.summary_long ||
                        entry.record.summary_short ||
                        t('entityPanel.noKnowledge')}
                    </div>
                    {unitDisclosure ? (
                      <div className={`${styles.meta} text-sara-color-text-muted`}>
                        {hasKnownUnitCounts
                          ? t('recordDisclosure.unitGenerated', {
                              units: unitDisclosure.units,
                              omitted: unitDisclosure.omitted,
                            })
                          : t('entityPanel.unitGenerated')}
                      </div>
                    ) : null}
                  </div>
                  {entry.evidence.length > 0 ? (
                    <div className="space-y-2">
                      <div
                        className={`${styles.label} flex items-center gap-2 text-sara-color-text-muted`}
                      >
                        <SaraIcon name="entity.aiModel" size="sm" decorative />
                        {t('entityPanel.evidence')}
                      </div>
                      <div className="space-y-2">
                        {entry.evidence.map((item) => (
                          <Card key={item.id} size="sm">
                            <div className={styles.meta}>
                              <div className={styles.strong}>
                                {item.source_entity_type} · {item.evidence_role}
                              </div>
                              <div className="mt-1 text-sara-color-text-muted">
                                {item.snippet_preview || t('entityPanel.noPreview')}
                              </div>
                            </div>
                          </Card>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        ) : loadState === 'failed' ? (
          <div data-testid="entity-knowledge-not-loaded">
            <StateNotice
              kind="empty"
              message={t('entityPanel.notLoaded', { entity: entityNoun })}
            />
          </div>
        ) : loadState === 'loaded' ? (
          <div data-testid="entity-knowledge-empty">
            <StateNotice
              kind="empty"
              message={
                relatedOnlyCount > 0
                  ? t('entityPanel.emptyRelatedOnly', {
                      entity: entityNoun,
                      count: relatedOnlyCount,
                    })
                  : t('entityPanel.emptyNone', { entity: entityNoun })
              }
            />
          </div>
        ) : null}
      </div>
    </PanelCard>
  )
}
