'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Alert,
  Badge,
  Button,
  Card,
  CodeBlock,
  Field,
  ListRow,
  PanelCard,
  SearchField,
  StateNotice,
  StatTile,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  cn,
} from '@/design-system'
import {
  createCapabilityDemand,
  createCapabilitySideEffectPreview,
  getCapabilityRunSummary,
  getCapabilityDetail,
  listCapabilities,
  listCapabilityArtifacts,
  listCapabilityDemands,
  listCapabilityEvaluations,
  listCapabilityPromotions,
  listCapabilityTests,
  listCapabilityUsages,
  listCapabilityVersions,
  processAgenticRun,
  requestCapabilityPromotion,
  startCapabilityDemandRun,
  type CapabilityArtifactEvidence,
  type CapabilityBuildPlan,
  type CapabilityChainItem,
  type CapabilityDetail,
  type CapabilityDemand,
  type CapabilityEvaluation,
  type CapabilityExecutionResult,
  type CapabilityPromotion,
  type CapabilityRecord,
  type CapabilityRunSummary,
  type CapabilitySideEffectPreviewResult,
  type CapabilityTestResult,
  type CapabilityUsage,
  type CapabilityVersion,
  executeCapability,
} from '@/lib/api/capabilities'
import { approvePendingAction, rejectPendingAction } from '@/lib/api/autonomy'
import {
  LoadingRows,
  MetricGrid,
  OperationsPage,
  SelectField,
  ops,
} from '../_parts/OperationsParts'
import {
  Disclosure,
  InlineInfo,
  ToneBadge,
  op,
  type OperatorTone,
} from '../object-ai/operator-parts'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const DEFAULT_REQUEST =
  'Build a read-only classifier that groups all recent CRM contacts by likely project and returns confidence scores without changing data.'

type CapabilityEngineUrlInput = {
  demandId?: string | null
  runId?: string | null
  capabilityId?: string | null
  mode?: 'new' | null
}

function buildCapabilityEngineUrl(input: CapabilityEngineUrlInput) {
  const params = new URLSearchParams()
  if (input.mode) params.set('mode', input.mode)
  if (input.demandId) params.set('demandId', input.demandId)
  if (input.runId) params.set('runId', input.runId)
  if (input.capabilityId) params.set('capabilityId', input.capabilityId)
  const query = params.toString()
  return `/operations/capabilities${query ? `?${query}` : ''}`
}

const DEMAND_STATUS_OPTIONS = [
  { value: 'all', label: 'All demand statuses' },
  { value: 'new', label: 'New' },
  { value: 'classified', label: 'Classified' },
  { value: 'existing_capability_found', label: 'Existing found' },
  { value: 'gap_detected', label: 'Gap detected' },
  { value: 'capability_run_created', label: 'Build run created' },
  { value: 'closed', label: 'Closed' },
  { value: 'ignored', label: 'Ignored' },
]

const CAPABILITY_STATUS_OPTIONS = [
  { value: 'all', label: 'All capability statuses' },
  { value: 'draft', label: 'Draft' },
  { value: 'active', label: 'Active' },
  { value: 'blocked', label: 'Blocked' },
  { value: 'deprecated', label: 'Deprecated' },
  { value: 'archived', label: 'Archived' },
]

const CAPABILITY_TYPE_OPTIONS = [
  { value: 'all', label: 'All capability types' },
  { value: 'extractor', label: 'Extractor' },
  { value: 'classifier', label: 'Classifier' },
  { value: 'workflow', label: 'Workflow' },
  { value: 'tool', label: 'Tool' },
  { value: 'script', label: 'Script' },
  { value: 'evaluator', label: 'Evaluator' },
  { value: 'context_builder', label: 'Context builder' },
  { value: 'sql_read_model', label: 'SQL read model' },
]

const EVIDENCE_TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'versions', label: 'Versions' },
  { id: 'tests', label: 'Tests' },
  { id: 'evaluations', label: 'Evaluations' },
  { id: 'promotions', label: 'Promotions' },
  { id: 'usage', label: 'Usage' },
] as const

type EvidenceTab = (typeof EVIDENCE_TABS)[number]['id']

interface CapabilityEvidenceState {
  detail: CapabilityDetail | null
  versions: CapabilityVersion[]
  artifacts: CapabilityArtifactEvidence[]
  tests: CapabilityTestResult[]
  evaluations: CapabilityEvaluation[]
  usages: CapabilityUsage[]
  promotions: CapabilityPromotion[]
}

function emptyCapabilityEvidence(): CapabilityEvidenceState {
  return {
    detail: null,
    versions: [],
    artifacts: [],
    tests: [],
    evaluations: [],
    usages: [],
    promotions: [],
  }
}

function shortId(value?: string | null) {
  if (!value) return 'none'
  return value.length <= 12 ? value : `${value.slice(0, 8)}...${value.slice(-4)}`
}

function formatDateTime(value?: string | null) {
  if (!value) return 'not recorded'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : formatDisplayStamp(null, date, undefined, { style: STAMP.full })
}

function formatPercent(value: string | number | null | undefined) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return 'n/a'
  return `${Math.round(number * 100)}%`
}

function formatCount(value: string | number | null | undefined) {
  const number = Number(value)
  return Number.isFinite(number) ? String(number) : '0'
}

function formatJsonPreview(value: unknown) {
  if (value == null) return 'none'
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    return text.length > 180 ? `${text.slice(0, 180)}...` : text
  } catch {
    return 'unavailable'
  }
}

function formatJsonBlock(value: unknown) {
  try {
    return JSON.stringify(value ?? null, null, 2)
  } catch {
    return String(value)
  }
}

function testActualOutput(test?: CapabilityTestResult | null) {
  if (!test) return null
  return (
    test.actual_output ?? {
      error: test.error,
      logs_ref: test.logs_ref,
    }
  )
}

function recordFromValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function arrayFromValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function candidateItemsFromTest(test?: CapabilityTestResult | null): Record<string, unknown>[] {
  const output = recordFromValue(testActualOutput(test))
  const data = recordFromValue(output.data)
  return [...arrayFromValue(data.newsletter_candidates), ...arrayFromValue(data.candidates)].filter(
    (item): item is Record<string, unknown> =>
      Boolean(item && typeof item === 'object' && !Array.isArray(item))
  )
}

function stringArrayFromValue(value: unknown, limit = 8) {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => String(item))
    .filter(Boolean)
    .slice(0, limit)
}

function numberFromValue(value: unknown) {
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function metadataFromTest(test?: CapabilityTestResult | null) {
  return recordFromValue(recordFromValue(testActualOutput(test)).metadata)
}

function realDataSourceFromTest(test?: CapabilityTestResult | null) {
  return recordFromValue(metadataFromTest(test).real_data_source)
}

function testIsRealDataExecution(test?: CapabilityTestResult | null) {
  if (!test) return false
  const source = realDataSourceFromTest(test)
  return (
    test.test_type === 'golden_case' ||
    source.source === 'tenant_email_message' ||
    source.synthetic_fixture === false
  )
}

function evidenceKindLabel(test?: CapabilityTestResult | null) {
  if (!test) return 'No execution'
  if (test.test_type === 'side_effect_test') return 'Side-effect dry run'
  if (testIsRealDataExecution(test)) return 'Real data execution'
  return 'Representative fixture'
}

function testUsesLegacySampleEvidence(test?: CapabilityTestResult | null) {
  const source = realDataSourceFromTest(test)
  return (
    source.sample_strategy === 'recent_email_message_sample' ||
    source.has_more === true ||
    numberFromValue(source.query_limit) === 500
  )
}

function targetRefFromCandidate(candidate: Record<string, unknown>, index: number) {
  const sourceRef = recordFromValue(candidate.source_ref)
  return {
    type: String(sourceRef.type || 'capability_candidate'),
    id: String(sourceRef.id || candidate.id || `candidate-${index + 1}`),
  }
}

function sideEffectTargetCountFromText(value: string) {
  try {
    const parsed = JSON.parse(value) as unknown
    const payload = recordFromValue(parsed)
    const input = recordFromValue(payload.input)
    return (
      arrayFromValue(payload.target_refs).length +
      arrayFromValue(input.selected_items).length +
      arrayFromValue(payload.selected_items).length
    )
  } catch {
    return 0
  }
}

function chainSideEffectLabel(
  item: CapabilityChainItem,
  selectedBuildPlan: CapabilityBuildPlan | null | undefined,
  fallbackLevel?: string | null
) {
  if (item.role === 'side_effect_action') {
    const policyLevel = selectedBuildPlan?.safety_policy?.side_effect_level
    if (typeof policyLevel === 'string' && isSideEffectingLevel(policyLevel)) return policyLevel
    if (isSideEffectingLevel(fallbackLevel)) return fallbackLevel
    if (isSideEffectingLevel(item.side_effect_level)) return item.side_effect_level
    return 'side_effect'
  }
  return item.side_effect_level || 'unknown'
}

function normalizeCapabilityChainItem(value: unknown): CapabilityChainItem | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const item = value as Partial<CapabilityChainItem>
  const capabilityName =
    typeof item.capability_name === 'string' && item.capability_name.trim()
      ? item.capability_name
      : typeof item.capability_slug === 'string' && item.capability_slug.trim()
        ? item.capability_slug
        : 'Unnamed capability'
  const capabilitySlug =
    typeof item.capability_slug === 'string' && item.capability_slug.trim()
      ? item.capability_slug
      : capabilityName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '')

  return {
    capability_id: typeof item.capability_id === 'string' ? item.capability_id : '',
    capability_version_id:
      typeof item.capability_version_id === 'string' ? item.capability_version_id : '',
    attempt_id: typeof item.attempt_id === 'string' ? item.attempt_id : null,
    attempt_count: typeof item.attempt_count === 'number' ? item.attempt_count : undefined,
    max_attempts: typeof item.max_attempts === 'number' ? item.max_attempts : undefined,
    builder_setting_id:
      typeof item.builder_setting_id === 'string' ? item.builder_setting_id : null,
    builder_config_hash:
      typeof item.builder_config_hash === 'string' ? item.builder_config_hash : null,
    builder_step_id: typeof item.builder_step_id === 'string' ? item.builder_step_id : null,
    builder_loop_id: typeof item.builder_loop_id === 'string' ? item.builder_loop_id : null,
    capability_name: capabilityName,
    capability_slug: capabilitySlug || 'capability',
    role: typeof item.role === 'string' && item.role ? item.role : 'unknown',
    side_effect_level:
      typeof item.side_effect_level === 'string' && item.side_effect_level
        ? item.side_effect_level
        : 'unknown',
    status: typeof item.status === 'string' && item.status ? item.status : 'unknown',
    next_action: typeof item.next_action === 'string' ? item.next_action : null,
  }
}

function formatActionLabel(value?: string | null) {
  return value ? value.replace(/_/g, ' ') : 'none'
}

function isSideEffectingLevel(value?: string | null) {
  return Boolean(value && value !== 'none' && value !== 'read_only')
}

function booleanValue(value: unknown) {
  return value === true || value === 'true'
}

function demandSideEffectLabel(demand?: CapabilityDemand | null) {
  if (!demand) return 'unknown'
  const riskLevel = demand.risk_assessment?.side_effect_level
  if (typeof riskLevel === 'string' && riskLevel.trim()) return riskLevel
  if (Array.isArray(demand.detected_side_effects) && demand.detected_side_effects.length > 0) {
    return demand.detected_side_effects.map((value) => String(value)).join(', ')
  }
  return 'unknown'
}

function demandIsSideEffecting(demand?: CapabilityDemand | null) {
  if (!demand) return false
  const label = demandSideEffectLabel(demand)
  return (
    isSideEffectingLevel(label) ||
    (Array.isArray(demand.detected_side_effects) && demand.detected_side_effects.length > 0)
  )
}

function buildPlanNeedsSideEffectCorrection(
  plan: CapabilityBuildPlan | null | undefined,
  sideEffecting: boolean
) {
  if (!sideEffecting) return false
  if (!plan) return true
  return (
    plan.strategy === 'single_readonly' ||
    !booleanValue(plan.safety_policy?.dry_run_required) ||
    !booleanValue(plan.safety_policy?.user_acceptance_required)
  )
}

function createStateAwareBuildPlan(input: {
  demand?: CapabilityDemand | null
  capability?: CapabilityRecord | null
  sideEffectLevel?: string | null
  existingPlan?: CapabilityBuildPlan | null
}): CapabilityBuildPlan {
  const demandId = input.demand?.id ?? input.existingPlan?.demand_id ?? 'selected-demand'
  const capabilitySlug =
    input.capability?.slug ||
    input.existingPlan?.steps.find((step) => step.role === 'side_effect_action')?.capability_slug ||
    'side-effect-capability'
  const request =
    input.demand?.raw_request ||
    input.capability?.description ||
    'Selected side-effecting capability'
  const reuseExistingSteps = Boolean(
    input.existingPlan?.strategy !== 'single_readonly' &&
    input.existingPlan?.steps &&
    input.existingPlan.steps.length > 0
  )

  return {
    workflow_id: input.existingPlan?.workflow_id ?? `state-aware:${demandId}`,
    demand_id: demandId,
    strategy: 'decomposed_read_then_side_effect',
    summary:
      input.existingPlan && input.existingPlan.strategy === 'single_readonly'
        ? 'This older demand was recorded as read-only, but the selected version is side-effecting. Treat it as review-gated: read/discovery evidence first, then visible dry-run and explicit user decision before release.'
        : 'This demand is side-effecting. Release requires visible dry-run evidence, rollback metadata, verification metadata, and an explicit user decision.',
    safety_policy: {
      ...(input.existingPlan?.safety_policy ?? {}),
      dry_run_required: true,
      user_acceptance_required: true,
      live_execution_requires_user_release: true,
      side_effect_level: input.sideEffectLevel ?? 'side_effect',
    },
    steps: reuseExistingSteps
      ? (input.existingPlan?.steps ?? [])
      : [
          {
            id: 'read-discovery',
            role: 'read_only_discovery',
            title: 'Find and evaluate candidate data',
            description:
              'Read-only discovery must prove the capability can identify the right records without changing anything.',
            depends_on: [],
            capability_slug: `${capabilitySlug}-readonly`,
            promotion_target: 'private_readonly',
          },
          {
            id: 'side-effect-review',
            role: 'side_effect_action',
            title: 'Review side-effect release',
            description: request,
            depends_on: ['read-discovery'],
            capability_slug: capabilitySlug,
            promotion_target: 'human_review_required',
          },
        ],
  }
}

