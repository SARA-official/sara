'use client'

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type WheelEvent,
} from 'react'
import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import { automationDraftKey } from '@/lib/unsent-drafts'
import { useAuth } from '@/lib/supabase/auth-context'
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
  Dialog,
  DialogContent,
  Field,
  Input,
  Label,
  ListRow,
  PageHeader,
  PanelCard,
  SaraIcon,
  SearchField,
  StateNotice,
  StatusDot,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
  cn,
  useToast,
  type PrimitiveTone,
} from '@/design-system'
import { SelectField } from '@/app/operations/_parts/OperationsParts'
import {
  compileWorkflow,
  getWorkflowGraph,
  getWorkflowNodes,
  getWorkflowRunDetails,
  publishWorkflow,
  runWorkflow,
  saveWorkflowGraph,
  type WorkflowCompileResponse,
  type WorkflowGraph,
  type WorkflowGraphEdge,
  type WorkflowGraphNode,
  type WorkflowNodeDefinition,
  type WorkflowRunDetails,
} from '@/lib/api/workflows'
import { getAutomationById, updateAutomation, type Automation } from '@/lib/api/automations'
import { getHats, getPolicies, type HatOption, type PolicyOption } from '@/lib/api/autonomy'
import css from './builder.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const DEFAULT_GRAPH: WorkflowGraph = { nodes: [], edges: [] }
const WORLD_SIZE = 120000
const WORLD_ORIGIN = WORLD_SIZE / 2
const NODE_WIDTH = 220
const NODE_HEIGHT = 84
const HANDLE_Y_DEFAULT = 38
const HANDLE_Y_TRUE = 20
const HANDLE_Y_FALSE = 54

const FIELD_LABELS: Record<string, string> = {
  agent_id: 'AI Employee',
  delegate_to_agent_id: 'Assign to AI Employee',
  hat_id: 'Hat',
  policy_id: 'Policy',
  event_key: 'Event Trigger Key',
  schedule_cron: 'Schedule (Cron)',
  schedule_timezone: 'Schedule Timezone',
  source_provider: 'Source Provider',
  title: 'Task Title',
  expected_output: 'Expected Result',
  prompt_fragment: 'Prompt Notes',
  tool_key: 'Tool',
  payload: 'Tool Payload',
}

const FIELD_HELP: Record<string, string> = {
  delegate_to_agent_id: 'Choose which AI Employee should receive this delegated step.',
  title: 'Short, actionable title shown to assignee.',
  expected_output: 'Describe the expected result/output for this step.',
  hat_id: 'Optional context boundary for this step.',
  policy_id: 'Optional policy override for safety/tool constraints.',
  source_provider: 'Provider source used by trigger/input.',
  schedule_cron: 'Use a preset schedule. Advanced cron is still available when needed.',
  schedule_timezone: 'Timezone used for the schedule trigger.',
}

const NODE_HELP: Record<string, string> = {
  'agent.delegate': 'Delegates work to another AI employee with a title and expected result.',
  'tool.call': 'Executes one tool from your active tool catalog with optional payload.',
  'ai.decide_to_proposal': 'Generates a structured proposal decision using selected AI context.',
}

function prettyLabel(key: string): string {
  if (FIELD_LABELS[key]) return FIELD_LABELS[key]
  return key.replace(/_/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase())
}

const CRON_PRESETS: Array<{ id: string; label: string; cron: string }> = [
  { id: 'hourly', label: 'Every hour', cron: '0 * * * *' },
  { id: 'daily_0900', label: 'Daily at 09:00', cron: '0 9 * * *' },
  { id: 'daily_1700', label: 'Daily at 17:00', cron: '0 17 * * *' },
  { id: 'weekdays_0900', label: 'Weekdays at 09:00', cron: '0 9 * * 1-5' },
  { id: 'weekly_mon_0900', label: 'Weekly Monday at 09:00', cron: '0 9 * * 1' },
]

const COMMON_TIMEZONES = [
  'UTC',
  'Europe/Vienna',
  'Europe/Berlin',
  'Europe/London',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Asia/Singapore',
  'Asia/Tokyo',
]

const EVENT_OPTIONS_BY_PROVIDER: Record<string, Array<{ value: string; label: string }>> = {
  any: [
    { value: 'email.received', label: 'Email Received' },
    { value: 'calendar.event.created', label: 'Calendar Event Created' },
    { value: 'calendar.event.updated', label: 'Calendar Event Updated' },
    { value: 'task.status_changed', label: 'Task Status Changed' },
    {
      value: 'page.hat.button:run-hat-onboarding-research-v2',
      label: 'Page Trigger · Hat Onboarding Research v2',
    },
    {
      value: 'page.hat.button:run-hat-sent-mail-onboarding-v1',
      label: 'Page Trigger · Hat Sent-Mail Onboarding v1',
    },
    {
      value: 'page.hat.button:run-hat-sent-contact-intelligence-v1',
      label: 'Page Trigger · Hat Sent-Contact Intelligence v1',
    },
  ],
  gmail: [{ value: 'email.received', label: 'Email Received (Gmail)' }],
  google: [
    { value: 'email.received', label: 'Email Received (Google)' },
    { value: 'calendar.event.created', label: 'Calendar Event Created (Google)' },
    { value: 'calendar.event.updated', label: 'Calendar Event Updated (Google)' },
  ],
  microsoft: [
    { value: 'email.received', label: 'Email Received (Microsoft)' },
    { value: 'calendar.event.created', label: 'Calendar Event Created (Microsoft)' },
    { value: 'calendar.event.updated', label: 'Calendar Event Updated (Microsoft)' },
  ],
  outlook: [
    { value: 'email.received', label: 'Email Received (Outlook)' },
    { value: 'calendar.event.created', label: 'Calendar Event Created (Outlook)' },
    { value: 'calendar.event.updated', label: 'Calendar Event Updated (Outlook)' },
  ],
  imap: [{ value: 'email.received', label: 'Email Received (IMAP)' }],
}
const PAGE_TRIGGER_PREFIX = 'page.hat.button:'

function cronMeaning(cron: string): string {
  const preset = CRON_PRESETS.find((item) => item.cron === cron)
  if (preset) return preset.label
  if (!cron?.trim()) return 'No schedule set.'
  return 'Custom cron schedule'
}

function makeNodeId() {
  return `n_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
}

function makeEdgeId() {
  return `e_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
}

function pretty(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}, null, 2)
  } catch {
    return '{}'
  }
}

type JsonRecord = Record<string, unknown>
type ToolCatalogOption = {
  tool_key: string
  display_name?: string
  schema_json?: JsonRecord
}

function asJsonRecord(value: unknown): JsonRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as JsonRecord
}

function asJsonRecordArray(value: unknown): JsonRecord[] {
  if (!Array.isArray(value)) return []
  return value.map((entry) => asJsonRecord(entry)).filter((entry) => Object.keys(entry).length > 0)
}

function schemaPrimaryType(schema: JsonRecord): string {
  const typeValue = schema.type
  if (typeof typeValue === 'string') return typeValue
  if (Array.isArray(typeValue)) {
    const first = typeValue.find((entry) => typeof entry === 'string')
    return typeof first === 'string' ? first : ''
  }
  return ''
}

function formatDateTime(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) return 'n/a'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return formatDisplayStamp(null, date, undefined, { style: STAMP.full })
}

function toDateInputValue(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toISOString().slice(0, 10)
}

