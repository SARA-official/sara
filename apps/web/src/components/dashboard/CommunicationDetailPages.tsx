'use client'

import Link from 'next/link'
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Alert, Badge, Button, Card, PanelCard, Skeleton, StateNotice } from '@/design-system'
import {
  getCommunicationCohortDetail,
  getCommunicationThreadDetail,
  getCommunicationWorkstreamDetail,
  type CommunicationCohortDetail,
  type CommunicationThreadDetail,
  type CommunicationWorkstreamDetail,
} from '@/lib/api/communication'

import { EntityKnowledgePanel } from '@/components/knowledge/EntityKnowledgePanel'

import { DashboardFrame } from './DashboardFrame'
import styles from './dashboard.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

function formatTs(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return 'n/a'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return formatDisplayStamp(null, date, undefined, { style: STAMP.full })
}

function text(value: unknown, fallback = 'n/a'): string {
  return typeof value === 'string' && value.trim().length > 0 ? value : fallback
}

export function CommunicationThreadDetailPage({ id }: { id: string }) {
  const [data, setData] = useState<CommunicationThreadDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setData(await getCommunicationThreadDetail(id))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load thread')
    } finally {
      setLoading(false)
    }
  }, [id])

  useEffect(() => {
    void load()
  }, [load])

  if (loading && !data) return <LoadingView label="Loading thread" />
  if (error || !data) return <ErrorView label="Thread" error={error} onRetry={load} />

  const thread = data.thread
  return (
    <DetailPage
      backHref="/operations/communication"
      title={text(thread.subject_canonical, 'Untitled conversation')}
      onRefresh={load}
    >
      <PanelCard
        size="lg"
        title="Thread Summary"
        description="Canonical conversation state and lifecycle."
      >
        <div className={styles.stack}>
          <div>{text(thread.ai_summary, 'No thread summary yet.')}</div>
          <div className={styles.badges}>
            <Badge size="xs" icon={false}>
              {thread.thread_kind === 'multi_message' ? 'conversation' : 'one-off email'}
            </Badge>
            <Badge size="xs" icon={false}>
              state: {text(thread.thread_state)}
            </Badge>
            <Badge size="xs" icon={false}>
              waiting on: {text(thread.waiting_on)}
            </Badge>
            <Badge size="xs" icon={false}>
              messages: {String(thread.message_count ?? 0)}
            </Badge>
            <Badge size="xs" icon={false}>
              participants: {String(thread.participant_count ?? 0)}
            </Badge>
            <Badge size="xs" icon={false}>
              last activity: {formatTs(thread.last_message_at)}
            </Badge>
          </div>
        </div>
      </PanelCard>
      <EntityKnowledgePanel
        entityType="email_thread"
        entityId={id}
        title="Thread AI Knowledge"
        description="Canonical AI summary and evidence for this communication thread."
      />
      <PanelCard size="lg" title="Participants">
        <div className={styles.rows}>
          {data.participants.map((participant, index) => (
            <div key={`${participant.id || index}`} className={styles.blockRow}>
              <div className={styles.strong}>{text(participant.email_norm)}</div>
              <div className={styles.badges}>
                <Badge size="xs" icon={false}>
                  role: {text(participant.role)}
                </Badge>
                <Badge size="xs" icon={false}>
                  messages: {String(participant.message_count ?? 0)}
                </Badge>
                <Badge size="xs" icon={false}>
                  direct: {String(participant.direct_message_count ?? 0)}
                </Badge>
                <Badge size="xs" icon={false}>
                  primary: {String(Boolean(participant.is_primary))}
                </Badge>
              </div>
            </div>
          ))}
        </div>
      </PanelCard>
      <PanelCard size="lg" title="Recent Messages">
        <div className={styles.rows}>
          {data.messages.map((message, index) => (
            <div key={`${message.id || index}`} className={styles.blockRow}>
              <div className={styles.strong}>
                {text(message.subject_raw || message.subject_normalized, 'Untitled message')}
              </div>
              <div className={styles.meta}>
                {text(message.direction)} · {text(message.from_email_norm)} ·{' '}
                {formatTs((message.sent_at as string) || (message.received_at as string) || null)}
              </div>
              <div className={styles.muted}>
                {text(message.body_clean_text, 'No cleaned body preview.').slice(0, 260)}
              </div>
            </div>
          ))}
        </div>
      </PanelCard>
    </DetailPage>
  )
}

export function CommunicationCohortDetailPage({ id }: { id: string }) {
  const [data, setData] = useState<CommunicationCohortDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setData(await getCommunicationCohortDetail(id))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load cohort')
    } finally {
      setLoading(false)
    }
  }, [id])
  useEffect(() => {
    void load()
  }, [load])
  if (loading && !data) return <LoadingView label="Loading cohort" />
  if (error || !data) return <ErrorView label="Cohort" error={error} onRetry={load} />
  const item = data.item
  return (
    <DetailPage
      backHref="/operations/communication"
      title={`Cohort: ${text(item.cohort_type)}`}
      onRefresh={load}
    >
      <PanelCard size="lg" title="Cohort Overview" description="Stable communication cluster.">
        <div className={styles.stack}>
          <div className={styles.badges}>
            <Badge size="xs" icon={false}>
              strength: {String(Math.round(Number(item.relationship_strength || 0)))}
            </Badge>
            <Badge size="xs" icon={false}>
              threads: {String(item.thread_count ?? 0)}
            </Badge>
            <Badge size="xs" icon={false}>
              messages: {String(item.message_count ?? 0)}
            </Badge>
            <Badge size="xs" icon={false}>
              last seen: {formatTs(item.last_seen_at)}
            </Badge>
            {item.dominant_business_stage ? (
              <Badge size="xs" icon={false}>
                stage: {String(item.dominant_business_stage)}
              </Badge>
            ) : null}
          </div>
          <div>
            {Array.isArray(item.dominant_topics) && item.dominant_topics.length > 0
              ? item.dominant_topics.join(' · ')
              : 'No dominant topics yet.'}
          </div>
        </div>
      </PanelCard>
      <EntityKnowledgePanel
        entityType="communication_cohort"
        entityId={id}
        title="Cohort AI Knowledge"
        description="Canonical AI summary and evidence for this relationship cohort."
      />
      <ThreadList title="Related Threads" threads={data.threads} />
    </DetailPage>
  )
}

