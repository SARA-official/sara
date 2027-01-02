import { withChatSender } from './chat/ChatSenderParams'
import { findPinnedResearchEmailMessage } from '../db/repositories/emailMessage'
import { findAppliedFinishNowReceipt } from '../db/repositories/agentSessionEvents'
import * as agentSessionRepository from '../db/repositories/agentSession'
import crypto from 'crypto'
import { STATUS_TRANSLATION_KEY } from '@sara/contracts'
import { evidenceResearchHandoffSemanticFields, runFailedSemanticFields } from './chat/chatSemanticMessages'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { getWorkPlannerQueue } from '../queues'
import type { EvidenceSource } from './evidence-research/evidenceSource'
import { evidenceReportService, type EvidenceReportFormat } from './EvidenceReportService'
import {
  mailAttachmentAssetAccessPredicate,
  preparedObjectMailboxAccessPredicate,
  preparedObjectMailboxOwner,
} from './prepared-metadata/PreparedObjectReadService'
import { ToolBrokerRunService } from '../toolbroker/ToolBrokerRunService'
import {
  EvidenceResearchStore,
  EVIDENCE_RESEARCH_COVERAGE_SUMMARY_SCHEMA,
  evidenceResearchScopeRevision,
  evidenceResearchProgressDisplay as workPlannerInterimProgressDisplay,
} from '../workplanner/EvidenceResearchStore'
import {
  mergeWorkPlannerBarrierDependencies,
  workPlannerInputNodeBindings,
  WorkPlannerService,
} from '../workplanner/WorkPlannerService'
import {
  EVIDENCE_RESEARCH_PLAN_VERSION,
  evidenceResearchRequestFingerprint,
  normalizeEvidenceResearchPlanRequest,
  type EvidenceResearchCoverageGoal,
  type EvidenceResearchNormalizedRequest,
} from '../workplanner/EvidenceResearchPlanBuilder'
import { WorkPlannerQueueOutboxService } from '../workplanner/WorkPlannerQueueOutboxService'
import { WorkPlannerChatHandoffService } from '../workplanner/WorkPlannerChatHandoffService'
import {
  ADDRESSED_COMMAND_PENDING_EVENT_TYPE,
  ADDRESSED_COMMAND_PAYLOAD_SCHEMA,
  type AddressedCommandReceipt,
  AddressedCommandAtomicApplyError,
  applyAddressedCommandInTransaction,
} from '../ai-employees/canonical/runtime/CommandInbox'
import { assetService } from './AssetService'
import { resolveEvidenceSources } from '../workplanner/EvidenceSourceResolution'
import {
  EvidenceReopenError,
  reopenEvidence,
  type EvidenceReopenDescriptor,
} from '../workplanner/EvidenceReopen'
import { EmailRetrievalGatewayService } from './retrieval/EmailRetrievalGatewayService'

export type EvidenceResearchRunMode = 'quick' | 'standard' | 'deep' | 'exhaustive'
export type EvidenceResearchRunStatus =
  | 'queued'
  | 'running'
  | 'waiting_for_user'
  | 'completed'
  | 'completed_with_warnings'
  | 'failed'
  | 'cancelled'

const TERMINAL_STATUSES = new Set<EvidenceResearchRunStatus>([
  'completed',
  'completed_with_warnings',
  'failed',
  'cancelled',
])

export function evidenceResearchProgressDisplay(input: {
  progressKey: string | null | undefined
  progressLabel: string | null | undefined
  status?: string | null
}): { progress_label_key: string; progress_label_params: Record<string, unknown> } {
  const statusKey =
    input.status === 'completed_with_warnings'
      ? 'completed_with_warnings'
      : input.status === 'completed'
        ? 'completed'
        : input.status === 'cancelled'
          ? 'cancelled'
          : input.status === 'failed'
            ? 'failed'
            : input.status === 'waiting_for_user'
              ? 'needs_input'
              : input.status === 'queued' || input.progressKey === 'queued'
                ? 'queued'
                : input.status === 'running' || input.progressKey === 'running'
                  ? 'running'
                  : null
  if (statusKey) {
    return {
      progress_label_key: STATUS_TRANSLATION_KEY[statusKey],
      progress_label_params: {},
    }
  }
  if (input.progressKey === 'workplanner.final_pack') {
    return {
      progress_label_key: 'chat.research.progress.resultReady',
      progress_label_params: {},
    }
  }
  if (input.progressKey?.startsWith('workplanner.')) {
    return {
      progress_label_key: 'chat.research.progress.workPlannerStatus',
      progress_label_params: { status: input.progressKey.slice('workplanner.'.length) },
    }
  }
  return {
    progress_label_key: 'chat.research.progress.detail',
    progress_label_params: { progressKey: input.progressKey ?? 'unknown' },
  }
}

export function withEvidenceResearchRunDisplay<
  Row extends {
    progress_key?: string | null
    progress_label?: string | null
    status?: string | null
    interim_result_json?: unknown
    coverage_json?: unknown
  },
>(row: Row): Row & ReturnType<typeof evidenceResearchProgressDisplay> {
  const interim = record(row.interim_result_json)
  const counts = record(interim.counts)
  const coverage = record(row.coverage_json)
  const completed = record(coverage.completed)
  const pending = record(coverage.pending)
  const blocked = record(coverage.blocked)
  const display =
    row.progress_key === 'workplanner' && Object.keys(counts).length > 0
      ? workPlannerInterimProgressDisplay({
          coverageStatus:
            typeof interim.coverage_status === 'string' ? interim.coverage_status : 'in_progress',
          counts: {
            candidates: Number(counts.candidates ?? 0),
            findings: Number(counts.findings ?? 0),
            source_counts: Object.fromEntries(
              Object.entries(record(counts.source_counts)).map(([key, value]) => [
                key,
                Number(value ?? 0),
              ])
            ),
          },
          coverage: {
            completed: { count: Number(completed.count ?? 0) },
            pending: { count: Number(pending.count ?? 0) },
            blocked: { count: Number(blocked.count ?? 0) },
          },
        })
      : evidenceResearchProgressDisplay({
          progressKey: row.progress_key,
          progressLabel: row.progress_label,
          status: row.status,
        })
  Object.defineProperties(row, {
    progress_label_key: {
      configurable: true,
      enumerable: true,
      value: display.progress_label_key,
    },
    progress_label_params: {
      configurable: true,
      enumerable: true,
      value: display.progress_label_params,
    },
  })
  return row as Row & ReturnType<typeof evidenceResearchProgressDisplay>
}

export function evidenceResearchEventDisplay(
  progressKey: string | null | undefined,
  label: string,
  publicWorkplannerEvent = false
) {
  if (publicWorkplannerEvent && progressKey?.startsWith('workplanner.')) {
    const labels: Record<string, string> = {
      'workplanner.plan.created': 'Die Quellenrecherche ist vorgemerkt.',
      'workplanner.node.started': 'Ein Rechercheschritt wird bearbeitet.',
      'workplanner.node.completed': 'Ein Rechercheschritt ist abgeschlossen.',
      'workplanner.node.children_expanded': 'Weitere Quellenschritte wurden eingeplant.',
      'workplanner.node.waiting_for_background': 'Ein Rechercheschritt wartet auf die Quellenaufbereitung.',
      'workplanner.node.retry_scheduled': 'Ein fehlgeschlagener Rechercheschritt wird erneut versucht.',
      'workplanner.node.failed': 'Ein Rechercheschritt ist fehlgeschlagen; vorhandene Ergebnisse bleiben erhalten.',
      'workplanner.node.skipped_dependency_failed': 'Ein Rechercheschritt konnte wegen fehlender Vorarbeit nicht ausgeführt werden.',
      'workplanner.run.failed': 'Die Recherche ist nicht vollständig abgeschlossen; der verfügbare Stand wird als Teilbericht aufbereitet.',
      'workplanner.run.completed': 'Die Quellenrecherche ist abgeschlossen.',
      'workplanner.run.partial': 'Die Quellenrecherche ist mit ausgewiesenen Lücken abgeschlossen.',
      'workplanner.run.cancelled': 'Die Quellenrecherche wurde abgebrochen.',
      'workplanner.run.timed_out': 'Die Bearbeitungsfrist ist abgelaufen; vorhandene Ergebnisse bleiben erhalten.',
    }
    const readable = label !== progressKey.replaceAll('.', ' ') ? label
      : labels[progressKey] ?? 'Der Zwischenstand der Quellenrecherche wurde aktualisiert.'
    return { label: readable, label_key: 'chat.research.progress.detail', label_params: { progressKey: readable } }
  }
  const display = evidenceResearchProgressDisplay({ progressKey, progressLabel: label })
  return {
    label_key: display.progress_label_key,
    label_params: display.progress_label_params,
  }
}

export function evidenceResearchEventPersistencePayload<Payload extends Record<string, unknown>>(
  payload: Payload
): Payload {
  return payload
}

type EvidenceResearchRunRow = Database['evidence_research_run']
type EvidenceResearchEventRow = Database['evidence_research_event']

export interface ProcessEvidenceResearchRunInput {
  tenantId: string
  userId?: string | null
  runId: string
}

export interface EnsureWorkPlannerEvidenceResearchProjectionInput {
  tenantId: string
  userId?: string | null
  threadId: string
  sourceMessageId: string
  chatTurnId: string
  question: string
  mode: EvidenceResearchRunMode
  coverageGoal: EvidenceResearchCoverageGoal
  toolBrokerRunId: string
  idempotencyKey: string
  normalizedInput: Record<string, unknown>
  requestFingerprint: string
}

