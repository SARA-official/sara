'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import type { ReactNode } from 'react'
import { useEffect, useMemo, useState } from 'react'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  AlertDialog,
  AlertDialogContent,
  Badge,
  Button,
  Card,
  CodeBlock,
  ListRow,
  PanelCard,
  StatTile,
  StateNotice,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  cn,
  type PrimitiveTone,
} from '@/design-system'
import {
  HelpLabel,
  InfoTip,
  JsonBlock,
  LoadingRows,
  MetricGrid,
  OperationsPage,
  SelectField,
  ops,
} from '../../_parts/OperationsParts'
import { ForcedYieldReasonNotice } from './ForcedYieldReasonNotice'
import {
  getAgentRuntimeCapabilities,
  getAgentRuntimeRuns,
  getAgentRuntimePromptPreview,
  getAgentRuntimeToolRegistry,
  getAgentRuntimeTools,
  getAgentRuntimeTrace,
  listAgentRuntimeSessions,
  processAgentRuntimeSession,
  type AgentRuntimeRun,
  type AgentRuntimeStep,
  type AgentRuntimeToolCatalogItem,
  type AgentRuntimeSessionPreview,
} from '@/lib/api/agent-runtime'
import {
  getTaskResults,
  getTaskResultValidation,
  type TaskResultValidation,
  type TaskResult,
} from '@/lib/api/tasks'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const TABS = [
  'Overview',
  'Decision Trace',
  'Prompt',
  'Tools',
  'Runs & Steps',
  'Waiting / Resume',
  'Safety',
  'Raw Debug JSON',
] as const

const TAB_HELP: Record<(typeof TABS)[number], string> = {
  Overview:
    'High-level explanation of the selected runtime session: decision, execution mode, worker state, context, tools, and safety.',
  'Decision Trace':
    'Human-readable timeline reconstructed from session events, run ledgers, context blocks, and tool-call steps.',
  Prompt:
    'Shows how the final runtime prompt was assembled from system, task, user, hat, and policy layers.',
  Tools: 'Shows which tools were available or blocked for this session and why.',
  'Runs & Steps': 'Rawer execution ledger: every runtime pass and every recorded tool/action step.',
  'Waiting / Resume':
    'Shows open asks, yielded state, resume tokens, and context blocks used to continue later.',
  Safety:
    'Shows policy-sensitive state such as live/shadow mode, mutation-capable tools, lock state, and blocked tools.',
  'Raw Debug JSON':
    'Developer payloads exactly as returned by the backend. Useful for bug reports, but intentionally not the default human view.',
}

type RuntimeTab = (typeof TABS)[number]
type DetailKey = 'prompt' | 'tools' | 'capabilities' | 'trace' | 'toolRegistry' | 'runs' | 'task'
type DetailErrors = Partial<Record<DetailKey, string>>
type SourceFilter = 'all' | 'chat' | 'task' | 'chore'
type StateFilter = 'all' | 'active' | 'waiting' | 'completed' | 'blocked'

const SOURCE_FILTERS: Array<{ key: SourceFilter; label: string; help: string }> = [
  {
    key: 'all',
    label: 'All',
    help: 'Shows every recorded agent runtime session returned by the backend, regardless of where it started.',
  },
  {
    key: 'chat',
    label: 'Chat',
    help: 'Runs triggered from a chat conversation. These should explain how SARA prepared context, chose tools, and wrote the chat reply.',
  },
  {
    key: 'task',
    label: 'Task',
    help: 'Runs attached to a task. These usually include task context, subtask decisions, comments, and task-result actions.',
  },
  {
    key: 'chore',
    label: 'Chore',
    help: 'Runs triggered by chore/background work. The filter is visible even when no chore sessions currently exist, so missing coverage is obvious.',
  },
]

const STATE_FILTERS: Array<{ key: StateFilter; label: string; help: string }> = [
  {
    key: 'all',
    label: 'All states',
    help: 'No state filter. Use this when you only care where the run came from.',
  },
  {
    key: 'active',
    label: 'Active',
    help: 'Sessions that are still scheduled for more work.',
  },
  {
    key: 'waiting',
    label: 'Waiting',
    help: 'Sessions that yielded because they need human input, another AI result, or a later retry.',
  },
  {
    key: 'completed',
    label: 'Completed',
    help: 'Sessions the runtime considers finished.',
  },
  {
    key: 'blocked',
    label: 'Blocked',
    help: 'Sessions stopped by an error, policy gate, missing context, or repeated failure.',
  },
]

function formatWorkerState(lockStatus?: string | null) {
  switch (lockStatus) {
    case 'processing':
      return 'Running now'
    case 'yielding':
      return 'Yielded / waiting'
    case 'idle':
    default:
      return 'Worker waiting'
  }
}

function formatSessionState(status?: string | null) {
  switch (status) {
    case 'active':
      return 'Scheduled'
    case 'completed':
      return 'Completed'
    case 'yielding':
      return 'Waiting for input'
    default:
      return status || 'Unknown'
  }
}

function formatSourceType(value?: string | null) {
  switch (value) {
    case 'chat_thread':
      return 'Chat'
    case 'task':
      return 'Task'
    case 'chore':
      return 'Chore'
    default:
      return value ? value.replace(/_/g, ' ') : 'Unknown source'
  }
}

function formatDateTime(value?: string | null) {
  if (!value) return 'not recorded'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : formatDisplayStamp(null, date, undefined, { style: STAMP.full })
}

