'use client'

import { useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import Link from 'next/link'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { StructuredErrorCard } from '@/components/ux/StructuredErrorCard'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Badge,
  Button,
  Card,
  CodeBlock,
  Field,
  InfoPopover,
  Input,
  Label,
  PanelCard,
  SaraIcon,
  SearchField,
  Skeleton,
  StatTile,
  StateNotice,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  cn,
  type IconName,
  type PrimitiveTone,
} from '@/design-system'
import {
  LoadingRows as LoadingList,
  OperationsPage,
  SelectField,
  ops,
} from '../_parts/OperationsParts'
import { readRetryBudgetJustSpent } from '@/lib/api/read-retry'
import { usePlatformAdminCapability } from '@/lib/hooks/usePlatformAdminCapability'
import {
  ActiveWorkApiError,
  getProcessOverview,
  getActiveWorkPage,
  getRecoveryAuditPage,
  ProcessOverviewApiError,
  stopActiveWorkItem,
  type ActiveWorkCost,
  type ActiveWorkCostAmount,
  type ActiveWorkItem,
  type ActiveWorkPage,
  type ActiveWorkSource,
  type ActiveWorkStatus,
  type ProcessClassification,
  type ProcessCounts,
  type ProcessLaneOverview,
  type ProcessOverviewItem,
  type ProcessOverviewResponse,
  type ProcessOverviewSummary,
  type ProcessStatus,
  type RecoveryAuditEntry,
  type RecoveryAuditPage,
} from '@/lib/api/processes'
import laneInventoryStyles from './lane-inventory.module.css'
import css from './process-center.module.css'

const AUTO_REFRESH_MS = 15_000

const STATUS_HELP: Record<ProcessStatus, string> = {
  healthy: 'The source currently reports this process as available or healthy.',
  running: 'Work is actively in progress according to a queue, ledger, or account state.',
  waiting: 'Work is queued or pending and should be picked up by a worker or scheduler.',
  paused: 'Processing is intentionally paused and should not advance until resumed.',
  blocked: 'The process cannot advance until a dependency, configuration, or approval is fixed.',
  failed: 'The latest durable state or queue state reports an error.',
  partial: 'Some work completed, but the selected scope did not fully finish.',
  completed: 'The latest known work for this row finished successfully.',
  disabled: 'The process or account is intentionally not active.',
  legacy: 'This row belongs to an old or one-off process family.',
  stale: 'The row looks active, but its heartbeat, lease, or queue activity is too old to trust.',
  unknown: 'The process is registered, but no live source currently proves its runtime state.',
}

const ACTIVE_WORK_STATUS_LABELS: Record<ActiveWorkStatus, string> = {
  queued: 'Eingeplant',
  running: 'Läuft',
  waiting: 'Wartet',
}

const ACTIVE_WORK_SOURCE_LABELS: Record<ActiveWorkSource, string> = {
  chat_turn: 'Chat',
  agent_session: 'Agentenlauf',
  task: 'Aufgabe',
  evidence_research_run: 'Recherche',
  communication_rebuild_job: 'Kommunikationsaufbau',
  asset_processing_jobs: 'Medienverarbeitung',
  artifact_render_operation: 'Dokumentrendering',
}

const ACTIVE_WORK_COST_QUALITY_LABELS: Record<ActiveWorkCostAmount['quality'], string> = {
  estimated: 'geschätzt',
  provider_reported: 'vom Anbieter gemeldet',
  reconciled: 'abgeglichen',
  unknown: 'Qualität unbekannt',
}

const CLASSIFICATION_HELP: Record<ProcessClassification, string> = {
  required: 'Part of the expected current system foundation.',
  transitional: 'Still needed during migration, but not the final target shape.',
  legacy: 'Old or one-off behavior kept for visibility or cleanup.',
  noisy: 'Known to produce low-signal rows that should not dominate normal operations.',
  stale: 'Classified as stale because the source evidence is too old or contradictory.',
  broken: 'Known broken behavior that should be fixed or retired.',
  duplicate: 'Overlaps with another process family and may be consolidated later.',
  unknown: 'Ownership or lifecycle is not fully understood yet.',
}

const SOURCE_HELP: Record<string, string> = {
  registry: 'Static process registry metadata. It tells us what this process is supposed to be.',
  queue: 'Redis/BullMQ queue state. It tells us waiting, active, delayed, and failed job counts.',
  db: 'Durable database ledger state. It is the strongest source for completed, failed, partial, and stale work.',
  runtime: 'Runtime/account state such as disabled sync, expired leases, or live process evidence.',
  health: 'Connectivity health only. It must not override stale queues or failed database ledgers.',
}

const SUMMARY_HELP: Record<string, string> = {
  Total:
    'Number of rows currently shown after filters. It is not the total number of emails, assets, or jobs.',
  Stale:
    'Rows that look active or expected but have old heartbeat, lease, queue, or ledger evidence.',
  Failed: 'Rows whose latest queue or durable ledger state reports an error.',
  Blocked: 'Rows that cannot advance until a dependency, configuration, or approval is fixed.',
  Running: 'Rows currently reported as in progress.',
  Waiting: 'Rows queued or pending work.',
}

const STATUS_OPTIONS: Array<{ value: ProcessStatus | 'all'; label: string }> = [
  { value: 'all', label: 'All statuses' },
  { value: 'stale', label: 'Stale' },
  { value: 'failed', label: 'Failed' },
  { value: 'blocked', label: 'Blocked' },
  { value: 'running', label: 'Running' },
  { value: 'waiting', label: 'Waiting' },
  { value: 'partial', label: 'Partial' },
  { value: 'healthy', label: 'Healthy' },
  { value: 'completed', label: 'Completed' },
  { value: 'disabled', label: 'Disabled' },
  { value: 'unknown', label: 'Unknown' },
]

const CLASSIFICATION_OPTIONS: Array<{ value: ProcessClassification | 'all'; label: string }> = [
  { value: 'all', label: 'All classifications' },
  { value: 'required', label: 'Required' },
  { value: 'transitional', label: 'Transitional' },
  { value: 'legacy', label: 'Legacy' },
  { value: 'noisy', label: 'Noisy' },
  { value: 'stale', label: 'Stale' },
  { value: 'broken', label: 'Broken' },
  { value: 'duplicate', label: 'Duplicate' },
  { value: 'unknown', label: 'Unknown' },
]

const PROCESS_STATUSES: ProcessStatus[] = [
  'healthy',
  'running',
  'waiting',
  'paused',
  'blocked',
  'failed',
  'partial',
  'completed',
  'disabled',
  'legacy',
  'stale',
  'unknown',
]

const PROCESS_CLASSIFICATIONS: ProcessClassification[] = [
  'required',
  'transitional',
  'legacy',
  'noisy',
  'stale',
  'broken',
  'duplicate',
  'unknown',
]

type GroupId =
  | 'all'
  | 'runtime'
  | 'heartbeat'
  | 'imports'
  | 'assets'
  | 'knowledge'
  | 'communication'
  | 'agentic'
  | 'legacy'
  | 'other'