function normalizeQuestion(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

const EVIDENCE_RESEARCH_AMEND_PATCH_KEYS = new Set([
  'question',
  'user_language',
  'intent',
  'order_by',
  'entities',
  'source_account_ids',
  'account_emails',
  'must_all_terms',
  'should_any_terms',
  'exclude_terms',
  'selected_candidate_refs',
  'selected_message_ids',
  'date_range',
  'direction',
  'include_document_text',
  'queue_extraction_if_missing',
])

const EVIDENCE_RESEARCH_AMEND_STRING_ARRAY_KEYS = [
  'source_account_ids',
  'account_emails',
  'must_all_terms',
  'should_any_terms',
  'exclude_terms',
  'selected_candidate_refs',
  'selected_message_ids',
] as const

function assertEvidenceResearchAmendPatchShape(patch: Record<string, unknown>): void {
  const invalid = () => {
    throw new Error('EVIDENCE_RESEARCH_AMEND_SCOPE_INVALID')
  }
  if (
    Object.hasOwn(patch, 'direction') &&
    !['inbound', 'outbound', 'all'].includes(String(patch.direction))
  ) {
    invalid()
  }
  for (const key of ['include_document_text', 'queue_extraction_if_missing'] as const) {
    if (Object.hasOwn(patch, key) && typeof patch[key] !== 'boolean') invalid()
  }
  for (const key of EVIDENCE_RESEARCH_AMEND_STRING_ARRAY_KEYS) {
    if (
      Object.hasOwn(patch, key) &&
      (!Array.isArray(patch[key]) || patch[key].some((value) => typeof value !== 'string'))
    ) {
      invalid()
    }
  }
  if (Object.hasOwn(patch, 'date_range')) {
    const dateRange = patch.date_range
    if (!dateRange || typeof dateRange !== 'object' || Array.isArray(dateRange)) invalid()
    const range = dateRange as Record<string, unknown>
    if (Object.keys(range).some((key) => key !== 'from' && key !== 'to')) invalid()
    for (const bound of ['from', 'to'] as const) {
      if (
        Object.hasOwn(range, bound) &&
        (typeof range[bound] !== 'string' || !Number.isFinite(Date.parse(range[bound])))
      ) {
        invalid()
      }
    }
    const from = typeof range.from === 'string' ? Date.parse(range.from) : null
    const to = typeof range.to === 'string' ? Date.parse(range.to) : null
    if (from !== null && to !== null && from > to) invalid()
  }
}

function canonicalResearchRequest(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalResearchRequest).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, nested]) => nested !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => `${JSON.stringify(key)}:${canonicalResearchRequest(nested)}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function isSubsetOfStrings(candidate: readonly string[], ceiling: readonly string[]): boolean {
  return candidate.every((value) => ceiling.includes(value))
}

function isDateRangeNoBroader(
  ceiling: EvidenceResearchNormalizedRequest['date_range'],
  candidate: EvidenceResearchNormalizedRequest['date_range']
): boolean {
  if (!ceiling) return true
  if (!candidate) return false
  const from = (value: string | undefined) => (value === undefined ? null : Date.parse(value))
  const ceilingFrom = from(ceiling.from)
  const candidateFrom = from(candidate.from)
  const ceilingTo = from(ceiling.to)
  const candidateTo = from(candidate.to)
  if (
    (ceilingFrom !== null && !Number.isFinite(ceilingFrom)) ||
    (candidateFrom !== null && !Number.isFinite(candidateFrom)) ||
    (ceilingTo !== null && !Number.isFinite(ceilingTo)) ||
    (candidateTo !== null && !Number.isFinite(candidateTo))
  ) {
    return false
  }
  if (ceilingFrom !== null && (candidateFrom === null || candidateFrom < ceilingFrom)) return false
  if (ceilingTo !== null && (candidateTo === null || candidateTo > ceilingTo)) return false
  return !(candidateFrom !== null && candidateTo !== null && candidateFrom > candidateTo)
}

function isResearchRequestNarrowerOrEqual(
  ceiling: EvidenceResearchNormalizedRequest,
  candidate: EvidenceResearchNormalizedRequest
): boolean {
  const immutableKeys = [
    'question',
    'user_language',
    'intent',
    'order_by',
    'entities',
    'account_emails',
    'should_any_terms',
  ] as const
  if (
    immutableKeys.some(
      (key) => canonicalResearchRequest(ceiling[key]) !== canonicalResearchRequest(candidate[key])
    )
  ) {
    return false
  }
  if (
    (ceiling.source_account_ids?.length &&
      (!candidate.source_account_ids?.length ||
        !isSubsetOfStrings(candidate.source_account_ids, ceiling.source_account_ids))) ||
    (ceiling.selected_message_ids?.length &&
      (!candidate.selected_message_ids?.length ||
        !isSubsetOfStrings(candidate.selected_message_ids, ceiling.selected_message_ids))) ||
    !isSubsetOfStrings(ceiling.must_all_terms ?? [], candidate.must_all_terms ?? []) ||
    !isSubsetOfStrings(ceiling.exclude_terms ?? [], candidate.exclude_terms ?? []) ||
    !isDateRangeNoBroader(ceiling.date_range, candidate.date_range)
  ) {
    return false
  }
  if (ceiling.direction !== 'all' && candidate.direction !== ceiling.direction) return false
  if (ceiling.include_document_text === false && candidate.include_document_text !== false) {
    return false
  }
  if (
    ceiling.queue_extraction_if_missing === false &&
    candidate.queue_extraction_if_missing !== false
  ) {
    return false
  }
  return true
}

export function applyEvidenceResearchScopePatch(input: {
  original: EvidenceResearchNormalizedRequest
  current: EvidenceResearchNormalizedRequest
  patch: Record<string, unknown>
}): EvidenceResearchNormalizedRequest {
  if (Object.keys(input.patch).some((key) => !EVIDENCE_RESEARCH_AMEND_PATCH_KEYS.has(key))) {
    throw new Error('EVIDENCE_RESEARCH_AMEND_SCOPE_REQUIRES_NEW_REQUEST')
  }
  assertEvidenceResearchAmendPatchShape(input.patch)
  let original: EvidenceResearchNormalizedRequest
  let current: EvidenceResearchNormalizedRequest
  let candidate: EvidenceResearchNormalizedRequest
  try {
    original = normalizeEvidenceResearchPlanRequest(input.original)
    current = normalizeEvidenceResearchPlanRequest(input.current)
    const merged: Record<string, unknown> = { ...current, ...input.patch }
    if (Object.hasOwn(input.patch, 'date_range')) {
      const dateRangePatch = input.patch.date_range
      if (!dateRangePatch || typeof dateRangePatch !== 'object' || Array.isArray(dateRangePatch)) {
        throw new Error('invalid date range')
      }
      const patch = dateRangePatch as Record<string, unknown>
      if (Object.keys(patch).some((key) => key !== 'from' && key !== 'to')) {
        throw new Error('invalid date range')
      }
      merged.date_range = { ...current.date_range, ...patch }
    }
    if (
      Object.hasOwn(input.patch, 'selected_message_ids') ||
      Object.hasOwn(input.patch, 'selected_candidate_refs')
    ) {
      merged.selected_message_ids = input.patch.selected_message_ids ?? []
      merged.selected_candidate_refs = input.patch.selected_candidate_refs ?? []
    }
    candidate = normalizeEvidenceResearchPlanRequest(
      merged as unknown as EvidenceResearchNormalizedRequest
    )
  } catch {
    throw new Error('EVIDENCE_RESEARCH_AMEND_SCOPE_REQUIRES_NEW_REQUEST')
  }
  if (
    !isResearchRequestNarrowerOrEqual(original, current) ||
    !isResearchRequestNarrowerOrEqual(current, candidate)
  ) {
    throw new Error('EVIDENCE_RESEARCH_AMEND_SCOPE_REQUIRES_NEW_REQUEST')
  }
  if (canonicalResearchRequest(current) === canonicalResearchRequest(candidate)) {
    throw new Error('EVIDENCE_RESEARCH_AMEND_SCOPE_UNCHANGED')
  }
  return candidate
}

export function resolveEvidenceResearchOriginalCeiling(input: {
  plannerPlan: unknown
  runId: string
  mode: EvidenceResearchRunMode
  projectionCreationFingerprint: unknown
  brokerCreationFingerprint: unknown
}): EvidenceResearchNormalizedRequest {
  const plan = record(input.plannerPlan)
  const nodes = Array.isArray(plan.nodes) ? plan.nodes.map(record) : []
  const normalization = nodes.find((node) => node.node_key === 'request_normalization')
  const nodeInput = record(normalization?.input)
  const coverageGoal = nodeInput.coverage_goal
  if (
    nodeInput.operation !== 'evidence_research.request_normalization' ||
    nodeInput.research_run_id !== input.runId ||
    !['targeted', 'sufficient', 'exhaustive'].includes(String(coverageGoal)) ||
    typeof input.projectionCreationFingerprint !== 'string' ||
    typeof input.brokerCreationFingerprint !== 'string'
  ) {
    throw new Error('EVIDENCE_RESEARCH_AMEND_ORIGINAL_CEILING_UNVERIFIED')
  }
  let request: EvidenceResearchNormalizedRequest
  try {
    request = normalizeEvidenceResearchPlanRequest(
      record(nodeInput.request) as unknown as EvidenceResearchNormalizedRequest
    )
  } catch {
    throw new Error('EVIDENCE_RESEARCH_AMEND_ORIGINAL_CEILING_UNVERIFIED')
  }
  const planFingerprint = evidenceResearchRequestFingerprint({
    request,
    mode: input.mode,
    coverageGoal: coverageGoal as EvidenceResearchCoverageGoal,
    planVersion: EVIDENCE_RESEARCH_PLAN_VERSION,
  })
  if (
    planFingerprint !== input.projectionCreationFingerprint ||
    planFingerprint !== input.brokerCreationFingerprint
  ) {
    throw new Error('EVIDENCE_RESEARCH_AMEND_ORIGINAL_CEILING_MISMATCH')
  }
  return request
}

export function evidenceResearchScopeFingerprint(
  revision: number,
  request: EvidenceResearchNormalizedRequest
) {
  return crypto
    .createHash('sha256')
    .update(canonicalResearchRequest({ revision, request }))
    .digest('hex')
}

function truncate(value: string, maxLength: number): string {
  const trimmed = value.trim()
  if (trimmed.length <= maxLength) return trimmed
  return `${trimmed.slice(0, Math.max(0, maxLength - 1)).trimEnd()}...`
}

function deterministicHandoffMessageId(runId: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(`sara:evidence-research:handoff-message:${runId}`)
    .digest('hex')
    .split('')
  digest[12] = '4'
  digest[16] = ((Number.parseInt(digest[16]!, 16) & 0x3) | 0x8).toString(16)
  const hex = digest.join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value ?? null)}::jsonb`
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function persistedFinishNowReceipt(
  row: { id: string; event_payload: unknown } | undefined,
  runId: string
): AddressedCommandReceipt | null {
  if (!row) return null
  const payload = record(row.event_payload)
  const command = record(payload.command)
  const expectedVersion = payload.expected_version
  const acceptedVersion = payload.accepted_version
  const receivedAt = payload.received_at
  const requestKey = payload.request_key
  const payloadHash = payload.payload_hash
  if (
    payload.schema !== ADDRESSED_COMMAND_PAYLOAD_SCHEMA ||
    payload.command_id !== row.id ||
    payload.target_operation_id !== runId ||
    payload.kind !== 'finish_now' ||
    payload.state !== 'applied' ||
    command.kind !== 'finish_now' ||
    Object.keys(command).length !== 1 ||
    typeof requestKey !== 'string' ||
    !requestKey.startsWith(`evidence-research-finish-now:${runId}:`) ||
    typeof payloadHash !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(payloadHash) ||
    !Number.isSafeInteger(expectedVersion) ||
    (expectedVersion as number) < 0 ||
    !Number.isSafeInteger(acceptedVersion) ||
    acceptedVersion !== (expectedVersion as number) + 1 ||
    typeof payload.issued_by !== 'string' ||
    !payload.issued_by.trim() ||
    typeof receivedAt !== 'string' ||
    !Number.isFinite(Date.parse(receivedAt))
  ) {
    return null
  }
  return {
    commandId: row.id,
    operationId: runId,
    requestKey,
    payloadHash,
    expectedVersion: expectedVersion as number,
    acceptedVersion: acceptedVersion as number,
    kind: 'finish_now',
    state: 'applied',
    receivedAt: new Date(receivedAt),
  }
}

function normalizeSources(value: unknown): EvidenceSource[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is EvidenceSource => {
    if (!item || typeof item !== 'object') return false
    const record = item as Record<string, unknown>
    return typeof record.title === 'string' && typeof record.entity_id === 'string'
  })
}

export function normalizeEvidenceExportSources(value: unknown): EvidenceSource[] {
  return normalizeSources(value).filter(
    (source) => source.kind !== 'report' && source.purpose !== 'result'
  )
}

/**
 * Re-exported from the one emitter table (`services/chat/chatSemanticMessages.ts`), so this
 * service's callers and tests keep their import path while the key and its params have a single
 * definition.
 */
export { evidenceResearchHandoffSemanticFields }

function buildFailureContent(input: { question: string; message: string }): string {
  return [
    'The evidence research could not be completed.',
    '',
    `Request: ${truncate(input.question, 180)}`,
    '',
    `Error: ${input.message}`,
    '',
    'You can retry later or narrow the request by date range, participants, or document type.',
  ].join('\n')
}