function statusTone(value?: string | null): OperatorTone {
  if (!value) return 'default'
  if (
    [
      'completed',
      'active',
      'private_active',
      'promotion_candidate',
      'gap_detected',
      'passed',
      'success',
      'applied',
    ].includes(value)
  ) {
    return 'good'
  }
  if (
    [
      'new',
      'classified',
      'capability_run_created',
      'draft',
      'spec_generated',
      'human_review_required',
      'not_ready',
    ].includes(value)
  ) {
    return 'warn'
  }
  if (
    [
      'failed',
      'blocked',
      'rejected',
      'evaluation_failed',
      'sandbox_failed',
      'static_analysis_failed',
      'policy_precheck_failed',
    ].includes(value)
  ) {
    return 'bad'
  }
  return 'default'
}

/** Steps on the way, not problems: they keep their colour but not the warning sign. */
const EARLY_STATES = new Set([
  'new',
  'classified',
  'capability_run_created',
  'draft',
  'spec_generated',
])

function StatusBadge({ value }: { value?: string | null }) {
  const text = (value || 'unknown').replace(/_/g, ' ')
  return (
    <ToneBadge
      tone={statusTone(value)}
      icon={value && EARLY_STATES.has(value) ? 'status.pending' : undefined}
    >
      {text.charAt(0).toUpperCase()}
      {text.slice(1)}
    </ToneBadge>
  )
}

function CopyValueButton({
  value,
  label = 'Copy',
  onCopied,
}: {
  value?: string | null
  label?: string
  onCopied: (value: string) => void
}) {
  if (!value) return null
  return (
    <Button
      variant="ghost"
      appearance="link"
      flush
      size="xs"
      leadingIcon="action.copy"
      onClick={() => {
        void navigator.clipboard?.writeText(value)
        onCopied(value)
      }}
    >
      {label}
    </Button>
  )
}

function HelpLabel({ label, title, body }: { label: string; title: string; body: string }) {
  return (
    <div className={cn(ops.meta, op.helpLine)}>
      <span>{label}</span>
      <InlineInfo title={title} body={body} />
    </div>
  )
}

/** One checked property of a build: name with help, value, optional second line. */
function FactCard({
  help,
  value,
  note,
}: {
  help: { label: string; title: string; body: string }
  value: ReactNode
  note?: ReactNode
}) {
  return (
    <Card size="sm">
      <div className={ops.stackTight}>
        <HelpLabel {...help} />
        <div className={ops.strong}>{value}</div>
        {note ? <div className={ops.meta}>{note}</div> : null}
      </div>
    </Card>
  )
}

function CapabilityTestCard({
  test,
  detailLabel = 'Actual output, input, and expected output',
}: {
  test: CapabilityTestResult
  detailLabel?: string
}) {
  return (
    <Card size="sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className={ops.strong}>{test.test_type.replace(/_/g, ' ')}</div>
        <StatusBadge value={test.passed ? 'passed' : 'failed'} />
      </div>
      <div className={cn(ops.meta, op.above2, 'grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3')}>
        <span>score {formatPercent(test.score)}</span>
        <span>duration {test.duration_ms ?? 'n/a'} ms</span>
        <span>{formatDateTime(test.created_at)}</span>
      </div>
      {test.error && (
        <Alert tone="danger" density="compact" className="mt-2">
          {test.error}
        </Alert>
      )}
      <div className="mt-3">
        <Disclosure title={detailLabel}>
          <CodeBlock label="Test output and input" maxHeight="md" wrap>
            {formatJsonBlock({
              actual_output: testActualOutput(test),
              test_input: test.test_input,
              expected_output: test.expected_output,
              logs_ref: test.logs_ref,
            })}
          </CodeBlock>
        </Disclosure>
      </div>
    </Card>
  )
}

function SummaryTile({
  label,
  value,
  detail,
  help,
}: {
  label: string
  value: string | number
  detail: string
  help: { title: string; body: string }
}) {
  return (
    <StatTile
      label={
        <span className={op.textWithHelp}>
          {label} <InlineInfo title={help.title} body={help.body} />
        </span>
      }
      value={value}
      hint={detail}
    />
  )
}

function RunDataPlanPanel({ summary }: { summary: CapabilityRunSummary }) {
  const dataPlan = recordFromValue(summary.data_plan)
  const retrieval = recordFromValue(summary.retrieval_evidence)
  const hasDataPlan = Object.keys(dataPlan).length > 0
  const hasRetrieval = Object.keys(retrieval).length > 0
  if (!hasDataPlan && !hasRetrieval) return null

  const generatedBy = recordFromValue(dataPlan.generated_by)
  const dedupe = recordFromValue(dataPlan.dedupe)
  const coverage = recordFromValue(dataPlan.coverage)
  const signals = arrayFromValue(dataPlan.signals)
    .map(recordFromValue)
    .filter((signal) => Object.keys(signal).length > 0)
  const coverageStatus = String(retrieval.coverage_status || 'unknown')
  const sourceCount = numberFromValue(retrieval.source_row_count)
  const matchedCount = numberFromValue(retrieval.matched_row_count)
  const analyzedCount = numberFromValue(retrieval.analyzed_row_count)

  return (
    <Card size="sm">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <HelpLabel
          label="Thinking / Data Plan"
          title="Capability data plan"
          body="Before generated code is accepted, SARA should decide which tenant-scoped data source, fields, signals, coverage policy, and dedupe key are needed. Retrieval evidence proves what was actually scanned."
        />
        <StatusBadge value={coverageStatus} />
      </div>
      <div className={cn(ops.meta, 'grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3')}>
        <span>source {String(dataPlan.source || retrieval.source || 'unknown')}</span>
        <span>mode {String(dataPlan.mode || retrieval.sample_strategy || 'unknown')}</span>
        <span>dedupe {String(dedupe.key || 'unknown')}</span>
      </div>
      <div className={cn(ops.meta, op.above2, 'grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3')}>
        <span>total rows {sourceCount ?? 'n/a'}</span>
        <span>matched {matchedCount ?? 'n/a'}</span>
        <span>analyzed {analyzedCount ?? 'n/a'}</span>
      </div>
      {signals.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {signals.slice(0, 4).map((signal, index) => (
            <Badge key={`${String(signal.kind || 'signal')}-${index}`} size="xs" icon={false}>
              {String(signal.kind || 'signal')}: {stringArrayFromValue(signal.terms, 3).join(', ')}
            </Badge>
          ))}
        </div>
      )}
      <div className={cn(ops.meta, op.above2)}>
        generated by {String(generatedBy.source || 'unknown')}
        {generatedBy.model ? ` · ${String(generatedBy.model)}` : ''} · page size{' '}
        {String(coverage.page_size || retrieval.page_size || 'n/a')} · max rows{' '}
        {String(coverage.max_rows || retrieval.max_rows || 'n/a')}
      </div>
    </Card>
  )
}