const GROUPS: Array<{
  id: GroupId
  label: string
  description: string
  matches: (item: ProcessOverviewItem) => boolean
}> = [
  {
    id: 'runtime',
    label: 'Runtime',
    description: 'Web, core, worker, Redis, Postgres, and proxy availability.',
    matches: (item) => item.family.startsWith('runtime.'),
  },
  {
    id: 'heartbeat',
    label: 'Heartbeat',
    description: 'Scheduled background lanes and heartbeat tick freshness.',
    matches: (item) => item.family.startsWith('heartbeat.'),
  },
  {
    id: 'imports',
    label: 'Imports',
    description: 'Provider accounts, mailbox imports, calendar imports, and contact imports.',
    matches: (item) => item.family.startsWith('import.'),
  },
  {
    id: 'assets',
    label: 'Assets',
    description: 'Asset processing and extraction queues.',
    matches: (item) => item.family.startsWith('asset.'),
  },
  {
    id: 'knowledge',
    label: 'Knowledge',
    description: 'Knowledge jobs, object enrichment, and embedding registry work.',
    matches: (item) =>
      item.family.startsWith('knowledge.') ||
      item.family.startsWith('embedding.') ||
      item.family === 'heartbeat.object_enrich',
  },
  {
    id: 'communication',
    label: 'Communication',
    description: 'Communication rebuilds, email thread refresh, and prepared feed materialization.',
    matches: (item) => item.family.startsWith('communication.') || item.family.startsWith('email.'),
  },
  {
    id: 'agentic',
    label: 'Agentic and automation',
    description: 'Agent runs, workflow runs, AI employee work, and automation ledgers.',
    matches: (item) =>
      item.family.startsWith('agentic.') ||
      item.family.startsWith('workflow.') ||
      item.family.startsWith('automation.') ||
      item.family.startsWith('ai_employee.') ||
      item.family.startsWith('learner.'),
  },
  {
    id: 'legacy',
    label: 'Legacy',
    description: 'Old or one-off process families kept visible only on request.',
    matches: (item) => item.family.startsWith('legacy.') || item.classification === 'legacy',
  },
  {
    id: 'other',
    label: 'Other',
    description: 'Registered process families that do not fit a primary group yet.',
    matches: (item) => !GROUPS.slice(0, -1).some((group) => group.matches(item)),
  },
]

function formatExpectedOutcomes(
  outcomes: NonNullable<ProcessOverviewResponse['queues']>[number]['expected_outcomes']
): string {
  if (outcomes == null) return 'Unbekannt'
  const parts = [
    outcomes.no_match ? `kein Treffer ${formatNumber(outcomes.no_match)}` : null,
    outcomes.tenant_locked ? `Mandant gesperrt ${formatNumber(outcomes.tenant_locked)}` : null,
    outcomes.serialization_conflict_retried
      ? `40001 wiederholt ${formatNumber(outcomes.serialization_conflict_retried)}`
      : null,
    outcomes.serialization_conflict_exhausted
      ? `40001 nach 3 Wiederholungen gescheitert ${formatNumber(outcomes.serialization_conflict_exhausted)}`
      : null,
  ].filter(Boolean)
  return parts.length > 0 ? parts.join(' · ') : 'Keine'
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat().format(value)
}

function formatDateTime(value: string | null): string {
  if (!value) return '-'
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return value
  return parsed.toLocaleString()
}