export class EvidenceResearchRunService {
  private readonly planner: WorkPlannerService
  private readonly brokerRuns: ToolBrokerRunService
  private readonly workPlannerStore: EvidenceResearchStore
  private readonly workPlannerHandoff: WorkPlannerChatHandoffService

  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    planner?: WorkPlannerService,
    brokerRuns?: ToolBrokerRunService,
    workPlannerStore?: EvidenceResearchStore,
    workPlannerHandoff?: WorkPlannerChatHandoffService
  ) {
    this.planner = planner ?? new WorkPlannerService(db)
    this.brokerRuns = brokerRuns ?? new ToolBrokerRunService(db as any)
    this.workPlannerStore = workPlannerStore ?? new EvidenceResearchStore(db)
    this.workPlannerHandoff =
      workPlannerHandoff ??
      new WorkPlannerChatHandoffService(db as any, this.planner, this.brokerRuns)
  }

  /** Reopen a persisted source revision without launching a new research query. */
  async reopenPersistedEvidence(input: {
    tenantId: string
    actorId: string
    runId: string
    refId: string
    revision: string
    expectedPin?: { contentHash: string; sourceScope: string }
    now?: number
  }) {
    const run = await (this.db as any)
      .selectFrom('evidence_research_run')
      .select(['user_id'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .executeTakeFirst()
    const mailboxOwnerUserId = preparedObjectMailboxOwner(input.actorId)
    const authorized = Boolean(
      run?.user_id && mailboxOwnerUserId && String(run.user_id).toLowerCase() === mailboxOwnerUserId
    )
    if (!authorized) {
      return {
        ...(await reopenEvidence(
          {
            authorize: async () => false,
            descriptor: async () => null,
            readBacking: async () => null,
          },
          {
            tenantId: input.tenantId,
            actorId: input.actorId,
            refId: input.refId,
            revision: input.revision,
            now: input.now ?? Date.now(),
          }
        )),
        backing: 'stored' as const,
      }
    }
    const sourceRow = await (this.db as any)
      .selectFrom('evidence_research_run')
      .select('sources_json')
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .executeTakeFirst()
    const sources = Array.isArray(sourceRow?.sources_json) ? sourceRow.sources_json : []
    const source = sources.find((candidate: any) => candidate?.ref === input.refId)
    const descriptor: EvidenceReopenDescriptor | null = source
      ? {
          id: input.refId,
          tenantId: input.tenantId,
          revision: String(source.revision ?? ''),
          contentHash: String(source.content_hash ?? ''),
          sourceScope: String(source.source_scope ?? input.refId),
          backingState: source.backing_state ?? 'unavailable',
          expiresAt: source.expires_at ? Date.parse(source.expires_at) : null,
          limitations: Array.isArray(source.limitations) ? source.limitations : [],
        }
      : null
    // Native status recovery supplies the full server-persisted pin. The older HTTP route keeps
    // its revision-only contract; when this optional tuple is present, never reopen a descriptor
    // whose hash or scope has changed since compaction recorded it.
    if (
      input.expectedPin &&
      (!descriptor ||
        !input.expectedPin.contentHash ||
        !input.expectedPin.sourceScope ||
        descriptor.contentHash !== input.expectedPin.contentHash ||
        descriptor.sourceScope !== input.expectedPin.sourceScope)
    ) {
      throw new EvidenceReopenError('ORIGINAL_UNAVAILABLE')
    }
    // `hasActiveMailbox` enables the canonical correlated owner arms below; it is not an
    // authorization assertion. Those predicates re-read the current integration_account status in
    // the same statement as the backing descriptor, so a revoked credential fails closed.
    const mailboxAccess = {
      tenantId: input.tenantId,
      mailboxOwnerUserId,
      hasActiveMailbox: true,
    }

    let reReadVerified = false
    const reopened = await reopenEvidence(
      {
        authorize: async () => authorized,
        descriptor: async () => descriptor,
        readBacking: async (pinned) => {
          // The canonical resolver pins document segments to their complete original.
          // Only the server-persisted parent alias may use this existing asset reader.
          const segmentParent = pinned.id.startsWith('asset_text_segment:') && source?.source_kind === 'asset_version'
            ? /^asset_version:([0-9a-f-]{36})$/i.exec(String(source.parent_ref ?? ''))?.[1] : null
          if (pinned.id.startsWith('asset_version:') || segmentParent) {
            const assetVersionId = segmentParent ?? pinned.id.slice('asset_version:'.length)
            if (pinned.sourceScope === 'web' && !segmentParent) {
              // Web pins name the immutable capture digest rather than a mutable page or
              // numeric asset revision. Re-authorize its exact owner/provenance now.
              const [current] = await resolveEvidenceSources(this.db, {
                tenantId: input.tenantId, userId: mailboxOwnerUserId, refs: [pinned.id],
              })
              if (current?.source_scope !== 'web' || current.backing_state !== 'complete' ||
                  current.revision !== pinned.revision || current.content_hash !== pinned.contentHash) return null
              return (await assetService.readPersistedVersion({
                tenantId: input.tenantId, assetVersionId,
              }))?.bytes ?? null
            }
            const version = await (this.db as any)
              .selectFrom('asset_versions as version')
              .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
              .innerJoin('object_ref as version_ref', (join: any) =>
                join
                  .onRef('version_ref.tenant_id', '=', 'asset.tenant_id')
                  .on('version_ref.object_type', '=', 'asset_version')
                  .onRef('version_ref.object_id', '=', 'version.id')
              )
              .select(['version.id', 'version.version_number', 'version.status'])
              .where('asset.tenant_id', '=', input.tenantId)
              .where('version.id', '=', assetVersionId)
              .where('asset.deleted_at', 'is', null)
              .where('asset.no_ai_usage', '=', false)
              .where('version.deleted_at', 'is', null)
              .where('version.status', '=', 'ready')
              .where('version_ref.deleted_at', 'is', null)
              .where('version_ref.no_ai_usage', '=', false)
              .where(
                preparedObjectMailboxAccessPredicate(
                  {
                    tenantId: 'version_ref.tenant_id',
                    objectType: 'version_ref.object_type',
                    objectId: 'version_ref.object_id',
                  },
                  mailboxAccess
                )
              )
              .where(
                mailAttachmentAssetAccessPredicate(
                  { tenantId: 'asset.tenant_id', assetId: 'asset.id' },
                  mailboxAccess
                )
              )
              .executeTakeFirst()
            if (!version || String(version.version_number ?? '') !== pinned.revision) return null
            if (segmentParent && pinned.sourceScope !== `asset_version:${version.id}:version:${version.version_number}`) return null
            return (
              (
                await assetService.readPersistedVersion({
                  tenantId: input.tenantId,
                  assetVersionId,
                })
              )?.bytes ?? null
            )
          }
          if (pinned.id.startsWith('email_attachment:')) {
            const attachment = await (this.db as any)
              .selectFrom('email_attachment as attachment')
              .innerJoin('asset_versions as version', 'version.id', 'attachment.asset_version_id')
              .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
              .innerJoin('object_ref as attachment_ref', (join: any) =>
                join
                  .onRef('attachment_ref.tenant_id', '=', 'attachment.tenant_id')
                  .on('attachment_ref.object_type', '=', 'email_attachment')
                  .onRef('attachment_ref.object_id', '=', 'attachment.id')
              )
              .innerJoin('object_ref as version_ref', (join: any) =>
                join
                  .onRef('version_ref.tenant_id', '=', 'attachment.tenant_id')
                  .on('version_ref.object_type', '=', 'asset_version')
                  .onRef('version_ref.object_id', '=', 'version.id')
              )
              .select([
                'attachment.asset_version_id',
                'attachment.deleted_at',
                'version.version_number',
                'version.status',
              ])
              .where('attachment.tenant_id', '=', input.tenantId)
              .where('attachment.id', '=', pinned.id.slice('email_attachment:'.length))
              .where('asset.deleted_at', 'is', null)
              .where('asset.no_ai_usage', '=', false)
              .where('version.deleted_at', 'is', null)
              .where('version.status', '=', 'ready')
              .where('attachment_ref.deleted_at', 'is', null)
              .where('attachment_ref.no_ai_usage', '=', false)
              .where('version_ref.deleted_at', 'is', null)
              .where('version_ref.no_ai_usage', '=', false)
              .where(
                preparedObjectMailboxAccessPredicate(
                  {
                    tenantId: 'attachment_ref.tenant_id',
                    objectType: 'attachment_ref.object_type',
                    objectId: 'attachment_ref.object_id',
                  },
                  mailboxAccess
                )
              )
              .where(
                mailAttachmentAssetAccessPredicate(
                  { tenantId: 'asset.tenant_id', assetId: 'asset.id' },
                  mailboxAccess
                )
              )
              .executeTakeFirst()
            if (attachment?.deleted_at || !attachment?.asset_version_id) return null
            const expectedVersion = pinned.sourceScope.match(/:asset_version:([^:]+)$/)?.[1]
            if (expectedVersion !== attachment.asset_version_id) return null
            if (String(attachment.version_number ?? '') !== pinned.revision) return null
            return (
              (
                await assetService.readPersistedVersion({
                  tenantId: input.tenantId,
                  assetVersionId: attachment.asset_version_id,
                })
              )?.bytes ?? null
            )
          }
          if (pinned.id.startsWith('email_message:')) {
            const message = await findPinnedResearchEmailMessage(
              { tenantId: input.tenantId, trx: this.db },
              pinned.id.slice('email_message:'.length),
              mailboxAccess
            )
            const body = message?.body_clean_text ?? message?.body_text
            if (message?.deleted_at) return null
            const currentSourceScope = message
              ? `email_message:${message.id}:${message.source_provider}:${message.source_account_id}:${message.source_object_id}`
              : null
            if (
              !message?.deleted_at &&
              body &&
              message?.body_hash === pinned.contentHash &&
              currentSourceScope === pinned.sourceScope &&
              message.updated_at &&
              new Date(message.updated_at).toISOString() === pinned.revision
            ) {
              return new TextEncoder().encode(body)
            }
            // Legacy pins may lack object_ref. Reread only through the current canonical owner;
            // this GET never registers or repairs a ref and never substitutes a different revision.
            const current = await new EmailRetrievalGatewayService(
              this.db
            ).readMessageEvidenceBacking({
              tenantId: input.tenantId,
              userId: mailboxOwnerUserId!,
              messageRef: pinned.id,
            })
            if (!current) return null
            if (
              current.revision !== pinned.revision ||
              current.contentHash !== pinned.contentHash ||
              current.sourceScope !== pinned.sourceScope
            ) {
              throw new EvidenceReopenError('ORIGINAL_UNAVAILABLE', true)
            }
            reReadVerified = true
            return current.bytes
          }
          return null
        },
      },
      {
        tenantId: input.tenantId,
        actorId: input.actorId,
        refId: input.refId,
        revision: input.revision,
        now: input.now ?? Date.now(),
      }
    )
    return {
      ...reopened,
      backing: reReadVerified ? ('re-read-verified' as const) : ('stored' as const),
    }
  }

  async ensureWorkPlannerProjection(input: EnsureWorkPlannerEvidenceResearchProjectionInput) {
    const computedFingerprint = evidenceResearchRequestFingerprint({
      request: input.normalizedInput as unknown as EvidenceResearchNormalizedRequest,
      mode: input.mode,
      coverageGoal: input.coverageGoal,
      planVersion: EVIDENCE_RESEARCH_PLAN_VERSION,
    })
    if (computedFingerprint !== input.requestFingerprint) {
      throw new Error('EVIDENCE_RESEARCH_IDEMPOTENCY_FINGERPRINT_INVALID')
    }
    const now = new Date()
    const inserted = await (this.db as any)
      .insertInto('evidence_research_run')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        user_id: input.userId ?? null,
        thread_id: input.threadId,
        source_message_id: input.sourceMessageId,
        handoff_message_id: null,
        final_message_id: null,
        idempotency_key: input.idempotencyKey,
        mode: input.mode,
        question: normalizeQuestion(input.question),
        input_json: jsonb({
          ...input.normalizedInput,
          _creation_fingerprint: input.requestFingerprint,
        }),
        status: 'queued',
        status_message: 'Queued in WorkPlanner.',
        progress_key: 'workplanner.queued',
        progress_label: 'Queued durable evidence research',
        result_json: null,
        error_json: null,
        sources_json: jsonb([]),
        report_markdown: null,
        report_note_id: null,
        report_pdf_asset_id: null,
        search_diagnostics_json: null,
        caps_json: jsonb({ execution_slices_only: true }),
        tool_broker_run_id: input.toolBrokerRunId,
        workplanner_run_id: null,
        chat_turn_id: input.chatTurnId,
        coverage_goal: input.coverageGoal,
        execution_strategy: 'workplanner_v2',
        coverage_status: 'not_started',
        interim_result_json: jsonb({
          schema: 'sara.evidence-research.interim.v2',
          coverage_goal: input.coverageGoal,
          coverage_status: 'not_started',
          counts: { candidates: 0, findings: 0, source_counts: {} },
          findings: [],
          limitations: ['Evidence Research is queued and has not inspected a partition yet.'],
        }),
        coverage_json: jsonb({
          requested_goal: input.coverageGoal,
          status: 'not_started',
          completed: { count: 0, scopes: [] },
          pending: { count: 1, scopes: ['source_partition'] },
          blocked: { count: 0, scopes: [] },
          uncovered: { count: 1, scopes: ['source_partition'] },
        }),
        next_cursor_json: null,
        started_at: null,
        completed_at: null,
        cancelled_at: null,
        created_at: now,
        updated_at: now,
      })
      .onConflict((conflict: any) => conflict.columns(['tenant_id', 'idempotency_key']).doNothing())
      .returningAll()
      .executeTakeFirst()
    let projection = inserted
    if (!projection) {
      const existing = await (this.db as any)
        .selectFrom('evidence_research_run')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('idempotency_key', '=', input.idempotencyKey)
        .executeTakeFirstOrThrow()
      if (
        existing.user_id !== (input.userId ?? null) ||
        existing.thread_id !== input.threadId ||
        existing.source_message_id !== input.sourceMessageId ||
        existing.chat_turn_id !== input.chatTurnId ||
        existing.tool_broker_run_id !== input.toolBrokerRunId ||
        existing.question !== normalizeQuestion(input.question) ||
        existing.execution_strategy !== 'workplanner_v2' ||
        (record(existing.input_json)._creation_fingerprint ??
          evidenceResearchRequestFingerprint({
            request: record(existing.input_json) as unknown as EvidenceResearchNormalizedRequest,
            mode: existing.mode as EvidenceResearchRunMode,
            coverageGoal: existing.coverage_goal as EvidenceResearchCoverageGoal,
            planVersion: EVIDENCE_RESEARCH_PLAN_VERSION,
          })) !== input.requestFingerprint
      ) {
        throw new Error('EVIDENCE_RESEARCH_PROJECTION_CAUSAL_IDENTITY_MISMATCH')
      }
      projection = existing
    }

    const handoff = await this.ensureHandoffMessage({
      tenantId: input.tenantId,
      threadId: input.threadId,
      run: projection,
    })
    if (projection.handoff_message_id === handoff.id) {
      return withEvidenceResearchRunDisplay(projection)
    }
    const updated = await (this.db as any)
      .updateTable('evidence_research_run')
      .set({ handoff_message_id: handoff.id, updated_at: new Date() })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', projection.id)
      .returningAll()
      .executeTakeFirstOrThrow()
    return withEvidenceResearchRunDisplay(updated)
  }

  async ensureChatHandoffForRun(input: { tenantId: string; runId: string }) {
    const run = await this.db
      .selectFrom('evidence_research_run')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .executeTakeFirstOrThrow()
    if (!run.thread_id) {
      throw new Error('Evidence research run has no chat thread for its durable handoff')
    }
    const handoff = await this.ensureHandoffMessage({
      tenantId: input.tenantId,
      threadId: run.thread_id,
      run,
    })
    if (run.handoff_message_id !== handoff.id) {
      await this.db
        .updateTable('evidence_research_run')
        .set({ handoff_message_id: handoff.id, updated_at: new Date() })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .execute()
    }
    return handoff
  }

  async linkWorkPlannerRun(input: {
    tenantId: string
    runId: string
    toolBrokerRunId: string
    workPlannerRunId: string
  }) {
    const linked = await (this.db as any)
      .updateTable('evidence_research_run')
      .set({
        tool_broker_run_id: input.toolBrokerRunId,
        workplanner_run_id: input.workPlannerRunId,
        execution_strategy: 'workplanner_v2',
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .where((expression: any) =>
        expression.or([
          expression('workplanner_run_id', 'is', null),
          expression('workplanner_run_id', '=', input.workPlannerRunId),
        ])
      )
      .returningAll()
      .executeTakeFirstOrThrow()
    return withEvidenceResearchRunDisplay(linked)
  }

  async changeCoverageGoal(input: {
    tenantId: string
    runId: string
    coverageGoal: Extract<EvidenceResearchCoverageGoal, 'sufficient' | 'exhaustive'>
    authorizeCurrentOwner?: (ownerId: string | null) => boolean | Promise<boolean>
  }) {
    const row = await (this.db as any)
      .selectFrom('evidence_research_run')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .executeTakeFirst()
    if (!row) return null
    if (row.execution_strategy !== 'workplanner_v2' || !row.workplanner_run_id) {
      throw new Error('Coverage goals can change only on WorkPlanner-backed Evidence Research.')
    }
    if (row.status === 'cancelled') {
      throw new Error('A cancelled Evidence Research operation cannot change coverage goal.')
    }
    const planner = await (this.db as any)
      .selectFrom('workplanner_run')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', row.workplanner_run_id)
      .executeTakeFirst()
    if (!planner) throw new Error('Linked WorkPlanner operation not found.')
    if (planner.plan_version !== 'sara.workplanner.plan.v2') {
      throw new Error('Coverage goals require a WorkPlanner v2 operation.')
    }
    const budgetProfile = input.coverageGoal === 'exhaustive' ? 'background_exhaustive' : 'balanced'
    await (this.db as any).transaction().execute(async (transaction: any) => {
      const lockedPlanner = await transaction
        .selectFrom('workplanner_run')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', row.workplanner_run_id)
        .forUpdate()
        .executeTakeFirstOrThrow()
      if (lockedPlanner.status === 'cancel_requested' || lockedPlanner.status === 'cancelled') {
        throw new Error('A cancelled Evidence Research operation cannot change coverage goal.')
      }
      if (lockedPlanner.plan_version !== 'sara.workplanner.plan.v2') {
        throw new Error('Coverage goals require a WorkPlanner v2 operation.')
      }
      // Coverage quality never creates or clears an explicitly configured total deadline.
      const operationDeadline = lockedPlanner.operation_deadline_at ?? null
      const resumesRun = input.coverageGoal === 'exhaustive'
      const resumableTypes = [
        'source_partition',
        'candidate_discovery',
        'participant_verification',
        'attachment_discovery',
        'document_retrieval',
        'evidence_evaluation',
        'extraction_job_start',
        'extraction_job_wait',
      ]
      const downstreamTypes = [
        'dossier_reduction',
        'answer_synthesis',
        'final_pack',
        'chat_delivery',
      ]
      let lockedNodes: any[] = []
      if (resumesRun || input.coverageGoal === 'sufficient') {
        lockedNodes = await transaction
          .selectFrom('workplanner_node')
          .select(['id', 'node_key', 'node_type', 'depends_on_json'])
          .where('tenant_id', '=', input.tenantId)
          .where('run_id', '=', lockedPlanner.id)
          .where('node_type', 'in', [...(resumesRun ? resumableTypes : []), ...downstreamTypes])
          .orderBy('id')
          .forUpdate()
          .execute()
      }
      const lockedProjection = await transaction
        .selectFrom('evidence_research_run')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .forUpdate()
        .executeTakeFirstOrThrow()
      if (
        lockedProjection.execution_strategy !== 'workplanner_v2' ||
        lockedProjection.workplanner_run_id !== lockedPlanner.id ||
        lockedPlanner.parent_broker_run_id !== lockedProjection.tool_broker_run_id
      ) {
        throw new Error('EVIDENCE_RESEARCH_WORKPLANNER_LINK_CHANGED')
      }
      if (lockedProjection.status === 'cancelled') {
        throw new Error('A cancelled Evidence Research operation cannot change coverage goal.')
      }
      if (
        input.authorizeCurrentOwner &&
        !(await input.authorizeCurrentOwner(lockedProjection.user_id))
      ) {
        throw new Error('EVIDENCE_RESEARCH_COVERAGE_ACCESS_REVOKED')
      }
      const persistedProjectionInput = record(lockedProjection.input_json)
      if (typeof persistedProjectionInput._creation_fingerprint !== 'string') {
        const creationMode = lockedProjection.mode as EvidenceResearchRunMode
        const creationCoverageGoal = lockedProjection.coverage_goal as EvidenceResearchCoverageGoal
        if (
          !['quick', 'standard', 'deep', 'exhaustive'].includes(creationMode) ||
          !['targeted', 'sufficient', 'exhaustive'].includes(creationCoverageGoal) ||
          !lockedProjection.tool_broker_run_id
        ) {
          throw new Error('EVIDENCE_RESEARCH_HISTORICAL_CREATION_IDENTITY_INVALID')
        }
        const creationFingerprint = evidenceResearchRequestFingerprint({
          request: persistedProjectionInput as unknown as EvidenceResearchNormalizedRequest,
          mode: creationMode,
          coverageGoal: creationCoverageGoal,
          planVersion: EVIDENCE_RESEARCH_PLAN_VERSION,
        })
        const broker = await transaction
          .selectFrom('tool_broker_run')
          .select('intent_json')
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', lockedProjection.tool_broker_run_id)
          .executeTakeFirst()
        if (record(broker?.intent_json).request_fingerprint !== creationFingerprint) {
          throw new Error('EVIDENCE_RESEARCH_HISTORICAL_CREATION_IDENTITY_MISMATCH')
        }
        await transaction
          .updateTable('evidence_research_run')
          .set({
            input_json: jsonb({
              ...persistedProjectionInput,
              _creation_fingerprint: creationFingerprint,
            }),
            updated_at: new Date(),
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.runId)
          .execute()
      }
      const effectiveGoal =
        record(record(lockedPlanner.coverage_json).execution_policy).effective_coverage_goal ??
        lockedProjection.coverage_goal
      const sameGoal = effectiveGoal === input.coverageGoal
      if (sameGoal) return
      const narrowsExhaustive =
        input.coverageGoal === 'sufficient' && effectiveGoal === 'exhaustive'
      if (
        narrowsExhaustive &&
        ['partial', 'completed', 'failed', 'cancelled', 'timed_out'].includes(lockedPlanner.status)
      ) {
        throw new Error('EVIDENCE_RESEARCH_TERMINAL_OPERATION_REQUIRES_SUCCESSOR')
      }
      await transaction
        .updateTable('workplanner_run')
        .set({
          budget_profile: budgetProfile,
          operation_deadline_at: operationDeadline,
          coverage_json: jsonb({
            ...record(lockedPlanner.coverage_json),
            execution_policy: {
              effective_coverage_goal: input.coverageGoal,
              effective_budget_profile: budgetProfile,
              effective_operation_deadline_at: operationDeadline?.toISOString() ?? null,
              updated_at: new Date().toISOString(),
            },
          }),
          status_message:
            input.coverageGoal === 'exhaustive'
              ? 'Exhaustive coverage will continue across durable slices.'
              : 'Quick sufficient coverage is active on this operation.',
          updated_at: new Date(),
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', row.workplanner_run_id)
        .execute()
      if (resumesRun) {
        const evidenceNodes = lockedNodes.filter((node) => resumableTypes.includes(node.node_type))
        const barrier = lockedNodes.find((node) => node.node_key === 'dossier_reduction')
        if (!barrier) throw new Error('Evidence Research dependency barrier is missing.')
        const barrierDependencies = mergeWorkPlannerBarrierDependencies({
          barrierNodeKey: 'dossier_reduction',
          existingDependencies: Array.isArray(barrier.depends_on_json)
            ? barrier.depends_on_json
            : [],
          childNodeKeys: evidenceNodes.map((node: any) => node.node_key),
        })
        await transaction
          .updateTable('workplanner_node')
          .set({ depends_on_json: jsonb(barrierDependencies) })
          .where('tenant_id', '=', input.tenantId)
          .where('run_id', '=', row.workplanner_run_id)
          .where('id', '=', barrier.id)
          .execute()
        await transaction
          .updateTable('workplanner_node')
          .set({
            status: 'retry_scheduled',
            attempt: sql`GREATEST(attempt - 1, 0)`,
            error_json: null,
            run_after: new Date(),
            lease_owner: null,
            lease_until: null,
            lease_generation: sql`lease_generation + 1`,
            dispatched_at: null,
            finished_at: null,
            consecutive_no_progress_slices: 0,
            progress_fingerprint: null,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('run_id', '=', row.workplanner_run_id)
          .where('node_type', 'in', resumableTypes)
          .execute()
        await transaction
          .updateTable('workplanner_node')
          .set({
            status: 'queued',
            attempt: 0,
            output_json: null,
            error_json: null,
            checkpoint_json: null,
            run_after: new Date(),
            lease_owner: null,
            lease_until: null,
            lease_generation: sql`lease_generation + 1`,
            dispatched_at: null,
            started_at: null,
            finished_at: null,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('run_id', '=', row.workplanner_run_id)
          .where('node_type', 'in', [
            'dossier_reduction',
            'answer_synthesis',
            'final_pack',
            'chat_delivery',
          ])
          .execute()
        await transaction
          .updateTable('workplanner_run')
          .set({
            status: 'running',
            final_result_json: null,
            completed_at: null,
            lease_owner: null,
            lease_until: null,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', row.workplanner_run_id)
          .where('status', 'not in', ['cancel_requested', 'cancelled'])
          .execute()
      } else if (narrowsExhaustive) {
        // A narrowing changes which downstream result is authorized to represent this
        // operation. Fence any synthesis/finalization lease held under the wider scope,
        // while preserving the source frontier and its immutable source versions.
        await transaction
          .updateTable('workplanner_node')
          .set({
            status: 'queued',
            attempt: 0,
            output_json: null,
            error_json: null,
            checkpoint_json: jsonb({}),
            run_after: new Date(),
            lease_owner: null,
            lease_until: null,
            lease_generation: sql`lease_generation + 1`,
            dispatched_at: null,
            started_at: null,
            finished_at: null,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('run_id', '=', row.workplanner_run_id)
          .where('node_type', 'in', downstreamTypes)
          .execute()
      }
      await transaction
        .updateTable('evidence_research_run')
        .set({
          coverage_goal: input.coverageGoal,
          mode: input.coverageGoal === 'exhaustive' ? 'exhaustive' : 'quick',
          ...(resumesRun ? { status: 'running', completed_at: null, cancelled_at: null } : {}),
          status_message:
            input.coverageGoal === 'exhaustive'
              ? 'Exhaustive coverage is active.'
              : 'Quick sufficient coverage is active.',
          updated_at: new Date(),
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .execute()
    })
    const queue = getWorkPlannerQueue()
    await new WorkPlannerQueueOutboxService(queue, this.db).request({
      tenantId: input.tenantId,
      userId: row.user_id ?? null,
      runId: row.workplanner_run_id,
      intentKey: `coverage-${input.coverageGoal}`,
      trigger: 'recover',
    })
    return this.getRun(input.tenantId, input.runId)
  }

  async getRun(tenantId: string, runId: string, options: { readOnly?: boolean } = {}) {
    const row = await this.db
      .selectFrom('evidence_research_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
      .executeTakeFirst()
    if (!row) return row
    const withPersistedState = (persisted: typeof row) => withEvidenceResearchRunDisplay({
      ...persisted,
      persisted_state: {
        status: persisted.status,
        progress_label: persisted.progress_label,
        updated_at: persisted.updated_at,
      },
    })
    if (!row.workplanner_run_id || row.execution_strategy !== 'workplanner_v2') {
      return withPersistedState(row)
    }
    const planner = await (this.db as any)
      .selectFrom('workplanner_run')
      .select([
        'status',
        'status_message',
        'coverage_json',
        'partial_result_json',
        'final_result_json',
      ])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', row.workplanner_run_id)
      .executeTakeFirst()
    if (!planner) return withPersistedState(row)
    const existingResult = record(row.result_json)
    let projected: typeof row | undefined = row
    if (options.readOnly) {
      if (!row.coverage_goal) throw new Error('EVIDENCE_RESEARCH_COVERAGE_GOAL_UNAVAILABLE')
      const retainFinal = existingResult.schema === 'sara.evidence-research.final-pack.v2' &&
        ['completed', 'partial'].includes(planner.status)
      const storedSummary = record(row.coverage_json).schema === EVIDENCE_RESEARCH_COVERAGE_SUMMARY_SCHEMA
      // A bounded persistence summary is not the full source projection, even after completion.
      // Reuse the canonical read-only derivation; never reconcile or mutate lifecycle state here.
      const coverage = retainFinal && !storedSummary ? row.coverage_json : await this.workPlannerStore.deriveCoverage({
        tenantId, runId, coverageGoal: row.coverage_goal,
      })
      // The authorized GET reports the persisted Research lifecycle, not a synthetic
      // Planner transition. Only the canonical writer may reconcile those states.
      projected = { ...row, coverage_json: coverage } as typeof row
    } else {
      await this.workPlannerStore.projectWorkPlannerRun({
        tenantId,
        runId,
        plannerStatus: planner.status,
        statusMessage: planner.status_message,
        coverage: planner.coverage_json ?? {},
        partialResult: planner.partial_result_json ?? null,
        finalResult: planner.final_result_json ?? null,
        preserveCanonicalFinal: existingResult.schema === 'sara.evidence-research.final-pack.v2',
      })
      projected = await this.db
        .selectFrom('evidence_research_run')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', runId)
        .executeTakeFirst()
    }
    if (!projected) return projected
    if (record(projected.coverage_json).schema === EVIDENCE_RESEARCH_COVERAGE_SUMMARY_SCHEMA) {
      if (!projected.coverage_goal) throw new Error('EVIDENCE_RESEARCH_COVERAGE_GOAL_UNAVAILABLE')
      projected = { ...projected, coverage_json: await this.workPlannerStore.deriveCoverage({
        tenantId, runId, coverageGoal: projected.coverage_goal,
      }) } as typeof projected
    }
    if (options.readOnly) {
      const revision = evidenceResearchScopeRevision(projected.input_json)
      const interim = record(projected.interim_result_json)
      const storedAudit = record(interim.coverage_audit)
      const auditCountsKnown = storedAudit.scope_revision === revision &&
        ['messages_checked', 'messages_with_indexed_participants', 'messages_without_indexed_participants']
          .every(key => Number.isSafeInteger(storedAudit[key]) && Number(storedAudit[key]) >= 0) &&
        Number(storedAudit.messages_with_indexed_participants) + Number(storedAudit.messages_without_indexed_participants) ===
          Number(storedAudit.messages_checked)
      if (!auditCountsKnown) {
        // Completed historical runs never persist another interim. Enrich this authorized
        // read only: audit checks are not claims, and reading never changes lifecycle/times.
        const audit = await this.workPlannerStore.findingAuditCounts(tenantId, runId, revision)
        const findings = Array.isArray(interim.findings)
          ? interim.findings.filter(finding => record(finding).finding_kind !== 'coverage') : []
        projected = { ...projected, interim_result_json: {
          ...interim,
          findings,
          coverage_audit: {
            scope_revision: audit.scope_revision,
            messages_checked: audit.messages_checked,
            messages_with_indexed_participants: audit.messages_with_indexed_participants,
            messages_without_indexed_participants: audit.messages_without_indexed_participants,
          },
          finding_count_omitted: Math.max(0, audit.result_findings - findings.length),
        } } as typeof projected
      }
    }
    const control = await agentSessionRepository.readEvidenceResearchRuntimeBinding(agentSessionRepository.agentSessionScope(tenantId, this.db), runId)
    let controlReceipt: AddressedCommandReceipt | null = null
    if (control?.session_id && control.broker_id && control.agent_session_run_id) {
      const receiptRow = await findAppliedFinishNowReceipt(agentSessionRepository.agentSessionScope(tenantId, this.db), {
        sessionId: control.session_id, runId, eventType: ADDRESSED_COMMAND_PENDING_EVENT_TYPE,
        schema: ADDRESSED_COMMAND_PAYLOAD_SCHEMA,
      })
      controlReceipt = persistedFinishNowReceipt(receiptRow, runId)
    }
    let inputRequest: {
      request_id: string
      question: string
      node_id: string
      lease_generation: number
      scope_revision: number
    } | null = null
    const inputState = record(projected.input_json)
    const scopeRevision = inputState._scope_revision === undefined ? 0 : inputState._scope_revision
    const threadId = projected.thread_id
    const workPlannerRunId = projected.workplanner_run_id
    if (
      control?.session_id &&
      control.broker_id &&
      control.agent_session_run_id &&
      typeof threadId === 'string' &&
      typeof workPlannerRunId === 'string' &&
      typeof scopeRevision === 'number' &&
      Number.isSafeInteger(scopeRevision) &&
      scopeRevision >= 0
    ) {
      const nodes = await (this.db as any)
        .selectFrom('workplanner_node')
        .select(['id', 'node_key', 'parent_node_id', 'input_json', 'status', 'lease_generation'])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', workPlannerRunId)
        .where('status', '=', 'waiting_for_user')
        .orderBy('id', 'asc')
        .execute()
      const currentNodes = workPlannerInputNodeBindings(nodes, scopeRevision)
      if (currentNodes.length > 0) {
        const { agentSessionService } = await import('./AgentSessionService')
        const current = await agentSessionService.getCurrentWorkPlannerInputRequest(
          {
            tenantId,
            sessionId: control.session_id,
            agentSessionRunId: control.agent_session_run_id,
            threadId,
            researchRunId: projected.id,
            workPlannerRunId,
            brokerRunId: control.broker_id,
            currentNodes,
          },
          this.db as any
        )
        if (
          current &&
          typeof current.request_id === 'string' &&
          typeof current.node_id === 'string'
        ) {
          inputRequest = {
            request_id: current.request_id,
            question: current.question,
            node_id: current.node_id,
            lease_generation: current.lease_generation,
            scope_revision: current.scope_revision,
          }
        }
      }
    }
    const livenessNodes = await (this.db as any).selectFrom('workplanner_node')
      .select(['node_key', 'status', 'metrics_json', 'error_json'])
      .where('tenant_id', '=', tenantId).where('run_id', '=', row.workplanner_run_id)
      .where('status', 'in', ['running', 'dispatched', 'waiting_for_background', 'waiting_for_user', 'failed'])
      .orderBy('node_key', 'asc').execute()
    return {
      ...withPersistedState(projected),
      // All executing/waiting/stalled nodes, without replaying completed-node history into each Chat turn.
      workplanner_metrics_ref: `/api/workplanner/runs/${row.workplanner_run_id}`,
      workplanner_liveness: livenessNodes
        .filter((node: any) => node.status !== 'failed' || record(node.error_json).code === 'NODE_STALLED')
        .map((node: any) => {
          const activity = record(record(node.metrics_json).liveness)
          return { node_key: node.node_key, status: node.status,
            timeout_policy: activity.timeout_policy ?? 'not_yet_observed',
            stall_window_ms: activity.stall_window_ms ?? null,
            last_activity_at: activity.last_activity_at ?? null,
            active_since_at: activity.active_since_at ?? null,
            last_observed_stage: activity.current_stage ?? null,
            stage_started_at: activity.stage_started_at ?? null,
            ...(node.status === 'failed' ? { error: node.error_json } : {}),
          }
        }),
      control_version: control?.control_version ?? null,
      control_receipt: controlReceipt,
      input_request: inputRequest,
    }
  }

  async getRunBySourceMessage(tenantId: string, sourceMessageId: string) {
    const row = await this.db
      .selectFrom('evidence_research_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('source_message_id', '=', sourceMessageId)
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst()
    return row ? withEvidenceResearchRunDisplay(row) : row
  }

  async listEvents(tenantId: string, runId: string): Promise<EvidenceResearchEventRow[]> {
    const legacy = await this.db
      .selectFrom('evidence_research_event')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', runId)
      .orderBy('created_at', 'asc')
      .execute()
    const run = await (this.db as any)
      .selectFrom('evidence_research_run')
      .select(['workplanner_run_id', 'execution_strategy'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
      .executeTakeFirst()
    const legacyWithDisplay = legacy.map((event) => ({
      ...event,
      ...evidenceResearchEventDisplay(event.progress_key, event.label),
    }))
    if (!run?.workplanner_run_id || run.execution_strategy !== 'workplanner_v2') {
      return legacyWithDisplay
    }
    const events = await (this.db as any)
      .selectFrom('workplanner_event')
      .select(['id', 'event_type', 'status', 'safe_detail_json', 'coverage_json', 'created_at'])
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', run.workplanner_run_id)
      .orderBy('sequence', 'asc')
      .execute()
    return [
      ...legacyWithDisplay,
      ...events.map((event: any) => {
        const label =
          typeof event.safe_detail_json?.label === 'string'
            ? event.safe_detail_json.label
            : typeof event.safe_detail_json?.node_key === 'string' &&
              event.safe_detail_json.node_key.startsWith('research_report_')
              ? 'Der Recherchebericht wird aufbereitet.'
              : event.event_type.replaceAll('.', ' ')
        const display = evidenceResearchEventDisplay(event.event_type, label, true)
        return {
          id: event.id,
          tenant_id: tenantId,
          run_id: runId,
          event_type: event.event_type,
          progress_key: event.event_type,
          label,
          ...display,
          status: event.status,
          detail: null,
          payload_json: {
            detail: event.safe_detail_json ?? {},
            coverage: event.coverage_json ?? {},
            execution_owner: 'workplanner',
          },
          created_at: event.created_at,
        }
      }),
    ].sort((left, right) => left.created_at.getTime() - right.created_at.getTime())
  }

  async processQueuedRun(input: ProcessEvidenceResearchRunInput) {
    const run = await this.getRun(input.tenantId, input.runId)
    if (!run) {
      throw new Error(`Evidence research run not found: ${input.runId}`)
    }
    if (TERMINAL_STATUSES.has(run.status)) {
      return { skipped: true, status: run.status }
    }
    if (run.execution_strategy === 'workplanner_v2') {
      return {
        skipped: true,
        status: run.status,
        execution_owner: 'workplanner',
        workplanner_run_id: run.workplanner_run_id,
      }
    }

    // Such a run read the mail of the whole tenant and has no planner. It ends here and reads nothing.
    const message = 'This research was started by a retired way of searching and was not run. Please ask again.'
    const failed = await this.finalizeFailedRun({ tenantId: input.tenantId, runId: run.id, message })
    if (!failed) return { skipped: true, status: (await this.getRun(input.tenantId, run.id))?.status ?? 'failed' }
    await this.recordEvent({
      tenantId: input.tenantId,
      runId: run.id,
      eventType: 'failed',
      progressKey: 'failed',
      label: 'Research failed',
      status: 'failed',
      detail: message,
      payload: { final_message_id: failed.finalMessage?.id ?? null },
    })
    return { status: 'failed', run_id: run.id }
  }

  async amendScope(input: {
    tenantId: string
    runId: string
    actorId: string
    requestKey: string
    expectedVersion: number
    scope: Record<string, unknown>
    explanation: string
    authorizeCurrentOwner: (ownerId: string | null) => boolean | Promise<boolean>
  }) {
    const existing = await (this.db as any)
      .selectFrom('evidence_research_run')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .executeTakeFirst()
    if (!existing) return null
    if (
      existing.execution_strategy !== 'workplanner_v2' ||
      !existing.workplanner_run_id ||
      !existing.tool_broker_run_id
    ) {
      throw new Error('EVIDENCE_RESEARCH_AMEND_BINDING_MISMATCH')
    }

    const lockedProjection: { value: EvidenceResearchRunRow | null } = { value: null }
    let acceptedScopeRevision = 0
    const acceptedScopeSnapshot: {
      value: {
        revision: number
        request: EvidenceResearchNormalizedRequest
        fingerprint: string
      } | null
    } = { value: null }
    let acceptedPlannerStatus: string | null = null
    let queueIntentId: string | null = null
    const queueOutbox = new WorkPlannerQueueOutboxService(getWorkPlannerQueue(), this.db)
    let atomic:
      | Awaited<ReturnType<typeof applyAddressedCommandInTransaction>>
      | { outcome: 'binding_error' }
    try {
      atomic = await this.db.transaction().execute(async (transaction: any) => {
        const fence = await this.planner.lockCancellationFenceInTransaction(
          transaction,
          input.tenantId,
          existing.workplanner_run_id
        )
        const broker = await this.brokerRuns.lockCancellationInTransaction(
          transaction,
          input.tenantId,
          existing.tool_broker_run_id
        )
        if (!broker || !fence?.run) return { outcome: 'binding_error' as const }
        if (broker.surface !== 'chat') return { outcome: 'binding_error' as const }

        const result = await applyAddressedCommandInTransaction({
          trx: transaction,
          tenantId: input.tenantId,
          targetOperationId: input.runId,
          sessionId: broker.agent_session_id ?? '',
          actorId: input.actorId,
          requestKey: input.requestKey,
          expectedVersion: input.expectedVersion,
          payload: {
            kind: 'amend',
            scope: input.scope,
            explanation: input.explanation,
          },
          authorize: async (trx, context) => {
            const current = await trx
              .selectFrom('evidence_research_run')
              .selectAll()
              .where('tenant_id', '=', input.tenantId)
              .where('id', '=', input.runId)
              .forUpdate()
              .executeTakeFirst()
            if (
              !current ||
              current.execution_strategy !== 'workplanner_v2' ||
              current.workplanner_run_id !== fence.run.id ||
              current.tool_broker_run_id !== broker.id ||
              fence.run.parent_broker_run_id !== broker.id ||
              context.operationId !== input.runId ||
              context.sessionId !== broker.agent_session_id ||
              !broker.agent_session_run_id ||
              context.session.sourceEntityType !== 'chat_thread' ||
              context.session.sourceEntityId !== current.thread_id
            ) {
              return false
            }
            const origin = await agentSessionRepository.readEvidenceResearchOperationOrigin(agentSessionRepository.agentSessionScope(input.tenantId, trx), { runId: broker.agent_session_run_id!, sessionId: broker.agent_session_id!, turnId: current.chat_turn_id, threadId: current.thread_id, sourceMessageId: current.source_message_id })
            if (!origin || !(await input.authorizeCurrentOwner(current.user_id))) return false
            lockedProjection.value = current
            acceptedPlannerStatus = String(fence.run.status)
            const currentInput = record(current.input_json)
            const currentRevision = currentInput._scope_revision
            acceptedScopeRevision =
              typeof currentRevision === 'number' && Number.isSafeInteger(currentRevision)
                ? currentRevision
                : 0
            return true
          },
          apply: async () => {
            const projection = lockedProjection.value
            if (
              !projection ||
              ['partial', 'completed', 'failed', 'cancelled', 'timed_out'].includes(
                String(fence.run.status)
              ) ||
              ['partial', 'completed', 'failed', 'cancelled', 'timed_out'].includes(
                String(broker.status)
              )
            ) {
              return false
            }
            const persistedInput = record(projection.input_json)
            const originalRequest = resolveEvidenceResearchOriginalCeiling({
              plannerPlan: fence.run.plan_json,
              runId: input.runId,
              mode: projection.mode as EvidenceResearchRunMode,
              projectionCreationFingerprint: persistedInput._creation_fingerprint,
              brokerCreationFingerprint: record(broker.intent_json).request_fingerprint,
            })
            const currentRequest = normalizeEvidenceResearchPlanRequest(
              (persistedInput._scope_request && typeof persistedInput._scope_request === 'object'
                ? persistedInput._scope_request
                : persistedInput) as EvidenceResearchNormalizedRequest
            )
            const nextRequest = applyEvidenceResearchScopePatch({
              original: originalRequest,
              current: currentRequest,
              patch: input.scope,
            })
            const currentRevision = persistedInput._scope_revision ?? 0
            if (
              typeof currentRevision !== 'number' ||
              !Number.isSafeInteger(currentRevision) ||
              currentRevision < 0
            ) {
              throw new Error('EVIDENCE_RESEARCH_AMEND_SCOPE_REVISION_INVALID')
            }
            const nextRevision = currentRevision + 1
            const scopeFingerprint = evidenceResearchScopeFingerprint(nextRevision, nextRequest)
            const now = new Date()
            const projectionUpdated = await transaction
              .updateTable('evidence_research_run')
              .set({
                input_json: jsonb({
                  ...persistedInput,
                  _scope_revision: nextRevision,
                  _scope_request: nextRequest,
                  _scope_fingerprint: scopeFingerprint,
                }),
                status: 'running',
                status_message: 'Evidence Research scope was narrowed and is restarting.',
                result_json: null,
                interim_result_json: jsonb({
                  schema: 'sara.evidence-research.interim.v2',
                  coverage_goal: projection.coverage_goal,
                  coverage_status: 'in_progress',
                  counts: { candidates: 0, findings: 0, source_counts: {} },
                  findings: [],
                  limitations: ['The amended scope is being searched.'],
                }),
                error_json: null,
                sources_json: jsonb([]),
                report_markdown: null,
                search_diagnostics_json: null,
                coverage_status: 'in_progress',
                coverage_json: jsonb({
                  requested_goal: projection.coverage_goal,
                  status: 'in_progress',
                  completed: { count: 0, scopes: [] },
                  pending: { count: 1, scopes: ['workplanner_operation'] },
                  blocked: { count: 0, scopes: [] },
                  uncovered: { count: 1, scopes: ['workplanner_operation'] },
                }),
                next_cursor_json: null,
                completed_at: null,
                cancelled_at: null,
                updated_at: now,
              })
              .where('tenant_id', '=', input.tenantId)
              .where('id', '=', input.runId)
              .where('execution_strategy', '=', 'workplanner_v2')
              .where('workplanner_run_id', '=', fence.run.id)
              .returning('id')
              .executeTakeFirst()
            if (!projectionUpdated) {
              throw new Error('EVIDENCE_RESEARCH_AMEND_PROJECTION_CAS_FAILED')
            }
            await this.planner.supersedeEvidenceResearchScopeInTransaction(transaction, {
              tenantId: input.tenantId,
              runId: fence.run.id,
              expectedCurrentScopeRevision: currentRevision,
              scopeRevision: nextRevision,
              request: nextRequest as unknown as Record<string, unknown>,
            })
            acceptedScopeRevision = nextRevision
            acceptedScopeSnapshot.value = {
              revision: nextRevision,
              request: nextRequest,
              fingerprint: scopeFingerprint,
            }
            return true
          },
        })
        if (result.outcome === 'applied') {
          const snapshot = acceptedScopeSnapshot.value
          if (!snapshot) {
            throw new Error('EVIDENCE_RESEARCH_AMEND_SCOPE_SNAPSHOT_MISSING')
          }
          await transaction
            .insertInto('evidence_research_event')
            .values({
              id: result.receipt.commandId,
              tenant_id: input.tenantId,
              run_id: input.runId,
              event_type: 'scope_amended',
              progress_key: 'evidence_research.scope_amended',
              label: 'Evidence Research scope amended',
              status: 'running',
              detail: null,
              payload_json: jsonb({
                schema: 'sara.evidence-research.scope-revision.v1',
                scope_revision: snapshot.revision,
                scope_request: snapshot.request,
                scope_fingerprint: snapshot.fingerprint,
                control_receipt_id: result.receipt.commandId,
                expected_version: result.receipt.expectedVersion,
                accepted_version: result.receipt.acceptedVersion,
                request_key: result.receipt.requestKey,
                payload_hash: result.receipt.payloadHash,
              }),
              created_at: result.receipt.receivedAt,
            })
            .execute()
        }
        if (
          (result.outcome === 'applied' || result.outcome === 'replayed') &&
          acceptedPlannerStatus !== null &&
          !['partial', 'completed', 'failed', 'cancelled', 'timed_out'].includes(
            acceptedPlannerStatus
          )
        ) {
          const projection = lockedProjection.value
          if (!projection) throw new Error('EVIDENCE_RESEARCH_AMEND_BINDING_MISMATCH')
          const currentInput = record(projection.input_json)
          const revision =
            acceptedScopeRevision ||
            (typeof currentInput._scope_revision === 'number' &&
            Number.isSafeInteger(currentInput._scope_revision)
              ? currentInput._scope_revision
              : 0)
          const queueIntent = await queueOutbox.persistRequestInTransaction(transaction, {
            tenantId: input.tenantId,
            userId: projection.user_id ?? input.actorId,
            runId: existing.workplanner_run_id,
            intentKey: `amend-scope-${revision}`,
            trigger: 'recover',
          })
          queueIntentId = queueIntent.intent_id
        }
        return result
      })
    } catch (error) {
      if (error instanceof AddressedCommandAtomicApplyError) {
        throw new Error(`EVIDENCE_RESEARCH_AMEND_${error.code}`)
      }
      throw error
    }

    if (atomic.outcome === 'binding_error') {
      throw new Error('EVIDENCE_RESEARCH_AMEND_BINDING_MISMATCH')
    }
    if (atomic.outcome === 'not_applied') {
      throw new Error('EVIDENCE_RESEARCH_AMEND_TERMINAL')
    }
    if (atomic.outcome === 'rejected') {
      throw new Error(`EVIDENCE_RESEARCH_AMEND_${atomic.code}`)
    }
    const projection = lockedProjection.value
    if (!projection) throw new Error('EVIDENCE_RESEARCH_AMEND_BINDING_MISMATCH')

    const inputState = record(projection.input_json)
    if (acceptedScopeRevision === 0) {
      const storedRevision = inputState._scope_revision
      acceptedScopeRevision =
        typeof storedRevision === 'number' && Number.isSafeInteger(storedRevision)
          ? storedRevision
          : 0
    }
    if (queueIntentId) {
      await queueOutbox.deliverIntent({ tenantId: input.tenantId, intentId: queueIntentId })
    }
    return this.getRun(input.tenantId, input.runId)
  }

  async finishNow(input: {
    tenantId: string
    runId: string
    actorId: string
    requestKey: string
    expectedVersion: number
    authorizeCurrentOwner: (ownerId: string | null) => boolean | Promise<boolean>
  }) {
    const existing = await (this.db as any)
      .selectFrom('evidence_research_run')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .executeTakeFirst()
    if (!existing) return null
    if (
      existing.execution_strategy !== 'workplanner_v2' ||
      !existing.workplanner_run_id ||
      !existing.tool_broker_run_id
    ) {
      throw new Error('EVIDENCE_RESEARCH_FINISH_NOW_BINDING_MISMATCH')
    }

    const acceptedProjection: { value: EvidenceResearchRunRow | null } = { value: null }
    let queueIntentId: string | null = null
    const acceptedReceipt: { value: AddressedCommandReceipt | null } = { value: null }
    const queueOutbox = new WorkPlannerQueueOutboxService(getWorkPlannerQueue(), this.db)
    const finishNonce = crypto.createHash('sha256').update(input.requestKey).digest('hex')
    const finishMarkerId = crypto.randomUUID()
    let atomic:
      | Awaited<ReturnType<typeof applyAddressedCommandInTransaction>>
      | { outcome: 'binding_error' }
    try {
      atomic = await this.db.transaction().execute(async (transaction: any) => {
        const fence = await this.planner.lockEvidenceResearchFinishFenceInTransaction(
          transaction,
          input.tenantId,
          existing.workplanner_run_id
        )
        const broker = await this.brokerRuns.lockCancellationInTransaction(
          transaction,
          input.tenantId,
          existing.tool_broker_run_id
        )
        if (!broker || broker.surface !== 'chat' || !fence.run) {
          return { outcome: 'binding_error' as const }
        }

        const result = await applyAddressedCommandInTransaction({
          trx: transaction,
          tenantId: input.tenantId,
          targetOperationId: input.runId,
          sessionId: broker.agent_session_id ?? '',
          actorId: input.actorId,
          requestKey: input.requestKey,
          expectedVersion: input.expectedVersion,
          payload: { kind: 'finish_now' },
          authorize: async (trx, context) => {
            const current = await trx
              .selectFrom('evidence_research_run')
              .selectAll()
              .where('tenant_id', '=', input.tenantId)
              .where('id', '=', input.runId)
              .forUpdate()
              .executeTakeFirst()
            if (
              !current ||
              current.execution_strategy !== 'workplanner_v2' ||
              current.workplanner_run_id !== fence.run.id ||
              current.tool_broker_run_id !== broker.id ||
              fence.run.parent_broker_run_id !== broker.id ||
              context.operationId !== input.runId ||
              context.sessionId !== broker.agent_session_id ||
              !broker.agent_session_run_id ||
              context.session.sourceEntityType !== 'chat_thread' ||
              context.session.sourceEntityId !== current.thread_id
            ) {
              return false
            }
            const origin = await agentSessionRepository.readEvidenceResearchOperationOrigin(agentSessionRepository.agentSessionScope(input.tenantId, trx), { runId: broker.agent_session_run_id!, sessionId: broker.agent_session_id!, turnId: current.chat_turn_id, threadId: current.thread_id, sourceMessageId: current.source_message_id })
            if (!origin || !(await input.authorizeCurrentOwner(current.user_id))) return false
            acceptedProjection.value = current
            return true
          },
          apply: async () => {
            const projection = acceptedProjection.value
            if (!projection || projection.final_message_id) return false
            const changed = await this.planner.applyEvidenceResearchFinishNowInTransaction(
              transaction,
              fence,
              finishMarkerId
            )
            return changed
          },
        })
        if (result.outcome === 'applied') {
          const projection = acceptedProjection.value
          if (!projection) throw new Error('EVIDENCE_RESEARCH_FINISH_NOW_BINDING_MISMATCH')
          const intent = await queueOutbox.persistRequestInTransaction(transaction, {
            tenantId: input.tenantId,
            userId: projection.user_id ?? input.actorId,
            runId: existing.workplanner_run_id,
            intentKey: `finish-now-${finishNonce}`,
            trigger: 'recover',
          })
          queueIntentId = intent.intent_id
        }
        if (result.outcome === 'applied' || result.outcome === 'replayed') {
          acceptedReceipt.value = result.receipt
        }
        return result
      })
    } catch (error) {
      if (error instanceof AddressedCommandAtomicApplyError) {
        throw new Error(`EVIDENCE_RESEARCH_FINISH_NOW_${error.code}`)
      }
      throw error
    }

    if (atomic.outcome === 'binding_error') {
      throw new Error('EVIDENCE_RESEARCH_FINISH_NOW_BINDING_MISMATCH')
    }
    if (atomic.outcome === 'not_applied') {
      throw new Error('EVIDENCE_RESEARCH_FINISH_NOW_TERMINAL')
    }
    if (atomic.outcome === 'rejected') {
      throw new Error(`EVIDENCE_RESEARCH_FINISH_NOW_${atomic.code}`)
    }
    const projection = acceptedProjection.value
    const controlReceipt = acceptedReceipt.value
    if (!projection || !controlReceipt) {
      throw new Error('EVIDENCE_RESEARCH_FINISH_NOW_BINDING_MISMATCH')
    }
    if (queueIntentId) {
      await queueOutbox.deliverIntent({ tenantId: input.tenantId, intentId: queueIntentId })
    }
    return { run: await this.getRun(input.tenantId, input.runId), receipt: controlReceipt }
  }

  async provideInput(input: {
    tenantId: string
    runId: string
    actorId: string
    requestKey: string
    expectedVersion: number
    inputRequestId: string
    text: string
    authorizeCurrentOwner: (ownerId: string | null) => boolean | Promise<boolean>
  }) {
    const existing = await (this.db as any)
      .selectFrom('evidence_research_run')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .executeTakeFirst()
    if (!existing) return null
    if (
      existing.execution_strategy !== 'workplanner_v2' ||
      !existing.workplanner_run_id ||
      !existing.tool_broker_run_id
    ) {
      throw new Error('EVIDENCE_RESEARCH_PROVIDE_INPUT_BINDING_MISMATCH')
    }

    const lockedProjection: { value: EvidenceResearchRunRow | null } = { value: null }
    const acceptedReceipt: { value: AddressedCommandReceipt | null } = { value: null }
    const resolvedWaitEvent: { value: unknown } = { value: null }
    let queueIntentId: string | null = null
    const queueOutbox = new WorkPlannerQueueOutboxService(getWorkPlannerQueue(), this.db)
    let atomic:
      | Awaited<ReturnType<typeof applyAddressedCommandInTransaction>>
      | { outcome: 'binding_error' }
    try {
      atomic = await this.db.transaction().execute(async (transaction: any) => {
        const fence = await this.planner.lockEvidenceResearchFinishFenceInTransaction(
          transaction,
          input.tenantId,
          existing.workplanner_run_id
        )
        const broker = await this.brokerRuns.lockCancellationInTransaction(
          transaction,
          input.tenantId,
          existing.tool_broker_run_id
        )
        if (!broker || broker.surface !== 'chat' || !fence.run) {
          return { outcome: 'binding_error' as const }
        }
        const brokerSessionId = broker.agent_session_id
        const brokerAgentSessionRunId = broker.agent_session_run_id
        if (
          typeof brokerSessionId !== 'string' ||
          brokerSessionId.length === 0 ||
          typeof brokerAgentSessionRunId !== 'string' ||
          brokerAgentSessionRunId.length === 0
        ) {
          return { outcome: 'binding_error' as const }
        }

        const verifyCurrentOperation = async (trx: any, context: any) => {
          const current = await trx
            .selectFrom('evidence_research_run')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', input.runId)
            .forUpdate()
            .executeTakeFirst()
          if (
            !current ||
            current.execution_strategy !== 'workplanner_v2' ||
            current.workplanner_run_id !== fence.run.id ||
            current.tool_broker_run_id !== broker.id ||
            fence.run.parent_broker_run_id !== broker.id ||
            context.operationId !== input.runId ||
            typeof current.thread_id !== 'string' ||
            current.thread_id.length === 0 ||
            context.sessionId !== brokerSessionId ||
            context.session.sourceEntityType !== 'chat_thread' ||
            context.session.sourceEntityId !== current.thread_id
          ) {
            return false
          }
          const origin = await agentSessionRepository.readEvidenceResearchOperationOrigin(agentSessionRepository.agentSessionScope(input.tenantId, trx), { runId: brokerAgentSessionRunId, sessionId: brokerSessionId, turnId: current.chat_turn_id, threadId: current.thread_id, sourceMessageId: current.source_message_id })
          if (!origin || !(await input.authorizeCurrentOwner(current.user_id))) return false
          lockedProjection.value = current
          return true
        }

        const result = await applyAddressedCommandInTransaction({
          trx: transaction,
          tenantId: input.tenantId,
          targetOperationId: input.runId,
          sessionId: brokerSessionId,
          actorId: input.actorId,
          requestKey: input.requestKey,
          expectedVersion: input.expectedVersion,
          payload: {
            kind: 'provide_input',
            inputRequestId: input.inputRequestId,
            text: input.text,
          },
          authorize: verifyCurrentOperation,
          authorizeReplay: async (_trx, context, receipt) =>
            receipt.kind === 'provide_input' && verifyCurrentOperation(transaction, context),
          apply: async () => {
            const projection = lockedProjection.value
            const threadId = projection?.thread_id
            if (
              !projection ||
              typeof threadId !== 'string' ||
              threadId.length === 0 ||
              !fence.run.parent_broker_run_id
            ) {
              throw new Error('EVIDENCE_RESEARCH_PROVIDE_INPUT_BINDING_MISMATCH')
            }
            const persistedInput = record(projection.input_json)
            const scopeRevision =
              persistedInput._scope_revision === undefined ? 0 : persistedInput._scope_revision
            if (
              typeof scopeRevision !== 'number' ||
              !Number.isSafeInteger(scopeRevision) ||
              scopeRevision < 0
            ) {
              throw new Error('EVIDENCE_RESEARCH_PROVIDE_INPUT_SCOPE_INVALID')
            }
            const accepted = await this.planner.applyEvidenceResearchInputInTransaction(
              transaction,
              fence,
              {
                tenantId: input.tenantId,
                researchRunId: input.runId,
                brokerRunId: broker.id,
                sessionId: brokerSessionId,
                agentSessionRunId: brokerAgentSessionRunId,
                threadId,
                expectedSessionVersion: input.expectedVersion,
                acceptedSessionVersion: input.expectedVersion + 1,
                scopeRevision,
                inputRequestId: input.inputRequestId,
                requestKey: input.requestKey,
                text: input.text,
              }
            )
            resolvedWaitEvent.value = accepted.resolvedWaitEvent
            if (accepted.shouldResume) {
              const intent = await queueOutbox.persistRequestInTransaction(transaction, {
                tenantId: input.tenantId,
                userId: projection.user_id ?? input.actorId,
                runId: fence.run.id,
                intentKey: `input-${input.inputRequestId}`,
                trigger: 'recover',
              })
              queueIntentId = intent.intent_id
            }
            return true
          },
        })
        if (result.outcome === 'applied' || result.outcome === 'replayed') {
          acceptedReceipt.value = result.receipt
        }
        return result
      })
    } catch (error) {
      if (error instanceof AddressedCommandAtomicApplyError) {
        throw new Error(`EVIDENCE_RESEARCH_PROVIDE_INPUT_${error.code}`)
      }
      if (error instanceof Error && error.message === 'WORKPLANNER_INPUT_REQUEST_STALE') {
        throw new Error('EVIDENCE_RESEARCH_PROVIDE_INPUT_INPUT_REQUEST_STALE')
      }
      throw error
    }

    if (atomic.outcome === 'binding_error') {
      throw new Error('EVIDENCE_RESEARCH_PROVIDE_INPUT_BINDING_MISMATCH')
    }
    if (atomic.outcome === 'not_applied') {
      throw new Error('EVIDENCE_RESEARCH_PROVIDE_INPUT_NOT_APPLIED')
    }
    if (atomic.outcome === 'rejected') {
      throw new Error(`EVIDENCE_RESEARCH_PROVIDE_INPUT_${atomic.code}`)
    }
    const projection = lockedProjection.value
    const controlReceipt = acceptedReceipt.value
    if (!projection || !controlReceipt) {
      throw new Error('EVIDENCE_RESEARCH_PROVIDE_INPUT_BINDING_MISMATCH')
    }
    if (resolvedWaitEvent.value) {
      const { fanoutRuntimeEvent, createRuntimeEventFanoutErrorReporter } =
        await import('../ai-employees/canonical/runtime/emitRuntimeEvent')
      const { createRuntimeEventDualWriteFanout } =
        await import('../ai-employees/canonical/runtime/runtimeEventDualWrite')
      await fanoutRuntimeEvent(resolvedWaitEvent.value as any, {
        fanout: createRuntimeEventDualWriteFanout(this.db),
        onFanoutError: createRuntimeEventFanoutErrorReporter('workplanner_input_wait_resolved'),
      })
    }
    if (queueIntentId) {
      await queueOutbox.deliverIntent({ tenantId: input.tenantId, intentId: queueIntentId })
    }
    const run = await this.getRun(input.tenantId, input.runId)
    return {
      run,
      receipt: controlReceipt,
    }
  }

  async cancel(input: {
    tenantId: string
    runId: string
    actorId?: string
    requestKey?: string
    authorizeCurrentOwner?: (ownerId: string | null) => boolean | Promise<boolean>
  }) {
    const existing = await (this.db as any)
      .selectFrom('evidence_research_run')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .executeTakeFirst()
    if (existing?.execution_strategy === 'workplanner_v2' && existing.workplanner_run_id) {
      if (
        existing.tool_broker_run_id == null &&
        existing.chat_turn_id != null &&
        existing.thread_id != null &&
        input.actorId &&
        input.requestKey &&
        input.authorizeCurrentOwner
      ) {
        throw new Error('EVIDENCE_RESEARCH_CANCEL_BINDING_MISMATCH')
      }
      if (
        existing.tool_broker_run_id &&
        input.actorId &&
        input.requestKey &&
        input.authorizeCurrentOwner
      ) {
        let bindingVerified = false
        let atomic:
          | Awaited<ReturnType<typeof applyAddressedCommandInTransaction>>
          | {
              outcome: 'unbound' | 'binding_error'
            }
        try {
          atomic = await this.db.transaction().execute(async (transaction: any) => {
            const fence = await this.planner.lockCancellationFenceInTransaction(
              transaction,
              input.tenantId,
              existing.workplanner_run_id
            )
            const broker = await this.brokerRuns.lockCancellationInTransaction(
              transaction,
              input.tenantId,
              existing.tool_broker_run_id
            )
            if (!broker || !fence?.run) return { outcome: 'binding_error' as const }
            if (broker.surface !== 'chat') return { outcome: 'unbound' as const }

            return applyAddressedCommandInTransaction({
              trx: transaction,
              tenantId: input.tenantId,
              targetOperationId: input.runId,
              sessionId: broker.agent_session_id ?? '',
              actorId: input.actorId!,
              requestKey: input.requestKey!,
              payload: { kind: 'cancel', reason: 'Evidence Research cancellation requested.' },
              authorize: async (trx, context) => {
                const current = await trx
                  .selectFrom('evidence_research_run')
                  .selectAll()
                  .where('tenant_id', '=', input.tenantId)
                  .where('id', '=', input.runId)
                  .executeTakeFirst()
                if (
                  !current ||
                  current.execution_strategy !== 'workplanner_v2' ||
                  current.workplanner_run_id !== fence.run.id ||
                  current.tool_broker_run_id !== broker.id ||
                  fence.run.parent_broker_run_id !== broker.id ||
                  context.operationId !== input.runId ||
                  context.sessionId !== broker.agent_session_id ||
                  !broker.agent_session_run_id ||
                  context.session.sourceEntityType !== 'chat_thread' ||
                  context.session.sourceEntityId !== current.thread_id
                ) {
                  return false
                }
                const origin = await agentSessionRepository.readEvidenceResearchOperationOrigin(agentSessionRepository.agentSessionScope(input.tenantId, trx), { runId: broker.agent_session_run_id!, sessionId: broker.agent_session_id!, turnId: current.chat_turn_id, threadId: current.thread_id, sourceMessageId: current.source_message_id })
                bindingVerified = Boolean(origin)
                if (!bindingVerified) return false
                return input.authorizeCurrentOwner!(current.user_id)
              },
              apply: async () => {
                if (
                  ['partial', 'completed', 'failed', 'cancelled', 'timed_out'].includes(
                    fence.run.status
                  ) ||
                  ['partial', 'completed', 'failed', 'cancelled', 'timed_out'].includes(
                    broker.status
                  )
                ) {
                  return false
                }
                await this.planner.markCancellationRequestedInTransaction(transaction, fence)
                await this.brokerRuns.requestCancellationInTransaction(transaction, broker)
                return true
              },
            })
          })
        } catch (error) {
          if (error instanceof AddressedCommandAtomicApplyError) {
            throw new Error(`EVIDENCE_RESEARCH_CANCEL_${error.code}`)
          }
          throw error
        }

        if (atomic.outcome === 'binding_error') {
          throw new Error('EVIDENCE_RESEARCH_CANCEL_BINDING_MISMATCH')
        } else if (atomic.outcome === 'unbound') {
          // Explicit non-chat/legacy WorkPlanner operations retain their established behavior.
        } else if (atomic.outcome === 'not_applied') {
          return this.getRun(input.tenantId, input.runId)
        } else if (atomic.outcome === 'rejected') {
          if (!bindingVerified) {
            throw new Error('EVIDENCE_RESEARCH_CANCEL_BINDING_MISMATCH')
          }
          if (atomic.code === 'CONTROL_NOT_AUTHORIZED') {
            throw new Error('EVIDENCE_RESEARCH_CANCEL_ACCESS_REVOKED')
          }
          throw new Error(`EVIDENCE_RESEARCH_CANCEL_${atomic.code}`)
        } else if (atomic.outcome === 'applied' || atomic.outcome === 'replayed') {
          const planner = await this.planner.requestCancellation(
            input.tenantId,
            existing.workplanner_run_id
          )
          await this.workPlannerStore.projectWorkPlannerRun({
            tenantId: input.tenantId,
            runId: input.runId,
            plannerStatus: 'cancelled',
            statusMessage: 'Research was cancelled before final delivery.',
            coverage: planner.coverage,
          })
          await this.workPlannerHandoff.deliverForRun({
            tenantId: input.tenantId,
            runId: existing.workplanner_run_id,
          })
          return this.getRun(input.tenantId, input.runId)
        }
      }
      if (existing.tool_broker_run_id) {
        const brokerCancellation = await this.brokerRuns.requestCancellation(
          input.tenantId,
          existing.tool_broker_run_id
        )
        if (
          brokerCancellation.status !== 'cancel_requested' &&
          brokerCancellation.status !== 'cancelled'
        ) {
          const unchanged = await this.db
            .selectFrom('evidence_research_run')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', input.runId)
            .executeTakeFirst()
          return unchanged ? withEvidenceResearchRunDisplay(unchanged) : unchanged
        }
        const planner = await this.planner.requestCancellation(
          input.tenantId,
          existing.workplanner_run_id
        )
        await this.workPlannerStore.projectWorkPlannerRun({
          tenantId: input.tenantId,
          runId: input.runId,
          plannerStatus: 'cancelled',
          statusMessage: 'Research was cancelled before final delivery.',
          coverage: planner.coverage,
        })
        await this.workPlannerHandoff.deliverForRun({
          tenantId: input.tenantId,
          runId: existing.workplanner_run_id,
        })
      } else {
        const planner = await this.planner.requestCancellation(
          input.tenantId,
          existing.workplanner_run_id
        )
        await this.workPlannerStore.projectWorkPlannerRun({
          tenantId: input.tenantId,
          runId: input.runId,
          plannerStatus: planner.status,
          statusMessage: planner.status_message,
          coverage: planner.coverage,
        })
      }
      const projected = await this.db
        .selectFrom('evidence_research_run')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .executeTakeFirst()
      return projected ? withEvidenceResearchRunDisplay(projected) : projected
    }
    const now = new Date()
    const run = await this.db
      .updateTable('evidence_research_run')
      .set({
        status: 'cancelled',
        status_message: 'Research was cancelled.',
        progress_key: 'cancelled',
        progress_label: 'Research cancelled',
        cancelled_at: now,
        completed_at: now,
        updated_at: now,
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .where('status', 'not in', ['completed', 'completed_with_warnings', 'failed', 'cancelled'])
      .returningAll()
      .executeTakeFirst()
    if (!run) {
      return this.getRun(input.tenantId, input.runId)
    }
    if (run.thread_id) {
      await this.db
        .updateTable('chat_threads')
        .set({ agent_status: 'idle', agent_status_updated_at: now, updated_at: now })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', run.thread_id)
        .execute()
    }
    await this.recordEvent({
      tenantId: input.tenantId,
      runId: input.runId,
      eventType: 'cancelled',
      progressKey: 'cancelled',
      label: 'Research cancelled',
      status: 'cancelled',
      detail: null,
      payload: {},
    }).catch(() => undefined)
    return withEvidenceResearchRunDisplay(run)
  }

  async createExport(input: {
    tenantId: string
    userId: string
    runId: string
    formats: EvidenceReportFormat[]
  }) {
    const run = await this.getRun(input.tenantId, input.runId)
    if (!run) {
      throw new Error('Evidence research run not found')
    }
    const markdown = (run.report_markdown || '').trim()
    if (!markdown) {
      throw new Error('Evidence research run does not have report markdown yet')
    }

    const report = await evidenceReportService.create({
      tenantId: input.tenantId,
      userId: input.userId,
      agentId: input.userId,
      title: `Evidence Research: ${truncate(run.question, 90)}`,
      markdown,
      formats: input.formats,
      // `sources_json` also projects previously generated report artifacts.
      // Feeding those result links back into report generation changes the
      // Markdown checksum on every click and recursively creates new Notes and
      // PDFs. Only original evidence sources belong in the export input.
      sources: normalizeEvidenceExportSources(run.sources_json),
      status: 'final',
    })

    await this.db
      .updateTable('evidence_research_run')
      .set({
        report_note_id: report.report.note_id,
        report_pdf_asset_id: report.report.pdf_asset_id,
        sources_json: jsonb(report.sources),
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .execute()

    await this.recordEvent({
      tenantId: input.tenantId,
      runId: input.runId,
      eventType: 'exported',
      progressKey: 'exported',
      label: 'Created evidence report export',
      status: run.status,
      detail: null,
      payload: {
        formats: input.formats,
        note_id: report.report.note_id,
        pdf_asset_id: report.report.pdf_asset_id,
      },
    })

    return report
  }

  private async ensureHandoffMessage(input: {
    tenantId: string
    threadId: string
    run: EvidenceResearchRunRow
  }) {
    if (input.run.handoff_message_id) {
      const existing = await this.db
        .selectFrom('chat_messages')
        .selectAll()
        .where('id', '=', input.run.handoff_message_id)
        .executeTakeFirst()
      if (existing) return existing
    }

    const now = new Date()
    const messageId = deterministicHandoffMessageId(input.run.id)
    await this.db
      .insertInto('chat_messages')
      .values({
        id: messageId,
        thread_id: input.threadId,
        role: 'system',
        content: null,
        reasoning_content: null,
        used_snippets: null,
        sources: jsonb([{ kind: 'evidence_research_run', research_run_id: input.run.id }]),
        ...evidenceResearchHandoffSemanticFields(input.run.id),
        message_params: withChatSender(evidenceResearchHandoffSemanticFields(input.run.id).message_params, { class: 'machine' }),
        agent_session_id: null,
        agent_session_run_id: null,
        created_at: now,
      })
      .onConflict((conflict) => conflict.column('id').doNothing())
      .execute()

    const message = await this.db
      .selectFrom('chat_messages')
      .selectAll()
      .where('id', '=', messageId)
      .where('thread_id', '=', input.threadId)
      .executeTakeFirstOrThrow()

    await this.attachRunToMessage({
      tenantId: input.tenantId,
      messageId: message.id,
      runId: input.run.id,
    })
    return message
  }

  private async finalizeFailedRun(input: { tenantId: string; runId: string; message: string }) {
    return this.db.transaction().execute(async (transaction) => {
      const now = new Date()
      const failedRun = await transaction
        .updateTable('evidence_research_run')
        .set({
          status: 'failed',
          status_message: input.message,
          progress_key: 'failed',
          progress_label: 'Research failed',
          error_json: jsonb({ message: input.message }),
          completed_at: now,
          updated_at: now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .where('status', 'not in', ['completed', 'completed_with_warnings', 'failed', 'cancelled'])
        .returningAll()
        .executeTakeFirst()
      if (!failedRun) return null

      let finalMessage = null
      if (failedRun.thread_id) {
        finalMessage = await transaction
          .insertInto('chat_messages')
          .values({
            id: crypto.randomUUID(),
            thread_id: failedRun.thread_id,
            role: 'system',
            ...runFailedSemanticFields('research_not_started'),
            content: buildFailureContent({
              question: failedRun.question,
              message: input.message,
            }),
            reasoning_content: null,
            used_snippets: null,
            sources: jsonb([{ kind: 'evidence_research_run', research_run_id: failedRun.id }]),
            message_params: withChatSender(runFailedSemanticFields('research_not_started').message_params, { class: 'machine' }),
            agent_session_id: null,
            agent_session_run_id: null,
            created_at: now,
          })
          .returningAll()
          .executeTakeFirstOrThrow()
        await transaction
          .insertInto('chat_message_attachments')
          .values({
            id: crypto.randomUUID(),
            tenant_id: input.tenantId,
            message_id: finalMessage.id,
            type: 'evidence_research',
            ref_id: input.runId,
            created_at: now,
          })
          .onConflict((conflict) => conflict.columns(['message_id', 'type', 'ref_id']).doNothing())
          .execute()
        await transaction
          .updateTable('evidence_research_run')
          .set({ final_message_id: finalMessage.id, updated_at: now })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.runId)
          .execute()
        await transaction
          .updateTable('chat_threads')
          .set({ updated_at: now, agent_status: 'idle', agent_status_updated_at: now })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', failedRun.thread_id)
          .execute()
      }

      return { run: withEvidenceResearchRunDisplay(failedRun), finalMessage }
    })
  }

  private async attachRunToMessage(input: { tenantId: string; messageId: string; runId: string }) {
    await this.db
      .insertInto('chat_message_attachments')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        message_id: input.messageId,
        type: 'evidence_research',
        ref_id: input.runId,
        created_at: new Date(),
      })
      .onConflict((oc) => oc.columns(['message_id', 'type', 'ref_id']).doNothing())
      .execute()
  }

  private async recordEvent(input: {
    tenantId: string
    runId: string
    eventType: string
    progressKey: string | null
    label: string
    status: string
    detail: string | null
    payload: Record<string, unknown>
  }) {
    await this.db
      .insertInto('evidence_research_event')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        run_id: input.runId,
        event_type: input.eventType,
        progress_key: input.progressKey,
        label: input.label,
        status: input.status,
        detail: input.detail,
        payload_json: jsonb(evidenceResearchEventPersistencePayload(input.payload)),
        created_at: new Date(),
      })
      .execute()
  }
}

export const evidenceResearchRunService = new EvidenceResearchRunService()