function toDateTimeInputValue(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (num: number) => String(num).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '00:00'
  const totalSeconds = Math.floor(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
  const hours = Math.floor(minutes / 60)
  const remMinutes = minutes % 60
  return `${String(hours).padStart(2, '0')}:${String(remMinutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

const STATUS_TONES: Record<string, PrimitiveTone> = {
  success: 'success',
  failed: 'danger',
  error: 'danger',
  blocked: 'warning',
  queued: 'info',
  running: 'info',
}

function RunStatusBadge({ status, children }: { status: unknown; children?: ReactNode }) {
  const label = String(status || 'unknown')
  return (
    <Badge size="xs" tone={STATUS_TONES[label.toLowerCase()] ?? 'neutral'}>
      {children ?? label}
    </Badge>
  )
}

function getFieldType(value: unknown): 'string' | 'number' | 'boolean' | 'json' {
  if (typeof value === 'string') {
    if (value.endsWith('[]') || value === 'json' || value === 'any') return 'json'
    if (value.includes('number') || value === 'int' || value === 'float') return 'number'
    if (value.includes('bool')) return 'boolean'
    return 'string'
  }
  return 'json'
}

function normalizedBranch(value: unknown): 'true' | 'false' | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if (normalized === 'true' || normalized === 'yes' || normalized === '1') return 'true'
  if (normalized === 'false' || normalized === 'no' || normalized === '0') return 'false'
  return null
}

function edgePath(sourceX: number, sourceY: number, targetX: number, targetY: number) {
  const dx = Math.max(80, Math.abs(targetX - sourceX) * 0.45)
  return `M ${sourceX} ${sourceY} C ${sourceX + dx} ${sourceY}, ${targetX - dx} ${targetY}, ${targetX} ${targetY}`
}

function outputHandleY(type: string, branch?: string | null) {
  if (type !== 'if_else') return HANDLE_Y_DEFAULT
  return branch === 'true' ? HANDLE_Y_TRUE : branch === 'false' ? HANDLE_Y_FALSE : HANDLE_Y_DEFAULT
}

function isTrigger(type: string) {
  return type === 'trigger.manual' || type === 'trigger.schedule' || type === 'trigger.event'
}

function isBranchNode(type: string) {
  return type === 'if_else' || type === 'switch'
}

function nodeLabel(node: WorkflowGraphNode, defs: WorkflowNodeDefinition[]) {
  if (typeof node.label === 'string' && node.label.trim().length > 0) return node.label
  const def = defs.find((entry) => entry.type_key === node.type)
  return def?.display_name || node.type
}

function nodeColor(node: WorkflowGraphNode): string {
  return String(asJsonRecord(node.data).__ui_color || '')
}

function parseCompileErrors(message: string): string[] {
  const split = message.split(' | ').map((part) => part.trim())
  return split.length > 1 ? split : [message]
}

const TERMINAL_RUN_STATUSES = new Set(['success', 'failed', 'blocked', 'partial'])

function isTerminalRunStatus(status: unknown): boolean {
  return typeof status === 'string' && TERMINAL_RUN_STATUSES.has(status.toLowerCase())
}

async function sleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

export default function WorkflowBuilderCanvasPage() {
  const params = useParams<{ id: string }>()
  const router = useRouter()
  const automationId = params?.id
  const { user } = useAuth()
  const draftKey = automationId && user ? automationDraftKey(user.id, automationId) : null

  const canvasRef = useRef<HTMLDivElement | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const actionBarRef = useRef<HTMLDivElement | null>(null)

  const [automation, setAutomation] = useState<Automation | null>(null)
  const [nodeDefs, setNodeDefs] = useState<WorkflowNodeDefinition[]>([])
  const [graph, setGraph] = useState<WorkflowGraph>(DEFAULT_GRAPH)
  const [graphHash, setGraphHash] = useState<string | null>(null)
  const [graphSource, setGraphSource] = useState<'stored' | 'derived_default' | null>(null)
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null)
  const [paletteQuery, setPaletteQuery] = useState('')
  const [compileResult, setCompileResult] = useState<WorkflowCompileResponse | null>(null)
  const [runDetails, setRunDetails] = useState<WorkflowRunDetails | null>(null)
  const [compileIssues, setCompileIssues] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [renaming, setRenaming] = useState(false)
  const [saving, setSaving] = useState(false)
  const [compiling, setCompiling] = useState(false)
  const [running, setRunning] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(true)
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [snapshotDialogOpen, setSnapshotDialogOpen] = useState(false)
  const [viewport, setViewport] = useState({ x: 0, y: 0, zoom: 1 })
  const [lastAutosaveAt, setLastAutosaveAt] = useState<string | null>(null)
  const [edgeDrag, setEdgeDrag] = useState<{
    sourceId: string
    sourceHandle?: string | null
    x: number
    y: number
    startX: number
    startY: number
  } | null>(null)
  const [actionBarPos, setActionBarPos] = useState<{ x: number; y: number } | null>(null)
  const [paletteDrag, setPaletteDrag] = useState<{
    defTypeKey: string
    x: number
    y: number
  } | null>(null)
  const [nameEditing, setNameEditing] = useState(false)
  const [nameDraft, setNameDraft] = useState('')
  const [hatsOptions, setHatsOptions] = useState<HatOption[]>([])
  const [policiesOptions, setPoliciesOptions] = useState<PolicyOption[]>([])
  const [runHatId, setRunHatId] = useState('')
  const [runClockNow, setRunClockNow] = useState(() => Date.now())
  const { toast } = useToast()

  const draggingRef = useRef<{
    nodeId: string
    offsetX: number
    offsetY: number
  } | null>(null)
  const panningRef = useRef<{
    startX: number
    startY: number
    originX: number
    originY: number
  } | null>(null)
  const actionBarDragRef = useRef<{
    offsetX: number
    offsetY: number
  } | null>(null)
  const fitRestoreRef = useRef<{ x: number; y: number; zoom: number } | null>(null)
  const draftPromptShownRef = useRef<string | null>(null)
  const nodeClipboardRef = useRef<{
    type: string
    label?: string
    data?: Record<string, unknown>
    position?: { x: number; y: number }
    pasteCount: number
  } | null>(null)
  const historyRef = useRef<WorkflowGraph[]>([])
  const historyIndexRef = useRef(-1)
  const historyMuteRef = useRef(false)
  const graphRef = useRef<WorkflowGraph>(DEFAULT_GRAPH)
  const edgeDragRef = useRef<typeof edgeDrag>(null)

  const nodeById = useMemo(() => {
    return new Map(graph.nodes.map((node) => [node.id, node]))
  }, [graph.nodes])

  const groupedPalette = useMemo(() => {
    const q = paletteQuery.trim().toLowerCase()
    const grouped = new Map<string, WorkflowNodeDefinition[]>()
    for (const def of nodeDefs) {
      if (def.type_key.startsWith('agent.profile:')) continue
      const toolKeys = JSON.stringify(def.params_schema_json || {}).toLowerCase()
      const haystack =
        `${def.display_name} ${def.type_key} ${def.category} ${toolKeys}`.toLowerCase()
      if (q && !haystack.includes(q)) continue
      const list = grouped.get(def.category) || []
      list.push(def)
      grouped.set(def.category, list)
    }
    return [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))
  }, [nodeDefs, paletteQuery])
  const workflowNeedsHatContext = useMemo(() => {
    return graph.nodes.some((node) => {
      if (node.type.startsWith('research.')) return true
      if (node.type !== 'tool.call') return false
      const toolKey = String((node.data || {}).tool_key || '').trim()
      return (
        toolKey === 'hat_onboarding_research_run' ||
        toolKey === 'hat_onboarding_stage_run' ||
        toolKey === 'hat_onboarding_persist_report'
      )
    })
  }, [graph.nodes])

  const selectedNode = selectedNodeId ? nodeById.get(selectedNodeId) || null : null
  const selectedNodeDef = useMemo(() => {
    if (!selectedNode) return null
    return nodeDefs.find((entry) => entry.type_key === selectedNode.type) || null
  }, [selectedNode, nodeDefs])
  const availableTools = useMemo<ToolCatalogOption[]>(() => {
    const options = (selectedNodeDef?.params_schema_json as JsonRecord | undefined)?.available_tools
    if (!Array.isArray(options)) return []
    return options
      .map((entry) => asJsonRecord(entry))
      .map((entry) => ({
        tool_key: String(entry.tool_key || '').trim(),
        display_name:
          typeof entry.display_name === 'string' && entry.display_name.trim().length > 0
            ? entry.display_name.trim()
            : undefined,
        schema_json: asJsonRecord(entry.schema_json),
      }))
      .filter((entry) => entry.tool_key.length > 0)
  }, [selectedNodeDef])
  const selectedToolKey =
    selectedNode && selectedNode.type === 'tool.call'
      ? String((selectedNode.data || {}).tool_key || '').trim()
      : ''
  const selectedTool = useMemo(
    () => availableTools.find((entry) => entry.tool_key === selectedToolKey) || null,
    [availableTools, selectedToolKey]
  )
  const selectedToolPayloadSchema = useMemo(() => {
    const schema = asJsonRecord(selectedTool?.schema_json)
    if (schemaPrimaryType(schema) !== 'object') return null
    const properties = asJsonRecord(schema.properties)
    return {
      properties,
      required: Array.isArray(schema.required)
        ? schema.required.filter((entry): entry is string => typeof entry === 'string')
        : [],
    }
  }, [selectedTool])
  const runView = useMemo(() => {
    if (!runDetails) return null
    const run = asJsonRecord(runDetails.run)
    const snapshot = asJsonRecord(runDetails.run_result_snapshot?.result_json)
    const snapshotSummary = asJsonRecord(snapshot.summary)
    const snapshotDetails = asJsonRecord(snapshot.details)
    const items =
      asJsonRecordArray(snapshotDetails.items).length > 0
        ? asJsonRecordArray(snapshotDetails.items)
        : runDetails.items.map((item) => asJsonRecord(item))
    const proposals =
      asJsonRecordArray(snapshotDetails.proposals).length > 0
        ? asJsonRecordArray(snapshotDetails.proposals)
        : runDetails.proposals.map((item) => asJsonRecord(item))
    const actionLogs =
      asJsonRecordArray(snapshotDetails.action_logs).length > 0
        ? asJsonRecordArray(snapshotDetails.action_logs)
        : runDetails.action_logs.map((item) => asJsonRecord(item))
    const traceEvents =
      asJsonRecordArray(snapshotDetails.trace_events).length > 0
        ? asJsonRecordArray(snapshotDetails.trace_events)
        : runDetails.trace_events.map((item) => asJsonRecord(item))
    const statusCounts = asJsonRecord(snapshotSummary.item_status_counts)
    const durationMs =
      typeof run.started_at === 'string' && typeof run.finished_at === 'string'
        ? new Date(String(run.finished_at)).getTime() - new Date(String(run.started_at)).getTime()
        : null
    return {
      items,
      proposals,
      actionLogs,
      traceEvents,
      statusCounts,
      durationMs: typeof durationMs === 'number' && Number.isFinite(durationMs) ? durationMs : null,
    }
  }, [runDetails])
  const runGraphState = useMemo(() => {
    if (!runDetails) {
      return {
        visitedNodeIds: new Set<string>(),
        activeNodeIds: new Set<string>(),
        visitedEdgeIds: new Set<string>(),
        activeEdgeIds: new Set<string>(),
      }
    }
    const traceRows =
      runView?.traceEvents.length && runView.traceEvents.length > 0
        ? runView.traceEvents
        : runDetails.trace_events.map((item) => asJsonRecord(item))
    const ordered = [...traceRows].sort((a, b) => {
      const aTs = new Date(String(a.created_at || 0)).getTime()
      const bTs = new Date(String(b.created_at || 0)).getTime()
      return aTs - bTs
    })
    const enteredCounts = new Map<string, number>()
    const exitedCounts = new Map<string, number>()
    const visitedNodeIds = new Set<string>()
    const enteredSequence: string[] = []

    for (const row of ordered) {
      const nodeId = String(row.node_id || '').trim()
      if (!nodeId) continue
      visitedNodeIds.add(nodeId)
      const eventType = String(row.event_type || '').toLowerCase()
      if (eventType === 'entered') {
        enteredCounts.set(nodeId, (enteredCounts.get(nodeId) || 0) + 1)
        enteredSequence.push(nodeId)
      } else if (eventType === 'exited') {
        exitedCounts.set(nodeId, (exitedCounts.get(nodeId) || 0) + 1)
      }
    }

    const activeNodeIds = new Set<string>()
    for (const nodeId of visitedNodeIds) {
      const entered = enteredCounts.get(nodeId) || 0
      const exited = exitedCounts.get(nodeId) || 0
      if (entered > exited) activeNodeIds.add(nodeId)
    }

    const visitedEdgeIds = new Set<string>()
    for (let i = 1; i < enteredSequence.length; i += 1) {
      const prev = enteredSequence[i - 1]
      const current = enteredSequence[i]
      const match = graph.edges.find((edge) => edge.source === prev && edge.target === current)
      if (match) visitedEdgeIds.add(match.id)
    }

    const activeEdgeIds = new Set<string>()
    if (enteredSequence.length >= 2) {
      const current = enteredSequence[enteredSequence.length - 1]
      const prev = enteredSequence[enteredSequence.length - 2]
      if (activeNodeIds.has(current)) {
        const activeEdge = graph.edges.find(
          (edge) => edge.source === prev && edge.target === current
        )
        if (activeEdge) activeEdgeIds.add(activeEdge.id)
      }
    }

    return { visitedNodeIds, activeNodeIds, visitedEdgeIds, activeEdgeIds }
  }, [graph.edges, runDetails, runView])
  const runNodeStatusMap = useMemo(() => {
    const map = new Map<string, string>()
    const items = runView?.items || []
    for (const item of items) {
      const nodeId = String(item.entity_id || '').trim()
      if (!nodeId) continue
      const status = String(item.status || '').toLowerCase()
      if (!status) continue
      map.set(nodeId, status)
    }
    return map
  }, [runView])
  const runNodeOutputMap = useMemo(() => {
    const map = new Map<string, JsonRecord>()
    const items = runView?.items || []
    for (const item of items) {
      const nodeId = String(item.entity_id || '').trim()
      if (!nodeId) continue
      map.set(nodeId, asJsonRecord(item))
    }
    return map
  }, [runView])
  const runTelemetry = useMemo(() => {
    if (!runDetails) return null
    const run = asJsonRecord(runDetails.run)
    const startedAtMs =
      typeof run.started_at === 'string' ? new Date(String(run.started_at)).getTime() : null
    const finishedAtMs =
      typeof run.finished_at === 'string' ? new Date(String(run.finished_at)).getTime() : null
    const elapsedMs =
      typeof startedAtMs === 'number' && Number.isFinite(startedAtMs)
        ? Math.max(
            0,
            typeof finishedAtMs === 'number' && Number.isFinite(finishedAtMs)
              ? finishedAtMs - startedAtMs
              : runClockNow - startedAtMs
          )
        : null
    const counts = asJsonRecord(runView?.statusCounts || {})
    const readCount = (key: string) => {
      const raw = counts[key]
      return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0
    }
    return {
      status: String(run.status || 'unknown'),
      totalItems: runView?.items.length || 0,
      success: readCount('success'),
      blocked: readCount('blocked'),
      failed: readCount('failed') + readCount('error'),
      skipped: readCount('skipped'),
      elapsedMs,
    }
  }, [runDetails, runView, runClockNow])
  const runTriggerContext = useMemo(() => {
    const run = asJsonRecord(runDetails?.run)
    const snapshot = asJsonRecord(run.inputs_snapshot)
    return asJsonRecord(snapshot.trigger_context)
  }, [runDetails])
  const runStatusValue = useMemo(() => {
    if (!runDetails) return null
    const run = asJsonRecord(runDetails.run)
    const status = String(run.status || '').toLowerCase()
    return status || null
  }, [runDetails])
  const runStartedAtValue = useMemo(() => {
    if (!runDetails) return null
    const run = asJsonRecord(runDetails.run)
    return typeof run.started_at === 'string' ? run.started_at : null
  }, [runDetails])
  const runFinishedAtValue = useMemo(() => {
    if (!runDetails) return null
    const run = asJsonRecord(runDetails.run)
    return typeof run.finished_at === 'string' && run.finished_at.trim().length > 0
      ? run.finished_at
      : null
  }, [runDetails])
  const snapshotJson = asJsonRecord(runDetails?.run_result_snapshot?.result_json)
  const snapshotDetails = asJsonRecord(snapshotJson.details)
  const snapshotItems = asJsonRecordArray(snapshotDetails.items)
  const researchResult = asJsonRecord(runDetails?.research_result)
  const researchReport = asJsonRecord(researchResult.report)
  const researchReportJson = asJsonRecord(researchReport.report_json)
  const researchFindings = asJsonRecordArray(researchReportJson.findings)
  const researchEvidence = asJsonRecordArray(researchResult.evidence)
  const researchStages = asJsonRecordArray(researchResult.stages)
  const researchStageByKey = useMemo(() => {
    const map = new Map<string, JsonRecord>()
    for (const stageRow of researchStages) {
      const key =
        typeof stageRow.stage_key === 'string' && stageRow.stage_key.trim().length > 0
          ? stageRow.stage_key.trim()
          : null
      if (!key) continue
      map.set(key, asJsonRecord(stageRow.content_json))
    }
    return map
  }, [researchStages])
  const seedQueries = asJsonRecord(researchStageByKey.get('seed_queries'))
  const seedQueryList = Array.isArray(seedQueries.queries)
    ? (seedQueries.queries as unknown[]).filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0
      )
    : []
  const webSearchStage = asJsonRecord(researchStageByKey.get('web_search'))
  const webSerpRows = asJsonRecordArray(webSearchStage.results)
  const webProviderErrors = Array.isArray(webSearchStage.provider_errors)
    ? webSearchStage.provider_errors.map((item) => String(item))
    : []
  const extractedPageRows = asJsonRecordArray(
    asJsonRecord(researchStageByKey.get('extract_pages')).items
  )
  const extractedLinkedInRows = asJsonRecordArray(
    asJsonRecord(researchStageByKey.get('extract_linkedin')).items
  )
  const selectedEdge = graph.edges.find((edge) => edge.id === selectedEdgeId) || null
  const isWriteProtected = Boolean(automation?.write_protected)
  const selectedEdgeSourceType = selectedEdge
    ? nodeById.get(selectedEdge.source)?.type || null
    : null
  const selectedEdgeSupportsBranch = selectedEdgeSourceType === 'if_else'
  const userTimezone =
    typeof window !== 'undefined'
      ? Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
      : 'UTC'

  useEffect(() => {
    const liveStatuses = new Set(['queued', 'running', 'preparing'])
    const isLive = Boolean(
      runStatusValue && liveStatuses.has(runStatusValue) && runStartedAtValue && !runFinishedAtValue
    )
    if (!isLive) return
    const interval = window.setInterval(() => {
      setRunClockNow(Date.now())
    }, 1000)
    return () => window.clearInterval(interval)
  }, [runStatusValue, runStartedAtValue, runFinishedAtValue])
  const agentOptions = useMemo(() => {
    return nodeDefs
      .filter((entry) => entry.type_key.startsWith('agent.profile:'))
      .map((entry) => ({
        id: String((entry.params_schema_json as any)?.agent_id || '').trim(),
        label: entry.display_name.replace(/^Agent\s·\s/, ''),
        role: String((entry.params_schema_json as any)?.role_name || '').trim(),
      }))
      .filter((entry) => entry.id.length > 0)
      .sort((a, b) => a.label.localeCompare(b.label))
  }, [nodeDefs])

  useEffect(() => {
    setNameDraft(automation?.name || '')
  }, [automation?.name])

  useEffect(() => {
    graphRef.current = graph
  }, [graph])

  useEffect(() => {
    edgeDragRef.current = edgeDrag
  }, [edgeDrag])

  function cloneGraph(value: WorkflowGraph): WorkflowGraph {
    return JSON.parse(JSON.stringify(value)) as WorkflowGraph
  }

  function pushHistorySnapshot(next: WorkflowGraph) {
    if (historyMuteRef.current) return
    const snapshot = cloneGraph(next)
    const current = historyRef.current[historyIndexRef.current]
    if (current && JSON.stringify(current) === JSON.stringify(snapshot)) return
    const trimmed = historyRef.current.slice(0, historyIndexRef.current + 1)
    trimmed.push(snapshot)
    historyRef.current = trimmed.slice(-200)
    historyIndexRef.current = historyRef.current.length - 1
  }

  function applyGraphWithHistory(next: WorkflowGraph) {
    setGraph(next)
    pushHistorySnapshot(next)
  }

  async function bootstrap() {
    if (!automationId) return
    setLoading(true)
    setError(null)
    try {
      const automationPayload = await getAutomationById(automationId)

      const [nodesPayload, graphPayload, hatsPayload, policiesPayload] = await Promise.all([
        getWorkflowNodes(),
        getWorkflowGraph(automationId),
        getHats().catch(() => [] as HatOption[]),
        getPolicies().catch(() => [] as PolicyOption[]),
      ])
      setAutomation(automationPayload)
      setNodeDefs(nodesPayload)
      setHatsOptions(hatsPayload)
      if (!runHatId && hatsPayload.length > 0) {
        setRunHatId(hatsPayload[0].id)
      }
      setPoliciesOptions(policiesPayload)
      const bootGraphRaw = graphPayload.graph || DEFAULT_GRAPH
      const { graph: bootGraph, warnings: bootWarnings } = sanitizeGraphForPersistence(
        bootGraphRaw,
        nodesPayload
      )
      historyMuteRef.current = true
      setGraph(bootGraph)
      historyRef.current = [cloneGraph(bootGraph)]
      historyIndexRef.current = 0
      historyMuteRef.current = false
      setGraphHash(graphPayload.graph_hash)
      setGraphSource(graphPayload.source)
      setSelectedNodeId(graphPayload.graph.nodes?.[0]?.id || null)
      setSelectedEdgeId(null)
      setDirty(false)
      requestAnimationFrame(() => {
        fitToGraphFrom(bootGraph)
      })
      if (bootWarnings.length > 0) {
        setDirty(true)
        toast({
          title: 'Workflow graph auto-healed',
          description: bootWarnings[0],
        })
      }
      if (
        typeof window !== 'undefined' &&
        draftKey &&
        draftPromptShownRef.current !== `${automationId}:${draftKey}`
      ) {
        draftPromptShownRef.current = `${automationId}:${draftKey}`
        const rawDraft = window.localStorage.getItem(draftKey)
        if (rawDraft) {
          try {
            const parsed = JSON.parse(rawDraft) as WorkflowGraph
            if (
              Array.isArray(parsed?.nodes) &&
              Array.isArray(parsed?.edges) &&
              parsed.nodes.length + parsed.edges.length > 0
            ) {
              const useDraft = window.confirm(
                'A local unsaved draft exists for this workflow. Restore draft?'
              )
              if (useDraft) {
                historyMuteRef.current = true
                setGraph(parsed)
                historyRef.current = [cloneGraph(parsed)]
                historyIndexRef.current = 0
                historyMuteRef.current = false
                setDirty(true)
                toast({ title: 'Restored local draft' })
              }
            }
          } catch {
            window.localStorage.removeItem(draftKey)
          }
        }
      }
      const firstRunId = automationPayload.recent_runs?.[0]?.id
      if (firstRunId) {
        try {
          const details = await getWorkflowRunDetails(firstRunId)
          setRunDetails(details)
        } catch {
          setRunDetails(null)
        }
      } else {
        setRunDetails(null)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load workflow builder')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void bootstrap()
  }, [automationId])

  useEffect(() => {
    if (!draftKey || typeof window === 'undefined') return
    if (!dirty) return
    const timeout = window.setTimeout(() => {
      window.localStorage.setItem(draftKey, JSON.stringify(graph))
      setLastAutosaveAt(new Date().toISOString())
    }, 350)
    return () => window.clearTimeout(timeout)
  }, [dirty, draftKey, graph])

  useEffect(() => {
    if (error === null) return
    const { dismiss } = toast({ title: error, variant: 'destructive', duration: 6000 })
    const timeout = window.setTimeout(() => setError(null), 6000)
    return () => {
      window.clearTimeout(timeout)
      dismiss()
    }
  }, [error])

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!dirty) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [dirty])

  useEffect(() => {
    const onWheel = (event: globalThis.WheelEvent) => {
      const target = event.target as Node | null
      if (!target || !rootRef.current?.contains(target)) return
      if (!(event.ctrlKey || event.metaKey)) return
      if (event.cancelable) event.preventDefault()
    }
    window.addEventListener('wheel', onWheel, { passive: false, capture: true })
    return () => window.removeEventListener('wheel', onWheel, true)
  }, [])

  useEffect(() => {
    const releaseAllDrags = () => {
      if (draggingRef.current) {
        pushHistorySnapshot(graphRef.current)
      }
      if (paletteDrag && canvasRef.current) {
        const rect = canvasRef.current.getBoundingClientRect()
        const inside =
          paletteDrag.x >= rect.left &&
          paletteDrag.x <= rect.right &&
          paletteDrag.y >= rect.top &&
          paletteDrag.y <= rect.bottom
        if (inside) {
          const zoom = viewport.zoom || 1
          const worldX = (paletteDrag.x - rect.left - viewport.x) / zoom
          const worldY = (paletteDrag.y - rect.top - viewport.y) / zoom
          const def = nodeDefs.find((d) => d.type_key === paletteDrag.defTypeKey)
          if (def) {
            addNode(def, {
              x: worldX - NODE_WIDTH / 2,
              y: worldY - NODE_HEIGHT / 2,
            })
          }
        }
      }
      draggingRef.current = null
      panningRef.current = null
      actionBarDragRef.current = null
      setEdgeDrag(null)
      setPaletteDrag(null)
      document.body.style.userSelect = ''
    }

    const onMove = (event: MouseEvent) => {
      if (
        (draggingRef.current || panningRef.current || actionBarDragRef.current || edgeDrag) &&
        event.buttons === 0
      ) {
        releaseAllDrags()
        return
      }
      if (!canvasRef.current) return
      const dragging = draggingRef.current
      const rect = canvasRef.current.getBoundingClientRect()
      const zoom = viewport.zoom || 1
      if (edgeDrag) {
        setEdgeDrag((prev) =>
          prev
            ? {
                ...prev,
                x: (event.clientX - rect.left - viewport.x) / zoom,
                y: (event.clientY - rect.top - viewport.y) / zoom,
              }
            : prev
        )
      }
      if (!dragging) return
      const x = (event.clientX - rect.left - viewport.x) / zoom - dragging.offsetX
      const y = (event.clientY - rect.top - viewport.y) / zoom - dragging.offsetY
      setGraph((prev) => ({
        ...prev,
        nodes: prev.nodes.map((node) =>
          node.id === dragging.nodeId ? { ...node, position: { x, y } } : node
        ),
      }))
      setDirty(true)
    }
    const onPanMove = (event: MouseEvent) => {
      const pan = panningRef.current
      if (!pan) return
      setViewport((prev) => ({
        ...prev,
        x: pan.originX + (event.clientX - pan.startX),
        y: pan.originY + (event.clientY - pan.startY),
      }))
    }
    const onActionBarMove = (event: MouseEvent) => {
      const drag = actionBarDragRef.current
      if (!drag) return
      setActionBarPos({
        x: event.clientX - drag.offsetX,
        y: event.clientY - drag.offsetY,
      })
    }
    const onPaletteMove = (event: MouseEvent) => {
      if (!paletteDrag) return
      setPaletteDrag((prev) => (prev ? { ...prev, x: event.clientX, y: event.clientY } : prev))
    }
    const onUp = (event?: MouseEvent | PointerEvent) => {
      const activeEdgeDrag = edgeDragRef.current
      if (activeEdgeDrag && event?.target instanceof Element) {
        const targetNodeId = event.target.closest('[data-node-id]')?.getAttribute('data-node-id')
        if (targetNodeId && targetNodeId !== activeEdgeDrag.sourceId) {
          createEdge(activeEdgeDrag.sourceId, targetNodeId, activeEdgeDrag.sourceHandle || null)
        }
      }
      releaseAllDrags()
    }
    const onBlur = () => releaseAllDrags()
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') releaseAllDrags()
    }
    const onPointerUp = (event: PointerEvent) => onUp(event)
    const onPointerCancel = (event: PointerEvent) => onUp(event)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mousemove', onPanMove)
    window.addEventListener('mousemove', onActionBarMove)
    window.addEventListener('mousemove', onPaletteMove)
    window.addEventListener('mouseup', onUp)
    document.addEventListener('mouseup', onUp, true)
    document.addEventListener('pointerup', onPointerUp, true)
    document.addEventListener('pointercancel', onPointerCancel, true)
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mousemove', onPanMove)
      window.removeEventListener('mousemove', onActionBarMove)
      window.removeEventListener('mousemove', onPaletteMove)
      window.removeEventListener('mouseup', onUp)
      document.removeEventListener('mouseup', onUp, true)
      document.removeEventListener('pointerup', onPointerUp, true)
      document.removeEventListener('pointercancel', onPointerCancel, true)
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('visibilitychange', onVisibility)
      document.body.style.userSelect = ''
    }
  }, [viewport.x, viewport.y, viewport.zoom, edgeDrag, paletteDrag, nodeDefs])

  useEffect(() => {
    if (actionBarPos) return
    if (typeof window === 'undefined') return
    const actionBarHeight = actionBarRef.current?.getBoundingClientRect().height || 96
    setActionBarPos({
      x: Math.max(320, Math.round(window.innerWidth / 2 - 480)),
      y: Math.max(80, window.innerHeight - actionBarHeight - 10),
    })
  }, [actionBarPos])

  function sanitizeGraphForPersistence(
    input: WorkflowGraph,
    defs: WorkflowNodeDefinition[] = nodeDefs
  ) {
    const warnings: string[] = []
    const byType = new Map(defs.map((d) => [d.type_key, d]))
    const toolAliases: Record<string, string> = {
      'task.create': 'tasks.create',
      'task.update': 'tasks.update',
      'task.delete': 'tasks.delete',
      'task.list': 'tasks.list',
      'proposal.execute': 'proposals.execute',
    }
    const nodes = input.nodes.map((node) => {
      const data = { ...(node.data || {}) } as Record<string, unknown>
      delete data.__ui_color
      if (node.type === 'tool.call') {
        const def = byType.get(node.type)
        const available = Array.isArray((def?.params_schema_json as any)?.available_tools)
          ? (def?.params_schema_json as any).available_tools
          : []
        const allowed = new Set(
          available
            .map((t: any) => (typeof t?.tool_key === 'string' ? t.tool_key : null))
            .filter((v: string | null): v is string => Boolean(v))
        )
        const current = typeof data.tool_key === 'string' ? data.tool_key : ''
        if (current && !allowed.has(current)) {
          const alias = toolAliases[current]
          if (alias && allowed.has(alias)) {
            data.tool_key = alias
            warnings.push(`Replaced invalid tool key "${current}" with "${alias}".`)
          } else if (available[0]?.tool_key) {
            data.tool_key = available[0].tool_key
            warnings.push(`Replaced invalid tool key "${current}" with "${available[0].tool_key}".`)
          }
        }
      }
      return { ...node, data }
    })
    const nodeIds = new Set(nodes.map((node) => node.id))
    const edges = input.edges.filter((edge) => {
      const sourceOk = nodeIds.has(edge.source)
      const targetOk = nodeIds.has(edge.target)
      if (!sourceOk || !targetOk) {
        warnings.push(
          `Removed invalid edge "${edge.id}" (${edge.source} -> ${edge.target}) referencing missing node.`
        )
        return false
      }
      return true
    })
    return { graph: { ...input, nodes, edges }, warnings }
  }

  function focusNodeById(nodeId: string) {
    const node = graph.nodes.find((entry) => entry.id === nodeId)
    if (!node || !canvasRef.current) return
    const rect = canvasRef.current.getBoundingClientRect()
    const zoom = viewport.zoom || 1
    const x = node.position?.x ?? 0
    const y = node.position?.y ?? 0
    setViewport((prev) => ({
      ...prev,
      x: rect.width / 2 - (x + NODE_WIDTH / 2) * zoom,
      y: rect.height / 2 - (y + NODE_HEIGHT / 2) * zoom,
    }))
  }

  function addNode(def: WorkflowNodeDefinition, position?: { x: number; y: number }) {
    if (isWriteProtected) {
      setError('Workflow is write-protected. Disable lock to edit graph.')
      return
    }
    if (isTrigger(def.type_key)) {
      const existingTrigger = graph.nodes.find((node) => isTrigger(node.type))
      if (existingTrigger) {
        setSelectedNodeId(existingTrigger.id)
        setSelectedEdgeId(null)
        setInspectorOpen(true)
        requestAnimationFrame(() => focusNodeById(existingTrigger.id))
        const msg = 'Only one trigger is allowed. Existing trigger selected.'
        setError(msg)
        toast({ title: 'Trigger already exists', description: msg, variant: 'destructive' })
        return
      }
    }
    const id = makeNodeId()
    const data: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(def.params_schema_json || {})) {
      if (key === 'available_tools') continue
      const fieldType = getFieldType(value)
      if (fieldType === 'boolean') data[key] = false
      else if (fieldType === 'number') data[key] = 0
      else if (fieldType === 'json') data[key] = fieldType === 'json' ? [] : {}
      else data[key] = ''
    }
    if (
      def.type_key === 'tool.call' &&
      Array.isArray((def.params_schema_json as any)?.available_tools)
    ) {
      const firstTool = (def.params_schema_json as any).available_tools[0]
      data.tool_key = typeof firstTool?.tool_key === 'string' ? firstTool.tool_key : ''
      data.payload = {}
    }
    const node: WorkflowGraphNode = {
      id,
      type: def.type_key,
      label: def.display_name,
      data,
      position: position || {
        x: WORLD_ORIGIN + 90 + (graph.nodes.length % 4) * 260,
        y: WORLD_ORIGIN + 90 + graph.nodes.length * 22,
      },
    }
    applyGraphWithHistory({ ...graph, nodes: [...graph.nodes, node] })
    setSelectedNodeId(id)
    setDirty(true)
  }

  function validateConnection(
    sourceId: string,
    targetId: string,
    branchValue?: string
  ): string | null {
    if (!sourceId || !targetId) return 'Source and target are required.'
    if (sourceId === targetId) return 'Self-connections are not allowed.'
    const sourceNode = nodeById.get(sourceId)
    const targetNode = nodeById.get(targetId)
    if (!sourceNode || !targetNode) return 'Source or target node not found.'
    if (isTrigger(targetNode.type)) return 'Triggers cannot have incoming connections.'

    const triggerCount = graph.nodes.filter((node) => isTrigger(node.type)).length
    if (triggerCount > 1) return 'Only one trigger node is allowed.'

    const existingOut = graph.edges.filter((edge) => edge.source === sourceId)
    if (!isBranchNode(sourceNode.type) && existingOut.length >= 1) {
      return 'This node type supports only one outgoing connection.'
    }

    if (sourceNode.type === 'if_else') {
      const branch = normalizedBranch(branchValue)
      if (!branch) return 'if_else edge requires true or false branch.'
      const sameBranchExists = existingOut.some(
        (edge) => normalizedBranch(edge.data?.branch ?? edge.sourceHandle) === branch
      )
      if (sameBranchExists) return `if_else already has a "${branch}" connection.`
      if (existingOut.length >= 2) return 'if_else supports exactly two outgoing edges.'
    }

    if (sourceNode.type === 'switch' && existingOut.length >= 8) {
      return 'switch node already reached max outgoing connections (8).'
    }

    const createsDuplicate = graph.edges.some(
      (edge) => edge.source === sourceId && edge.target === targetId
    )
    if (createsDuplicate) return 'This connection already exists.'

    return null
  }

  function onCanvasWheel(event: WheelEvent<HTMLDivElement>) {
    if (!event.ctrlKey && !event.metaKey) return
    const delta = -event.deltaY
    setViewport((prev) => {
      const rect = canvasRef.current?.getBoundingClientRect()
      const oldZoom = prev.zoom || 1
      const nextZoom = Math.min(2.2, Math.max(0.45, oldZoom + (delta > 0 ? 0.08 : -0.08)))
      if (!rect || nextZoom === oldZoom) return { ...prev, zoom: Number(nextZoom.toFixed(2)) }
      const pointerX = event.clientX - rect.left
      const pointerY = event.clientY - rect.top
      const worldX = (pointerX - prev.x) / oldZoom
      const worldY = (pointerY - prev.y) / oldZoom
      const nextX = pointerX - worldX * nextZoom
      const nextY = pointerY - worldY * nextZoom
      return { x: nextX, y: nextY, zoom: Number(nextZoom.toFixed(2)) }
    })
  }

  function createEdge(sourceId: string, targetId: string, branchInput?: string | null) {
    if (isWriteProtected) {
      setError('Workflow is write-protected. Disable lock to edit graph.')
      return false
    }
    const sourceNode = nodeById.get(sourceId)
    let inferredBranch = sourceNode?.type === 'if_else' ? normalizedBranch(branchInput) : null
    if (sourceNode?.type === 'if_else' && !inferredBranch) {
      const existingOut = graph.edges.filter((edge) => edge.source === sourceId)
      inferredBranch = existingOut.length === 0 ? 'true' : existingOut.length === 1 ? 'false' : null
    }

    const validationError = validateConnection(sourceId, targetId, inferredBranch ?? undefined)
    if (validationError) {
      const explanation =
        validationError === 'This node type supports only one outgoing connection.'
          ? 'This node can only continue to one next step. Delete the existing outgoing edge first, or use a branch node (if_else/switch).'
          : validationError
      setError(explanation)
      toast({ title: 'Connection blocked', description: explanation, variant: 'destructive' })
      return false
    }
    const branch = sourceNode?.type === 'if_else' ? inferredBranch : null
    const newEdge: WorkflowGraphEdge = {
      id: makeEdgeId(),
      source: sourceId,
      target: targetId,
      sourceHandle: branch || undefined,
      targetHandle: undefined,
      data: branch ? { branch } : {},
    }
    const next = { ...graph, edges: [...graph.edges, newEdge] }
    applyGraphWithHistory(next)
    setSelectedEdgeId(newEdge.id)
    setError(null)
    setDirty(true)
    return true
  }

  function beginEdgeDrag(sourceNodeId: string, sourceHandle?: string | null) {
    if (isWriteProtected) {
      setError('Workflow is write-protected. Disable lock to edit graph.')
      return
    }
    const source = nodeById.get(sourceNodeId)
    if (!source) return
    const pos = source.position || { x: 0, y: 0 }
    const handleBranch = source.type === 'if_else' ? normalizedBranch(sourceHandle) : null
    const handleY = outputHandleY(source.type, handleBranch)
    setEdgeDrag({
      sourceId: sourceNodeId,
      sourceHandle: handleBranch,
      startX: pos.x + NODE_WIDTH,
      startY: pos.y + handleY,
      x: pos.x + NODE_WIDTH + 40,
      y: pos.y + handleY,
    })
    document.body.style.userSelect = 'none'
  }

  async function saveGraphClick() {
    if (!automationId) return
    if (isWriteProtected) {
      setError('Workflow is write-protected. Disable lock to save.')
      return
    }
    setSaving(true)
    setError(null)
    try {
      const { graph: sanitized, warnings } = sanitizeGraphForPersistence(graph)
      if (warnings.length > 0) {
        setGraph(sanitized)
        toast({ title: 'Graph normalized', description: warnings[0] })
      }
      const result = await saveWorkflowGraph(automationId, sanitized)
      setGraphHash(result.graph_hash)
      toast({ title: 'Workflow saved' })
      setDirty(false)
      if (typeof window !== 'undefined' && draftKey) {
        window.localStorage.removeItem(draftKey)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }

  async function compileClick() {
    if (!automationId) return
    if (isWriteProtected) {
      setError('Workflow is write-protected. Disable lock to compile.')
      return
    }
    setCompiling(true)
    setError(null)
    setCompileIssues([])
    try {
      const { graph: sanitized, warnings } = sanitizeGraphForPersistence(graph)
      if (warnings.length > 0) {
        setGraph(sanitized)
        toast({ title: 'Graph normalized', description: warnings[0] })
      }
      await saveWorkflowGraph(automationId, sanitized)
      const result = await compileWorkflow(automationId)
      setCompileResult(result)
      setGraphHash(result.graph_hash)
      toast({ title: 'Compile successful' })
      setDirty(false)
      if (typeof window !== 'undefined' && draftKey) {
        window.localStorage.removeItem(draftKey)
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Compile failed'
      setError(message)
      setCompileIssues(parseCompileErrors(message))
    } finally {
      setCompiling(false)
    }
  }

  async function runClick() {
    if (!automationId) return
    if (workflowNeedsHatContext && !runHatId) {
      setError('Select a Hat context before running this workflow.')
      return
    }
    const previousRunDetails = runDetails
    setRunDetails({
      run: {
        id: 'pending',
        status: 'preparing',
        started_at: new Date().toISOString(),
      },
      items: [],
      proposals: [],
      action_logs: [],
      trace_events: [],
      compiled: null,
      graph: graph as unknown as Record<string, unknown>,
      run_result_snapshot: null,
      research_result: null,
    })
    setRunClockNow(Date.now())
    setRunning(true)
    setError(null)
    setCompileIssues([])
    try {
      let graphForRun = graph
      const hasPersistReportNode = graphForRun.nodes.some(
        (node) => node.type === 'research.persist_report'
      )
      if (hasPersistReportNode) {
        const maybeAdjustedNodes = graphForRun.nodes.map((node) => {
          if (node.type !== 'gate.approval') return node
          const data = asJsonRecord(node.data)
          if (data.required !== true) return node
          return {
            ...node,
            data: {
              ...data,
              required: false,
              reason:
                typeof data.reason === 'string' && data.reason.trim().length > 0
                  ? data.reason
                  : 'Optional review checkpoint before persisting report.',
            },
          }
        })
        if (maybeAdjustedNodes.some((node, index) => node !== graphForRun.nodes[index])) {
          graphForRun = { ...graphForRun, nodes: maybeAdjustedNodes }
          applyGraphWithHistory(graphForRun)
          setDirty(true)
          toast({
            title: 'Onboarding gate adjusted',
            description: 'Set approval gate to optional for this research run.',
          })
        }
      }

      const { graph: sanitized, warnings } = sanitizeGraphForPersistence(graphForRun)
      if (warnings.length > 0) {
        setGraph(sanitized)
        toast({ title: 'Graph normalized', description: warnings[0] })
      }
      await saveWorkflowGraph(automationId, sanitized)
      const compiled = await compileWorkflow(automationId)
      setCompileResult(compiled)
      setGraphHash(compiled.graph_hash)
      setDirty(false)
      graphForRun = sanitized

      const runResult = await runWorkflow(automationId, {
        trigger: 'manual',
        triggerContext: workflowNeedsHatContext
          ? {
              trigger_type: 'builder',
              hat_id: runHatId,
            }
          : undefined,
      })
      const runId = String((runResult.run as any)?.id || '')
      if (runId) {
        setRunDetails({
          run: runResult.run || {
            id: runId,
            status: 'running',
            started_at: new Date().toISOString(),
          },
          items: [],
          proposals: [],
          action_logs: [],
          trace_events: [],
          compiled: null,
          graph: graphForRun as unknown as Record<string, unknown>,
          run_result_snapshot: null,
          research_result: null,
        })
        let latestDetails: WorkflowRunDetails | null = null
        let completed = false

        for (let attempt = 0; attempt < 80; attempt += 1) {
          latestDetails = await getWorkflowRunDetails(runId)
          setRunDetails(latestDetails)
          const status = String((latestDetails.run as any)?.status || '').toLowerCase()
          if (isTerminalRunStatus(status)) {
            completed = true
            if (status === 'success') {
              toast({ title: 'Run completed' })
            } else if (status === 'blocked') {
              toast({
                title: 'Run blocked for approval',
                description: 'Open Approvals to continue this workflow.',
              })
            } else {
              toast({
                title: `Run ended with status: ${status}`,
                variant: 'destructive',
              })
            }
            break
          }
          await sleep(450)
        }

        if (!completed) {
          toast({
            title: 'Run queued',
            description: 'Execution is still in progress. Open run details to monitor it.',
          })
        }
      } else {
        toast({
          title: 'Run queued',
          description: 'Workflow execution was queued.',
        })
      }
    } catch (err) {
      setRunDetails(previousRunDetails)
      setError(err instanceof Error ? err.message : 'Run failed')
    } finally {
      setRunning(false)
    }
  }

  async function toggleEnabled(enabled: boolean) {
    if (!automationId || !automation) return
    try {
      await publishWorkflow(automationId, {
        is_enabled: enabled,
        dry_run_only: automation.dry_run_only,
        enable_writes: automation.enable_writes,
      })
      const updated = await getAutomationById(automationId)
      setAutomation(updated)
      toast({ title: enabled ? 'Workflow enabled' : 'Workflow disabled' })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Publish failed')
    }
  }

  async function restoreLastSavedGraph() {
    if (!automationId) return
    try {
      const graphPayload = await getWorkflowGraph(automationId)
      const restored = graphPayload.graph || DEFAULT_GRAPH
      historyMuteRef.current = true
      setGraph(restored)
      historyRef.current = [cloneGraph(restored)]
      historyIndexRef.current = 0
      historyMuteRef.current = false
      setGraphHash(graphPayload.graph_hash || null)
      setGraphSource(graphPayload.source || null)
      setDirty(false)
      setSelectedEdgeId(null)
      setSelectedNodeId(restored.nodes?.[0]?.id || null)
      toast({ title: 'Restored last saved graph' })
      requestAnimationFrame(() => {
        fitToGraphFrom(restored)
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to restore graph')
    }
  }

  async function saveWorkflowName() {
    if (!automationId) return
    if (isWriteProtected) {
      setError('Workflow is write-protected. Disable lock to rename.')
      return
    }
    const nextName = nameDraft.trim()
    if (!nextName) {
      setError('Workflow name cannot be empty.')
      return
    }
    if (nextName === automation?.name) {
      setNameEditing(false)
      return
    }
    setRenaming(true)
    try {
      const result = await updateAutomation(automationId, { name: nextName })
      setAutomation(result.automation)
      setNameEditing(false)
      toast({ title: 'Workflow name updated' })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to rename workflow')
    } finally {
      setRenaming(false)
    }
  }

  function setNodeField(key: string, value: unknown) {
    if (!selectedNodeId) return
    if (isWriteProtected) {
      setError('Workflow is write-protected. Disable lock to edit node settings.')
      return
    }
    applyGraphWithHistory({
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.id === selectedNodeId
          ? { ...node, data: { ...(node.data || {}), [key]: value } }
          : node
      ),
    })
    setDirty(true)
  }

  function setToolPayloadField(key: string, value: unknown) {
    if (!selectedNode || selectedNode.type !== 'tool.call') return
    const currentPayload = asJsonRecord((selectedNode.data || {}).payload)
    const nextPayload: JsonRecord = { ...currentPayload }
    const shouldDelete =
      value === null ||
      typeof value === 'undefined' ||
      (typeof value === 'string' && value.trim().length === 0) ||
      (Array.isArray(value) && value.length === 0)
    if (shouldDelete) {
      delete nextPayload[key]
    } else {
      nextPayload[key] = value
    }
    setNodeField('payload', nextPayload)
  }

  function removeSelectedNode() {
    if (!selectedNodeId) return
    if (isWriteProtected) {
      setError('Workflow is write-protected. Disable lock to delete nodes.')
      return
    }
    applyGraphWithHistory({
      ...graph,
      nodes: graph.nodes.filter((node) => node.id !== selectedNodeId),
      edges: graph.edges.filter(
        (edge) => edge.source !== selectedNodeId && edge.target !== selectedNodeId
      ),
    })
    setSelectedNodeId(null)
    setDirty(true)
  }

  function removeSelectedEdge() {
    if (!selectedEdgeId) return
    if (isWriteProtected) {
      setError('Workflow is write-protected. Disable lock to delete edges.')
      return
    }
    applyGraphWithHistory({
      ...graph,
      edges: graph.edges.filter((edge) => edge.id !== selectedEdgeId),
    })
    setSelectedEdgeId(null)
    setDirty(true)
  }

  function undoGraph() {
    if (historyIndexRef.current <= 0) return
    historyIndexRef.current -= 1
    historyMuteRef.current = true
    setGraph(cloneGraph(historyRef.current[historyIndexRef.current]))
    historyMuteRef.current = false
    setDirty(true)
  }

  function redoGraph() {
    if (historyIndexRef.current >= historyRef.current.length - 1) return
    historyIndexRef.current += 1
    historyMuteRef.current = true
    setGraph(cloneGraph(historyRef.current[historyIndexRef.current]))
    historyMuteRef.current = false
    setDirty(true)
  }

  function copySelectedNodeToClipboard() {
    if (!selectedNodeId) return false
    const node = graph.nodes.find((entry) => entry.id === selectedNodeId)
    if (!node) return false
    nodeClipboardRef.current = {
      type: node.type,
      label: node.label ?? undefined,
      data: { ...(node.data || {}) },
      position: node.position ? { ...node.position } : undefined,
      pasteCount: 0,
    }
    return true
  }

  function pasteNodeFromClipboard() {
    const clip = nodeClipboardRef.current
    if (!clip) return false
    const offsetStep = 28
    const nextPasteCount = (clip.pasteCount || 0) + 1
    const basePos = clip.position || {
      x: WORLD_ORIGIN + 90 + (graph.nodes.length % 4) * 260,
      y: WORLD_ORIGIN + 90 + graph.nodes.length * 22,
    }
    const newNode: WorkflowGraphNode = {
      id: makeNodeId(),
      type: clip.type,
      label: clip.label,
      data: { ...(clip.data || {}) },
      position: {
        x: basePos.x + offsetStep * nextPasteCount,
        y: basePos.y + offsetStep * nextPasteCount,
      },
    }
    applyGraphWithHistory({
      ...graph,
      nodes: [...graph.nodes, newNode],
    })
    nodeClipboardRef.current = { ...clip, pasteCount: nextPasteCount }
    setSelectedNodeId(newNode.id)
    setSelectedEdgeId(null)
    setDirty(true)
    return true
  }

  function fitToGraphFrom(targetGraph: WorkflowGraph) {
    if (!targetGraph.nodes.length || !canvasRef.current) {
      setViewport({ x: 40, y: 70, zoom: 1 })
      return
    }
    const minX = Math.min(...targetGraph.nodes.map((n) => n.position?.x ?? 0))
    const minY = Math.min(...targetGraph.nodes.map((n) => n.position?.y ?? 0))
    const maxX = Math.max(...targetGraph.nodes.map((n) => (n.position?.x ?? 0) + NODE_WIDTH))
    const maxY = Math.max(...targetGraph.nodes.map((n) => (n.position?.y ?? 0) + NODE_HEIGHT))
    const rect = canvasRef.current.getBoundingClientRect()
    const pad = 120
    const width = Math.max(1, maxX - minX + pad * 2)
    const height = Math.max(1, maxY - minY + pad * 2)
    const z = Math.max(0.45, Math.min(1.5, Math.min(rect.width / width, rect.height / height)))
    setViewport({
      zoom: Number(z.toFixed(2)),
      x: rect.width / 2 - ((minX + maxX) / 2) * z,
      y: rect.height / 2 - ((minY + maxY) / 2) * z,
    })
  }

  function zoomBy(step: number) {
    const rect = canvasRef.current?.getBoundingClientRect()
    if (!rect) return
    const pointerX = rect.width / 2
    const pointerY = rect.height / 2
    setViewport((prev) => {
      const oldZoom = prev.zoom || 1
      const nextZoom = Math.min(2.2, Math.max(0.45, oldZoom + step))
      const worldX = (pointerX - prev.x) / oldZoom
      const worldY = (pointerY - prev.y) / oldZoom
      return {
        x: pointerX - worldX * nextZoom,
        y: pointerY - worldY * nextZoom,
        zoom: Number(nextZoom.toFixed(2)),
      }
    })
  }

  function toggleFitOrRestore() {
    if (fitRestoreRef.current) {
      setViewport(fitRestoreRef.current)
      fitRestoreRef.current = null
      return
    }
    fitRestoreRef.current = { ...viewport }
    fitToGraphFrom(graph)
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const isEditable =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.isContentEditable === true ||
        // The open list of a select has the focus on its entries; Delete there is not meant for the node.
        Boolean(target?.closest?.('[role="listbox"]'))
      const meta = event.metaKey || event.ctrlKey
      if (meta && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void saveGraphClick()
        return
      }
      if (meta && event.key.toLowerCase() === 'z') {
        event.preventDefault()
        if (event.shiftKey) redoGraph()
        else undoGraph()
        return
      }
      if (meta && event.key.toLowerCase() === 'y') {
        event.preventDefault()
        redoGraph()
        return
      }
      if (event.key === 'Escape') {
        draggingRef.current = null
        panningRef.current = null
        actionBarDragRef.current = null
        setEdgeDrag(null)
        document.body.style.userSelect = ''
        return
      }
      if (isEditable) return
      if (meta && event.key.toLowerCase() === 'c') {
        const copied = copySelectedNodeToClipboard()
        if (copied) {
          event.preventDefault()
          toast({ title: 'Node copied' })
        }
        return
      }
      if (meta && event.key.toLowerCase() === 'v') {
        const pasted = pasteNodeFromClipboard()
        if (pasted) {
          event.preventDefault()
          toast({ title: 'Node pasted' })
        }
        return
      }
      if (meta && event.key.toLowerCase() === 'd') {
        const copied = copySelectedNodeToClipboard()
        if (copied) {
          const duplicated = pasteNodeFromClipboard()
          if (duplicated) {
            event.preventDefault()
            toast({ title: 'Node duplicated' })
          }
        }
        return
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault()
        if (selectedEdgeId) removeSelectedEdge()
        else if (selectedNodeId) removeSelectedNode()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selectedNodeId, selectedEdgeId, graph])

  async function closeBuilder() {
    if (!dirty) {
      router.push('/automations')
      return
    }
    const saveBeforeClose = window.confirm(
      'You have unsaved changes. Click OK to save before closing. Click Cancel to keep a local draft and close now.'
    )
    if (saveBeforeClose) {
      await saveGraphClick()
    } else if (draftKey) {
      window.localStorage.setItem(draftKey, JSON.stringify(graph))
    }
    router.push('/automations')
  }

  if (!automationId) {
    return (
      <div className={css.standIn}>
        <StateNotice kind="empty" message="Missing behavior id." />
      </div>
    )
  }

  if (loading) {
    return (
      <div className={css.standIn}>
        <StateNotice kind="loading" message="Loading behavior builder" />
      </div>
    )
  }

  if (!automation) {
    return (
      <div className={css.standIn}>
        <Card size="lg">
          <div className={css.unavailable}>
            <PageHeader
              title="Behavior unavailable"
              description={
                error ||
                'This behavior does not exist in the active workspace, or it could not load.'
              }
            />
            <div className={css.actions}>
              <Button size="sm" onClick={() => router.push('/automations')}>
                Back to Behaviors
              </Button>
              <Button size="sm" variant="neutral" onClick={() => void bootstrap()}>
                Try again
              </Button>
            </div>
          </div>
        </Card>
      </div>
    )
  }

  return (
    <div ref={rootRef} className={css.root}>
      <div
        ref={canvasRef}
        className={css.canvas}
        onWheel={onCanvasWheel}
        onMouseDown={(event) => {
          const target = event.target as HTMLElement
          if (target.closest('[data-node-id]')) return
          if (event.button !== 0) return
          panningRef.current = {
            startX: event.clientX,
            startY: event.clientY,
            originX: viewport.x,
            originY: viewport.y,
          }
          document.body.style.userSelect = 'none'
        }}
        onClick={() => {
          setSelectedNodeId(null)
          setSelectedEdgeId(null)
          setInspectorOpen(false)
        }}
        onMouseUp={() => {
          if (draggingRef.current) {
            pushHistorySnapshot(graphRef.current)
          }
          draggingRef.current = null
          panningRef.current = null
          actionBarDragRef.current = null
          setEdgeDrag(null)
          document.body.style.userSelect = ''
        }}
        onMouseLeave={() => {
          if (draggingRef.current || panningRef.current || edgeDrag) {
            if (draggingRef.current) {
              pushHistorySnapshot(graphRef.current)
            }
            draggingRef.current = null
            panningRef.current = null
            actionBarDragRef.current = null
            setEdgeDrag(null)
            document.body.style.userSelect = ''
          }
        }}
      >
        <div
          className={css.world}
          style={{
            width: WORLD_SIZE,
            height: WORLD_SIZE,
            transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`,
          }}
        >
          <svg className={css.edges}>
            {graph.edges.map((edge) => {
              const source = nodeById.get(edge.source)
              const target = nodeById.get(edge.target)
              if (!source || !target) return null
              const sourcePos = source.position || { x: 0, y: 0 }
              const targetPos = target.position || { x: 0, y: 0 }
              const edgeSelected = edge.id === selectedEdgeId
              const edgeRunActive = runGraphState.activeEdgeIds.has(edge.id)
              const edgeRunVisited = runGraphState.visitedEdgeIds.has(edge.id)
              const branch = normalizedBranch(edge.data?.branch ?? edge.sourceHandle)
              const sourceYShift = outputHandleY(source.type, branch)
              const path = edgePath(
                sourcePos.x + NODE_WIDTH,
                sourcePos.y + sourceYShift,
                targetPos.x,
                targetPos.y + HANDLE_Y_DEFAULT
              )
              return (
                <g key={edge.id}>
                  <path
                    d={path}
                    className={css.edgeHit}
                    strokeWidth={14}
                    onClick={(event) => {
                      event.stopPropagation()
                      setSelectedEdgeId(edge.id)
                      setSelectedNodeId(null)
                      setInspectorOpen(true)
                    }}
                  />
                  <path
                    d={path}
                    className={css.edge}
                    data-state={
                      edgeSelected
                        ? 'selected'
                        : edgeRunActive
                          ? 'active'
                          : edgeRunVisited
                            ? 'visited'
                            : undefined
                    }
                    strokeWidth={edgeSelected || edgeRunActive ? 3 : 2}
                  />
                  {branch ? (
                    <text
                      x={(sourcePos.x + targetPos.x + NODE_WIDTH) / 2}
                      y={(sourcePos.y + targetPos.y) / 2}
                      className={css.edgeLabel}
                    >
                      {branch}
                    </text>
                  ) : null}
                </g>
              )
            })}
            {edgeDrag ? (
              <path
                d={edgePath(edgeDrag.startX, edgeDrag.startY, edgeDrag.x, edgeDrag.y)}
                className={css.edge}
                data-state="draft"
                strokeWidth={2}
              />
            ) : null}
          </svg>

          {graph.nodes.map((node) => {
            const pos = node.position || { x: 0, y: 0 }
            const selected = node.id === selectedNodeId
            const runActive = runGraphState.activeNodeIds.has(node.id)
            const runVisited = runGraphState.visitedNodeIds.has(node.id)
            const runStatus = runNodeStatusMap.get(node.id) || null
            return (
              <div
                data-node-id={node.id}
                key={node.id}
                className={css.node}
                data-selected={selected || undefined}
                data-active={runActive || undefined}
                data-run={runVisited ? (runStatus ?? undefined) : undefined}
                style={{ left: pos.x, top: pos.y, width: NODE_WIDTH, height: NODE_HEIGHT }}
                onClick={(event) => {
                  event.stopPropagation()
                  const isSame = selectedNodeId === node.id
                  if (isSame) {
                    setSelectedNodeId(null)
                    setSelectedEdgeId(null)
                    setInspectorOpen(false)
                  } else {
                    setSelectedNodeId(node.id)
                    setSelectedEdgeId(null)
                  }
                }}
                onDoubleClick={(event) => {
                  event.stopPropagation()
                  const isSame = selectedNodeId === node.id
                  if (isSame && inspectorOpen) {
                    setInspectorOpen(false)
                  } else {
                    setSelectedNodeId(node.id)
                    setSelectedEdgeId(null)
                    setInspectorOpen(true)
                  }
                }}
                onMouseDown={(event) => {
                  if (event.button !== 0) return
                  event.stopPropagation()
                  const rect = (event.currentTarget as HTMLDivElement).getBoundingClientRect()
                  const zoom = viewport.zoom || 1
                  draggingRef.current = {
                    nodeId: node.id,
                    offsetX: (event.clientX - rect.left) / zoom,
                    offsetY: (event.clientY - rect.top) / zoom,
                  }
                  document.body.style.userSelect = 'none'
                }}
              >
                <div
                  className={css.nodeHead}
                  style={
                    nodeColor(node)
                      ? ({ '--builder-node-color': nodeColor(node) } as CSSProperties)
                      : undefined
                  }
                >
                  <span className={css.truncate}>{node.type}</span>
                  <span className={css.id}>{node.id}</span>
                </div>
                <div className={css.nodeBody}>
                  <div className={cn(css.nodeTitle, css.truncate)}>{nodeLabel(node, nodeDefs)}</div>
                  <div className={cn(css.meta, css.truncate)}>{node.type}</div>
                  {runStatus ? <RunStatusBadge status={runStatus} /> : null}
                </div>
                <button
                  type="button"
                  className={css.handle}
                  data-side="in"
                  style={{ top: HANDLE_Y_DEFAULT - 2 }}
                  aria-label="Input handle"
                />
                {node.type === 'if_else' ? (
                  <>
                    <button
                      type="button"
                      className={css.handle}
                      data-side="out"
                      data-branch="true"
                      style={{ top: HANDLE_Y_TRUE - 2 }}
                      aria-label="True output handle"
                      title="True branch"
                      onMouseDown={(event) => {
                        if (event.button !== 0) return
                        event.stopPropagation()
                        beginEdgeDrag(node.id, 'true')
                      }}
                    />
                    <button
                      type="button"
                      className={css.handle}
                      data-side="out"
                      data-branch="false"
                      style={{ top: HANDLE_Y_FALSE - 2 }}
                      aria-label="False output handle"
                      title="False branch"
                      onMouseDown={(event) => {
                        if (event.button !== 0) return
                        event.stopPropagation()
                        beginEdgeDrag(node.id, 'false')
                      }}
                    />
                    <span
                      className={css.branchMark}
                      data-branch="true"
                      style={{ top: HANDLE_Y_TRUE - 6 }}
                    >
                      T
                    </span>
                    <span
                      className={css.branchMark}
                      data-branch="false"
                      style={{ top: HANDLE_Y_FALSE - 6 }}
                    >
                      F
                    </span>
                  </>
                ) : (
                  <button
                    type="button"
                    className={css.handle}
                    data-side="out"
                    style={{ top: HANDLE_Y_DEFAULT - 2 }}
                    aria-label="Output handle"
                    onMouseDown={(event) => {
                      if (event.button !== 0) return
                      event.stopPropagation()
                      beginEdgeDrag(node.id)
                    }}
                  />
                )}
              </div>
            )
          })}
        </div>
        {paletteDrag ? (
          <div className={css.dropZone} />
        ) : null}
      </div>

      <div className={css.header}>
        <div className={css.titleGroup}>
          <span className={css.crumb}>Workflow /</span>
          {nameEditing ? (
            <div className={css.nameField}>
              <Input
                size="sm"
                aria-label="Workflow name"
                value={nameDraft}
                onChange={(event) => setNameDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void saveWorkflowName()
                  if (event.key === 'Escape') {
                    setNameDraft(automation?.name || '')
                    setNameEditing(false)
                  }
                }}
                onBlur={() => void saveWorkflowName()}
                autoFocus
                disabled={renaming}
              />
            </div>
          ) : (
            <h1 className={cn(css.name, css.truncate)}>{automation?.name || 'Workflow'}</h1>
          )}
          {!nameEditing ? (
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="action.edit"
              onClick={() => setNameEditing(true)}
              aria-label="Edit workflow name"
              disabled={isWriteProtected}
            />
          ) : null}
          {isWriteProtected ? (
            <Badge size="xs" tone="warning" icon="action.lock">
              Write-Protected
            </Badge>
          ) : null}
        </div>
        <Button
          variant="ghost"
          size="sm"
          leadingIcon="action.refresh"
          foldLabel
          className={css.refresh}
          onClick={() => void bootstrap()}
        >
          Refresh
        </Button>
        {runTelemetry ? (
          <div className={css.telemetry}>
            <span className={css.strong}>{runTelemetry.status}</span>
            <span>items {runTelemetry.totalItems}</span>
            <span>ok {runTelemetry.success}</span>
            <span>blocked {runTelemetry.blocked}</span>
            <span>error {runTelemetry.failed}</span>
            <span>skipped {runTelemetry.skipped}</span>
            <span className={css.mono}>
              {runTelemetry.elapsedMs != null ? formatElapsed(runTelemetry.elapsedMs) : '00:00'}
            </span>
          </div>
        ) : null}
        <div className={css.headerEnd}>
          {dirty ? (
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="action.retry"
              onClick={() => void restoreLastSavedGraph()}
              aria-label="Restore last saved workflow graph"
            />
          ) : null}
          <span className={css.saveState}>
            <StatusDot tone={dirty ? 'warning' : 'success'}>
              {dirty ? 'Unsaved changes' : 'Saved'}
            </StatusDot>
            {lastAutosaveAt ? (
              <span className={css.meta}>
                Autosaved {formatDisplayStamp(null, lastAutosaveAt, undefined, { style: { hour: 'numeric', minute: '2-digit', second: '2-digit' } })}
              </span>
            ) : null}
          </span>
          <Label htmlFor="builder-enabled">{automation?.is_enabled ? 'Enabled' : 'Disabled'}</Label>
          <Switch
            flush
            id="builder-enabled"
            checked={Boolean(automation?.is_enabled)}
            onCheckedChange={toggleEnabled}
          />
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            icon="action.close"
            onClick={() => void closeBuilder()}
            hitArea="always"
            aria-label="Close builder"
          />
        </div>
      </div>

      <aside className={css.palette} data-open={paletteOpen || undefined}>
        <div className={css.palettePanel}>
          <div className={cn(css.panelHead, css.paletteInset)}>
            <h2 className={css.panelTitle}>
              <SaraIcon name="navigation.overview" size="md" decorative />
              Palette
            </h2>
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="navigation.chevronLeft"
              onClick={() => setPaletteOpen(false)}
              aria-label="Close palette"
            />
          </div>
          <div className={css.paletteInset}>
            <SearchField
              value={paletteQuery}
              onChange={setPaletteQuery}
              placeholder="Search nodes/tools..."
              clearLabel="Clear search"
            />
          </div>
          <div className={css.paletteList}>
            {groupedPalette.map(([category, defs]) => (
              <section key={category}>
                <h3 className={css.paletteGroup}>{category}</h3>
                <Card flush>
                  {defs.map((def) => (
                    <ListRow
                      key={def.type_key}
                      density="compact"
                      title={def.display_name}
                      preview={def.type_key}
                      onClick={() => addNode(def)}
                      onMouseDown={(event) => {
                        if (event.button !== 0) return
                        event.preventDefault()
                        setPaletteDrag({
                          defTypeKey: def.type_key,
                          x: event.clientX,
                          y: event.clientY,
                        })
                        document.body.style.userSelect = 'none'
                      }}
                    />
                  ))}
                </Card>
              </section>
            ))}
          </div>
        </div>
      </aside>

      {!paletteOpen ? (
        <Button
          variant="neutral"
          size="sm"
          iconOnly
          icon="navigation.chevronRight"
          className={css.openPalette}
          onClick={() => setPaletteOpen(true)}
          aria-label="Open palette"
        />
      ) : null}

      <aside className={css.inspector} data-open={inspectorOpen || undefined}>
        {inspectorOpen ? (
          <div className={css.inspectorPanel}>
            <div className={css.panelHead}>
              <h2 className={css.panelTitle}>
                <SaraIcon name="action.display" size="md" decorative />
                Inspector
              </h2>
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                icon="navigation.chevronRight"
                onClick={() => setInspectorOpen(false)}
                hitArea="always"
                aria-label="Close inspector"
              />
            </div>
            <div className={css.fields}>
              {selectedNode ? (
                <>
                  {runNodeOutputMap.get(selectedNode.id) ? (
                    <PanelCard as="h3" title="Last run output (this node)">
                      <CodeBlock label="Last run output (this node)" maxHeight="md">
                        {pretty(runNodeOutputMap.get(selectedNode.id))}
                      </CodeBlock>
                    </PanelCard>
                  ) : null}
                  <PanelCard
                    as="h3"
                    title={nodeLabel(selectedNode, nodeDefs)}
                    aside="Node"
                    description={
                      NODE_HELP[selectedNode.type] ||
                      'Configure this node and connect it into your workflow.'
                    }
                  >
                    <Accordion variant="plain" type="single" collapsible>
                      <AccordionItem value="debug">
                        <AccordionTrigger>Debug</AccordionTrigger>
                        <AccordionContent>
                          <div>id: {selectedNode.id}</div>
                          <div>type: {selectedNode.type}</div>
                        </AccordionContent>
                      </AccordionItem>
                    </Accordion>
                  </PanelCard>

                  <Field label="Display Name">
                    <Input
                      size="sm"
                      value={selectedNode.label || ''}
                      onChange={(event) => {
                        applyGraphWithHistory({
                          ...graph,
                          nodes: graph.nodes.map((node) =>
                            node.id === selectedNode.id
                              ? { ...node, label: event.target.value }
                              : node
                          ),
                        })
                        setDirty(true)
                      }}
                    />
                  </Field>

                  <Field label="Node Color">
                    <Input
                      size="sm"
                      type="color"
                      value={String((selectedNode.data as any)?.__ui_color || '#f8fafc')}
                      onChange={(event) => setNodeField('__ui_color', event.target.value)}
                    />
                  </Field>

                  <div className={css.fields}>
                    {Object.entries(selectedNodeDef?.params_schema_json || {}).map(
                      ([key, schemaValue]) => {
                        if (selectedNode.type === 'trigger.schedule' && key === 'source_provider') {
                          return null
                        }
                        if (
                          selectedNode.type === 'trigger.manual' &&
                          (key === 'source_provider' ||
                            key === 'event_key' ||
                            key === 'schedule_cron' ||
                            key === 'schedule_timezone')
                        ) {
                          return null
                        }
                        if (key === 'available_tools') return null
                        const fieldType = getFieldType(schemaValue)
                        const current = (selectedNode.data || {})[key]
                        const label = prettyLabel(key)
                        const help = FIELD_HELP[key]

                        const isAgentIdField =
                          key === 'agent_id' ||
                          key === 'delegate_to_agent_id' ||
                          key.endsWith('_agent_id')
                        if (isAgentIdField && agentOptions.length > 0) {
                          return (
                            <SelectField
                              key={key}
                              label={label}
                              description={help}
                              value={String(current ?? '')}
                              onValueChange={(value) => setNodeField(key, value)}
                              options={[
                                { value: '', label: 'Select AI Employee' },
                                ...agentOptions.map((agent) => ({
                                  value: agent.id,
                                  label: agent.role ? `${agent.label} · ${agent.role}` : agent.label,
                                })),
                              ]}
                            />
                          )
                        }
                        if (key === 'hat_id') {
                          return (
                            <SelectField
                              key={key}
                              label={label}
                              description={help}
                              value={String(current ?? '')}
                              onValueChange={(value) => setNodeField(key, value || null)}
                              options={[
                                { value: '', label: 'No specific hat' },
                                ...hatsOptions.map((hat) => ({ value: hat.id, label: hat.name })),
                              ]}
                            />
                          )
                        }
                        if (key === 'policy_id') {
                          return (
                            <SelectField
                              key={key}
                              label={label}
                              description={help}
                              value={String(current ?? '')}
                              onValueChange={(value) => setNodeField(key, value || null)}
                              options={[
                                { value: '', label: 'No policy override' },
                                ...policiesOptions.map((policy) => ({ value: policy.id, label: policy.name })),
                              ]}
                            />
                          )
                        }
                        if (key === 'source_provider') {
                          const providerOptions = [
                            { value: '', label: 'Any provider' },
                            { value: 'gmail', label: 'Gmail' },
                            { value: 'google', label: 'Google' },
                            { value: 'microsoft', label: 'Microsoft' },
                            { value: 'outlook', label: 'Outlook' },
                            { value: 'imap', label: 'IMAP' },
                          ]
                          return (
                            <SelectField
                              key={key}
                              label={label}
                              description={help}
                              value={String(current ?? '')}
                              onValueChange={(value) => setNodeField(key, value || null)}
                              options={providerOptions}
                            />
                          )
                        }
                        if (key === 'event_key') {
                          const provider = String(
                            (selectedNode.data || {}).source_provider || ''
                          ).trim()
                          const providerKey = provider || 'any'
                          const options =
                            EVENT_OPTIONS_BY_PROVIDER[providerKey] || EVENT_OPTIONS_BY_PROVIDER.any
                          const currentValue = String(current ?? '')
                          const isPageTrigger = currentValue.startsWith(PAGE_TRIGGER_PREFIX)
                          const pageTriggerId = isPageTrigger
                            ? currentValue.slice(PAGE_TRIGGER_PREFIX.length)
                            : ''
                          const hasCurrent = options.some((opt) => opt.value === currentValue)
                          return (
                            <div key={key} className={css.fields}>
                              <SelectField
                                label={label}
                                value={isPageTrigger ? 'page' : 'standard'}
                                onValueChange={(value) => {
                                  if (value === 'page') {
                                    setNodeField(key, `${PAGE_TRIGGER_PREFIX}run-company-research`)
                                    return
                                  }
                                  if (value === 'standard') {
                                    setNodeField(key, options[0]?.value || 'email.received')
                                  }
                                }}
                                options={[
                                  { value: 'standard', label: 'Standard Event' },
                                  { value: 'page', label: 'Page Trigger' },
                                ]}
                              />
                              {isPageTrigger ? (
                                <Field
                                  label="Trigger ID"
                                  description="Trigger source: `Hat Page Button` on route `settings/hats/[id]`"
                                >
                                  <Input
                                    size="sm"
                                    value={pageTriggerId}
                                    onChange={(event) => {
                                      const normalized = event.target.value
                                        .toLowerCase()
                                        .replace(/[^a-z0-9_-]/g, '-')
                                      setNodeField(
                                        key,
                                        `${PAGE_TRIGGER_PREFIX}${normalized || 'trigger-id'}`
                                      )
                                    }}
                                    placeholder="Trigger ID (e.g. run-company-research)"
                                  />
                                </Field>
                              ) : null}
                              <SelectField
                                label="Event"
                                value={hasCurrent ? currentValue : '__custom__'}
                                onValueChange={(value) => {
                                  if (value === '__custom__') return
                                  setNodeField(key, value)
                                }}
                                options={[...options, { value: '__custom__', label: 'Custom event key...' }]}
                              />
                              {!hasCurrent || currentValue === '' ? (
                                <Input
                                  size="sm"
                                  aria-label="Custom event key (advanced)"
                                  value={currentValue}
                                  onChange={(event) => setNodeField(key, event.target.value)}
                                  placeholder="Custom event key (advanced)"
                                />
                              ) : null}
                            </div>
                          )
                        }
                        if (key === 'schedule_cron') {
                          const currentCron = String(current ?? '')
                          const matchedPreset = CRON_PRESETS.find(
                            (preset) => preset.cron === currentCron
                          )
                          return (
                            <div key={key} className={css.fields}>
                              <SelectField
                                label={label}
                                description={help}
                                value={matchedPreset?.id || 'custom'}
                                onValueChange={(value) => {
                                  const selected = CRON_PRESETS.find((preset) => preset.id === value)
                                  if (selected) setNodeField(key, selected.cron)
                                }}
                                options={[
                                  ...CRON_PRESETS.map((preset) => ({ value: preset.id, label: preset.label })),
                                  { value: 'custom', label: 'Custom (advanced)' },
                                ]}
                              />
                              <Field
                                label="Cron expression (advanced)"
                                description={`Meaning: ${cronMeaning(currentCron)}`}
                              >
                                <Input
                                  size="sm"
                                  value={currentCron}
                                  onChange={(event) => setNodeField(key, event.target.value)}
                                  placeholder="Cron expression (advanced)"
                                />
                              </Field>
                            </div>
                          )
                        }
                        if (key === 'schedule_timezone') {
                          const raw = String(current ?? '').trim()
                          const timezoneValue = raw || userTimezone
                          return (
                            <SelectField
                              key={key}
                              label={label}
                              description={help}
                              value={timezoneValue}
                              onValueChange={(value) => setNodeField(key, value)}
                              options={[
                                ...COMMON_TIMEZONES,
                                ...(!COMMON_TIMEZONES.includes(timezoneValue) && timezoneValue
                                  ? [timezoneValue]
                                  : []),
                              ].map((tz) => ({ value: tz, label: tz }))}
                            />
                          )
                        }

                        if (fieldType === 'boolean') {
                          const switchId = `builder-field-${key}`
                          return (
                            <div key={key} className={css.switchRow}>
                              <Label htmlFor={switchId}>{label}</Label>
                              <Switch
                                flush
                                id={switchId}
                                checked={Boolean(current)}
                                onCheckedChange={(checked) => setNodeField(key, checked)}
                              />
                            </div>
                          )
                        }
                        if (fieldType === 'number') {
                          return (
                            <Field key={key} label={label} description={help}>
                              <Input
                                size="sm"
                                type="number"
                                value={Number(current ?? 0)}
                                onChange={(event) => setNodeField(key, Number(event.target.value))}
                              />
                            </Field>
                          )
                        }
                        if (
                          key === 'payload' &&
                          selectedNode.type === 'tool.call' &&
                          selectedToolPayloadSchema
                        ) {
                          const payloadObject = asJsonRecord(current)
                          const propertyEntries = Object.entries(
                            selectedToolPayloadSchema.properties
                          )
                          return (
                            <PanelCard
                              key={key}
                              as="h3"
                              title={`Tool Payload ${selectedTool ? `(${selectedTool.tool_key})` : ''}`}
                              description="Structured fields from tool schema. Use advanced JSON only when needed."
                            >
                              {propertyEntries.length === 0 ? (
                                <p className={css.meta}>This tool has no payload fields.</p>
                              ) : (
                                <div className={css.fields}>
                                  {propertyEntries.map(([propertyKey, schemaRaw]) => {
                                    const propertySchema = asJsonRecord(schemaRaw)
                                    const propertyType = schemaPrimaryType(propertySchema)
                                    const propertyCurrent = payloadObject[propertyKey]
                                    const propertyName =
                                      typeof propertySchema.title === 'string' &&
                                      propertySchema.title.trim().length > 0
                                        ? propertySchema.title.trim()
                                        : prettyLabel(propertyKey)
                                    const propertyRequired =
                                      selectedToolPayloadSchema.required.includes(propertyKey)
                                    const propertyLabel = `${propertyName}${propertyRequired ? ' *' : ''}`
                                    const propertyDescription =
                                      typeof propertySchema.description === 'string' &&
                                      propertySchema.description.trim().length > 0
                                        ? propertySchema.description.trim()
                                        : null

                                    if (
                                      Array.isArray(propertySchema.enum) &&
                                      propertySchema.enum.every(
                                        (option) =>
                                          typeof option === 'string' || typeof option === 'number'
                                      )
                                    ) {
                                      return (
                                        <SelectField
                                          key={propertyKey}
                                          label={propertyLabel}
                                          description={propertyDescription}
                                          value={String(propertyCurrent ?? '')}
                                          onValueChange={(value) =>
                                            setToolPayloadField(propertyKey, value || null)
                                          }
                                          options={[
                                            { value: '', label: 'Select...' },
                                            ...propertySchema.enum.map((option) => ({
                                              value: String(option),
                                              label: String(option),
                                            })),
                                          ]}
                                        />
                                      )
                                    }

                                    if (propertyType === 'boolean') {
                                      const switchId = `builder-payload-${propertyKey}`
                                      return (
                                        <div key={propertyKey} className={css.switchRow}>
                                          <div>
                                            <Label htmlFor={switchId}>{propertyLabel}</Label>
                                            {propertyDescription ? (
                                              <p className={css.meta}>{propertyDescription}</p>
                                            ) : null}
                                          </div>
                                          <Switch
                                            flush
                                            id={switchId}
                                            checked={Boolean(propertyCurrent)}
                                            onCheckedChange={(checked) =>
                                              setToolPayloadField(propertyKey, checked)
                                            }
                                          />
                                        </div>
                                      )
                                    }

                                    if (propertyType === 'number' || propertyType === 'integer') {
                                      return (
                                        <Field
                                          key={propertyKey}
                                          label={propertyLabel}
                                          description={propertyDescription}
                                        >
                                          <Input
                                            size="sm"
                                            type="number"
                                            value={
                                              typeof propertyCurrent === 'number'
                                                ? propertyCurrent
                                                : String(propertyCurrent ?? '')
                                            }
                                            onChange={(event) =>
                                              setToolPayloadField(
                                                propertyKey,
                                                event.target.value === ''
                                                  ? null
                                                  : Number(event.target.value)
                                              )
                                            }
                                          />
                                        </Field>
                                      )
                                    }

                                    if (propertyType === 'array') {
                                      const itemsSchema = asJsonRecord(propertySchema.items)
                                      const itemType = schemaPrimaryType(itemsSchema)
                                      const valueLines = Array.isArray(propertyCurrent)
                                        ? propertyCurrent
                                            .map((entry) => String(entry ?? '').trim())
                                            .filter((entry) => entry.length > 0)
                                            .join('\n')
                                        : ''
                                      return (
                                        <Field
                                          key={propertyKey}
                                          label={propertyLabel}
                                          description={propertyDescription}
                                        >
                                          {itemType === 'string' ? (
                                            <Textarea
                                              size="sm"
                                              rows={3}
                                              value={valueLines}
                                              onChange={(event) => {
                                                const values = event.target.value
                                                  .split('\n')
                                                  .map((entry) => entry.trim())
                                                  .filter((entry) => entry.length > 0)
                                                setToolPayloadField(propertyKey, values)
                                              }}
                                              placeholder="One value per line"
                                            />
                                          ) : (
                                            <Textarea
                                              size="sm"
                                              typography="code"
                                              rows={3}
                                              value={pretty(propertyCurrent ?? [])}
                                              onChange={(event) => {
                                                try {
                                                  const parsed = JSON.parse(event.target.value)
                                                  setToolPayloadField(propertyKey, parsed)
                                                  setError(null)
                                                } catch {
                                                  setError(
                                                    `Invalid JSON array in payload field ${propertyKey}`
                                                  )
                                                }
                                              }}
                                            />
                                          )}
                                        </Field>
                                      )
                                    }

                                    const fieldFormat =
                                      typeof propertySchema.format === 'string'
                                        ? propertySchema.format
                                        : ''
                                    if (fieldFormat === 'date') {
                                      return (
                                        <Field
                                          key={propertyKey}
                                          label={propertyLabel}
                                          description={propertyDescription}
                                        >
                                          <Input
                                            size="sm"
                                            type="date"
                                            value={toDateInputValue(propertyCurrent)}
                                            onChange={(event) =>
                                              setToolPayloadField(propertyKey, event.target.value)
                                            }
                                          />
                                        </Field>
                                      )
                                    }
                                    if (fieldFormat === 'date-time') {
                                      return (
                                        <Field
                                          key={propertyKey}
                                          label={propertyLabel}
                                          description={propertyDescription}
                                        >
                                          <Input
                                            size="sm"
                                            type="datetime-local"
                                            value={toDateTimeInputValue(propertyCurrent)}
                                            onChange={(event) => {
                                              const raw = event.target.value
                                              if (!raw) {
                                                setToolPayloadField(propertyKey, null)
                                                return
                                              }
                                              const parsed = new Date(raw)
                                              setToolPayloadField(
                                                propertyKey,
                                                Number.isNaN(parsed.getTime())
                                                  ? raw
                                                  : parsed.toISOString()
                                              )
                                            }}
                                          />
                                        </Field>
                                      )
                                    }

                                    return (
                                      <Field
                                        key={propertyKey}
                                        label={propertyLabel}
                                        description={propertyDescription}
                                      >
                                        <Input
                                          size="sm"
                                          value={String(propertyCurrent ?? '')}
                                          onChange={(event) =>
                                            setToolPayloadField(propertyKey, event.target.value)
                                          }
                                        />
                                      </Field>
                                    )
                                  })}
                                </div>
                              )}
                              <Accordion variant="plain" type="single" collapsible>
                                <AccordionItem value="advanced">
                                  <AccordionTrigger>Advanced JSON payload</AccordionTrigger>
                                  <AccordionContent>
                                    <Textarea
                                      size="sm"
                                      typography="code"
                                      aria-label="Advanced JSON payload"
                                      value={pretty(payloadObject)}
                                      onChange={(event) => {
                                        try {
                                          const parsed = JSON.parse(event.target.value)
                                          setNodeField(key, parsed)
                                          setError(null)
                                        } catch {
                                          setError(`Invalid JSON in field ${key}`)
                                        }
                                      }}
                                      rows={5}
                                    />
                                  </AccordionContent>
                                </AccordionItem>
                              </Accordion>
                            </PanelCard>
                          )
                        }
                        if (fieldType === 'json') {
                          return (
                            <Field key={key} label={label} description={help}>
                              <Textarea
                                size="sm"
                                typography="code"
                                value={pretty(current ?? (key.includes('[]') ? [] : {}))}
                                onChange={(event) => {
                                  try {
                                    const parsed = JSON.parse(event.target.value)
                                    setNodeField(key, parsed)
                                    setError(null)
                                  } catch {
                                    setError(`Invalid JSON in field ${key}`)
                                  }
                                }}
                                rows={4}
                              />
                            </Field>
                          )
                        }
                        return (
                          <Field key={key} label={label} description={help}>
                            <Input
                              size="sm"
                              value={String(current ?? '')}
                              onChange={(event) => setNodeField(key, event.target.value)}
                            />
                          </Field>
                        )
                      }
                    )}

                    {selectedNode.type === 'tool.call' && availableTools.length > 0 ? (
                      <SelectField
                        label="tool_key"
                        description={
                          selectedTool
                            ? `Tool selected: ${selectedTool.display_name || selectedTool.tool_key}`
                            : undefined
                        }
                        value={String((selectedNode.data || {}).tool_key || '')}
                        onValueChange={(value) => setNodeField('tool_key', value)}
                        options={[
                          { value: '', label: 'Select tool' },
                          ...availableTools.map((tool) => ({
                            value: tool.tool_key,
                            label: tool.display_name || tool.tool_key,
                          })),
                        ]}
                      />
                    ) : null}
                  </div>

                  <div>
                    <Button
                      variant="danger"
                      size="sm"
                      leadingIcon="action.delete"
                      onClick={removeSelectedNode}
                    >
                      Delete Node
                    </Button>
                  </div>
                </>
              ) : selectedEdge ? (
                <>
                  <PanelCard
                    as="h3"
                    title={selectedEdge.id}
                    aside="Edge"
                    description={`${selectedEdge.source} → ${selectedEdge.target}`}
                  />
                  {selectedEdgeSupportsBranch ? (
                    <SelectField
                      label="Branch"
                      value={String(
                        selectedEdge.data?.branch || selectedEdge.sourceHandle || 'true'
                      )}
                      onValueChange={(value) => {
                        const nextBranch = normalizedBranch(value)
                        if (!nextBranch) return
                        applyGraphWithHistory({
                          ...graph,
                          edges: graph.edges.map((edge) =>
                            edge.id === selectedEdge.id
                              ? {
                                  ...edge,
                                  data: { ...(edge.data || {}), branch: nextBranch },
                                  sourceHandle: nextBranch,
                                }
                              : edge
                          ),
                        })
                        setDirty(true)
                      }}
                      options={[
                        { value: 'true', label: 'true' },
                        { value: 'false', label: 'false' },
                      ]}
                    />
                  ) : null}
                  <div>
                    <Button
                      variant="danger"
                      size="sm"
                      leadingIcon="action.delete"
                      onClick={removeSelectedEdge}
                    >
                      Delete Edge
                    </Button>
                  </div>
                </>
              ) : (
                <StateNotice kind="empty" message="Select a node or edge to edit settings." />
              )}

              <PanelCard as="h3" title="Compile & Run">
                {compileResult ? (
                  <>
                    <Alert tone="success" density="compact" icon="status.success">
                      <span className={css.text}>Compiled: {compileResult.compiled_hash}</span>
                    </Alert>
                    <CodeBlock label="Compiler metadata" maxHeight="sm">
                      {pretty(compileResult.compiler_meta)}
                    </CodeBlock>
                  </>
                ) : (
                  <p className={css.meta}>Compile to inspect deterministic IR metadata.</p>
                )}

                {runDetails ? (
                  <>
                    <div className={css.line}>
                      <span className={css.strong}>Last run:</span>
                      <RunStatusBadge status={asJsonRecord(runDetails.run).status} />
                      <span className={css.meta}>items={runView?.items.length || 0}</span>
                      {runView?.durationMs != null ? (
                        <span className={css.meta}>
                          duration={Math.max(0, runView.durationMs)}ms
                        </span>
                      ) : null}
                      {runTriggerContext.pre_approved === true ? (
                        <Badge size="xs" tone="success">
                          pre-approved
                        </Badge>
                      ) : null}
                    </div>
                    <dl className={css.facts}>
                      <div>
                        <dt className={css.meta}>run_id</dt>
                        <dd className={css.mono}>
                          {String(asJsonRecord(runDetails.run).id || 'n/a')}
                        </dd>
                      </div>
                      <div>
                        <dt className={css.meta}>Started</dt>
                        <dd>{formatDateTime(asJsonRecord(runDetails.run).started_at)}</dd>
                      </div>
                      <div>
                        <dt className={css.meta}>Proposals</dt>
                        <dd>{runView?.proposals.length || 0}</dd>
                      </div>
                      <div>
                        <dt className={css.meta}>Action logs</dt>
                        <dd>{runView?.actionLogs.length || 0}</dd>
                      </div>
                      <div>
                        <dt className={css.meta}>Trace events</dt>
                        <dd>{runView?.traceEvents.length || 0}</dd>
                      </div>
                      <div>
                        <dt className={css.meta}>Result snapshot</dt>
                        <dd>
                          {runDetails.run_result_snapshot ? (
                            <Button
                              variant="ghost"
                              appearance="link"
                              tone="accent"
                              size="2xs"
                              flush
                              onClick={() => setSnapshotDialogOpen(true)}
                            >
                              stored in database
                            </Button>
                          ) : (
                            'not yet stored'
                          )}
                        </dd>
                      </div>
                    </dl>
                    {runView && Object.keys(runView.statusCounts).length > 0 ? (
                      <div className={css.line}>
                        {Object.entries(runView.statusCounts).map(([status, count]) => (
                          <RunStatusBadge key={status} status={status}>
                            {status}: {String(count)}
                          </RunStatusBadge>
                        ))}
                      </div>
                    ) : null}
                    <section className={css.fields} aria-label="Business Outputs">
                      <h4 className={css.strong}>Business Outputs</h4>
                      <div>
                        <h5 className={css.subheading}>Proposals</h5>
                        {runView?.proposals.length ? (
                          <ul className={css.rows}>
                            {runView.proposals.slice(0, 4).map((proposal, index) => (
                              <li key={String(proposal.id || `proposal-${index}`)}>
                                <div className={css.strong}>
                                  {String(proposal.title || 'Untitled')}
                                </div>
                                <div className={css.meta}>
                                  status={String(proposal.status || 'n/a')} · created=
                                  {formatDateTime(proposal.created_at)}
                                </div>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className={css.meta}>No proposals produced.</p>
                        )}
                      </div>
                      <div>
                        <h5 className={css.subheading}>Core Mutations / Action Logs</h5>
                        {runView?.actionLogs.length ? (
                          <ul className={css.rows}>
                            {runView.actionLogs.slice(0, 6).map((actionLog, index) => {
                              const resultJson = asJsonRecord(actionLog.result_json)
                              const execution = asJsonRecord(resultJson.execution)
                              const mutationCount =
                                typeof execution.mutation_count === 'number'
                                  ? execution.mutation_count
                                  : 0
                              return (
                                <li key={String(actionLog.id || `action-log-${index}`)}>
                                  <div className={css.line}>
                                    <RunStatusBadge status={actionLog.status} />
                                    <span className={cn(css.meta, css.mono)}>
                                      {String(actionLog.id || 'n/a')}
                                    </span>
                                  </div>
                                  <div className={css.meta}>
                                    mutations={mutationCount} · created=
                                    {formatDateTime(actionLog.created_at)}
                                  </div>
                                </li>
                              )
                            })}
                          </ul>
                        ) : (
                          <p className={css.meta}>No action logs linked yet.</p>
                        )}
                      </div>
                      <div>
                        <h5 className={css.subheading}>Hat Research Result</h5>
                        {asJsonRecord(runDetails.research_result).report ? (
                          <>
                            <div className={css.strong}>
                              {String(
                                asJsonRecord(asJsonRecord(runDetails.research_result).report)
                                  .status || 'final'
                              )}
                            </div>
                            <div className={css.meta}>
                              confidence=
                              {String(
                                asJsonRecord(
                                  asJsonRecord(asJsonRecord(runDetails.research_result).report)
                                    .quality_json
                                ).confidence ?? 'n/a'
                              )}
                              {' · '}evidence=
                              {String(
                                asJsonRecordArray(asJsonRecord(runDetails.research_result).evidence)
                                  .length
                              )}
                            </div>
                            <div className={css.text}>
                              {String(
                                asJsonRecord(
                                  asJsonRecord(asJsonRecord(runDetails.research_result).report)
                                    .report_json
                                ).summary || 'No summary'
                              )}
                            </div>
                          </>
                        ) : (
                          <p className={css.meta}>No persisted research artifact.</p>
                        )}
                      </div>
                    </section>
                    <Accordion variant="plain" type="multiple">
                      <AccordionItem value="nodes">
                        <AccordionTrigger>
                          Node execution (last {Math.min(runView?.items.length || 0, 20)})
                        </AccordionTrigger>
                        <AccordionContent>
                          <ul className={css.rows}>
                            {(runView?.items || []).slice(0, 20).map((item, index) => {
                              const actionResults = asJsonRecord(item.action_results)
                              const actionLog = runView?.actionLogs.find(
                                (row) =>
                                  String(row.id || '') === String(actionResults.action_log_id || '')
                              )
                              const actionLogResult = asJsonRecord(actionLog?.result_json)
                              const actionLogData = asJsonRecordArray(actionLogResult.data)
                              const stageResult = actionLogData.find((row) =>
                                String(row.type || '').startsWith(
                                  'hat.onboarding_research_stage.result'
                                )
                              )
                              const stageContent = asJsonRecord(asJsonRecord(stageResult).content)
                              return (
                                <li key={String(item.id || `run-item-${index}`)}>
                                  <div className={css.lineBetween}>
                                    <span className={css.strong}>
                                      {String(item.entity_id || 'node')}
                                    </span>
                                    <RunStatusBadge status={item.status} />
                                  </div>
                                  <div className={css.meta}>
                                    type=
                                    {String(actionResults.node_type || item.entity_type || 'n/a')}
                                    {actionResults.action_log_id
                                      ? ` · action_log=${String(actionResults.action_log_id)}`
                                      : ''}
                                    {actionResults.proposal_id
                                      ? ` · proposal=${String(actionResults.proposal_id)}`
                                      : ''}
                                  </div>
                                  {actionResults.auto_approval &&
                                  typeof actionResults.auto_approval === 'object' ? (
                                    <div className={cn(css.meta, css.success)}>
                                      auto-approved
                                      {typeof (
                                        actionResults.auto_approval as Record<string, unknown>
                                      ).reason === 'string'
                                        ? ` · reason=${String((actionResults.auto_approval as Record<string, unknown>).reason)}`
                                        : ''}
                                    </div>
                                  ) : null}
                                  {Object.keys(stageContent).length > 0 ? (
                                    <div className={css.meta}>
                                      stage={String(stageContent.stage || '-')}
                                      {typeof stageContent.query_count === 'number'
                                        ? ` · queries=${stageContent.query_count}`
                                        : ''}
                                      {typeof stageContent.result_count === 'number'
                                        ? ` · results=${stageContent.result_count}`
                                        : ''}
                                      {typeof stageContent.item_count === 'number'
                                        ? ` · evidence=${stageContent.item_count}`
                                        : ''}
                                      {typeof stageContent.finding_count === 'number'
                                        ? ` · findings=${stageContent.finding_count}`
                                        : ''}
                                    </div>
                                  ) : null}
                                </li>
                              )
                            })}
                          </ul>
                        </AccordionContent>
                      </AccordionItem>
                      <AccordionItem value="json">
                        <AccordionTrigger>Debug JSON</AccordionTrigger>
                        <AccordionContent>
                          <CodeBlock label="Debug JSON" maxHeight="sm">
                            {pretty(
                              runDetails.run_result_snapshot?.result_json || {
                                run: runDetails.run,
                                summary: {
                                  items: runDetails.items.length,
                                  proposals: runDetails.proposals.length,
                                  action_logs: runDetails.action_logs.length,
                                  trace_events: runDetails.trace_events.length,
                                },
                              }
                            )}
                          </CodeBlock>
                        </AccordionContent>
                      </AccordionItem>
                    </Accordion>
                    <div>
                      <Button asChild variant="ghost" appearance="link" tone="accent" size="2xs" flush>
                        <Link href="/automations">Open run details in behavior inspector</Link>
                      </Button>
                    </div>
                  </>
                ) : null}
              </PanelCard>

              <p className={css.meta}>
                source={graphSource || 'n/a'} · hash={graphHash || 'n/a'}
              </p>
            </div>
          </div>
        ) : null}
      </aside>

      {!inspectorOpen ? (
        <Button
          variant="neutral"
          size="sm"
          iconOnly
          icon="navigation.chevronLeft"
          className={css.openInspector}
          onClick={() => setInspectorOpen(true)}
          hitArea="always"
          aria-label="Open inspector"
        />
      ) : null}

      <div
        ref={actionBarRef}
        className={css.actionBar}
        style={
          actionBarPos
            ? ({
                '--builder-bar-x': `${actionBarPos.x}px`,
                '--builder-bar-y': `${actionBarPos.y}px`,
              } as CSSProperties)
            : undefined
        }
        onMouseDown={(event) => {
          const target = event.target as HTMLElement
          // The open list of a select is a child in React, not in the page: it must not move the bar.
          if (!event.currentTarget.contains(target)) return
          if (target.closest('button,select,input,textarea,a,label')) return
          const rect = (event.currentTarget as HTMLDivElement).getBoundingClientRect()
          actionBarDragRef.current = {
            offsetX: event.clientX - rect.left,
            offsetY: event.clientY - rect.top,
          }
          document.body.style.userSelect = 'none'
        }}
      >
        <div className={css.actionRow}>
          {workflowNeedsHatContext ? (
            <SelectField
              label="Hat"
              value={runHatId}
              onValueChange={setRunHatId}
              options={[
                { value: '', label: 'Select hat context' },
                ...hatsOptions.map((hat) => ({ value: hat.id, label: hat.name })),
              ]}
            />
          ) : null}
          <Button
            size="sm"
            leadingIcon="action.save"
            hitArea="always"
            onClick={() => void saveGraphClick()}
            loading={saving}
            disabled={loading || saving || compiling || running || isWriteProtected}
          >
            Save
          </Button>
          <Button
            variant="secondary"
            size="sm"
            hitArea="always"
            onClick={() => void compileClick()}
            loading={compiling}
            disabled={loading || saving || compiling || running || isWriteProtected}
          >
            Compile
          </Button>
          <Button
            variant="secondary"
            size="sm"
            leadingIcon="action.run"
            hitArea="always"
            onClick={() => void runClick()}
            loading={running}
            disabled={loading || saving || compiling || running}
          >
            Run
          </Button>
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            icon="action.undo"
            onClick={undoGraph}
            aria-label="Undo"
          />
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            icon="editor.redo"
            onClick={redoGraph}
            aria-label="Redo"
          />
          <div className={css.zoom}>
            <span>Zoom {Math.round(viewport.zoom * 100)}%</span>
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="action.zoomIn"
              onClick={() => zoomBy(0.1)}
              aria-label="Zoom in"
            />
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="action.maximize"
              onClick={toggleFitOrRestore}
              aria-label="Fit or restore"
            />
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="action.zoomOut"
              onClick={() => zoomBy(-0.1)}
              aria-label="Zoom out"
            />
          </div>
        </div>
        {compileIssues.length > 0 ? (
          <Alert tone="danger" density="compact" title="Compile issues">
            <ul className={css.issues}>
              {compileIssues.map((issue) => (
                <li key={issue}>{issue}</li>
              ))}
            </ul>
          </Alert>
        ) : null}
      </div>

      <Dialog open={snapshotDialogOpen} onOpenChange={setSnapshotDialogOpen}>
        <DialogContent width="full" title="Run Outcome Snapshot" closeLabel="Close">
          <div className={css.outcome}>
            <PanelCard as="h3" title="Summary">
              <p className={css.text}>
                {String(researchReportJson.summary || snapshotJson.assistant_text || 'No summary')}
              </p>
            </PanelCard>

            <PanelCard as="h3" title="Query Coverage" aside={seedQueryList.length}>
              {seedQueryList.length === 0 ? (
                <p className={css.meta}>No seed queries recorded.</p>
              ) : (
                <ul className={css.rows}>
                  {seedQueryList.map((query, idx) => (
                    <li key={`query-${idx}`}>{query}</li>
                  ))}
                </ul>
              )}
              {webProviderErrors.length > 0 ? (
                <Alert
                  role="note"
                  tone="warning"
                  icon="status.warning"
                  title="Search provider notices"
                  description={webProviderErrors.slice(0, 10).map((error, idx) => (
                    <div key={`provider-error-${idx}`}>{error}</div>
                  ))}
                />
              ) : null}
            </PanelCard>

            <PanelCard as="h3" title="Web SERP Results" aside={webSerpRows.length}>
              {webSerpRows.length === 0 ? (
                <p className={css.meta}>No web search rows recorded.</p>
              ) : (
                <ul className={css.rows}>
                  {webSerpRows.slice(0, 60).map((row, idx) => (
                    <li key={`serp-${idx}`}>
                      <div className={css.meta}>{String(row.query || 'query')}</div>
                      <div className={css.strong}>{String(row.title || 'Search result')}</div>
                      <div className={css.meta}>{String(row.url || '-')}</div>
                      {row.snippet ? <div className={css.text}>{String(row.snippet)}</div> : null}
                    </li>
                  ))}
                </ul>
              )}
            </PanelCard>

            <PanelCard as="h3" title="Extracted Page Content" aside={extractedPageRows.length}>
              {extractedPageRows.length === 0 ? (
                <p className={css.meta}>
                  No page extraction rows recorded.
                </p>
              ) : (
                <ul className={css.rows}>
                  {extractedPageRows.slice(0, 40).map((row, idx) => (
                    <li key={`page-${idx}`}>
                      <div className={css.strong}>
                        {String(row.title || row.url || 'Extracted page')}
                      </div>
                      <div className={css.meta}>{String(row.url || '-')}</div>
                      <div className={css.text}>
                        {String(
                          row.content_excerpt ||
                            row.snippet ||
                            row.extraction_note ||
                            row.error ||
                            'No extracted text'
                        )}
                      </div>
                      {row.extraction_note ? (
                        <div className={cn(css.meta, css.warning)}>
                          {String(row.extraction_note)}
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </PanelCard>

            <PanelCard as="h3" title="LinkedIn Extracts" aside={extractedLinkedInRows.length}>
              {extractedLinkedInRows.length === 0 ? (
                <p className={css.meta}>
                  No LinkedIn extraction rows recorded (or pages blocked/no public text).
                </p>
              ) : (
                <ul className={css.rows}>
                  {extractedLinkedInRows.slice(0, 20).map((row, idx) => (
                    <li key={`linkedin-${idx}`}>
                      <div className={css.strong}>
                        {String(row.title || row.url || 'LinkedIn page')}
                      </div>
                      <div className={css.meta}>{String(row.url || '-')}</div>
                      <div className={css.text}>
                        {String(
                          row.content_excerpt ||
                            row.snippet ||
                            row.extraction_note ||
                            row.error ||
                            'No extracted text'
                        )}
                      </div>
                      {row.extraction_note ? (
                        <div className={cn(css.meta, css.warning)}>
                          {String(row.extraction_note)}
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </PanelCard>

            <PanelCard as="h3" title="Findings" aside={researchFindings.length}>
              {researchFindings.length === 0 ? (
                <p className={css.meta}>No findings recorded.</p>
              ) : (
                <ul className={css.rows}>
                  {researchFindings.slice(0, 20).map((finding, idx) => (
                    <li key={`finding-${idx}`}>
                      <div className={css.strong}>{String(finding.title || 'Finding')}</div>
                      <div className={css.text}>{String(finding.summary || '')}</div>
                      <div className={css.meta}>
                        confidence={String(finding.confidence ?? '-')}
                        {finding.source_url ? ` · source=${String(finding.source_url)}` : ''}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </PanelCard>

            <PanelCard as="h3" title="Evidence" aside={researchEvidence.length}>
              {researchEvidence.length === 0 ? (
                <p className={css.meta}>No evidence rows.</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Domain</TableHead>
                      <TableHead>Type</TableHead>
                      <TableHead>Confidence</TableHead>
                      <TableHead>Summary</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {researchEvidence.slice(0, 100).map((row, idx) => (
                      <TableRow key={String(row.id || `evidence-${idx}`)}>
                        <TableCell>{String(row.source_domain || row.source_url || '-')}</TableCell>
                        <TableCell>{String(row.source_type || '-')}</TableCell>
                        <TableCell>{String(row.confidence ?? '-')}</TableCell>
                        <TableCell>{String(row.summary || '-')}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </PanelCard>

            <PanelCard as="h3" title="Stage Timeline" aside={snapshotItems.length}>
              {snapshotItems.length === 0 ? (
                <p className={css.meta}>No stage timeline rows stored.</p>
              ) : (
                <ul className={css.rows}>
                  {snapshotItems.map((item, idx) => {
                    const actionResults = asJsonRecord(item.action_results)
                    return (
                      <li key={String(item.id || `stage-${idx}`)}>
                        <div className={css.strong}>{String(item.entity_id || 'node')}</div>
                        <div className={css.meta}>
                          status={String(item.status || 'unknown')} · type=
                          {String(actionResults.node_type || item.entity_type || '-')}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </PanelCard>
          </div>
        </DialogContent>
      </Dialog>

      {paletteDrag ? (
        <div className={css.dragHint} style={{ left: paletteDrag.x + 12, top: paletteDrag.y + 12 }}>
          Drop on canvas to place node
        </div>
      ) : null}
    </div>
  )
}
