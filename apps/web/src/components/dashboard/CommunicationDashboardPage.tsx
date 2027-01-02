'use client'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  PanelCard,
  Skeleton,
  StatTile,
  StateNotice,
  useToast,
} from '@/design-system'
import {
  getCommunicationOverview,
  listCommunicationThreads,
  listCommunicationCohorts,
  listCommunicationWorkstreams,
  listParticipantGraphEdges,
  listCommunicationRebuildJobs,
  rebuildCommunicationData,
  resumeCommunicationRebuildJob,
  type CommunicationCohort,
  type CommunicationOverview,
  type CommunicationRebuildJob,
  type CommunicationThread,
  type CommunicationWorkstream,
  type ParticipantGraphEdge,
} from '@/lib/api/communication'

import { DashboardFrame } from './DashboardFrame'
import styles from './dashboard.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

function formatTs(value: string | null): string {
  if (!value) return 'n/a'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'n/a'
  return formatDisplayStamp(null, date, undefined, { style: STAMP.full })
}

function truncate(value: string | null | undefined, fallback: string): string {
  if (!value || value.trim().length === 0) return fallback
  return value.trim().slice(0, 180)
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat('de-DE').format(value)
}

function getSharePercent(value: number, total: number): number {
  if (total <= 0) return 0
  return Math.max(0, Math.min(100, (value / total) * 100))
}

function formatPercent(value: number, total: number): string {
  if (total <= 0) return '(0%)'
  return `(${((value / total) * 100).toFixed(1)}% of total emails)`
}

type MailSeries = 'total' | 'single' | 'conversation' | 'thread'

function CompactBarChart({
  primaryPercent,
  series,
}: {
  primaryPercent: number
  series: MailSeries
}) {
  const width = Math.max(0, Math.min(100, primaryPercent))

  return (
    <div aria-hidden="true" className={styles.share}>
      <div className={styles.shareFill} data-series={series} style={{ width: `${width}%` }} />
    </div>
  )
}

function DetailMetricCard({
  label,
  value,
  meta,
  series,
  primaryPercent,
}: {
  label: string
  value: string
  meta: string
  series: MailSeries
  primaryPercent: number
}) {
  return (
    <StatTile
      label={label}
      value={value}
      hint={
        <div className={styles.shareHint}>
          <span>{meta}</span>
          <CompactBarChart primaryPercent={primaryPercent} series={series} />
        </div>
      }
    />
  )
}

function getJobMeta(job: CommunicationRebuildJob) {
  const meta = job.metadata_json || {}
  const totalAvailable = Number(meta.total_available_threads || 0)
  const offset = Number(meta.offset || 0)
  const selected = Number(meta.selected_threads || job.total_threads || 0)
  const overallProcessed = Number(
    meta.overall_processed_threads || offset + job.processed_threads || 0
  )
  const remaining = Number(meta.remaining_threads || 0)
  const coverageStatus =
    typeof meta.coverage_status === 'string' && meta.coverage_status.length > 0
      ? meta.coverage_status
      : remaining > 0
        ? 'partial'
        : 'full'
  const nextJobId =
    typeof meta.next_job_id === 'string' && meta.next_job_id.length > 0 ? meta.next_job_id : null

  return {
    totalAvailable,
    offset,
    selected,
    overallProcessed,
    remaining,
    coverageStatus,
    nextJobId,
  }
}

function getCoverageBanner(jobs: CommunicationRebuildJob[]) {
  const active = jobs.find((job) => job.status === 'pending' || job.status === 'running') || null
  if (active) {
    const meta = getJobMeta(active)
    return {
      tone: 'default' as const,
      text:
        meta.totalAvailable > 0
          ? `Historical backfill is running. ${meta.overallProcessed} of ${meta.totalAvailable} threads have been processed so far.`
          : 'Historical backfill is running.',
    }
  }

  const latestCompleted = jobs.find((job) => job.status === 'completed') || null
  if (latestCompleted) {
    const meta = getJobMeta(latestCompleted)
    if (meta.coverageStatus === 'full') {
      return {
        tone: 'default' as const,
        text:
          meta.totalAvailable > 0
            ? `Historical coverage is complete. The communication layer has been backfilled across ${meta.totalAvailable} threads.`
            : 'Historical coverage is complete.',
      }
    }
    return {
      tone: 'default' as const,
      text:
        meta.totalAvailable > 0
          ? `Historical coverage is partial. ${meta.overallProcessed} of ${meta.totalAvailable} threads have been backfilled so far.`
          : 'Historical coverage is partial.',
    }
  }

  return null
}

