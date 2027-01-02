'use client'

import Link from 'next/link'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { useTimeZone, useTranslations } from 'next-intl'
import { MailArchiveImports } from '@/components/settings/MailArchiveImport'
import { formatMailImportProgress, resumeMailImportPreferences, type MailImportRun } from '@/components/settings/integration-sync-status'
import { useQuery } from '@tanstack/react-query'
import {
  Alert,
  Badge,
  Button,
  Card,
  Field,
  Input,
  PanelCard,
  Progress,
  SaraIcon,
  SegmentedControl,
  Skeleton,
  StatTile,
  Switch,
  cn,
  type IconName,
  type PrimitiveTone,
} from '@/design-system'
import { StructuredErrorCard } from '@/components/ux/StructuredErrorCard'
import { JsonBlock, MetricGrid, OperationsPage, SelectField, ops } from '../_parts/OperationsParts'
import { CheckRow, Disclosure, InlineInfo } from '../object-ai/operator-parts'
import styles from './imports.module.css'
import { getAuthHeaders } from '@/lib/auth-utils'
import {
  createIntegrationConnectIntent,
  cancelIntegrationSync,
  getGoogleStatus,
  getImapStatus,
  getImportOverview,
  getIntegrationsVisibility,
  getIntegrationSyncProfile,
  getMicrosoftStatus,
  initiateGoogleAuthWithIntent,
  initiateMicrosoftAuthWithIntent,
  syncIntegration,
  updateIntegrationSyncProfile,
  type ImportReadinessPhaseSummary,
  type ImportOverviewResponse,
  type ImportOverviewRun,
  type ImportProductStatus,
  type IntegrationStatus,
  type IntegrationSyncProfile,
} from '@/lib/api/integrations'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type ImportTranslate = (key: string, values?: Record<string, string | number>) => string

type ImportType = 'calendar' | 'contacts' | 'email'
type ImportProvider = 'google' | 'microsoft' | 'imap'
type TimeRangeMode = 'months' | 'all' | 'future'
type ContactsLimitMode = 'number' | 'all'
type ImportRunStatus = 'idle' | 'running' | 'success' | 'partial' | 'failed'
type ImapExcludedFolderRole = 'trash' | 'junk' | 'drafts'
type HealthTone = ImportRunStatus | 'complete' | 'ready' | 'processing' | 'delayed' | 'stuck'

/** Attachment choice with its size limit. IMAP and the providers differ only in what a change triggers. */
function AttachmentSettings({
  t,
  enabled,
  onEnabledChange,
  maxMb,
  onMaxMbChange,
  sizeName,
}: {
  t: ImportTranslate
  enabled: boolean
  onEnabledChange: (enabled: boolean) => void
  maxMb: number
  onMaxMbChange: (value: number) => void
  sizeName: string
}) {
  return (
    <div className={ops.stack}>
      <div className={styles.switchRow}>
        <span className={ops.lineCenter}>
          <span className={ops.strong}>{t('downloadAttachmentFiles')}</span>
          <InlineInfo title={t('downloadAttachmentFiles')} body={t('downloadAttachmentFilesHelp')} />
        </span>
        <Switch aria-label={t('downloadAttachmentFiles')} checked={enabled} onCheckedChange={onEnabledChange} />
      </div>
      {enabled ? (
        <Field label={t('maximumAttachmentSizeMB')} className={styles.numberField}>
          <Input
            size="sm"
            type="number"
            min={1}
            max={MAX_EMAIL_ATTACHMENT_MB}
            value={maxMb}
            onChange={(event) =>
              onMaxMbChange(
                Math.max(
                  1,
                  Math.min(MAX_EMAIL_ATTACHMENT_MB, Number(event.target.value) || DEFAULT_EMAIL_ATTACHMENT_MB)
                )
              )
            }
            aria-label={sizeName}
          />
        </Field>
      ) : null}
    </div>
  )
}

function providerDisplayName(provider: ImportProvider): string {
  return provider === 'google' ? 'Google' : provider === 'microsoft' ? 'Microsoft 365' : 'IMAP'
}

function productForImportType(type: ImportType): string {
  if (type === 'email') return 'mail'
  return type
}

function importTypeForProduct(product: string): ImportType {
  if (product === 'calendar') return 'calendar'
  if (product === 'contacts') return 'contacts'
  return 'email'
}

function rangeLabel(t: ImportTranslate, rangeMode: TimeRangeMode, monthsBack: number): string {
  if (rangeMode === 'all') return t('allHistory')
  if (rangeMode === 'future') return t('futureOnly')
  return t('rangeMonths', { count: monthsBack })
}

