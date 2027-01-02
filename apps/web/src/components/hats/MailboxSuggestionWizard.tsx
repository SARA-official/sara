'use client'

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'

import { initiateMicrosoftAuth, syncIntegration } from '@/lib/api/integrations'
import { DataScopeBadgeRow } from '@/components/ux/DataScopeBadgeRow'
import { RunStatusPanel } from '@/components/ux/RunStatusPanel'
import {
  applyMailboxSuggestionCandidate,
  analyzeMailboxHatSuggestions,
  getMailboxSuggestionPreflight,
  getMailboxSuggestionRun,
  listMailboxSuggestionCandidates,
  listSuggestionMappingHats,
  listMailboxSuggestionRuns,
  rejectMailboxSuggestionCandidate,
  type AccountScope,
  type AiMode,
  type HatSuggestionCandidate,
  type HatSuggestionPreflight,
  type HatSuggestionRun,
  type SuggestionMappingHatOption,
  type ProviderScope,
  type SignalMode,
  type SuggestionWindow,
} from '@/lib/api/hat-suggestions'
import { CommunicationIntelligencePanel } from './CommunicationIntelligencePanel'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  Field,
  Input,
  Label,
  PanelCard,
  Progress,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StateNotice,
  useToast,
  SectionHeading,
} from '@/design-system'
import { cn } from '@/lib/utils'
import styles from './hats.module.css'
import { SuggestionCandidateCard } from './SuggestionCandidateCard'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

function toSafeNumber(value: unknown): number {
  return Number.isFinite(Number(value)) ? Number(value) : 0
}

function formatTs(value: string | null): string {
  if (!value) return 'n/a'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'n/a'
  return formatDisplayStamp(null, date, undefined, { style: STAMP.full })
}