export function CommunicationWorkstreamDetailPage({ id }: { id: string }) {
  const [data, setData] = useState<CommunicationWorkstreamDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setData(await getCommunicationWorkstreamDetail(id))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load workstream')
    } finally {
      setLoading(false)
    }
  }, [id])
  useEffect(() => {
    void load()
  }, [load])
  if (loading && !data) return <LoadingView label="Loading workstream" />
  if (error || !data) return <ErrorView label="Workstream" error={error} onRetry={load} />
  const item = data.item
  return (
    <DetailPage
      backHref="/operations/communication"
      title={text(item.title || item.purpose_label, 'Untitled workstream')}
      onRefresh={load}
    >
      <PanelCard
        size="lg"
        title="Workstream Overview"
        description="Ongoing business context across related threads."
      >
        <div className={styles.stack}>
          <div>{text(item.purpose_label, 'No purpose label yet.')}</div>
          <div className={styles.badges}>
            <Badge size="xs" icon={false}>
              state: {text(item.active_state)}
            </Badge>
            <Badge size="xs" icon={false}>
              waiting on: {text(item.waiting_on)}
            </Badge>
            <Badge size="xs" icon={false}>
              threads: {String(item.thread_count ?? 0)}
            </Badge>
            <Badge size="xs" icon={false}>
              messages: {String(item.message_count ?? 0)}
            </Badge>
            {item.business_stage ? (
              <Badge size="xs" icon={false}>
                stage: {String(item.business_stage)}
              </Badge>
            ) : null}
            <Badge size="xs" icon={false}>
              last activity: {formatTs(item.last_activity_at)}
            </Badge>
          </div>
        </div>
      </PanelCard>
      <EntityKnowledgePanel
        entityType="communication_workstream"
        entityId={id}
        title="Workstream AI Knowledge"
        description="Canonical AI summary and evidence for this workstream."
      />
      <ThreadList title="Related Threads" threads={data.threads} />
    </DetailPage>
  )
}

function ThreadList({
  title,
  threads,
}: {
  title: string
  threads: Array<Record<string, unknown>>
}) {
  return (
    <PanelCard size="lg" title={title}>
      <div className={styles.rows}>
        {threads.length === 0 ? (
          <StateNotice kind="empty" message="No related threads found." />
        ) : (
          threads.map((thread, index) => (
            <Link
              key={`${thread.id || index}`}
              href={`/operations/communication/threads/${thread.id}`}
              className={styles.blockLink}
            >
              <div className={styles.strong}>
                {text(thread.subject_canonical, 'Untitled conversation')}
              </div>
              <div className={styles.badges}>
                <Badge size="xs" icon={false}>
                  {thread.thread_kind === 'multi_message' ? 'conversation' : 'one-off email'}
                </Badge>
                <Badge size="xs" icon={false}>
                  messages: {String(thread.message_count ?? 0)}
                </Badge>
                <Badge size="xs" icon={false}>
                  participants: {String(thread.participant_count ?? 0)}
                </Badge>
                <Badge size="xs" icon={false}>
                  last activity: {formatTs(thread.last_message_at)}
                </Badge>
              </div>
            </Link>
          ))
        )}
      </div>
    </PanelCard>
  )
}

function DetailPage({
  backHref,
  title,
  onRefresh,
  children,
}: {
  backHref: string
  title: string
  onRefresh: () => void
  children: ReactNode
}) {
  return (
    <DashboardFrame
      width="detail"
      backHref={backHref}
      title={title}
      actions={
        <Button
          variant="neutral"
          size="sm"
          leadingIcon="action.refresh"
          onClick={() => void onRefresh()}
        >
          Refresh
        </Button>
      }
    >
      {children}
    </DashboardFrame>
  )
}

function LoadingView({ label }: { label: string }) {
  return (
    <div className={styles.page} data-width="detail" role="status" aria-label={label}>
      <Skeleton size="md" />
      {[0, 1, 2].map((card) => (
        <Card key={card}>
          <div className={styles.stack}>
            <Skeleton size="sm" />
            <Skeleton size="sm" />
            <Skeleton size="sm" />
          </div>
        </Card>
      ))}
    </div>
  )
}

function ErrorView({
  label,
  error,
  onRetry,
}: {
  label: string
  error: string | null
  onRetry: () => void
}) {
  return (
    <DashboardFrame width="detail" title={`${label} Unavailable`}>
      <Alert
        tone="danger"
        icon="status.error"
        description={error || `No ${label.toLowerCase()} data returned.`}
      />
      <div>
        <Button size="sm" onClick={() => void onRetry()}>
          Retry
        </Button>
      </div>
    </DashboardFrame>
  )
}
