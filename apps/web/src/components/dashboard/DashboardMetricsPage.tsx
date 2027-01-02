'use client'

import Link from 'next/link'
import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Alert,
  Badge,
  Button,
  Card,
  PanelCard,
  Progress,
  Skeleton,
  StatTile,
  StateNotice,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  SearchField,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/design-system'
import type { DashboardMetricsResponse, MetricsCountBucket, TableMetric } from '@/lib/api/dashboard'
import { getDashboardMetrics } from '@/lib/api/dashboard'
import type {
  ImportReadinessPhaseSummary,
  ImportOverviewResponse,
  ImportOverviewRun,
  ImportProductStatus,
} from '@/lib/api/integrations'
import { getImportOverview } from '@/lib/api/integrations'
import { resolveSyncRunProgress } from '@/lib/sync-run-progress'
import {
  getDashboardRuntimeOverview,
  type DashboardRuntimeOverview,
} from '@/lib/api/dashboard-runtime'

import { CommunicationTransparencyCard } from './CommunicationTransparencyCard'
import { RecentActivityCard } from './RecentActivityCard'
import { DailyActivityMetricsCard } from './DailyActivityMetricsCard'
import { usePlatformAdminCapability } from '@/lib/hooks/usePlatformAdminCapability'

import { DashboardFrame, DashboardNavigation } from './DashboardFrame'
import styles from './dashboard.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

function formatNumber(value: number): string {
  return new Intl.NumberFormat().format(value)
}

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let size = bytes
  let idx = 0

  while (size >= 1024 && idx < units.length - 1) {
    size /= 1024
    idx += 1
  }

  const rounded = idx === 0 ? size.toFixed(0) : size.toFixed(1)
  return `${rounded} ${units[idx]}`
}

function formatTimestamp(value: string | null): string {
  if (!value) return '-'
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return value
  return formatDisplayStamp(null, parsed, undefined, { style: STAMP.full })
}

function integrationStateLabel(status: {
  connected: boolean
  access: 'available' | 'authorization_limited' | 'unavailable'
}): string {
  if (status.access === 'authorization_limited') return 'restricted'
  if (status.access === 'unavailable') return 'unavailable'
  return status.connected ? 'on' : 'off'
}

