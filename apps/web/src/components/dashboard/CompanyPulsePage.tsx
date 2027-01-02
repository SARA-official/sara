'use client'

import Link from 'next/link'
import { useQuery } from '@tanstack/react-query'
import type { CompanyPulseResponse } from '@sara/contracts'
import { getCompanyPulse, isActivityIntelligenceForbidden } from '@/lib/api/activity-intelligence'
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  PanelCard,
  Skeleton,
  StatTile,
  StateNotice,
} from '@/design-system'

import { DashboardFrame, DashboardNavigation } from './DashboardFrame'
import styles from './dashboard.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const DASHBOARD_NAV_ITEMS = [
  { href: '/operations', label: 'Overview' },
  { href: '/operations/company-pulse', label: 'Company Pulse' },
  { href: '/operations/processes', label: 'Process Center' },
  { href: '/operations/knowledge', label: 'Knowledge' },
  { href: '/operations/integrations', label: 'Integrations' },
  { href: '/operations/communication', label: 'Communication' },
]

function formatNumber(value: number): string {
  return new Intl.NumberFormat().format(value)
}

function formatTimestamp(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return formatDisplayStamp(null, date, undefined, { style: STAMP.medium })
}

function formatDuration(seconds: number | null): string {
  if (seconds === null) return 'Unavailable'
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

function formatLabel(value: string): string {
  return value.replace(/_/g, ' ')
}

function Metric({ label, value }: { label: string; value: number }) {
  return <StatTile appearance="plain" size="sm" label={label} value={formatNumber(value)} />
}

function LoadingPulse() {
  return (
    <div className={styles.columns} role="status" aria-live="polite">
      <p className="sr-only">Loading Company Pulse.</p>
      {Array.from({ length: 4 }).map((_, index) => (
        <Card key={index}>
          <div className={styles.stack}>
            <Skeleton size="sm" />
            <Skeleton size="lg" />
            <Skeleton size="lg" />
          </div>
        </Card>
      ))}
    </div>
  )
}

function RequestState({ error }: { error: Error }) {
  const forbidden = isActivityIntelligenceForbidden(error)
  return (
    <Alert tone="danger" role="alert" icon="status.error">
      <AlertDescription>
        <h2 className={styles.strong}>
          {forbidden ? 'Company Pulse access is restricted' : 'Company Pulse could not be loaded'}
        </h2>
        <p>
          {forbidden
            ? 'Your account is not authorized to view this workspace activity surface.'
            : 'The workspace activity summary is temporarily unavailable. No activity conclusion was inferred.'}
        </p>
      </AlertDescription>
    </Alert>
  )
}

function FreshnessSummary({ pulse }: { pulse: CompanyPulseResponse }) {
  const { freshness } = pulse
  const label =
    freshness.state === 'current'
      ? `Current · lag ${formatDuration(freshness.lag_seconds)}`
      : freshness.state === 'stale'
        ? `Stale · lag ${formatDuration(freshness.lag_seconds)}`
        : 'Unavailable'

  return (
    <div className={styles.metaRow}>
      <Badge
        size="xs"
        tone={freshness.state === 'stale' ? 'danger' : 'neutral'}
        icon={freshness.state === 'stale' ? 'status.danger' : false}
      >
        {`Freshness: ${label}`}
      </Badge>
      <span>Measured {formatTimestamp(freshness.measured_at)}</span>
    </div>
  )
}

function PulseOverview({ pulse }: { pulse: CompanyPulseResponse }) {
  const isEmpty = pulse.activity.event_count === 0
  const isPartial = pulse.coverage.state === 'partial'

  return (
    <>
      <Card>
        <div className={styles.stack}>
          <div className={styles.badges}>
            <Badge size="xs" icon={false}>
              Workspace scope
            </Badge>
            <Badge size="xs" icon={false}>
              {`${pulse.window.days}-day window`}
            </Badge>
            <Badge
              size="xs"
              tone={isPartial ? 'warning' : 'neutral'}
              icon={isPartial ? 'status.warning' : false}
            >
              {`Coverage: ${isPartial ? 'partial' : 'complete'}`}
            </Badge>
          </div>
          <div>
            <p>
              Event-derived activity and current workspace task signals. This is not a productivity
              or psychological assessment.
            </p>
            <p className={styles.meta}>
              As of {formatTimestamp(pulse.as_of)} · Window {formatTimestamp(pulse.window.from)} to{' '}
              {formatTimestamp(pulse.window.to)}
            </p>
          </div>
          <FreshnessSummary pulse={pulse} />
          {isPartial && pulse.coverage.limitations.length > 0 ? (
            <Alert role="status" title="Coverage limitations">
              <ul className={styles.bullets}>
                {pulse.coverage.limitations.map((limitation) => (
                  <li key={limitation}>{limitation}</li>
                ))}
              </ul>
            </Alert>
          ) : null}
        </div>
      </Card>

      {pulse.freshness.state === 'stale' ? (
        <Alert tone="info" role="status">
          <AlertDescription>
            Freshness is stale. Values below are labeled by their measurement basis; no currentness
            is implied.
          </AlertDescription>
        </Alert>
      ) : null}
      {pulse.freshness.state === 'unavailable' ? (
        <Alert tone="info" role="status">
          <AlertDescription>
            Freshness is unavailable for this window because no received event timestamp was
            available. Activity counts remain distinct from freshness.
          </AlertDescription>
        </Alert>
      ) : null}
      {isEmpty ? (
        <Alert tone="info" role="status">
          <AlertDescription>
            No activity events were recorded in this window. Current task and support snapshots,
            when available, are shown separately below.
          </AlertDescription>
        </Alert>
      ) : null}

      <div className={styles.columns}>
        <PanelCard
          size="lg"
          title="Activity summary"
          description="Counts derived from activity events in the selected window."
        >
          <div className={styles.kpis}>
            <Metric label="Events" value={pulse.activity.event_count} />
            <Metric label="Active users" value={pulse.activity.active_user_count} />
            <Metric label="Active days" value={pulse.activity.active_day_count} />
            <Metric label="Objects touched" value={pulse.activity.unique_object_count} />
            <Metric label="Tasks created" value={pulse.activity.task_created_count} />
            <Metric label="Tasks completed" value={pulse.activity.task_completed_count} />
            <Metric label="Tasks blocked" value={pulse.activity.task_blocked_count} />
            <Metric label="Sprints started" value={pulse.activity.sprint_started_count} />
            <Metric label="Sprints completed" value={pulse.activity.sprint_completed_count} />
            <Metric
              label="Suggestions generated"
              value={pulse.activity.suggestion_generated_count}
            />
            <Metric label="Suggestions accepted" value={pulse.activity.suggestion_accepted_count} />
            <Metric label="Approvals requested" value={pulse.activity.approval_requested_count} />
            <Metric label="Approvals approved" value={pulse.activity.approval_approved_count} />
            <Metric label="Approvals denied" value={pulse.activity.approval_denied_count} />
          </div>
        </PanelCard>

        <PanelCard
          size="lg"
          title="Current backlog"
          description="Current task rows measured at the as-of time, not historical activity."
        >
          <div className={styles.kpis}>
            <Metric label="Open tasks" value={pulse.backlog.open_count} />
            <Metric label="Overdue tasks" value={pulse.backlog.overdue_count} />
            <Metric label="Blocked tasks" value={pulse.backlog.blocked_count} />
          </div>
          <div>
            <div className={styles.between}>
              <span className={styles.strong}>Stale tasks</span>
              <Badge size="xs" icon={false}>
                Unavailable
              </Badge>
            </div>
            <p className={styles.meta}>
              No canonical stale predicate is available, so this value is not treated as zero.
            </p>
          </div>
        </PanelCard>

        <PanelCard
          size="lg"
          title="Friction and support"
          description="Rule-based and heuristic signals for support routing; they do not describe intent, productivity, or psychological state."
        >
          <div className={styles.kpis}>
            <Metric
              label="Tasks needing support"
              value={pulse.friction_support.tasks_needing_support}
            />
            <Metric
              label="Elevated support signals"
              value={pulse.friction_support.elevated_support_count}
            />
          </div>
          <p>
            <span className={styles.strong}>Most common friction reason: </span>
            <span className={styles.muted}>
              {pulse.friction_support.most_common_friction_reason
                ? formatLabel(pulse.friction_support.most_common_friction_reason)
                : 'Not recorded'}
            </span>
          </p>
        </PanelCard>

        <PanelCard
          size="lg"
          title="Authorized destinations"
          description="Only real, authorized links returned by the workspace endpoint appear here."
        >
          {pulse.links.length === 0 ? (
            <StateNotice kind="empty" message="No authorized destination links were returned." />
          ) : (
            <div className={styles.rows}>
              {pulse.links.map((link) => (
                <Link
                  key={`${link.object_type}:${link.object_id}`}
                  href={link.href}
                  className={styles.rowLink}
                >
                  <span className={styles.truncate}>{link.title}</span>
                  <span className={`${styles.metaFixed} ${styles.capital}`}>
                    {formatLabel(link.object_type)}
                  </span>
                </Link>
              ))}
            </div>
          )}
        </PanelCard>
      </div>

      <Card>
        <div className={styles.between}>
          <p className={styles.muted}>
            Authorized operators can inspect the underlying event ledger for diagnostic detail.
          </p>
          <Button asChild variant="neutral" size="sm">
            <Link href="/operations/activity-intelligence">Open activity ledger</Link>
          </Button>
        </div>
      </Card>
    </>
  )
}

export function CompanyPulsePage() {
  const pulseQuery = useQuery<CompanyPulseResponse, Error>({
    queryKey: ['activity-company-pulse'],
    queryFn: ({ signal }) => getCompanyPulse({ signal }),
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  })

  return (
    <DashboardFrame
      title="Company Pulse"
      description="A workspace-scoped view of event-derived activity, current backlog, and support signals."
      navigation={
        <DashboardNavigation
          label="Operations sections"
          items={DASHBOARD_NAV_ITEMS}
          activeHref="/operations/company-pulse"
        />
      }
    >
      {pulseQuery.isLoading ? (
        <LoadingPulse />
      ) : pulseQuery.error ? (
        <RequestState error={pulseQuery.error} />
      ) : pulseQuery.data ? (
        <PulseOverview pulse={pulseQuery.data} />
      ) : (
        <Alert tone="info" role="alert">
          <AlertDescription>Company Pulse returned no usable workspace data.</AlertDescription>
        </Alert>
      )}
    </DashboardFrame>
  )
}