function formatRelativeTime(value?: string | null) {
  if (!value) return 'not recorded'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const deltaMs = date.getTime() - Date.now()
  const absMs = Math.abs(deltaMs)
  const minutes = Math.round(absMs / 60000)
  const hours = Math.round(absMs / 3600000)
  const days = Math.round(absMs / 86400000)
  const suffix = deltaMs < 0 ? 'ago' : 'from now'
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ${suffix}`
  if (hours < 48) return `${hours}h ${suffix}`
  return `${days}d ${suffix}`
}

function shortId(value?: string | null) {
  if (!value) return 'none'
  return value.length <= 12 ? value : `${value.slice(0, 8)}...${value.slice(-4)}`
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function numberValue(value: unknown, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function getLatestEventPayload(
  trace: { events: Array<Record<string, unknown>> } | null,
  eventType: string
) {
  const event = [...(trace?.events || [])].reverse().find((item) => item.event_type === eventType)
  return event?.event_payload as Record<string, unknown> | undefined
}

function getExecutionPayload(trace: { events: Array<Record<string, unknown>> } | null) {
  return [...(trace?.events || [])]
    .reverse()
    .find((item) => item.event_type === 'loop.executed' || item.event_type === 'loop.shadow')
    ?.event_payload as Record<string, unknown> | undefined
}

function getExecutionMode(trace: { events: Array<Record<string, unknown>> } | null) {
  const mode = getExecutionPayload(trace)?.execution_mode
  return typeof mode === 'string' ? mode : 'unknown'
}

function getStatusTone(value?: string | null): PrimitiveTone {
  if (!value) return 'neutral'
  if (['completed', 'ready_to_act', 'done_candidate', 'idle', 'shadow'].includes(value))
    return 'success'
  if (['yielding', 'waiting_for_human', 'waiting_for_ai', 'needs_follow_up'].includes(value)) {
    return 'warning'
  }
  if (['blocked', 'escalate', 'failed', 'error'].includes(value)) return 'danger'
  return 'neutral'
}

function matchesStateFilter(session: AgentRuntimeSessionPreview, filter: StateFilter) {
  if (filter === 'all') return true
  const decision = session.decision_state || ''
  const status = session.status || ''
  const lock = session.lock_status || ''
  if (filter === 'active') return status === 'active' && !session.awaiting_input
  if (filter === 'waiting') {
    return (
      session.awaiting_input ||
      lock === 'yielding' ||
      ['yielding', 'waiting_for_human', 'waiting_for_ai', 'needs_follow_up'].includes(decision)
    )
  }
  if (filter === 'completed') return status === 'completed' || decision === 'done_candidate'
  if (filter === 'blocked') {
    return status === 'failed' || ['blocked', 'escalate', 'failed', 'error'].includes(decision)
  }
  return true
}

function getSourceFilterKey(session: AgentRuntimeSessionPreview): SourceFilter {
  if (session.session_type === 'chat' || session.source_entity_type === 'chat_thread') return 'chat'
  if (session.session_type === 'task' || session.source_entity_type === 'task') return 'task'
  if (session.session_type === 'chore' || session.source_entity_type === 'chore') return 'chore'
  return 'all'
}

function explainDecisionState(value?: string | null) {
  switch (value) {
    case 'ready_to_act':
      return 'SARA believes the session has enough context and permission to do the next action.'
    case 'needs_follow_up':
      return 'SARA needs another check, missing context, or a later continuation before final action.'
    case 'waiting_for_human':
      return 'SARA is waiting for a human answer before it can continue safely.'
    case 'waiting_for_ai':
      return 'SARA is waiting for another AI worker or delegated item.'
    case 'done_candidate':
      return 'SARA thinks the work may be complete and is ready for review/finalization.'
    case 'blocked':
      return 'SARA cannot continue until a blocker is resolved.'
    default:
      return 'The runtime has not recorded a specific decision state for this session.'
  }
}

function explainWorkerState(value?: string | null) {
  switch (value) {
    case 'processing':
      return 'A worker currently owns the session lease and is executing it.'
    case 'yielding':
      return 'The worker yielded intentionally; the session is waiting for input or a future retry.'
    case 'idle':
      return 'No worker is currently processing this session.'
    default:
      return 'No worker state was recorded.'
  }
}

function formatToolKey(value?: string | null) {
  if (!value) return 'Unknown tool'
  return value
    .replace(/^runtime\./, 'Runtime ')
    .replace(/_/g, ' ')
    .replace(/\./g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase())
}

function compactJson(value: unknown, max = 180) {
  if (value === null || value === undefined) return ''
  const raw = typeof value === 'string' ? value : JSON.stringify(value)
  if (!raw) return ''
  return raw.length > max ? `${raw.slice(0, max)}...` : raw
}

/** A state word. Only a known state carries a glyph; a neutral word stays a plain chip. */
function StateBadge({ tone, children }: { tone: PrimitiveTone; children: string }) {
  return (
    <Badge size="xs" tone={tone} icon={tone === 'neutral' ? false : undefined}>
      {children}
    </Badge>
  )
}

function SummaryCard({
  label,
  value,
  detail,
  help,
  tone = 'neutral',
}: {
  label: string
  value: string
  detail?: string
  help?: string
  tone?: PrimitiveTone
}) {
  const isNumber = /^[\d—]/.test(value)
  return (
    <StatTile
      size="sm"
      label={label}
      // A number stands for itself; a state word is a chip. Only a known state carries a glyph.
      tone={isNumber ? tone : undefined}
      value={isNumber ? value : <StateBadge tone={tone}>{value}</StateBadge>}
      hint={detail}
      info={help ? <InfoTip title={label} body={help} /> : undefined}
    />
  )
}

function ErrorList({ errors }: { errors: DetailErrors }) {
  const entries = Object.entries(errors).filter(([, message]) => Boolean(message))
  if (!entries.length) return null

  return (
    <Alert tone="warning" icon="status.warning" title="Some runtime panels could not load.">
      {entries.map(([key, message]) => (
        <p key={key} className={ops.meta}>
          <span className={ops.strong}>{key}:</span> {message}
        </p>
      ))}
    </Alert>
  )
}

function IdLine({ label, value }: { label: string; value?: string | null }) {
  if (!value) return null
  return (
    <div className={ops.idLine}>
      <span className={ops.meta}>{label}</span>
      <code className={cn(ops.meta, ops.mono)} title={value}>
        {value}
      </code>
    </div>
  )
}

/** One collapsed payload. Several of them stay one list, so the edges line up. */
function JsonDetails({ title, value }: { title: string; value: unknown }) {
  return (
    <AccordionItem value={title}>
      <AccordionTrigger>{title}</AccordionTrigger>
      <AccordionContent>
        <JsonBlock value={value} label={title} />
      </AccordionContent>
    </AccordionItem>
  )
}

type HumanTraceItem = {
  id: string
  at?: string | null
  title: string
  summary: string
  kind: 'trigger' | 'preparation' | 'decision' | 'tool' | 'result' | 'wait' | 'error'
  detail?: unknown
  debugLabel?: string
}

function toneForTraceKind(kind: HumanTraceItem['kind']): PrimitiveTone {
  if (kind === 'error') return 'danger'
  if (kind === 'wait') return 'warning'
  if (kind === 'decision' || kind === 'result') return 'success'
  return 'neutral'
}

function eventToTraceItem(event: Record<string, unknown>, index: number): HumanTraceItem {
  const payload = asRecord(event.event_payload)
  const eventType = String(event.event_type || 'event')
  const createdAt = typeof event.created_at === 'string' ? event.created_at : null
  if (eventType === 'loop.decision') {
    return {
      id: String(event.id || `event-${index}`),
      at: createdAt,
      kind: 'decision',
      title: 'Runtime decision',
      summary: `${String(payload.decision_state || 'unknown')}: ${String(
        payload.recommended_next_step || 'No next step recorded.'
      )}`,
      detail: payload,
      debugLabel: eventType,
    }
  }
  if (eventType === 'loop.executed' || eventType === 'loop.shadow') {
    const actions = Array.isArray(payload.executed_actions) ? payload.executed_actions.length : 0
    return {
      id: String(event.id || `event-${index}`),
      at: createdAt,
      kind: 'result',
      title: eventType === 'loop.shadow' ? 'Shadow run finished' : 'Live run finished',
      summary: `${actions} action${actions === 1 ? '' : 's'} recorded. Next: ${String(
        payload.recommended_next_step || 'not recorded'
      )}`,
      detail: payload,
      debugLabel: eventType,
    }
  }
  if (eventType.includes('error') || eventType.includes('force_yield')) {
    return {
      id: String(event.id || `event-${index}`),
      at: createdAt,
      kind: 'error',
      title: eventType.replace(/\./g, ' '),
      summary: String(payload.message || payload.error_class || compactJson(payload) || eventType),
      detail: payload,
      debugLabel: eventType,
    }
  }
  if (eventType.includes('ask') || eventType.includes('wake')) {
    return {
      id: String(event.id || `event-${index}`),
      at: createdAt,
      kind: 'wait',
      title: eventType.replace(/\./g, ' '),
      summary: String(payload.reason || payload.reply_body || compactJson(payload) || eventType),
      detail: payload,
      debugLabel: eventType,
    }
  }
  return {
    id: String(event.id || `event-${index}`),
    at: createdAt,
    kind: 'preparation',
    title: eventType.replace(/\./g, ' '),
    summary: compactJson(payload) || 'Runtime event recorded.',
    detail: payload,
    debugLabel: eventType,
  }
}

function stepToTraceItem(step: AgentRuntimeStep, index: number): HumanTraceItem {
  const isRuntimeDecision = step.tool_key === 'runtime.decision'
  const result = asRecord(step.result_json)
  const input = asRecord(step.normalized_input_json || step.input_json)
  if (isRuntimeDecision) {
    return {
      id: step.id || `step-${index}`,
      at: step.created_at,
      kind: 'decision',
      title: 'SARA evaluated what to do next',
      summary: `${String(result.decision_state || 'unknown')}: ${String(
        result.recommended_next_step || 'No next step recorded.'
      )}`,
      detail: { input, result, error: step.error_json },
      debugLabel: step.tool_key,
    }
  }
  return {
    id: step.id || `step-${index}`,
    at: step.created_at,
    kind: step.result_status === 'error' ? 'error' : 'tool',
    title: `Tool used: ${formatToolKey(step.tool_key)}`,
    summary: `${step.handler_kind.replace(/_/g, ' ')} · ${step.result_status || 'unknown'}${
      step.latency_ms ? ` · ${step.latency_ms}ms` : ''
    }`,
    detail: {
      input,
      result: step.result_json,
      error: step.error_json,
      action_log_id: step.action_log_id,
    },
    debugLabel: step.tool_key,
  }
}

function buildHumanTrace(params: {
  selectedSession: AgentRuntimeSessionPreview | null
  trace: {
    session: Record<string, unknown>
    events: Array<Record<string, unknown>>
    context_blocks: Array<Record<string, unknown>>
    context_blocks_total?: number | null
    asks: Array<Record<string, unknown>>
    runs: AgentRuntimeRun[]
    steps: AgentRuntimeStep[]
  } | null
  runLedger: AgentRuntimeRun[]
  stepLedger: AgentRuntimeStep[]
}): HumanTraceItem[] {
  const { selectedSession, trace, runLedger, stepLedger } = params
  const items: HumanTraceItem[] = []
  if (selectedSession) {
    items.push({
      id: 'session-trigger',
      at: selectedSession.created_at || selectedSession.updated_at,
      kind: 'trigger',
      title: `${formatSourceType(selectedSession.source_entity_type)} triggered SARA`,
      summary: selectedSession.source_label
        ? `${selectedSession.source_label}${selectedSession.source_summary ? ` · ${selectedSession.source_summary}` : ''}`
        : `${selectedSession.source_entity_type} ${shortId(selectedSession.source_entity_id)}`,
      detail: {
        session_type: selectedSession.session_type,
        source_entity_type: selectedSession.source_entity_type,
        source_entity_id: selectedSession.source_entity_id,
      },
      debugLabel: 'session',
    })
  }

  if (trace?.context_blocks?.length) {
    items.push({
      id: 'context-prepared',
      at: trace.context_blocks[trace.context_blocks.length - 1]?.created_at as string | undefined,
      kind: 'preparation',
      title: 'Context prepared',
      summary: `${trace.context_blocks.length} context block${
        trace.context_blocks.length === 1 ? '' : 's'
      } returned; ${trace.context_blocks_total ?? 'unknown'} total stored for this session.`,
      detail: trace.context_blocks.map((block) => ({
        block_type: block.block_type,
        generation: block.generation,
        metadata: block.metadata,
        created_at: block.created_at,
      })),
      debugLabel: 'context_blocks',
    })
  }

  for (const run of runLedger) {
    items.push({
      id: `run-${run.id}`,
      at: run.started_at,
      kind: 'preparation',
      title: `${run.execution_mode === 'live' ? 'Live' : 'Shadow'} run started`,
      summary: `Run type ${run.run_type}. Previous decision: ${run.decision_state_before || 'none'}.`,
      detail: run,
      debugLabel: 'agent_session_run',
    })
  }

  for (const [index, event] of (trace?.events || []).entries()) {
    items.push(eventToTraceItem(event, index))
  }

  for (const [index, step] of stepLedger.entries()) {
    items.push(stepToTraceItem(step, index))
  }

  return items.sort((a, b) => {
    const aTime = a.at ? new Date(a.at).getTime() : 0
    const bTime = b.at ? new Date(b.at).getTime() : 0
    return aTime - bTime
  })
}

export default function RuntimeSystemPage() {
  const t = useTranslations('operations.sessionSource')
  const [sessions, setSessions] = useState<AgentRuntimeSessionPreview[]>([])
  const [selectedSessionId, setSelectedSessionId] = useState('')
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all')
  const [stateFilter, setStateFilter] = useState<StateFilter>('all')
  const [tab, setTab] = useState<RuntimeTab>('Overview')
  const [loading, setLoading] = useState(false)
  const [sessionError, setSessionError] = useState<string | null>(null)
  const [detailErrors, setDetailErrors] = useState<DetailErrors>({})
  const [promptPreview, setPromptPreview] = useState<{
    resolved?: {
      system_core_prompt?: string
      task_global_prompt?: string | null
      task_protocol_overlay?: string | null
      user_overlay_prompt?: string | null
      hat_prompt_injection?: string | null
      hat_agent_overlay?: string | null
      final_prompt?: string
    }
    injection_hash?: string
    hat_injection_hash?: string
    prompt_segments?: Array<{ slot: string; text: string }>
    effective_policy_id?: string | null
    effective_model_config_id?: string | null
    effective_capabilities?: Record<string, unknown> | null
  } | null>(null)
  const [tools, setTools] = useState<Array<Record<string, unknown>>>([])
  const [toolRegistry, setToolRegistry] = useState<{
    catalog: AgentRuntimeToolCatalogItem[]
    session_tools: Array<Record<string, unknown>>
    current_surface?: Array<Record<string, unknown>>
    latest_run_tool_snapshot?: Record<string, unknown> | null
    used_step_tools?: string[]
    diagnostics?: Record<string, unknown>
  } | null>(null)
  const [capabilities, setCapabilities] = useState<{
    effective_policy_id?: string | null
    effective_model_config_id?: string | null
    effective_capabilities?: Record<string, unknown> | null
    tool_matrix?: Array<Record<string, unknown>>
  } | null>(null)
  const [trace, setTrace] = useState<{
    content_restricted?: boolean
    session: Record<string, unknown>
    events: Array<Record<string, unknown>>
    context_blocks: Array<Record<string, unknown>>
    context_blocks_total?: number | null
    asks: Array<Record<string, unknown>>
    runs: AgentRuntimeRun[]
    steps: AgentRuntimeStep[]
  } | null>(null)
  const [runDetails, setRunDetails] = useState<AgentRuntimeRun[]>([])
  const [stepDetails, setStepDetails] = useState<AgentRuntimeStep[]>([])
  const [latestTaskResult, setLatestTaskResult] = useState<TaskResult | null>(null)
  const [latestTaskResultValidation, setLatestTaskResultValidation] =
    useState<TaskResultValidation | null>(null)
  const [processing, setProcessing] = useState(false)
  const [confirmingProcess, setConfirmingProcess] = useState(false)
  const [lastProcessResult, setLastProcessResult] = useState<Record<string, unknown> | null>(null)

  const selectedSession = useMemo(
    () => sessions.find((session) => session.id === selectedSessionId) || null,
    [sessions, selectedSessionId]
  )
  const sourceCounts = useMemo(() => {
    const counts: Record<SourceFilter, number> = {
      all: sessions.length,
      chat: 0,
      task: 0,
      chore: 0,
    }
    for (const session of sessions) {
      const key = getSourceFilterKey(session)
      if (key !== 'all') counts[key] += 1
    }
    return counts
  }, [sessions])
  const filteredSessions = useMemo(
    () =>
      sessions.filter((session) => {
        const sourceMatches =
          sourceFilter === 'all' ? true : getSourceFilterKey(session) === sourceFilter
        return sourceMatches && matchesStateFilter(session, stateFilter)
      }),
    [sessions, sourceFilter, stateFilter]
  )

  const sessionJson = asRecord(trace?.session || {})
  const decisionPayload = useMemo(
    () => getLatestEventPayload(trace, 'loop.decision') || {},
    [trace]
  )
  const executionPayload = useMemo(() => getExecutionPayload(trace) || {}, [trace])
  const promptSegments = promptPreview?.prompt_segments || []
  const runLedger = runDetails.length ? runDetails : trace?.runs || []
  const stepLedger = stepDetails.length ? stepDetails : trace?.steps || []
  const latestRun = runLedger[0] || null
  const latestRunSteps = latestRun
    ? stepLedger.filter((step) => step.run_id === latestRun.id)
    : stepLedger
  const toolCatalog = toolRegistry?.catalog || []
  const sessionTools = toolRegistry?.session_tools || tools
  const latestRunToolSnapshot = toolRegistry?.latest_run_tool_snapshot || null
  const usedStepTools = toolRegistry?.used_step_tools || []
  const toolDiagnostics = toolRegistry?.diagnostics || null
  const executionMode = getExecutionMode(trace)
  const executedActions = Array.isArray(executionPayload.executed_actions)
    ? executionPayload.executed_actions
    : []
  const mutationTools = sessionTools.filter((tool) => tool.read_only === false)
  const blockedTools = sessionTools.filter((tool) => String(tool.status) === 'blocked')
  const availableTools = sessionTools.filter((tool) => String(tool.status) === 'available')
  const humanTrace = useMemo(
    () => buildHumanTrace({ selectedSession, trace, runLedger, stepLedger }),
    [selectedSession, trace, runLedger, stepLedger]
  )
  const hasExplicitTraceEvents = Boolean(trace?.events?.length)
  const hasToolStepLedger = Boolean(stepLedger.length)

  const loadSessions = async () => {
    try {
      setLoading(true)
      setSessionError(null)
      const response = await listAgentRuntimeSessions({ limit: 100 })
      setSessions(response.sessions)
      if (!response.sessions.length) {
        setSelectedSessionId('')
        return
      }
      if (!selectedSessionId || !response.sessions.some((item) => item.id === selectedSessionId)) {
        setSelectedSessionId(response.sessions[0].id)
      }
    } catch (error) {
      setSessionError(error instanceof Error ? error.message : 'Failed to load runtime sessions')
    } finally {
      setLoading(false)
    }
  }

  const loadDetails = async (
    sessionId: string,
    sessionMeta: AgentRuntimeSessionPreview | null = selectedSession
  ) => {
    setDetailErrors({})
    setPromptPreview(null)
    setTools([])
    setCapabilities(null)
    setTrace(null)
    setToolRegistry(null)
    setRunDetails([])
    setStepDetails([])
    setLatestTaskResult(null)
    setLatestTaskResultValidation(null)

    const isTaskRuntime =
      sessionMeta?.session_type === 'task' && sessionMeta.source_entity_type === 'task'
    const requests = {
      ...(isTaskRuntime
        ? {
            prompt: getAgentRuntimePromptPreview(sessionId),
            tools: getAgentRuntimeTools(sessionId),
            capabilities: getAgentRuntimeCapabilities(sessionId),
            toolRegistry: getAgentRuntimeToolRegistry(sessionId),
          }
        : {}),
      trace: getAgentRuntimeTrace(sessionId),
      runs: getAgentRuntimeRuns(sessionId),
    }

    const results = await Promise.allSettled(
      Object.entries(requests).map(async ([key, promise]) => {
        const value = await promise
        return { key: key as Exclude<DetailKey, 'task'>, value }
      })
    )

    const nextErrors: DetailErrors = {}
    for (const result of results) {
      if (result.status === 'rejected') {
        continue
      }

      const { key, value } = result.value
      if (key === 'prompt') setPromptPreview(value as any)
      if (key === 'tools') setTools((value as { tools: Array<Record<string, unknown>> }).tools)
      if (key === 'capabilities') setCapabilities(value as any)
      if (key === 'trace') setTrace(value as any)
      if (key === 'toolRegistry') setToolRegistry(value as any)
      if (key === 'runs') setRunDetails((value as { runs: AgentRuntimeRun[] }).runs)
    }

    const rejectedResults = results
      .map((result, index) => ({ result, key: Object.keys(requests)[index] as DetailKey }))
      .filter((entry) => entry.result.status === 'rejected') as Array<{
      key: DetailKey
      result: PromiseRejectedResult
    }>
    for (const { key, result } of rejectedResults) {
      nextErrors[key] = result.reason instanceof Error ? result.reason.message : 'Request failed'
    }

    if (sessionMeta?.source_entity_type === 'task' && sessionMeta.source_entity_id) {
      try {
        const agentId = sessionMeta.agent_id || undefined
        const taskResults = await getTaskResults(sessionMeta.source_entity_id)
        const latestResult = taskResults[0] || null
        const validation = latestResult
          ? await getTaskResultValidation(sessionMeta.source_entity_id, latestResult.id, agentId)
          : null
        setLatestTaskResult(latestResult)
        setLatestTaskResultValidation(validation)
      } catch (error) {
        nextErrors.task =
          error instanceof Error ? error.message : 'Failed to load linked task result'
      }
    }

    setDetailErrors(nextErrors)
  }

  useEffect(() => {
    void loadSessions()
  }, [])

  useEffect(() => {
    if (!filteredSessions.length) {
      setSelectedSessionId('')
      return
    }
    if (!filteredSessions.some((session) => session.id === selectedSessionId)) {
      setSelectedSessionId(filteredSessions[0].id)
    }
  }, [filteredSessions, selectedSessionId])

  useEffect(() => {
    if (!selectedSessionId || !selectedSession?.agent_id) return
    void loadDetails(selectedSessionId, selectedSession)
  }, [selectedSessionId, selectedSession?.agent_id])

  const handleProcessNow = async () => {
    setConfirmingProcess(false)
    if (!selectedSessionId) return

    try {
      setProcessing(true)
      setSessionError(null)
      const response = await processAgentRuntimeSession(selectedSessionId)
      setLastProcessResult(response.result || null)
      await loadSessions()
      await loadDetails(selectedSessionId, selectedSession)
    } catch (error) {
      setSessionError(error instanceof Error ? error.message : 'Failed to process session')
    } finally {
      setProcessing(false)
    }
  }

  const copySelectedSessionId = async () => {
    if (!selectedSessionId) return
    await navigator.clipboard?.writeText(selectedSessionId)
  }

  return (
    <OperationsPage
      wide
      title="Runtime Cockpit"
      description="Human-readable view of SARA agent sessions: where a run started, what context was prepared, which decisions/tools were recorded, and what raw debug evidence exists."
      actions={
        <>
          <Button
            variant="neutral"
            size="sm"
            leadingIcon="action.refresh"
            onClick={loadSessions}
            loading={loading}
          >
            Refresh
          </Button>
          <Button
            size="sm"
            leadingIcon="action.run"
            onClick={() => setConfirmingProcess(true)}
            disabled={!selectedSessionId || selectedSession?.session_type !== 'task'}
            loading={processing}
            title={
              selectedSession?.session_type === 'task'
                ? 'Manually process this task runtime session now.'
                : 'Manual processing is currently only implemented for task sessions.'
            }
          >
            Process Session
          </Button>
          <Button variant="neutral" size="sm" asChild>
            <Link href="/settings/ai/prompts">Prompt Builder</Link>
          </Button>
          <Button variant="neutral" size="sm" asChild>
            <Link href="/operations/runtime/runs">All Runs</Link>
          </Button>
        </>
      }
    >
      <AlertDialog open={confirmingProcess} onOpenChange={setConfirmingProcess}>
        <AlertDialogContent
          title="Process this runtime session now?"
          description="This may execute live task actions when the session policy allows live execution."
          cancelLabel="Cancel"
          confirmLabel="Process Session"
          confirmTone="primary"
          onConfirm={() => void handleProcessNow()}
        />
      </AlertDialog>

      {sessionError ? (
        <Alert tone="danger" icon="status.danger" description={sessionError} />
      ) : null}

      <ErrorList errors={detailErrors} />

      {lastProcessResult ? (
        <Alert
          tone="success"
          icon="status.success"
          description={`Last manual process: ${String(
            lastProcessResult.execution_mode || 'unknown'
          )} · ${String(lastProcessResult.decision_state || 'unknown')}${
            lastProcessResult.action_log_id
              ? ` · action_log ${String(lastProcessResult.action_log_id)}`
              : ''
          }`}
        />
      ) : null}

      <div className={ops.cockpit}>
        <PanelCard title="Sessions" icon="entity.workflow">
          <div className={ops.stack}>
            <div className={ops.helpLabel}>
              <span className={ops.fieldLabel}>Trigger filter</span>
              <InfoTip
                title="Trigger filter"
                body="Filter sessions by where the agent run came from. Chat sessions explain chat replies, task sessions explain task work, and chore sessions will show background chore runs once those sessions exist."
              />
            </div>
            <div className={ops.row}>
              {SOURCE_FILTERS.map((filter) => (
                <Button
                  key={filter.key}
                  type="button"
                  variant="neutral"
                  size="xs"
                  title={filter.help}
                  aria-pressed={sourceFilter === filter.key}
                  leadingIcon={
                    filter.key === 'chat'
                      ? 'navigation.chat'
                      : filter.key === 'task'
                        ? 'navigation.tasks'
                        : undefined
                  }
                  onClick={() => setSourceFilter(filter.key)}
                >
                  {`${filter.label} ${sourceCounts[filter.key]}`}
                </Button>
              ))}
            </div>
          </div>
          <SelectField
            label="State filter"
            info={
              <InfoTip
                title="State filter"
                body="Filter by runtime state. Use Waiting to find sessions that yielded, Completed to inspect finished runs, and Blocked to debug errors or policy stops."
              />
            }
            value={stateFilter}
            onValueChange={(value) => setStateFilter(value as StateFilter)}
            options={STATE_FILTERS.map((filter) => ({ value: filter.key, label: filter.label }))}
          />

          {loading && !sessions.length ? (
            <LoadingRows label="Loading sessions" rows={8} />
          ) : filteredSessions.length === 0 ? (
            <StateNotice
              kind="filteredEmpty"
              message="No runtime sessions match the selected trigger/state filters."
            />
          ) : (
            <ul className={ops.sessionList}>
              {filteredSessions.map((session) => (
                <li key={session.id} data-selected={selectedSessionId === session.id || undefined}>
                  <ListRow
                    divider="none"
                    selected={selectedSessionId === session.id}
                    onClick={() => setSelectedSessionId(session.id)}
                    title={`${formatSourceType(session.source_entity_type)}: ${
                      session.content_restricted ? t('privateChat') : session.source_label || 'Untitled'
                    }`}
                    meta={
                      <>
                        <StateBadge tone={getStatusTone(session.decision_state)}>
                          {session.decision_state || 'idle'}
                        </StateBadge>{' '}
                        {session.agent_label} ·{' '}
                        <span title={explainDecisionState(session.decision_state)}>
                          {formatSessionState(session.status)}
                        </span>{' '}
                        ·{' '}
                        <span title={explainWorkerState(session.lock_status)}>
                          {formatWorkerState(session.lock_status)}
                        </span>{' '}
                        ·{' '}
                        <span title={formatDateTime(session.updated_at)}>
                          Updated {formatRelativeTime(session.updated_at)}
                        </span>
                      </>
                    }
                  >
                    {session.source_summary ? (
                      <span className={cn(ops.meta, ops.truncate)} title={session.source_summary}>
                        {session.source_summary}
                      </span>
                    ) : null}
                    {session.focus_subtask_title ? (
                      <span
                        className={cn(ops.meta, ops.truncate)}
                        title={session.focus_subtask_title}
                      >
                        Focus: {session.focus_subtask_title}
                      </span>
                    ) : null}
                    <ForcedYieldReasonNotice
                      compact
                      reason={session.last_forced_yield_reason}
                      status={session.status}
                      awaitingInput={session.awaiting_input}
                      nextRecheckAt={session.next_recheck_at}
                    />
                  </ListRow>
                  <div className={ops.sessionDebug}>
                    <Accordion type="multiple" variant="plain">
                      <AccordionItem value="ids">
                        <AccordionTrigger>
                          <span className={ops.meta}>Debug IDs</span>
                        </AccordionTrigger>
                        <AccordionContent>
                          <IdLine label="Session" value={session.id} />
                          <IdLine label="Source" value={session.source_entity_id} />
                          <IdLine label="Agent" value={session.agent_id} />
                          <IdLine label="Active run" value={session.active_run_id} />
                        </AccordionContent>
                      </AccordionItem>
                    </Accordion>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </PanelCard>

        <div className={ops.stackLoose}>
          <PanelCard title="Selected Runtime State" icon="navigation.activity">
            {selectedSession ? (
              <>
                {selectedSession.content_restricted || trace?.content_restricted ? (
                  <Alert description={t('restricted')} />
                ) : null}
                <MetricGrid>
                  <SummaryCard
                    label="Decision"
                    value={selectedSession.decision_state || 'idle'}
                    detail={String(
                      decisionPayload.recommended_next_step || 'No next step recorded.'
                    )}
                    help="The runtime decision is SARA's current state for this session: ready, waiting, blocked, or completed. It is based on task/chat state, policy, context, and previous run results."
                    tone={getStatusTone(selectedSession.decision_state)}
                  />
                  <SummaryCard
                    label="Execution"
                    value={executionMode}
                    help="Live means the runtime may write through approved tools. Shadow means the run only simulates or records what would happen."
                    detail={
                      executionMode === 'live'
                        ? 'Runtime may write through approved tools.'
                        : executionMode === 'shadow'
                          ? 'Preview-only run; no task writes.'
                          : 'No execution event recorded.'
                    }
                    tone={getStatusTone(executionMode)}
                  />
                  <SummaryCard
                    label="Worker"
                    value={formatWorkerState(selectedSession.lock_status)}
                    help="Shows whether a backend worker is currently processing the session, yielded it, or left it idle for the next heartbeat/manual trigger."
                    detail={selectedSession.awaiting_input ? 'Waiting for input.' : 'Not waiting.'}
                    tone={getStatusTone(selectedSession.lock_status)}
                  />
                  <SummaryCard
                    label="Latest Run"
                    value={latestRun?.stop_reason || latestRun?.decision_state_after || 'none'}
                    help="The newest run ledger entry. It records when a runtime pass started/finished, the execution mode, stop reason, token usage, and errors."
                    detail={
                      latestRun
                        ? formatDateTime(latestRun.finished_at || latestRun.started_at)
                        : undefined
                    }
                    tone={getStatusTone(latestRun?.decision_state_after || latestRun?.stop_reason)}
                  />
                </MetricGrid>
                <ForcedYieldReasonNotice
                  reason={selectedSession.last_forced_yield_reason}
                  status={selectedSession.status}
                  awaitingInput={selectedSession.awaiting_input}
                  nextRecheckAt={selectedSession.next_recheck_at}
                />
                <div className={ops.stackTight}>
                  <div className={ops.row}>
                    <Badge size="xs" icon={false}>
                      {formatSourceType(selectedSession.source_entity_type)}
                    </Badge>
                    <span className={ops.strong}>
                      {selectedSession.content_restricted ? t('privateChat') : selectedSession.source_label || 'Untitled source'}
                    </span>
                    {selectedSession.source_summary ? (
                      <span className={ops.meta}>{selectedSession.source_summary}</span>
                    ) : null}
                  </div>
                  {selectedSession.session_type === 'routine' ||
                  selectedSession.session_type === 'task' ? (
                    <div data-testid="session-source-line" className={ops.meta}>
                      {selectedSession.session_type === 'task'
                        ? t('taskSource', {
                            title: selectedSession.source_label ?? selectedSession.source_entity_id,
                          })
                        : t('source', {
                            label: selectedSession.source_label ?? selectedSession.source_entity_id,
                          })}
                      {selectedSession.source_principal_label
                        ? t('principal', { name: selectedSession.source_principal_label })
                        : selectedSession.session_type === 'task'
                          ? t('principalMissing')
                          : ''}
                    </div>
                  ) : null}
                  <p className={ops.meta}>
                    Triggered by a {selectedSession.session_type} session. Updated{' '}
                    {formatRelativeTime(selectedSession.updated_at)}.
                  </p>
                </div>
                <div className={ops.disclosureLine}>
                  <Accordion type="multiple" variant="plain">
                    <AccordionItem value="ids">
                      <AccordionTrigger>Debug IDs and hashes</AccordionTrigger>
                      <AccordionContent>
                        <div className={ops.idGrid}>
                          <IdLine label="Session" value={selectedSession.id} />
                          <IdLine label="Agent" value={selectedSession.agent_id} />
                          <IdLine label="Source" value={selectedSession.source_entity_id} />
                          <IdLine label="Active run" value={selectedSession.active_run_id} />
                        </div>
                      </AccordionContent>
                    </AccordionItem>
                  </Accordion>
                  <InfoTip
                    title="Debug IDs and hashes"
                    body="These values are useful for developers when joining database rows or logs. They are hidden by default because they do not explain behavior to a normal human user."
                  />
                </div>
                <div className={ops.row}>
                  <Button
                    variant="neutral"
                    size="sm"
                    leadingIcon="action.copy"
                    onClick={copySelectedSessionId}
                  >
                    Copy session id
                  </Button>
                  {selectedSession.source_href ? (
                    <Button variant="neutral" size="sm" asChild>
                      <Link href={selectedSession.source_href}>Open source</Link>
                    </Button>
                  ) : null}
                </div>
              </>
            ) : loading ? (
              <LoadingRows label="Loading sessions" />
            ) : (
              <StateNotice kind="empty" message="Select a session to inspect it." />
            )}
          </PanelCard>

          <Tabs value={tab} onValueChange={(value) => setTab(value as RuntimeTab)} size="sm">
            <TabsList aria-label="Runtime Cockpit">
              {TABS.map((item) => (
                <TabsTrigger key={item} value={item} title={TAB_HELP[item]}>
                  {item}
                </TabsTrigger>
              ))}
            </TabsList>

            <TabsContent value="Overview">
              <div className={ops.overview}>
                <PanelCard title="What Happened" icon="status.success">
                  <SummaryCard
                    label="Recommended next step"
                    value={String(decisionPayload.recommended_next_step || 'not recorded')}
                    detail={String(decisionPayload.reason || decisionPayload.summary || '')}
                    tone={getStatusTone(selectedSession?.decision_state)}
                  />
                  <SummaryCard
                    label="Executed actions"
                    value={`${executedActions.length}`}
                    detail={
                      executedActions.length
                        ? 'Actions are listed in the raw execution payload.'
                        : 'No executed actions recorded for the latest run.'
                    }
                    tone={executedActions.length ? 'warning' : 'neutral'}
                  />
                  <SummaryCard
                    label="Latest result"
                    value={latestTaskResult?.status || 'none'}
                    detail={latestTaskResult?.title || 'No task result recorded for this session.'}
                    tone={getStatusTone(latestTaskResult?.status)}
                  />
                  {latestTaskResultValidation ? (
                    <Card size="sm">
                      <p className={ops.strong}>
                        Result validation:{' '}
                        {latestTaskResultValidation.is_valid ? 'ready to finalize' : 'needs work'}
                      </p>
                      <p className={ops.meta}>
                        {latestTaskResultValidation.reasons.join(' · ') || 'No validation reasons.'}
                      </p>
                    </Card>
                  ) : null}
                </PanelCard>

                <PanelCard title="Why SARA Behaved This Way" icon="navigation.activity">
                  <MetricGrid columns={2}>
                    <SummaryCard
                      label="Prompt layers"
                      value={`${promptSegments.length}`}
                      detail={`${promptPreview?.resolved?.final_prompt?.length || 0} final prompt chars`}
                    />
                    <SummaryCard
                      label="Context blocks"
                      value={trace ? `${trace.context_blocks.length}` : '—'}
                      detail={
                        trace
                          ? `Returned of ${trace.context_blocks_total ?? 'unknown'} stored for this session.`
                          : 'Trace not loaded.'
                      }
                    />
                    <SummaryCard
                      label="Policy"
                      value={promptPreview?.effective_policy_id ? 'resolved' : 'not shown'}
                      detail={promptPreview?.effective_policy_id || undefined}
                    />
                    <SummaryCard
                      label="Model config"
                      value={promptPreview?.effective_model_config_id ? 'resolved' : 'not shown'}
                      detail={
                        promptPreview?.effective_model_config_id ||
                        selectedSession?.model_id ||
                        undefined
                      }
                    />
                  </MetricGrid>
                </PanelCard>

                <PanelCard title="Tool Scope" icon="entity.tool">
                  <MetricGrid columns={3}>
                    <SummaryCard
                      label="Available"
                      value={`${availableTools.length}`}
                      tone="success"
                    />
                    <SummaryCard
                      label="Blocked"
                      value={`${blockedTools.length}`}
                      tone={blockedTools.length ? 'warning' : 'neutral'}
                    />
                    <SummaryCard
                      label="Can mutate"
                      value={`${mutationTools.length}`}
                      detail="Mutation-capable tools require extra attention."
                      tone={mutationTools.length ? 'warning' : 'success'}
                    />
                  </MetricGrid>
                </PanelCard>

                <PanelCard title="Safety State" icon="entity.policy">
                  <MetricGrid columns={2}>
                    <SummaryCard
                      label="Awaiting input"
                      value={String(selectedSession?.awaiting_input || false)}
                      tone={selectedSession?.awaiting_input ? 'warning' : 'success'}
                    />
                    <SummaryCard
                      label="Next re-entry"
                      value={selectedSession?.next_recheck_at ? 'scheduled' : 'not scheduled'}
                      detail={formatDateTime(selectedSession?.next_recheck_at)}
                    />
                    <SummaryCard
                      label="Lock"
                      value={selectedSession?.lock_status || 'unknown'}
                      tone={getStatusTone(selectedSession?.lock_status)}
                    />
                    <SummaryCard
                      label="Open asks"
                      value={`${trace?.asks?.filter((ask) => ask.status === 'open').length || 0}`}
                      tone={
                        trace?.asks?.some((ask) => ask.status === 'open') ? 'warning' : 'success'
                      }
                    />
                  </MetricGrid>
                </PanelCard>
              </div>
            </TabsContent>

            <TabsContent value="Decision Trace">
              <PanelCard title="Decision Trace" icon="navigation.activity">
                <Alert
                  tone="info"
                  title={
                    <span className={ops.helpLabel}>
                      Auditable agent flow
                      <InfoTip
                        title="What Decision Trace means"
                        body="This is not model chain-of-thought. It is the auditable runtime flow SARA recorded: trigger, context preparation, runtime decisions, tool calls, tool results, waits, and errors. If explicit decision events are missing, the page reconstructs the flow from the run/step ledger."
                      />
                    </span>
                  }
                  description={
                    <>
                      {hasExplicitTraceEvents
                        ? 'This session has explicit runtime event rows.'
                        : hasToolStepLedger
                          ? 'This session has no explicit event rows, so the timeline is reconstructed from recorded tool-call steps.'
                          : 'This session has no explicit events or tool-call steps yet.'}{' '}
                      Explicit natural-language “why this exact tool was chosen” is only shown when
                      the runtime stored it; otherwise the trace can prove what tool ran, what input
                      it got, and what result came back.
                    </>
                  }
                />

                {humanTrace.length === 0 ? (
                  <StateNotice
                    kind="empty"
                    message="No traceable runtime activity was recorded for this session yet. That means the session exists, but no event/step ledger has been written or loaded."
                  />
                ) : (
                  // The first eight entries start open; a new trace starts over.
                  <Accordion
                    key={`${selectedSessionId}-${humanTrace.length}`}
                    type="multiple"
                    defaultValue={humanTrace
                      .slice(0, 8)
                      .map((item, index) => `${item.id}-${index}`)}
                  >
                    {humanTrace.map((item, index) => (
                      <AccordionItem key={`${item.id}-${index}`} value={`${item.id}-${index}`}>
                        <AccordionTrigger
                          description={item.summary}
                          aside={
                            <span className={ops.meta} title={formatDateTime(item.at)}>
                              {formatRelativeTime(item.at)}
                            </span>
                          }
                        >
                          <span className={ops.row}>
                            <StateBadge tone={toneForTraceKind(item.kind)}>{item.kind}</StateBadge>
                            {item.title}
                          </span>
                        </AccordionTrigger>
                        <AccordionContent>
                          <div className={ops.stack}>
                            {item.debugLabel ? (
                              <p className={ops.meta}>
                                Debug source: <code className={ops.mono}>{item.debugLabel}</code>
                              </p>
                            ) : null}
                            <JsonBlock
                              value={item.detail || {}}
                              label={item.title}
                              maxHeight="md"
                            />
                          </div>
                        </AccordionContent>
                      </AccordionItem>
                    ))}
                  </Accordion>
                )}
              </PanelCard>
            </TabsContent>

            <TabsContent value="Prompt">
              <PanelCard title="Prompt Resolution" icon="entity.codeFile">
                <MetricGrid columns={5}>
                  <SummaryCard
                    label="System"
                    value={`${promptPreview?.resolved?.system_core_prompt?.length || 0} chars`}
                  />
                  <SummaryCard
                    label="Task global"
                    value={`${promptPreview?.resolved?.task_global_prompt?.length || 0} chars`}
                  />
                  <SummaryCard
                    label="Task overlay"
                    value={`${promptPreview?.resolved?.task_protocol_overlay?.length || 0} chars`}
                  />
                  <SummaryCard
                    label="User overlay"
                    value={`${promptPreview?.resolved?.user_overlay_prompt?.length || 0} chars`}
                  />
                  <SummaryCard
                    label="Final"
                    value={`${promptPreview?.resolved?.final_prompt?.length || 0} chars`}
                  />
                </MetricGrid>
                <div className={ops.stack}>
                  <p className={ops.strong}>Final prompt sent to runtime</p>
                  <CodeBlock label="Final prompt sent to runtime" maxHeight="lg" wrap>
                    {promptPreview?.resolved?.final_prompt || 'No prompt resolved yet.'}
                  </CodeBlock>
                </div>
                {promptSegments.length ? (
                  <Accordion type="multiple">
                    {promptSegments.map((segment, index) => (
                      <AccordionItem
                        key={`${segment.slot}-${index}`}
                        value={`${segment.slot}-${index}`}
                      >
                        <AccordionTrigger>{segment.slot}</AccordionTrigger>
                        <AccordionContent>
                          <CodeBlock label={segment.slot} maxHeight="md" wrap>
                            {segment.text}
                          </CodeBlock>
                        </AccordionContent>
                      </AccordionItem>
                    ))}
                  </Accordion>
                ) : null}
              </PanelCard>
            </TabsContent>

            <TabsContent value="Tools">
              <PanelCard title="Tools" icon="entity.tool">
                <HelpLabel
                  label="What tool scope shows"
                  help="This explains what SARA was allowed to call in the selected session. Available means policy allowed the tool; blocked means policy or runtime state prevented it. Mutation-capable tools can change data and deserve extra attention."
                />
                <MetricGrid columns={3}>
                  <SummaryCard
                    label="Available tools"
                    value={`${availableTools.length}`}
                    help="Tools SARA could call in this session under the effective policy."
                    tone="success"
                  />
                  <SummaryCard
                    label="Blocked tools"
                    value={`${blockedTools.length}`}
                    help="Tools that exist but were blocked by policy, missing capability, or the session state."
                    tone={blockedTools.length ? 'warning' : 'neutral'}
                  />
                  <SummaryCard
                    label="Catalog entries"
                    value={`${toolCatalog.length}`}
                    help="All active tools known to the backend registry, not necessarily allowed for this specific session."
                  />
                </MetricGrid>
                {sessionTools.length ? (
                  // Two halves side by side; on the phone they follow each other in the same order.
                  <div className={ops.columns2}>
                    {[
                      sessionTools.slice(0, Math.ceil(sessionTools.length / 2)),
                      sessionTools.slice(Math.ceil(sessionTools.length / 2)),
                    ].map((half, column) => (
                      <Accordion key={column} type="multiple">
                        {half.map((tool) => (
                          <AccordionItem key={String(tool.tool_key)} value={String(tool.tool_key)}>
                            <AccordionTrigger
                              aside={
                                <StateBadge tone={getStatusTone(String(tool.status))}>
                                  {String(tool.status)}
                                </StateBadge>
                              }
                            >
                              {String(tool.label || tool.tool_key)}
                            </AccordionTrigger>
                            <AccordionContent>
                              <div className={ops.stack}>
                                <p className={cn(ops.meta, ops.mono)}>{String(tool.tool_key)}</p>
                                <p className={ops.text}>
                                  {String(tool.reason || 'No reason recorded.')}
                                </p>
                                <JsonBlock
                                  value={tool}
                                  label={String(tool.tool_key)}
                                  maxHeight="sm"
                                />
                              </div>
                            </AccordionContent>
                          </AccordionItem>
                        ))}
                      </Accordion>
                    ))}
                  </div>
                ) : null}
                <Accordion
                  key={toolDiagnostics ? 'with-diagnostics' : 'plain'}
                  type="multiple"
                  defaultValue={['Tool scope diagnostics']}
                >
                  {toolDiagnostics ? (
                    <JsonDetails title="Tool scope diagnostics" value={toolDiagnostics} />
                  ) : null}
                  {latestRunToolSnapshot ? (
                    <JsonDetails title="Latest run tool snapshot" value={latestRunToolSnapshot} />
                  ) : null}
                  {usedStepTools.length > 0 ? (
                    <JsonDetails title="Tools used in recorded steps" value={usedStepTools} />
                  ) : null}
                  <JsonDetails title="DB tool catalog" value={toolCatalog} />
                </Accordion>
              </PanelCard>
            </TabsContent>

            <TabsContent value="Runs & Steps">
              <PanelCard title="Runs & Steps" icon="navigation.history">
                <HelpLabel
                  label="What runs and steps mean"
                  help="A run is one backend pass through the agent loop. A step is one recorded runtime action inside that pass, such as evaluating a decision, calling a tool, writing a comment, reading email, or creating a result."
                />
                <MetricGrid columns={3}>
                  <SummaryCard
                    label="Runs"
                    value={`${runLedger.length}`}
                    help="How many loop passes are recorded for the selected session."
                  />
                  <SummaryCard
                    label="Latest steps"
                    value={`${latestRunSteps.length}`}
                    help="Steps attached to the newest run, or all known steps if no run is selected."
                  />
                  <SummaryCard
                    label="Token usage"
                    value={`${numberValue(sessionJson.cumulative_prompt_tokens)} in / ${numberValue(sessionJson.cumulative_completion_tokens)} out`}
                    help="Cumulative prompt/completion tokens recorded on the session. This is useful for cost and prompt-size debugging."
                  />
                </MetricGrid>
                <Accordion type="multiple" defaultValue={['latest-steps']}>
                  {runLedger.map((run) => (
                    <AccordionItem key={run.id} value={run.id}>
                      <AccordionTrigger>
                        {run.run_type} · {run.execution_mode} ·{' '}
                        {run.decision_state_after || run.stop_reason || 'open'}
                      </AccordionTrigger>
                      <AccordionContent>
                        <JsonBlock value={run} label={run.run_type} />
                      </AccordionContent>
                    </AccordionItem>
                  ))}
                  <AccordionItem value="latest-steps">
                    <AccordionTrigger>Latest run steps</AccordionTrigger>
                    <AccordionContent>
                      <JsonBlock value={latestRunSteps} label="Latest run steps" maxHeight="lg" />
                    </AccordionContent>
                  </AccordionItem>
                </Accordion>
              </PanelCard>
            </TabsContent>

            <TabsContent value="Waiting / Resume">
              <PanelCard title="Waiting / Resume" icon="status.paused">
                <div className={ops.grid2}>
                  <div className={ops.stack}>
                    <HelpLabel
                      label="Ask / resume state"
                      help="Open asks are places where SARA yielded because it needed human input or another dependency. Resume payloads tell the runtime how to continue safely later."
                    />
                    <JsonBlock value={trace?.asks || []} label="Ask / resume state" />
                  </div>
                  <div className={ops.stack}>
                    <HelpLabel
                      label="Context blocks"
                      help="Persisted context snippets the runtime prepared or compacted. They show what SARA could remember across loop passes without reloading every raw object."
                    />
                    <JsonBlock value={trace?.context_blocks || []} label="Context blocks" />
                  </div>
                </div>
              </PanelCard>
            </TabsContent>

            <TabsContent value="Safety">
              <PanelCard title="Safety" icon="entity.policy">
                <MetricGrid>
                  <SummaryCard
                    label="Execution mode"
                    value={executionMode}
                    help="Live mode can mutate data through allowed tools. Shadow mode records what would happen without writing."
                    tone={getStatusTone(executionMode)}
                  />
                  <SummaryCard
                    label="Mutation-capable tools"
                    value={`${mutationTools.length}`}
                    help="How many tools in this session can write or mutate system state."
                    tone={mutationTools.length ? 'warning' : 'success'}
                  />
                  <SummaryCard
                    label="Requires input"
                    value={String(selectedSession?.awaiting_input || false)}
                    help="True means the runtime yielded and should not continue confidently until the needed input or dependency is resolved."
                    tone={selectedSession?.awaiting_input ? 'warning' : 'success'}
                  />
                  <SummaryCard
                    label="Lock state"
                    value={selectedSession?.lock_status || 'unknown'}
                    help="Processing means a worker owns the session now; yielding means intentionally waiting; idle means no active worker."
                    tone={getStatusTone(selectedSession?.lock_status)}
                  />
                </MetricGrid>
                <JsonBlock
                  label="Safety"
                  maxHeight="lg"
                  value={{
                    capabilities,
                    mutation_capable_tools: mutationTools,
                    blocked_tools: blockedTools,
                    session: {
                      status: selectedSession?.status || null,
                      lock_status: selectedSession?.lock_status || null,
                      active_run_id: selectedSession?.active_run_id || null,
                      awaiting_input: selectedSession?.awaiting_input || false,
                      next_recheck_at: selectedSession?.next_recheck_at || null,
                    },
                  }}
                />
              </PanelCard>
            </TabsContent>

            <TabsContent value="Raw Debug JSON">
              <PanelCard title="Raw Debug JSON" icon="entity.code">
                <Alert
                  title={
                    <span className={ops.helpLabel}>
                      Developer evidence, not the primary explanation
                      <InfoTip
                        title="Raw Debug JSON"
                        body="This tab shows backend payloads mostly unchanged. It is for developers who need exact fields, IDs, hashes, and database-shaped evidence. Normal debugging should start with Overview and Decision Trace."
                      />
                    </span>
                  }
                  description="IDs and hashes stay here so they are available without making the normal session cards unreadable."
                />
                <div className={ops.grid2}>
                  <div className={ops.stack}>
                    <HelpLabel
                      label="Session"
                      help="The raw agent_session row: source object, agent, status, locks, token counters, prompt hash, model/policy IDs, and runtime bookkeeping."
                    />
                    <JsonBlock value={sessionJson} label="Session" maxHeight="lg" />
                  </div>
                  <div className={ops.stack}>
                    <HelpLabel
                      label="Prompt preview"
                      help="The resolved prompt layers and hashes the runtime used or would use for this session. This helps explain which instructions SARA received."
                    />
                    <JsonBlock value={promptPreview || {}} label="Prompt preview" maxHeight="lg" />
                  </div>
                  <div className={ops.stack}>
                    <HelpLabel
                      label="Capabilities"
                      help="The effective runtime policy and tool matrix. This explains what SARA was allowed or blocked from doing."
                    />
                    <JsonBlock value={capabilities || {}} label="Capabilities" maxHeight="lg" />
                  </div>
                  <div className={ops.stack}>
                    <HelpLabel
                      label="Trace"
                      help="Raw events, context blocks, asks, runs, and steps. Decision Trace turns this same evidence into a human-readable timeline."
                    />
                    <JsonBlock value={trace || {}} label="Trace" maxHeight="lg" />
                  </div>
                </div>
              </PanelCard>
            </TabsContent>
          </Tabs>
        </div>
      </div>
    </OperationsPage>
  )
}