export default function CapabilityEngineSettingsPage() {
  const tChat = useTranslations('chat')
  const [demands, setDemands] = useState<CapabilityDemand[]>([])
  const [capabilities, setCapabilities] = useState<CapabilityRecord[]>([])
  const [selectionMode, setSelectionMode] = useState<'existing' | 'new'>('existing')
  const [selectedDemandId, setSelectedDemandId] = useState<string | null>(null)
  const [selectedCapabilityId, setSelectedCapabilityId] = useState<string | null>(null)
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [runSummary, setRunSummary] = useState<CapabilityRunSummary | null>(null)
  const [capabilityEvidence, setCapabilityEvidence] =
    useState<CapabilityEvidenceState>(emptyCapabilityEvidence)
  const [evidenceTab, setEvidenceTab] = useState<EvidenceTab>('overview')
  const [evidenceLoading, setEvidenceLoading] = useState(false)
  const [evidenceError, setEvidenceError] = useState<string | null>(null)
  const [evidenceRefreshNonce, setEvidenceRefreshNonce] = useState(0)
  const [canaryInputText, setCanaryInputText] = useState('')
  const [canaryResult, setCanaryResult] = useState<CapabilityExecutionResult | null>(null)
  const [canaryError, setCanaryError] = useState<string | null>(null)
  const [sideEffectInputText, setSideEffectInputText] = useState('')
  const [sideEffectPreview, setSideEffectPreview] =
    useState<CapabilitySideEffectPreviewResult | null>(null)
  const [sideEffectError, setSideEffectError] = useState<string | null>(null)
  const [sideEffectDecision, setSideEffectDecision] = useState<Record<string, unknown> | null>(null)
  const [demandStatusFilter, setDemandStatusFilter] = useState('all')
  const [demandSearch, setDemandSearch] = useState('')
  const [capabilityStatusFilter, setCapabilityStatusFilter] = useState('all')
  const [capabilityTypeFilter, setCapabilityTypeFilter] = useState('all')
  const [capabilitySearch, setCapabilitySearch] = useState('')
  const [requestText, setRequestText] = useState('')
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [action, setAction] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [copiedValue, setCopiedValue] = useState<string | null>(null)

  const updateCapabilityUrl = useCallback((input: CapabilityEngineUrlInput, replace = false) => {
    if (typeof window === 'undefined') return
    const url = buildCapabilityEngineUrl(input)
    window.history[replace ? 'replaceState' : 'pushState']({}, '', url)
  }, [])

  const selectedDemand = useMemo(() => {
    if (selectionMode === 'new') return null
    if (selectedDemandId) {
      return demands.find((demand) => demand.id === selectedDemandId) ?? null
    }
    if (selectedRunId || selectedCapabilityId) return null
    return demands[0] ?? null
  }, [demands, selectedCapabilityId, selectedDemandId, selectedRunId, selectionMode])

  const filteredDemands = useMemo(() => {
    const query = demandSearch.trim().toLowerCase()
    return demands.filter((demand) => {
      const statusMatch = demandStatusFilter === 'all' || demand.status === demandStatusFilter
      if (!statusMatch) return false
      if (!query) return true
      return [demand.raw_request, demand.normalized_intent, demand.detected_domain, demand.id]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(query))
    })
  }, [demandSearch, demandStatusFilter, demands])

  const filteredCapabilities = useMemo(() => {
    const query = capabilitySearch.trim().toLowerCase()
    return capabilities.filter((capability) => {
      if (capabilityStatusFilter !== 'all' && capability.status !== capabilityStatusFilter) {
        return false
      }
      if (capabilityTypeFilter !== 'all' && capability.capability_type !== capabilityTypeFilter) {
        return false
      }
      if (!query) return true
      return [capability.name, capability.slug, capability.description, capability.id]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(query))
    })
  }, [capabilities, capabilitySearch, capabilityStatusFilter, capabilityTypeFilter])

  const selectedCapability = useMemo(() => {
    if (selectionMode === 'new') return null
    const explicitlySelectedCapability =
      capabilities.find((capability) => capability.id === selectedCapabilityId) ?? null
    if (explicitlySelectedCapability) return explicitlySelectedCapability
    const runCapability = runSummary?.capability_id
      ? (capabilities.find((capability) => capability.id === runSummary.capability_id) ?? null)
      : null
    if (runCapability) return runCapability
    const linkedDemandCapability = selectedDemand?.linked_capability_id
      ? (capabilities.find((capability) => capability.id === selectedDemand.linked_capability_id) ??
        null)
      : null
    if (linkedDemandCapability) return linkedDemandCapability
    const createdFromDemandCapability = selectedDemand
      ? (capabilities.find(
          (capability) => capability.created_from_demand_id === selectedDemand.id
        ) ?? null)
      : null
    if (createdFromDemandCapability) return createdFromDemandCapability
    if (selectedRunId || selectedDemand) return null
    return filteredCapabilities[0] ?? capabilities[0] ?? null
  }, [
    capabilities,
    filteredCapabilities,
    runSummary,
    selectedCapabilityId,
    selectedDemand,
    selectedRunId,
    selectionMode,
  ])
  const defaultCanaryInput = useMemo(
    () =>
      JSON.stringify(
        {
          raw_request:
            selectedDemand?.raw_request || selectedCapability?.description || DEFAULT_REQUEST,
          items: [],
        },
        null,
        2
      ),
    [selectedCapability?.description, selectedDemand?.raw_request]
  )
  const defaultSideEffectInput = useMemo(
    () =>
      JSON.stringify(
        {
          action_label: selectedCapability?.name || 'Capability side effect',
          proposed_effect:
            selectedDemand?.raw_request ||
            selectedCapability?.description ||
            'Preview the side effect before any real-world execution.',
          target_refs: [],
          input: {
            raw_request:
              selectedDemand?.raw_request || selectedCapability?.description || DEFAULT_REQUEST,
            selected_items: [],
          },
          rollback_metadata: {
            strategy: 'manual_or_domain_specific_rollback_required',
          },
          verification_metadata: {
            strategy: 'domain_specific_verification_required',
          },
        },
        null,
        2
      ),
    [selectedCapability?.description, selectedCapability?.name, selectedDemand?.raw_request]
  )

  useEffect(() => {
    setCanaryInputText(defaultCanaryInput)
    setCanaryResult(null)
    setCanaryError(null)
  }, [defaultCanaryInput, selectedCapability?.id])

  useEffect(() => {
    setSideEffectInputText(defaultSideEffectInput)
    setSideEffectPreview(null)
    setSideEffectError(null)
    setSideEffectDecision(null)
  }, [defaultSideEffectInput, selectedCapability?.id])

  const load = useCallback(async (showSpinner = false) => {
    if (showSpinner) {
      setRefreshing(true)
    } else {
      setLoading(true)
    }
    try {
      setError(null)
      const [nextDemands, nextCapabilities] = await Promise.all([
        listCapabilityDemands({ limit: 100 }),
        listCapabilities({ limit: 100 }),
      ])
      const params =
        typeof window === 'undefined'
          ? new URLSearchParams()
          : new URLSearchParams(window.location.search)
      const requestedRunId = params.get('runId')
      const requestedDemandId = params.get('demandId')
      const requestedCapabilityId = params.get('capabilityId')
      const requestedMode = params.get('mode')
      const explicitSelection = Boolean(
        requestedDemandId || requestedRunId || requestedCapabilityId
      )
      setDemands(nextDemands)
      setCapabilities(nextCapabilities)
      if (requestedMode === 'new') {
        setSelectionMode('new')
        setSelectedDemandId(null)
        setSelectedRunId(null)
        setSelectedCapabilityId(null)
        setRunSummary(null)
        return
      }
      setSelectionMode('existing')
      setSelectedDemandId((current) => {
        const resolvedDemandId = explicitSelection
          ? (nextDemands.find((demand) => demand.id === requestedDemandId)?.id ??
            nextDemands.find((demand) => demand.source_agent_run_id === requestedRunId)?.id ??
            nextDemands.find((demand) => demand.linked_capability_id === requestedCapabilityId)
              ?.id ??
            nextDemands.find((demand) =>
              nextCapabilities.some(
                (capability) =>
                  capability.id === requestedCapabilityId &&
                  capability.created_from_demand_id === demand.id
              )
            )?.id ??
            null)
          : current && nextDemands.some((demand) => demand.id === current)
            ? current
            : (nextDemands[0]?.id ?? null)
        const resolvedDemand = nextDemands.find((demand) => demand.id === resolvedDemandId) ?? null
        setSelectedRunId(requestedRunId ?? resolvedDemand?.source_agent_run_id ?? null)
        return resolvedDemandId
      })
      setSelectedCapabilityId((current) =>
        requestedCapabilityId &&
        nextCapabilities.some((capability) => capability.id === requestedCapabilityId)
          ? requestedCapabilityId
          : explicitSelection
            ? null
            : current && nextCapabilities.some((capability) => capability.id === current)
              ? current
              : null
      )
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Failed to load capabilities')
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    void load(false)
  }, [load])

  useEffect(() => {
    setSelectedCapabilityId((current) => {
      if (selectionMode === 'new') return null
      if (current && capabilities.some((capability) => capability.id === current)) return current
      if (
        runSummary?.capability_id &&
        capabilities.some((capability) => capability.id === runSummary.capability_id)
      ) {
        return runSummary.capability_id
      }
      if (
        selectedDemand?.linked_capability_id &&
        capabilities.some((capability) => capability.id === selectedDemand.linked_capability_id)
      ) {
        return selectedDemand.linked_capability_id
      }
      const demandCapability = selectedDemand
        ? capabilities.find((capability) => capability.created_from_demand_id === selectedDemand.id)
        : null
      if (demandCapability) {
        return demandCapability.id
      }
      if (selectedRunId) return null
      return filteredCapabilities[0]?.id ?? capabilities[0]?.id ?? null
    })
  }, [
    capabilities,
    filteredCapabilities,
    runSummary?.capability_id,
    selectedDemand,
    selectedRunId,
    selectionMode,
  ])

  useEffect(() => {
    if (selectionMode !== 'new' && runSummary?.capability_id) {
      setSelectedCapabilityId(runSummary.capability_id)
    }
  }, [runSummary?.capability_id, selectionMode])

  useEffect(() => {
    let cancelled = false
    const capabilityId = selectedCapability?.id

    async function loadEvidence() {
      if (!capabilityId) {
        setCapabilityEvidence(emptyCapabilityEvidence())
        setEvidenceError(null)
        setEvidenceLoading(false)
        return
      }
      setEvidenceLoading(true)
      setEvidenceError(null)
      try {
        const [detail, versions, artifacts, tests, evaluations, usages, promotions] =
          await Promise.all([
            getCapabilityDetail(capabilityId),
            listCapabilityVersions(capabilityId),
            listCapabilityArtifacts(capabilityId),
            listCapabilityTests(capabilityId),
            listCapabilityEvaluations(capabilityId),
            listCapabilityUsages(capabilityId),
            listCapabilityPromotions(capabilityId),
          ])
        if (!cancelled) {
          setCapabilityEvidence({
            detail,
            versions,
            artifacts,
            tests,
            evaluations,
            usages,
            promotions,
          })
        }
      } catch (evidenceLoadError) {
        if (!cancelled) {
          setCapabilityEvidence(emptyCapabilityEvidence())
          setEvidenceError(
            evidenceLoadError instanceof Error
              ? evidenceLoadError.message
              : 'Failed to load capability evidence'
          )
        }
      } finally {
        if (!cancelled) setEvidenceLoading(false)
      }
    }

    void loadEvidence()
    return () => {
      cancelled = true
    }
  }, [evidenceRefreshNonce, selectedCapability?.id])

  useEffect(() => {
    let cancelled = false
    async function loadSummary(runId: string) {
      try {
        const summary = await getCapabilityRunSummary(runId)
        if (!cancelled) setRunSummary(summary)
      } catch (summaryError) {
        if (!cancelled) {
          setRunSummary(null)
          setError(
            summaryError instanceof Error ? summaryError.message : 'Failed to load run summary'
          )
        }
      }
    }

    setRunSummary(null)
    if (selectedRunId) {
      void loadSummary(selectedRunId)
    }
    return () => {
      cancelled = true
    }
  }, [selectedRunId])

  async function runAction(label: string, fn: () => Promise<void>) {
    setAction(label)
    setNotice(null)
    setError(null)
    try {
      await fn()
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : 'Action failed')
    } finally {
      setAction(null)
    }
  }

  async function handleCreateDemand() {
    const rawRequest = requestText.trim()
    if (!rawRequest) return
    await runAction('create', async () => {
      const created = await createCapabilityDemand({
        raw_request: rawRequest,
        start_run: true,
        route: '/operations/capabilities',
      })
      setSelectionMode('existing')
      setSelectedDemandId(created.demand_id)
      setSelectedRunId(created.run_id)
      setSelectedCapabilityId(null)
      if (created.run_id) {
        await processAgenticRun(created.run_id)
        const summary = await getCapabilityRunSummary(created.run_id)
        setRunSummary(summary)
        if (summary?.capability_id) {
          setSelectedCapabilityId(summary.capability_id)
          setEvidenceRefreshNonce((value) => value + 1)
        }
        updateCapabilityUrl({
          demandId: created.demand_id,
          runId: created.run_id,
          capabilityId: summary?.capability_id ?? null,
        })
      } else {
        updateCapabilityUrl({ demandId: created.demand_id })
      }
      await load(true)
      setNotice(
        created.run_id
          ? `Created demand and completed build run ${created.run_id}.`
          : 'Created demand; no run was required.'
      )
    })
  }

  async function handleStartOrProcessRun(
    demand: CapabilityDemand,
    options: { forceNewRun?: boolean } = {}
  ) {
    const actionKey = options.forceNewRun ? `rebuild:${demand.id}` : `run:${demand.id}`
    await runAction(actionKey, async () => {
      const runId =
        !options.forceNewRun && demand.source_agent_run_id
          ? demand.source_agent_run_id
          : (
              await startCapabilityDemandRun({
                demandId: demand.id,
                maxSteps: 20,
                reuseExistingCapability: false,
              })
            ).run_id
      setSelectionMode('existing')
      setSelectedDemandId(demand.id)
      setSelectedRunId(runId)
      await processAgenticRun(runId)
      const summary = await getCapabilityRunSummary(runId)
      setRunSummary(summary)
      if (summary?.capability_id) {
        setSelectedCapabilityId(summary.capability_id)
        setEvidenceRefreshNonce((value) => value + 1)
      }
      updateCapabilityUrl({
        demandId: demand.id,
        runId,
        capabilityId: summary?.capability_id ?? null,
      })
      await load(true)
      setNotice(
        options.forceNewRun
          ? `Rebuilt demand with current engine in run ${runId}.`
          : `Completed build run ${runId}.`
      )
    })
  }

  async function handlePromote() {
    if (!activeRunSummary?.capability_id || !activeRunSummary.capability_version_id) return
    const capabilityId = activeRunSummary.capability_id
    const capabilityVersionId = activeRunSummary.capability_version_id
    await runAction('promote', async () => {
      const promotion = await requestCapabilityPromotion({
        capabilityId,
        capabilityVersionId,
        reason: 'Operator approved private read-only promotion from Capability Engine UI.',
      })
      setSelectedCapabilityId(capabilityId)
      setEvidenceTab('promotions')
      setEvidenceRefreshNonce((value) => value + 1)
      await load(true)
      setNotice(`Promotion ${promotion.status} for ${shortId(promotion.capability_version_id)}.`)
    })
  }

  async function handleExecuteCanary() {
    const version = promotedReadonlyVersion
    if (!selectedCapability || !version) return

    let parsedInput: Record<string, unknown>
    try {
      const parsed = JSON.parse(canaryInputText)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setCanaryError('Input must be a JSON object.')
        return
      }
      parsedInput = parsed as Record<string, unknown>
    } catch {
      setCanaryError('Input must be valid JSON.')
      return
    }

    setAction('execute-canary')
    setCanaryError(null)
    setCanaryResult(null)
    setNotice(null)
    try {
      const execution = await executeCapability({
        capabilityId: selectedCapability.id,
        capabilityVersionId: version.id,
        input: parsedInput,
      })
      setCanaryResult(execution)
      setEvidenceTab('usage')
      setEvidenceRefreshNonce((value) => value + 1)
      setNotice(`Executed canary usage ${shortId(execution.usage.id)}.`)
    } catch (executeError) {
      setCanaryError(
        executeError instanceof Error ? executeError.message : 'Capability execution failed'
      )
    } finally {
      setAction(null)
    }
  }

  async function handleCreateSideEffectPreview() {
    const version = capabilityEvidence.detail?.current_version
    if (!selectedCapability || !version) return

    let parsed: Record<string, unknown>
    try {
      const payload = JSON.parse(sideEffectInputText)
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        setSideEffectError('Dry-run input must be a JSON object.')
        return
      }
      parsed = payload as Record<string, unknown>
    } catch {
      setSideEffectError('Dry-run input must be valid JSON.')
      return
    }

    const intentPayload = {
      capability_id: selectedCapability.id,
      capability_version_id: version.id,
      action_label: String(parsed.action_label || selectedCapability.name),
      proposed_effect: String(parsed.proposed_effect || selectedCapability.description),
      target_refs: Array.isArray(parsed.target_refs) ? parsed.target_refs : [],
      input:
        parsed.input && typeof parsed.input === 'object' && !Array.isArray(parsed.input)
          ? (parsed.input as Record<string, unknown>)
          : {},
      rollback_metadata:
        parsed.rollback_metadata &&
        typeof parsed.rollback_metadata === 'object' &&
        !Array.isArray(parsed.rollback_metadata)
          ? (parsed.rollback_metadata as Record<string, unknown>)
          : {},
      verification_metadata:
        parsed.verification_metadata &&
        typeof parsed.verification_metadata === 'object' &&
        !Array.isArray(parsed.verification_metadata)
          ? (parsed.verification_metadata as Record<string, unknown>)
          : {},
    }

    setAction('side-effect-preview')
    setSideEffectError(null)
    setSideEffectPreview(null)
    setSideEffectDecision(null)
    setNotice(null)
    try {
      const preview = await createCapabilitySideEffectPreview({
        capabilityId: selectedCapability.id,
        capabilityVersionId: version.id,
        intent: {
          intent: 'capability.side_effect.preview',
          payload: intentPayload,
        },
        rollbackMetadata: intentPayload.rollback_metadata,
        verificationMetadata: intentPayload.verification_metadata,
      })
      setSideEffectPreview(preview)
      setEvidenceTab('tests')
      setEvidenceRefreshNonce((value) => value + 1)
      setNotice(`Created visible dry-run preview ${preview.core_result.action_log_id || ''}.`)
    } catch (previewError) {
      setSideEffectError(
        previewError instanceof Error ? previewError.message : 'Failed to create dry-run preview'
      )
    } finally {
      setAction(null)
    }
  }

  async function handleSideEffectDecision(decision: 'accept' | 'reject') {
    const actionLogId =
      typeof sideEffectPreview?.core_result?.action_log_id === 'string'
        ? sideEffectPreview.core_result.action_log_id
        : null
    if (!actionLogId) {
      setSideEffectError('Dry-run preview has no approval action log.')
      return
    }
    const choiceSnapshot = sideEffectPreview?.approval_choice_snapshot
    if (!choiceSnapshot?.approval_revision_token || !choiceSnapshot.approval_source_hash) {
      setSideEffectError(
        'Approval revision is unavailable. Refresh the dry-run preview before choosing.'
      )
      return
    }

    setAction(`side-effect-${decision}`)
    setSideEffectError(null)
    try {
      const result =
        decision === 'accept'
          ? await approvePendingAction({
              id: actionLogId,
              approval_revision_token: choiceSnapshot.approval_revision_token,
              approval_source_hash: choiceSnapshot.approval_source_hash,
              execution_mode: 'record_only',
              comment:
                'Operator accepted the real-world side-effect risk after reviewing the dry-run preview. No live execution was performed.',
            })
          : await rejectPendingAction({
              id: actionLogId,
              approval_revision_token: choiceSnapshot.approval_revision_token,
              approval_source_hash: choiceSnapshot.approval_source_hash,
              comment: 'Operator rejected the side-effect after reviewing the dry-run preview.',
            })
      setSideEffectDecision(result)
      setNotice(
        decision === 'accept'
          ? `Recorded side-effect acceptance ${actionLogId}; no live execution ran.`
          : `Rejected side-effect approval ${actionLogId}.`
      )
    } catch (decisionError) {
      setSideEffectError(
        decisionError instanceof Error ? decisionError.message : 'Failed to record decision'
      )
    } finally {
      setAction(null)
    }
  }

  const completedSummaries = capabilities.filter(
    (capability) => capability.status === 'active'
  ).length
  const linkedDemandCount = demands.filter((demand) => demand.linked_capability_id).length
  const summaryVersionId = runSummary?.capability_version_id ?? null
  const currentVersion =
    (summaryVersionId
      ? (capabilityEvidence.versions.find((version) => version.id === summaryVersionId) ?? null)
      : null) ??
    capabilityEvidence.detail?.current_version ??
    null
  const promotedReadonlyVersion =
    capabilityEvidence.versions.find(
      (version) =>
        version.status === 'private_active' &&
        version.runtime_type === 'python_sandbox' &&
        version.side_effect_level === 'read_only' &&
        version.autonomy_level === 'analyze_only'
    ) ?? null
  const currentVersionId = currentVersion?.id ?? null
  const currentVersionTests = currentVersionId
    ? capabilityEvidence.tests.filter((test) => test.capability_version_id === currentVersionId)
    : capabilityEvidence.tests
  const currentCanonicalAgentvaluations = currentVersionId
    ? capabilityEvidence.evaluations.filter(
        (evaluation) => evaluation.capability_version_id === currentVersionId
      )
    : capabilityEvidence.evaluations
  const latestArtifact =
    (currentVersionId
      ? capabilityEvidence.artifacts.find(
          (artifact) => artifact.capability_version_id === currentVersionId
        )
      : null) ??
    capabilityEvidence.artifacts[0] ??
    null
  const safetyPreviewTests = currentVersionTests.filter(
    (test) => test.test_type === 'side_effect_test'
  )
  const generatedCodeTests = currentVersionTests.filter(
    (test) => test.test_type !== 'side_effect_test'
  )
  const realDataCodeTests = generatedCodeTests.filter(testIsRealDataExecution)
  const representativeCodeTests = generatedCodeTests.filter(
    (test) => !testIsRealDataExecution(test)
  )
  const latestRealDataExecutionTest = realDataCodeTests[0] ?? null
  const latestRepresentativeFixtureTest = representativeCodeTests[0] ?? null
  const latestCodeRunTest = latestRealDataExecutionTest ?? latestRepresentativeFixtureTest ?? null
  const latestCodeCandidates = candidateItemsFromTest(latestCodeRunTest)
  const latestCodeRealDataSource = realDataSourceFromTest(latestCodeRunTest)
  const passedTests = currentVersionTests.filter((test) => test.passed).length
  const failedTests = currentVersionTests.filter((test) => !test.passed).length
  const failedEvaluationItems = currentCanonicalAgentvaluations.filter(
    (evaluation) => !evaluation.passed
  )
  const passedEvaluations = currentCanonicalAgentvaluations.filter(
    (evaluation) => evaluation.passed
  ).length
  const failedEvaluations = failedEvaluationItems.length
  const derivedRunSummary: CapabilityRunSummary | null =
    !runSummary && selectedCapability && currentVersion
      ? ({
          capability_id: selectedCapability.id,
          capability_version_id: currentVersion.id,
          attempt_id: null,
          capability_name: selectedCapability.name,
          capability_slug: selectedCapability.slug,
          runtime_type: currentVersion.runtime_type,
          risk_level: currentVersion.risk_level,
          side_effect_level: currentVersion.side_effect_level,
          autonomy_level: currentVersion.autonomy_level,
          tests_passed: passedTests,
          tests_failed: failedTests,
          evaluator_score: Number.isFinite(Number(currentVersion.score_overall))
            ? Number(currentVersion.score_overall)
            : null,
          promotion_status:
            currentVersion.status === 'promotion_candidate' ? 'candidate' : currentVersion.status,
          last_failure_reason:
            failedEvaluationItems[0]?.issues != null
              ? formatJsonPreview(failedEvaluationItems[0].issues)
              : null,
          next_action:
            currentVersion.status === 'private_active'
              ? null
              : isSideEffectingLevel(currentVersion.side_effect_level)
                ? 'human_review_required_for_side_effecting_workflow'
                : currentVersion.status === 'promotion_candidate'
                  ? 'approve_private_readonly_promotion'
                  : failedEvaluationItems.length > 0
                    ? 'review_failed_evaluators'
                    : currentVersion.status,
        } satisfies CapabilityRunSummary)
      : null
  const activeRunSummary = runSummary ?? derivedRunSummary
  const selectedRunMissingDataPlan = Boolean(
    activeRunSummary &&
    (!activeRunSummary.data_plan || !activeRunSummary.retrieval_evidence) &&
    currentVersion?.required_data_sources?.some((source) =>
      ['email', 'email_message'].includes(source)
    )
  )
  const selectedRunLegacySampleEvidence = testUsesLegacySampleEvidence(latestCodeRunTest)
  const selectedRunRepresentativeOnly = Boolean(
    latestRepresentativeFixtureTest &&
    !latestRealDataExecutionTest &&
    currentVersion?.required_data_sources?.some((source) =>
      ['email', 'email_message'].includes(source)
    )
  )
  const selectedRunNeedsRebuild =
    selectedRunMissingDataPlan || selectedRunLegacySampleEvidence || selectedRunRepresentativeOnly
  const selectedDemandRisk = selectedDemand?.risk_assessment || {}
  const selectedSideEffectLevel =
    activeRunSummary?.side_effect_level ||
    currentVersion?.side_effect_level ||
    demandSideEffectLabel(selectedDemand)
  const selectedStateSideEffecting =
    isSideEffectingLevel(selectedSideEffectLevel) || demandIsSideEffecting(selectedDemand)
  const rawSelectedBuildPlan =
    activeRunSummary?.capability_build_plan ??
    (selectedDemandRisk.capability_build_plan &&
    typeof selectedDemandRisk.capability_build_plan === 'object'
      ? (selectedDemandRisk.capability_build_plan as CapabilityRunSummary['capability_build_plan'])
      : null)
  const selectedBuildPlan = buildPlanNeedsSideEffectCorrection(
    rawSelectedBuildPlan,
    selectedStateSideEffecting
  )
    ? createStateAwareBuildPlan({
        demand: selectedDemand,
        capability: selectedCapability,
        sideEffectLevel: selectedSideEffectLevel,
        existingPlan: rawSelectedBuildPlan,
      })
    : rawSelectedBuildPlan
  const demandCapabilityChain: CapabilityChainItem[] = selectedDemand
    ? capabilities
        .filter((capability) => capability.created_from_demand_id === selectedDemand.id)
        .map((capability) => ({
          capability_id: capability.id,
          capability_version_id: capability.current_version_id || '',
          attempt_id: null,
          capability_name: capability.name,
          capability_slug: capability.slug,
          role:
            capability.id === selectedCapability?.id && selectedStateSideEffecting
              ? 'side_effect_action'
              : 'candidate',
          side_effect_level:
            capability.id === selectedCapability?.id
              ? selectedSideEffectLevel || 'unknown'
              : 'unknown',
          status:
            capability.id === selectedCapability?.id && currentVersion
              ? currentVersion.status
              : capability.status,
          next_action:
            capability.id === selectedCapability?.id && selectedStateSideEffecting
              ? 'create_review_dry_run_or_record_release_decision'
              : null,
        }))
    : []
  const rawCapabilityChain =
    activeRunSummary?.capability_chain && activeRunSummary.capability_chain.length > 0
      ? activeRunSummary.capability_chain
      : demandCapabilityChain
  const capabilityChain: CapabilityChainItem[] = rawCapabilityChain
    .map(normalizeCapabilityChainItem)
    .filter((item): item is CapabilityChainItem => Boolean(item))
    .map((item) => {
      const itemIsSelected = Boolean(
        selectedCapability && item.capability_id === selectedCapability.id
      )
      const itemSideEffectLevel =
        itemIsSelected || item.capability_id === activeRunSummary?.capability_id
          ? selectedSideEffectLevel || item.side_effect_level
          : item.side_effect_level
      const itemSideEffecting = isSideEffectingLevel(itemSideEffectLevel)
      const itemStatus = itemIsSelected && currentVersion ? currentVersion.status : item.status
      return {
        ...item,
        role:
          itemSideEffecting && (item.role === 'candidate' || item.role === 'unknown')
            ? 'side_effect_action'
            : item.role,
        side_effect_level: itemSideEffectLevel || 'unknown',
        status: itemStatus,
        next_action:
          item.next_action ??
          (itemSideEffecting ? 'create_review_dry_run_or_record_release_decision' : null),
      }
    })
  const candidateReady = activeRunSummary?.promotion_status === 'candidate'
  const runSummarySideEffecting = isSideEffectingLevel(
    activeRunSummary?.side_effect_level || selectedSideEffectLevel
  )
  const requiredEvaluatorTypes = Array.isArray(currentVersion?.evaluator_policy?.required)
    ? currentVersion.evaluator_policy.required.map((value) => String(value)).filter(Boolean)
    : []
  const latestEvaluationByType = new Map<string, CapabilityEvaluation>()
  for (const evaluation of currentCanonicalAgentvaluations) {
    if (!latestEvaluationByType.has(evaluation.evaluator_type)) {
      latestEvaluationByType.set(evaluation.evaluator_type, evaluation)
    }
  }
  const requiredEvaluatorsPassed =
    requiredEvaluatorTypes.length === 0 ||
    requiredEvaluatorTypes.every((type) => latestEvaluationByType.get(type)?.passed === true)
  const exactSelectedVersionReady =
    currentVersion?.status === 'promotion_candidate' &&
    (!activeRunSummary?.capability_version_id ||
      activeRunSummary.capability_version_id === currentVersion.id)
  const readonlyCandidateReady =
    candidateReady &&
    exactSelectedVersionReady &&
    !runSummarySideEffecting &&
    currentVersion?.side_effect_level === 'read_only' &&
    currentVersion?.autonomy_level === 'analyze_only' &&
    latestCodeRunTest?.passed === true &&
    !selectedRunNeedsRebuild &&
    requiredEvaluatorsPassed
  const selectedCapabilitySideEffecting = isSideEffectingLevel(
    currentVersion?.side_effect_level || activeRunSummary?.side_effect_level
  )
  const reviewRequired =
    currentVersion?.status === 'human_review_required' ||
    activeRunSummary?.next_action === 'review_failed_evaluators' ||
    activeRunSummary?.next_action === 'human_review_required_for_side_effecting_workflow' ||
    failedEvaluationItems.length > 0
  const canRunReadonlyCanary =
    selectedCapability?.status === 'active' && Boolean(promotedReadonlyVersion)
  const canaryBlockedReason = !selectedCapability
    ? 'Select a capability.'
    : selectedCapability.status !== 'active'
      ? 'Capability is not active.'
      : !promotedReadonlyVersion
        ? currentVersion?.status === 'promotion_candidate'
          ? 'The selected build version is still only a promotion candidate; no private active read-only version is available for canary execution.'
          : 'No private active read-only version is available.'
        : null
  const sideEffectPreviewBlockedReason = !selectedCapability
    ? 'Select a side-effecting capability.'
    : !currentVersion
      ? 'No current version is available.'
      : !selectedCapabilitySideEffecting
        ? 'Selected version is read-only; use canary execution after promotion.'
        : sideEffectTargetCountFromText(sideEffectInputText) === 0
          ? 'Load or select at least one generated-code candidate before creating a side-effect dry-run.'
          : null

  return (
    <OperationsPage
      wide
      title="Capability Engine"
      description="Demand capture, capability build results, review gates, and private read-only promotion."
      actions={
        <>
          <Button
            variant="neutral"
            size="sm"
            onClick={() => {
              setSelectionMode('new')
              setSelectedDemandId(null)
              setSelectedRunId(null)
              setSelectedCapabilityId(null)
              setRunSummary(null)
              setCapabilityEvidence(emptyCapabilityEvidence())
              updateCapabilityUrl({ mode: 'new' })
            }}
          >
            New Capability
          </Button>
          <Button
            variant="neutral"
            size="sm"
            onClick={() => load(true)}
            disabled={refreshing}
            leadingIcon="action.refresh"
            loading={refreshing}
          >
            {refreshing ? 'Refreshing' : 'Refresh'}
          </Button>
          <Button asChild variant="neutral" size="sm">
            <Link href="/operations/runtime">Runtime View</Link>
          </Button>
          {selectedRunId && (
            <Button asChild variant="neutral" size="sm" leadingIcon="navigation.external">
              <Link href={`/operations/runs/${selectedRunId}`}>Build Run Detail</Link>
            </Button>
          )}
        </>
      }
    >
      {error ? <Alert tone="danger" icon="status.danger" description={error} /> : null}
      {notice ? (
        <Alert tone="success" density="compact" icon="status.success" title={notice} />
      ) : null}

      <MetricGrid>
        <SummaryTile
          label="Demands"
          value={demands.length}
          detail="recent tenant requests"
          help={{
            title: 'Demands',
            body: 'A demand is a saved request for a missing or repeated workflow. It may or may not have a build run yet.',
          }}
        />
        <SummaryTile
          label="Linked"
          value={linkedDemandCount}
          detail="demands with capability rows"
          help={{
            title: 'Linked demands',
            body: 'Linked means the demand has produced or matched a capability record that can be inspected below.',
          }}
        />
        <SummaryTile
          label="Capabilities"
          value={capabilities.length}
          detail="tenant capability records"
          help={{
            title: 'Capabilities',
            body: 'Capabilities are generated or promoted reusable units. Draft capabilities are evidence only and are not exposed as tools.',
          }}
        />
        <SummaryTile
          label="Active"
          value={completedSummaries}
          detail="promoted capability records"
          help={{
            title: 'Active capabilities',
            body: 'Active means a capability passed the required gates and was promoted for use. Draft and review-required candidates are not active.',
          }}
        />
      </MetricGrid>

      <div className={ops.stackLoose}>
        <div className={ops.stackLoose}>
          <PanelCard
            size="lg"
            title="Describe Needed Capability"
            icon="entity.memory"
            aside={
              <InlineInfo
                title="Describe Needed Capability"
                body="Describe a workflow SARA cannot do yet, or a repeated manual workflow that should become a reusable capability. This box is for new demand only; existing examples stay in Recent Demands."
              />
            }
          >
            <div className="space-y-3">
              <Textarea
                size="sm"
                value={requestText}
                onChange={(event) => setRequestText(event.target.value)}
                placeholder={DEFAULT_REQUEST}
                rows={4}
                aria-label="Describe Needed Capability"
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  onClick={handleCreateDemand}
                  disabled={!!action || !requestText.trim()}
                  size="sm"
                  leadingIcon="action.run"
                >
                  {action === 'create' ? 'Building' : 'Build Capability'}
                </Button>
                <Button
                  variant="neutral"
                  onClick={() => setRequestText(selectedDemand?.raw_request || '')}
                  disabled={!selectedDemand}
                  size="sm"
                >
                  Load Selected Demand
                </Button>
                <Button variant="neutral" onClick={() => setRequestText('')} size="sm">
                  Clear
                </Button>
              </div>
            </div>
          </PanelCard>

          <PanelCard
            size="lg"
            title="Recent Demands"
            icon="entity.tool"
            aside={
              <InlineInfo
                title="Recent Demands"
                body="Existing capability requests live here. Select a row to inspect its build, generated capability, review state, and evidence. This is where the newsletter example remains."
              />
            }
          >
            <div className={op.searchRow}>
              <SearchField
                value={demandSearch}
                onChange={setDemandSearch}
                placeholder="Search demands"
                clearLabel="Clear search"
              />
              <SelectField
                label="Demand status"
                value={demandStatusFilter}
                options={DEMAND_STATUS_OPTIONS}
                onValueChange={setDemandStatusFilter}
              />
            </div>
            {loading ? (
              <LoadingRows label="Recent Demands" rows={6} />
            ) : filteredDemands.length === 0 ? (
              <StateNotice
                kind="filteredEmpty"
                message="No capability demands match the current filters."
              />
            ) : (
              <div className={op.tableFrame}>
                <Table density="compact">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="whitespace-nowrap">Request</TableHead>
                      <TableHead className="whitespace-nowrap">Status</TableHead>
                      <TableHead className="whitespace-nowrap">Risk</TableHead>
                      <TableHead className="whitespace-nowrap">Side effect</TableHead>
                      <TableHead className="whitespace-nowrap">Build Run</TableHead>
                      <TableHead className="whitespace-nowrap">Created</TableHead>
                      <TableHead numeric className="whitespace-nowrap">
                        Action
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody
                    emptyColumnCount={7}
                    emptyState={{ state: 'empty', title: 'No rows recorded.', description: null }}
                  >
                    {filteredDemands.map((demand) => {
                      const risk = demand.risk_assessment || {}
                      const selected = selectedDemand?.id === demand.id
                      const runBusy = action === `run:${demand.id}`
                      return (
                        <TableRow key={demand.id} selected={selected}>
                          <TableCell>
                            <div className={cn(op.cellLines, op.cellNarrow)}>
                              <Button
                                variant="ghost"
                                appearance="link"
                                tone="accent"
                                flush
                                size="3xs"
                                onClick={() => {
                                  setSelectionMode('existing')
                                  setSelectedDemandId(demand.id)
                                  setSelectedRunId(demand.source_agent_run_id)
                                  const demandCapabilityId =
                                    demand.linked_capability_id ??
                                    capabilities.find(
                                      (capability) =>
                                        capability.created_from_demand_id === demand.id
                                    )?.id
                                  if (demandCapabilityId) {
                                    setSelectedCapabilityId(demandCapabilityId)
                                  }
                                  setRunSummary(null)
                                  updateCapabilityUrl({
                                    demandId: demand.id,
                                    runId: demand.source_agent_run_id,
                                    capabilityId: demandCapabilityId ?? null,
                                  })
                                }}
                              >
                                <span className={op.rowTitle}>{demand.raw_request}</span>
                              </Button>
                              <div className={ops.meta}>{shortId(demand.id)}</div>
                            </div>
                          </TableCell>
                          <TableCell className={op.badgeCell}>
                            <StatusBadge value={demand.status} />
                          </TableCell>
                          <TableCell className="whitespace-nowrap">
                            {String(risk.risk_level || 'unknown')}
                          </TableCell>
                          <TableCell className="whitespace-nowrap">
                            {demandSideEffectLabel(demand)}
                          </TableCell>
                          <TableCell className="whitespace-nowrap">
                            {shortId(demand.source_agent_run_id)}
                          </TableCell>
                          <TableCell className="whitespace-nowrap">
                            {formatDateTime(demand.created_at)}
                          </TableCell>
                          <TableCell numeric className="whitespace-nowrap">
                            <Button
                              className="min-w-max"
                              size="xs"
                              variant="neutral"
                              onClick={() => handleStartOrProcessRun(demand)}
                              disabled={!!action}
                            >
                              {runBusy
                                ? 'Processing'
                                : demand.source_agent_run_id
                                  ? 'Resume'
                                  : 'Start'}
                            </Button>
                          </TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </PanelCard>
        </div>

        <PanelCard
          size="lg"
          title="Capability Lifecycle"
          icon="navigation.approvals"
          aside={
            <InlineInfo
              title="Capability Lifecycle"
              body="A lifecycle is the generic safety path for a capability demand: build plan, read-only discovery, side-effect split when needed, evaluator evidence, promotion, dry-run, and explicit user decision."
            />
          }
        >
          {!selectedDemand ? (
            <StateNotice kind="empty" message="No demand selected." />
          ) : (
            <div className="space-y-4">
              <div className="grid gap-3 md:grid-cols-3">
                <FactCard
                  help={{
                    label: 'Strategy',
                    title: 'Build strategy',
                    body: 'The deterministic plan SARA chose for this demand. Side-effecting requests are decomposed so read/discovery work is tested before any dry-run side-effect path.',
                  }}
                  value={(selectedBuildPlan?.strategy || 'single_readonly').replace(/_/g, ' ')}
                />
                <FactCard
                  help={{
                    label: 'Dry-run',
                    title: 'Dry-run policy',
                    body: 'Side-effecting capabilities must support a dry-run preview with zero mutations before the user can accept the risk.',
                  }}
                  value={
                    selectedBuildPlan?.safety_policy?.dry_run_required ? 'Required' : 'Read-only'
                  }
                />
                <FactCard
                  help={{
                    label: 'User decision',
                    title: 'User decision gate',
                    body: 'For real-world side effects, the user must be able to accept or reject the effect after seeing the dry-run preview.',
                  }}
                  value={
                    selectedBuildPlan?.safety_policy?.user_acceptance_required
                      ? 'Required'
                      : 'Not required'
                  }
                />
              </div>

              {selectedBuildPlan?.summary && (
                <Card size="sm">
                  <p className={ops.text}>{selectedBuildPlan.summary}</p>
                </Card>
              )}

              <div className={op.tableFrame}>
                <Table density="compact">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="whitespace-nowrap">Step</TableHead>
                      <TableHead className="whitespace-nowrap">Capability</TableHead>
                      <TableHead className="whitespace-nowrap">Side effect</TableHead>
                      <TableHead className="whitespace-nowrap">Status</TableHead>
                      <TableHead className="whitespace-nowrap">Next action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody
                    emptyColumnCount={5}
                    emptyState={{ state: 'empty', title: 'No rows recorded.', description: null }}
                  >
                    {(capabilityChain.length > 0
                      ? capabilityChain
                      : selectedBuildPlan?.steps.map(
                          (step: NonNullable<typeof selectedBuildPlan>['steps'][number]) => ({
                            capability_id: '',
                            capability_version_id: '',
                            attempt_id: null,
                            capability_name: step.title,
                            capability_slug: step.capability_slug,
                            role: step.role,
                            side_effect_level:
                              step.role === 'side_effect_action' ? 'side_effect' : 'read_only',
                            status: 'planned',
                            next_action: null,
                          })
                        ) || []
                    ).map((item: (typeof capabilityChain)[number]) => (
                      <TableRow key={`${item.role}:${item.capability_slug}:${item.capability_id}`}>
                        <TableCell>{String(item.role).replace(/_/g, ' ')}</TableCell>
                        <TableCell>
                          <div className={op.cellLines}>
                            {item.capability_id ? (
                              <Button
                                variant="ghost"
                                appearance="link"
                                tone="accent"
                                flush
                                size="3xs"
                                onClick={() => {
                                  if (item.capability_id) {
                                    setSelectionMode('existing')
                                    setSelectedCapabilityId(item.capability_id)
                                    updateCapabilityUrl({
                                      demandId: selectedDemand?.id ?? null,
                                      runId: selectedRunId,
                                      capabilityId: item.capability_id,
                                    })
                                    setEvidenceTab('overview')
                                  }
                                }}
                              >
                                <span className={op.rowTitle}>{item.capability_name}</span>
                              </Button>
                            ) : (
                              <span className={cn(ops.strong, op.rowTitle)}>
                                {item.capability_name}
                              </span>
                            )}
                            <div
                              className={cn(ops.meta, 'flex min-w-0 flex-wrap items-center gap-1')}
                            >
                              <span className={cn(ops.truncate, 'max-w-full')}>
                                {item.capability_slug}
                              </span>
                              <CopyValueButton
                                value={item.capability_id || null}
                                label={copiedValue === item.capability_id ? 'Copied' : 'Copy ID'}
                                onCopied={setCopiedValue}
                              />
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          {chainSideEffectLabel(item, selectedBuildPlan, selectedSideEffectLevel)}
                        </TableCell>
                        <TableCell className={op.badgeCell}>
                          <StatusBadge value={item.status} />
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          {formatActionLabel(item.next_action)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </div>
          )}
        </PanelCard>

        <div className={op.columns}>
          <PanelCard
            size="lg"
            title="Selected Build"
            icon="navigation.approvals"
            className="xl:order-4"
            aside={
              <InlineInfo
                title="Selected Build"
                body="The build run is the process that generated and evaluated a capability candidate. This is not the same as running a promoted capability."
              />
            }
          >
            {!selectedDemand ? (
              <StateNotice kind="empty" message="No demand selected." />
            ) : (
              <div className="space-y-4">
                <div>
                  <HelpLabel
                    label="Demand"
                    title="Selected demand"
                    body="The human request that triggered or selected this capability build."
                  />
                  <div className={cn(ops.strong, op.above1)}>{selectedDemand.raw_request}</div>
                </div>
                <div className={cn(ops.text, 'grid grid-cols-2 gap-3')}>
                  <div>
                    <HelpLabel
                      label="Confidence"
                      title="Demand confidence"
                      body="Classifier confidence that this request needs a new capability or capability build path."
                    />
                    <div className={ops.strong}>{formatPercent(selectedDemand.confidence)}</div>
                  </div>
                  <div>
                    <HelpLabel
                      label="Build Run"
                      title="Build run ID"
                      body="The AgenticEngine run that built and evaluated the capability candidate. Use this ID to open detailed build history."
                    />
                    <div className="flex min-w-0 flex-wrap items-center gap-1">
                      <code className={cn(ops.meta, ops.mono, 'break-all')}>
                        {selectedRunId || 'none'}
                      </code>
                      <CopyValueButton
                        value={selectedRunId}
                        label={copiedValue === selectedRunId ? 'Copied' : 'Copy'}
                        onCopied={setCopiedValue}
                      />
                    </div>
                  </div>
                </div>

                {activeRunSummary?.content_restricted ? (
                  <Alert
                    title={[activeRunSummary.run_status, activeRunSummary.duration_ms == null ? null :
                      tChat('timeline.toolFailure.durationSeconds', { duration: activeRunSummary.duration_ms / 1000 })].filter(Boolean).join(' · ')}
                    description={tChat('run.restricted')}
                  />
                ) : activeRunSummary ? (
                  <Card size="sm" className="space-y-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className={cn(ops.strong, ops.truncate)}>
                          {activeRunSummary.capability_name}
                        </div>
                        <div className={cn(ops.meta, op.above1)}>
                          {activeRunSummary.runtime_type} · {activeRunSummary.autonomy_level} ·{' '}
                          {activeRunSummary.side_effect_level}
                        </div>
                      </div>
                      <StatusBadge value={activeRunSummary.promotion_status} />
                    </div>

                    <div className={cn(ops.text, 'grid grid-cols-3 gap-2')}>
                      <FactCard
                        help={{
                          label: 'Passed',
                          title: 'Passed tests',
                          body: 'Number of generated validation tests that passed for this build candidate.',
                        }}
                        value={activeRunSummary.tests_passed}
                      />
                      <FactCard
                        help={{
                          label: 'Failed',
                          title: 'Failed tests',
                          body: 'Number of validation tests that failed. Failed tests block safe promotion.',
                        }}
                        value={activeRunSummary.tests_failed}
                      />
                      <FactCard
                        help={{
                          label: 'Score',
                          title: 'Evaluator score',
                          body: 'Combined evaluator score for the generated candidate. Promotion still depends on safety and side-effect gates.',
                        }}
                        value={formatPercent(activeRunSummary.evaluator_score)}
                      />
                    </div>

                    {selectedRunNeedsRebuild && (
                      <Alert tone="warning" density="compact" role="note">
                        <div>
                          <div>
                            This selected build uses legacy evidence. It has no recorded data plan
                            or complete retrieval evidence
                            {selectedRunLegacySampleEvidence
                              ? `, and the latest generated-code test used ${String(
                                  latestCodeRealDataSource.sample_strategy ||
                                    'sample-based evidence'
                                )}${
                                  latestCodeRealDataSource.has_more
                                    ? ' with more rows available'
                                    : ''
                                }`
                              : ''}
                            . Rebuild this demand with the current Capability Engine before treating
                            the result as final.
                          </div>
                          {selectedDemand && (
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              onClick={() =>
                                handleStartOrProcessRun(selectedDemand, { forceNewRun: true })
                              }
                              disabled={!!action}
                              className="mt-3"
                              leadingIcon="action.refresh"
                              loading={action === `rebuild:${selectedDemand.id}`}
                            >
                              {action === `rebuild:${selectedDemand.id}`
                                ? 'Rebuilding'
                                : 'Rebuild with Current Engine'}
                            </Button>
                          )}
                        </div>
                      </Alert>
                    )}

                    <RunDataPlanPanel summary={activeRunSummary} />

                    {activeRunSummary.builder_setting ? (
                      <Card size="sm">
                        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                          <HelpLabel
                            label="Builder profile"
                            title="Capability Builder profile"
                            body="The active tenant-wide builder setting captured when this run was built. The hash proves which saved profile shaped the attempt-loop controls and audit context."
                          />
                          <StatusBadge value={activeRunSummary.builder_setting.status} />
                        </div>
                        <div
                          className={cn(
                            ops.meta,
                            'grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3'
                          )}
                        >
                          <span>{activeRunSummary.builder_setting.name}</span>
                          <span>hash {shortId(activeRunSummary.builder_setting.config_hash)}</span>
                          <span>{activeRunSummary.builder_setting.step_count} steps</span>
                        </div>
                      </Card>
                    ) : null}

                    {activeRunSummary.attempt_loop ? (
                      <Card size="sm">
                        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                          <HelpLabel
                            label="Attempt loop"
                            title="Build / improve / test loop"
                            body="Each failed generated-code attempt is preserved, evaluated, converted into repair feedback, and retried until it passes or reaches the configured attempt cap."
                          />
                          <StatusBadge value={activeRunSummary.attempt_loop.status} />
                        </div>
                        <div
                          className={cn(
                            ops.meta,
                            'grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3'
                          )}
                        >
                          <span>
                            attempts {activeRunSummary.attempt_loop.attempt_count}/
                            {activeRunSummary.attempt_loop.max_attempts}
                          </span>
                          <span>sleep {activeRunSummary.attempt_loop.sleep_ms} ms</span>
                          <span>
                            {activeRunSummary.attempt_loop.blocked_reason
                              ? formatActionLabel(activeRunSummary.attempt_loop.blocked_reason)
                              : 'no blocker'}
                          </span>
                        </div>
                        <div className="mt-2 space-y-1">
                          {activeRunSummary.attempt_loop.attempts.map((attempt) => (
                            <div
                              key={attempt.attempt_id}
                              className={cn(
                                ops.meta,
                                'flex min-w-0 flex-wrap items-center justify-between gap-2'
                              )}
                            >
                              <span className={ops.strong}>attempt {attempt.attempt_number}</span>
                              <span>{attempt.test_passed ? 'test passed' : 'test failed'}</span>
                              <span>{formatPercent(attempt.evaluator_score)}</span>
                              <span className={cn(ops.meta, ops.truncate, 'max-w-full')}>
                                {attempt.issues[0]
                                  ? formatActionLabel(attempt.issues[0])
                                  : 'no issue'}
                              </span>
                            </div>
                          ))}
                        </div>
                      </Card>
                    ) : null}

                    <div className={cn(ops.text, op.textWithHelp)}>
                      Next action:{' '}
                      <span className={ops.strong}>
                        {formatActionLabel(activeRunSummary.next_action)}
                      </span>{' '}
                      <InlineInfo
                        title="Next action"
                        body="The next required step for this candidate, such as reviewing failed evaluators, approving read-only promotion, or collecting side-effect evidence."
                      />
                    </div>

                    <Card size="sm">
                      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                        <HelpLabel
                          label="Generated code result"
                          title="Generated code execution"
                          body="This is the latest execution of the generated capability code for the selected version. Promotion is blocked unless this passes with representative input."
                        />
                        {latestCodeRunTest ? (
                          <StatusBadge value={latestCodeRunTest.passed ? 'passed' : 'failed'} />
                        ) : (
                          <StatusBadge value="missing" />
                        )}
                      </div>
                      {latestCodeRunTest ? (
                        <div className="space-y-2">
                          <div
                            className={cn(
                              ops.meta,
                              'grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3'
                            )}
                          >
                            <span>{evidenceKindLabel(latestCodeRunTest)}</span>
                            <span>score {formatPercent(latestCodeRunTest.score)}</span>
                            <span>{formatDateTime(latestCodeRunTest.created_at)}</span>
                          </div>
                          {latestRealDataExecutionTest && !latestRealDataExecutionTest.passed && (
                            <Alert tone="danger" density="compact">
                              Real-data execution failed. Representative fixture passes do not make
                              this candidate ready.
                            </Alert>
                          )}
                          {selectedRunRepresentativeOnly && (
                            <Alert tone="warning" density="compact" role="note">
                              Only representative fixture evidence is recorded. This candidate still
                              needs a real tenant-data execution before promotion.
                            </Alert>
                          )}
                          {latestCodeRunTest.error && (
                            <Alert tone="danger" density="compact">
                              {latestCodeRunTest.error}
                            </Alert>
                          )}
                          <CodeBlock label="Generated code result" maxHeight="md" wrap>
                            {formatJsonBlock(testActualOutput(latestCodeRunTest))}
                          </CodeBlock>
                        </div>
                      ) : (
                        <StateNotice
                          kind="empty"
                          message="No generated-code execution is recorded for this selected version."
                        />
                      )}
                    </Card>

                    <div className="flex flex-wrap gap-2">
                      <Button
                        onClick={handlePromote}
                        disabled={!readonlyCandidateReady || !!action}
                        size="sm"
                        leadingIcon="status.success"
                      >
                        {action === 'promote' ? 'Promoting' : 'Promote Read-only'}
                      </Button>
                      {runSummarySideEffecting && (
                        <Button
                          type="button"
                          size="sm"
                          onClick={() => {
                            document
                              .getElementById('side-effect-release')
                              ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                          }}
                          leadingIcon="navigation.approvals"
                        >
                          Review / Release
                        </Button>
                      )}
                      {runSummarySideEffecting && (
                        <Button
                          type="button"
                          variant="neutral"
                          size="sm"
                          onClick={() => setEvidenceTab('evaluations')}
                          leadingIcon="navigation.approvals"
                        >
                          Review Evidence
                        </Button>
                      )}
                      {selectedRunId && (
                        <Button asChild variant="neutral" size="sm">
                          <Link href={`/operations/runs/${selectedRunId}`}>Open Build Run</Link>
                        </Button>
                      )}
                      {selectedRunId && (
                        <Button asChild variant="neutral" size="sm" leadingIcon="entity.codeFile">
                          <Link href={`/operations/runs/${selectedRunId}/capability-result`}>
                            Open Build Result
                          </Link>
                        </Button>
                      )}
                    </div>
                    {!readonlyCandidateReady && (
                      <Alert tone="warning" density="compact" role="note">
                        Read-only promotion is available only for the exact selected version after
                        representative generated-code tests and all required evaluators pass.
                      </Alert>
                    )}
                    {runSummarySideEffecting && (
                      <Alert tone="warning" density="compact" role="note">
                        Side-effecting capabilities require a CoreEngine dry-run preview, rollback
                        metadata, verification metadata, and approval before live activation.
                      </Alert>
                    )}
                  </Card>
                ) : (
                  <StateNotice
                    kind="empty"
                    message={
                      selectedRunId
                        ? 'Build summary is still loading or unavailable. Refresh to retry, or open the linked capability evidence below.'
                        : 'No build run is linked yet.'
                    }
                  />
                )}
              </div>
            )}
          </PanelCard>

          <PanelCard
            size="lg"
            title="Capabilities"
            icon="entity.memory"
            className="xl:order-6"
            aside={
              <InlineInfo
                title="Capabilities"
                body="Capability records are the generated candidates and promoted tools for this tenant. Select one to inspect its versions, tests, evaluations, promotions, and usage."
              />
            }
          >
            <div className="mb-3 space-y-2">
              <SearchField
                value={capabilitySearch}
                onChange={setCapabilitySearch}
                placeholder="Search capabilities"
                clearLabel="Clear search"
              />
              <div className="grid gap-2 sm:grid-cols-2">
                <SelectField
                  label="Capability status"
                  value={capabilityStatusFilter}
                  options={CAPABILITY_STATUS_OPTIONS}
                  onValueChange={setCapabilityStatusFilter}
                />
                <SelectField
                  label="Capability type"
                  value={capabilityTypeFilter}
                  options={CAPABILITY_TYPE_OPTIONS}
                  onValueChange={setCapabilityTypeFilter}
                />
              </div>
            </div>

            {filteredCapabilities.length === 0 ? (
              <StateNotice
                kind="filteredEmpty"
                message="No capabilities match the current filters."
              />
            ) : (
              <Card flush>
                {filteredCapabilities.slice(0, 24).map((capability) => (
                  <ListRow
                    key={capability.id}
                    onClick={() => {
                      const relatedDemand =
                        demands.find((demand) => demand.linked_capability_id === capability.id) ??
                        demands.find((demand) => demand.id === capability.created_from_demand_id) ??
                        null
                      setSelectionMode('existing')
                      setSelectedDemandId(relatedDemand?.id ?? null)
                      setSelectedRunId(relatedDemand?.source_agent_run_id ?? null)
                      setRunSummary(null)
                      setSelectedCapabilityId(capability.id)
                      updateCapabilityUrl({
                        demandId: relatedDemand?.id ?? null,
                        runId: relatedDemand?.source_agent_run_id ?? null,
                        capabilityId: capability.id,
                      })
                      setEvidenceTab('overview')
                    }}
                    selected={selectedCapability?.id === capability.id}
                    title={capability.name}
                    preview={capability.slug}
                    trailing={<StatusBadge value={capability.status} />}
                    meta={`${capability.capability_type} · ${capability.owner_scope} · ${shortId(capability.current_version_id)}`}
                  />
                ))}
              </Card>
            )}
          </PanelCard>

          {selectedCapability && reviewRequired && (
            <PanelCard
              size="lg"
              title="Review Required"
              icon="status.warning"
              className="xl:order-5"
              aside={
                <InlineInfo
                  title="Review Required"
                  body="This candidate is blocked from promotion until a human reviews the evaluator output. Side-effecting work needs dry-run, approval, rollback, and verification evidence."
                />
              }
            >
              <div className="space-y-3">
                <Alert tone="warning" density="compact" role="note">
                  This candidate is not ready for promotion. Review the evaluator evidence before
                  approving any reusable capability.
                </Alert>
                <div className={cn(ops.text, 'grid grid-cols-2 gap-x-4 gap-y-1')}>
                  <FactCard
                    help={{
                      label: 'Side-effect level',
                      title: 'Side-effect level',
                      body: 'Read-only candidates can be promoted privately after passing gates. External writes, deletes, sends, unsubscribe actions, and similar effects require human review and CoreEngine safety evidence.',
                    }}
                    value={
                      activeRunSummary?.side_effect_level ||
                      currentVersion?.side_effect_level ||
                      'unknown'
                    }
                  />
                  <FactCard
                    help={{
                      label: 'Next action',
                      title: 'Review next action',
                      body: 'The blocking action the operator should inspect before this candidate can move forward.',
                    }}
                    value={formatActionLabel(activeRunSummary?.next_action)}
                  />
                </div>
                {isSideEffectingLevel(
                  activeRunSummary?.side_effect_level || currentVersion?.side_effect_level
                ) && (
                  <Card size="sm">
                    <p className={ops.text}>
                      Requests such as unsubscribe/send/update/delete are side-effecting. They
                      require visible CoreEngine dry-run evidence, approval, rollback metadata,
                      verification, and the user release decision below before live activation.
                    </p>
                  </Card>
                )}
                {failedEvaluationItems.length > 0 ? (
                  <div className="space-y-2">
                    {failedEvaluationItems.slice(0, 3).map((evaluation) => (
                      <Card size="sm" key={evaluation.id}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className={ops.strong}>
                            {evaluation.evaluator_type.replace(/_/g, ' ')}
                          </div>
                          <StatusBadge value="failed" />
                        </div>
                        <div className={cn(ops.meta, op.above2)}>
                          Issues: {formatJsonPreview(evaluation.issues)}
                        </div>
                        <div className={cn(ops.meta, op.above1)}>
                          Required changes: {formatJsonPreview(evaluation.required_changes)}
                        </div>
                      </Card>
                    ))}
                  </div>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => setEvidenceTab('evaluations')}
                    leadingIcon="navigation.approvals"
                  >
                    Open Evaluations
                  </Button>
                  <Button
                    type="button"
                    variant="neutral"
                    size="sm"
                    onClick={() => setEvidenceTab('tests')}
                  >
                    Open Tests
                  </Button>
                  {selectedCapabilitySideEffecting && (
                    <Button
                      type="button"
                      variant="neutral"
                      size="sm"
                      onClick={() => {
                        document
                          .getElementById('side-effect-release')
                          ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                      }}
                    >
                      Review / Release
                    </Button>
                  )}
                </div>
              </div>
            </PanelCard>
          )}

          <PanelCard
            id="side-effect-release"
            size="lg"
            title="Review / Release Decision"
            icon="navigation.approvals"
            className="xl:order-7"
            aside={
              <InlineInfo
                title="Review / Release Decision"
                body="This is the generic safety gate for side-effecting capabilities. The user creates a visible dry-run preview first, then records whether the real-world side effect is acceptable. Recording acceptance does not perform live execution."
              />
            }
          >
            {!selectedCapability ? (
              <StateNotice kind="empty" message="Select a side-effecting capability." />
            ) : (
              <div className="space-y-3">
                <div className="grid gap-2 sm:grid-cols-2">
                  <Card size="sm">
                    <HelpLabel
                      label="Capability"
                      title="Dry-run capability"
                      body="Dry-run preview is available for side-effecting candidates. Read-only capabilities use canary execution after promotion."
                    />
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      <StatusBadge value={selectedCapability.status} />
                      <span className={cn(ops.strong, ops.truncate, 'min-w-0')}>
                        {selectedCapability.name}
                      </span>
                      <span className={ops.meta}>{shortId(selectedCapability.id)}</span>
                    </div>
                  </Card>
                  <FactCard
                    help={{
                      label: 'Side-effect level',
                      title: 'Selected side-effect level',
                      body: 'External writes, sends, deletes, financial, and legal effects require dry-run evidence and a user decision before live activation.',
                    }}
                    value={currentVersion?.side_effect_level || 'unknown'}
                  />
                </div>

                {selectedCapabilitySideEffecting && (
                  <Card size="sm">
                    <div className={ops.strong}>Release path</div>
                    <div className={cn(ops.text, op.above1)}>
                      1. Create a visible dry-run preview with zero mutations. 2. Review rollback
                      and verification metadata. 3. Record acceptance or rejection. Live execution
                      remains blocked until a concrete executor and approval policy are added.
                    </div>
                  </Card>
                )}

                {sideEffectPreviewBlockedReason && (
                  <Alert tone="warning" density="compact" role="note">
                    {sideEffectPreviewBlockedReason}
                  </Alert>
                )}

                {selectedCapabilitySideEffecting && (
                  <>
                    <Card size="sm">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className={ops.strong}>Generated-code candidates</div>
                          <div className={cn(ops.meta, op.above1)}>
                            {latestCodeCandidates.length > 0
                              ? `${latestCodeCandidates.length} candidate(s) available from the selected generated-code result.`
                              : 'No candidates are available from the selected generated-code result.'}
                          </div>
                        </div>
                        <Button
                          type="button"
                          variant="neutral"
                          size="sm"
                          disabled={latestCodeCandidates.length === 0}
                          onClick={() => {
                            let base: Record<string, unknown>
                            try {
                              base = recordFromValue(JSON.parse(sideEffectInputText))
                            } catch {
                              base = recordFromValue(JSON.parse(defaultSideEffectInput))
                            }
                            const input = recordFromValue(base.input)
                            const selectedItems = latestCodeCandidates.slice(0, 25)
                            const nextPayload = {
                              ...base,
                              target_refs: selectedItems.map(targetRefFromCandidate),
                              input: {
                                ...input,
                                selected_items: selectedItems,
                              },
                            }
                            setSideEffectInputText(JSON.stringify(nextPayload, null, 2))
                            setSideEffectError(null)
                          }}
                        >
                          Load Code Result Targets
                        </Button>
                      </div>
                    </Card>

                    <Field
                      label={
                        <>
                          Dry-run JSON{' '}
                          <InlineInfo
                            title="Dry-run JSON"
                            body="Describe the proposed real-world effect and target refs. This preview never performs the effect; it records a pending decision for the user."
                          />
                        </>
                      }
                    >
                      <Textarea
                        rows={8}
                        typography="code"
                        size="sm"
                        value={sideEffectInputText}
                        onChange={(event) => setSideEffectInputText(event.target.value)}
                        spellCheck={false}
                      />
                    </Field>

                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        onClick={handleCreateSideEffectPreview}
                        disabled={!!action || Boolean(sideEffectPreviewBlockedReason)}
                        size="sm"
                        leadingIcon="action.run"
                      >
                        {action === 'side-effect-preview' ? 'Creating' : 'Create Review Dry Run'}
                      </Button>
                      <Button
                        variant="neutral"
                        size="sm"
                        onClick={() => setSideEffectInputText(defaultSideEffectInput)}
                      >
                        Reset Input
                      </Button>
                    </div>

                    {sideEffectError && (
                      <Alert tone="danger" density="compact">
                        {sideEffectError}
                      </Alert>
                    )}

                    {sideEffectPreview && (
                      <Card size="sm">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className={ops.strong}>Dry-run preview</div>
                          <StatusBadge
                            value={String(sideEffectPreview.core_result.status || 'created')}
                          />
                        </div>
                        <Alert tone="warning" density="compact" role="note" className="mt-2">
                          This is the CoreEngine safety preview for release. It does not execute the
                          generated capability code or perform the real-world effect. The generated
                          code output is shown in Code Run Result and in the Tests tab.
                        </Alert>
                        <div
                          className={cn(ops.meta, op.above2, 'grid grid-cols-2 gap-x-4 gap-y-1')}
                        >
                          <span>
                            mutation count{' '}
                            {String(
                              (
                                sideEffectPreview.core_result.execution as
                                  | Record<string, unknown>
                                  | undefined
                              )?.mutation_count ?? '0'
                            )}
                          </span>
                          <span>
                            approval{' '}
                            {String(
                              (sideEffectPreview.core_result.action_log_id as string | undefined) ||
                                'none'
                            )}
                          </span>
                        </div>
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <CopyValueButton
                            value={
                              typeof sideEffectPreview.core_result.action_log_id === 'string'
                                ? sideEffectPreview.core_result.action_log_id
                                : null
                            }
                            label="Copy action ID"
                            onCopied={setCopiedValue}
                          />
                          <Button
                            size="sm"
                            onClick={() => handleSideEffectDecision('accept')}
                            disabled={!!action}
                            leadingIcon="status.success"
                          >
                            {action === 'side-effect-accept'
                              ? 'Recording'
                              : 'Record Release Acceptance'}
                          </Button>
                          <Button
                            variant="neutral"
                            size="sm"
                            onClick={() => handleSideEffectDecision('reject')}
                            disabled={!!action}
                            leadingIcon="status.warning"
                          >
                            {action === 'side-effect-reject' ? 'Rejecting' : 'Reject Release'}
                          </Button>
                        </div>
                        <div
                          className={cn(ops.text, op.above3, 'grid grid-cols-2 gap-x-4 gap-y-1')}
                        >
                          <Card size="xs">
                            <HelpLabel
                              label="Evaluator"
                              title="Side-effect evaluator"
                              body="The evaluator checks that the dry-run produced zero mutations, created an approval action, and includes rollback and verification metadata."
                            />
                            <div className="mt-1 flex items-center gap-2">
                              <StatusBadge
                                value={sideEffectPreview.evaluation.passed ? 'passed' : 'failed'}
                              />
                              <span className={ops.meta}>
                                score {formatPercent(sideEffectPreview.evaluation.score)}
                              </span>
                            </div>
                          </Card>
                          <Card size="xs">
                            <HelpLabel
                              label="Decision"
                              title="Recorded release decision"
                              body="Acceptance or rejection is recorded against the pending action. Acceptance here is record-only; it does not run live execution."
                            />
                            <div className={cn(ops.meta, op.above1)}>
                              {sideEffectDecision
                                ? formatJsonPreview(sideEffectDecision)
                                : 'No decision recorded yet.'}
                            </div>
                          </Card>
                        </div>
                        <div className="mt-3">
                          <Disclosure title="Raw dry-run evidence">
                            <CodeBlock label="Raw dry-run evidence" maxHeight="md" wrap>
                              {formatJsonBlock({
                                test: sideEffectPreview.test,
                                evaluation: sideEffectPreview.evaluation,
                                core_result: sideEffectPreview.core_result,
                                decision: sideEffectDecision,
                              })}
                            </CodeBlock>
                          </Disclosure>
                        </div>
                      </Card>
                    )}
                  </>
                )}
              </div>
            )}
          </PanelCard>

          <PanelCard
            size="lg"
            title="Canary Execution"
            icon="action.run"
            className="xl:order-8"
            aside={
              <InlineInfo
                title="Canary Execution"
                body="A canary execution runs an already promoted private read-only capability with JSON input. It is intentionally unavailable for draft, review-required, or side-effecting candidates."
              />
            }
          >
            {!selectedCapability ? (
              <StateNotice kind="empty" message="No capability selected." />
            ) : (
              <div className="space-y-3">
                <div className="grid gap-2 sm:grid-cols-2">
                  <Card size="sm">
                    <HelpLabel
                      label="Capability"
                      title="Canary capability status"
                      body="The selected capability must be active before it can be run as a canary."
                    />
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      <StatusBadge value={selectedCapability.status} />
                      <span className={ops.meta}>{shortId(selectedCapability.id)}</span>
                    </div>
                  </Card>
                  <Card size="sm">
                    <HelpLabel
                      label="Runnable version"
                      title="Promoted canary version"
                      body="Canary execution uses the latest private active read-only version, not a newer unpromoted build candidate."
                    />
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      <StatusBadge value={promotedReadonlyVersion?.status} />
                      <span className={ops.meta}>
                        {promotedReadonlyVersion ? `v${promotedReadonlyVersion.version}` : 'none'}
                      </span>
                    </div>
                  </Card>
                </div>

                {promotedReadonlyVersion &&
                  currentVersion &&
                  promotedReadonlyVersion.id !== currentVersion.id && (
                    <Card size="sm">
                      <p className={ops.text}>
                        Canary will run promoted v{promotedReadonlyVersion.version}. The selected
                        build evidence above is for v{currentVersion.version}, which is still{' '}
                        {currentVersion.status.replace(/_/g, ' ')}.
                      </p>
                    </Card>
                  )}

                {canaryBlockedReason && (
                  <Alert tone="warning" density="compact" role="note">
                    Canary execution is available only after private read-only promotion.{' '}
                    {canaryBlockedReason}
                  </Alert>
                )}

                {canRunReadonlyCanary && (
                  <>
                    <Field
                      label={
                        <>
                          Input JSON{' '}
                          <InlineInfo
                            title="Canary input JSON"
                            body="JSON object passed to the promoted read-only capability. The result is logged as usage evidence."
                          />
                        </>
                      }
                    >
                      <Textarea
                        rows={8}
                        typography="code"
                        size="sm"
                        value={canaryInputText}
                        onChange={(event) => setCanaryInputText(event.target.value)}
                        spellCheck={false}
                      />
                    </Field>

                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        onClick={handleExecuteCanary}
                        disabled={!!action}
                        size="sm"
                        leadingIcon="action.run"
                      >
                        {action === 'execute-canary' ? 'Running' : 'Run Canary'}
                      </Button>
                      <Button
                        variant="neutral"
                        size="sm"
                        onClick={() => setCanaryInputText(defaultCanaryInput)}
                      >
                        Reset Input
                      </Button>
                    </div>

                    {canaryError && (
                      <Alert tone="danger" density="compact">
                        {canaryError}
                      </Alert>
                    )}

                    {canaryResult && (
                      <Card size="sm">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className={ops.strong}>Usage {shortId(canaryResult.usage.id)}</div>
                          <StatusBadge value={canaryResult.result.success ? 'success' : 'failed'} />
                        </div>
                        <div
                          className={cn(ops.meta, op.above2, 'grid grid-cols-2 gap-x-4 gap-y-1')}
                        >
                          <span>latency {canaryResult.result.duration_ms} ms</span>
                          <span>{formatDateTime(canaryResult.usage.created_at)}</span>
                        </div>
                        <div className="mt-3">
                          <CodeBlock label="Canary result" maxHeight="md" wrap>
                            {formatJsonBlock(
                              canaryResult.result.output_json ?? {
                                error: canaryResult.result.error,
                                resource_usage: canaryResult.result.resource_usage,
                              }
                            )}
                          </CodeBlock>
                        </div>
                      </Card>
                    )}
                  </>
                )}
              </div>
            )}
          </PanelCard>

          <PanelCard
            size="lg"
            title="Capability Evidence"
            icon="entity.codeFile"
            className="xl:order-9 xl:col-span-2"
            aside={
              <InlineInfo
                title="Capability Evidence"
                body="Evidence is the detailed audit trail for the selected capability: versions, generated artifacts, tests, evaluators, promotion attempts, and usage records."
              />
            }
          >
            {!selectedCapability ? (
              <StateNotice kind="empty" message="Select a capability to inspect evidence." />
            ) : (
              <div className="space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className={cn(ops.strong, ops.truncate)}>{selectedCapability.name}</div>
                    <div className={cn(ops.meta, ops.truncate, op.above1)}>
                      {selectedCapability.slug}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusBadge value={selectedCapability.status} />
                    <Button
                      variant="neutral"
                      size="sm"
                      onClick={() => setEvidenceRefreshNonce((value) => value + 1)}
                      disabled={evidenceLoading}
                      leadingIcon="action.refresh"
                      loading={evidenceLoading}
                    >
                      Refresh
                    </Button>
                  </div>
                </div>

                {evidenceError && (
                  <Alert tone="danger" density="compact">
                    {evidenceError}
                  </Alert>
                )}

                <Tabs
                  size="sm"
                  value={evidenceTab}
                  onValueChange={(next) => setEvidenceTab(next as EvidenceTab)}
                >
                  <TabsList aria-label="Capability Evidence">
                    {EVIDENCE_TABS.map((tab) => (
                      <TabsTrigger
                        key={tab.id}
                        value={tab.id}
                        title={`Show ${tab.label.toLowerCase()} evidence`}
                      >
                        {tab.label}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                  <TabsContent value={evidenceTab}>
                    {evidenceLoading ? (
                      <LoadingRows label="Capability Evidence" rows={4} />
                    ) : evidenceTab === 'overview' ? (
                      <div className="space-y-4">
                        <div className={ops.text}>
                          {capabilityEvidence.detail?.capability.description ||
                            selectedCapability.description}
                        </div>

                        <div className="grid gap-2 sm:grid-cols-2">
                          <FactCard
                            help={{
                              label: 'Version',
                              title: 'Current version',
                              body: 'The current generated or promoted version of the selected capability.',
                            }}
                            value={<>{currentVersion ? `v${currentVersion.version}` : 'none'}</>}
                            note={currentVersion?.status.replace(/_/g, ' ') || 'no current version'}
                          />
                          <FactCard
                            help={{
                              label: 'Scores',
                              title: 'Capability scores',
                              body: 'Overall and safety scores from the evaluator layer. Safety gates can block promotion even when the overall score is high.',
                            }}
                            value={formatPercent(currentVersion?.score_overall)}
                            note={<>safety {formatPercent(currentVersion?.score_safety)}</>}
                          />
                          <FactCard
                            help={{
                              label: 'Tests',
                              title: 'Capability tests',
                              body: 'Sandbox, unit, side-effect, or regression evidence recorded for this capability version.',
                            }}
                            value={
                              <>
                                {passedTests} passed / {failedTests} failed
                              </>
                            }
                            note={<>{capabilityEvidence.tests.length} total cases</>}
                          />
                          <FactCard
                            help={{
                              label: 'Evaluations',
                              title: 'Capability evaluations',
                              body: 'Structured evaluators such as schema, static code, sandbox, safety, task success, and promotion readiness.',
                            }}
                            value={
                              <>
                                {passedEvaluations} passed / {failedEvaluations} failed
                              </>
                            }
                            note={
                              <>
                                usage{' '}
                                {formatCount(capabilityEvidence.detail?.usage_summary.usage_count)}
                              </>
                            }
                          />
                        </div>

                        <Card size="sm">
                          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <HelpLabel
                                label="Code Run Result"
                                title="Generated code run result"
                                body="This is the latest non-side-effect capability test output. It is the place to inspect what the generated code returned. The side-effect dry-run is a separate safety preview and does not execute the real-world effect."
                              />
                              <div className={cn(ops.strong, op.above1)}>
                                Latest generated-code execution
                              </div>
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              {latestCodeRunTest && (
                                <StatusBadge
                                  value={latestCodeRunTest.passed ? 'passed' : 'failed'}
                                />
                              )}
                              <Button
                                type="button"
                                variant="neutral"
                                size="sm"
                                onClick={() => setEvidenceTab('tests')}
                              >
                                Open Tests
                              </Button>
                            </div>
                          </div>
                          {latestCodeRunTest ? (
                            <div className="space-y-2">
                              <div
                                className={cn(
                                  ops.meta,
                                  'grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4'
                                )}
                              >
                                <span>{evidenceKindLabel(latestCodeRunTest)}</span>
                                <span>score {formatPercent(latestCodeRunTest.score)}</span>
                                <span>duration {latestCodeRunTest.duration_ms ?? 'n/a'} ms</span>
                                <span>{formatDateTime(latestCodeRunTest.created_at)}</span>
                              </div>
                              {latestRealDataExecutionTest &&
                                !latestRealDataExecutionTest.passed && (
                                  <Alert tone="danger" density="compact">
                                    Real-data execution failed. The visible output below is the
                                    failing real tenant-data run, not the representative fixture.
                                  </Alert>
                                )}
                              {selectedRunRepresentativeOnly && (
                                <Alert tone="warning" density="compact" role="note">
                                  Only representative fixture evidence is recorded. Rebuild or rerun
                                  with tenant data before treating this result as real.
                                </Alert>
                              )}
                              {latestCodeRunTest.error && (
                                <Alert tone="danger" density="compact">
                                  {latestCodeRunTest.error}
                                </Alert>
                              )}
                              <CodeBlock
                                label="Latest generated-code execution"
                                maxHeight="md"
                                wrap
                              >
                                {formatJsonBlock(testActualOutput(latestCodeRunTest))}
                              </CodeBlock>
                              <Disclosure title="Input, expected output, and logs">
                                <CodeBlock
                                  label="Input, expected output, and logs"
                                  maxHeight="md"
                                  wrap
                                >
                                  {formatJsonBlock({
                                    test_input: latestCodeRunTest.test_input,
                                    expected_output: latestCodeRunTest.expected_output,
                                    logs_ref: latestCodeRunTest.logs_ref,
                                  })}
                                </CodeBlock>
                              </Disclosure>
                            </div>
                          ) : (
                            <Alert tone="warning" density="compact" role="note">
                              No generated-code execution test is recorded for this selected
                              capability yet. The dry-run preview below only proves the release gate
                              can create a zero-mutation approval preview.
                            </Alert>
                          )}
                        </Card>

                        <Card size="sm">
                          <div className="mb-2 flex items-center justify-between gap-2">
                            <div className={ops.strong}>Latest Artifact</div>
                            {latestArtifact && <StatusBadge value={latestArtifact.artifact_type} />}
                          </div>
                          {latestArtifact ? (
                            <div className={cn(ops.text, 'space-y-2')}>
                              <div className="grid gap-2 sm:grid-cols-2">
                                <div>
                                  <HelpLabel
                                    label="Runtime"
                                    title="Artifact runtime"
                                    body="The sandbox or tool runtime used for this generated artifact."
                                  />
                                  <div className={ops.strong}>
                                    {latestArtifact.runtime || 'n/a'}
                                  </div>
                                </div>
                                <div>
                                  <HelpLabel
                                    label="Entrypoint"
                                    title="Artifact entrypoint"
                                    body="The file or function entrypoint used when the artifact is validated or executed."
                                  />
                                  <div className={ops.strong}>
                                    {latestArtifact.entrypoint || 'n/a'}
                                  </div>
                                </div>
                              </div>
                              <div>
                                <HelpLabel
                                  label="Content Hash"
                                  title="Content hash"
                                  body="Stable hash of the generated artifact content. It helps verify which exact artifact was evaluated."
                                />
                                <code className={cn(ops.meta, ops.mono, 'break-all')}>
                                  {latestArtifact.content_hash}
                                </code>
                              </div>
                              <div>
                                <HelpLabel
                                  label="Static Analysis"
                                  title="Static analysis"
                                  body="Safety scan of the generated artifact before it can be promoted or executed."
                                />
                                <code className={cn(ops.meta, ops.mono)}>
                                  {formatJsonPreview(latestArtifact.static_analysis_result)}
                                </code>
                              </div>
                            </div>
                          ) : (
                            <StateNotice kind="empty" message="No artifact metadata recorded." />
                          )}
                        </Card>
                      </div>
                    ) : evidenceTab === 'versions' ? (
                      capabilityEvidence.versions.length === 0 ? (
                        <StateNotice kind="empty" message="No versions recorded." />
                      ) : (
                        <div className={op.tableFrame}>
                          <Table density="compact">
                            <TableHeader>
                              <TableRow>
                                <TableHead className="whitespace-nowrap">Version</TableHead>
                                <TableHead className="whitespace-nowrap">Status</TableHead>
                                <TableHead className="whitespace-nowrap">Risk</TableHead>
                                <TableHead className="whitespace-nowrap">Score</TableHead>
                                <TableHead className="whitespace-nowrap">Updated</TableHead>
                              </TableRow>
                            </TableHeader>
                            <TableBody
                              emptyColumnCount={5}
                              emptyState={{
                                state: 'empty',
                                title: 'No rows recorded.',
                                description: null,
                              }}
                            >
                              {capabilityEvidence.versions.map((version) => (
                                <TableRow key={version.id}>
                                  <TableCell className="whitespace-nowrap">
                                    <span className={ops.strong}>v{version.version}</span>
                                  </TableCell>
                                  <TableCell className={op.badgeCell}>
                                    <StatusBadge value={version.status} />
                                  </TableCell>
                                  <TableCell className="whitespace-nowrap">
                                    {version.risk_level} / {version.side_effect_level}
                                  </TableCell>
                                  <TableCell className="whitespace-nowrap">
                                    {formatPercent(version.score_overall)}
                                  </TableCell>
                                  <TableCell className="whitespace-nowrap">
                                    {formatDateTime(version.updated_at)}
                                  </TableCell>
                                </TableRow>
                              ))}
                            </TableBody>
                          </Table>
                        </div>
                      )
                    ) : evidenceTab === 'tests' ? (
                      capabilityEvidence.tests.length === 0 ? (
                        <StateNotice kind="empty" message="No test results recorded." />
                      ) : (
                        <div className="space-y-5">
                          <div className="space-y-2">
                            <div className="flex items-center justify-between gap-2">
                              <HelpLabel
                                label="Code Executions"
                                title="Generated code executions"
                                body="These tests run the generated artifact against representative input. This is where you inspect the actual result produced by the capability code."
                              />
                              <StatusBadge value={`${generatedCodeTests.length} recorded`} />
                            </div>
                            {generatedCodeTests.length === 0 ? (
                              <Alert tone="warning" density="compact" role="note">
                                No generated-code execution is recorded for this capability version.
                              </Alert>
                            ) : (
                              generatedCodeTests.map((test) => (
                                <CapabilityTestCard key={test.id} test={test} />
                              ))
                            )}
                          </div>

                          <div className="space-y-2">
                            <div className="flex items-center justify-between gap-2">
                              <HelpLabel
                                label="Safety Previews"
                                title="CoreEngine side-effect safety previews"
                                body="These tests create zero-mutation CoreEngine previews for side-effecting actions. They prove the approval gate and proposed effect are visible; they are not the generated read-only code result."
                              />
                              <StatusBadge value={`${safetyPreviewTests.length} recorded`} />
                            </div>
                            {safetyPreviewTests.length === 0 ? (
                              <Card size="sm">
                                <p className={ops.text}>No side-effect safety previews recorded.</p>
                              </Card>
                            ) : (
                              safetyPreviewTests.map((test) => (
                                <CapabilityTestCard
                                  key={test.id}
                                  test={test}
                                  detailLabel="Safety preview, input, and approval evidence"
                                />
                              ))
                            )}
                          </div>
                        </div>
                      )
                    ) : evidenceTab === 'evaluations' ? (
                      capabilityEvidence.evaluations.length === 0 ? (
                        <StateNotice kind="empty" message="No evaluations recorded." />
                      ) : (
                        <div className="space-y-2">
                          {capabilityEvidence.evaluations.map((evaluation) => (
                            <Card size="sm" key={evaluation.id}>
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className={ops.strong}>
                                  {evaluation.evaluator_type.replace(/_/g, ' ')}
                                </div>
                                <StatusBadge value={evaluation.passed ? 'passed' : 'failed'} />
                              </div>
                              <div
                                className={cn(
                                  ops.meta,
                                  op.above2,
                                  'grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3'
                                )}
                              >
                                <span>score {formatPercent(evaluation.score)}</span>
                                <span>
                                  recommendation{' '}
                                  {(evaluation.promotion_recommendation || 'none').replace(
                                    /_/g,
                                    ' '
                                  )}
                                </span>
                                <span>{formatDateTime(evaluation.created_at)}</span>
                              </div>
                              <div className={cn(ops.meta, op.above2)}>
                                {formatJsonPreview(evaluation.issues)}
                              </div>
                            </Card>
                          ))}
                        </div>
                      )
                    ) : evidenceTab === 'promotions' ? (
                      capabilityEvidence.promotions.length === 0 ? (
                        <StateNotice kind="empty" message="No promotion history recorded." />
                      ) : (
                        <div className="space-y-2">
                          {capabilityEvidence.promotions.map((promotion) => (
                            <Card size="sm" key={promotion.id}>
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className={ops.strong}>
                                  {promotion.from_level.replace(/_/g, ' ')} to{' '}
                                  {promotion.to_level.replace(/_/g, ' ')}
                                </div>
                                <StatusBadge value={promotion.status} />
                              </div>
                              <div className={cn(ops.text, op.above2)}>
                                {promotion.promotion_reason}
                              </div>
                              <div
                                className={cn(
                                  ops.meta,
                                  op.above2,
                                  'grid grid-cols-2 gap-x-4 gap-y-1'
                                )}
                              >
                                <span>created {formatDateTime(promotion.created_at)}</span>
                                <span>approved {formatDateTime(promotion.approved_at)}</span>
                              </div>
                            </Card>
                          ))}
                        </div>
                      )
                    ) : capabilityEvidence.usages.length === 0 ? (
                      <StateNotice kind="empty" message="No usage records captured yet." />
                    ) : (
                      <div className="space-y-2">
                        {capabilityEvidence.usages.map((usage) => (
                          <Card size="sm" key={usage.id}>
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className={ops.strong}>
                                {shortId(usage.agent_run_id || usage.id)}
                              </div>
                              <StatusBadge value={usage.success ? 'success' : 'failed'} />
                            </div>
                            <div
                              className={cn(
                                ops.meta,
                                op.above2,
                                'grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3'
                              )}
                            >
                              <span>score {formatPercent(usage.evaluator_score)}</span>
                              <span>latency {usage.latency_ms ?? 'n/a'} ms</span>
                              <span>{formatDateTime(usage.created_at)}</span>
                            </div>
                            {usage.error && (
                              <div className={cn(ops.text, ops.danger, op.above2)}>
                                {usage.error}
                              </div>
                            )}
                          </Card>
                        ))}
                      </div>
                    )}
                  </TabsContent>
                </Tabs>
              </div>
            )}
          </PanelCard>
        </div>
      </div>
    </OperationsPage>
  )
}