function isResumableFailedJob(job: CommunicationRebuildJob): boolean {
  if (job.status !== 'failed') return false
  const meta = getJobMeta(job)
  return job.processed_threads > 0 || meta.remaining > 0
}

export function CommunicationDashboardPage() {
  const { toast } = useToast()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [overview, setOverview] = useState<CommunicationOverview | null>(null)
  const [conversationThreads, setConversationThreads] = useState<CommunicationThread[]>([])
  const [oneOffThreads, setOneOffThreads] = useState<CommunicationThread[]>([])
  const [cohorts, setCohorts] = useState<CommunicationCohort[]>([])
  const [workstreams, setWorkstreams] = useState<CommunicationWorkstream[]>([])
  const [graphEdges, setGraphEdges] = useState<ParticipantGraphEdge[]>([])
  const [jobs, setJobs] = useState<CommunicationRebuildJob[]>([])
  const activeJob = useMemo(
    () => jobs.find((job) => job.status === 'pending' || job.status === 'running') || null,
    [jobs]
  )
  const resumableFailedJob = useMemo(
    () => jobs.find((job) => isResumableFailedJob(job)) || null,
    [jobs]
  )
  const coverageBanner = useMemo(() => getCoverageBanner(jobs), [jobs])
  const latestJob = jobs[0] || null
  const olderJobs = jobs.slice(1)
  const [showOlderJobs, setShowOlderJobs] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [
        nextOverview,
        nextConversationThreads,
        nextOneOffThreads,
        nextCohorts,
        nextWorkstreams,
        nextEdges,
        nextJobs,
      ] = await Promise.all([
        getCommunicationOverview(),
        listCommunicationThreads(20, 'multi_message'),
        listCommunicationThreads(20, 'single_message'),
        listCommunicationCohorts(20),
        listCommunicationWorkstreams(20),
        listParticipantGraphEdges(20),
        listCommunicationRebuildJobs(20),
      ])
      setOverview(nextOverview)
      setConversationThreads(nextConversationThreads)
      setOneOffThreads(nextOneOffThreads)
      setCohorts(nextCohorts)
      setWorkstreams(nextWorkstreams)
      setGraphEdges(nextEdges)
      setJobs(nextJobs)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load communication intelligence')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    const timer = window.setInterval(() => void load(), activeJob ? 3000 : 10000)
    return () => window.clearInterval(timer)
  }, [activeJob, load])

  async function queueRebuild() {
    try {
      const result = await rebuildCommunicationData(10000)
      toast({
        title: 'Communication rebuild queued',
        description: `Run ${result.job.id.slice(0, 8)} is queued and will update here automatically.`,
      })
      await load()
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to queue rebuild'
      setError(message)
      toast({
        title: 'Communication rebuild failed',
        description: message,
        variant: 'destructive',
      })
    }
  }

  async function resumeRebuild(jobId: string) {
    try {
      const result = await resumeCommunicationRebuildJob(jobId)
      toast({
        title: 'Communication rebuild resumed',
        description: `Run ${result.job.id.slice(0, 8)} resumed from its stored checkpoint.`,
      })
      await load()
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to resume rebuild'
      setError(message)
      toast({
        title: 'Resume failed',
        description: message,
        variant: 'destructive',
      })
    }
  }

  const frame = {
    title: 'Communication Intelligence',
    description:
      'Full transparency for the email communication model behind Hat onboarding and future mail intelligence.',
  }

  if (loading && !overview) {
    return (
      <DashboardFrame {...frame}>
        <div className={styles.tiles} role="status" aria-label="Loading communication intelligence">
          {[0, 1, 2, 3, 4, 5, 6, 7].map((tile) => (
            <Card key={tile}>
              <div className={styles.stack}>
                <Skeleton size="xs" />
                <Skeleton size="md" />
              </div>
            </Card>
          ))}
        </div>
        <Card>
          <div className={styles.stack}>
            <Skeleton size="md" />
            <Skeleton size="md" />
            <Skeleton size="md" />
          </div>
        </Card>
      </DashboardFrame>
    )
  }

  return (
    <DashboardFrame
      {...frame}
      actions={
        <>
          <Button variant="neutral" size="sm" asChild>
            <Link href="/operations/integrations">Open integrations</Link>
          </Button>
          <Button variant="neutral" size="sm" asChild>
            <Link href="/operations/knowledge">Open knowledge view</Link>
          </Button>
          <Button
            variant="neutral"
            size="sm"
            leadingIcon="action.refresh"
            onClick={() => void load()}
          >
            Refresh
          </Button>
          <Button
            size="sm"
            onClick={() =>
              void (!activeJob && resumableFailedJob
                ? resumeRebuild(resumableFailedJob.id)
                : queueRebuild())
            }
            disabled={Boolean(activeJob)}
          >
            {activeJob
              ? 'Rebuild running…'
              : resumableFailedJob
                ? 'Resume Failed Rebuild'
                : 'Rebuild Existing Mail'}
          </Button>
        </>
      }
    >
      <Alert tone="info">
        <AlertDescription>
          New synced mail is processed automatically into normalized messages, threads,
          participants, relationship edges, cohorts, and workstreams. Rebuild is only needed for
          older already-imported mail.
        </AlertDescription>
      </Alert>

      {coverageBanner ? (
        <Alert tone="info">
          <AlertDescription>{coverageBanner.text}</AlertDescription>
        </Alert>
      ) : null}

      {overview?.initialized === false && overview.warning ? (
        <Alert tone="info">
          <AlertDescription>{overview.warning}</AlertDescription>
        </Alert>
      ) : null}

      {error ? (
        <Alert tone="danger">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <div className={styles.tiles}>
        <DetailMetricCard
          label="Total Emails"
          value={formatNumber(overview?.total_emails ?? 0)}
          meta="(100%)"
          series="total"
          primaryPercent={100}
        />
        <DetailMetricCard
          label="One-off Emails"
          value={formatNumber(overview?.single_message_threads ?? 0)}
          meta={formatPercent(overview?.single_message_threads ?? 0, overview?.total_emails ?? 0)}
          series="single"
          primaryPercent={getSharePercent(
            overview?.single_message_threads ?? 0,
            overview?.total_emails ?? 0
          )}
        />
        <DetailMetricCard
          label="Conversation Threads"
          value={formatNumber(overview?.multi_message_threads ?? 0)}
          meta={formatPercent(overview?.multi_message_threads ?? 0, overview?.total_emails ?? 0)}
          series="conversation"
          primaryPercent={getSharePercent(
            overview?.multi_message_threads ?? 0,
            overview?.total_emails ?? 0
          )}
        />
        <DetailMetricCard
          label="All Thread Objects"
          value={formatNumber(overview?.threads ?? 0)}
          meta={formatPercent(overview?.threads ?? 0, overview?.total_emails ?? 0)}
          series="thread"
          primaryPercent={getSharePercent(overview?.threads ?? 0, overview?.total_emails ?? 0)}
        />
        <StatTile
          label="Unique Email Addresses"
          value={formatNumber(overview?.unique_participant_emails ?? 0)}
          hint="(global imported mail)"
        />
        <StatTile
          label="Workstreams"
          value={formatNumber(overview?.workstreams ?? 0)}
          hint="(ongoing derived contexts)"
        />
        <StatTile
          label="Cohorts"
          value={formatNumber(overview?.cohorts ?? 0)}
          hint="(stable relationship clusters)"
        />
        <StatTile
          label="Graph Edges"
          value={formatNumber(overview?.graph_edges ?? 0)}
          hint="(overall relationship links)"
        />
      </div>

      <PanelCard
        size="lg"
        title="Rebuild Jobs"
        description="Persisted rebuild queue and job history for communication backfill."
      >
        {jobs.length === 0 ? (
          <StateNotice kind="empty" message="No rebuild jobs yet." />
        ) : (
          <>
            {latestJob ? (
              <div className={styles.blockRow}>
                {(() => {
                  const meta = getJobMeta(latestJob)
                  return (
                    <>
                      <div className={styles.between}>
                        <div className={styles.mono}>{latestJob.id}</div>
                        <div className={styles.inline}>
                          <Badge
                            size="xs"
                            tone={latestJob.status === 'failed' ? 'danger' : 'neutral'}
                            icon={latestJob.status === 'failed' ? 'status.danger' : false}
                          >
                            {latestJob.status}
                          </Badge>
                          {isResumableFailedJob(latestJob) && !activeJob ? (
                            <Button
                              variant="neutral"
                              size="sm"
                              onClick={() => void resumeRebuild(latestJob.id)}
                            >
                              Resume
                            </Button>
                          ) : null}
                        </div>
                      </div>
                      <div className={styles.badges}>
                        <Badge size="xs" icon={false}>
                          {latestJob.progress_percentage}%
                        </Badge>
                        <Badge size="xs" icon={false}>
                          {latestJob.processed_threads} /{' '}
                          {latestJob.total_threads || latestJob.limit_requested} threads
                        </Badge>
                        {meta.totalAvailable > 0 ? (
                          <Badge size="xs" icon={false}>
                            overall: {meta.overallProcessed} / {meta.totalAvailable}
                          </Badge>
                        ) : null}
                        <Badge size="xs" icon={false}>
                          {meta.coverageStatus === 'partial' ? 'partial backfill' : 'full backfill'}
                        </Badge>
                        {meta.remaining > 0 ? (
                          <Badge size="xs" icon={false}>
                            remaining: {meta.remaining}
                          </Badge>
                        ) : null}
                        {meta.offset > 0 ? (
                          <Badge size="xs" icon={false}>
                            batch offset: {meta.offset}
                          </Badge>
                        ) : null}
                        {latestJob.current_stage ? (
                          <Badge size="xs" icon={false}>
                            stage: {latestJob.current_stage}
                          </Badge>
                        ) : null}
                        <Badge size="xs" icon={false}>
                          started: {formatTs(latestJob.started_at)}
                        </Badge>
                        <Badge size="xs" icon={false}>
                          finished: {formatTs(latestJob.finished_at)}
                        </Badge>
                        {meta.nextJobId ? (
                          <Badge size="xs" icon={false}>
                            next batch queued
                          </Badge>
                        ) : null}
                      </div>
                      {latestJob.error_message ? (
                        <div className={styles.danger}>{latestJob.error_message}</div>
                      ) : null}
                    </>
                  )
                })()}
              </div>
            ) : null}
            {olderJobs.length > 0 ? (
              <Accordion
                type="single"
                collapsible
                value={showOlderJobs ? 'older' : ''}
                onValueChange={(value) => setShowOlderJobs(value === 'older')}
              >
                <AccordionItem value="older">
                  <AccordionTrigger>Older runs</AccordionTrigger>
                  <AccordionContent>
                    <div className={styles.rows}>
                      {olderJobs.map((job) => (
                        <div key={job.id} className={styles.blockRow}>
                          {(() => {
                            const meta = getJobMeta(job)
                            return (
                              <>
                                <div className={styles.between}>
                                  <div className={styles.mono}>{job.id}</div>
                                  <div className={styles.inline}>
                                    <Badge
                                      size="xs"
                                      tone={job.status === 'failed' ? 'danger' : 'neutral'}
                                      icon={job.status === 'failed' ? 'status.danger' : false}
                                    >
                                      {job.status}
                                    </Badge>
                                    {isResumableFailedJob(job) && !activeJob ? (
                                      <Button
                                        variant="neutral"
                                        size="sm"
                                        onClick={() => void resumeRebuild(job.id)}
                                      >
                                        Resume
                                      </Button>
                                    ) : null}
                                  </div>
                                </div>
                                <div className={styles.badges}>
                                  <Badge size="xs" icon={false}>
                                    {job.progress_percentage}%
                                  </Badge>
                                  <Badge size="xs" icon={false}>
                                    {job.processed_threads} /{' '}
                                    {job.total_threads || job.limit_requested} threads
                                  </Badge>
                                  {meta.totalAvailable > 0 ? (
                                    <Badge size="xs" icon={false}>
                                      overall: {meta.overallProcessed} / {meta.totalAvailable}
                                    </Badge>
                                  ) : null}
                                  <Badge size="xs" icon={false}>
                                    {meta.coverageStatus === 'partial'
                                      ? 'partial backfill'
                                      : 'full backfill'}
                                  </Badge>
                                  {meta.remaining > 0 ? (
                                    <Badge size="xs" icon={false}>
                                      remaining: {meta.remaining}
                                    </Badge>
                                  ) : null}
                                  {meta.offset > 0 ? (
                                    <Badge size="xs" icon={false}>
                                      batch offset: {meta.offset}
                                    </Badge>
                                  ) : null}
                                  {job.current_stage ? (
                                    <Badge size="xs" icon={false}>
                                      stage: {job.current_stage}
                                    </Badge>
                                  ) : null}
                                  <Badge size="xs" icon={false}>
                                    started: {formatTs(job.started_at)}
                                  </Badge>
                                  <Badge size="xs" icon={false}>
                                    finished: {formatTs(job.finished_at)}
                                  </Badge>
                                  {meta.nextJobId ? (
                                    <Badge size="xs" icon={false}>
                                      next batch queued
                                    </Badge>
                                  ) : null}
                                </div>
                                {job.error_message ? (
                                  <div className={styles.danger}>{job.error_message}</div>
                                ) : null}
                              </>
                            )
                          })()}
                        </div>
                      ))}
                    </div>
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
            ) : null}
          </>
        )}
      </PanelCard>

      <div className={styles.columns}>
        <PanelCard
          size="lg"
          title="Conversations"
          icon="entity.thread"
          description="Multi-message threads with real back-and-forth conversation history."
        >
          <div className={styles.rows}>
            {conversationThreads.map((thread) => (
              <Link
                key={thread.id}
                href={`/operations/communication/threads/${thread.id}`}
                className={styles.blockLink}
              >
                <div className={styles.strong}>
                  {truncate(thread.subject_canonical, 'Untitled conversation')}
                </div>
                <div className={styles.meta}>{truncate(thread.ai_summary, 'No summary yet.')}</div>
                <div className={styles.badges}>
                  <Badge size="xs" icon={false}>
                    conversation
                  </Badge>
                  <Badge size="xs" icon={false}>
                    {thread.message_count} messages
                  </Badge>
                  <Badge size="xs" icon={false}>
                    {thread.participant_count} participants
                  </Badge>
                  <Badge size="xs" icon={false}>
                    {thread.thread_state}
                  </Badge>
                  <Badge size="xs" icon={false}>
                    waiting on: {thread.waiting_on}
                  </Badge>
                </div>
              </Link>
            ))}
          </div>
          {conversationThreads.length === 0 ? (
            <StateNotice kind="empty" message="No multi-message conversations yet." />
          ) : null}
        </PanelCard>

        <PanelCard
          size="lg"
          title="One-off Emails"
          icon="entity.email"
          description="Single-message thread objects kept for lifecycle, routing, and future reply continuity."
        >
          <div className={styles.rows}>
            {oneOffThreads.map((thread) => (
              <Link
                key={thread.id}
                href={`/operations/communication/threads/${thread.id}`}
                className={styles.blockLink}
              >
                <div className={styles.strong}>
                  {truncate(thread.subject_canonical, 'Untitled email')}
                </div>
                <div className={styles.meta}>{truncate(thread.ai_summary, 'No summary yet.')}</div>
                <div className={styles.badges}>
                  <Badge size="xs" icon={false}>
                    one-off email
                  </Badge>
                  <Badge size="xs" icon={false}>
                    {thread.message_count} message
                  </Badge>
                  <Badge size="xs" icon={false}>
                    {thread.participant_count} participants
                  </Badge>
                  <Badge size="xs" icon={false}>
                    {thread.thread_state}
                  </Badge>
                  <Badge size="xs" icon={false}>
                    waiting on: {thread.waiting_on}
                  </Badge>
                </div>
              </Link>
            ))}
          </div>
          {oneOffThreads.length === 0 ? (
            <StateNotice kind="empty" message="No one-off emails found." />
          ) : null}
        </PanelCard>

        <PanelCard
          size="lg"
          title="Cohorts"
          icon="navigation.contacts"
          description="Stable communication clusters derived from real thread participation."
        >
          <div className={styles.rows}>
            {cohorts.map((cohort) => (
              <Link
                key={cohort.id}
                href={`/operations/communication/cohorts/${cohort.id}`}
                className={styles.blockLink}
              >
                <div className={styles.strongCapital}>{cohort.cohort_type}</div>
                <div className={styles.meta}>
                  {cohort.dominant_topics.slice(0, 4).join(' · ') || 'No dominant topics yet.'}
                </div>
                <div className={styles.badges}>
                  <Badge size="xs" icon={false}>
                    strength: {Math.round(cohort.relationship_strength || 0)}
                  </Badge>
                  <Badge size="xs" icon={false}>
                    {cohort.thread_count} threads
                  </Badge>
                  <Badge size="xs" icon={false}>
                    {cohort.message_count} messages
                  </Badge>
                  {cohort.dominant_business_stage ? (
                    <Badge size="xs" icon={false}>
                      stage: {cohort.dominant_business_stage}
                    </Badge>
                  ) : null}
                </div>
              </Link>
            ))}
          </div>
        </PanelCard>

        <PanelCard
          size="lg"
          title="Workstreams"
          icon="entity.workflow"
          description="Ongoing business contexts above single threads."
        >
          <div className={styles.rows}>
            {workstreams.map((workstream) => (
              <Link
                key={workstream.id}
                href={`/operations/communication/workstreams/${workstream.id}`}
                className={styles.blockLink}
              >
                <div className={styles.strong}>
                  {truncate(workstream.title || workstream.purpose_label, 'Untitled workstream')}
                </div>
                <div className={styles.meta}>
                  {truncate(workstream.purpose_label, 'No purpose label yet.')}
                </div>
                <div className={styles.badges}>
                  <Badge size="xs" icon={false}>
                    {workstream.thread_count} threads
                  </Badge>
                  <Badge size="xs" icon={false}>
                    {workstream.message_count} messages
                  </Badge>
                  <Badge size="xs" icon={false}>
                    {workstream.active_state}
                  </Badge>
                  {workstream.business_stage ? (
                    <Badge size="xs" icon={false}>
                      stage: {workstream.business_stage}
                    </Badge>
                  ) : null}
                </div>
              </Link>
            ))}
          </div>
        </PanelCard>

        <PanelCard
          size="lg"
          title="Relationship Edges"
          icon="entity.relationships"
          description="Direct communication graph evidence."
        >
          <div className={styles.rows}>
            {graphEdges.map((edge) => (
              <div key={edge.id} className={styles.blockRow}>
                <div className={styles.strong}>
                  {edge.node_a_type}: {edge.node_a_id.slice(0, 32)}
                </div>
                <div className={styles.meta}>
                  ↔ {edge.node_b_type}: {edge.node_b_id.slice(0, 32)}
                </div>
                <div className={styles.badges}>
                  <Badge size="xs" icon={false}>
                    strength: {Math.round(edge.relationship_strength_score || 0)}
                  </Badge>
                  <Badge size="xs" icon={false}>
                    {edge.thread_count} threads
                  </Badge>
                  <Badge size="xs" icon={false}>
                    {edge.message_count} messages
                  </Badge>
                </div>
              </div>
            ))}
          </div>
        </PanelCard>
      </div>

      <div className={styles.end}>
        <Button variant="neutral" size="sm" trailingIcon="navigation.forward" asChild>
          <Link href="/operations/integrations">Open integration visibility</Link>
        </Button>
      </div>
    </DashboardFrame>
  )
}
