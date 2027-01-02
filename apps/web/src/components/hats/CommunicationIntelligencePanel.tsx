'use client'

import Link from 'next/link'
import { useEffect, useMemo, useState } from 'react'

import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  PanelCard,
  useToast,
  type IconName,
} from '@/design-system'
import styles from './hats.module.css'
import {
  getCommunicationOverview,
  listCommunicationCohorts,
  listCommunicationRebuildJobs,
  listCommunicationThreads,
  listCommunicationWorkstreams,
  listParticipantGraphEdges,
  rebuildCommunicationData,
  resumeCommunicationRebuildJob,
  type CommunicationCohort,
  type CommunicationOverview,
  type CommunicationRebuildJob,
  type CommunicationThread,
  type CommunicationWorkstream,
  type ParticipantGraphEdge,
} from '@/lib/api/communication'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

function formatTs(value: string | null): string {
  if (!value) return 'n/a'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'n/a'
  return formatDisplayStamp(null, date, undefined, { style: STAMP.full })
}

function preview(value: string | null, fallback: string): string {
  if (!value || value.trim().length === 0) return fallback
  return value.trim().slice(0, 140)
}

function getJobMeta(job: CommunicationRebuildJob) {
  const meta = job.metadata_json || {}
  const totalAvailable = Number(meta.total_available_threads || 0)
  const offset = Number(meta.offset || 0)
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

  return { totalAvailable, offset, overallProcessed, remaining, coverageStatus, nextJobId }
}

function getCoverageBanner(jobs: CommunicationRebuildJob[]) {
  const active = jobs.find((job) => job.status === 'pending' || job.status === 'running') || null
  if (active) {
    const meta = getJobMeta(active)
    return meta.totalAvailable > 0
      ? `Historical backfill is running. ${meta.overallProcessed} of ${meta.totalAvailable} threads have been processed so far.`
      : 'Historical backfill is running.'
  }

  const latestCompleted = jobs.find((job) => job.status === 'completed') || null
  if (!latestCompleted) return null

  const meta = getJobMeta(latestCompleted)
  if (meta.coverageStatus === 'full') {
    return meta.totalAvailable > 0
      ? `Historical coverage is complete. The communication layer has been backfilled across ${meta.totalAvailable} threads.`
      : 'Historical coverage is complete.'
  }

  return meta.totalAvailable > 0
    ? `Historical coverage is partial. ${meta.overallProcessed} of ${meta.totalAvailable} threads have been backfilled so far.`
    : 'Historical coverage is partial.'
}

function isResumableFailedJob(job: CommunicationRebuildJob): boolean {
  if (job.status !== 'failed') return false
  const meta = getJobMeta(job)
  return job.processed_threads > 0 || meta.remaining > 0
}