function recordFromUnknown(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function numberFromUnknown(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * `percent` is `null` whenever no real expected total backs it, and the caller must
 * then draw no progress bar. Microsoft mail reports `expected_total: 0` with a hardcoded
 * `progress_percent` of 99 or 100, which this must never render as progress.
 */
function readImportRunProgress(run: ImportOverviewRun | null): {
  expectedTotal: number
  processed: number
  newlyImported: number
  percent: number | null
  currentFolder: string | null
  currentLabel: string | null
} {
  if (!run) {
    return {
      expectedTotal: 0,
      processed: 0,
      newlyImported: 0,
      percent: null,
      currentFolder: null,
      currentLabel: null,
    }
  }
  const record = recordFromUnknown(run.counters) || {}
  const progress = resolveSyncRunProgress({
    ...record,
    expected_total: run.expected_total || record.expected_total,
    fetched: run.processed_total || record.fetched,
    progress_percent: run.progress_percent || record.progress_percent,
  })
  return {
    expectedTotal: progress.expectedTotal ?? 0,
    processed: progress.processed ?? 0,
    newlyImported: run.newly_imported || numberFromUnknown(record.upserted),
    percent: progress.percent,
    currentFolder: progress.currentFolder,
    currentLabel: progress.currentLabel,
  }
}

function shouldPollImportOverview(overview?: ImportOverviewResponse | null): boolean {
  if (!overview) return false
  if (overview.active_runs.length > 0) return true
  const statuses: Array<ImportProductStatus | undefined> = [
    ...overview.latest_runs.map((run) => run.product_status),
    ...overview.recoverable_runs.map((run) => run.product_status),
    ...overview.account_summaries.map((account) => account.product_status),
  ]
  return statuses.some(
    (status) =>
      status === 'importing' ||
      status === 'import_complete_processing_pending' ||
      status === 'processing' ||
      status === 'delayed' ||
      status === 'stuck' ||
      status === 'partial_needs_continuation'
  )
}

function phaseStatusLabel(phase: ImportReadinessPhaseSummary): string {
  if (phase.status === 'complete') return 'ready'
  if (phase.status === 'processing') return 'processing'
  if (phase.status === 'waiting') return 'waiting'
  if (phase.status === 'stuck') return 'stuck'
  if (phase.status === 'support_required') return 'needs support'
  return 'not needed'
}

function importantPhaseSummary(phases?: ImportReadinessPhaseSummary[]): string | null {
  const phase = (phases || []).find(
    (candidate) =>
      candidate.status === 'stuck' ||
      candidate.status === 'support_required' ||
      candidate.status === 'processing' ||
      candidate.status === 'waiting'
  )
  if (!phase) return null
  const outstanding = phase.pending + phase.running + phase.failed + phase.stale
  return `${phase.label}: ${phaseStatusLabel(phase)}${
    outstanding > 0 ? ` (${formatNumber(outstanding)})` : ''
  }`
}

function BucketList({ title, rows }: { title: string; rows: MetricsCountBucket[] }) {
  return (
    <div className="space-y-2">
      <p className={styles.label}>{title}</p>
      {rows.length === 0 ? (
        <StateNotice kind="empty" message="No data" />
      ) : (
        <div className={styles.rows}>
          {rows.map((row) => (
            <div key={row.key} className={styles.row}>
              <span className={styles.strong}>{row.key}</span>
              <Badge size="xs" icon={false}>
                {formatNumber(row.count)}
              </Badge>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

const DASHBOARD_NAV_ITEMS = [
  { href: '/operations', label: 'Overview' },
  { href: '/operations/processes', label: 'Process Center' },
  { href: '/operations/knowledge', label: 'Knowledge' },
  { href: '/operations/integrations', label: 'Integrations' },
  { href: '/operations/communication', label: 'Communication' },
]

function SummaryCardSkeleton() {
  return (
    <Card>
      <div className={styles.stack}>
        <Skeleton size="sm" className="w-28" />
        <Skeleton size="md" className="w-20" />

        <Skeleton size="xs" className="w-36" />
      </div>
    </Card>
  )
}

function RuntimeCardSkeleton() {
  return (
    <Card>
      <div className={styles.stack}>
        <Skeleton size="sm" className="w-32" />
        <Skeleton size="md" className="w-24" />

        <Skeleton size="xs" className="w-40" />
        <Skeleton size="xs" className="w-32" />
      </div>
    </Card>
  )
}

function TableSkeleton({ rows = 6, columns = 5 }: { rows?: number; columns?: number }) {
  return (
    <div className="space-y-2">
      {Array.from({ length: rows }).map((_, rowIndex) => (
        <div
          key={rowIndex}
          className="grid gap-3 px-3 py-2"
          style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
        >
          {Array.from({ length: columns }).map((__, columnIndex) => (
            <Skeleton size="sm" key={columnIndex} />
          ))}
        </div>
      ))}
    </div>
  )
}

export function DashboardMetricsPage() {
  const [tableSearch, setTableSearch] = useState('')
  const [scopeFilter, setScopeFilter] = useState<'all' | 'tenant' | 'global'>('all')
  const {
    isPlatformAdmin,
    isChecking: isCheckingPlatformCapability,
    error: platformCapabilityError,
    retry: retryPlatformCapability,
  } = usePlatformAdminCapability()

  const metricsQuery = useQuery<DashboardMetricsResponse, Error>({
    queryKey: ['dashboard-metrics', { includeGlobal: false, windowDays: 30 }],
    queryFn: () =>
      getDashboardMetrics({
        includeGlobal: false,
        includeTableMetrics: false,
        windowDays: 30,
      }),
    staleTime: 60_000,
  })

  const runtimeQuery = useQuery<DashboardRuntimeOverview, Error>({
    queryKey: ['dashboard-runtime-overview', { includePlatformDiagnostics: isPlatformAdmin }],
    queryFn: () => getDashboardRuntimeOverview({ includePlatformDiagnostics: isPlatformAdmin }),
    enabled: !isCheckingPlatformCapability && !platformCapabilityError,
    retry: false,
    staleTime: 60_000,
  })

  const importQuery = useQuery<ImportOverviewResponse, Error>({
    queryKey: ['integration-import-overview', 30],
    queryFn: () => getImportOverview(30),
    retry: false,
    staleTime: 30_000,
    refetchInterval: (query) => (shouldPollImportOverview(query.state.data) ? 30_000 : false),
  })

  const metrics = metricsQuery.data ?? null
  const runtimeOverview = runtimeQuery.data ?? null
  const importOverview = importQuery.data ?? null
  const error = metricsQuery.error?.message ?? null
  const isRefreshing = metricsQuery.isFetching || runtimeQuery.isFetching || importQuery.isFetching

  const refreshDashboard = () => {
    void metricsQuery.refetch()
    if (platformCapabilityError) void retryPlatformCapability()
    else void runtimeQuery.refetch()
    void importQuery.refetch()
  }

  const filteredTables = useMemo(() => {
    if (!metrics) return []

    return metrics.table_metrics.filter((table) => {
      const matchesScope = scopeFilter === 'all' || table.scope === scopeFilter
      const query = tableSearch.trim().toLowerCase()
      const matchesQuery = !query || table.table_name.toLowerCase().includes(query)
      return matchesScope && matchesQuery
    })
  }, [metrics, scopeFilter, tableSearch])

  const topTables = useMemo<TableMetric[]>(() => {
    if (!metrics) return []
    return metrics.table_metrics.slice(0, 5)
  }, [metrics])

  const dashboardImportRun = useMemo(() => {
    if (!importOverview) return null
    return (
      importOverview.active_runs[0] ||
      importOverview.recoverable_runs[0] ||
      importOverview.latest_runs.find(
        (run) => run.product_status && run.product_status !== 'complete'
      ) ||
      null
    )
  }, [importOverview])

  const dashboardImportProgress = useMemo(
    () => readImportRunProgress(dashboardImportRun),
    [dashboardImportRun]
  )

  return (
    <DashboardFrame
      title="Database Dashboard"
      description={
        metrics ? (
          `Generated ${formatTimestamp(metrics.generated_at)} for tenant ${metrics.tenant_id}`
        ) : metricsQuery.isLoading ? (
          <Skeleton size="xs" />
        ) : (
          'Dashboard snapshot unavailable.'
        )
      }
      actions={
        <Button
          variant="neutral"
          size="sm"
          leadingIcon="action.refresh"
          onClick={refreshDashboard}
          loading={isRefreshing}
        >
          Refresh
        </Button>
      }
      navigation={
        <DashboardNavigation
          label="Dashboard sections"
          items={DASHBOARD_NAV_ITEMS}
          activeHref="/operations"
        />
      }
    >
      {error ? (
        <Alert
          tone="danger"
          icon="status.error"
          title="Metrics Refresh Failed"
          description={`${
            metrics
              ? 'Showing the last loaded dashboard snapshot.'
              : 'Dashboard metrics are unavailable.'
          } ${error}`}
        />
      ) : null}

      {importQuery.isLoading ? (
        <Card>
          <div className={styles.stack}>
            <Skeleton size="sm" className="w-48" />
            <Skeleton size="sm" className="w-64 max-w-full" />

            <div className={styles.between}>
              <Skeleton size="sm" className="w-48" />
              <Skeleton size="sm" className="w-36" />
            </div>
            <Skeleton size="xs" />
          </div>
        </Card>
      ) : dashboardImportRun ? (
        <PanelCard
          size="lg"
          title={
            dashboardImportRun.product_status_label ||
            (dashboardImportRun.status === 'running'
              ? `${dashboardImportRun.provider_label} ${dashboardImportRun.type} import`
              : `Needs continuation: ${dashboardImportRun.provider_label} ${dashboardImportRun.type}`)
          }
          description={
            dashboardImportRun.product_status_detail ||
            `${dashboardImportRun.account_name}${
              dashboardImportRun.status !== 'running'
                ? ' - last run stopped before the selected import finished'
                : ''
            }`
          }
          actions={
            <div className={styles.inline}>
              <Badge size="xs" icon={false}>
                {dashboardImportRun.product_status_label || dashboardImportRun.status}
              </Badge>
              <Button variant="neutral" size="sm" asChild>
                <Link
                  href={`/operations/imports?provider=${dashboardImportRun.provider}${
                    dashboardImportRun.account_id
                      ? `&account_id=${dashboardImportRun.account_id}`
                      : ''
                  }`}
                >
                  Open Import Center
                </Link>
              </Button>
            </div>
          }
        >
          <div className={styles.stack}>
            {importantPhaseSummary(dashboardImportRun.phase_summaries) ? (
              <div className={styles.meta}>
                {importantPhaseSummary(dashboardImportRun.phase_summaries)}
              </div>
            ) : null}
            <div className={styles.between}>
              <span>
                {dashboardImportProgress.expectedTotal > 0
                  ? `${formatNumber(dashboardImportProgress.processed)} of ${formatNumber(
                      dashboardImportProgress.expectedTotal
                    )} messages scanned`
                  : `${formatNumber(dashboardImportProgress.processed)} messages processed`}
              </span>
              <span className={styles.muted}>
                {formatNumber(dashboardImportProgress.newlyImported)} newly imported/upserted
              </span>
            </div>
            {/* No expected total means no honest percentage — the counts above stand alone. */}
            {dashboardImportProgress.percent !== null ? (
              <Progress
                label="Import progress"
                statusText={`${Math.round(dashboardImportProgress.percent)} %`}
                value={dashboardImportProgress.percent}
                size="sm"
                visuallyHiddenHeader
              />
            ) : null}
            <div className={styles.metaRow}>
              <span>Started {formatTimestamp(dashboardImportRun.started_at)}</span>
              {dashboardImportRun.range_label ? (
                <span>{dashboardImportRun.range_label}</span>
              ) : null}
              {dashboardImportProgress.currentFolder ? (
                <span>Current folder: {dashboardImportProgress.currentFolder}</span>
              ) : null}
              {dashboardImportProgress.currentLabel ? (
                <span>Current label: {dashboardImportProgress.currentLabel}</span>
              ) : null}
              {dashboardImportRun.failed_messages || dashboardImportRun.failed_attachments ? (
                <span>
                  {formatNumber(
                    dashboardImportRun.failed_messages + dashboardImportRun.failed_attachments
                  )}{' '}
                  errors need attention
                </span>
              ) : null}
              {(dashboardImportRun.downstream_pending || 0) +
                (dashboardImportRun.downstream_running || 0) +
                (dashboardImportRun.downstream_failed || 0) >
              0 ? (
                <span>
                  Downstream:{' '}
                  {formatNumber(
                    (dashboardImportRun.downstream_pending || 0) +
                      (dashboardImportRun.downstream_running || 0) +
                      (dashboardImportRun.downstream_failed || 0)
                  )}{' '}
                  item
                  {(dashboardImportRun.downstream_pending || 0) +
                    (dashboardImportRun.downstream_running || 0) +
                    (dashboardImportRun.downstream_failed || 0) ===
                  1
                    ? ''
                    : 's'}
                </span>
              ) : null}
            </div>
          </div>
        </PanelCard>
      ) : null}

      {platformCapabilityError ? (
        <PanelCard
          size="lg"
          title="Diagnostic access unknown"
          description="SARA could not verify whether this account can read platform diagnostics. No heartbeat state has been inferred."
        >
          <Button variant="neutral" size="sm" onClick={() => void retryPlatformCapability()}>
            Retry access check
          </Button>
        </PanelCard>
      ) : isCheckingPlatformCapability || runtimeQuery.isLoading ? (
        <div className={styles.tiles}>
          {Array.from({ length: 4 }).map((_, index) => (
            <RuntimeCardSkeleton key={index} />
          ))}
        </div>
      ) : runtimeOverview ? (
        <>
          <div className={styles.tiles}>
            <StatTile
              label="CoreEngine Team Registry"
              value={<>v{runtimeOverview.team?.version ?? 0}</>}
              hint={
                <>
                  Agents enabled: {runtimeOverview.team?.enabled_agent_count ?? 0} /{' '}
                  {runtimeOverview.team?.agent_count ?? 0}
                </>
              }
            />
            <StatTile
              label="HeartBeat"
              value={
                runtimeOverview.heartbeatAccess === 'authorization_limited'
                  ? 'Access limited'
                  : runtimeOverview.heartbeat === null
                    ? 'Unavailable'
                    : runtimeOverview.heartbeat.enabled
                      ? 'Running'
                      : 'Stopped'
              }
              hint={
                <>
                  {runtimeOverview.heartbeatAccess === 'authorization_limited' ? (
                    <>Platform diagnostic access is required to inspect heartbeat liveness.</>
                  ) : runtimeOverview.heartbeat ? (
                    <>
                      Worker: {runtimeOverview.heartbeat.config.worker_id ?? '-'}
                      <br />
                      Comm rebuild:{' '}
                      {runtimeOverview.heartbeat.communication_rebuild.summary.running} running /{' '}
                      {runtimeOverview.heartbeat.communication_rebuild.summary.pending} queued
                    </>
                  ) : (
                    <>Heartbeat diagnostics could not be loaded.</>
                  )}
                </>
              }
            />
            <StatTile
              label="Agent Service Runs"
              value={runtimeOverview.autonomyRunCount}
              hint={
                <>
                  Preflight ready:{' '}
                  {runtimeOverview.agenticPreflight?.ready === true ? 'yes' : 'no / unknown'}
                </>
              }
            />
            <StatTile
              label="Tools Connected"
              value={runtimeOverview.toolCapabilities?.allowed_tools.length ?? 0}
              hint={
                <>
                  {runtimeOverview.integrations
                    ? `Google ${integrationStateLabel(runtimeOverview.integrations.google)} · Microsoft ${integrationStateLabel(runtimeOverview.integrations.microsoft)} · IMAP ${integrationStateLabel(runtimeOverview.integrations.imap)} · Telegram ${integrationStateLabel(runtimeOverview.integrations.telegram)}`
                    : 'Integration status unavailable'}
                </>
              }
            />
          </div>

          <PanelCard
            size="lg"
            title="Recent Agent Service Runs"
            description="Latest autonomy/agentic run records"
          >
            {runtimeOverview.recentAutonomyRuns.length ? (
              <div className={styles.rows}>
                {runtimeOverview.recentAutonomyRuns.map((run) => (
                  <div key={run.id} className={styles.row}>
                    <div className="min-w-0">
                      <p className={styles.mono}>{run.id}</p>
                      <p className={styles.meta}>Updated {formatTimestamp(run.updated_at)}</p>
                    </div>
                    <Badge size="xs" icon={false}>
                      {run.status}
                    </Badge>
                  </div>
                ))}
              </div>
            ) : (
              <StateNotice kind="empty" message="No recent runs found." />
            )}
          </PanelCard>
        </>
      ) : (
        <Alert
          tone="warning"
          icon="status.warning"
          title="Runtime Overview Unavailable"
          description="Core runtime diagnostics did not load, but dashboard metrics can still be reviewed."
        />
      )}

      <CommunicationTransparencyCard />

      <RecentActivityCard />

      <DailyActivityMetricsCard />

      {metrics ? (
        <>
          <div className={styles.tiles}>
            <StatTile
              label="Total Rows"
              value={
                metrics.database.table_metrics_collected
                  ? formatNumber(metrics.database.total_rows)
                  : 'Deferred'
              }
              hint={
                <>
                  {metrics.database.table_metrics_collected
                    ? `${formatNumber(metrics.database.included_tables)} included tables`
                    : 'Detailed table scans are excluded from the live overview'}
                </>
              }
            />
            <StatTile
              label="Database Size"
              value={formatBytes(metrics.database.size_bytes)}
              hint={<>{formatNumber(metrics.database.discovered_tables)} tables discovered</>}
            />
            <StatTile
              label="Audit Activity"
              value={formatNumber(metrics.logs.audit_activity.total)}
              hint={<>{formatNumber(metrics.logs.audit_activity.last_24h)} in the last 24h</>}
            />
            <StatTile
              label="Interaction Events"
              value={formatNumber(metrics.logs.interaction_event.total)}
              hint={<>{formatNumber(metrics.logs.interaction_event.last_24h)} in the last 24h</>}
            />
          </div>

          <div className={styles.columns}>
            <PanelCard
              size="lg"
              title="Table Footprint"
              icon="entity.database"
              description="Largest tables by row count"
            >
              {!metrics.database.table_metrics_collected ? (
                <p className={styles.muted}>
                  Table-level row counts are intentionally deferred so the operational overview
                  remains responsive.
                </p>
              ) : topTables.length === 0 ? (
                <StateNotice kind="empty" message="No table metrics available." />
              ) : (
                <div className={styles.rows}>
                  {topTables.map((table) => (
                    <div key={table.table_name} className={styles.row}>
                      <div className="min-w-0">
                        <p className={styles.strong}>{table.table_name}</p>
                        <p className={styles.meta}>{table.scope}</p>
                      </div>
                      <Badge size="xs" icon={false}>
                        {formatNumber(table.row_count)}
                      </Badge>
                    </div>
                  ))}
                </div>
              )}
            </PanelCard>

            <PanelCard
              size="lg"
              title="Log Plane Snapshot"
              icon="navigation.analytics"
              description="Audit and telemetry coverage"
            >
              <div className={styles.rows}>
                <div className={styles.row}>
                  <span>Audit revisions</span>
                  <Badge size="xs" icon={false}>
                    {formatNumber(metrics.logs.audit_revisions.total)}
                  </Badge>
                </div>
                <div className={styles.row}>
                  <span>Interaction sessions</span>
                  <Badge size="xs" icon={false}>
                    {formatNumber(metrics.logs.interaction_session.total)}
                  </Badge>
                </div>
                <div className={styles.row}>
                  <span>Open sessions</span>
                  <Badge size="xs" icon={false}>
                    {formatNumber(metrics.logs.interaction_session.open_sessions)}
                  </Badge>
                </div>
                <div className={styles.row}>
                  <span>Interaction debug rows</span>
                  <Badge size="xs" icon={false}>
                    {formatNumber(metrics.logs.interaction_debug.total)}
                  </Badge>
                </div>
                <div className={styles.row}>
                  <span>Distinct traces</span>
                  <Badge size="xs" icon={false}>
                    {formatNumber(metrics.logs.interaction_event.distinct_trace_count)}
                  </Badge>
                </div>
              </div>
            </PanelCard>
          </div>

          {metrics.database.table_metrics_collected ? (
            <PanelCard
              size="lg"
              title="All Table Metrics"
              description="Complete table list with scope, counts, and freshness"
            >
              <div className={styles.filters}>
                <SearchField
                  placeholder="Search table..."
                  aria-label="Search table"
                  clearLabel="Clear search"
                  value={tableSearch}
                  onChange={setTableSearch}
                />
                <Select
                  value={scopeFilter}
                  onValueChange={(value) => setScopeFilter(value as 'all' | 'tenant' | 'global')}
                >
                  <SelectTrigger size="sm" fill aria-label="Scope">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All scopes</SelectItem>
                    <SelectItem value="tenant">Tenant only</SelectItem>
                    <SelectItem value="global">Global only</SelectItem>
                  </SelectContent>
                </Select>
                <div className={styles.meta}>
                  Showing {formatNumber(filteredTables.length)} of{' '}
                  {formatNumber(metrics.table_metrics.length)} tables
                </div>
              </div>

              <div className={styles.scrollTable}>
                <Table density="compact">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Table</TableHead>
                      <TableHead>Scope</TableHead>
                      <TableHead numeric>Rows</TableHead>
                      <TableHead>Latest Created</TableHead>
                      <TableHead>Latest Updated</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredTables.map((table) => (
                      <TableRow key={table.table_name}>
                        <TableCell>
                          <code className={styles.mono}>{table.table_name}</code>
                        </TableCell>
                        <TableCell>
                          <Badge
                            size="xs"
                            tone={table.scope === 'tenant' ? 'success' : 'neutral'}
                            icon={table.scope === 'tenant' ? 'status.success' : false}
                          >
                            {table.scope}
                          </Badge>
                        </TableCell>
                        <TableCell numeric>{formatNumber(table.row_count)}</TableCell>
                        <TableCell>{formatTimestamp(table.latest_created_at)}</TableCell>
                        <TableCell>{formatTimestamp(table.latest_updated_at)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </PanelCard>
          ) : null}

          <div className={styles.columns}>
            <PanelCard
              size="lg"
              title="Audit Activity"
              description={formatTimestamp(metrics.logs.audit_activity.latest_created_at)}
            >
              <BucketList title="By Action" rows={metrics.logs.audit_activity.by_action} />
              <BucketList title="By Status" rows={metrics.logs.audit_activity.by_status} />
            </PanelCard>

            <PanelCard
              size="lg"
              title="Interaction Events"
              description={
                <>Latest: {formatTimestamp(metrics.logs.interaction_event.latest_created_at)}</>
              }
            >
              <BucketList
                title="By Event Type"
                rows={metrics.logs.interaction_event.by_event_type}
              />
              <BucketList
                title="By Actor Type"
                rows={metrics.logs.interaction_event.by_actor_type}
              />
            </PanelCard>
          </div>

          <PanelCard
            size="lg"
            title={<>Telemetry Daily ({metrics.logs.telemetry_daily.window_days}d)</>}
            description="Aggregated long-term metrics from telemetry_daily"
          >
            <div className={styles.tiles}>
              {metrics.logs.telemetry_daily.totals_by_metric_key.map((row) => (
                <StatTile
                  key={row.metric_key}
                  appearance="plain"
                  size="sm"
                  label={row.metric_key}
                  value={formatNumber(row.metric_value)}
                />
              ))}
              {metrics.logs.telemetry_daily.totals_by_metric_key.length === 0 && (
                <StateNotice kind="empty" message="No telemetry_daily rows in window." />
              )}
            </div>

            <div className={styles.scrollTable}>
              <Table density="compact">
                <TableHeader>
                  <TableRow>
                    <TableHead>Day</TableHead>
                    <TableHead>Metric Key</TableHead>
                    <TableHead numeric>Value</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {metrics.logs.telemetry_daily.rows.map((row) => (
                    <TableRow key={`${row.day}-${row.metric_key}`}>
                      <TableCell>{row.day}</TableCell>
                      <TableCell>
                        <code className={styles.mono}>{row.metric_key}</code>
                      </TableCell>
                      <TableCell numeric>{formatNumber(row.metric_value)}</TableCell>
                    </TableRow>
                  ))}
                  {metrics.logs.telemetry_daily.rows.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={3} className={styles.muted}>
                        No telemetry rows found.
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          </PanelCard>
        </>
      ) : metricsQuery.isLoading ? (
        <>
          <div className={styles.tiles}>
            {Array.from({ length: 4 }).map((_, index) => (
              <SummaryCardSkeleton key={index} />
            ))}
          </div>
          <div className={styles.columns}>
            <Card>
              <div className={styles.stack}>
                <Skeleton size="sm" className="w-40" />
                <Skeleton size="sm" className="w-56" />

                {Array.from({ length: 5 }).map((_, index) => (
                  <Skeleton size="md" key={index} />
                ))}
              </div>
            </Card>
            <Card>
              <div className={styles.stack}>
                <Skeleton size="sm" className="w-40" />
                <Skeleton size="sm" className="w-56" />

                {Array.from({ length: 5 }).map((_, index) => (
                  <Skeleton size="md" key={index} />
                ))}
              </div>
            </Card>
          </div>
          <Card>
            <div className={styles.stack}>
              <Skeleton size="md" className="w-44" />
              <Skeleton size="sm" className="w-72 max-w-full" />

              <TableSkeleton rows={8} columns={5} />
            </div>
          </Card>
        </>
      ) : null}
    </DashboardFrame>
  )
}