function recordFromUnknown(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function rangeModeFromUnknown(value: unknown): TimeRangeMode | undefined {
  return value === 'months' || value === 'all' || value === 'future' ? value : undefined
}

function runRangeFromProfile(t: ImportTranslate,
  requestProfile: unknown,
  type: ImportType,
  fallbackMode?: TimeRangeMode,
  fallbackMonthsBack?: number
): { mode?: TimeRangeMode; monthsBack: number | null; label?: string } {
  const profile = recordFromUnknown(requestProfile)
  const preferences =
    type === 'calendar'
      ? recordFromUnknown(profile?.calendar_preferences)
      : type === 'email'
        ? recordFromUnknown(profile?.email_preferences)
        : null
  const mode = rangeModeFromUnknown(preferences?.range_mode) || fallbackMode
  const rawMonthsBack = preferences?.months_back
  const monthsBack =
    typeof rawMonthsBack === 'number'
      ? rawMonthsBack
      : typeof fallbackMonthsBack === 'number'
        ? fallbackMonthsBack
        : null
  return {
    mode,
    monthsBack: mode === 'months' ? monthsBack : null,
    label: mode ? rangeLabel(t, mode, monthsBack || 6) : undefined,
  }
}

function numberFromUnknown(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function formatNumber(t: ImportTranslate, value: number): string {
  return t('number', { count: value })
}

function emailProgressFromCounters(counters: unknown): {
  phase: string | null
  expectedTotal: number
  discoveredTotal: number
  fetched: number
  upserted: number
  percent: number
  currentFolder: string | null
  currentLabel: string | null
  completedFolders: string[]
  folderTotals: Record<string, number>
  folderProgress: Record<string, number>
  ratePerMinute: number | null
  etaSeconds: number | null
  skippedExisting: number
  attachmentMetadataCount: number
  attachmentIngestQueued: number
  attachmentFilesSkipped: number
  attachmentFilesFailed: number
  attachmentRepairAttempted: number
  attachmentRepairQueued: number
  attachmentRepairFailed: number
  throttled: boolean
  throttleReason: string | null
  threadRefresh: string | null
  deferredThreadTotal: number
  deferredThreadRefreshed: number
} {
  const record = recordFromUnknown(counters) || {}
  const phase = typeof record.phase === 'string' ? record.phase : null
  const expectedTotal = numberFromUnknown(record.expected_total) || 0
  const discoveredTotal = numberFromUnknown(record.discovered_total) || 0
  const fetched = numberFromUnknown(record.fetched) || 0
  const upserted = numberFromUnknown(record.upserted) || 0
  const explicitPercent = numberFromUnknown(record.progress_percent)
  const ratePerMinute = numberFromUnknown(record.rate_per_minute)
  const etaSeconds = numberFromUnknown(record.eta_seconds)
  const folderTotalsRaw = recordFromUnknown(record.folder_totals) || {}
  const folderProgressRaw = recordFromUnknown(record.folder_progress) || {}
  const folderTotals = Object.fromEntries(
    Object.entries(folderTotalsRaw).map(([key, value]) => [key, numberFromUnknown(value) || 0])
  )
  const folderProgress = Object.fromEntries(
    Object.entries(folderProgressRaw).map(([key, value]) => [key, numberFromUnknown(value) || 0])
  )
  return {
    phase,
    expectedTotal,
    discoveredTotal,
    fetched,
    upserted,
    percent:
      explicitPercent != null
        ? Math.max(0, Math.min(100, explicitPercent))
        : expectedTotal > 0
          ? Math.max(0, Math.min(100, Math.round((fetched / expectedTotal) * 100)))
          : 0,
    currentFolder: typeof record.current_folder === 'string' ? record.current_folder : null,
    currentLabel: typeof record.current_label === 'string' ? record.current_label : null,
    completedFolders: Array.isArray(record.completed_folders)
      ? record.completed_folders.map(String)
      : [],
    folderTotals,
    folderProgress,
    ratePerMinute,
    etaSeconds,
    skippedExisting: numberFromUnknown(record.skipped_existing) || 0,
    attachmentMetadataCount: numberFromUnknown(record.attachment_metadata_count) || 0,
    attachmentIngestQueued: numberFromUnknown(record.attachment_ingest_queued) || 0,
    attachmentFilesSkipped: numberFromUnknown(record.attachment_files_skipped) || 0,
    attachmentFilesFailed: numberFromUnknown(record.attachment_files_failed) || 0,
    attachmentRepairAttempted: numberFromUnknown(record.attachment_repair_attempted) || 0,
    attachmentRepairQueued: numberFromUnknown(record.attachment_repair_queued) || 0,
    attachmentRepairFailed: numberFromUnknown(record.attachment_repair_failed) || 0,
    throttled: record.throttled === true,
    throttleReason: typeof record.throttle_reason === 'string' ? record.throttle_reason : null,
    threadRefresh: typeof record.thread_refresh === 'string' ? record.thread_refresh : null,
    deferredThreadTotal: numberFromUnknown(record.deferred_thread_total) || 0,
    deferredThreadRefreshed: numberFromUnknown(record.deferred_thread_refreshed) || 0,
  }
}

function emailProgressStep(t: ImportTranslate, progress: ReturnType<typeof emailProgressFromCounters>): {
  title: string
  detail: string
  primary: string
  status: string
  progressValue: number
} {
  if (progress.expectedTotal > 0) {
    return {
      title: t('importingMessages'),
      detail: t('messagesAreBeingCopiedIntoSARAAndPreparedFor'),
      primary: t('progress', { read: progress.fetched, total: progress.expectedTotal }),
      status: `${progress.percent}%`,
      progressValue: progress.percent,
    }
  }

  if (progress.phase === 'listing_messages') {
    return {
      title: t('countingGmailMailbox'),
      detail:
        t('gmailMessageIDsAreBeingListedFirstMessageImport'),
      primary:
        progress.discoveredTotal > 0
          ? t('foundIds', { count: progress.discoveredTotal })
          : t('countingMailbox'),
      status: t('counting'),
      progressValue: progress.discoveredTotal > 0 ? 15 : 5,
    }
  }

  if (
    progress.phase === 'repairing_failed_attachments' ||
    progress.attachmentRepairAttempted > 0 ||
    progress.attachmentRepairQueued > 0
  ) {
    return {
      title: t('repairingAttachmentImports'),
      detail:
        t('previouslyImportedAttachmentRecordsAreBeingReQueuedFor'),
      primary:
        progress.attachmentRepairAttempted > 0
          ? t('attachmentsChecked', { count: progress.attachmentRepairAttempted })
          : t('repairingAttachmentState'),
      status: t('repairing'),
      progressValue: 10,
    }
  }

  if (progress.phase === 'postprocessing_threads') {
    return {
      title: t('refreshingEmailThreads'),
      detail: t('importedMessagesAreBeingGroupedIntoConversationThreads'),
      primary: t('conversationsRefreshed', { done: progress.deferredThreadRefreshed, total: progress.deferredThreadTotal }),
      status: t('postProcessing'),
      progressValue:
        progress.deferredThreadTotal > 0
          ? Math.round((progress.deferredThreadRefreshed / progress.deferredThreadTotal) * 100)
          : 0,
    }
  }

  return {
    title: t('startingImport'),
    detail: t('theImportWorkerHasAcceptedTheRunAndIs'),
    primary: t('recordsRead', { count: progress.fetched }),
    status: t('starting'),
    progressValue: 3,
  }
}

function emailImportSummary(t: ImportTranslate,
  provider: ImportProvider,
  type: ImportType,
  accountName: string | null,
  rangeLabel: string | undefined,
  progress: ReturnType<typeof emailProgressFromCounters>,
  persistedItems: number
): string {
  const step = emailProgressStep(t, progress)
  return t('runningSummary', {
    provider: providerDisplayName(provider), product: productNoun(t, type),
    account: accountName || t('selectedAccount'), range: rangeLabel || t('selectedRange'),
    progress: progress.expectedTotal > 0
      ? t('progress', { read: progress.fetched, total: progress.expectedTotal })
      : persistedItems > 0 ? t('newRecordsStored', { count: persistedItems }) : step.primary,
  })
}

function overviewProvider(provider: string | null | undefined): ImportProvider {
  if (provider === 'microsoft') return 'microsoft'
  if (provider === 'imap') return 'imap'
  return 'google'
}

function lastRunStateFromOverviewRun(t: ImportTranslate, run: ImportOverviewRun): {
  status: ImportRunStatus
  summary: string | null
  runId: string | null
  startedAt: string | null
  finishedAt: string | null
  diagnostics: Record<string, unknown> | null
} {
  const provider = overviewProvider(run.provider)
  const type = run.type === 'calendar' || run.type === 'contacts' ? run.type : 'email'
  const status: ImportRunStatus =
    run.status === 'failed' ? 'failed' : run.status === 'success' ? 'success' : run.status

  return {
    status,
    summary: type === 'email' && run.expected_total > 0
      ? t('outcomeProgress', { status: t(`runStates.${status}`), read: run.processed_total,
          total: run.expected_total, stored: run.newly_imported })
      : t(`runStates.${status}`),
    runId: run.id,
    startedAt: run.started_at,
    finishedAt: run.finished_at,
    diagnostics: {
      provider,
      type,
      account_scope: 'selected',
      selected_account_id: run.account_id,
      selected_account_label: run.account_label,
      selected_account_email: run.account_email,
      mailbox: run.account_name,
      backend_run_id: run.id,
      backend_error: run.error,
      backend_summary: run.summary,
      backend_status: run.backend_status || run.status,
      backend_started_at: run.started_at,
      backend_finished_at: run.finished_at,
      persisted_items: run.newly_imported,
      persisted_error_items: run.sync_item_error_count,
      counters: run.counters,
      expected_total: run.expected_total,
      discovered_total: run.discovered_total,
      progress_percent: run.progress_percent,
      range_label: run.range_label,
      can_continue: run.can_continue,
      continue_payload: run.continue_payload,
      failed_messages: run.failed_messages,
      failed_attachments: run.failed_attachments,
      retryable_message_errors: run.retryable_message_errors,
      retryable_attachment_errors: run.retryable_attachment_errors,
    },
  }
}

function runStartedMs(run: ImportOverviewRun): number {
  const parsed = run.started_at ? Date.parse(run.started_at) : 0
  return Number.isFinite(parsed) ? parsed : 0
}

function sameRunTarget(a: ImportOverviewRun, b: ImportOverviewRun): boolean {
  return a.provider === b.provider && a.product === b.product && a.account_id === b.account_id
}

function isSupersededRecoverableRun(
  run: ImportOverviewRun,
  candidates: ImportOverviewRun[]
): boolean {
  if (!run.can_continue) return false
  const started = runStartedMs(run)
  return candidates.some(
    (candidate) =>
      candidate.id !== run.id &&
      candidate.status === 'success' &&
      sameRunTarget(candidate, run) &&
      runStartedMs(candidate) > started
  )
}

function productNoun(t: ImportTranslate, type: ImportType): string {
  return t(type === 'email' ? 'productMail' : type === 'calendar' ? 'productCalendar' : 'productContacts')
}

function productActionLabel(t: ImportTranslate, type: ImportType): string {
  return t('importProduct', { product: productNoun(t, type) })
}

function formatLastSync(t: ImportTranslate, value: string | undefined, timeZone?: string): string {
  if (!value) return t('never')
  return formatDisplayStamp(t('locale'), value, timeZone, { style: STAMP.medium, plain: true })
}

function badgeTone(status: HealthTone): PrimitiveTone {
  if (status === 'success' || status === 'complete') return 'success'
  if (status === 'running' || status === 'processing') return 'info'
  if (status === 'partial' || status === 'failed' || status === 'delayed' || status === 'stuck') return 'warning'
  return 'neutral'
}

function productStatusTone(status?: ImportProductStatus | null): HealthTone {
  if (status === 'importing') return 'running'
  if (status === 'processing' || status === 'import_complete_processing_pending')
    return 'processing'
  if (status === 'delayed') return 'delayed'
  if (status === 'stuck') return 'stuck'
  if (status === 'partial_needs_continuation' || status === 'support_required') return 'partial'
  if (status === 'complete') return 'complete'
  return 'ready'
}

function MailReadinessPhases({ phases }: { phases?: ImportReadinessPhaseSummary[] }) {
  const t = useTranslations('settings.importsPage')
  const visiblePhases = (phases || []).filter(
    (phase) => phase.total > 0 || phase.key === 'mail_fetch'
  )
  if (!visiblePhases.length) return null

  return (
    <section className={ops.stack}>
      <h3 className={ops.strong}>{t('followUpTitle')}</h3>
      <ul className={ops.rows}>
        {visiblePhases.map((phase) => {
          const remaining = Math.max(0, phase.total - phase.completed)
          return (
            <li key={phase.key}>
              <div className={ops.rowBetween}>
                <span className={ops.text}>{t(`phaseLabels.${phase.key}`)}</span>
                <span className={ops.meta}>{remaining > 0 ? t(`followUpRemainingByPhase.${phase.key}`, { count: remaining }) : t('followUpDone')}</span>
              </div>
              {phase.failed > 0 ? <p className={cn(ops.meta, ops.danger)}>{t('followUpError', { count: phase.failed })} <Link className={ops.link} href="/operations/processes">{t('reviewProcessing')}</Link></p> : null}
            </li>
          )
        })}
      </ul>
      <Disclosure title={t('showTechnicalDetails')}>
        <JsonBlock label={t('followUpTitle')} value={phases} />
      </Disclosure>
    </section>
  )
}

function shouldPollImportOverview(overview?: ImportOverviewResponse | null): boolean {
  if (!overview) return false
  if (overview.active_runs.length > 0) return true
  const activeStatuses: Array<ImportProductStatus | undefined> = [
    ...overview.latest_runs.map((run) => run.product_status),
    ...overview.recoverable_runs.map((run) => run.product_status),
    ...overview.account_summaries.map((account) => account.product_status),
  ]
  return activeStatuses.some(
    (status) =>
      status === 'importing' ||
      status === 'import_complete_processing_pending' ||
      status === 'processing' ||
      status === 'delayed' ||
      status === 'stuck' ||
      status === 'partial_needs_continuation'
  )
}

const DEFAULT_EMAIL_ATTACHMENT_MB = 25
const MAX_EMAIL_ATTACHMENT_MB = 100
const DEFAULT_EMAIL_MAX_RESULTS = 20000
const ALL_HISTORY_EMAIL_MAX_RESULTS = 100000
const IMAP_EXCLUDED_FOLDER_ROLE_OPTIONS: Array<{ value: ImapExcludedFolderRole; label: string }> = [
  { value: 'trash', label: 'Trash' },
  { value: 'junk', label: 'Junk' },
  { value: 'drafts', label: 'Drafts' },
]

export default function ImportsPage() {
  const t = useTranslations('settings.importsPage')
  const mailT = useTranslations('settings.integrationsPage.integration.compact')
  const timeZone = useTimeZone()
  const searchParams = useSearchParams()
  const [provider, setProvider] = useState<ImportProvider>('google')
  const [statuses, setStatuses] = useState<Record<ImportProvider, IntegrationStatus | null>>({
    google: null,
    microsoft: null,
    imap: null,
  })
  const [profiles, setProfiles] = useState<Record<ImportProvider, IntegrationSyncProfile | null>>({
    google: null,
    microsoft: null,
    imap: null,
  })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [runningImport, setRunningImport] = useState<ImportType | null>(null)
  const [stoppingImport, setStoppingImport] = useState(false)
  const [resultMessage, setResultMessage] = useState<string | null>(null)
  const [expandedImportConfig, setExpandedImportConfig] = useState<ImportType | null>(null)
  const [calendarRangeMode, setCalendarRangeMode] = useState<TimeRangeMode>('months')
  const [calendarMonthsBack, setCalendarMonthsBack] = useState<number>(6)
  const [mailRangeMode, setMailRangeMode] = useState<TimeRangeMode>('months')
  const [mailMonthsBack, setMailMonthsBack] = useState<number>(6)
  // Default is every contact; a numeric cap is only ever the user's explicit choice.
  const [contactsLimitMode, setContactsLimitMode] = useState<ContactsLimitMode>('all')
  const [contactsPreferenceNotice, setContactsPreferenceNotice] = useState<string | null>(null)
  const [contactsLimit, setContactsLimit] = useState<number>(500)
  const [accountScope, setAccountScope] = useState<'primary' | 'selected' | 'all'>('primary')
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null)
  const [mailMaxResults, setMailMaxResults] = useState<number>(DEFAULT_EMAIL_MAX_RESULTS)
  const [imapFolderMode, setImapFolderMode] = useState<'default' | 'selected' | 'all'>('default')
  const [imapIncludeSent, setImapIncludeSent] = useState(true)
  const [imapIncludedExcludedRoles, setImapIncludedExcludedRoles] = useState<
    ImapExcludedFolderRole[]
  >([])
  const [imapSelectedFolders, setImapSelectedFolders] = useState<string[]>([])
  const [mailDownloadAttachments, setMailDownloadAttachments] = useState(true)
  const [mailMaxAttachmentMb, setMailMaxAttachmentMb] = useState(DEFAULT_EMAIL_ATTACHMENT_MB)
  const [imapFolders, setImapFolders] = useState<
    Array<{ source_id: string; name: string; role?: string; selectable?: boolean }>
  >([])
  const [previewResult, setPreviewResult] = useState<any | null>(null)
  const [previewRequired, setPreviewRequired] = useState(false)
  const [lastRunState, setLastRunState] = useState<{
    status: ImportRunStatus
    summary: string | null
    runId: string | null
    startedAt: string | null
    finishedAt: string | null
    diagnostics: Record<string, unknown> | null
  }>({
    status: 'idle',
    summary: null,
    runId: null,
    startedAt: null,
    finishedAt: null,
    diagnostics: null,
  })
  const refreshInFlightRef = useRef<
    Partial<Record<ImportProvider, Promise<IntegrationStatus | null>>>
  >({})
  const overviewQuery = useQuery<ImportOverviewResponse, Error>({
    queryKey: ['integration-import-overview', 40],
    queryFn: () => getImportOverview(40),
    staleTime: 5000,
    refetchOnWindowFocus: false,
    refetchInterval: (query) => (shouldPollImportOverview(query.state.data) ? 5000 : false),
  })
  const importOverview = overviewQuery.data ?? null

  const status = statuses[provider]
  const isConnected = Boolean(status?.connected)
  const credentialHealth = status?.credentialHealth || null
  const reconnectRequired = credentialHealth?.state === 'reconnect_required'
  const attentionRequired = credentialHealth?.state === 'attention_required'
  const fromOauth = searchParams.get('from_oauth') === '1'
  const requestedProvider = searchParams.get('provider')
  const oauthProvider = requestedProvider === 'microsoft' ? 'microsoft' : 'google'
  const providerLabel =
    provider === 'google' ? 'Google' : provider === 'microsoft' ? 'Microsoft 365' : 'IMAP'
  const selectedAccount = useMemo(() => {
    if (!selectedAccountId) return null
    return (
      (statuses[provider]?.accounts || []).find((account) => account.id === selectedAccountId) ||
      null
    )
  }, [provider, selectedAccountId, statuses, t])
  const historyAccount = selectedAccount || (accountScope === 'primary'
    ? status?.accounts?.find((account) => account.id === status.primary_account_id) : null)
  const currentHistoryImport = accountScope === 'all' ? null : historyAccount?.mail_import ?? null
  const currentHistoryText = currentHistoryImport ? formatMailImportProgress(currentHistoryImport, mailT) : null
  const selectedAccountName =
    selectedAccount?.email || selectedAccount?.label || selectedAccountId || null
  const effectiveSelectedAccountId =
    selectedAccountId || (accountScope === 'primary' ? status?.primary_account_id || null : null)
  const currentAccountName = selectedAccountName || status?.primary_account_email || null
  const visibleOverviewRun = useMemo(() => {
    if (!importOverview) return null
    const sameProvider = (run: ImportOverviewRun) => run.provider === provider
    const sameAccount = (run: ImportOverviewRun) =>
      !effectiveSelectedAccountId || run.account_id === effectiveSelectedAccountId
    const sameProviderAccount = (run: ImportOverviewRun) => sameProvider(run) && sameAccount(run)
    const allRuns = [...importOverview.latest_runs, ...importOverview.recoverable_runs]
    const actionableRecoverableRuns = importOverview.recoverable_runs.filter(
      (run) => !isSupersededRecoverableRun(run, allRuns)
    )
    const sameMailRun = (run: ImportOverviewRun) =>
      sameProviderAccount(run) && run.product === 'mail'
    return (
      importOverview.active_runs.find(sameProviderAccount) ||
      importOverview.latest_runs.find(sameMailRun) ||
      importOverview.latest_runs.find(sameProviderAccount) ||
      actionableRecoverableRuns.find(sameMailRun) ||
      actionableRecoverableRuns.find(sameProviderAccount) ||
      null
    )
  }, [effectiveSelectedAccountId, importOverview, provider, t])
  const currentAccountSummary = useMemo(() => {
    if (!importOverview) return null
    return (
      importOverview.account_summaries.find(
        (account) => account.provider === provider && account.id === effectiveSelectedAccountId
      ) ||
      importOverview.account_summaries.find(
        (account) =>
          account.provider === provider &&
          (account.account_email === currentAccountName ||
            account.account_label === currentAccountName)
      ) ||
      importOverview.account_summaries.find((account) => account.provider === provider) ||
      null
    )
  }, [currentAccountName, effectiveSelectedAccountId, importOverview, provider, t])
  const activeRunProvider = lastRunState.diagnostics?.provider as ImportProvider | undefined
  const activeRunType = lastRunState.diagnostics?.type as ImportType | undefined
  const activeRunSelectedAccountId =
    typeof lastRunState.diagnostics?.selected_account_id === 'string'
      ? lastRunState.diagnostics.selected_account_id
      : null
  const activeRunRangeLabel =
    typeof lastRunState.diagnostics?.range_label === 'string'
      ? lastRunState.diagnostics.range_label
      : undefined
  const lastRunProgress = useMemo(
    () => emailProgressFromCounters(lastRunState.diagnostics?.counters),
    [lastRunState.diagnostics, t]
  )
  const lastRunStep = useMemo(() => emailProgressStep(t, lastRunProgress), [lastRunProgress, t])
  const lastRunMailbox =
    (typeof lastRunState.diagnostics?.account_email === 'string'
      ? lastRunState.diagnostics.account_email
      : null) ||
    (typeof lastRunState.diagnostics?.selected_account_email === 'string'
      ? lastRunState.diagnostics.selected_account_email
      : null) ||
    (typeof lastRunState.diagnostics?.mailbox === 'string'
      ? lastRunState.diagnostics.mailbox
      : null)
  const showEmailProgress =
    lastRunState.diagnostics?.type === 'email' &&
    (lastRunState.status === 'running' ||
      lastRunState.status === 'partial' ||
      lastRunState.status === 'failed')
  const productStatusSource = visibleOverviewRun?.product_status
    ? visibleOverviewRun
    : currentAccountSummary?.product_status
      ? currentAccountSummary
      : null
  const readinessPhases =
    productStatusSource?.phase_summaries || currentAccountSummary?.phase_summaries || []
  const accountHealth = useMemo(() => {
    if (loading && !status) {
      return {
        title: t('loadingImportStatus'),
        description: t('checkingConnectedAccountsAndRecentImportActivity'),
        badge: t('loading'),
        tone: 'ready' as const,
      }
    }
    if (!isConnected) {
      return {
        title: t('notConnectedProvider', { provider: providerLabel }),
        description: t('connectBeforeImport', { provider: providerLabel }),
        badge: t('notConnected'),
        tone: 'ready' as const,
      }
    }
    if (currentHistoryImport && !currentHistoryImport.finished_at) return {
      title: t('importRunning'), description: currentHistoryText || t('startingImport'),
      badge: t('running'), tone: 'running' as const,
    }
    if (currentHistoryImport?.finished_at && currentHistoryImport.counters.limit_reached === true) return {
      title: mailT('importLimitedTitle'), description: currentHistoryText || mailT('importLimitedTitle'),
      badge: mailT('importLimitedTitle'), tone: 'partial' as const,
    }
    if (currentHistoryImport?.finished_at && currentHistoryImport.status !== 'success') return {
      title: t('importNeedsAttention'), description: currentHistoryText || t('importNeedsAttention'),
      badge: t('needsAttention'), tone: 'partial' as const,
    }
    if (productStatusSource?.product_status) {
      return {
        title: t(`productStatuses.${productStatusSource.product_status}`),
        description: productStatusSource.product_status === 'complete'
          ? currentAccountSummary ? t('messagesAvailable', { count: currentAccountSummary.email_messages }) : t('theLatestImportFinishedSuccessfully')
          : t('processingDetail'),
        badge: t(`productStatuses.${productStatusSource.product_status}`),
        tone: productStatusTone(productStatusSource.product_status),
      }
    }
    if (lastRunState.status === 'running') {
      return {
        title: t('importRunning'),
        description: lastRunState.summary || t('saraIsImportingDataForTheSelectedAccount'),
        badge: t('running'),
        tone: 'running' as const,
      }
    }
    if (lastRunState.status === 'partial' || lastRunState.status === 'failed') {
      return {
        title: t('importNeedsAttention'),
        description:
          lastRunState.summary ||
          t('theLatestImportDidNotFinishCleanlyContinueWill'),
        badge: lastRunState.status === 'partial' ? t('needsAttention') : t('failed'),
        tone: lastRunState.status,
      }
    }
    if (lastRunState.status === 'success') {
      const importedCount = currentAccountSummary?.email_messages ?? null
      return {
        title:
          lastRunState.diagnostics?.type === 'email'
            ? t('mailImportComplete')
            : t('latestImportComplete'),
        description:
          lastRunState.diagnostics?.type === 'email' && importedCount !== null
            ? t('messagesAvailable', { count: importedCount })
            : lastRunState.summary || t('theLatestImportFinishedSuccessfully'),
        badge: t('complete'),
        tone: 'complete' as const,
      }
    }
    return {
      title: t('readyToImport'),
      description: currentAccountName
        ? t('chooseForAccount', { account: currentAccountName })
        : t('chooseAnAccountAndImportCalendarContactsOrMail'),
      badge: t('ready'),
      tone: 'ready' as const,
    }
  }, [
    currentHistoryImport,
    currentHistoryText,
    currentAccountName,
    currentAccountSummary?.email_messages,
    isConnected,
    lastRunProgress.expectedTotal,
    lastRunProgress.fetched,
    lastRunState.diagnostics?.type,
    lastRunState.status,
    lastRunState.summary,
    loading,
    providerLabel,
    productStatusSource,
    status,
    visibleOverviewRun?.summary, t, mailT
  ])
  const canContinueImapRun =
    (lastRunState.status === 'partial' ||
      lastRunState.status === 'failed' ||
      lastRunState.diagnostics?.can_continue === true) &&
    lastRunState.diagnostics?.provider === 'imap' &&
    lastRunState.diagnostics?.type === 'email' &&
    typeof lastRunState.diagnostics?.selected_account_id === 'string'
  const canContinueGoogleRun =
    (lastRunState.status === 'partial' ||
      lastRunState.status === 'failed' ||
      lastRunState.diagnostics?.can_continue === true) &&
    lastRunState.diagnostics?.provider === 'google' &&
    lastRunState.diagnostics?.type === 'email' &&
    typeof lastRunState.diagnostics?.selected_account_id === 'string'
  const canStopGoogleRun =
    lastRunState.status === 'running' &&
    lastRunState.diagnostics?.provider === 'google' &&
    lastRunState.diagnostics?.type === 'email'
  const hasActiveBackendRun = lastRunState.status === 'running'
  const effectiveMailMaxResults =
    mailRangeMode === 'all' ? ALL_HISTORY_EMAIL_MAX_RESULTS : mailMaxResults

  const buildRunDiagnostics = (type: ImportType, extra?: Record<string, unknown>) => {
    const rangeMode =
      type === 'calendar' ? calendarRangeMode : type === 'email' ? mailRangeMode : undefined
    const monthsBack =
      type === 'calendar' ? calendarMonthsBack : type === 'email' ? mailMonthsBack : undefined
    return {
      provider,
      type,
      account_scope: accountScope,
      ...(accountScope === 'selected' && selectedAccountId
        ? {
            selected_account_id: selectedAccountId,
            selected_account_label: selectedAccount?.label || null,
            selected_account_email: selectedAccount?.email || null,
            mailbox: selectedAccountName,
          }
        : {}),
      ...(rangeMode
        ? {
            range_mode: rangeMode,
            range_label: rangeLabel(t, rangeMode, monthsBack || 6),
            months_back: rangeMode === 'months' ? monthsBack : null,
          }
        : {}),
      ...(type === 'email'
        ? {
            max_results: effectiveMailMaxResults,
            resume_mode: 'continue',
            ...(provider === 'imap'
              ? {
                  folder_mode:
                    accountScope === 'all' && imapFolderMode === 'selected'
                      ? 'default'
                      : imapFolderMode,
                  include_sent: imapIncludeSent,
                  include_excluded_folder_roles: imapIncludedExcludedRoles,
                }
              : {}),
            download_attachments: mailDownloadAttachments,
            max_attachment_mb: mailMaxAttachmentMb,
            selected_folder_count:
              provider === 'imap' && accountScope !== 'all' && imapFolderMode === 'selected'
                ? imapSelectedFolders.length
                : undefined,
          }
        : {}),
      ...(extra || {}),
    }
  }

  useEffect(() => {
    if (!visibleOverviewRun && !currentHistoryImport) return
    const importState = currentHistoryImport
      ? currentHistoryImport.finished_at
        ? currentHistoryImport.status === 'success' ? 'success' : currentHistoryImport.status === 'partial' ? 'partial' : 'failed'
        : 'running'
      : null
    const nextState = currentHistoryImport ? {
      status: importState as ImportRunStatus, summary: currentHistoryText,
      runId: currentHistoryImport.id, startedAt: currentHistoryImport.started_at,
      finishedAt: currentHistoryImport.finished_at,
      diagnostics: {
        provider, type: 'email', selected_account_id: historyAccount?.id,
        counters: currentHistoryImport.counters, backend_run_id: currentHistoryImport.id,
        backend_status: currentHistoryImport.status, backend_error: currentHistoryImport.error,
        request_profile: currentHistoryImport.request_profile,
        can_continue: Boolean(currentHistoryImport.finished_at && currentHistoryImport.status !== 'success' && currentHistoryImport.counters.resumable),
        continue_payload: { type: 'email', account_scope: 'selected', selected_account_id: historyAccount?.id,
          email: { ...(currentHistoryImport.request_profile?.email_preferences || {}), resume_mode: 'continue' } },
      },
    } : lastRunStateFromOverviewRun(t, visibleOverviewRun!)
    if (
      visibleOverviewRun?.provider === provider &&
      visibleOverviewRun.account_id &&
      !selectedAccountId
    ) {
      setAccountScope('selected')
      setSelectedAccountId(visibleOverviewRun.account_id)
    }
    setLastRunState((previous) => {
      if (previous.status === 'running' && previous.diagnostics?.background && previous.startedAt &&
          nextState.startedAt && Date.parse(nextState.startedAt) < Date.parse(previous.startedAt)) return previous
      if (
        previous.runId === nextState.runId &&
        previous.status === nextState.status &&
        previous.finishedAt === nextState.finishedAt &&
        previous.summary === nextState.summary &&
        JSON.stringify(previous.diagnostics?.counters || null) ===
          JSON.stringify(nextState.diagnostics?.counters || null)
      ) {
        return previous
      }
      return nextState
    })
  }, [provider, selectedAccountId, visibleOverviewRun, currentHistoryImport, currentHistoryText, historyAccount?.id, t])

  useEffect(() => {
    if (lastRunState.status !== 'running' || !lastRunState.startedAt) {
      return
    }
    if (!activeRunProvider || !activeRunType) return

    let cancelled = false
    const startedAtMs = new Date(lastRunState.startedAt).getTime()

    const pollPersistedRun = async () => {
      if (provider === 'imap') {
        try {
          const next = await getImapStatus()
          setStatuses((previous) => ({ ...previous, imap: next }))
          await overviewQuery.refetch()
        } catch (error) {
          setError(error instanceof Error ? error.message : t('loadStatusFailed', { provider: 'IMAP' }))
        }
        return
      }

      try {
        const visibility = await getIntegrationsVisibility(25)
        if (cancelled) return
        const product = productForImportType(activeRunType)
        const run = (visibility.recent?.sync_runs || [])
          .filter((item) => {
            if (item.source_provider !== activeRunProvider) return false
            if (item.product !== product) return false
            if (
              activeRunSelectedAccountId &&
              item.integration_account_id !== activeRunSelectedAccountId
            )
              return false
            if (!item.started_at || Number.isNaN(startedAtMs)) return true
            return new Date(item.started_at).getTime() >= startedAtMs - 30000
          })
          .sort(
            (a, b) => new Date(b.started_at || 0).getTime() - new Date(a.started_at || 0).getTime()
          )[0]
        if (!run) return

        const backendStatus = run.status || (run.finished_at ? 'unknown' : 'running')
        const syncedItems = Number(run.sync_item_count || 0)
        const erroredItems = Number(run.sync_item_error_count || 0)
        const accountName =
          run.account_email || run.account_label || activeRunSelectedAccountId || null
        const progress = emailProgressFromCounters(run.counters)
        const runningSummary = emailImportSummary(t,
          activeRunProvider,
          activeRunType,
          accountName,
          activeRunRangeLabel,
          progress,
          syncedItems
        )

        setLastRunState((prev) => {
          if (prev.status !== 'running') return prev
          const nextStatus: ImportRunStatus =
            backendStatus === 'success'
              ? 'success'
              : backendStatus === 'partial'
                ? 'partial'
                : backendStatus === 'error'
                  ? 'failed'
                  : 'running'
          const nextSummary =
            backendStatus === 'success'
              ? t('importFinishedSummary', { account: accountName || providerDisplayName(activeRunProvider), stored: syncedItems, errors: erroredItems })
              : backendStatus === 'partial'
                ? t('importPartialSummary', { account: accountName || providerDisplayName(activeRunProvider), stored: syncedItems, errors: erroredItems })
                : backendStatus === 'error'
                  ? t('importFailedSummary', { account: accountName || providerDisplayName(activeRunProvider) })
                  : runningSummary
          const nextRunId = run.id || prev.runId
          const nextFinishedAt = run.finished_at || prev.finishedAt
          if (
            prev.status === nextStatus &&
            prev.summary === nextSummary &&
            prev.runId === nextRunId &&
            prev.finishedAt === nextFinishedAt &&
            prev.diagnostics?.backend_status === backendStatus &&
            prev.diagnostics?.persisted_items === syncedItems &&
            prev.diagnostics?.persisted_error_items === erroredItems &&
            JSON.stringify(prev.diagnostics?.counters || null) ===
              JSON.stringify(run.counters || null)
          ) {
            return prev
          }
          return {
            ...prev,
            status: nextStatus,
            summary: nextSummary,
            runId: nextRunId,
            finishedAt: nextFinishedAt,
            diagnostics: {
              ...prev.diagnostics,
              ...(prev.runId?.startsWith('local-import-') ? { local_run_id: prev.runId } : {}),
              backend_run_id: run.id,
              backend_status: backendStatus,
              backend_started_at: run.started_at,
              backend_finished_at: run.finished_at,
              persisted_items: syncedItems,
              persisted_error_items: erroredItems,
              counters: run.counters,
              expected_total: progress.expectedTotal,
              progress_percent: progress.percent,
              current_folder: progress.currentFolder,
              completed_folder_count: progress.completedFolders.length,
              account_label: run.account_label || prev.diagnostics?.selected_account_label,
              account_email: run.account_email || prev.diagnostics?.selected_account_email,
            },
          }
        })
      } catch {
        // The import request itself remains the source of truth; polling only improves visibility.
      }
    }

    void pollPersistedRun()
    const timer = window.setInterval(() => void pollPersistedRun(), 5000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [
    activeRunProvider,
    activeRunRangeLabel,
    activeRunSelectedAccountId,
    activeRunType,
    lastRunState.startedAt,
    lastRunState.status,
  ])

  useEffect(() => {
    if (!isConnected || lastRunState.status !== 'idle') return
    let cancelled = false

    const restoreLatestRun = async () => {
      try {
        const visibility = await getIntegrationsVisibility(25)
        if (cancelled) return
        const latestRun = (visibility.recent?.sync_runs || [])
          .filter((item) => {
            if (item.source_provider !== provider) return false
            if (selectedAccountId && item.integration_account_id !== selectedAccountId) {
              return false
            }
            if (provider === 'imap' && item.product !== 'mail') return false
            return true
          })
          .sort(
            (a, b) => new Date(b.started_at || 0).getTime() - new Date(a.started_at || 0).getTime()
          )[0]
        if (!latestRun) return

        const restoredType = importTypeForProduct(latestRun.product)
        const restoredRange = runRangeFromProfile(t,
          latestRun.request_profile,
          restoredType,
          restoredType === 'calendar'
            ? calendarRangeMode
            : restoredType === 'email'
              ? mailRangeMode
              : undefined,
          restoredType === 'calendar'
            ? calendarMonthsBack
            : restoredType === 'email'
              ? mailMonthsBack
              : undefined
        )
        const restoredRequestProfile = recordFromUnknown(latestRun.request_profile)
        const restoredEmailPreferences = recordFromUnknown(
          restoredRequestProfile?.email_preferences
        )
        const persistedItems = Number(latestRun.sync_item_count || 0)
        const progress = emailProgressFromCounters(latestRun.counters)
        const accountName =
          latestRun.account_email || latestRun.account_label || latestRun.integration_account_id
        const restoredStatus = latestRun.finished_at
          ? latestRun.status === 'success'
            ? 'success'
            : latestRun.status === 'partial'
              ? 'partial'
              : latestRun.status === 'error'
                ? 'failed'
                : 'success'
          : 'running'
        const statusWord =
          restoredStatus === 'running'
            ? t('running')
            : restoredStatus === 'partial'
              ? t('partiallyCompleted')
              : restoredStatus === 'failed'
                ? t('failed')
                : t('completed')

        if (latestRun.integration_account_id) {
          setAccountScope('selected')
          setSelectedAccountId(latestRun.integration_account_id)
        }
        setLastRunState({
          status: restoredStatus,
          summary:
            restoredStatus === 'running'
              ? emailImportSummary(t,
                  provider,
                  restoredType,
                  accountName,
                  restoredRange.label,
                  progress,
                  persistedItems
                )
              : progress.expectedTotal > 0
                ? t('restoredOutcome', { status: statusWord, product: productNoun(t, restoredType), account: accountName || t('selectedAccount'), range: restoredRange.label || t('selectedRange'), progress: progress.expectedTotal > 0 ? t('progress', { read: progress.fetched, total: progress.expectedTotal }) : t('newRecordsStored', { count: persistedItems }) })
                : t('restoredOutcome', { status: statusWord, product: productNoun(t, restoredType), account: accountName || t('selectedAccount'), range: restoredRange.label || t('selectedRange'), progress: progress.expectedTotal > 0 ? t('progress', { read: progress.fetched, total: progress.expectedTotal }) : t('newRecordsStored', { count: persistedItems }) }),
          runId: latestRun.id,
          startedAt: latestRun.started_at,
          finishedAt: latestRun.finished_at,
          diagnostics: {
            provider,
            type: restoredType,
            account_scope: latestRun.integration_account_id ? 'selected' : accountScope,
            selected_account_id: latestRun.integration_account_id || undefined,
            selected_account_label: latestRun.account_label || null,
            selected_account_email: latestRun.account_email || null,
            mailbox: accountName,
            backend_run_id: latestRun.id,
            backend_status: latestRun.status || restoredStatus,
            backend_started_at: latestRun.started_at,
            backend_finished_at: latestRun.finished_at,
            persisted_items: persistedItems,
            persisted_error_items: Number(latestRun.sync_item_error_count || 0),
            counters: latestRun.counters,
            expected_total: progress.expectedTotal,
            progress_percent: progress.percent,
            current_folder: progress.currentFolder,
            completed_folder_count: progress.completedFolders.length,
            range_mode: restoredRange.mode,
            range_label: restoredRange.label,
            months_back: restoredRange.mode === 'months' ? restoredRange.monthsBack : null,
            folder_mode:
              typeof restoredEmailPreferences?.folder_mode === 'string'
                ? restoredEmailPreferences.folder_mode
                : undefined,
            include_sent:
              typeof restoredEmailPreferences?.include_sent === 'boolean'
                ? restoredEmailPreferences.include_sent
                : undefined,
            include_excluded_folder_roles: Array.isArray(
              restoredEmailPreferences?.include_excluded_folder_roles
            )
              ? restoredEmailPreferences.include_excluded_folder_roles.map(String)
              : undefined,
            resume_mode:
              typeof restoredEmailPreferences?.resume_mode === 'string'
                ? restoredEmailPreferences.resume_mode
                : undefined,
            max_results: numberFromUnknown(restoredEmailPreferences?.max_results) || undefined,
          },
        })
      } catch {
        // Last-run restore is best-effort; status loading still drives the page controls.
      }
    }

    void restoreLatestRun()
    return () => {
      cancelled = true
    }
  }, [
    accountScope,
    calendarMonthsBack,
    calendarRangeMode,
    isConnected,
    lastRunState.status,
    mailMonthsBack,
    mailRangeMode,
    provider,
    selectedAccountId,
  ])

  useEffect(() => {
    const requestedProvider = searchParams.get('provider')
    if (
      requestedProvider === 'google' ||
      requestedProvider === 'microsoft' ||
      requestedProvider === 'imap'
    ) {
      setProvider(requestedProvider)
    }
    const requestedAccountId = searchParams.get('account_id')
    if (
      (requestedProvider === 'google' ||
        requestedProvider === 'microsoft' ||
        requestedProvider === 'imap') &&
      requestedAccountId
    ) {
      setAccountScope('selected')
      setSelectedAccountId(requestedAccountId)
    }
  }, [searchParams])

  const rows = useMemo(() => {
    if (provider === 'imap') {
      return [
        {
          key: 'email' as ImportType,
          title: t('mail'),
          icon: 'navigation.email' as IconName,
          description: t('importHistoricalIMAPMailIntoSARACommunicationHistory'),
          lastSync: status?.last_email_sync,
        },
      ]
    }
    return [
      {
        key: 'calendar' as ImportType,
        title: t('calendar'),
        icon: 'navigation.calendar' as IconName,
        description:
          provider === 'google'
            ? t('importGoogleCalendarEventsIntoSARACalendar')
            : t('importOutlookCalendarEventsIntoSARACalendar'),
        lastSync: status?.last_calendar_sync,
      },
      {
        key: 'contacts' as ImportType,
        title: t('contacts'),
        icon: 'navigation.contacts' as IconName,
        description:
          provider === 'google'
            ? t('importGoogleContactsIntoSARAContactsData')
            : t('importOutlookContactsIntoSARAContactsData'),
        lastSync: status?.last_contacts_sync,
      },
      {
        key: 'email' as ImportType,
        title: t('mail'),
        icon: 'navigation.email' as IconName,
        description:
          provider === 'google'
            ? t('importGmailInteractionsIntoSARACommunicationHistory')
            : t('importOutlookMailInteractionsIntoSARACommunicationHistory'),
        lastSync: status?.last_email_sync,
      },
    ]
  }, [provider, status, t])

  const loadProviderStatus = async (target: ImportProvider): Promise<IntegrationStatus> => {
    if (target === 'google') {
      return getGoogleStatus()
    }
    if (target === 'imap') {
      return getImapStatus()
    }
    return getMicrosoftStatus()
  }

  const refreshStatus = async (
    target: ImportProvider,
    showLoading: boolean = true
  ): Promise<IntegrationStatus | null> => {
    if (refreshInFlightRef.current[target]) {
      return refreshInFlightRef.current[target] || null
    }
    const requestPromise = (async () => {
      if (showLoading) {
        setLoading(true)
      }
      setError(null)
      try {
        const data = await loadProviderStatus(target)
        setStatuses((prev) => ({ ...prev, [target]: data }))
        if (data.sync_profile) {
          setProfiles((prev) => ({ ...prev, [target]: data.sync_profile || null }))
        } else {
          try {
            const profile = await getIntegrationSyncProfile(target)
            setProfiles((prev) => ({ ...prev, [target]: profile }))
          } catch {
            // Keep optimistic local defaults if profile fetch is unavailable.
          }
        }
        return data
      } catch (err) {
        setError(err instanceof Error ? err.message : t('loadStatusFailed', { provider: providerDisplayName(target) }))
        return null
      } finally {
        if (showLoading) {
          setLoading(false)
        }
      }
    })()

    refreshInFlightRef.current[target] = requestPromise
    try {
      return await requestPromise
    } finally {
      delete refreshInFlightRef.current[target]
    }
  }

  const refreshAllStatuses = async (showLoading: boolean = true): Promise<void> => {
    if (showLoading) {
      setLoading(true)
    }
    setError(null)
    try {
      const [google, microsoft] = await Promise.all([
        refreshStatus('google', false),
        refreshStatus('microsoft', false),
      ])
      const imap = await refreshStatus('imap', false)
      setStatuses({
        google,
        microsoft,
        imap,
      })
      void overviewQuery.refetch()
    } finally {
      if (showLoading) {
        setLoading(false)
      }
    }
  }

  useEffect(() => {
    if (fromOauth) return
    void refreshAllStatuses()
  }, [fromOauth])

  useEffect(() => {
    if (!fromOauth) return
    setProvider(oauthProvider)

    let attempts = 0
    const maxAttempts = 6
    let timer: number | undefined

    const clearOauthQueryParam = () => {
      const url = new URL(window.location.href)
      url.searchParams.delete('from_oauth')
      url.searchParams.delete('provider')
      window.history.replaceState({}, '', `${url.pathname}${url.search}`)
    }

    const poll = async () => {
      attempts += 1
      const latest = await refreshStatus(oauthProvider, attempts === 1)
      if (latest?.connected || attempts >= maxAttempts) {
        clearOauthQueryParam()
        void refreshAllStatuses(false)
        return
      }
      timer = window.setTimeout(() => void poll(), 1500)
    }

    void poll()

    return () => {
      if (timer) window.clearTimeout(timer)
    }
  }, [fromOauth, oauthProvider])

  useEffect(() => {
    if (provider !== 'imap') return
    if (accountScope === 'all') {
      setImapFolders([])
      setImapSelectedFolders([])
      return
    }
    const accountId =
      accountScope === 'selected' ? selectedAccountId : statuses.imap?.primary_account_id
    void loadImapFolders(accountId)
  }, [provider, accountScope, selectedAccountId, statuses.imap?.primary_account_id])

  useEffect(() => {
    if (accountScope !== 'selected' || selectedAccountId) return
    const firstAccount = statuses[provider]?.accounts?.[0]
    if (firstAccount?.id) {
      setSelectedAccountId(firstAccount.id)
    }
  }, [provider, accountScope, selectedAccountId, statuses])

  useEffect(() => {
    if (!selectedAccountId) return
    const accounts = statuses[provider]?.accounts
    if (!accounts || accounts.length === 0) return
    if (!accounts.some((account) => account.id === selectedAccountId)) {
      setSelectedAccountId(null)
    }
  }, [provider, selectedAccountId, statuses])

  useEffect(() => {
    const profile = profiles[provider]
    if (!profile) return

    if (selectedAccountId) {
      setAccountScope('selected')
    } else {
      setAccountScope(profile.default_account_scope)
    }
    setCalendarRangeMode(profile.calendar_preferences.range_mode)
    setCalendarMonthsBack(profile.calendar_preferences.months_back || 6)
    setMailRangeMode(profile.email_preferences.range_mode)
    setMailMonthsBack(profile.email_preferences.months_back || 6)
    setMailMaxResults(
      profile.email_preferences.range_mode === 'all'
        ? ALL_HISTORY_EMAIL_MAX_RESULTS
        : profile.email_preferences.max_results || DEFAULT_EMAIL_MAX_RESULTS
    )
    setImapFolderMode(profile.email_preferences.folder_mode || 'default')
    setImapIncludeSent(profile.email_preferences.include_sent !== false)
    setImapIncludedExcludedRoles(profile.email_preferences.include_excluded_folder_roles || [])
    setImapSelectedFolders(profile.email_preferences.selected_folder_source_ids || [])
    setMailDownloadAttachments(profile.email_preferences.download_attachments === true)
    setMailMaxAttachmentMb(
      Math.max(
        1,
        Math.min(
          MAX_EMAIL_ATTACHMENT_MB,
          Math.round(
            (profile.email_preferences.max_attachment_bytes ||
              DEFAULT_EMAIL_ATTACHMENT_MB * 1024 * 1024) /
              (1024 * 1024)
          )
        )
      )
    )
    if (provider === 'imap' && profile.email_preferences.range_mode === 'all') {
      setPreviewRequired(true)
    }
    setContactsLimitMode(profile.contacts_preferences.limit_mode)
    setContactsLimit(profile.contacts_preferences.limit || 500)
  }, [provider, profiles, selectedAccountId])

  const buildProfileSnapshot = (target: ImportProvider): Partial<IntegrationSyncProfile> => {
    const existing = profiles[target]
    const nextPeriodic = new Set<IntegrationSyncProfile['periodic_sync_products'][number]>(
      existing?.periodic_sync_products || ['calendar']
    )
    const calendarEnabled =
      statuses[target]?.calendar_sync_enabled ??
      existing?.periodic_sync_products.includes('calendar') ??
      true
    if (calendarEnabled) nextPeriodic.add('calendar')
    else nextPeriodic.delete('calendar')

    return {
      provider: target,
      default_account_scope: accountScope === 'selected' ? 'primary' : accountScope,
      initial_sync_products: [],
      periodic_sync_products: Array.from(nextPeriodic),
      calendar_preferences: {
        range_mode: calendarRangeMode,
        months_back: calendarRangeMode === 'months' ? calendarMonthsBack : null,
      },
      contacts_preferences: {
        limit_mode: contactsLimitMode,
        limit: contactsLimitMode === 'number' ? contactsLimit : null,
      },
      email_preferences: {
        range_mode: mailRangeMode,
        months_back: mailRangeMode === 'months' ? mailMonthsBack : null,
        max_results: effectiveMailMaxResults,
        folder_mode:
          target === 'imap'
            ? accountScope === 'all' && imapFolderMode === 'selected'
              ? 'default'
              : imapFolderMode
            : undefined,
        selected_folder_source_ids:
          target === 'imap' && accountScope !== 'all' ? imapSelectedFolders : undefined,
        include_sent: target === 'imap' ? imapIncludeSent : undefined,
        include_excluded_folder_roles: target === 'imap' ? imapIncludedExcludedRoles : undefined,
        resume_mode: target === 'google' || target === 'imap' ? 'continue' : undefined,
        download_attachments: mailDownloadAttachments,
        max_attachment_bytes: mailMaxAttachmentMb * 1024 * 1024,
        thread_refresh: target === 'google' ? ('defer' as const) : undefined,
      },
    }
  }

  const loadImapFolders = async (accountId?: string | null) => {
    if (!accountId) return
    const response = await fetch(`/api/integrations/imap/accounts/${accountId}/folders`, {
      headers: await getAuthHeaders(),
    })
    if (!response.ok) return
    const data = await response.json()
    setImapFolders(Array.isArray(data?.folders) ? data.folders : [])
  }

  const connectProvider = async () => {
    if (provider === 'imap') {
      window.location.href = '/settings/integrations'
      return
    }
    setError(null)
    try {
      const returnUrl = `${window.location.origin}/operations/imports?from_oauth=1&provider=${provider}`
      const profileSnapshot = buildProfileSnapshot(provider)
      const savedProfile = await updateIntegrationSyncProfile(provider, profileSnapshot)
      setProfiles((prev) => ({ ...prev, [provider]: savedProfile }))
      const connectIntent = await createIntegrationConnectIntent(provider, {
        redirect_url: returnUrl,
        profile: savedProfile,
      })
      const authUrl =
        provider === 'google'
          ? await initiateGoogleAuthWithIntent(returnUrl, connectIntent.connect_intent_id)
          : await initiateMicrosoftAuthWithIntent(returnUrl, connectIntent.connect_intent_id)
      window.location.href = authUrl
    } catch (err) {
      setError(err instanceof Error ? err.message : t('connectFailed', { provider: providerLabel }))
    }
  }

  /**
   * Contacts settings are saved to the sync profile as soon as they change, so the next import —
   * manual or periodic — uses them, including while another import is still running.
   */
  const persistContactsPreference = async (mode: ContactsLimitMode, limit: number) => {
    if (provider === 'imap') return
    try {
      const savedProfile = await updateIntegrationSyncProfile(provider, {
        contacts_preferences: {
          limit_mode: mode,
          limit: mode === 'number' ? limit : null,
        },
      })
      setProfiles((prev) => ({ ...prev, [provider]: savedProfile }))
      setContactsPreferenceNotice(
        (hasActiveBackendRun && activeRunType === 'contacts') || runningImport === 'contacts'
          ? t('savedTheImportThatIsRunningKeepsItsCurrent')
          : t('savedTheNextContactsImportUsesThisSetting')
      )
    } catch (err) {
      setContactsPreferenceNotice(null)
      setError(err instanceof Error ? err.message : t('failedToSaveTheContactsSetting'))
    }
  }

  const runImport = async (type: ImportType, resumeMode: 'continue' | 'restart' = 'continue') => {
    setRunningImport(type)
    setError(null)
    setResultMessage(null)
    const runId = `local-import-${Date.now()}`
    const startedAt = new Date().toISOString()
    try {
      if (
        provider === 'imap' &&
        type === 'email' &&
        (previewRequired || (mailRangeMode === 'all' && !previewResult))
      ) {
        throw new Error(t('previewTheIMAPImportBeforeRunningThisBackload'))
      }
      if (accountScope === 'selected' && !selectedAccountId) {
        throw new Error(
          t('chooseBeforeImport')
        )
      }

      const syncAccountScope = accountScope
      const selectedAccountPayload =
        accountScope === 'selected' && selectedAccountId
          ? { selected_account_id: selectedAccountId }
          : {}
      const safeImapFolderMode =
        accountScope === 'all' && imapFolderMode === 'selected' ? 'default' : imapFolderMode

      const syncOptions =
        type === 'calendar'
          ? {
              account_scope: syncAccountScope,
              ...selectedAccountPayload,
              calendar: {
                range_mode: calendarRangeMode,
                months_back: calendarRangeMode === 'months' ? calendarMonthsBack : null,
              },
            }
          : type === 'email'
            ? {
                account_scope: syncAccountScope,
                ...selectedAccountPayload,
                email: {
                  range_mode: mailRangeMode,
                  months_back: mailRangeMode === 'months' ? mailMonthsBack : null,
                  max_results: effectiveMailMaxResults,
                  folder_mode: provider === 'imap' ? safeImapFolderMode : undefined,
                  selected_folder_source_ids:
                    provider === 'imap' && accountScope !== 'all' ? imapSelectedFolders : undefined,
                  include_sent: provider === 'imap' ? imapIncludeSent : undefined,
                  include_excluded_folder_roles:
                    provider === 'imap' ? imapIncludedExcludedRoles : undefined,
                  resume_mode: resumeMode,
                  download_attachments: mailDownloadAttachments,
                  max_attachment_bytes: mailMaxAttachmentMb * 1024 * 1024,
                  thread_refresh: provider === 'google' ? ('defer' as const) : undefined,
                },
                background: true,
              }
            : {
                account_scope: syncAccountScope,
                ...selectedAccountPayload,
                contacts: {
                  limit_mode: contactsLimitMode,
                  limit: contactsLimitMode === 'number' ? contactsLimit : null,
                },
              }

      setLastRunState({
        status: 'running',
        summary: t('importRunningSummary', { provider: providerLabel, product: productNoun(t, type), account: selectedAccountName || t('selectedAccount') }),
        runId,
        startedAt,
        finishedAt: null,
        diagnostics: buildRunDiagnostics(type, {
          contacts_limit:
            type === 'contacts'
              ? contactsLimitMode === 'number'
                ? contactsLimit
                : 'all'
              : undefined,
        }),
      })

      const result = await syncIntegration(provider, type, syncOptions)
      if (!result.success) {
        throw new Error(result.message || t('importFailedProduct', { product: productNoun(t, type) }))
      }
      const title = productNoun(t, type)
      setResultMessage(((result.raw as any)?.status === 'running' ? t('backgroundQueued', { product: productNoun(t, type) }) : t('newRecordsStored', { count: result.synced_count ?? 0 })))
      if ((result.raw as any)?.status === 'running') {
        setLastRunState((previous) => ({
          ...previous,
          status: 'running',
          summary: ((result.raw as any)?.status === 'running' ? t('backgroundQueued', { product: productNoun(t, type) }) : t('newRecordsStored', { count: result.synced_count ?? 0 })),
          diagnostics: {
            ...(previous.diagnostics || {}),
            background: true,
            resume_mode: resumeMode,
          },
        }))
        await refreshStatus(provider, false)
        return
      }
      setLastRunState((previous) => ({
        status: 'success',
        summary: ((result.raw as any)?.status === 'running' ? t('backgroundQueued', { product: productNoun(t, type) }) : t('newRecordsStored', { count: result.synced_count ?? 0 })),
        runId:
          typeof previous.diagnostics?.backend_run_id === 'string'
            ? previous.diagnostics.backend_run_id
            : runId,
        startedAt,
        finishedAt: new Date().toISOString(),
        diagnostics: {
          ...buildRunDiagnostics(type),
          ...(previous.diagnostics || {}),
          synced_count: result.synced_count ?? 0,
          created_count: result.created_count ?? 0,
          updated_count: result.updated_count ?? 0,
          skipped_count: result.skipped_count ?? 0,
          errors: result.errors?.length ?? 0,
        },
      }))
      await refreshStatus(provider)
    } catch (err) {
      const message = err instanceof Error ? err.message : t('importFailedProduct', { product: productNoun(t, type) })
      setError(message)
      setLastRunState({
        status: 'failed',
        summary: message,
        runId,
        startedAt,
        finishedAt: new Date().toISOString(),
        diagnostics: buildRunDiagnostics(type),
      })
    } finally {
      setRunningImport(null)
    }
  }

  const stopGoogleImport = async () => {
    if (!canStopGoogleRun) return
    setStoppingImport(true)
    setError(null)
    try {
      const backendRunId =
        typeof lastRunState.diagnostics?.backend_run_id === 'string'
          ? lastRunState.diagnostics.backend_run_id
          : typeof lastRunState.runId === 'string' &&
              !lastRunState.runId.startsWith('local-import-')
            ? lastRunState.runId
            : null
      const result = await cancelIntegrationSync('google', {
        run_id: backendRunId,
        type: 'email',
        selected_account_id: activeRunSelectedAccountId,
      })
      setLastRunState((previous) => ({
        ...previous,
        summary:
          result.status === 'already_finished'
            ? t('googleImportAlreadyFinishedRefreshingStatus')
            : t('stoppingGoogleEmailImportTheCurrentBatchWillFinish'),
        runId: result.run_id || previous.runId,
        diagnostics: {
          ...(previous.diagnostics || {}),
          backend_run_id: result.run_id || previous.diagnostics?.backend_run_id,
          cancel_requested: true,
        },
      }))
      await refreshStatus('google', false)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('failedToStopGoogleImport'))
    } finally {
      setStoppingImport(false)
    }
  }

  const continueGoogleImport = async () => {
    const accountId = activeRunSelectedAccountId
    const downloadAttachments = provider === 'google'
      ? mailDownloadAttachments
      : profiles.google?.email_preferences.download_attachments === true
    const maxAttachmentMb = provider === 'google'
      ? mailMaxAttachmentMb
      : Math.round((profiles.google?.email_preferences.max_attachment_bytes ||
          DEFAULT_EMAIL_ATTACHMENT_MB * 1024 * 1024) / (1024 * 1024))
    const runId = `local-import-${Date.now()}`
    const startedAt = new Date().toISOString()
    const maxResults =
      numberFromUnknown(lastRunState.diagnostics?.max_results) || ALL_HISTORY_EMAIL_MAX_RESULTS
    const rangeMode =
      rangeModeFromUnknown(lastRunState.diagnostics?.range_mode) || mailRangeMode || 'all'
    const monthsBack =
      rangeMode === 'months'
        ? numberFromUnknown(lastRunState.diagnostics?.months_back) || mailMonthsBack
        : null
    const account = accountId
      ? statuses.google?.accounts?.find((item) => item.id === accountId) || null
      : null
    const accountName = account?.email || account?.label || lastRunMailbox || accountId || 'account'

    setRunningImport('email')
    setError(null)
    setResultMessage(null)

    try {
      if (!accountId) {
        throw new Error(t('cannotContinueThisGoogleImportBecauseTheAccountId'))
      }

      setProvider('google')
      setMailDownloadAttachments(downloadAttachments)
      setMailMaxAttachmentMb(maxAttachmentMb)
      setAccountScope('selected')
      setSelectedAccountId(accountId)
      setMailRangeMode(rangeMode)
      setMailMaxResults(rangeMode === 'all' ? ALL_HISTORY_EMAIL_MAX_RESULTS : maxResults)

      setLastRunState({
        status: 'running',
        summary: t('continueGoogle', { account: accountName }),
        runId,
        startedAt,
        finishedAt: null,
        diagnostics: {
          provider: 'google',
          type: 'email',
          account_scope: 'selected',
          selected_account_id: accountId,
          selected_account_label: account?.label || null,
          selected_account_email: account?.email || null,
          mailbox: accountName,
          range_mode: rangeMode,
          range_label: rangeLabel(t, rangeMode, monthsBack || 6),
          months_back: monthsBack,
          resume_mode: 'continue',
          max_results: rangeMode === 'all' ? ALL_HISTORY_EMAIL_MAX_RESULTS : maxResults,
          download_attachments: downloadAttachments,
          max_attachment_mb: maxAttachmentMb,
          continued_from_run_id: lastRunState.runId,
        },
      })

      const result = await syncIntegration('google', 'email', {
        account_scope: 'selected',
        selected_account_id: accountId,
        background: true,
        email: {
          range_mode: rangeMode,
          months_back: monthsBack,
          max_results: rangeMode === 'all' ? ALL_HISTORY_EMAIL_MAX_RESULTS : maxResults,
          resume_mode: 'continue',
          download_attachments: downloadAttachments,
          max_attachment_bytes: maxAttachmentMb * 1024 * 1024,
          thread_refresh: 'defer',
        },
      })
      if (!result.success) {
        throw new Error(result.message || t('failedToContinueGoogleImport'))
      }
      setResultMessage(t('backgroundQueued', { product: t('productMail') }))
      await refreshStatus('google', false)
    } catch (err) {
      const message = err instanceof Error ? err.message : t('failedToContinueGoogleImport')
      setError(message)
      setLastRunState({
        status: 'failed',
        summary: message,
        runId,
        startedAt,
        finishedAt: new Date().toISOString(),
        diagnostics: {
          provider: 'google',
          type: 'email',
          account_scope: 'selected',
          selected_account_id: accountId || undefined,
          mailbox: accountName,
          resume_mode: 'continue',
          continued_from_run_id: lastRunState.runId,
        },
      })
    } finally {
      setRunningImport(null)
    }
  }

  const continueImapImport = async () => {
    const accountId = activeRunSelectedAccountId
    const continuePayload = recordFromUnknown(lastRunState.diagnostics?.continue_payload)
    const originalRequest = recordFromUnknown(lastRunState.diagnostics?.request_profile)
    const savedEmail = recordFromUnknown(continuePayload?.email) || recordFromUnknown(originalRequest?.email_preferences) || {}
    const emailPreferences = resumeMailImportPreferences({ request_profile: { email_preferences: savedEmail } })
    const originalRange = rangeModeFromUnknown(savedEmail.range_mode) || mailRangeMode
    const originalMonths = numberFromUnknown(savedEmail.months_back) || mailMonthsBack
    const runId = `local-import-${Date.now()}`
    const startedAt = new Date().toISOString()
    const diagnosticRoles = Array.isArray(lastRunState.diagnostics?.include_excluded_folder_roles)
      ? lastRunState.diagnostics.include_excluded_folder_roles
          .map(String)
          .filter(
            (role): role is ImapExcludedFolderRole =>
              role === 'trash' || role === 'junk' || role === 'drafts'
          )
      : imapIncludedExcludedRoles
    const maxResults = numberFromUnknown(lastRunState.diagnostics?.max_results) || mailMaxResults
    const account = accountId
      ? statuses.imap?.accounts?.find((item) => item.id === accountId) || null
      : null
    const mailboxName = account?.email || account?.label || lastRunMailbox || accountId || t('mailbox')

    setRunningImport('email')
    setError(null)
    setResultMessage(null)

    try {
      if (!accountId) {
        throw new Error(t('cannotContinueThisIMAPImportBecauseTheMailboxId'))
      }

      setProvider('imap')
      setAccountScope('selected')
      setSelectedAccountId(accountId)
      if (rangeModeFromUnknown(savedEmail.range_mode)) setMailRangeMode(originalRange)
      if (typeof savedEmail.months_back === 'number') setMailMonthsBack(savedEmail.months_back)
      if (savedEmail.folder_mode === 'default' || savedEmail.folder_mode === 'selected' || savedEmail.folder_mode === 'all') setImapFolderMode(savedEmail.folder_mode)
      if (typeof savedEmail.include_sent === 'boolean') setImapIncludeSent(savedEmail.include_sent)
      setPreviewRequired(false)

      setLastRunState({
        status: 'running',
        summary: t('continueImap', { account: mailboxName }),
        runId,
        startedAt,
        finishedAt: null,
        diagnostics: {
          provider: 'imap',
          type: 'email',
          background: true,
          account_scope: 'selected',
          selected_account_id: accountId,
          selected_account_label: account?.label || null,
          selected_account_email: account?.email || null,
          mailbox: mailboxName,
          range_mode: originalRange,
          range_label: rangeLabel(t, originalRange, originalMonths),
          months_back: savedEmail.months_back ?? null,
          folder_mode: savedEmail.folder_mode,
          include_sent: savedEmail.include_sent,
          include_excluded_folder_roles: diagnosticRoles,
          resume_mode: 'continue',
          max_results: maxResults,
          download_attachments: mailDownloadAttachments,
          max_attachment_mb: mailMaxAttachmentMb,
          continued_from_run_id: lastRunState.runId,
        },
      })

      const result = await syncIntegration('imap', 'email', {
        account_scope: 'selected',
        selected_account_id: accountId,
        background: true,
        email: emailPreferences,
      })
      if (!result.success) {
        throw new Error(result.message || t('failedToContinueIMAPImport'))
      }

      setResultMessage(t('backgroundQueued', { product: t('productMail') }))
      if ((result.raw as any)?.status === 'running') {
        await refreshStatus('imap', false)
        return
      }

      setLastRunState((previous) => ({
        ...previous,
        status: 'success',
        summary: t('backgroundQueued', { product: t('productMail') }),
        finishedAt: new Date().toISOString(),
        diagnostics: {
          ...(previous.diagnostics || {}),
          synced_count: result.synced_count ?? 0,
          created_count: result.created_count ?? 0,
          updated_count: result.updated_count ?? 0,
          skipped_count: result.skipped_count ?? 0,
          errors: result.errors?.length ?? 0,
        },
      }))
      await refreshStatus('imap', false)
    } catch (err) {
      const message = err instanceof Error ? err.message : t('failedToContinueIMAPImport')
      setError(message)
      setLastRunState({
        status: 'failed',
        summary: message,
        runId,
        startedAt,
        finishedAt: new Date().toISOString(),
        diagnostics: {
          provider: 'imap',
          type: 'email',
          account_scope: 'selected',
          selected_account_id: accountId || undefined,
          mailbox: mailboxName,
          resume_mode: 'continue',
          continued_from_run_id: lastRunState.runId,
        },
      })
    } finally {
      setRunningImport(null)
    }
  }

  const previewImapImport = async () => {
    setRunningImport('email')
    setError(null)
    setPreviewResult(null)
    try {
      if (accountScope === 'selected' && !selectedAccountId) {
        throw new Error(t('chooseAnIMAPMailboxBeforePreviewing'))
      }
      const safeImapFolderMode =
        accountScope === 'all' && imapFolderMode === 'selected' ? 'default' : imapFolderMode
      const result = await syncIntegration('imap', 'email', {
        account_scope: accountScope,
        ...(accountScope === 'selected' && selectedAccountId
          ? { selected_account_id: selectedAccountId }
          : {}),
        dry_run: true,
        email: {
          range_mode: mailRangeMode,
          months_back: mailRangeMode === 'months' ? mailMonthsBack : null,
          max_results: effectiveMailMaxResults,
          folder_mode: safeImapFolderMode,
          selected_folder_source_ids: accountScope !== 'all' ? imapSelectedFolders : undefined,
          include_sent: imapIncludeSent,
          include_excluded_folder_roles: imapIncludedExcludedRoles,
          resume_mode: 'continue',
          download_attachments: mailDownloadAttachments,
          max_attachment_bytes: mailMaxAttachmentMb * 1024 * 1024,
        },
      } as any)
      setPreviewResult(result)
      setPreviewRequired(false)
      setResultMessage(t(mailDownloadAttachments ? 'previewWithAttachments' : 'previewFound', {
        count: result.synced_count ?? 0,
        files: (result.accounts || []).reduce((n: number, entry: any) => n + Number(entry?.email?.attachments?.downloadable || 0), 0),
        large: (result.accounts || []).reduce((n: number, entry: any) => n + Number(entry?.email?.attachments?.oversized || 0), 0),
      }))
    } catch (err) {
      setError(err instanceof Error ? err.message : t('failedToPreviewIMAPImport'))
    } finally {
      setRunningImport(null)
    }
  }

  const previewAccounts = useMemo(() => {
    const accounts = previewResult?.raw?.accounts || previewResult?.accounts || []
    if (!Array.isArray(accounts)) return []
    return accounts
      .map((item: any) => ({
        id: item?.account?.id || '',
        label: item?.account?.label || item?.account?.email || t('mailbox'),
        email: item?.account?.email || null,
        total: Number(item?.email?.total || 0),
        folders: Array.isArray(item?.email?.folders) ? item.email.folders.map((entry: any) => {
          const folder = recordFromUnknown(entry?.folder) || entry
          return { ...entry, ...folder, count: entry.count ?? null }
        }) : [],
        skipped: Number(item?.email?.skipped || 0),
        attachments: item?.email?.attachments || null,
      }))
      .filter((item) => item.id || item.folders.length > 0 || item.total > 0)
  }, [previewResult, t])

  const connectionTone: PrimitiveTone = reconnectRequired ? 'danger' : attentionRequired ? 'warning' : isConnected ? 'success' : 'neutral'
  const chooseProvider = (value: string) => {
    const item = value as ImportProvider
    setProvider(item)
    if (item === 'imap') void loadImapFolders(statuses.imap?.primary_account_id)
  }
  const monthsField = (name: string, value: number, onChange: (value: number) => void) => (
    <Field label={t('monthsUnit')}>
      <Input
        size="sm"
        type="number"
        min={1}
        max={120}
        value={value}
        onChange={(event) => onChange(Math.max(1, Number(event.target.value) || 1))}
        aria-label={name}
      />
    </Field>
  )
  const rangeOptions = [
    { value: 'months', label: t('recentHistory') },
    { value: 'all', label: t('allAvailableHistory') },
    { value: 'future', label: t('onlyUpcomingItems') },
  ]

  return (
    <OperationsPage
      title={t('importCenter')}
      description={t('reviewConnectedAccountsAndRunImportsWhenYouNeed')}
      actions={
        <Button asChild size="sm" variant="neutral" leadingIcon="navigation.activity">
          <Link href="/operations/processes">{t('viewAllProcessing')}</Link>
        </Button>
      }
    >
      {error ? (
        <StructuredErrorCard
          title={t('importActionFailed')}
          message={t('importActionFailed')}
          details={t('checkTheConnectionSelectedAccountAndImportRangeThen')}
          onRetry={() => void refreshAllStatuses()}
          retryLabel={t('refresh')}
        />
      ) : null}

      {error ? (
        <Disclosure framed title={t('showTechnicalDetails')}>
          <JsonBlock label={t('importActionFailed')} value={{ message: error }} maxHeight="sm" />
        </Disclosure>
      ) : null}

      {resultMessage ? <Alert density="compact" tone="info" icon="status.info" description={resultMessage} /> : null}

      <Card size="md">
        <div className={ops.stackLoose}>
          <MailArchiveImports />
          <div className={styles.accountHead}>
            <div className={cn(ops.stackLoose, styles.accountChoice)}>
              <div className={ops.row}>
                <SegmentedControl
                  size="sm"
                  semantics="group"
                  label={t('importFrom')}
                  value={provider}
                  options={(['google', 'microsoft', 'imap'] as ImportProvider[]).map((item) => ({
                    value: item,
                    label: providerDisplayName(item),
                  }))}
                  onValueChange={chooseProvider}
                  onReselect={chooseProvider}
                />
                <Badge size="xs" tone={connectionTone}>
                  {reconnectRequired
                    ? t('reconnectRequired')
                    : attentionRequired
                      ? t('needsReview')
                      : isConnected
                        ? t('connected')
                        : t('notConnected')}
                </Badge>
              </div>
            {isConnected ? (
              <div className={styles.fields}>
                <SelectField
                  label={t('importFrom')}
                  value={accountScope}
                  onValueChange={(value) => {
                    const nextScope = value as 'primary' | 'selected' | 'all'
                    setAccountScope(nextScope)
                    if (nextScope !== 'selected') setSelectedAccountId(null)
                    setPreviewRequired(provider === 'imap')
                    if (provider === 'imap' && nextScope === 'all') {
                      setImapSelectedFolders([])
                      if (imapFolderMode === 'selected') setImapFolderMode('default')
                    }
                  }}
                  options={[
                    { value: 'primary', label: provider === 'imap' ? t('primaryMailbox') : t('primaryAccount') },
                    { value: 'selected', label: provider === 'imap' ? t('specificMailbox') : t('specificAccount') },
                    { value: 'all', label: provider === 'imap' ? t('allIMAPMailboxes') : t('allConnectedAccounts') },
                  ]}
                />
                {accountScope === 'selected' ? (
                  <SelectField
                    label={t('account')}
                    value={selectedAccountId || ''}
                    onValueChange={(value) => {
                      if (!value) return
                      setSelectedAccountId(value)
                      if (provider === 'imap') {
                        setPreviewRequired(true)
                        void loadImapFolders(value)
                      }
                    }}
                    options={[
                      ...(selectedAccountId
                        ? []
                        : [{ value: '', label: provider === 'imap' ? t('chooseMailbox') : t('chooseAccount') }]),
                      ...(statuses[provider]?.accounts || []).map((account) => ({
                        value: account.id,
                        label: account.email || account.label || t('account'),
                      })),
                    ]}
                  />
                ) : null}
                {currentAccountName ? (
                  <span className={styles.accountBadge}>
                    <Badge icon={false}>{currentAccountName}</Badge>
                  </span>
                ) : null}
              </div>
            ) : null}
            </div>
            <div className={ops.row}>
              <Button
                variant="neutral"
                size="sm"
                leadingIcon="action.refresh"
                onClick={() => void refreshAllStatuses()}
                disabled={loading || overviewQuery.isFetching}
              >
                {t('refresh')}
              </Button>
              {provider === 'imap' ? (
                <Button
                  size="sm"
                  onClick={() => {
                    window.location.href = '/settings/integrations'
                  }}
                  disabled={loading}
                >
                  {t('manageAccounts')}
                </Button>
              ) : (
                <Button size="sm" onClick={connectProvider} disabled={loading}>
                  {isConnected ? t('reconnectProvider', { provider: providerLabel }) : t('connectProvider', { provider: providerLabel })}
                </Button>
              )}
            </div>
          </div>

          {loading && !status ? (
            <div className={styles.fields}>
              <Skeleton size="lg" />
              <Skeleton size="lg" />
              <Skeleton size="lg" />
            </div>
          ) : null}

          {fromOauth && !loading && !isConnected ? <p className={ops.meta}>{t('checkingOAuthResult')}</p> : null}

          {isConnected && credentialHealth?.state !== 'healthy' && credentialHealth?.message ? (
            <Alert
              tone={reconnectRequired ? 'danger' : 'warning'}
              icon={reconnectRequired ? 'status.danger' : 'status.warning'}
              title={reconnectRequired ? t('reconnectBeforeImporting') : t('reviewBeforeImporting')}
              description={credentialHealth.message}
            />
          ) : null}
        </div>
      </Card>

      <PanelCard
        size="lg"
        title={accountHealth.title}
        description={accountHealth.description}
        actions={
          <>
            <Badge size="xs" tone={badgeTone(accountHealth.tone)}>
              {accountHealth.badge}
            </Badge>
            {canStopGoogleRun ? (
              <Button size="sm" variant="danger" leadingIcon="action.stop" onClick={() => void stopGoogleImport()} loading={stoppingImport}>
                {t('stop')}
              </Button>
            ) : null}
            {canContinueImapRun || canContinueGoogleRun ? (
              <Button
                size="sm"
                onClick={() => void (canContinueGoogleRun ? continueGoogleImport() : continueImapImport())}
                disabled={runningImport === 'email'}
                leadingIcon={runningImport === 'email' ? 'status.running' : undefined}
              >
                {runningImport === 'email' ? t('continuing') : t('continue')}
              </Button>
            ) : null}
          </>
        }
      >
        {overviewQuery.isLoading && !importOverview ? (
          <MetricGrid columns={3}>
            <Skeleton size="lg" />
            <Skeleton size="lg" />
            <Skeleton size="lg" />
          </MetricGrid>
        ) : (
          <MetricGrid columns={3}>
            <StatTile
              label={t('messagesInSARA')}
              value={currentAccountSummary ? formatNumber(t, currentAccountSummary.email_messages) : t('unavailableCount')}
            />
            <StatTile
              label={t('attachments')}
              value={currentAccountSummary ? formatNumber(t, currentAccountSummary.email_attachments) : t('unavailableCount')}
              hint={
                currentHistoryImport?.request_profile?.email_preferences?.download_attachments === false &&
                (currentAccountSummary?.email_attachments || 0) > 0
                  ? t('attachmentDetailsOnly')
                  : undefined
              }
            />
            <StatTile
              className="col-span-2 md:col-span-1"
              label={t('lastMailImport')}
              value={formatLastSync(t, currentHistoryImport?.finished_at || undefined, timeZone)}
            />
          </MetricGrid>
        )}

        <MailReadinessPhases phases={readinessPhases} />

        {(productStatusSource?.downstream_stale || 0) > 0 ? (
          <Alert tone="warning" role="status" icon="status.warning">
            <div className={ops.stack}>
              <span>{t('someImportedMailIsStuckInDownstreamPreparationOpen', { count: productStatusSource?.downstream_stale || 0 })}</span>
              <div>
                <Button asChild size="sm" variant="secondary">
                  <Link href="/operations/processes">{t('reviewProcessing')}</Link>
                </Button>
              </div>
            </div>
          </Alert>
        ) : null}

        {provider === 'imap' && accountScope === 'all' ? (
          <ul className={ops.rows}>
            {(status?.accounts || []).map((account) => (
              <li key={account.id}>
                <p className={ops.strong}>{account.email || account.label}</p>
                <p className={ops.meta}>{account.mail_import ? formatMailImportProgress(account.mail_import, mailT) : t('never')}</p>
              </li>
            ))}
          </ul>
        ) : null}

        {showEmailProgress || currentHistoryText ? (
          <div className={ops.stack}>
            <Progress
              value={lastRunStep.progressValue}
              label={<span data-mail-import-progress={currentHistoryImport?.id}>{currentHistoryText || lastRunStep.primary}</span>}
              statusText={lastRunStep.status}
            />
            {lastRunState.status === 'partial' || lastRunState.status === 'failed' ? (
              <p className={ops.text}>{t('continueSkipsMessagesAlreadyInSARAAndRetriesUnfinished')}</p>
            ) : null}
          </div>
        ) : null}

        <Disclosure title={t('showTechnicalDetails')} openTitle={t('hideTechnicalDetails')}>
          <div className={ops.stack}>
            {lastRunState.runId ? <div className={ops.meta}>{t('runID')}{' '}{lastRunState.runId}</div> : null}
            {lastRunState.startedAt ? (
              <div className={ops.meta}>{t('started')}{' '}{formatDisplayStamp(null, lastRunState.startedAt, undefined, { style: STAMP.full })}</div>
            ) : null}
            {lastRunState.finishedAt ? (
              <div className={ops.meta}>{t('finished')}{' '}{formatDisplayStamp(null, lastRunState.finishedAt, undefined, { style: STAMP.full })}</div>
            ) : null}
            {lastRunState.diagnostics ? (
              <JsonBlock label={t('showTechnicalDetails')} value={lastRunState.diagnostics} />
            ) : (
              <div className={ops.meta}>{t('noRunDiagnosticsLoaded')}</div>
            )}
          </div>
        </Disclosure>
      </PanelCard>

      <section className={ops.stack}>
        <div>
          <h2 className={ops.strong}>{t('importJobs')}</h2>
          <p className={ops.text}>{t('runOneJobAtATimeUseConfigureOnly')}</p>
        </div>

        {rows.map((row) => {
          const isRunning = runningImport === row.key
          const isThisBackendRun =
            hasActiveBackendRun && activeRunProvider === provider && activeRunType === row.key
          // Only an import of THIS product blocks its Import button. Settings stay editable at all
          // times: they are saved for the next run, and a running import keeps its own settings.
          const thisProductRunning = isRunning || isThisBackendRun
          const isConfigOpen = expandedImportConfig === row.key
          const rangeSummary =
            row.key === 'calendar'
              ? rangeLabel(t, calendarRangeMode, calendarMonthsBack)
              : row.key === 'email'
                ? t(mailDownloadAttachments ? 'withAttachments' : 'withoutAttachments', { range: rangeLabel(t, mailRangeMode, mailMonthsBack) })
                : contactsLimitMode === 'all'
                  ? t('allAvailableContacts')
                  : t('upToContacts', { count: contactsLimit })
          const importDisabled =
            !isConnected ||
            thisProductRunning ||
            (provider === 'imap' &&
              row.key === 'email' &&
              (previewRequired || (mailRangeMode === 'all' && !previewResult)))
          return (
            <Card key={row.key} size="md">
              <div className={ops.stackLoose}>
                <div className={styles.job}>
                  <div className={cn(ops.lineTop, styles.jobText)}>
                    <span className={styles.jobIcon}>
                      <SaraIcon name={row.icon} size="md" decorative />
                    </span>
                    <div className={ops.stackTight}>
                      <div className={ops.row}>
                        <h3 className={ops.strong}>{row.title}</h3>
                        <Badge size="xs" icon={false}>{providerLabel}</Badge>
                      </div>
                      <p className={ops.text}>{row.description}</p>
                      <p className={cn(ops.meta, styles.jobMeta)}>
                        <span>{t('lastImport')}{' '}{formatLastSync(t, row.key === 'email' && currentHistoryImport?.finished_at ? currentHistoryImport.finished_at : row.lastSync, timeZone)}</span>
                        <span>{rangeSummary}</span>
                      </p>
                    </div>
                  </div>
                  <div className={ops.row}>
                    <Button
                      variant="neutral"
                      size="sm"
                      leadingIcon="action.display"
                      aria-expanded={isConfigOpen}
                      onClick={() => setExpandedImportConfig((current) => (current === row.key ? null : row.key))}
                    >
                      {t('configure')}
                    </Button>
                    <Button
                      size="sm"
                      leadingIcon={thisProductRunning ? 'status.running' : 'action.refresh'}
                      onClick={() => runImport(row.key)}
                      disabled={importDisabled}
                    >
                      {thisProductRunning ? t('importing') : productActionLabel(t, row.key)}
                    </Button>
                  </div>
                </div>

                {isConfigOpen ? (
                  <div className={cn(ops.stackLoose, styles.config)}>
                    {row.key === 'calendar' && (
                      <div className={styles.fields}>
                        <SelectField
                          label={t('howMuchHistoryShouldBeImported')}
                          value={calendarRangeMode}
                          onValueChange={(value) => setCalendarRangeMode(value as TimeRangeMode)}
                          options={rangeOptions}
                        />
                        {calendarRangeMode === 'months'
                          ? monthsField(t('calendarMonthsBack'), calendarMonthsBack, setCalendarMonthsBack)
                          : null}
                      </div>
                    )}
                    {row.key === 'email' && (
                      <>
                        <div className={styles.fields}>
                          <SelectField
                            label={t('howMuchHistoryShouldBeImported')}
                            value={mailRangeMode}
                            onValueChange={(value) => {
                              const nextRange = value as TimeRangeMode
                              setMailRangeMode(nextRange)
                              if (nextRange === 'all') {
                                setMailMaxResults(ALL_HISTORY_EMAIL_MAX_RESULTS)
                              }
                              if (provider === 'imap') {
                                setPreviewRequired(true)
                                if (nextRange === 'all') {
                                  setImapFolderMode('all')
                                }
                              }
                            }}
                            options={rangeOptions}
                          />
                          {mailRangeMode === 'months'
                            ? monthsField(t('mailMonthsBack'), mailMonthsBack, (value) => {
                                setMailMonthsBack(value)
                                if (provider === 'imap') setPreviewRequired(true)
                              })
                            : null}
                          {mailRangeMode === 'all' ? null : (
                            <Field label={t('safetyLimitForThisRun')}>
                              <Input
                                size="sm"
                                type="number"
                                min={1}
                                max={100000}
                                value={mailMaxResults}
                                onChange={(event) => {
                                  setMailMaxResults(
                                    Math.max(
                                      1,
                                      Math.min(
                                        ALL_HISTORY_EMAIL_MAX_RESULTS,
                                        Number(event.target.value) || DEFAULT_EMAIL_MAX_RESULTS
                                      )
                                    )
                                  )
                                  if (provider === 'imap') setPreviewRequired(true)
                                }}
                                aria-label={t('maximumMailResults')}
                              />
                            </Field>
                          )}
                        </div>
                        {mailRangeMode === 'all' ? (
                          <p className={ops.meta}>{t('allAvailableHistoryHasNoHiddenMessageCapContinue')}</p>
                        ) : null}
                        {provider === 'imap' ? (
                          <>
                            <div className={styles.fields}>
                              <SelectField
                                label={t('folders')}
                                value={accountScope === 'all' && imapFolderMode === 'selected' ? 'default' : imapFolderMode}
                                onValueChange={(value) => {
                                  setImapFolderMode(value as 'default' | 'selected' | 'all')
                                  setPreviewRequired(true)
                                }}
                                options={[
                                  { value: 'default', label: t('inboxSent') },
                                  { value: 'all', label: t('allSafeFolders') },
                                  ...(accountScope !== 'all' ? [{ value: 'selected', label: t('selectedFolders') }] : []),
                                ]}
                              />
                            </div>
                            <div className={styles.switchRow}>
                              <span className={ops.strong}>{t('includeSent')}</span>
                              <Switch
                                aria-label={t('includeSent')}
                                checked={imapIncludeSent}
                                onCheckedChange={(checked) => {
                                  setImapIncludeSent(checked)
                                  setPreviewRequired(true)
                                }}
                              />
                            </div>
                            {imapFolderMode === 'all' ? (
                              <div className={ops.stack}>
                                <div>
                                  <p className={ops.strong}>{t('excludedFolders')}</p>
                                  <p className={ops.meta}>{t('allSafeFoldersSkipsTrashJunkAndDraftsUnless')}</p>
                                </div>
                                <div className={styles.fields}>
                                  {IMAP_EXCLUDED_FOLDER_ROLE_OPTIONS.map((option) => (
                                    <CheckRow
                                      key={option.value}
                                      framed
                                      checked={imapIncludedExcludedRoles.includes(option.value)}
                                      onChange={(checked) => {
                                        setPreviewRequired(true)
                                        setImapIncludedExcludedRoles((previous) =>
                                          checked
                                            ? Array.from(new Set([...previous, option.value]))
                                            : previous.filter((role) => role !== option.value)
                                        )
                                      }}
                                    >
                                      {t(`folderRoles.${option.value}`)}
                                    </CheckRow>
                                  ))}
                                </div>
                              </div>
                            ) : null}
                          </>
                        ) : null}
                        <AttachmentSettings
                          t={t}
                          enabled={mailDownloadAttachments}
                          onEnabledChange={(checked) => {
                            setMailDownloadAttachments(checked)
                            if (provider === 'imap') setPreviewRequired(true)
                          }}
                          maxMb={mailMaxAttachmentMb}
                          onMaxMbChange={(value) => {
                            setMailMaxAttachmentMb(value)
                            if (provider === 'imap') setPreviewRequired(true)
                          }}
                          sizeName={provider === 'imap' ? t('maximumIMAPAttachmentSizeInMB') : t('maximumAttachmentSizeMB')}
                        />
                            {provider === 'imap' && imapFolderMode === 'selected' && accountScope !== 'all' ? (
                              <Card size="sm" className={styles.folderList}>
                                {imapFolders
                                  .filter((folder) => folder.selectable !== false)
                                  .map((folder) => (
                                    <CheckRow
                                      key={folder.source_id}
                                      checked={imapSelectedFolders.includes(folder.source_id)}
                                      onChange={(checked) => {
                                        setPreviewRequired(true)
                                        setImapSelectedFolders((prev) =>
                                          checked
                                            ? Array.from(new Set([...prev, folder.source_id]))
                                            : prev.filter((id) => id !== folder.source_id)
                                        )
                                      }}
                                    >
                                      {folder.name}
                                      {folder.role ? ` (${t(`folderRoles.${folder.role}`)})` : ''}
                                    </CheckRow>
                                  ))}
                                {imapFolders.length === 0 ? (
                                  <p className={ops.meta}>{t('noFoldersDiscoveredYetRefreshFromIntegrations')}</p>
                                ) : null}
                              </Card>
                            ) : null}
                        {provider === 'imap' ? (
                          <div className={ops.stack}>
                            <div>
                              <Button size="sm" variant="secondary" onClick={() => void previewImapImport()} disabled={!isConnected}>
                                {t('previewIMAPImport')}
                              </Button>
                            </div>
                            {previewResult ? <p className={ops.meta}>{previewResult.message}</p> : null}
                            {previewResult && previewAccounts.length > 0 ? (
                              <Card size="sm">
                                <div className={ops.stackLoose}>
                                  {previewAccounts.map((account) => (
                                    <div key={account.id || account.label} className={ops.stackTight}>
                                      <div className={cn(ops.lineCenter, styles.countRow)}>
                                        <span className={cn(ops.strong, ops.truncate)}>{account.email || account.label}</span>
                                        <span className={cn(ops.text, ops.nowrap)}>{account.total} {t('messages')}</span>
                                      </div>
                                      {account.folders.map((folder: any) => (
                                        <div
                                          key={`${account.id}-${folder.path || folder.name}`}
                                          className={cn(ops.lineTop, styles.countRow)}
                                        >
                                          <span className={cn(ops.meta, ops.truncate)}>{folder.path || folder.name || t('folder')}</span>
                                          <span className={cn(ops.meta, styles.count)}>
                                            {typeof folder.count === 'number' ? t('selectedWindow', { count: folder.count }) : t('unavailableCount')}
                                            {typeof folder.messages === 'number' ? <span className={styles.countNote}>{t('mailboxSnapshot', { count: folder.messages })}</span> : null}
                                          </span>
                                        </div>
                                      ))}
                                    </div>
                                  ))}
                                </div>
                              </Card>
                            ) : null}
                            {mailDownloadAttachments ? <p className={ops.meta}>{t('attachmentPreviewScope', { count: effectiveMailMaxResults })}</p> : null}
                            {mailRangeMode === 'all' ? (
                              <Alert tone="warning" role="note" density="compact" icon="status.warning" description={t('allHistoryRequiresAFreshPreviewBeforeImport')} />
                            ) : null}
                          </div>
                        ) : null}
                      </>
                    )}
                    {row.key === 'contacts' && (
                      <>
                        <div className={styles.fields}>
                          <SelectField
                            label={t('howManyContactsShouldBeImported')}
                            value={contactsLimitMode}
                            onValueChange={(value) => {
                              setContactsLimitMode(value as ContactsLimitMode)
                              void persistContactsPreference(value as ContactsLimitMode, contactsLimit)
                            }}
                            options={[
                              { value: 'number', label: t('upToThisNumber') },
                              { value: 'all', label: t('allAvailableContacts') },
                            ]}
                          />
                          {contactsLimitMode === 'number' && (
                            <Field label={t('contactsLimit')}>
                              <Input
                                size="sm"
                                type="number"
                                min={1}
                                max={100000}
                                value={contactsLimit}
                                onChange={(event) => setContactsLimit(Math.max(1, Number(event.target.value) || 1))}
                                onBlur={() => void persistContactsPreference('number', contactsLimit)}
                                aria-label={t('contactsLimit')}
                              />
                            </Field>
                          )}
                        </div>
                        {thisProductRunning ? <p className={ops.meta}>{t('aContactsImportIsRunningChangesHereAreSaved')}</p> : null}
                        {contactsPreferenceNotice ? <p className={ops.meta} role="status">{contactsPreferenceNotice}</p> : null}
                      </>
                    )}
                  </div>
                ) : null}
              </div>
            </Card>
          )
        })}
      </section>

      <Alert tone="neutral" density="compact" icon="status.info">
        {t('historicalImportsAreExplicitConnectingAnIMAPAccountIn')}
      </Alert>
    </OperationsPage>
  )
}