export function CommunicationIntelligencePanel() {
  const { toast } = useToast()
  const [overview, setOverview] = useState<CommunicationOverview | null>(null)
  const [conversationThreads, setConversationThreads] = useState<CommunicationThread[]>([])
  const [oneOffThreads, setOneOffThreads] = useState<CommunicationThread[]>([])
  const [cohorts, setCohorts] = useState<CommunicationCohort[]>([])
  const [workstreams, setWorkstreams] = useState<CommunicationWorkstream[]>([])
  const [graphEdges, setGraphEdges] = useState<ParticipantGraphEdge[]>([])
  const [jobs, setJobs] = useState<CommunicationRebuildJob[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [lastUpdatedAt, setLastUpdatedAt] = useState<string | null>(null)

  const activeJob = useMemo(
    () => jobs.find((job) => job.status === 'running' || job.status === 'pending') || null,
    [jobs]
  )
  const coverageBanner = useMemo(() => getCoverageBanner(jobs), [jobs])
  const latestJob = jobs[0] || null
  const resumableFailedJob = useMemo(
    () => jobs.find((job) => isResumableFailedJob(job)) || null,
    [jobs]
  )
  const isRebuilding = Boolean(activeJob)

  async function refresh() {
    if (!isRebuilding) setIsLoading(true)
    try {
      const [
        nextOverview,
        nextConversationThreads,
        nextOneOffThreads,
        nextCohorts,
        nextWorkstreams,
        nextGraphEdges,
        nextJobs,
      ] = await Promise.all([
        getCommunicationOverview(),
        listCommunicationThreads(5, 'multi_message'),
        listCommunicationThreads(5, 'single_message'),
        listCommunicationCohorts(5),
        listCommunicationWorkstreams(5),
        listParticipantGraphEdges(5),
        listCommunicationRebuildJobs(6),
      ])
      setOverview(nextOverview)
      setConversationThreads(nextConversationThreads)
      setOneOffThreads(nextOneOffThreads)
      setCohorts(nextCohorts)
      setWorkstreams(nextWorkstreams)
      setGraphEdges(nextGraphEdges)
      setJobs(nextJobs)
      setLastUpdatedAt(new Date().toISOString())
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load communication intelligence')
    } finally {
      setIsLoading(false)
    }
  }

  async function runRebuild() {
    setError(null)
    try {
      const result = await rebuildCommunicationData(10000)
      toast({
        title: 'Communication rebuild queued',
        description: `Run ${result.job.id.slice(0, 8)} is now queued. Progress will update here automatically.`,
      })
      setJobs((previous) => [result.job, ...previous.filter((job) => job.id !== result.job.id)])
      await refresh()
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to rebuild communication data'
      setError(message)
      toast({
        title: 'Communication rebuild failed',
        description: message,
        variant: 'destructive',
      })
    } finally {
      void refresh()
    }
  }

  async function resumeRebuild(jobId: string) {
    setError(null)
    try {
      const result = await resumeCommunicationRebuildJob(jobId)
      toast({
        title: 'Communication rebuild resumed',
        description: `Run ${result.job.id.slice(0, 8)} resumed from its stored checkpoint.`,
      })
      await refresh()
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to resume communication data rebuild'
      setError(message)
      toast({
        title: 'Resume failed',
        description: message,
        variant: 'destructive',
      })
    }
  }

  useEffect(() => {
    void refresh()
  }, [])

  useEffect(() => {
    const timer = window.setInterval(
      () => {
        void refresh()
      },
      isRebuilding ? 3000 : 10000
    )
    return () => window.clearInterval(timer)
  }, [isRebuilding])

  const statusBadges = useMemo(
    (): Array<{ label: string; value: number; icon: IconName }> => [
      { label: 'All Threads', value: overview?.threads ?? 0, icon: 'navigation.activity' },
      {
        label: 'Thread Participants',
        value: overview?.participants ?? 0,
        icon: 'navigation.contacts',
      },
      { label: 'Graph edges', value: overview?.graph_edges ?? 0, icon: 'entity.relationships' },
      { label: 'Cohorts', value: overview?.cohorts ?? 0, icon: 'action.branch' },
      { label: 'Workstreams', value: overview?.workstreams ?? 0, icon: 'entity.workflow' },
    ],
    [overview]
  )

  return (
    <PanelCard
      as="h4"
      title="Communication Intelligence"
      description="Imported emails are normalized into threads, participants, relationship edges, cohorts, and workstreams. New synced emails update these layers automatically. Older imported emails can be rebuilt once here."
      actions={
        <>
          <Button variant="neutral" size="sm" asChild>
            <Link href="/operations/communication">Open communication view</Link>
          </Button>
          <Button
            variant="neutral"
            size="sm"
            onClick={() => void refresh()}
            disabled={isLoading}
            loading={isLoading}
            leadingIcon="action.refresh"
          >
            Refresh
          </Button>
          <Button
            size="sm"
            onClick={() =>
              void (!isRebuilding && resumableFailedJob
                ? resumeRebuild(resumableFailedJob.id)
                : runRebuild())
            }
            disabled={isRebuilding}
            loading={isRebuilding}
          >
            {resumableFailedJob ? 'Resume Failed Rebuild' : 'Rebuild Existing Mail'}
          </Button>
        </>
      }
    >
      <Alert tone="info">
        <AlertDescription>
          Hat onboarding already reads the communication layer indirectly through normalized
          messages, thread summaries, cohort topics, workstream labels, and support scores. New
          emails flow in automatically after sync. Rebuild is only for older imported mail that
          predates this layer.
        </AlertDescription>
      </Alert>
      {coverageBanner ? (
        <Alert tone="info">
          <AlertDescription>{coverageBanner}</AlertDescription>
        </Alert>
      ) : null}
      {error ? (
        <Alert tone="danger" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {overview?.initialized === false && overview.warning ? (
        <Alert tone="info">
          <AlertDescription>{overview.warning}</AlertDescription>
        </Alert>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {statusBadges.map((item) => (
          <Badge size="xs" key={item.label} icon={item.icon}>
            {item.label}: {item.value}
          </Badge>
        ))}
        <Badge size="xs" icon={false}>
          Conversations: {overview?.multi_message_threads ?? 0}
        </Badge>
        <Badge size="xs" icon={false}>
          One-off emails: {overview?.single_message_threads ?? 0}
        </Badge>
        <Badge size="xs" icon={false}>
          Unique emails: {overview?.unique_participant_emails ?? 0}
        </Badge>
        <Badge size="xs" icon={false}>
          Auto-refresh: {isRebuilding ? '3s' : '10s'}
        </Badge>
        <Badge size="xs" icon={false}>
          Last update: {formatTs(lastUpdatedAt)}
        </Badge>
      </div>
      {latestJob ? (
        <PanelCard
          as="h4"
          title="Rebuild Jobs"
          description="Persisted communication rebuild history with live progress."
        >
          <div className="space-y-2 text-xs">
            {(() => {
              const meta = getJobMeta(latestJob)
              return (
                <>
                  <div className={styles.facts}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className={styles.factsTitle}>Latest job {latestJob.id.slice(0, 8)}</p>

                      <div className="flex items-center gap-2">
                        <Badge
                          size="xs"
                          tone={latestJob.status === 'failed' ? 'danger' : 'neutral'}
                          icon={latestJob.status === 'failed' ? undefined : false}
                        >
                          {latestJob.status}
                        </Badge>
                        {isResumableFailedJob(latestJob) && !isRebuilding ? (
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
                    <div className="flex flex-wrap gap-2">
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
                      <div className="mt-2 text-sara-color-status-danger-text">
                        {latestJob.error_message}
                      </div>
                    ) : null}
                  </div>
                </>
              )
            })()}
            {jobs.length > 1 ? (
              <div className="space-y-1">
                {jobs.slice(1).map((job) => (
                  <div key={job.id} className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs">{job.id.slice(0, 8)}</span>
                    <span className="text-sara-color-text-secondary">{job.status}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </PanelCard>
      ) : null}
      <div className="grid gap-3 lg:grid-cols-2">
        <PanelCard
          as="h4"
          title="Recent Conversations"
          description="Multi-message threads with real back-and-forth history."
        >
          <div className="space-y-2 text-xs">
            {conversationThreads.length === 0 ? (
              <div className="text-sara-color-text-secondary">
                No multi-message conversations yet.
              </div>
            ) : (
              conversationThreads.map((thread) => (
                <Link
                  key={thread.id}
                  href={`/operations/communication/threads/${thread.id}`}
                  className={styles.recordLink}
                >
                  <div className="font-medium text-sara-color-text-primary">
                    {preview(thread.subject_canonical, 'Untitled conversation')}
                  </div>
                  <div className="text-sara-color-text-secondary">
                    {preview(thread.ai_summary, 'No thread summary yet.')}
                  </div>
                  <div className="flex flex-wrap gap-2">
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
                      state: {thread.thread_state}
                    </Badge>
                    <Badge size="xs" icon={false}>
                      waiting on: {thread.waiting_on}
                    </Badge>
                  </div>
                </Link>
              ))
            )}
          </div>
        </PanelCard>

        <PanelCard
          as="h4"
          title="Recent One-off Emails"
          description="Single-message thread objects kept for lifecycle and future reply continuity."
        >
          <div className="space-y-2 text-xs">
            {oneOffThreads.length === 0 ? (
              <div className="text-sara-color-text-secondary">No one-off emails yet.</div>
            ) : (
              oneOffThreads.map((thread) => (
                <Link
                  key={thread.id}
                  href={`/operations/communication/threads/${thread.id}`}
                  className={styles.recordLink}
                >
                  <div className="font-medium text-sara-color-text-primary">
                    {preview(thread.subject_canonical, 'Untitled email')}
                  </div>
                  <div className="text-sara-color-text-secondary">
                    {preview(thread.ai_summary, 'No thread summary yet.')}
                  </div>
                  <div className="flex flex-wrap gap-2">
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
                      state: {thread.thread_state}
                    </Badge>
                    <Badge size="xs" icon={false}>
                      waiting on: {thread.waiting_on}
                    </Badge>
                  </div>
                </Link>
              ))
            )}
          </div>
        </PanelCard>

        <PanelCard
          as="h4"
          title="Cohorts"
          description="Stable relationship clusters derived from thread participants."
        >
          <div className="space-y-2 text-xs">
            {cohorts.length === 0 ? (
              <div className="text-sara-color-text-secondary">No cohort data yet.</div>
            ) : (
              cohorts.map((cohort) => (
                <Link
                  key={cohort.id}
                  href={`/operations/communication/cohorts/${cohort.id}`}
                  className={styles.recordLink}
                >
                  <div className="font-medium capitalize text-sara-color-text-primary">
                    {cohort.cohort_type}
                  </div>
                  <div className="text-sara-color-text-secondary">
                    {(cohort.dominant_topics || []).slice(0, 3).join(' · ') ||
                      'No dominant topics yet.'}
                  </div>
                  <div className="flex flex-wrap gap-2">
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
              ))
            )}
          </div>
        </PanelCard>

        <PanelCard
          as="h4"
          title="Workstreams"
          description="Ongoing business contexts above single threads."
        >
          <div className="space-y-2 text-xs">
            {workstreams.length === 0 ? (
              <div className="text-sara-color-text-secondary">No workstream data yet.</div>
            ) : (
              workstreams.map((workstream) => (
                <Link
                  key={workstream.id}
                  href={`/operations/communication/workstreams/${workstream.id}`}
                  className={styles.recordLink}
                >
                  <div className="font-medium text-sara-color-text-primary">
                    {preview(workstream.title || workstream.purpose_label, 'Untitled workstream')}
                  </div>
                  <div className="text-sara-color-text-secondary">
                    {preview(workstream.purpose_label, 'No purpose label yet.')}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Badge size="xs" icon={false}>
                      {workstream.thread_count} threads
                    </Badge>
                    <Badge size="xs" icon={false}>
                      {workstream.message_count} messages
                    </Badge>
                    <Badge size="xs" icon={false}>
                      state: {workstream.active_state}
                    </Badge>
                    <Badge size="xs" icon={false}>
                      waiting on: {workstream.waiting_on}
                    </Badge>
                    {workstream.business_stage ? (
                      <Badge size="xs" icon={false}>
                        stage: {workstream.business_stage}
                        {typeof workstream.stage_confidence === 'number'
                          ? ` (${Math.round(workstream.stage_confidence)})`
                          : ''}
                      </Badge>
                    ) : null}
                  </div>
                </Link>
              ))
            )}
          </div>
        </PanelCard>

        <PanelCard
          as="h4"
          title="Relationship Edges"
          description="Direct graph evidence derived from thread participation."
        >
          <div className="space-y-2 text-xs">
            {graphEdges.length === 0 ? (
              <div className="text-sara-color-text-secondary">No graph edges yet.</div>
            ) : (
              graphEdges.map((edge) => (
                <div key={edge.id} className={styles.facts}>
                  <p className={styles.factsTitle}>
                    {edge.node_a_type}:{' '}
                    <span className="text-sara-color-text-primary">
                      {edge.node_a_id.slice(0, 24)}
                    </span>
                  </p>
                  <div className="text-sara-color-text-secondary">
                    ↔ {edge.node_b_type}:{' '}
                    <span className="text-sara-color-text-primary">
                      {edge.node_b_id.slice(0, 24)}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-2">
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
              ))
            )}
          </div>
        </PanelCard>
      </div>
    </PanelCard>
  )
}