function LaneInventory({ lanes, stale }: { lanes: ProcessLaneOverview[]; stale: boolean }) {
  const t = useTranslations('settings.processesPage.laneInventory')
  const notApplicable = t('notApplicable')
  return (
    <section aria-labelledby="process-lane-inventory">
      <Card variant="secondary" size="md">
        <div className={laneInventoryStyles.content}>
          <h2 className={laneInventoryStyles.heading} id="process-lane-inventory">{t('title')}</h2>
          <Table appearance="default" density="default" aria-labelledby="process-lane-inventory">
            <TableHeader>
              <TableRow>
                <TableHead>{t('lane')}</TableHead>
                <TableHead>{t('queue')}</TableHead>
                <TableHead>{t('consumer')}</TableHead>
                <TableHead>{t('waiting')}</TableHead>
                <TableHead>{t('oldest')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody
              emptyColumnCount={5}
              emptyState={{ state: 'empty', title: t('empty'), description: null }}
            >
              {lanes.map(lane => {
                const hasQueue = lane.queue_name !== null
                const consumer = lane.consumer_count === null ? t('unknown')
                  : lane.consumer_count === 0 ? t('consumerNo') : t('consumerYes', { count: lane.consumer_count })
                const oldest = lane.oldest_pending_complete
                  ? lane.oldest_pending_at ? formatDateTime(lane.oldest_pending_at) : t('noOrder')
                  : lane.waiting === null ? t('unknown') : t('incomplete')
                return (
                  <TableRow key={lane.lane} tone={lane.no_consumer_pending ? 'danger' : 'default'}>
                    <TableHead scope="row">
                      {lane.lane}
                      {lane.label !== lane.lane ? (
                        <span className={laneInventoryStyles.detail}>{lane.label}</span>
                      ) : null}
                    </TableHead>
                    <TableCell>
                      {lane.queue_name ?? (lane.execution === 'no_contract' ? t('noContract') : t('runsOnHeartbeat'))}
                      {hasQueue && lane.execution === 'no_contract' ? (
                        <span className={laneInventoryStyles.detail}>{t('noContract')}</span>
                      ) : null}
                    </TableCell>
                    <TableCell>{hasQueue ? consumer : notApplicable}</TableCell>
                    <TableCell>
                      {hasQueue ? lane.waiting === null ? t('unknown') : formatNumber(lane.waiting) : notApplicable}
                    </TableCell>
                    <TableCell>{hasQueue ? oldest : notApplicable}</TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
          <p className={laneInventoryStyles.source}>{t(stale ? 'staleSource' : 'source')}</p>
        </div>
      </Card>
    </section>
  )
}

function formatRelativeTime(value: string | null): string {
  if (!value) return '-'
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return '-'
  const diffMs = Date.now() - parsed.getTime()
  const absMs = Math.abs(diffMs)
  const suffix = diffMs >= 0 ? 'ago' : 'from now'
  if (absMs < 60_000) return 'just now'
  if (absMs < 3_600_000) return `${Math.round(absMs / 60_000)}m ${suffix}`
  if (absMs < 86_400_000) return `${Math.round(absMs / 3_600_000)}h ${suffix}`
  return `${Math.round(absMs / 86_400_000)}d ${suffix}`
}

function formatActiveWorkSince(value: string | null): string {
  if (!value) return '—'
  const parsedAt = new Date(value).getTime()
  if (Number.isNaN(parsedAt)) return '—'

  const diffMs = Date.now() - parsedAt
  if (Math.abs(diffMs) < 60_000) return 'gerade eben'
  const unit =
    Math.abs(diffMs) < 3_600_000
      ? { amount: 60_000, label: 'minute' as const }
      : Math.abs(diffMs) < 86_400_000
        ? { amount: 3_600_000, label: 'hour' as const }
        : { amount: 86_400_000, label: 'day' as const }

  return new Intl.RelativeTimeFormat('de', { numeric: 'auto' }).format(
    Math.round(-diffMs / unit.amount),
    unit.label
  )
}

function formatActiveWorkCostAmount(amount: ActiveWorkCostAmount): string {
  if (!/^-?\d+$/.test(amount.amount_micros)) return 'Betrag nicht verfügbar'
  const numericAmount = Number(amount.amount_micros) / 1_000_000
  if (!Number.isFinite(numericAmount)) return 'Betrag nicht verfügbar'

  let formattedAmount: string
  if (amount.currency && /^[A-Z]{3}$/.test(amount.currency)) {
    try {
      formattedAmount = new Intl.NumberFormat('de-DE', {
        style: 'currency',
        currency: amount.currency,
        minimumFractionDigits: 2,
        maximumFractionDigits: 6,
      }).format(numericAmount)
    } catch {
      formattedAmount = `${numericAmount.toFixed(6)} ${amount.currency}`
    }
  } else {
    formattedAmount = `${new Intl.NumberFormat('de-DE', { maximumFractionDigits: 6 }).format(
      numericAmount
    )} ${amount.currency || 'Währung unbekannt'}`
  }

  return `${formattedAmount} · ${ACTIVE_WORK_COST_QUALITY_LABELS[amount.quality]}`
}

function ActiveWorkCostDetails({ cost }: { cost: ActiveWorkCost }) {
  if (cost.status === 'unknown') {
    return <span>Nicht erfasst</span>
  }
  if (cost.amounts.length === 0) {
    return <span>Betrag nicht verfügbar</span>
  }

  return (
    <div>
      {cost.amounts.map((amount, index) => (
        <div
          key={`${amount.currency ?? 'unknown'}-${amount.amount_micros}-${amount.quality}-${index}`}
        >
          {formatActiveWorkCostAmount(amount)}
        </div>
      ))}
    </div>
  )
}

function safeInternalHref(href: string): string | null {
  return href.startsWith('/') && !href.startsWith('//') && !href.includes('\\') ? href : null
}

function activeWorkKey(item: ActiveWorkItem): string {
  return `${item.source}:${item.id}`
}

function titleCaseStatus(value: string): string {
  return value
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

const STATUS_TONES: Record<ProcessStatus, PrimitiveTone> = {
  healthy: 'success',
  completed: 'success',
  running: 'info',
  waiting: 'info',
  partial: 'warning',
  paused: 'warning',
  blocked: 'warning',
  failed: 'danger',
  stale: 'danger',
  legacy: 'neutral',
  disabled: 'neutral',
  unknown: 'neutral',
}

/** The explanation answers the mouse on hover as before, and a press for touch and keyboard. */
function HoverTip({ title, body }: { title: string; body: string }) {
  return (
    <InfoPopover label={title} triggerProps={{ title: body }}>
      <p className={ops.strong}>{title}</p>
      <p className={ops.infoBody}>{body}</p>
    </InfoPopover>
  )
}

function DefinitionGrid({ entries }: { entries: Array<{ label: string; help: string }> }) {
  return (
    <dl className={css.definitions}>
      {entries.map((entry) => (
        <div key={entry.label}>
          <dt className={ops.strong}>{entry.label}</dt>
          <dd className={ops.meta}>{entry.help}</dd>
        </div>
      ))}
    </dl>
  )
}

function numberValue(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function formatCounts(counts: ProcessCounts): string {
  const preferredKeys = [
    'total',
    'email_messages',
    'waiting',
    'active',
    'delayed',
    'failed',
    'pending',
    'running',
    'completed',
    'stale',
  ]
  const labels: Record<string, string> = {
    total: 'total',
    email_messages: 'emails',
    waiting: 'waiting',
    active: 'active',
    delayed: 'delayed',
    failed: 'failed',
    pending: 'pending',
    running: 'running',
    completed: 'done',
    stale: 'stale',
  }
  const entries = preferredKeys
    .map((key) => [key, numberValue(counts[key])] as const)
    .filter(([, value]) => value > 0)

  if (!entries.length) return '-'

  return entries
    .slice(0, 4)
    .map(([key, value]) => `${formatNumber(value)} ${labels[key] ?? key}`)
    .join(', ')
}

function emptySummary(): ProcessOverviewSummary {
  return {
    total: 0,
    by_status: PROCESS_STATUSES.reduce(
      (acc, status) => ({ ...acc, [status]: 0 }),
      {} as Record<ProcessStatus, number>
    ),
    by_classification: PROCESS_CLASSIFICATIONS.reduce(
      (acc, classification) => ({ ...acc, [classification]: 0 }),
      {} as Record<ProcessClassification, number>
    ),
    stale_count: 0,
    failed_count: 0,
    blocked_count: 0,
    running_count: 0,
    waiting_count: 0,
  }
}

function buildSummary(items: ProcessOverviewItem[]): ProcessOverviewSummary {
  const summary = emptySummary()
  summary.total = items.length
  for (const item of items) {
    summary.by_status[item.status] += 1
    summary.by_classification[item.classification] += 1
  }
  summary.stale_count = summary.by_status.stale
  summary.failed_count = summary.by_status.failed
  summary.blocked_count = summary.by_status.blocked
  summary.running_count = summary.by_status.running
  summary.waiting_count = summary.by_status.waiting
  return summary
}

function matchesSearch(item: ProcessOverviewItem, query: string): boolean {
  if (!query) return true
  const haystack = [
    item.label,
    item.family,
    item.status,
    item.classification,
    item.tenant_name,
    item.account_label,
    item.provider,
    item.owner.service,
    item.stale_reason,
    item.last_error_message_safe,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  return haystack.includes(query)
}

function itemGroup(item: ProcessOverviewItem): GroupId {
  return GROUPS.find((group) => group.matches(item))?.id ?? 'other'
}

function ProcessRow({ item }: { item: ProcessOverviewItem }) {
  const hasIssue = Boolean(item.stale_reason || item.last_error_message_safe)
  const sourceStatuses = Object.entries(item.source_statuses || {}).filter(([, value]) =>
    Boolean(value)
  )

  return (
    <TableRow>
      <TableCell>
        <div className={css.wideCell}>
          <div className={ops.strong}>{item.label}</div>
          <div className={cn(ops.meta, ops.mono)}>{item.family}</div>
          <div className={ops.meta}>
            {item.owner.layer} - {item.owner.service}
          </div>
        </div>
      </TableCell>
      <TableCell>
        <div className={css.mediumCell}>
          <div>{item.account_label || item.tenant_name || item.scope}</div>
          <div className={ops.meta}>
            {item.provider ? `${titleCaseStatus(item.provider)} provider` : item.scope}
          </div>
          {item.tenant_name && item.account_label ? (
            <div className={ops.meta}>{item.tenant_name}</div>
          ) : null}
        </div>
      </TableCell>
      <TableCell>
        <div className={css.statusCell}>
          <Tooltip>
            <TooltipTrigger asChild>
              <Badge size="xs" tone={STATUS_TONES[item.status]} tabIndex={0}>
                {titleCaseStatus(item.status)}
              </Badge>
            </TooltipTrigger>
            <TooltipContent>{STATUS_HELP[item.status]}</TooltipContent>
          </Tooltip>
          <div className={cn(ops.lineCenter, ops.meta)}>
            {item.classification}
            <HoverTip
              title={titleCaseStatus(item.classification)}
              body={CLASSIFICATION_HELP[item.classification]}
            />
          </div>
          {item.status === 'unknown' ? (
            <div className={ops.meta}>Registered, but no live source currently proves state.</div>
          ) : null}
        </div>
      </TableCell>
      <TableCell>
        <div className={css.mediumCell}>{formatCounts(item.counts)}</div>
      </TableCell>
      <TableCell>
        <div className={css.mediumCell}>
          <div>{formatRelativeTime(item.last_activity_at)}</div>
          <div className={ops.meta}>{formatDateTime(item.last_activity_at)}</div>
          {item.oldest_pending_at ? (
            <div className={css.warningMeta}>
              Oldest pending {formatRelativeTime(item.oldest_pending_at)}
            </div>
          ) : null}
        </div>
      </TableCell>
      <TableCell>
        <div className={css.wideCell}>
          {hasIssue ? (
            <>
              {item.stale_reason ? <p className={css.dangerText}>{item.stale_reason}</p> : null}
              {item.last_error_message_safe ? (
                <p className={css.warningText}>{item.last_error_message_safe}</p>
              ) : null}
            </>
          ) : (
            <span className={ops.meta}>No issue reported</span>
          )}
          {sourceStatuses.length ? (
            <div className={css.badges}>
              {sourceStatuses.map(([source, status]) => (
                <SourceBadge key={`${item.process_id}-${source}`} source={source} status={status!} />
              ))}
            </div>
          ) : null}
        </div>
      </TableCell>
    </TableRow>
  )
}

function TableHeaderHelp({ label, help }: { label: string; help: string }) {
  return (
    <TableHead>
      <span className={css.headHelp}>
        {label}
        <HoverTip title={label} body={help} />
      </span>
    </TableHead>
  )
}

function SourceBadge({ source, status }: { source: string; status: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge size="xs" icon={false} tabIndex={0}>
          {source}: {status}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>
        {titleCaseStatus(source)}
        {': '}
        {SOURCE_HELP[source] ?? 'Additional source evidence for this process row.'}
      </TooltipContent>
    </Tooltip>
  )
}

/** The tone colours the number only when there is something to look at. */
function SummaryTile({
  label,
  value,
  tone = 'neutral',
}: {
  label: string
  value: number
  tone?: PrimitiveTone
}) {
  return (
    <StatTile
      label={label}
      value={formatNumber(value)}
      tone={value > 0 ? tone : 'neutral'}
      info={
        <HoverTip title={label} body={SUMMARY_HELP[label] ?? 'Filtered process summary value.'} />
      }
    />
  )
}

function SnapshotFact({
  icon,
  label,
  help,
  children,
}: {
  icon: IconName
  label: string
  help: string
  children: React.ReactNode
}) {
  return (
    <div className={css.fact}>
      <span className={css.factIcon}>
        <SaraIcon name={icon} size="md" decorative />
      </span>
      <div className={css.factText}>
        <div className={ops.helpLabel}>
          <span className={ops.strong}>{label}</span>
          <HoverTip title={label} body={help} />
        </div>
        <div className={ops.text}>{children}</div>
      </div>
    </div>
  )
}

function SourceFreshness({ overview }: { overview: ProcessOverviewResponse }) {
  const freshness = overview.source_freshness
  return (
    <PanelCard size="lg" title="Snapshot sources">
      <div className={css.facts}>
        <SnapshotFact
          icon="status.pending"
          label="Generated"
          help="When the backend built this read-only process snapshot."
        >
          {formatDateTime(overview.generated_at)}
        </SnapshotFact>
        <SnapshotFact
          icon="navigation.activity"
          label="Latest heartbeat"
          help="The most recent background scheduler tick recorded in the database. If this is old, background processing may not be advancing."
        >
          {formatRelativeTime(freshness.db.latest_heartbeat_tick_at)}
        </SnapshotFact>
        <SnapshotFact
          icon="entity.database"
          label="Sources"
          help="Whether the overview endpoint could read the database and Redis. OK means readable, not that all processes are healthy."
        >
          <span className={css.badges}>
            <Badge size="xs" tone={freshness.db.ok ? 'success' : 'danger'}>
              DB {freshness.db.ok ? 'ok' : 'error'}
            </Badge>
            <Badge size="xs" tone={freshness.redis.ok ? 'success' : 'danger'}>
              Redis {freshness.redis.ok ? 'ok' : 'error'}
            </Badge>
          </span>
        </SnapshotFact>
        <SnapshotFact
          icon="entity.server"
          label="Registry"
          help="Static process families known to SARA plus the queues checked for live state."
        >
          {formatNumber(freshness.registry.entries)} entries,{' '}
          {formatNumber(freshness.redis.queues_checked)} queues checked
        </SnapshotFact>
      </div>
    </PanelCard>
  )
}

const ACTIVE_WORK_TONES: Record<ActiveWorkStatus, PrimitiveTone> = {
  queued: 'neutral',
  running: 'info',
  waiting: 'warning',
}

const ACTIVE_WORK_ICONS: Record<ActiveWorkStatus, IconName> = {
  queued: 'status.pending',
  running: 'status.running',
  waiting: 'status.paused',
}

function ActiveWorkStatusBadge({
  status,
  cancelled = false,
}: {
  status: ActiveWorkStatus
  cancelled?: boolean
}) {
  if (cancelled) {
    return (
      <Badge size="xs" icon="action.cancel">
        Abgebrochen
      </Badge>
    )
  }

  return (
    <Badge size="xs" tone={ACTIVE_WORK_TONES[status]} icon={ACTIVE_WORK_ICONS[status]}>
      {ACTIVE_WORK_STATUS_LABELS[status]}
    </Badge>
  )
}

function ActiveWorkDetails({ item }: { item: ActiveWorkItem }) {
  const href = safeInternalHref(item.href)

  return (
    <div className={css.workDetails}>
      <div className={ops.meta}>{ACTIVE_WORK_SOURCE_LABELS[item.source]}</div>
      <div className={ops.strong}>
        {href ? (
          <Link href={href} className={css.workLink}>
            {item.what_label}
          </Link>
        ) : (
          item.what_label
        )}
      </div>
      <div className={ops.text}>{item.who_label}</div>
      {item.reason ? <p className={ops.text}>{item.reason}</p> : null}
    </div>
  )
}

function ActiveWorkStopButton({
  item,
  busy,
  onStop,
}: {
  item: ActiveWorkItem
  busy: boolean
  onStop: (item: ActiveWorkItem) => void
}) {
  if (!item.stop) return <span aria-label="Keine passende Aktion verfügbar">—</span>

  return (
    <Button variant="neutral" size="sm" onClick={() => onStop(item)} loading={busy}>
      {item.stop.label}
    </Button>
  )
}

function ActiveWorkMobileCard({
  item,
  cancelled,
  busy,
  onStop,
}: {
  item: ActiveWorkItem
  cancelled: boolean
  busy: boolean
  onStop: (item: ActiveWorkItem) => void
}) {
  return (
    <Card
      role="article"
      size="sm"
      aria-label={`Aktive Arbeit: ${item.what_label}`}
      className="md:hidden"
    >
      <div className={css.workCard}>
        <ActiveWorkDetails item={item} />
        <dl className={css.workFacts}>
          <div>
            <dt className={ops.meta}>Status</dt>
            <dd>
              <ActiveWorkStatusBadge status={item.status} cancelled={cancelled} />
            </dd>
          </div>
          <div>
            <dt className={ops.meta}>Kosten bisher</dt>
            <dd className={css.numeric}>
              <ActiveWorkCostDetails cost={item.cost} />
            </dd>
          </div>
          <div>
            <dt className={ops.meta}>Seit</dt>
            <dd>
              <time dateTime={item.since_at ?? undefined}>
                {formatActiveWorkSince(item.since_at)}
              </time>
            </dd>
          </div>
        </dl>
        {item.stop && !cancelled ? (
          <div>
            <ActiveWorkStopButton item={item} busy={busy} onStop={onStop} />
          </div>
        ) : null}
      </div>
    </Card>
  )
}

function ActiveWorkMeta({
  loaded,
  generatedAt,
  hasMore,
}: {
  loaded: number | null
  generatedAt: string | null
  hasMore: boolean
}) {
  if (loaded === null && !generatedAt && !hasMore) return null
  return (
    <span className={css.metaLine}>
      {loaded === null ? null : <span>{loaded} geladen</span>}
      {generatedAt ? <span>Stand {formatDateTime(generatedAt)}</span> : null}
      {hasMore ? <span>Weitere vorhanden</span> : null}
    </span>
  )
}

function ActiveWorkSection({ enabled }: { enabled: boolean }) {
  const [stoppingItemKey, setStoppingItemKey] = useState<string | null>(null)
  const [stopFailed, setStopFailed] = useState(false)
  const [cancelledItem, setCancelledItem] = useState<{ key: string; label: string } | null>(null)

  const activeWorkQuery = useInfiniteQuery({
    queryKey: ['active-work'],
    queryFn: ({ pageParam }) => getActiveWorkPage({ limit: 20, cursor: pageParam || undefined }),
    initialPageParam: '',
    getNextPageParam: (lastPage: ActiveWorkPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
    enabled,
    refetchInterval: AUTO_REFRESH_MS,
    retry: (failureCount, error) => {
      if (error instanceof ActiveWorkApiError && error.status === 403) return false
      return failureCount < 1 && !readRetryBudgetJustSpent()
    },
  })

  const pages = activeWorkQuery.data?.pages ?? []
  const items = pages.flatMap((page) => page.items)
  const lastPage = pages.at(-1)
  const moreWithoutCursor = Boolean(lastPage?.has_more && !lastPage.next_cursor)
  const generatedAt = lastPage?.generated_at

  const handleStop = async (item: ActiveWorkItem) => {
    if (!item.stop) return
    const key = activeWorkKey(item)
    setStoppingItemKey(key)
    setStopFailed(false)
    setCancelledItem(null)
    try {
      const result = await stopActiveWorkItem(item.stop)
      if (result.cancelled) setCancelledItem({ key, label: item.what_label })
      await activeWorkQuery.refetch()
    } catch {
      setStopFailed(true)
    } finally {
      setStoppingItemKey(null)
    }
  }

  return (
    <PanelCard
      size="lg"
      aria-labelledby="active-work-heading"
      titleId="active-work-heading"
      title="Aktive Arbeit"
      description="Eingeplante, laufende und wartende Vorgänge. Weitere Einträge werden über Seiten nachgeladen."
      actions={
        <Button
          variant="neutral"
          size="sm" hitArea="always"
          leadingIcon="action.refresh"
          onClick={() => void activeWorkQuery.refetch()}
          loading={activeWorkQuery.isFetching}
        >
          Aktualisieren
        </Button>
      }
    >
      <ActiveWorkMeta
        loaded={activeWorkQuery.data ? items.length : null}
        generatedAt={generatedAt ?? null}
        hasMore={Boolean(lastPage?.has_more)}
      />
      {stopFailed ? (
        <Alert
          tone="danger"
          density="compact"
          icon="status.error"
          description="Der Vorgang konnte nicht gestoppt werden. Bitte erneut versuchen."
        />
      ) : null}
      {cancelledItem ? (
        <Alert tone="neutral" density="compact" icon="action.cancel">
          Abgebrochen: {cancelledItem.label}
        </Alert>
      ) : null}
      {activeWorkQuery.error ? (
        <StateNotice
          kind="error"
          message="Aktive Arbeit konnte nicht geladen werden."
          action={{
            label: 'Erneut versuchen',
            onAction: () => void activeWorkQuery.refetch(),
          }}
        />
      ) : null}
      {moreWithoutCursor ? (
        <Alert
          tone="warning"
          density="compact"
          icon="status.warning"
          description="Weitere Vorgänge sind vorhanden, aber der Server hat keinen Fortsetzungscursor geliefert."
        />
      ) : null}
      {!enabled ? (
        <p className={ops.text}>Aktive Arbeit wird nach der Zugriffsprüfung geladen.</p>
      ) : activeWorkQuery.isLoading ? (
        <LoadingList label="Aktive Arbeit wird geladen" rows={2} />
      ) : items.length > 0 ? (
        <>
          <div className={cn(css.workCards, 'md:hidden')}>
            {items.map((item) => (
              <ActiveWorkMobileCard
                key={activeWorkKey(item)}
                item={item}
                cancelled={cancelledItem?.key === activeWorkKey(item)}
                busy={stoppingItemKey === activeWorkKey(item)}
                onStop={(selectedItem) => void handleStop(selectedItem)}
              />
            ))}
          </div>
          <div className="hidden md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Vorgang</TableHead>
                  <TableHead>Wer</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Seit</TableHead>
                  <TableHead>Kosten bisher</TableHead>
                  <TableHead>Aktion</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((item) => (
                  <TableRow key={activeWorkKey(item)}>
                    <TableCell>
                      <ActiveWorkDetails item={item} />
                    </TableCell>
                    <TableCell>{item.who_label}</TableCell>
                    <TableCell>
                      <ActiveWorkStatusBadge
                        status={item.status}
                        cancelled={cancelledItem?.key === activeWorkKey(item)}
                      />
                    </TableCell>
                    <TableCell>
                      <time className={ops.nowrap} dateTime={item.since_at ?? undefined}>
                        {formatActiveWorkSince(item.since_at)}
                      </time>
                    </TableCell>
                    <TableCell>
                      <div className={css.numeric}>
                        <ActiveWorkCostDetails cost={item.cost} />
                      </div>
                    </TableCell>
                    <TableCell>
                      {cancelledItem?.key === activeWorkKey(item) ? null : (
                        <ActiveWorkStopButton
                          item={item}
                          busy={stoppingItemKey === activeWorkKey(item)}
                          onStop={(selectedItem) => void handleStop(selectedItem)}
                        />
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </>
      ) : activeWorkQuery.isLoading || activeWorkQuery.error ? null : (
        <StateNotice
          kind="empty"
          message={
            lastPage?.has_more
              ? 'Diese Seite enthält keine Vorgänge; weitere Einträge sind verfügbar.'
              : 'Aktuell sind keine aktiven Vorgänge gemeldet.'
          }
        />
      )}
      {enabled && activeWorkQuery.hasNextPage ? (
        <div>
          <Button
            variant="neutral"
            size="sm" hitArea="always"
            onClick={() => void activeWorkQuery.fetchNextPage()}
            loading={activeWorkQuery.isFetchingNextPage}
          >
            Weitere laden
          </Button>
        </div>
      ) : null}
    </PanelCard>
  )
}

const RECOVERY_OUTCOME_LABELS: Record<string, string> = {
  success: 'Ausgeführt',
  guard_blocked_dry_run: 'Nur Testlauf (Bestätigung fehlte)',
  error: 'Fehlgeschlagen',
}

function recoveryRouteLabel(route: string): string {
  return route.replace(/^\/api\/processes\/recovery\//, '')
}

function RecoveryAuditRow({ entry }: { entry: RecoveryAuditEntry }) {
  const detail = entry.detail
  const dryRun = detail?.dry_run !== false
  const tenants = detail?.affected_tenant_ids ?? []
  const tenantCount = detail?.affected_tenant_count ?? tenants.length
  const outcome = detail?.outcome ?? (entry.status === 'failed' ? 'error' : 'success')
  return (
    <li>
      <div className={ops.row}>
        <time className={ops.strong} dateTime={entry.created_at}>
          {formatDateTime(entry.created_at)}
        </time>
        <Badge size="xs" tone={dryRun ? 'neutral' : 'danger'} icon={dryRun ? false : undefined}>
          {dryRun ? 'Testlauf' : 'Reparatur'}
        </Badge>
        <span className={ops.text}>{RECOVERY_OUTCOME_LABELS[outcome] ?? outcome}</span>
      </div>
      <div className={ops.text}>
        {detail?.actor_label ?? entry.actor_id} · {recoveryRouteLabel(entry.route)}
      </div>
      <div className={ops.meta}>
        {tenantCount === 0
          ? 'Keine Mandanten betroffen'
          : `${tenantCount} ${tenantCount === 1 ? 'Mandant' : 'Mandanten'}: ${tenants.join(', ')}`}
      </div>
    </li>
  )
}

function RecoveryAuditSection({ enabled }: { enabled: boolean }) {
  const auditQuery = useQuery<RecoveryAuditPage, Error>({
    queryKey: ['recovery-audit'],
    queryFn: () => getRecoveryAuditPage(25),
    enabled,
    refetchInterval: AUTO_REFRESH_MS,
  })
  const data = auditQuery.data as Partial<RecoveryAuditPage> | null | undefined
  const entries = Array.isArray(data?.entries) ? data.entries : []

  return (
    <PanelCard
      size="lg"
      aria-labelledby="recovery-audit-heading"
      titleId="recovery-audit-heading"
      title="Verlauf"
      description="Jeder mandantenübergreifende Reparaturaufruf, auch als Testlauf: wer, wann, welche Route und welche Mandanten."
    >
      {auditQuery.error ? (
        <StateNotice kind="error" message="Der Verlauf konnte nicht geladen werden." />
      ) : auditQuery.isLoading ? (
        <LoadingList label="Verlauf wird geladen" rows={1} />
      ) : entries.length > 0 ? (
        <ul aria-label="Verlauf der mandantenübergreifenden Reparaturen" className={ops.rows}>
          {entries.map((entry) => (
            <RecoveryAuditRow key={entry.id} entry={entry} />
          ))}
        </ul>
      ) : (
        <StateNotice
          kind="empty"
          message="Noch kein mandantenübergreifender Reparaturaufruf aufgezeichnet."
        />
      )}
    </PanelCard>
  )
}

function WarningNotes({ warnings }: { warnings: ProcessOverviewResponse['warnings'] }) {
  return (
    <ul className={css.notes}>
      {warnings.slice(0, 5).map((warning) => (
        <li key={`${warning.source}-${warning.message}`}>
          <b>{warning.source}:</b> <span>{warning.message}</span>
        </li>
      ))}
    </ul>
  )
}

export default function ProcessCenterPage() {
  const locale = useLocale()
  const queueText = useTranslations('settings.processesPage.queueConsumer')
  const {
    isPlatformAdmin,
    isChecking: isCheckingPlatformCapability,
    error: platformCapabilityError,
    retry: retryPlatformCapability,
  } = usePlatformAdminCapability()
  const [search, setSearch] = useState('')
  const [familyFilter, setFamilyFilter] = useState('')
  const [activeGroup, setActiveGroup] = useState<GroupId>('all')
  const [statusFilter, setStatusFilter] = useState<ProcessStatus | 'all'>('all')
  const [classificationFilter, setClassificationFilter] = useState<ProcessClassification | 'all'>(
    'all'
  )
  const [showLegacy, setShowLegacy] = useState(false)
  const [showTestTenants, setShowTestTenants] = useState(false)
  const [collapsedGroups, setCollapsedGroups] = useState<Set<GroupId>>(new Set())

  const hasVerifiedPlatformCapability = !isCheckingPlatformCapability && !platformCapabilityError
  const canAccessPlatformDiagnostics = hasVerifiedPlatformCapability && isPlatformAdmin
  const canViewTestTenants = canAccessPlatformDiagnostics

  const overviewQuery = useQuery<ProcessOverviewResponse, Error>({
    queryKey: [
      'process-overview',
      {
        statusFilter,
        classificationFilter,
        showLegacy,
        showTestTenants: canViewTestTenants && showTestTenants,
      },
    ],
    queryFn: () =>
      getProcessOverview({
        status: statusFilter === 'all' ? undefined : statusFilter,
        classification: classificationFilter === 'all' ? undefined : classificationFilter,
        include_legacy: showLegacy,
        include_test_tenants: canViewTestTenants && showTestTenants,
      }),
    enabled: canAccessPlatformDiagnostics,
    placeholderData: (previousData) => previousData,
    refetchInterval: AUTO_REFRESH_MS,
    retry: (failureCount, error) => {
      if (error instanceof ProcessOverviewApiError && error.status === 403) return false
      return failureCount < 1 && !readRetryBudgetJustSpent()
    },
  })

  const overview = canAccessPlatformDiagnostics ? (overviewQuery.data ?? null) : null
  const snapshotTime = overview?.generated_at ? new Date(overview.generated_at) : null
  const standTime = snapshotTime && Number.isFinite(snapshotTime.getTime())
    ? new Intl.DateTimeFormat(locale.startsWith('de') ? 'de-AT' : 'en-GB', {
        timeZone: 'Europe/Vienna', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).format(snapshotTime)
    : '—'
  const snapshotStale = overview?.warnings.some(
    (warning) => warning.source === 'process-overview.snapshot'
  ) ?? false
  const normalizedSearch = search.trim().toLowerCase()
  const normalizedFamily = familyFilter.trim().toLowerCase()

  const filteredItems = useMemo(() => {
    const items = overview?.items ?? []
    return items.filter((item) => {
      if (activeGroup !== 'all' && itemGroup(item) !== activeGroup) return false
      if (normalizedFamily && !item.family.toLowerCase().includes(normalizedFamily)) return false
      return matchesSearch(item, normalizedSearch)
    })
  }, [activeGroup, normalizedFamily, normalizedSearch, overview?.items])

  const summary = useMemo(() => buildSummary(filteredItems), [filteredItems])

  const groupedItems = useMemo(() => {
    return GROUPS.map((group) => ({
      ...group,
      items: filteredItems.filter((item) => group.matches(item)),
    })).filter((group) => group.items.length > 0)
  }, [filteredItems])

  const criticalItems = useMemo(() => {
    const items = overview?.items ?? []
    return items.filter(
      (item) =>
        (item.family === 'runtime.worker' || item.family === 'heartbeat.tick') &&
        ['stale', 'failed', 'blocked', 'unknown'].includes(item.status)
    )
  }, [overview?.items])

  const queryError = canAccessPlatformDiagnostics ? overviewQuery.error : null
  const isForbiddenTestTenantError =
    queryError instanceof ProcessOverviewApiError && queryError.status === 403 && showTestTenants

  const isPlatformDiagnosticsAuthorizationLimited =
    hasVerifiedPlatformCapability && !isPlatformAdmin
  const activeWorkSection = <ActiveWorkSection enabled={!isCheckingPlatformCapability} />

  if (isCheckingPlatformCapability) {
    return (
      <TooltipProvider delayDuration={200}>
        <OperationsPage title="Process Center">
          {activeWorkSection}
          <Alert
            tone="neutral"
            icon="status.info"
            title={<h2>Verifying diagnostic access</h2>}
            description="SARA is confirming platform diagnostic access. Process-health data remains hidden until verification completes."
          />
        </OperationsPage>
      </TooltipProvider>
    )
  }

  if (platformCapabilityError) {
    return (
      <TooltipProvider delayDuration={200}>
        <OperationsPage title="Process Center">
          {activeWorkSection}
          <Alert
            tone="warning"
            icon="status.warning"
            title={<h2>Diagnostic access could not be verified</h2>}
            description="SARA could not verify platform diagnostic access. No process-health or authorization conclusion has been inferred."
          >
            <div className={css.alertAction}>
              <Button variant="neutral" size="sm" hitArea="always" onClick={() => void retryPlatformCapability()}>
                Retry access check
              </Button>
            </div>
          </Alert>
        </OperationsPage>
      </TooltipProvider>
    )
  }

  if (isPlatformDiagnosticsAuthorizationLimited) {
    return (
      <TooltipProvider delayDuration={200}>
        <OperationsPage title="Process Center">
          {activeWorkSection}
          <Alert
            tone="neutral"
            icon="status.info"
            title={<h2>Platform diagnostics are restricted</h2>}
            description="Your workspace access does not include platform-wide process and liveness diagnostics. No process health conclusion can be shown from this restricted response."
          >
            <div className={css.alertAction}>
              <Button asChild variant="neutral" size="sm" hitArea="always">
                <Link href="/operations">Back to Operations</Link>
              </Button>
            </div>
          </Alert>
        </OperationsPage>
      </TooltipProvider>
    )
  }

  const toggleGroup = (groupId: GroupId) => {
    setCollapsedGroups((current) => {
      const next = new Set(current)
      if (next.has(groupId)) {
        next.delete(groupId)
      } else {
        next.add(groupId)
      }
      return next
    })
  }

  return (
    <TooltipProvider delayDuration={200}>
      <OperationsPage
        wide
        title="Process Center"
        description="One operational view for runtime, heartbeat, imports, queues, enrichment, and legacy process families. The overview is read-only; active work offers only source-provided actions."
        actions={
          <>
            <Badge size="xs" icon={false}>
              Source actions only
            </Badge>
            <div className={css.stand}>
              <div>{locale.startsWith('de') ? 'Automatisch alle' : 'Auto-refresh every'} {AUTO_REFRESH_MS / 1000}s</div>
              <div
                data-process-overview-stand
                data-stale={snapshotStale || undefined}
                aria-live="polite"
              >
                {locale.startsWith('de') ? 'Stand' : 'As of'}:{' '}
                {snapshotTime && Number.isFinite(snapshotTime.getTime()) ? (
                  <time dateTime={overview?.generated_at} title="Europe/Vienna">{standTime}</time>
                ) : standTime}
                {snapshotStale ? ` · ${locale.startsWith('de') ? 'veraltet' : 'stale'}` : null}
              </div>
            </div>
            <Button
              variant="neutral"
              size="sm" hitArea="always"
              leadingIcon="action.refresh"
              onClick={() => void overviewQuery.refetch()}
              loading={overviewQuery.isFetching}
            >
              Refresh
            </Button>
          </>
        }
      >
        {activeWorkSection}

        {canAccessPlatformDiagnostics ? <RecoveryAuditSection enabled /> : null}

        <div className={css.guide}>
          <Accordion variant="card" type="multiple" defaultValue={['guide']}>
            <AccordionItem value="guide">
              <AccordionTrigger>How to read this page</AccordionTrigger>
              <AccordionContent>
                <div className={css.prose}>
                  <p>
                    This is a live debugging snapshot. It combines registry metadata, database
                    ledgers, Redis/BullMQ queues, and runtime/account state into rows you can scan.
                  </p>
                  <p>
                    Green source badges mean the source was readable. They do not mean all jobs are
                    healthy. Red stale/failed rows are the rows that need attention first.
                  </p>
                  <p>
                    Summary numbers and section row counts follow the active filters. They are
                    process rows, not counts of emails, assets, or contacts.
                  </p>
                  <p>
                    `Unknown` usually means the registry knows the process family, but the current
                    snapshot has no live DB/queue/runtime proof for that row.
                  </p>
                </div>
              </AccordionContent>
            </AccordionItem>
          </Accordion>
          <Accordion variant="card" type="multiple">
            <AccordionItem value="status">
              <AccordionTrigger>Status meanings</AccordionTrigger>
              <AccordionContent>
                <DefinitionGrid
                  entries={PROCESS_STATUSES.map((status) => ({
                    label: titleCaseStatus(status),
                    help: STATUS_HELP[status],
                  }))}
                />
              </AccordionContent>
            </AccordionItem>
            <AccordionItem value="classification">
              <AccordionTrigger>Classification and source meanings</AccordionTrigger>
              <AccordionContent>
                <div className={ops.stackLoose}>
                  <DefinitionGrid
                    entries={PROCESS_CLASSIFICATIONS.map((classification) => ({
                      label: titleCaseStatus(classification),
                      help: CLASSIFICATION_HELP[classification],
                    }))}
                  />
                  <DefinitionGrid
                    entries={Object.entries(SOURCE_HELP).map(([source, help]) => ({
                      label: titleCaseStatus(source),
                      help,
                    }))}
                  />
                </div>
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        </div>

        {criticalItems.length ? (
          <Alert
            role="note"
            tone="danger"
            icon="status.securityWarning"
            title="Runtime liveness needs attention"
            description={
              <>
                <p>
                  Background processing may not be advancing. DB and Redis can still show{' '}
                  <code>ok</code> because that only means those sources were readable.
                </p>
                <p>
                  {criticalItems
                    .map((item) => `${item.label}: ${item.stale_reason || item.status}`)
                    .join(' | ')}
                </p>
              </>
            }
          />
        ) : null}

        {queryError ? (
          <StructuredErrorCard
            title={
              isForbiddenTestTenantError ? 'Restricted process scope' : 'Process overview failed'
            }
            message={
              isForbiddenTestTenantError
                ? 'Test tenants are restricted to platform admins. The production process view is still available.'
                : queryError.message
            }
            details={
              queryError instanceof ProcessOverviewApiError
                ? JSON.stringify(queryError.details ?? { status: queryError.status }, null, 2)
                : null
            }
            onRetry={() => {
              if (isForbiddenTestTenantError) setShowTestTenants(false)
              void overviewQuery.refetch()
            }}
            retryLabel={isForbiddenTestTenantError ? 'Use production scope' : 'Retry'}
          />
        ) : null}

        {overview ? (
          <SourceFreshness overview={overview} />
        ) : overviewQuery.isLoading ? (
          <Card>
            <div className={css.facts} aria-busy="true">
              {Array.from({ length: 4 }).map((_, index) => (
                <Skeleton key={index} size="lg" />
              ))}
            </div>
          </Card>
        ) : null}

        {overview?.warnings.length ? (
          <Alert
            role="note"
            tone="warning"
            icon="status.warning"
            title="Runtime and work-health notes"
            description={
              <>
                <p>
                  These messages combine read failures, stale durable ledgers, and queue/work
                  backlogs. A queue warning does not by itself mean the worker process is down.
                </p>
                <WarningNotes warnings={overview.warnings} />
              </>
            }
          />
        ) : null}

        {overview?.queues ? (
          <PanelCard
            size="lg"
            aria-label="Warteschlangen"
            title="Warteschlangen"
            description="Verbraucher und Aufträge zum angezeigten Stand."
          >
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Warteschlange</TableHead>
                  <TableHead>Verbraucher</TableHead>
                  <TableHead numeric>Stau</TableHead>
                  <TableHead numeric>Aktiv</TableHead>
                  <TableHead>Ältester wartender Auftrag</TableHead>
                  <TableHead>Fehlgeschlagen (Ablage)</TableHead>
                  <TableHead>Erwartbar erledigt</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {overview.queues.map(queue => (
                  <TableRow key={queue.queue_name} tone={queue.no_consumer_pending ? 'danger' : 'default'}>
                    <TableHead scope="row">{queue.queue_name}</TableHead>
                    <TableCell>
                      {queue.consumer_count == null ? 'Unbekannt'
                        : queue.consumer_count > 0 ? `Ja (${queue.consumer_count})` : queue.no_consumer_pending
                          ? queueText('waiting', { count: (queue.counts.waiting ?? 0) + (queue.counts.prioritized ?? 0) }) : 'Nein'}
                    </TableCell>
                    <TableCell numeric>
                      {queue.read_ok ? formatNumber(
                        (queue.counts.waiting ?? 0) + (queue.counts.delayed ?? 0) +
                        (queue.counts.prioritized ?? 0) + (queue.counts.paused ?? 0) +
                        (queue.counts.waiting_children ?? 0)
                      ) : 'Unbekannt'}
                    </TableCell>
                    <TableCell numeric>
                      {queue.read_ok ? formatNumber(queue.counts.active ?? 0) : 'Unbekannt'}
                    </TableCell>
                    <TableCell>
                      {queue.oldest_pending_complete
                        ? queue.oldest_pending_at ? formatDateTime(queue.oldest_pending_at) : 'Keiner'
                        : 'Unbekannt (unvollständige Messung)'}
                    </TableCell>
                    <TableCell>
                      {queue.read_ok ? formatNumber(queue.counts.failed ?? 0) : 'Unbekannt'}
                      {queue.failed_retention ? (
                        <span className={css.cellMeta}>
                          Ablage: {queue.failed_retention}
                        </span>
                      ) : null}
                      {queue.terminal_failures?.length ? (
                        <div className={css.failures}>
                          <p className={ops.meta}>
                            Beendete Aufträge: {formatNumber(queue.terminal_failures.length)} von {formatNumber(queue.counts.failed ?? 0)} gelesen
                          </p>
                          <ul className={ops.rows}>
                            {queue.terminal_failures.map(failure => (
                              <li key={failure.job_id}>
                                <p>{failure.reason}</p>
                                <p className={ops.meta}>Technische Details (sicherer Auszug) · Versuche: {failure.attempts}, Grenze: {failure.max_attempts}</p>
                                <CodeBlock label="Technische Details (sicherer Auszug)" maxHeight="sm" wrap>
                                  {failure.raw_reason ?? 'Kein ursprünglicher Fehler gespeichert.'}
                                </CodeBlock>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : null}
                    </TableCell>
                    <TableCell>{formatExpectedOutcomes(queue.expected_outcomes)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <p className={ops.meta}>{queueText('threshold')}</p>
          </PanelCard>
        ) : null}

        {overview?.lanes ? (
          <LaneInventory
            lanes={overview.lanes}
            stale={overview.warnings.some(warning => warning.source === 'process-overview.snapshot')}
          />
        ) : null}

        <section aria-labelledby="process-summary" className={ops.stack}>
          <h2 id="process-summary" className={ops.strong}>
            Filtered process state
          </h2>
          <div className={css.tiles}>
            <SummaryTile label="Total" value={summary.total} />
            <SummaryTile label="Stale" value={summary.stale_count} tone="danger" />
            <SummaryTile label="Failed" value={summary.failed_count} tone="danger" />
            <SummaryTile label="Blocked" value={summary.blocked_count} tone="warning" />
            <SummaryTile label="Running" value={summary.running_count} tone="info" />
            <SummaryTile label="Waiting" value={summary.waiting_count} tone="info" />
          </div>
        </section>

        <PanelCard size="lg" title="Narrow the view">
          <div className={css.filters}>
            <div className={css.filterField}>
              <Field label="Search" controlId="process-search">
                <SearchField
                  aria-label="Search"
                  value={search}
                  onChange={setSearch}
                  clearLabel="Clear search"
                  placeholder="Process, tenant, account, service"
                />
              </Field>
              <span className={css.filterInfo}>
                <HoverTip
                  title="Search"
                  body="Searches process label, family id, tenant, account, provider, owner service, issue text, and status."
                />
              </span>
            </div>
            <div className={css.filterField}>
              <Field label="Family" controlId="process-family">
                <Input
                  size="sm"
                  value={familyFilter}
                  onChange={(event) => setFamilyFilter(event.target.value)}
                  placeholder="import.google"
                />
              </Field>
              <span className={css.filterInfo}>
                <HoverTip
                  title="Family"
                  body="Filters by process family id, such as import.google, heartbeat.object_enrich, or asset.processing."
                />
              </span>
            </div>
            <SelectField
              label="Status"
              info={
                <HoverTip
                  title="Status"
                  body="Operational state normalized from DB ledgers, Redis queues, and runtime/account evidence."
                />
              }
              value={statusFilter}
              options={STATUS_OPTIONS}
              onValueChange={(value) => setStatusFilter(value as ProcessStatus | 'all')}
            />
            <SelectField
              label="Classification"
              info={
                <HoverTip
                  title="Classification"
                  body="Static ownership/lifecycle metadata from the process registry, adjusted to stale when live evidence proves staleness."
                />
              }
              value={classificationFilter}
              options={CLASSIFICATION_OPTIONS}
              onValueChange={(value) =>
                setClassificationFilter(value as ProcessClassification | 'all')
              }
            />
          </div>

          <div className={ops.row}>
            <Button
              size="sm"
              variant="neutral"
              aria-pressed={activeGroup === 'all'}
              onClick={() => setActiveGroup('all')}
            >
              All
            </Button>
            {GROUPS.filter((group) => group.id !== 'other').map((group) => (
              <Button
                key={group.id}
                size="sm"
                variant="neutral"
                aria-pressed={activeGroup === group.id}
                onClick={() => setActiveGroup(group.id)}
              >
                {group.label}
              </Button>
            ))}
          </div>

          <div className={css.filterFoot}>
            <div className={ops.text}>
              Showing {formatNumber(filteredItems.length)} process rows
              {overview ? ` from ${formatNumber(overview.items.length)} loaded rows` : ''}
            </div>
            <div className={css.switches}>
              <div className={ops.lineCenter}>
                <Switch flush id="show-legacy" checked={showLegacy} onCheckedChange={setShowLegacy} />
                <Label htmlFor="show-legacy">Show legacy</Label>
                <span className={css.centered}>
                  <HoverTip
                    title="Show legacy"
                    body="Includes old, one-off, or migration-era process families that are hidden by default to reduce noise."
                  />
                </span>
              </div>
              {canViewTestTenants ? (
                <div className={ops.lineCenter}>
                  <Switch
                    flush
                    id="show-test-tenants"
                    checked={showTestTenants}
                    onCheckedChange={setShowTestTenants}
                  />
                  <Label htmlFor="show-test-tenants">Show test tenants</Label>
                </div>
              ) : null}
            </div>
          </div>
        </PanelCard>

        {overviewQuery.isLoading ? (
          <Card>
            <LoadingList label="Process rows" rows={6} />
          </Card>
        ) : null}

        {!overviewQuery.isLoading && overview && filteredItems.length === 0 ? (
          <Card>
            <StateNotice
              kind="filteredEmpty"
              message="No process rows match these filters. Clear search, family, status, or classification filters to broaden the view."
            />
          </Card>
        ) : null}

        {groupedItems.map((group) => (
          <PanelCard
            key={group.id}
            size="lg"
            flush
            title={group.label}
            description={group.description}
            actions={
              <>
                <Badge size="xs" icon={false}>
                  {formatNumber(group.items.length)} rows
                </Badge>
                <Button
                  size="sm"
                  variant="ghost"
                  leadingIcon={
                    collapsedGroups.has(group.id) ? 'navigation.chevronRight' : 'action.expand'
                  }
                  onClick={() => toggleGroup(group.id)}
                  aria-expanded={!collapsedGroups.has(group.id)}
                >
                  {collapsedGroups.has(group.id) ? 'Show' : 'Hide'}
                </Button>
              </>
            }
          >
            {!collapsedGroups.has(group.id) ? (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHeaderHelp
                      label="Process"
                      help="Human label plus the registry family id and owner service. The family id is useful for searching code and logs."
                    />
                    <TableHeaderHelp
                      label="Tenant / Account"
                      help="The tenant, account, provider, or scope this row describes. Platform rows are global runtime components."
                    />
                    <TableHeaderHelp
                      label="Status"
                      help="Normalized operational state from database ledgers, Redis queues, runtime evidence, and registry metadata."
                    />
                    <TableHeaderHelp
                      label="Counts"
                      help="Best available counters for this process row, such as queued jobs, active jobs, failed jobs, completed jobs, or email messages."
                    />
                    <TableHeaderHelp
                      label="Last Activity"
                      help="Most recent timestamp known for this process row. Old active rows are often stale."
                    />
                    <TableHeaderHelp
                      label="Issue"
                      help="Safe error text, stale reason, and the source badges that explain which system reported the state."
                    />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {group.items.map((item) => (
                    <ProcessRow key={item.process_id} item={item} />
                  ))}
                </TableBody>
              </Table>
            ) : null}
          </PanelCard>
        ))}
      </OperationsPage>
    </TooltipProvider>
  )
}
