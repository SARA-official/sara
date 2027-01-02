'use client'

import Link from 'next/link'
import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Alert, AlertDescription, Badge, Button, PanelCard, Skeleton } from '@/design-system'
import {
  getCommunicationOverview,
  listCommunicationRebuildJobs,
  type CommunicationOverview,
  type CommunicationRebuildJob,
} from '@/lib/api/communication'

import styles from './dashboard.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

function formatTs(value: string | null): string {
  if (!value) return 'n/a'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'n/a'
  return formatDisplayStamp(null, date, undefined, { style: STAMP.full })
}

function getJobMeta(job: CommunicationRebuildJob) {
  const meta = job.metadata_json || {}
  const totalAvailable = Number(meta.total_available_threads || 0)
  const overallProcessed = Number(meta.overall_processed_threads || job.processed_threads || 0)
  const coverageStatus =
    typeof meta.coverage_status === 'string' && meta.coverage_status.length > 0
      ? meta.coverage_status
      : 'unknown'
  return { totalAvailable, overallProcessed, coverageStatus }
}

export function CommunicationTransparencyCard() {
  const overviewQuery = useQuery<CommunicationOverview, Error>({
    queryKey: ['communication-overview'],
    queryFn: getCommunicationOverview,
    retry: false,
    staleTime: 60_000,
  })

  const jobsQuery = useQuery<CommunicationRebuildJob[], Error>({
    queryKey: ['communication-rebuild-jobs', 3],
    queryFn: () => listCommunicationRebuildJobs(3),
    retry: false,
    staleTime: 30_000,
    refetchInterval: (query) => {
      const active = query.state.data?.some(
        (job) => job.status === 'pending' || job.status === 'running'
      )
      return active ? 3000 : false
    },
  })

  const overview = overviewQuery.data ?? null
  const jobs = useMemo(() => jobsQuery.data ?? [], [jobsQuery.data])
  const latest = jobs[0] || null
  const latestCompleted = jobs.find((job) => job.status === 'completed') || null
  const isInitialLoading = overviewQuery.isLoading || jobsQuery.isLoading

  return (
    <PanelCard
      size="lg"
      title="Communication Intelligence"
      description="Email threads, participants, graph edges, cohorts, workstreams, and rebuild transparency."
    >
      <div className={styles.stack}>
        {isInitialLoading ? (
          <div className={styles.stack}>
            <div className="flex flex-wrap gap-2">
              {Array.from({ length: 6 }).map((_, index) => (
                <Skeleton size="md" className="w-28" key={index} />
              ))}
            </div>
            <Skeleton size="lg" />
            <div className={styles.end}>
              <Skeleton size="md" className="w-48" />
            </div>
          </div>
        ) : (
          <>
            {overview?.initialized === false && overview.warning ? (
              <Alert tone="info">
                <AlertDescription>{overview.warning}</AlertDescription>
              </Alert>
            ) : null}
            {latestCompleted ? (
              <Alert tone="info">
                <AlertDescription>
                  {(() => {
                    const meta = getJobMeta(latestCompleted)
                    if (meta.coverageStatus === 'full') {
                      return meta.totalAvailable > 0
                        ? `Historical coverage complete across ${meta.totalAvailable} threads.`
                        : 'Historical coverage complete.'
                    }
                    return meta.totalAvailable > 0
                      ? `Historical coverage is partial: ${meta.overallProcessed} of ${meta.totalAvailable} threads processed.`
                      : 'Historical coverage is partial.'
                  })()}
                </AlertDescription>
              </Alert>
            ) : null}
            <div className={styles.badges}>
              <Badge size="xs" icon="navigation.activity">
                Threads: {overview?.threads ?? 0}
              </Badge>
              <Badge size="xs" icon={false}>
                Conversations: {overview?.multi_message_threads ?? 0}
              </Badge>
              <Badge size="xs" icon={false}>
                One-off emails: {overview?.single_message_threads ?? 0}
              </Badge>
              <Badge size="xs" icon={false}>
                Thread participants: {overview?.participants ?? 0}
              </Badge>
              <Badge size="xs" icon={false}>
                Unique emails: {overview?.unique_participant_emails ?? 0}
              </Badge>
              <Badge size="xs" icon="entity.relationships">
                Edges: {overview?.graph_edges ?? 0}
              </Badge>
              <Badge size="xs" icon="navigation.contacts">
                Cohorts: {overview?.cohorts ?? 0}
              </Badge>
              <Badge size="xs" icon="entity.workflow">
                Workstreams: {overview?.workstreams ?? 0}
              </Badge>
            </div>
            {latest ? (
              <div className={styles.blockRow}>
                <div className={styles.strong}>Latest rebuild job {latest.id.slice(0, 8)}</div>
                <div className={styles.badges}>
                  <Badge
                    size="xs"
                    tone={latest.status === 'failed' ? 'danger' : 'neutral'}
                    icon={latest.status === 'failed' ? 'status.danger' : false}
                  >
                    {latest.status}
                  </Badge>
                  <Badge size="xs" icon={false}>
                    {latest.progress_percentage}%
                  </Badge>
                  <Badge size="xs" icon={false}>
                    started: {formatTs(latest.started_at)}
                  </Badge>
                </div>
              </div>
            ) : null}
            <div className={styles.end}>
              <Button variant="neutral" size="sm" trailingIcon="navigation.forward" asChild>
                <Link href="/operations/communication">Open communication view</Link>
              </Button>
            </div>
          </>
        )}
      </div>
    </PanelCard>
  )
}