function formatDurationSeconds(seconds: number | null): string {
  if (!seconds || !Number.isFinite(seconds) || seconds < 1) return '0s'
  const total = Math.max(1, Math.round(seconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${secs}s`
  return `${secs}s`
}

function stageLabel(runDiagnostics: Record<string, unknown> | null): string | null {
  if (runDiagnostics && typeof runDiagnostics.stage_label === 'string') {
    return runDiagnostics.stage_label
  }
  const stage =
    runDiagnostics && typeof runDiagnostics.stage === 'string' ? runDiagnostics.stage : null
  if (!stage) return null
  if (stage === 'initializing') return 'Preparing analysis'
  if (stage === 'resolving_accounts') return 'Checking connected mailbox accounts'
  if (stage === 'loading_messages') return 'Loading imported messages'
  if (stage === 'bundling') return 'Grouping emails into conversations'
  if (stage === 'scoring_bundles') return 'Scoring conversations'
  if (stage === 'adjudicating_suspicious_bundles') return 'Reviewing borderline conversations'
  if (stage === 'persisting_bundles') return 'Saving retained bundles'
  if (stage === 'clustering') return 'Finding communication communities'
  if (stage === 'ai_refinement') return 'Refining hat names and ownership'
  if (stage === 'persisting_candidates') return 'Saving hat suggestions'
  if (stage === 'completed') return 'Finished'
  if (stage === 'failed') return 'Failed'
  return stage
}

function describeNoResult(runDiagnostics: Record<string, unknown> | null): string {
  const error =
    runDiagnostics && typeof runDiagnostics.error === 'string' ? runDiagnostics.error : null
  if (error) return `Run failed: ${error}`

  const emptyReason =
    runDiagnostics && typeof runDiagnostics.empty_reason === 'string'
      ? runDiagnostics.empty_reason
      : null
  if (emptyReason === 'no_messages_in_scope') {
    return 'No imported messages were found in the selected provider/window scope.'
  }
  if (emptyReason === 'no_outbound_messages_in_scope') {
    return 'No outbound messages were found for the selected scope.'
  }
  if (emptyReason === 'no_clusters_above_threshold') {
    return 'Messages were scanned, but no strong clusters were detected.'
  }

  const scanned = toSafeNumber(runDiagnostics?.messages_scanned)
  if (scanned === 0) {
    return 'No messages were scanned for this run. Check integrations and import status.'
  }
  return 'No candidates were generated for this run.'
}

function extractAiDiagnostics(runDiagnostics: Record<string, unknown> | null): {
  model: string | null
  providerName: string | null
  tokensUsed: number | null
  configuredBudget: number | null
  tokensRemaining: number | null
  enriched: number | null
  stageBreakdown: Array<Record<string, unknown>>
} {
  const tokenUsage =
    runDiagnostics && runDiagnostics.token_usage && typeof runDiagnostics.token_usage === 'object'
      ? (runDiagnostics.token_usage as Record<string, unknown>)
      : runDiagnostics && runDiagnostics.budget && typeof runDiagnostics.budget === 'object'
        ? (runDiagnostics.budget as Record<string, unknown>)
        : null
  const ai =
    runDiagnostics && runDiagnostics.ai && typeof runDiagnostics.ai === 'object'
      ? (runDiagnostics.ai as Record<string, unknown>)
      : null
  if (!tokenUsage) {
    return {
      model: ai && typeof ai.model === 'string' ? ai.model : null,
      providerName: ai && typeof ai.provider_name === 'string' ? ai.provider_name : null,
      tokensUsed: null,
      configuredBudget: null,
      tokensRemaining: null,
      enriched:
        ai && Number.isFinite(Number(ai.adjudicated_candidates))
          ? Number(ai.adjudicated_candidates)
          : null,
      stageBreakdown: [],
    }
  }
  return {
    model:
      typeof tokenUsage.model === 'string'
        ? tokenUsage.model
        : ai && typeof ai.model === 'string'
          ? ai.model
          : null,
    providerName:
      typeof tokenUsage.provider_name === 'string'
        ? tokenUsage.provider_name
        : ai && typeof ai.provider_name === 'string'
          ? ai.provider_name
          : null,
    tokensUsed: Number.isFinite(Number(tokenUsage.used_total))
      ? Number(tokenUsage.used_total)
      : null,
    configuredBudget: Number.isFinite(Number(tokenUsage.configured_budget))
      ? Number(tokenUsage.configured_budget)
      : null,
    tokensRemaining: Number.isFinite(Number(tokenUsage.remaining))
      ? Number(tokenUsage.remaining)
      : null,
    enriched:
      ai && Number.isFinite(Number(ai.enriched_candidates))
        ? Number(ai.enriched_candidates)
        : ai && Number.isFinite(Number(ai.owner_enriched_candidates))
          ? Number(ai.owner_enriched_candidates)
          : ai && Number.isFinite(Number(ai.adjudicated_candidates))
            ? Number(ai.adjudicated_candidates)
            : null,
    stageBreakdown: Array.isArray(tokenUsage.stage_breakdown)
      ? (tokenUsage.stage_breakdown as Array<Record<string, unknown>>)
      : [],
  }
}

type CandidateApplyPayload = {
  target_mode: 'existing' | 'new' | 'private'
  existing_hat_id?: string | null
  new_hat_payload?: {
    name?: string | null
    description?: string | null
    icon?: string | null
    color?: string | null
  } | null
}

type ProviderSyncState = {
  provider: 'google' | 'microsoft'
  status: 'idle' | 'queued' | 'running' | 'success' | 'partial' | 'failed'
  processed: number
  expected: number
  summary: string
  error: string | null
}

function syncCapForWindow(windowValue: SuggestionWindow): number {
  if (windowValue === '6m') return 5000
  if (windowValue === '1y') return 15000
  if (windowValue === '2y') return 30000
  return 50000
}

function describePreflightAccountIssue(
  account: HatSuggestionPreflight['accounts'][number]
): { summary: string; details: string; raw: string | null; isMicrosoftFixable: boolean } | null {
  const raw =
    typeof account.sync_error === 'string' && account.sync_error.trim().length > 0
      ? account.sync_error.trim()
      : null
  const lowered = (raw || '').toLowerCase()

  if (raw && lowered.includes('change tracking is not supported')) {
    return {
      summary: 'Microsoft mail sync failed. No Microsoft emails are available for suggestions.',
      details: 'Reconnect Microsoft, run Microsoft email sync, then refresh preflight.',
      raw,
      isMicrosoftFixable: true,
    }
  }

  if (raw && lowered.includes('token is expired')) {
    return {
      summary: 'Microsoft token expired.',
      details:
        'Reconnect Microsoft to refresh tokens, then run Microsoft email sync and refresh preflight.',
      raw,
      isMicrosoftFixable: true,
    }
  }

  if (raw) {
    return {
      summary: 'Mailbox sync reported an error.',
      details:
        'Open integrations, reconnect the provider if needed, then run sync and refresh preflight.',
      raw,
      isMicrosoftFixable: account.provider === 'microsoft',
    }
  }

  if (account.messages_eligible === 0 && account.sync_status === 'success') {
    return {
      summary: 'No imported messages in selected scope.',
      details: 'Try a wider window or run a new sync import for this provider.',
      raw: null,
      isMicrosoftFixable: account.provider === 'microsoft',
    }
  }

  if (account.messages_eligible === 0 && account.sync_status === 'unknown') {
    return {
      summary: 'No sync run recorded yet for this account.',
      details: 'Run sync once, then refresh preflight.',
      raw: null,
      isMicrosoftFixable: account.provider === 'microsoft',
    }
  }

  return null
}

/** Colour of a run state; the badge always names the state as well. */
function runTone(status: string): 'success' | 'warning' | 'danger' | 'info' | 'neutral' {
  if (status === 'success') return 'success'
  if (status === 'partial') return 'warning'
  if (status === 'failed') return 'danger'
  if (status === 'running' || status === 'queued') return 'info'
  return 'neutral'
}

export function MailboxSuggestionWizard() {
  const { toast } = useToast()

  const [windowValue, setWindowValue] = useState<SuggestionWindow>('6m')
  const [accountScope, setAccountScope] = useState<AccountScope>('primary')
  const [providerScope, setProviderScope] = useState<ProviderScope>('both')
  const [signalMode, setSignalMode] = useState<SignalMode>('sent_inbound')
  const [aiMode, setAiMode] = useState<AiMode>('hybrid')
  const [tokenBudget, setTokenBudget] = useState(12000)

  const [isAnalyzing, setIsAnalyzing] = useState(false)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [isPreflightLoading, setIsPreflightLoading] = useState(false)
  const [isHistoryLoading, setIsHistoryLoading] = useState(false)
  const [isRunningMicrosoftSync, setIsRunningMicrosoftSync] = useState(false)
  const [isReconnectingMicrosoft, setIsReconnectingMicrosoft] = useState(false)
  const [isRunningMailboxSync, setIsRunningMailboxSync] = useState(false)
  const [syncRunStatus, setSyncRunStatus] = useState<
    'idle' | 'queued' | 'running' | 'success' | 'partial' | 'failed'
  >('idle')
  const [syncRunSummary, setSyncRunSummary] = useState<string>(
    'No mailbox sync run in this session.'
  )
  const [syncStartedAt, setSyncStartedAt] = useState<string | null>(null)
  const [syncFinishedAt, setSyncFinishedAt] = useState<string | null>(null)
  const [providerSyncStates, setProviderSyncStates] = useState<Record<string, ProviderSyncState>>(
    {}
  )
  const [runId, setRunId] = useState<string | null>(null)
  const [runStatus, setRunStatus] = useState<string | null>(null)
  const [runDiagnostics, setRunDiagnostics] = useState<Record<string, unknown> | null>(null)
  const [preflight, setPreflight] = useState<HatSuggestionPreflight | null>(null)
  const [recentRuns, setRecentRuns] = useState<HatSuggestionRun[]>([])
  const [candidates, setCandidates] = useState<HatSuggestionCandidate[]>([])
  const [mappingHats, setMappingHats] = useState<SuggestionMappingHatOption[]>([])
  const [busyCandidateId, setBusyCandidateId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [visibleCount, setVisibleCount] = useState(5)
  const [nowTs, setNowTs] = useState(() => Date.now())
  const [openHistoricalRuns, setOpenHistoricalRuns] = useState<Record<string, boolean>>({})

  const currentAiDiagnostics = useMemo(() => extractAiDiagnostics(runDiagnostics), [runDiagnostics])
  const runStageLabel = useMemo(() => stageLabel(runDiagnostics), [runDiagnostics])
  const runSubstageLabel = useMemo(
    () =>
      typeof runDiagnostics?.substage_label === 'string' ? runDiagnostics.substage_label : null,
    [runDiagnostics]
  )
  const runProgressPercent = useMemo(
    () =>
      Number.isFinite(Number(runDiagnostics?.progress_percent))
        ? Math.max(0, Math.min(100, Number(runDiagnostics?.progress_percent)))
        : null,
    [runDiagnostics]
  )
  const runStageIndex = useMemo(
    () =>
      Number.isFinite(Number(runDiagnostics?.stage_index))
        ? Number(runDiagnostics?.stage_index)
        : null,
    [runDiagnostics]
  )
  const runStageTotal = useMemo(
    () =>
      Number.isFinite(Number(runDiagnostics?.stage_total))
        ? Number(runDiagnostics?.stage_total)
        : null,
    [runDiagnostics]
  )
  const runEtaSeconds = useMemo(
    () =>
      Number.isFinite(Number(runDiagnostics?.estimated_remaining_seconds))
        ? Number(runDiagnostics?.estimated_remaining_seconds)
        : null,
    [runDiagnostics]
  )
  const runStartedAt = useMemo(
    () =>
      typeof runDiagnostics?.started_at === 'string'
        ? runDiagnostics.started_at
        : runId
          ? null
          : null,
    [runDiagnostics, runId]
  )
  const runFinishedAt = useMemo(
    () => (typeof runDiagnostics?.finished_at === 'string' ? runDiagnostics.finished_at : null),
    [runDiagnostics]
  )
  const runElapsedSeconds = useMemo(() => {
    if (!runStartedAt) return null
    const started = new Date(runStartedAt).getTime()
    if (!Number.isFinite(started)) return null
    const finished = runFinishedAt ? new Date(runFinishedAt).getTime() : nowTs
    if (!Number.isFinite(finished)) return null
    return Math.max(0, Math.round((finished - started) / 1000))
  }, [runStartedAt, runFinishedAt, nowTs])

  const visibleCandidates = useMemo(
    () => candidates.slice(0, visibleCount),
    [candidates, visibleCount]
  )

  const eligibleMessages = toSafeNumber(preflight?.summary.messages_eligible)
  const canRunNow = preflight ? preflight.can_run : true
  const latestRun = recentRuns[0] || null
  const earlierRuns = recentRuns.slice(1)
  const selectedProviders = useMemo(() => {
    if (providerScope === 'both') return ['google', 'microsoft'] as Array<'google' | 'microsoft'>
    return [providerScope] as Array<'google' | 'microsoft'>
  }, [providerScope])

  const providerScopeTotals = useMemo(() => {
    const totals: Record<
      string,
      { processed: number; expected: number; imported: number; hasRunning: boolean }
    > = {
      google: { processed: 0, expected: 0, imported: 0, hasRunning: false },
      microsoft: { processed: 0, expected: 0, imported: 0, hasRunning: false },
    }
    for (const account of preflight?.accounts || []) {
      const key = account.provider
      totals[key] = {
        processed: totals[key].processed + toSafeNumber(account.sync_processed_items),
        expected: totals[key].expected + toSafeNumber(account.messages_eligible),
        imported: totals[key].imported + toSafeNumber(account.messages_total),
        hasRunning:
          totals[key].hasRunning ||
          (!account.last_sync_finished_at &&
            Boolean(account.last_sync_started_at) &&
            Boolean(account.sync_run_id)),
      }
    }
    return totals
  }, [preflight])

  const historicalEstimateSeconds = useMemo(() => {
    const candidatesForEstimate = recentRuns.filter((run) => {
      if (!run.finished_at) return false
      const scanned = toSafeNumber(run.diagnostics_json?.messages_scanned)
      if (scanned <= 0) return false
      if (run.ai_mode !== aiMode) return false
      if (run.signal_mode !== signalMode) return false
      if (run.provider_scope !== providerScope) return false
      return true
    })
    const fallbackRuns =
      candidatesForEstimate.length > 0
        ? candidatesForEstimate
        : recentRuns.filter((run) => {
            if (!run.finished_at) return false
            return toSafeNumber(run.diagnostics_json?.messages_scanned) > 0
          })
    if (fallbackRuns.length === 0 || eligibleMessages <= 0) return null
    let weightedSecondsPerMessage = 0
    let totalMessages = 0
    for (const run of fallbackRuns.slice(0, 8)) {
      const started = new Date(run.created_at).getTime()
      const finished = run.finished_at ? new Date(run.finished_at).getTime() : Number.NaN
      const scanned = toSafeNumber(run.diagnostics_json?.messages_scanned)
      if (!Number.isFinite(started) || !Number.isFinite(finished) || scanned <= 0) continue
      const duration = Math.max(1, Math.round((finished - started) / 1000))
      weightedSecondsPerMessage += duration
      totalMessages += scanned
    }
    if (totalMessages <= 0) return null
    const secondsPerMessage = weightedSecondsPerMessage / totalMessages
    return Math.max(15, Math.round(secondsPerMessage * eligibleMessages))
  }, [recentRuns, eligibleMessages, aiMode, signalMode, providerScope])

  async function refreshPreflight() {
    setIsPreflightLoading(true)
    try {
      const data = await getMailboxSuggestionPreflight({
        window: windowValue,
        account_scope: accountScope,
        provider_scope: providerScope,
        signal_mode: signalMode,
      })
      setPreflight(data)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load preflight readiness')
    } finally {
      setIsPreflightLoading(false)
    }
  }

  async function refreshRunHistory() {
    setIsHistoryLoading(true)
    try {
      const data = await listMailboxSuggestionRuns(10)
      setRecentRuns(data.items || [])
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load recent runs')
    } finally {
      setIsHistoryLoading(false)
    }
  }

  async function refreshMappingHats() {
    try {
      const hats = await listSuggestionMappingHats()
      setMappingHats(hats)
    } catch (err) {
      console.error('Failed to load hats for suggestion mapping', err)
    }
  }

  async function refreshRunAndCandidates(currentRunId: string) {
    setIsRefreshing(true)
    try {
      const [run, candidateResult] = await Promise.all([
        getMailboxSuggestionRun(currentRunId),
        listMailboxSuggestionCandidates({ runId: currentRunId, limit: 50, offset: 0 }),
      ])
      setRunStatus(run.status)
      setRunDiagnostics(run.diagnostics_json || null)
      setCandidates(candidateResult.items || [])
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to refresh mailbox suggestions')
    } finally {
      setIsRefreshing(false)
    }
  }

  async function applyCandidateAction(candidateId: string, payload: CandidateApplyPayload) {
    setBusyCandidateId(candidateId)
    setError(null)
    try {
      const result = await applyMailboxSuggestionCandidate(candidateId, payload)
      await Promise.all([
        runId ? refreshRunAndCandidates(runId) : Promise.resolve(),
        refreshRunHistory(),
        refreshMappingHats(),
      ])
      toast({
        title: 'Candidate mapped',
        description: `Saved to hat ${result.target_hat_id.slice(0, 8)} with reusable mailbox defaults.`,
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to apply candidate'
      setError(message)
      toast({
        title: 'Failed to map candidate',
        description: message,
        variant: 'destructive',
      })
    } finally {
      setBusyCandidateId(null)
    }
  }

  async function rejectCandidateAction(candidateId: string) {
    setBusyCandidateId(candidateId)
    setError(null)
    try {
      await rejectMailboxSuggestionCandidate(candidateId)
      await Promise.all([
        runId ? refreshRunAndCandidates(runId) : Promise.resolve(),
        refreshRunHistory(),
      ])
      toast({
        title: 'Candidate rejected',
        description: `Candidate ${candidateId.slice(0, 8)} marked as rejected.`,
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to reject candidate'
      setError(message)
      toast({
        title: 'Failed to reject candidate',
        description: message,
        variant: 'destructive',
      })
    } finally {
      setBusyCandidateId(null)
    }
  }

  async function runAnalysis(forceRun = false) {
    if (!forceRun && preflight && !preflight.can_run) {
      setError(
        'No eligible messages in selected scope. Use "Run anyway" or change preflight settings.'
      )
      return
    }

    setIsAnalyzing(true)
    setError(null)
    try {
      const result = await analyzeMailboxHatSuggestions({
        window: windowValue,
        account_scope: accountScope,
        provider_scope: providerScope,
        signal_mode: signalMode,
        ai_mode: aiMode,
        token_budget: tokenBudget,
      })
      const scanned = toSafeNumber(result.diagnostics?.messages_scanned)
      const generated = toSafeNumber(result.diagnostics?.candidates_generated)
      setRunId(result.run_id)
      setRunStatus(result.status)
      setRunDiagnostics(result.diagnostics || null)
      setVisibleCount(5)
      await Promise.all([
        refreshRunAndCandidates(result.run_id),
        refreshRunHistory(),
        refreshPreflight(),
      ])

      if (result.status === 'running' || result.status === 'queued') {
        toast({
          title: 'Mailbox analysis started',
          description: `Run ${result.run_id.slice(0, 8)} is ${result.status}.`,
        })
      } else if (result.status === 'failed') {
        toast({
          title: 'Mailbox analysis failed',
          description:
            typeof result.diagnostics?.error === 'string'
              ? result.diagnostics.error
              : `Run ${result.run_id.slice(0, 8)} failed.`,
          variant: 'destructive',
        })
      } else {
        toast({
          title: 'Mailbox analysis completed',
          description: `Run ${result.run_id.slice(0, 8)} scanned ${scanned} messages and generated ${generated} candidates.`,
        })
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to analyze mailbox')
    } finally {
      setIsAnalyzing(false)
    }
  }

  async function runMailboxSync(providers: Array<'google' | 'microsoft'>) {
    if (providers.length === 0) return
    setIsRunningMailboxSync(true)
    setSyncRunStatus('running')
    setSyncStartedAt(new Date().toISOString())
    setSyncFinishedAt(null)
    setSyncRunSummary(
      `Syncing mailbox data for ${providers.join(' + ')}. Import scope: Inbox + Sent + folders (provider-native), capped by selected window. Analysis window is applied after sync.`
    )
    setError(null)
    const syncCap = syncCapForWindow(windowValue)

    const initialStates: Record<string, ProviderSyncState> = {}
    for (const provider of providers) {
      const totals = providerScopeTotals[provider] || {
        processed: 0,
        expected: 0,
        imported: 0,
        hasRunning: false,
      }
      initialStates[provider] = {
        provider,
        status: 'queued',
        processed: totals.processed,
        expected: totals.expected,
        summary: 'Queued',
        error: null,
      }
    }
    setProviderSyncStates(initialStates)

    let sawFailure = false
    for (const provider of providers) {
      setProviderSyncStates((prev) => ({
        ...prev,
        [provider]: {
          ...(prev[provider] || {
            provider,
            status: 'queued',
            processed: 0,
            expected: 0,
            summary: 'Queued',
            error: null,
          }),
          status: 'running',
          summary: `Syncing ${provider} mailbox...`,
        },
      }))
      try {
        const result = await syncIntegration(provider, 'email', {
          account_scope: accountScope,
          window: windowValue,
          max_mail_results: syncCap,
        })
        await refreshPreflight()
        const totals = providerScopeTotals[provider] || {
          processed: 0,
          expected: 0,
          imported: 0,
          hasRunning: false,
        }
        setProviderSyncStates((prev) => ({
          ...prev,
          [provider]: {
            ...(prev[provider] || {
              provider,
              status: 'idle',
              processed: 0,
              expected: 0,
              summary: '',
              error: null,
            }),
            status: result.success ? 'success' : 'partial',
            processed: totals.processed,
            expected: totals.expected,
            summary:
              result.message || (result.success ? 'Sync completed' : 'Sync finished with issues'),
            error: result.success ? null : result.message || null,
          },
        }))
        if (!result.success) sawFailure = true
      } catch (err) {
        sawFailure = true
        const message = err instanceof Error ? err.message : `Failed to sync ${provider} mailbox`
        await refreshPreflight()
        const totals = providerScopeTotals[provider] || {
          processed: 0,
          expected: 0,
          imported: 0,
          hasRunning: false,
        }
        setProviderSyncStates((prev) => ({
          ...prev,
          [provider]: {
            ...(prev[provider] || {
              provider,
              status: 'idle',
              processed: 0,
              expected: 0,
              summary: '',
              error: null,
            }),
            status: 'failed',
            processed: totals.processed,
            expected: totals.expected,
            summary: message,
            error: message,
          },
        }))
      }
    }

    await refreshRunHistory()
    await refreshPreflight()
    setSyncRunStatus(sawFailure ? 'partial' : 'success')
    setSyncFinishedAt(new Date().toISOString())
    setSyncRunSummary(
      sawFailure
        ? 'Mailbox sync finished with provider-specific issues. See provider rows below.'
        : 'Mailbox sync finished successfully.'
    )
    setIsRunningMailboxSync(false)
  }

  async function runMicrosoftSync() {
    setIsRunningMicrosoftSync(true)
    try {
      await runMailboxSync(['microsoft'])
    } finally {
      setIsRunningMicrosoftSync(false)
    }
  }

  async function reconnectMicrosoft() {
    setIsReconnectingMicrosoft(true)
    try {
      const url = await initiateMicrosoftAuth(window.location.href)
      window.location.assign(url)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to start Microsoft reconnect'
      setError(message)
      toast({
        title: 'Microsoft reconnect failed',
        description: message,
        variant: 'destructive',
      })
      setIsReconnectingMicrosoft(false)
    }
  }

  useEffect(() => {
    void refreshRunHistory()
    void refreshMappingHats()
  }, [])

  useEffect(() => {
    void refreshPreflight()
  }, [windowValue, accountScope, providerScope, signalMode])

  useEffect(() => {
    if (!isRunningMailboxSync) return
    const timer = window.setInterval(() => {
      void refreshPreflight()
    }, 2000)
    return () => window.clearInterval(timer)
  }, [isRunningMailboxSync, windowValue, accountScope, providerScope, signalMode])

  useEffect(() => {
    if (!runId) return
    if (runStatus !== 'running' && runStatus !== 'queued') return

    const timer = window.setInterval(() => {
      void refreshRunAndCandidates(runId)
    }, 2500)

    return () => window.clearInterval(timer)
  }, [runId, runStatus])

  useEffect(() => {
    if (runStatus !== 'running' && runStatus !== 'queued') return
    const timer = window.setInterval(() => setNowTs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [runStatus])

  useEffect(() => {
    if (!runId) return
    if (runStatus === 'success' || runStatus === 'partial' || runStatus === 'failed') {
      void refreshRunHistory()
    }
  }, [runId, runStatus])

  return (
    <PanelCard
      as="h3"
      size="lg"
      icon="entity.aiModel"
      title="Mailbox Hat Suggestions"
      description="Analyze imported mail activity and review discovery-only context candidates."
    >
      {error ? (
        <Alert tone="danger" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <Alert tone="info">
        <AlertDescription>
          Hat discovery is relationship-first. Domains are used as secondary evidence for routing
          and support, not as default Hat identity names.
        </AlertDescription>
      </Alert>

      <div className="grid gap-3 md:grid-cols-3 lg:grid-cols-6">
        <div className="grid gap-1">
          <Label>Sent Mail Window</Label>
          <Select
            value={windowValue}
            onValueChange={(value) => setWindowValue(value as SuggestionWindow)}
          >
            <SelectTrigger fill size="sm" aria-label="Sent Mail Window">
              <SelectValue placeholder="Window" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="6m">6 months</SelectItem>
              <SelectItem value="1y">1 year</SelectItem>
              <SelectItem value="2y">2 years</SelectItem>
              <SelectItem value="3y">3 years</SelectItem>
              <SelectItem value="all">All</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="grid gap-1">
          <Label>Account Scope</Label>
          <Select
            value={accountScope}
            onValueChange={(value) => setAccountScope(value as AccountScope)}
          >
            <SelectTrigger fill size="sm" aria-label="Account Scope">
              <SelectValue placeholder="Account scope" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="primary">Primary</SelectItem>
              <SelectItem value="all">All accounts</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="grid gap-1">
          <Label>Provider</Label>
          <Select
            value={providerScope}
            onValueChange={(value) => setProviderScope(value as ProviderScope)}
          >
            <SelectTrigger fill size="sm" aria-label="Provider">
              <SelectValue placeholder="Provider" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="both">Google + Microsoft</SelectItem>
              <SelectItem value="google">Google only</SelectItem>
              <SelectItem value="microsoft">Microsoft only</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="grid gap-1">
          <Label>Signals</Label>
          <Select value={signalMode} onValueChange={(value) => setSignalMode(value as SignalMode)}>
            <SelectTrigger fill size="sm" aria-label="Signals">
              <SelectValue placeholder="Signal mode" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="sent_inbound">Sent + inbound</SelectItem>
              <SelectItem value="sent_only">Sent only</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="grid gap-1">
          <Label>Enrichment</Label>
          <Select value={aiMode} onValueChange={(value) => setAiMode(value as AiMode)}>
            <SelectTrigger fill size="sm" aria-label="Enrichment">
              <SelectValue placeholder="Mode" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="hybrid">Hybrid (deterministic + AI)</SelectItem>
              <SelectItem value="deterministic">Deterministic only</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <Field label="Token Budget">
          <Input
            type="number"
            min={1000}
            max={2000000}
            step={1000}
            value={tokenBudget}
            onChange={(event) =>
              setTokenBudget(Math.max(1000, Number(event.target.value) || 12000))
            }
            size="sm"
          />
        </Field>
      </div>

      <PanelCard
        as="h4"
        title="Mailbox Sync"
        description="Sync imports provider mailbox data. Analysis filters (window/signals/provider) are applied after import."
        actions={
          <Button
            variant="neutral"
            size="sm"
            disabled={isRunningMailboxSync}
            onClick={() => void runMailboxSync(selectedProviders)}
            loading={isRunningMailboxSync}
          >
            Sync Mailbox Now
          </Button>
        }
      >
        <DataScopeBadgeRow
          provider={
            providerScope === 'both'
              ? 'Google + Microsoft'
              : providerScope === 'google'
                ? 'Google'
                : 'Microsoft'
          }
          accountScope={accountScope}
          windowLabel={windowValue}
        />
        <p className={styles.quiet}>
          Analysis scope: {signalMode === 'sent_only' ? 'Sent only' : 'Inbox + Sent'} from last{' '}
          {windowValue === '6m'
            ? '6 months'
            : windowValue === '1y'
              ? '1 year'
              : windowValue === '2y'
                ? '2 years'
                : windowValue === '3y'
                  ? '3 years'
                  : 'all imported history'}
          . Sync fetch cap per provider run: {syncCapForWindow(windowValue)} messages.
        </p>
        <RunStatusPanel
          title="Mailbox sync run"
          status={syncRunStatus}
          summary={syncRunSummary}
          runId={null}
          startedAt={syncStartedAt}
          finishedAt={syncFinishedAt}
          diagnostics={{
            providers: selectedProviders,
            account_scope: accountScope,
            sync_behavior: 'provider mailbox import (inbox + sent + folders)',
            sync_fetch_cap_per_provider: syncCapForWindow(windowValue),
            analysis_scope: signalMode === 'sent_only' ? 'sent_only' : 'sent_inbound',
            analysis_window: windowValue,
          }}
        />
        <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
          {selectedProviders.map((provider) => {
            const state = providerSyncStates[provider]
            const totals = providerScopeTotals[provider] || {
              processed: 0,
              expected: 0,
              imported: 0,
              hasRunning: false,
            }
            const processed = totals.processed
            const expected = totals.expected
            const imported = totals.imported
            const status = state?.status || 'idle'
            return (
              <PanelCard
                key={provider}
                as="h4"
                title={<span className="capitalize">{provider}</span>}
                actions={
                  <Badge size="xs" tone={runTone(status)}>
                    {status}
                  </Badge>
                }
                tone="inset"
              >
                <div className="space-y-1">
                  <div className={styles.quiet}>
                    Progress: {processed} processed / {expected || '?'} expected in selected
                    analysis scope.
                  </div>
                  <div className={styles.quiet}>Imported now: {imported} messages.</div>
                  {totals.hasRunning ? (
                    <div className={styles.quiet}>Provider sync is currently running.</div>
                  ) : null}
                  {state?.summary ? <div className="text-xs">{state.summary}</div> : null}
                  {state?.error ? (
                    <Alert tone="warning" density="compact" description={state.error} />
                  ) : null}
                </div>
              </PanelCard>
            )
          })}
        </div>
      </PanelCard>

      <PanelCard
        as="h4"
        title="Preflight readiness"
        actions={
          <Button
            variant="neutral"
            size="sm"
            onClick={() => void refreshPreflight()}
            disabled={isPreflightLoading}
            loading={isPreflightLoading}
            leadingIcon="action.refresh"
          >
            Refresh preflight
          </Button>
        }
      >
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Badge size="xs" icon={false}>
            Eligible messages: {eligibleMessages}
          </Badge>
          <Badge size="xs" icon={false}>
            Selected accounts: {toSafeNumber(preflight?.summary.selected_accounts)}
          </Badge>
          <Badge size="xs" icon={false}>
            Outbound: {toSafeNumber(preflight?.summary.messages_outbound)}
          </Badge>
          <Badge size="xs" icon={false}>
            Inbound: {toSafeNumber(preflight?.summary.messages_inbound)}
          </Badge>
        </div>
        {preflight?.accounts?.length ? (
          <div className="space-y-2">
            {preflight.accounts.map((account) => (
              <div key={account.id} className={styles.facts}>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="font-medium">
                    {account.provider} · {account.email || 'unknown'}
                  </span>
                  <span>eligible: {account.messages_eligible}</span>
                  <span>total: {account.messages_total}</span>
                  <span>sync: {account.sync_status}</span>
                  <span>processed: {account.sync_processed_items}</span>
                  <span>fetched: {account.sync_fetched_total ?? 'n/a'}</span>
                  <span>
                    last: {formatTs(account.last_sync_finished_at || account.last_sync_started_at)}
                  </span>
                </div>
                {(() => {
                  const issue = describePreflightAccountIssue(account)
                  if (!issue) return null
                  return (
                    <Alert tone="warning" icon="status.warning">
                      <AlertTitle>{issue.summary}</AlertTitle>
                      <AlertDescription className="space-y-2">
                        <div>{issue.details}</div>
                        {issue.raw ? (
                          <Accordion type="single" collapsible>
                            <AccordionItem value="content">
                              <AccordionTrigger>Technical detail</AccordionTrigger>
                              <AccordionContent>
                                <div className="break-words">{issue.raw}</div>
                              </AccordionContent>
                            </AccordionItem>
                          </Accordion>
                        ) : null}
                        {issue.isMicrosoftFixable ? (
                          <div className="flex flex-wrap gap-2">
                            <Button
                              variant="neutral"
                              size="xs"
                              disabled={isRunningMicrosoftSync}
                              onClick={() => void runMicrosoftSync()}
                              loading={isRunningMicrosoftSync}
                            >
                              Run Microsoft Email Sync
                            </Button>
                            <Button
                              variant="neutral"
                              size="xs"
                              disabled={isReconnectingMicrosoft}
                              onClick={() => void reconnectMicrosoft()}
                              loading={isReconnectingMicrosoft}
                            >
                              Reconnect Microsoft
                            </Button>
                            <Button asChild variant="ghost" size="xs">
                              <Link href="/settings/integrations">Open integrations</Link>
                            </Button>
                          </div>
                        ) : null}
                      </AlertDescription>
                    </Alert>
                  )
                })()}
              </div>
            ))}
          </div>
        ) : null}
        {!canRunNow ? (
          <Alert tone="info" className="mt-3">
            <AlertDescription>
              {preflight?.blocking_reason === 'no_messages_in_scope_with_sync_errors'
                ? 'No eligible messages in scope, and at least one account has sync errors. Fix sync first, then refresh preflight.'
                : 'No eligible messages found in this scope. Check your integrations/imports or adjust provider/window.'}{' '}
              <Link href="/settings/integrations" className="underline">
                Open integrations
              </Link>
            </AlertDescription>
          </Alert>
        ) : null}
      </PanelCard>

      <CommunicationIntelligencePanel />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {runId ? (
            <Badge size="xs" icon={false}>
              Run {runId.slice(0, 8)}
            </Badge>
          ) : null}
          {runStatus ? (
            <Badge size="xs" icon={false}>
              Status: {runStatus}
            </Badge>
          ) : null}
          {runDiagnostics?.messages_scanned !== undefined ? (
            <Badge size="xs" icon={false}>
              Messages: {String(runDiagnostics.messages_scanned)}
            </Badge>
          ) : null}
          {runDiagnostics?.candidates_generated !== undefined ? (
            <Badge size="xs" icon={false}>
              Candidates: {String(runDiagnostics.candidates_generated)}
            </Badge>
          ) : null}
          {runStageLabel ? (
            <Badge size="xs" icon={false}>
              Stage: {runStageLabel}
            </Badge>
          ) : null}
          {typeof runProgressPercent === 'number' ? (
            <Badge size="xs" icon={false}>
              Progress: {runProgressPercent}%
            </Badge>
          ) : null}
          {typeof runStageIndex === 'number' && typeof runStageTotal === 'number' ? (
            <Badge size="xs" icon={false}>
              Step: {runStageIndex}/{runStageTotal}
            </Badge>
          ) : null}
          {runElapsedSeconds !== null ? (
            <Badge size="xs" icon="status.pending">
              Runtime: {formatDurationSeconds(runElapsedSeconds)}
            </Badge>
          ) : null}
          {historicalEstimateSeconds !== null ? (
            <Badge size="xs" icon={false}>
              Estimate: {formatDurationSeconds(historicalEstimateSeconds)}
            </Badge>
          ) : null}
          {typeof runEtaSeconds === 'number' &&
          (runStatus === 'running' || runStatus === 'queued') ? (
            <Badge size="xs" icon={false}>
              Remaining: {formatDurationSeconds(runEtaSeconds)}
            </Badge>
          ) : null}
          {currentAiDiagnostics.model || currentAiDiagnostics.providerName ? (
            <Badge size="xs" icon={false}>
              AI: {currentAiDiagnostics.model || 'runtime model'}
              {currentAiDiagnostics.providerName ? ` (${currentAiDiagnostics.providerName})` : ''}
            </Badge>
          ) : null}
          {typeof currentAiDiagnostics.tokensUsed === 'number' ? (
            <Badge size="xs" icon={false}>
              AI used: {currentAiDiagnostics.tokensUsed}
            </Badge>
          ) : null}
          {typeof currentAiDiagnostics.configuredBudget === 'number' ? (
            <Badge size="xs" icon={false}>
              Budget: {currentAiDiagnostics.configuredBudget}
            </Badge>
          ) : null}
          {typeof currentAiDiagnostics.tokensRemaining === 'number' ? (
            <Badge size="xs" icon={false}>
              Remaining: {currentAiDiagnostics.tokensRemaining}
            </Badge>
          ) : null}
          {typeof currentAiDiagnostics.enriched === 'number' ? (
            <Badge size="xs" icon={false}>
              AI enriched: {currentAiDiagnostics.enriched}
            </Badge>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant="neutral"
            size="sm"
            disabled={!runId || isRefreshing}
            onClick={() => {
              if (!runId) return
              void refreshRunAndCandidates(runId)
            }}
            loading={isRefreshing}
            leadingIcon="action.refresh"
          >
            Refresh
          </Button>
          {!canRunNow ? (
            <Button
              variant="neutral"
              size="sm"
              disabled={isAnalyzing}
              onClick={() => void runAnalysis(true)}
              loading={isAnalyzing}
            >
              Run anyway
            </Button>
          ) : null}
          <Button
            size="sm"
            disabled={isAnalyzing || !canRunNow}
            onClick={() => void runAnalysis(false)}
            loading={isAnalyzing}
          >
            Analyze mailbox for hat suggestions
          </Button>
        </div>
      </div>
      {runId ? (
        <div className={cn(styles.quiet, 'flex flex-wrap gap-3')}>
          <span>Started: {formatTs(runStartedAt)}</span>
          <span>Ended: {formatTs(runFinishedAt)}</span>
          <span>Runtime: {formatDurationSeconds(runElapsedSeconds)}</span>
          {historicalEstimateSeconds !== null ? (
            <span>Suggested total runtime: {formatDurationSeconds(historicalEstimateSeconds)}</span>
          ) : null}
        </div>
      ) : null}
      {(runStatus === 'running' || runStatus === 'queued') &&
      typeof runProgressPercent === 'number' ? (
        <Card size="sm" className="space-y-2">
          <div className="flex flex-wrap items-center gap-3 text-xs text-sara-color-text-secondary">
            <span>Started: {formatTs(runStartedAt)}</span>
            <span>Ends: {runFinishedAt ? formatTs(runFinishedAt) : 'running'}</span>
            <span>Runtime: {formatDurationSeconds(runElapsedSeconds)}</span>
            {historicalEstimateSeconds !== null ? (
              <span>
                Estimate based on previous runs: {formatDurationSeconds(historicalEstimateSeconds)}
              </span>
            ) : null}
          </div>
          <Progress
            label={
              <>
                {runStageLabel ? `Current stage: ${runStageLabel}` : 'Current stage: preparing'}
                {runSubstageLabel ? ` · ${runSubstageLabel}` : ''}
              </>
            }
            statusText={`${runProgressPercent}%`}
            value={runProgressPercent}
          />
          <div className="flex flex-wrap gap-2 text-xs text-sara-color-text-secondary">
            {typeof runDiagnostics?.messages_scanned === 'number' ? (
              <span>messages scanned {String(runDiagnostics.messages_scanned)}</span>
            ) : null}
            {typeof runDiagnostics?.suspicious_bundle_processed === 'number' &&
            typeof runDiagnostics?.suspicious_bundle_total === 'number' ? (
              <span>
                suspicious bundles {String(runDiagnostics.suspicious_bundle_processed)} /{' '}
                {String(runDiagnostics.suspicious_bundle_total)}
              </span>
            ) : null}
            {typeof runDiagnostics?.suspicious_candidate_processed === 'number' &&
            typeof runDiagnostics?.suspicious_candidate_total === 'number' ? (
              <span>
                candidate refinements {String(runDiagnostics.suspicious_candidate_processed)} /{' '}
                {String(runDiagnostics.suspicious_candidate_total)}
              </span>
            ) : null}
          </div>
          {currentAiDiagnostics.stageBreakdown.length > 0 ? (
            <div className={styles.facts}>
              <p className={styles.factsTitle}>AI token usage</p>
              <div className="flex flex-wrap gap-2">
                <span>Used: {currentAiDiagnostics.tokensUsed ?? 0}</span>
                <span>
                  Remaining:{' '}
                  {typeof currentAiDiagnostics.tokensRemaining === 'number'
                    ? currentAiDiagnostics.tokensRemaining
                    : 'n/a'}
                </span>
              </div>
              <div className="space-y-1">
                {currentAiDiagnostics.stageBreakdown.map((entry, index) => (
                  <div key={`stage-budget-${index}`} className="flex flex-wrap gap-2">
                    <span className="font-medium">
                      {stageLabel({ stage: String(entry.stage || '') }) ||
                        String(entry.stage || '')}
                    </span>
                    <span>used {toSafeNumber(entry.budget_used)}</span>
                    {toSafeNumber(entry.calls) > 0 ? (
                      <span>calls {toSafeNumber(entry.calls)}</span>
                    ) : null}
                    {entry.provisional ? <span>live</span> : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </Card>
      ) : null}

      {runDiagnostics &&
      typeof runDiagnostics.retained_bundle_count_by_type === 'object' &&
      runDiagnostics.retained_bundle_count_by_type !== null ? (
        <PanelCard as="h4" title="Step 0 diagnostics" tone="inset">
          <div className="flex flex-wrap gap-1 text-xs">
            {Object.entries(
              runDiagnostics.retained_bundle_count_by_type as Record<string, unknown>
            ).map(([key, value]) => (
              <Badge size="xs" key={`retained-${key}`} icon={false}>
                kept {key}: {toSafeNumber(value)}
              </Badge>
            ))}
            {Object.entries(
              (runDiagnostics.excluded_bundle_count_by_type as Record<string, unknown>) || {}
            ).map(([key, value]) => (
              <Badge size="xs" key={`excluded-${key}`} icon={false}>
                excluded {key}: {toSafeNumber(value)}
              </Badge>
            ))}
          </div>
        </PanelCard>
      ) : null}

      {runDiagnostics &&
      typeof runDiagnostics.community_graph === 'object' &&
      runDiagnostics.community_graph !== null ? (
        <PanelCard as="h4" title="Step 1 community diagnostics" tone="inset">
          <div className="flex flex-wrap gap-1 text-xs">
            <Badge size="xs" icon={false}>
              communities:{' '}
              {toSafeNumber(
                (runDiagnostics.community_graph as Record<string, unknown>).communities_total
              )}
            </Badge>
            <Badge size="xs" icon={false}>
              surfaced:{' '}
              {toSafeNumber(
                (runDiagnostics.community_graph as Record<string, unknown>).communities_surfaced
              )}
            </Badge>
            <Badge size="xs" icon={false}>
              suppressed:{' '}
              {toSafeNumber(
                (runDiagnostics.community_graph as Record<string, unknown>).communities_suppressed
              )}
            </Badge>
            <Badge size="xs" icon={false}>
              graph nodes:{' '}
              {toSafeNumber(
                (runDiagnostics.community_graph as Record<string, unknown>).graph_nodes_total
              )}
            </Badge>
            <Badge size="xs" icon={false}>
              eligible nodes:{' '}
              {toSafeNumber(
                (runDiagnostics.community_graph as Record<string, unknown>).graph_nodes_eligible
              )}
            </Badge>
          </div>
        </PanelCard>
      ) : null}

      {runDiagnostics &&
      (runDiagnostics.candidate_purity_metrics ||
        runDiagnostics.owner_extraction_source_breakdown) ? (
        <PanelCard as="h4" title="Quality diagnostics" tone="inset">
          <div className="flex flex-wrap gap-1 text-xs">
            <Badge size="xs" icon={false}>
              naming rejections: {toSafeNumber(runDiagnostics.naming_rejection_count)}
            </Badge>
            <Badge size="xs" icon={false}>
              domain suppressions: {toSafeNumber(runDiagnostics.domain_dominance_suppression_count)}
            </Badge>
            <Badge size="xs" icon={false}>
              mega-cluster splits: {toSafeNumber(runDiagnostics.mega_cluster_split_count)}
            </Badge>
            <Badge size="xs" icon={false}>
              purity:{' '}
              {toSafeNumber(
                (runDiagnostics.candidate_purity_metrics as Record<string, unknown>)
                  ?.avg_community_purity_score
              ).toFixed(1)}
            </Badge>
            <Badge size="xs" icon={false}>
              avg dom ratio:{' '}
              {toSafeNumber(
                (runDiagnostics.candidate_purity_metrics as Record<string, unknown>)
                  ?.avg_dominant_domain_ratio
              ).toFixed(3)}
            </Badge>
            <Badge size="xs" icon={false}>
              avg cp ratio:{' '}
              {toSafeNumber(
                (runDiagnostics.candidate_purity_metrics as Record<string, unknown>)
                  ?.avg_dominant_counterparty_ratio
              ).toFixed(3)}
            </Badge>
          </div>
        </PanelCard>
      ) : null}

      <PanelCard
        as="h4"
        title="Recent runs"
        actions={
          <Button
            variant="ghost"
            size="sm"
            disabled={isHistoryLoading}
            onClick={() => void refreshRunHistory()}
            loading={isHistoryLoading}
            leadingIcon="action.refresh"
          >
            Refresh runs
          </Button>
        }
      >
        {recentRuns.length === 0 ? (
          <StateNotice kind="empty" message="No runs yet." />
        ) : (
          <div className="space-y-3">
            {latestRun ? (
              <div className={styles.facts}>
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge size="xs" icon={false}>
                      {latestRun.id.slice(0, 8)}
                    </Badge>
                    <Badge size="xs" tone={runTone(latestRun.status)}>
                      {latestRun.status}
                    </Badge>
                    <span>{latestRun.provider_scope}</span>
                    <span>{latestRun.window_mode}</span>
                    <span>
                      messages: {toSafeNumber(latestRun.diagnostics_json?.messages_scanned)}
                    </span>
                    <span>
                      candidates: {toSafeNumber(latestRun.diagnostics_json?.candidates_generated)}
                    </span>
                    <span>started {formatTs(latestRun.created_at)}</span>
                    <span>ended {formatTs(latestRun.finished_at)}</span>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setRunId(latestRun.id)
                      setRunStatus(latestRun.status)
                      void refreshRunAndCandidates(latestRun.id)
                    }}
                  >
                    View latest
                  </Button>
                </div>
                <div className="text-sara-color-text-secondary">
                  {stageLabel(latestRun.diagnostics_json || null) || 'No stage details'} · AI{' '}
                  {extractAiDiagnostics(latestRun.diagnostics_json || null).tokensUsed ?? 0} tok
                </div>
              </div>
            ) : null}

            {earlierRuns.length > 0 ? (
              <div className="space-y-2">
                <SectionHeading as="h3" title="Earlier runs" />
                <Accordion
                  type="multiple"
                  value={Object.keys(openHistoricalRuns).filter((id) => openHistoricalRuns[id])}
                  onValueChange={(ids) =>
                    setOpenHistoricalRuns(Object.fromEntries(ids.map((id) => [id, true])))
                  }
                >
                  {earlierRuns.map((run) => {
                    const open = Boolean(openHistoricalRuns[run.id])
                    const aiInfo = extractAiDiagnostics(run.diagnostics_json || null)
                    return (
                      <AccordionItem key={run.id} value={run.id}>
                        <AccordionTrigger
                          aside={<span className={styles.quiet}>{open ? 'Hide' : 'Show'}</span>}
                        >
                          <span className={cn(styles.quiet, 'flex flex-wrap items-center gap-2')}>
                            <Badge size="xs" icon={false}>
                              {run.id.slice(0, 8)}
                            </Badge>
                            <Badge size="xs" tone={runTone(run.status)}>
                              {run.status}
                            </Badge>
                            <span>{run.provider_scope}</span>
                            <span>{run.window_mode}</span>
                            <span>
                              messages {toSafeNumber(run.diagnostics_json?.messages_scanned)}
                            </span>
                            <span>{formatTs(run.created_at)}</span>
                          </span>
                        </AccordionTrigger>
                        <AccordionContent>
                          <div className="flex flex-wrap gap-3">
                            <span>started {formatTs(run.created_at)}</span>
                            <span>ended {formatTs(run.finished_at)}</span>
                            <span>
                              duration{' '}
                              {formatDurationSeconds(
                                run.finished_at
                                  ? Math.round(
                                      (new Date(run.finished_at).getTime() -
                                        new Date(run.created_at).getTime()) /
                                        1000
                                    )
                                  : null
                              )}
                            </span>
                            <span>
                              AI {aiInfo.model || 'runtime'}
                              {typeof aiInfo.tokensUsed === 'number'
                                ? ` · ${aiInfo.tokensUsed} tok`
                                : ''}
                            </span>
                          </div>
                          <div className="mt-2 flex items-center justify-end">
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                setRunId(run.id)
                                setRunStatus(run.status)
                                void refreshRunAndCandidates(run.id)
                              }}
                            >
                              View
                            </Button>
                          </div>
                        </AccordionContent>
                      </AccordionItem>
                    )
                  })}
                </Accordion>
              </div>
            ) : null}
          </div>
        )}
      </PanelCard>

      {visibleCandidates.length === 0 ? (
        <StateNotice
          kind="empty"
          message={
            runId
              ? describeNoResult(runDiagnostics)
              : 'No suggestions yet. Start mailbox analysis to see candidate hat splits.'
          }
        />
      ) : (
        <div className="space-y-3">
          {visibleCandidates.map((candidate) => (
            <SuggestionCandidateCard
              key={candidate.id}
              candidate={candidate}
              hats={mappingHats}
              isBusy={busyCandidateId === candidate.id}
              onApply={(payload) => void applyCandidateAction(candidate.id, payload)}
              onReject={() => void rejectCandidateAction(candidate.id)}
            />
          ))}

          {candidates.length > visibleCount ? (
            <div className="flex justify-center">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setVisibleCount((prev) => Math.min(prev + 5, candidates.length))}
              >
                Show more
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </PanelCard>
  )
}
