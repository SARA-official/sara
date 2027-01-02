import { agentSessionScope, getWorkPlannerChatOriginRun, getWorkPlannerCompletedChatOriginRun, getWorkPlannerDeliveryOriginRun, getWorkPlannerDeliveryParentSession, getWorkPlannerResearchOriginIdentity, getWorkPlannerResearchParentRun, getWorkPlannerResearchParentSession, listWorkPlannerDeliveryReceiptRunsPage, listWorkPlannerReadyHandoffsPage, lockWorkPlannerResearchChildRun, lockWorkPlannerResearchChildSession, repairWorkPlannerFinalMessageBacklinks } from '../db/repositories/agentSession'
import { sql, type Kysely } from 'kysely'

import { getDatabase } from '../config/database'
import { NotificationService } from '../services/NotificationService'
import { ChatService } from '../services/ChatService'
import {
  updateSessionState,
  updateRunStopState,
} from '../ai-employees/canonical/runtime/run/sessionRunState'
import { supersedeTerminalSubprocessTimerWakeCauses } from '../ai-employees/canonical/runtime/SessionWakeInbox'
import { WaitRequestService } from '../ai-employees/canonical/runtime/WaitRequestService'
import { processDueSubprocessResultDeliveries } from '../ai-employees/canonical/subprocess/resultDelivery'
import { requeueParentTerminalDeadlineSubprocessDeliveryInTransaction } from '../ai-employees/canonical/subprocess/resultPersistence'
import {
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID,
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION,
  evidenceResearchChildBindingSchema,
} from '../ai-employees/canonical/subprocess/contracts'
import { chatSubprocessResultDeliveryReceiptSchema } from '../ai-employees/canonical/subprocess/resultPendingInput'
import {
  commitResearchChildTerminalResultInTransaction,
  researchChildTerminalResultId,
  validateResearchChildExpectedOutput,
} from '../ai-employees/canonical/subprocess/childTerminalization'
import { subprocessResultJsonSchema } from '../ai-employees/canonical/subprocess/boundedJson'
import {
  ChatTurnLifecycleService,
  type ChatBackgroundResumeResult,
  terminalChatSubprocessReceiptRunId,
} from '../services/chat/ChatTurnLifecycleService'
import { collectStoppedChatReply, supersedeBackgroundHandoff } from '../services/chat/chatSemanticMessages'
import { normalizeEvidenceResearchDeliveryText } from '../services/evidence-research/ResearchSynthesisSelection'
import { EvidenceResearchStore } from './EvidenceResearchStore'
import { readEvidenceResearchChatReport, isEvidenceResearchReportRecoveryInScope,
  EVIDENCE_RESEARCH_REPORT_RECOVERY_EXCEPTION, EVIDENCE_RESEARCH_REPORT_RECOVERY_FROM } from './EvidenceResearchChatReport'
import { resolveEvidenceSources, resolveEvidenceResearchGapIdentities } from './EvidenceSourceResolution'
import { EmailRetrievalGatewayService } from '../services/retrieval/EmailRetrievalGatewayService'
import { canonicalJson } from '../toolbroker/capabilities/CapabilityGraphContracts'
import {
  caseResearchRereadDisclosure,
  parseCaseResearchRereadMetadata,
} from '../toolbroker/CaseResearchBrokerService'
import {
  toolBrokerRereadNotice,
  type ToolBrokerRereadNotice,
} from '../toolbroker/ToolBrokerFreshReplay'
import { ToolBrokerRunService, type ToolBrokerRunStatus } from '../toolbroker/ToolBrokerRunService'
import {
  ToolBrokerBriefSourceAuthority,
  type ToolBrokerBriefSourceAuthorityPorts,
} from '../toolbroker/ToolBrokerBriefSourceAuthority'
import { ToolBrokerBriefBrokerService } from '../toolbroker/ToolBrokerBriefBrokerService'
import { ToolBrokerService } from '../toolbroker/ToolBrokerService'
import type { ToolBrokerIntent } from '../toolbroker/types'
import { CASE_RESEARCH_CAPABILITY_ID } from './CaseResearchPlanBuilder'
import {
  buildToolBrokerBriefPlan,
  TOOL_BROKER_BRIEF_CAPABILITY_ID,
  type ToolBrokerBriefEmailRequest,
  type ToolBrokerBriefPlanInput,
  type ToolBrokerBriefSourceRequest,
} from './ToolBrokerBriefPlanBuilder'
import {
  parseToolBrokerBriefSourceScopeFactsList,
  TOOL_BROKER_BRIEF_RESULT_SCHEMA,
  type ToolBrokerBriefSourceScopeFacts,
} from './ToolBrokerBriefNodeExecutors'
import { EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA } from './EvidenceResearchWorkPlannerNodeExecutors'
import { WorkPlannerService } from './WorkPlannerService'
import type { WorkPlannerRunStatus } from './types'

const HANDOFF_READY_STATUSES = new Set<WorkPlannerRunStatus>([
  'partial',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
])
const TERMINAL_BROKER_STATUSES = new Set<ToolBrokerRunStatus>([
  'partial',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
])
const WORKPLANNER_DEPENDENCY_WAIT_SCHEMA =
  'sara.agent-session-wait.workplanner-dependency.v1' as const

export interface WorkPlannerChatHandoffResult {
  kind:
    | 'delivered'
    | 'owner_inbox_only'
    | 'queued'
    | 'already_delivered'
    | 'cancelled'
    | 'not_ready'
    | 'not_linked'
    | 'missing'
  workplanner_run_id: string
  broker_run_id: string | null
  chat: ChatBackgroundResumeResult | null
}

function brokerTerminalStatus(status: WorkPlannerRunStatus): ToolBrokerRunStatus {
  if (status === 'completed') return 'completed'
  if (status === 'partial') return 'partial'
  if (status === 'cancelled') return 'cancelled'
  if (status === 'timed_out') return 'timed_out'
  return 'failed'
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function isExactDeadlineFailureEnvelope(value: unknown, researchRunId: string): boolean {
  const envelope = record(value)
  const allowedKeys = ['reason_code', 'schema', 'status']
  if (Object.hasOwn(envelope, 'research_run_ref')) allowedKeys.push('research_run_ref')
  return (
    Object.keys(envelope).sort().join('\0') === allowedKeys.sort().join('\0') &&
    envelope.schema === 'sara.evidence-research.child-terminal-failure.v1' &&
    envelope.status === 'deadline_exceeded' &&
    envelope.reason_code === 'dispatch_deadline_exceeded' &&
    (!Object.hasOwn(envelope, 'research_run_ref') ||
      envelope.research_run_ref === `evidence_research_run:${researchRunId}`)
  )
}

function boundedText(value: unknown, maximum = 2_000): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, maximum) : null
}

function boundedStrings(value: unknown, maximum = 32): string[] {
  if (!Array.isArray(value)) return []
  return [
    ...new Set(
      value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim().slice(0, 2_000))
        .filter(Boolean)
    ),
  ].slice(0, maximum)
}

function hasOwn(value: unknown, key: string): boolean {
  return Boolean(value && typeof value === 'object' && Object.hasOwn(value, key))
}

function exactChildBindingMatches(value: unknown, expected: unknown): boolean {
  const parsed = evidenceResearchChildBindingSchema.safeParse(value)
  const expectedParsed = evidenceResearchChildBindingSchema.safeParse(expected)
  return Boolean(
    parsed.success &&
    expectedParsed.success &&
    canonicalJson(parsed.data) === canonicalJson(expectedParsed.data)
  )
}

function workPlannerDependencyFromWait(value: unknown): Record<string, unknown> | null {
  const payload = record(value)
  const dependency = record(payload.workplanner_dependency)
  return dependency.schema === WORKPLANNER_DEPENDENCY_WAIT_SCHEMA ? dependency : null
}

function isEvidenceResearchFinalPack(value: unknown, researchRunId: string): boolean {
  const pack = record(value)
  const coverage = record(pack.coverage)
  const countScopes = (candidate: unknown): boolean => {
    const bucket = record(candidate)
    return (
      Number.isSafeInteger(bucket.count) &&
      (bucket.count as number) >= 0 &&
      Array.isArray(bucket.scopes) &&
      bucket.scopes.every((scope) => typeof scope === 'string' && scope.trim().length > 0)
    )
  }
  const expectedRunRef = `evidence_research_run:${researchRunId}`
  const knownFields = new Set([
    'schema',
    'status',
    'stop_reason',
    'research_run_ref',
    'dossier_ref',
    'coverage_goal',
    'answer',
    'evidence_refs',
    'coverage',
    'limitations',
  ])
  return (
    pack.schema === EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA &&
    ['partial', 'completed'].includes(String(pack.status)) &&
    (pack.stop_reason === undefined || pack.stop_reason === 'user_requested_finish_now') &&
    Object.keys(pack).every((key) => knownFields.has(key)) &&
    pack.research_run_ref === expectedRunRef &&
    pack.dossier_ref === expectedRunRef &&
    ['targeted', 'sufficient', 'exhaustive'].includes(String(pack.coverage_goal)) &&
    typeof pack.answer === 'string' &&
    Boolean(pack.answer.trim()) &&
    Array.isArray(pack.evidence_refs) &&
    pack.evidence_refs.every((ref) => typeof ref === 'string' && ref.trim().length > 0) &&
    Array.isArray(pack.limitations) &&
    pack.limitations.every((limitation) => typeof limitation === 'string') &&
    ['complete', 'partial', 'blocked', 'in_progress', 'not_started'].includes(
      String(coverage.status)
    ) &&
    ['targeted', 'sufficient', 'exhaustive'].includes(String(coverage.requested_goal)) &&
    countScopes(coverage.completed) &&
    countScopes(coverage.pending) &&
    countScopes(coverage.blocked) &&
    countScopes(coverage.uncovered) &&
    Array.isArray(coverage.next_cursors) &&
    coverage.next_cursors.every((cursor) => {
      const candidate = record(cursor)
      return (
        typeof candidate.node_key === 'string' &&
        candidate.node_key.trim().length > 0 &&
        candidate.checkpoint !== null &&
        typeof candidate.checkpoint === 'object' &&
        !Array.isArray(candidate.checkpoint)
      )
    })
  )
}

function validateEvidenceResearchFinalPack(input: {
  output: unknown
  researchRunId: string
  expectedOutputSchema: Record<string, unknown>
}): boolean {
  return (
    isEvidenceResearchFinalPack(input.output, input.researchRunId) &&
    subprocessResultJsonSchema.safeParse(input.output).success &&
    validateResearchChildExpectedOutput({
      expectedOutputSchema: input.expectedOutputSchema,
      output: input.output,
    }).valid
  )
}

function briefRereadDisclosure(value: unknown): ToolBrokerRereadNotice | null {
  const plan = record(value)
  if (plan.fresh_reexecution === undefined) return null
  const candidate = record(plan.fresh_reexecution)
  if (
    typeof candidate.re_read_at !== 'string' ||
    candidate.stored_result_reused !== false ||
    typeof candidate.message !== 'string'
  ) {
    throw new Error('Background brief fresh-read disclosure is malformed.')
  }
  let canonical: ToolBrokerRereadNotice
  try {
    canonical = toolBrokerRereadNotice(candidate.re_read_at)
  } catch {
    throw new Error('Background brief fresh-read disclosure is malformed.')
  }
  if (candidate.message !== canonical.message) {
    throw new Error('Background brief fresh-read disclosure is malformed.')
  }
  return canonical
}

function briefFreshRecoveryRequestedAt(value: unknown): string | null {
  const metadata = record(record(value).metadata)
  const fields = [
    metadata.brief_fresh_recovery_schema,
    metadata.brief_fresh_recovery_generation,
    metadata.predecessor_workplanner_run_id,
    metadata.fresh_reexecution_requested_at,
  ]
  if (fields.every((field) => field === undefined)) return null
  if (
    metadata.brief_fresh_recovery_schema !== 'sara.toolbroker.brief-fresh-recovery.v1' ||
    !Number.isSafeInteger(metadata.brief_fresh_recovery_generation) ||
    (metadata.brief_fresh_recovery_generation as number) < 1 ||
    typeof metadata.predecessor_workplanner_run_id !== 'string' ||
    !metadata.predecessor_workplanner_run_id.trim() ||
    typeof metadata.fresh_reexecution_requested_at !== 'string'
  ) {
    throw new Error('Background brief fresh-recovery metadata is malformed.')
  }
  try {
    toolBrokerRereadNotice(metadata.fresh_reexecution_requested_at)
  } catch {
    throw new Error('Background brief fresh-recovery metadata is malformed.')
  }
  return metadata.fresh_reexecution_requested_at
}

function briefTerminalReplayRequestedAt(value: unknown): string | null {
  const plan = record(value)
  if (plan.terminal_replay === undefined) return null
  const replay = record(plan.terminal_replay)
  const expectedKeys = [
    'generation',
    'predecessor_broker_run_id',
    'predecessor_workplanner_run_id',
    'requested_at',
    'schema',
  ]
  if (
    Object.keys(replay).sort().join('\u0000') !== expectedKeys.join('\u0000') ||
    replay.schema !== 'sara.toolbroker.brief-terminal-replay.v1' ||
    typeof replay.predecessor_broker_run_id !== 'string' ||
    !replay.predecessor_broker_run_id.trim() ||
    replay.predecessor_broker_run_id.trim() !== replay.predecessor_broker_run_id ||
    typeof replay.predecessor_workplanner_run_id !== 'string' ||
    !replay.predecessor_workplanner_run_id.trim() ||
    replay.predecessor_workplanner_run_id.trim() !== replay.predecessor_workplanner_run_id ||
    !Number.isSafeInteger(replay.generation) ||
    (replay.generation as number) < 1 ||
    typeof replay.requested_at !== 'string'
  ) {
    throw new Error('Background brief terminal-replay metadata is malformed.')
  }
  try {
    toolBrokerRereadNotice(replay.requested_at)
  } catch {
    throw new Error('Background brief terminal-replay metadata is malformed.')
  }
  return replay.requested_at
}

function terminalHandoffWorkPlannerBinding(
  value: unknown
): { kind: 'bound'; runId: string } | { kind: 'missing' } | { kind: 'conflict' } {
  const broker = record(value)
  const resultRunId = boundedText(record(broker.result_json).workplanner_run_id, 128)
  const metricsRunId = boundedText(record(broker.metrics_json).terminal_workplanner_run_id, 128)
  if (resultRunId && metricsRunId && resultRunId !== metricsRunId) return { kind: 'conflict' }
  const runId = resultRunId ?? metricsRunId
  return runId ? { kind: 'bound', runId } : { kind: 'missing' }
}

function terminalHandoffWorkPlannerRunId(value: unknown): string | null {
  const binding = terminalHandoffWorkPlannerBinding(value)
  return binding.kind === 'bound' ? binding.runId : null
}

function briefSourceUnavailableIsBindingFailure(reason: string): boolean {
  return reason === 'nested_run_requester_mismatch' || reason === 'nested_run_lineage_mismatch'
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : null
}

function optionalStringList(value: unknown): string[] | undefined | null {
  if (value === undefined) return undefined
  return stringList(value)
}

function reconstructBriefEmailRequest(
  value: unknown
): ToolBrokerBriefEmailRequest['request'] | null {
  const source = record(value)
  const queryTerms = stringList(source.query_terms)
  if (!queryTerms) return null
  const direction = source.direction
  if (direction !== undefined && !['inbound', 'outbound', 'all'].includes(String(direction))) {
    return null
  }
  const sourceAccountIds = optionalStringList(source.source_account_ids)
  if (sourceAccountIds === null) return null
  const mailboxRoles = optionalStringList(source.mailbox_roles)
  if (
    mailboxRoles === null ||
    mailboxRoles?.some(
      (role) => !['business', 'private', 'billing', 'shared_alias', 'unclassified'].includes(role)
    )
  ) {
    return null
  }
  const noisePolicy = source.noise_policy
  if (
    noisePolicy !== undefined &&
    !['default', 'opportunity_research', 'forensic_research'].includes(String(noisePolicy))
  ) {
    return null
  }
  if (
    source.exclude_auto_generated !== undefined &&
    typeof source.exclude_auto_generated !== 'boolean'
  ) {
    return null
  }
  const replyStates = optionalStringList(source.reply_states)
  if (replyStates === null) return null
  const orderBy = source.order_by
  if (
    orderBy !== undefined &&
    !['relevance', 'newest_first', 'oldest_first'].includes(String(orderBy))
  ) {
    return null
  }
  let dateRange: { from?: string; to?: string } | undefined
  if (source.date_range !== undefined) {
    const range = record(source.date_range)
    if (
      Object.keys(range).some((key) => key !== 'from' && key !== 'to') ||
      (range.from !== undefined && typeof range.from !== 'string') ||
      (range.to !== undefined && typeof range.to !== 'string')
    ) {
      return null
    }
    dateRange = {
      ...(typeof range.from === 'string' ? { from: range.from } : {}),
      ...(typeof range.to === 'string' ? { to: range.to } : {}),
    }
  }
  return {
    query_terms: queryTerms,
    ...(direction !== undefined
      ? { direction: direction as ToolBrokerBriefEmailRequest['request']['direction'] }
      : {}),
    ...(sourceAccountIds !== undefined ? { source_account_ids: sourceAccountIds } : {}),
    ...(dateRange !== undefined ? { date_range: dateRange } : {}),
    ...(mailboxRoles !== undefined
      ? {
          mailbox_roles: mailboxRoles as ToolBrokerBriefEmailRequest['request']['mailbox_roles'],
        }
      : {}),
    ...(noisePolicy !== undefined
      ? {
          noise_policy: noisePolicy as ToolBrokerBriefEmailRequest['request']['noise_policy'],
        }
      : {}),
    ...(source.exclude_auto_generated !== undefined
      ? { exclude_auto_generated: source.exclude_auto_generated as boolean }
      : {}),
    ...(replyStates !== undefined ? { reply_states: replyStates } : {}),
    ...(orderBy !== undefined
      ? { order_by: orderBy as ToolBrokerBriefEmailRequest['request']['order_by'] }
      : {}),
  }
}

function reconstructToolBrokerBriefInput(value: unknown): ToolBrokerBriefPlanInput | null {
  const plan = record(value)
  try {
    briefFreshRecoveryRequestedAt(plan)
  } catch {
    return null
  }
  if (!Array.isArray(plan.nodes)) return null
  const finalNodes = plan.nodes.filter((candidate) => record(candidate).node_key === 'final_pack')
  if (finalNodes.length !== 1) return null
  const finalInput = record(record(finalNodes[0]).input)
  const subject = record(finalInput.subject)
  if (typeof subject.entity !== 'string' || typeof subject.query !== 'string') return null
  if (finalInput.result_mode !== 'preview' && finalInput.result_mode !== 'summary') return null
  if (!['fast', 'balanced', 'deep'].includes(String(plan.budget_profile))) return null

  const sourceNodes = plan.nodes.filter((candidate) => record(candidate).node_key !== 'final_pack')
  const sources: ToolBrokerBriefSourceRequest[] = []
  for (const candidate of sourceNodes) {
    const node = record(candidate)
    const input = record(node.input)
    if (
      typeof input.source_key !== 'string' ||
      typeof input.required !== 'boolean' ||
      !Number.isSafeInteger(input.max_preview_records)
    ) {
      return null
    }
    const common = {
      source_key: input.source_key,
      required: input.required,
      max_preview_records: input.max_preview_records as number,
    }
    if (node.node_type === 'email_retrieval' && input.source_kind === 'email_retrieval') {
      const request = reconstructBriefEmailRequest(input.request)
      if (!request) return null
      sources.push({ ...common, kind: 'email_retrieval', request })
      continue
    }
    if (
      node.node_type === 'provider_live_read' &&
      input.source_kind === 'semantic_connector_read'
    ) {
      const semanticIntent = record(input.semantic_intent)
      if (typeof semanticIntent.entity !== 'string' || typeof semanticIntent.mode !== 'string') {
        return null
      }
      sources.push({
        ...common,
        kind: 'semantic_connector_read',
        semantic_intent: semanticIntent as unknown as ToolBrokerIntent,
      })
      continue
    }
    return null
  }

  const reconstructed: ToolBrokerBriefPlanInput = {
    subject: { entity: subject.entity, query: subject.query },
    sources,
    budget_profile: plan.budget_profile as ToolBrokerBriefPlanInput['budget_profile'],
    result_mode: finalInput.result_mode,
  }
  try {
    const metadata = { ...record(plan.metadata) }
    delete metadata.brief_fresh_recovery_schema
    delete metadata.brief_fresh_recovery_generation
    delete metadata.predecessor_workplanner_run_id
    delete metadata.fresh_reexecution_requested_at
    const comparablePlan = { ...plan, metadata }
    return canonicalJson(buildToolBrokerBriefPlan(reconstructed)) === canonicalJson(comparablePlan)
      ? reconstructed
      : null
  } catch {
    return null
  }
}

export function messageSourcesFromEvidenceResearch(
  refs: unknown,
  persistedSources: unknown,
  currentlyReadableSources: unknown,
  authorizedOwner: boolean
): Array<Record<string, unknown>> {
  const sources = messageSourcesFromEvidenceRefs(refs)
  if (!authorizedOwner || !Array.isArray(persistedSources)) return sources
  const storedByRef = new Map<string, Record<string, unknown>>()
  for (const value of persistedSources) {
    const source = record(value)
    if (typeof source.ref === 'string' && source.source_scope === 'web') storedByRef.set(source.ref, source)
  }
  const webByRef = new Map<string, Record<string, unknown>>()
  if (!Array.isArray(currentlyReadableSources)) return sources
  for (const value of currentlyReadableSources) {
    const source = record(value)
    if (source.source_scope !== 'web' || source.backing_state !== 'complete' ||
        typeof source.ref !== 'string' || typeof source.title !== 'string' ||
        typeof source.url !== 'string' || typeof source.revision !== 'string' ||
        typeof source.content_hash !== 'string' || source.revision !== source.content_hash ||
        !/^asset_version:[0-9a-f-]{36}$/i.test(source.ref)) continue
    try {
      const url = new URL(source.url)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue
      webByRef.set(source.ref, source)
    } catch { continue }
  }
  return sources.map((item) => {
    const ref = typeof item.description === 'string' ? item.description : null
    const web = ref ? webByRef.get(ref) : null
    const stored = ref ? storedByRef.get(ref) : null
    if (!web || web.backing_state !== 'complete' || stored?.revision !== web.revision ||
        stored.content_hash !== web.content_hash) return item
    const entityId = ref!.slice('asset_version:'.length)
    const limitations = Array.isArray(stored.limitations)
      ? stored.limitations.filter((value): value is string => typeof value === 'string')
      : []
    return {
      ...item,
      title: web.title,
      url: web.url,
      entity_type: 'asset_version',
      entity_id: entityId,
      ...(limitations.length ? { limitations } : {}),
    }
  })
}

export function messageSourcesFromEvidenceRefs(value: unknown): Array<Record<string, unknown>> {
  return boundedStrings(value, 128).map((ref) => {
    const separator = ref.indexOf(':')
    const kind = separator > 0 ? ref.slice(0, separator) : 'evidence'
    const entityId = separator > 0 ? ref.slice(separator + 1) : ref
    const shortId = entityId.length > 12 ? entityId.slice(0, 8) : entityId
    if (kind === 'email_message') {
      return {
        title: `Email evidence ${shortId}`,
        url: `/emails?message=${encodeURIComponent(entityId)}&timeframe=all`,
        kind: 'evidence',
        entity_type: 'email_message',
        entity_id: entityId,
        description: ref,
        purpose: 'source',
      }
    }
    if (kind === 'asset_version') {
      return {
        title: `Document evidence ${shortId}`,
        kind: 'evidence',
        entity_type: 'asset_version',
        entity_id: entityId,
        description: ref,
        purpose: 'source',
      }
    }
    if (kind === 'asset_text_segment') {
      return {
        title: `Document text evidence ${shortId}`,
        kind: 'evidence',
        entity_type: 'asset_text_segment',
        entity_id: entityId,
        description: ref,
        purpose: 'source',
      }
    }
    return {
      title: ref,
      kind: 'evidence',
      description: ref,
      purpose: 'source',
    }
  })
}

function scalarRecord(
  value: unknown,
  maximum = 16
): Record<string, string | number | boolean | null> {
  return Object.fromEntries(
    Object.entries(record(value))
      .filter(([, item]) => item === null || ['string', 'number', 'boolean'].includes(typeof item))
      .slice(0, maximum)
      .map(([key, item]) => [
        key.slice(0, 96),
        typeof item === 'string' ? item.slice(0, 2_000) : item,
      ])
  ) as Record<string, string | number | boolean | null>
}

function evidenceResearchFailureProjection(input: {
  status: 'failed' | 'timed_out'
  stage: unknown
  partialEvidencePreserved: boolean
  coverage: unknown
}) {
  return {
    schema: 'sara.evidence-research.background-failure.v1',
    status: input.status,
    stage: boundedText(input.stage, 96) ?? 'evidence_research',
    reason: 'required_llm_stage_exhausted',
    partial_evidence_preserved: input.partialEvidencePreserved,
    coverage: scalarRecord(input.coverage),
  }
}

function safeBriefOutputProjection(value: Record<string, unknown>): Record<string, unknown> {
  let remainingPreviews = 24
  const sections = (Array.isArray(value.sections) ? value.sections : []).slice(0, 8).map((item) => {
    const section = record(item)
    const previews = (Array.isArray(section.previews) ? section.previews : [])
      .slice(0, Math.min(5, remainingPreviews))
      .map((candidate) => {
        const preview = record(candidate)
        remainingPreviews -= 1
        return {
          ref: boundedText(preview.ref, 512),
          entity: boundedText(preview.entity, 128),
          title: boundedText(preview.title),
          subtitle: boundedText(preview.subtitle),
          occurred_at: boundedText(preview.occurred_at, 64),
          fields: scalarRecord(preview.fields, 12),
          evidence_refs: boundedStrings(preview.evidence_refs, 12),
        }
      })
    const coverage = record(section.coverage)
    return {
      source_key: boundedText(section.source_key, 48),
      source_kind: boundedText(section.source_kind, 64),
      status: boundedText(section.status, 64),
      previews,
      preview_count_omitted: Math.max(
        0,
        (Array.isArray(section.previews) ? section.previews.length : 0) - previews.length
      ),
      evidence_refs: boundedStrings(section.evidence_refs, 32),
      coverage: {
        ...scalarRecord(coverage, 12),
        details: scalarRecord(coverage.details, 12),
      },
      limitations: (Array.isArray(section.limitations) ? section.limitations : [])
        .slice(0, 8)
        .map((limitation) => scalarRecord(limitation, 4)),
      next_actions: boundedStrings(section.next_actions, 8),
    }
  })
  const coverage = record(value.coverage)
  return {
    schema: TOOL_BROKER_BRIEF_RESULT_SCHEMA,
    status: boundedText(value.status, 64),
    subject: scalarRecord(value.subject, 4),
    brief: scalarRecord(value.brief, 8),
    sections,
    evidence_refs: boundedStrings(value.evidence_refs, 64),
    coverage: {
      ...scalarRecord(coverage, 12),
      sources: (Array.isArray(coverage.sources) ? coverage.sources : [])
        .slice(0, 8)
        .map((source) => ({
          ...scalarRecord(source, 12),
          details: scalarRecord(record(source).details, 12),
        })),
    },
    limitations: (Array.isArray(value.limitations) ? value.limitations : [])
      .slice(0, 32)
      .map((limitation) => scalarRecord(limitation, 5)),
    next_actions: boundedStrings(value.next_actions, 24),
    policy: scalarRecord(value.policy, 8),
  }
}

function safeOutputProjection(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const source = value as Record<string, unknown>
  if (source.schema === TOOL_BROKER_BRIEF_RESULT_SCHEMA) {
    return safeBriefOutputProjection(source)
  }
  if (source.schema === EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA) {
    const coverage = record(source.coverage)
    const bucket = (value: unknown) => ({
      count:
        typeof record(value).count === 'number' && Number.isFinite(record(value).count)
          ? record(value).count
          : null,
      scopes: boundedStrings(record(value).scopes, 32),
    })
    return {
      schema: EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA,
      status: boundedText(source.status, 64),
      research_run_ref: boundedText(source.research_run_ref, 512),
      dossier_ref: boundedText(source.dossier_ref, 512),
      coverage_goal: boundedText(source.coverage_goal, 64),
      answer: normalizeEvidenceResearchDeliveryText(source.answer),
      evidence_refs: boundedStrings(source.evidence_refs, 128),
      coverage: {
        ...scalarRecord(coverage, 16),
        completed: bucket(coverage.completed),
        pending: bucket(coverage.pending),
        blocked: bucket(coverage.blocked),
        uncovered: bucket(coverage.uncovered),
      },
      limitations: boundedStrings(source.limitations, 32),
      deterministic_fallback_used: source.deterministic_fallback_used === true,
    }
  }
  const output: Record<string, unknown> = {}
  for (const [key, candidate] of Object.entries(source)) {
    if (!/(?:^|_)(?:ref|refs|status|schema)$/.test(key)) continue
    if (typeof candidate === 'string') output[key] = candidate.slice(0, 2_000)
    else if (Array.isArray(candidate)) {
      output[key] = candidate
        .filter((item): item is string => typeof item === 'string')
        .slice(0, 32)
        .map((item) => item.slice(0, 2_000))
    }
  }
  return output
}

function safeWorkPlannerPartialResultProjection(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const source = record(value)
  return {
    schema: boundedText(source.schema, 128),
    status: boundedText(source.status, 64),
    completed_nodes: boundedStrings(source.completed_nodes, 256),
    failed_nodes: (Array.isArray(source.failed_nodes) ? source.failed_nodes : [])
      .slice(0, 256)
      .map((item) => {
        const failure = record(item)
        return {
          node_key: boundedText(failure.node_key, 256),
          required: failure.required === true,
          error_code: boundedText(failure.error_code, 128),
        }
      }),
    running_nodes: boundedStrings(source.running_nodes, 256),
    queued_nodes: boundedStrings(source.queued_nodes, 256),
    usable_evidence: (Array.isArray(source.usable_evidence) ? source.usable_evidence : [])
      .slice(0, 256)
      .map((item) => {
        const evidence = record(item)
        return {
          node_key: boundedText(evidence.node_key, 256),
          refs: boundedStrings(evidence.refs, 256),
        }
      }),
    coverage_gaps: boundedStrings(source.coverage_gaps, 256),
    recommended_next_actions: boundedStrings(source.recommended_next_actions, 64),
  }
}

function briefSourceScopeFactsFromFinalNodes(
  nodes: Array<{ output_json?: unknown }>
): ToolBrokerBriefSourceScopeFacts[] | null {
  const briefOutputs = nodes
    .map((node) => record(node.output_json))
    .filter((output) => output.schema === TOOL_BROKER_BRIEF_RESULT_SCHEMA)
  if (briefOutputs.length === 0) return null
  const parsed = briefOutputs.map((output) =>
    parseToolBrokerBriefSourceScopeFactsList(output.source_scope_facts)
  )
  if (parsed.some((sourceFacts) => sourceFacts === null)) return null
  const exact = parsed as ToolBrokerBriefSourceScopeFacts[][]
  if (exact.some((sourceFacts) => canonicalJson(sourceFacts) !== canonicalJson(exact[0])))
    return null
  return exact[0]!
}

export class WorkPlannerChatHandoffService {
  private readonly planner: WorkPlannerService
  private readonly brokerRuns: ToolBrokerRunService
  private readonly chatTurns: ChatTurnLifecycleService
  private readonly sourceAuthority: ToolBrokerBriefSourceAuthority
  private readonly briefBroker: Pick<
    ToolBrokerBriefBrokerService,
    'briefFreshFromRecovery' | 'briefFreshFromTerminalReplay'
  >

  constructor(
    private readonly db: Kysely<any> = getDatabase() as any,
    planner?: WorkPlannerService,
    brokerRuns?: ToolBrokerRunService,
    chatTurns?: ChatTurnLifecycleService,
    sourceAuthorities?: ToolBrokerBriefSourceAuthorityPorts,
    briefBroker?: Pick<
      ToolBrokerBriefBrokerService,
      'briefFreshFromRecovery' | 'briefFreshFromTerminalReplay'
    >
  ) {
    this.planner = planner ?? new WorkPlannerService(db as any)
    this.brokerRuns = brokerRuns ?? new ToolBrokerRunService(db)
    this.chatTurns = chatTurns ?? new ChatTurnLifecycleService(db as any)
    this.sourceAuthority = new ToolBrokerBriefSourceAuthority(
      sourceAuthorities ??
        ({
          email: new EmailRetrievalGatewayService(db as any),
          connector: new ToolBrokerService(db),
        } as unknown as ToolBrokerBriefSourceAuthorityPorts)
    )
    this.briefBroker =
      briefBroker ??
      ({
        briefFreshFromRecovery: (input, priorBrokerRunId) =>
          new ToolBrokerBriefBrokerService(this.db).briefFreshFromRecovery(input, priorBrokerRunId),
        briefFreshFromTerminalReplay: (input, priorBrokerRunId, priorWorkPlannerRunId) =>
          new ToolBrokerBriefBrokerService(this.db).briefFreshFromTerminalReplay(
            input,
            priorBrokerRunId,
            priorWorkPlannerRunId
          ),
      } satisfies Pick<
        ToolBrokerBriefBrokerService,
        'briefFreshFromRecovery' | 'briefFreshFromTerminalReplay'
      >)
  }

  private async freshTerminalBrief(input: {
    tenantId: string
    workPlannerRunId: string
    plan: unknown
    broker: any
  }): Promise<WorkPlannerChatHandoffResult> {
    const reconstructed = reconstructToolBrokerBriefInput(input.plan)
    if (!reconstructed) {
      throw new Error('Background brief canonical terminal replay plan is unavailable.')
    }
    const successor = await this.briefBroker.briefFreshFromTerminalReplay(
      {
        ...reconstructed,
        tenantId: input.tenantId,
        requestedBy:
          typeof input.broker.requested_by === 'string' ? input.broker.requested_by : null,
        agentSessionId:
          typeof input.broker.agent_session_id === 'string' ? input.broker.agent_session_id : null,
        agentSessionRunId:
          typeof input.broker.agent_session_run_id === 'string'
            ? input.broker.agent_session_run_id
            : null,
        surface: 'worker',
        background: true,
      },
      input.broker.id,
      input.workPlannerRunId
    )
    return {
      kind: 'not_ready',
      workplanner_run_id: successor.workplanner_run_id,
      broker_run_id: successor.broker_run_id,
      chat: null,
    }
  }

  /** Publish retained, already-reviewed evidence as a historical cancelled report, never a late answer. */
  private async deliverCancelledResearchReport(input: {
    tenantId: string; runId: string; research: any; broker: any; turnId: string
  }): Promise<{ messageId: string; summary: string; revision: number; scopeRevision: number } | null> {
    const { research, broker } = input
    const raw = record(research.interim_result_json).chat_report
    if (raw === undefined) return null
    const revision = record(research.input_json)._scope_revision ?? 0
    const report = readEvidenceResearchChatReport(raw, research.id, revision as number)
    const { report_kind: _kind, report_revision: _revision, report_scope_revision: _scope, report_at: _at,
      ...pack } = report ?? {}
    if (!report || !isEvidenceResearchFinalPack(pack, research.id)) throw new Error('CANCELLED_RESEARCH_REPORT_INVALID')
    const refs = [...new Set(report.evidence_refs)]
    const noticeKey = `workplanner.cancelled_report:${input.runId}:r${revision}`
    let noticeContent: string | null = null
    let retainedFullContent: string | null = null
    let retainedNoticeContent: string | null = null
    let disclosedGapNames = new Map<string, string>()
    const resolveAll = async (db: Kysely<any>, values: string[]) => {
      const result: Awaited<ReturnType<typeof resolveEvidenceSources>> = []
      // The canonical resolver accepts 256 refs per call; retain the complete set through batches.
      for (let offset = 0; offset < values.length; offset += 256) {
        result.push(...await resolveEvidenceSources(db, {
          tenantId: input.tenantId, userId: research.user_id, refs: values.slice(offset, offset + 256),
        }))
      }
      return result
    }
    const readable = (source: Awaited<ReturnType<typeof resolveEvidenceSources>>[number]) =>
      source.source_kind !== 'unknown' && Boolean(source.source_scope) &&
      source.backing_state !== 'unavailable' && !record(source).resolution_failed
    const disclose = async (db: Kysely<any>) => {
      const current = await db.selectFrom('evidence_research_run').selectAll()
        .where('tenant_id', '=', input.tenantId).where('id', '=', research.id).forUpdate().executeTakeFirst()
      const owner = await db.selectFrom('tool_broker_run').selectAll()
        .where('tenant_id', '=', input.tenantId).where('id', '=', broker.id).executeTakeFirst()
      const turn = await db.selectFrom('chat_turn').selectAll()
        .where('tenant_id', '=', input.tenantId).where('id', '=', input.turnId).executeTakeFirst()
      if (!current || current.status !== 'cancelled' || !current.cancelled_at || current.final_message_id ||
          current.user_id !== research.user_id || current.thread_id !== research.thread_id ||
          current.chat_turn_id !== input.turnId || current.workplanner_run_id !== input.runId ||
          current.tool_broker_run_id !== broker.id ||
          (record(current.input_json)._scope_revision ?? 0) !== revision ||
          canonicalJson(record(current.interim_result_json).chat_report) !== canonicalJson(raw) ||
          !owner || owner.status !== 'cancelled' || owner.requested_by !== research.user_id ||
          owner.agent_session_run_id !== broker.agent_session_run_id ||
          !turn || !['cancelled', 'completed', 'failed'].includes(turn.status) || turn.thread_id !== research.thread_id ||
          turn.requested_by_user_id !== research.user_id) return false
      if (noticeContent !== null) {
        const retained = await db.selectFrom('chat_messages').select('content')
          .where('thread_id', '=', research.thread_id).where('role', '=', 'system')
          .where(sql<boolean>`message_params->>'operational_notice_key' = ${noticeKey}`).executeTakeFirst()
        if (retained && retained.content !== noticeContent && retained.content !== retainedFullContent &&
            retained.content !== retainedNoticeContent) return false
      }
      const sources = await resolveAll(db, refs)
      if (sources.length !== refs.length || !sources.every(readable)) return false
      const gapNames = await resolveEvidenceResearchGapIdentities(db, {
        tenantId: input.tenantId, userId: research.user_id, runId: research.id,
        scopeRevision: revision as number, refs: [...disclosedGapNames.keys()],
      })
      return canonicalJson([...gapNames].sort()) === canonicalJson([...disclosedGapNames].sort())
    }
    // Recheck before creating artifacts and again inside the canonical message transaction.
    if (!await this.db.transaction().execute(disclose)) throw new Error('CANCELLED_RESEARCH_REPORT_SOURCE_UNAVAILABLE')
    const store = new EvidenceResearchStore(this.db as any)
    const [review, counts] = await Promise.all([
      store.sourceReviewProgress(input.tenantId, research.id), store.counts(input.tenantId, research.id),
    ])
    const gaps = [...review.pending_sources.map(gap => ({ ...gap, pending: true })),
      ...review.unavailable.map(gap => ({ ...gap, pending: false }))]
      .sort((left, right) => left.source_ref.localeCompare(right.source_ref) || Number(left.pending) - Number(right.pending))
    const gapRefs = [...new Set(gaps.map(gap => gap.source_ref))]
    disclosedGapNames = await resolveEvidenceResearchGapIdentities(this.db, {
      tenantId: input.tenantId, userId: research.user_id, runId: research.id,
      scopeRevision: revision as number, refs: gapRefs,
    })
    const escape = (value: string) => value.replace(/[\\`*_\[\]<>#|]/g, '\\$&').replace(/[\r\n]+/g, ' ')
    const date = new Intl.DateTimeFormat('de-AT', {
      dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Vienna',
    }).format(new Date(report.report_at))
    const summary = `${review.mails.reviewed} von ${review.mails.discovered} Mails, ` +
      `${review.threads.reviewed} von ${review.threads.discovered} Verläufen und ` +
      `${review.attachments.reviewed} von ${review.attachments.discovered} Anhängen vollständig gelesen.`
    const markdown = [
      '# Abgebrochen – Abschluss mit Teilergebnis', '',
      'Die Recherche ist beendet. Es werden keine weiteren Quellen gelesen und keine weiteren Befunde erzeugt. Dieser Abschluss verwendet ausschließlich den gespeicherten Stand.', '',
      '## Was bis zum Abbruch gelesen wurde', '', summary, '',
      '| Quelle | Gefunden | Vollständig gelesen | Nicht vollständig gelesen | Nicht verfügbar |',
      '|---|---:|---:|---:|---:|',
      ...(['mails', 'threads', 'attachments'] as const).map((key, index) => {
        const bucket = review[key]
        return `| ${['Mails', 'Verläufe', 'Anhänge'][index]} | ${bucket.discovered} | ${bucket.reviewed} | ${bucket.pending} | ${bucket.unavailable} |`
      }), '',
      review.total_scope_known ? 'Der erfasste Quellenumfang ist bekannt; ungeprüfte Inhalte bleiben offen.'
        : 'Der vollständige Quellenumfang ist nicht bekannt. Dieser Bericht behauptet keine vollständige Abdeckung.', '',
      `Im gespeicherten Inventar liegen ${counts.findings} Befunde zu ${counts.source_counts.email_message ?? 0} Mails und ${counts.source_counts.attachment ?? 0} Anhängen. Eine Inventarzahl belegt keine vollständige Inhaltsprüfung und keine unabhängige Prüfung zusätzlicher Aussagen.`, '',
      '## Geprüfte Befunde vor dem Abbruch', '',
      `Der folgende vollständige Bericht ist der bereits geprüfte historische Stand vom ${date} (Wiener Zeit). Er wurde hier nicht neu synthetisiert. Darin enthaltene Zusagen einer weiteren Bearbeitung oder späterer Nachträge sind durch den Abbruch aufgehoben. Später gespeicherte Befunde sind nicht als zusätzlich geprüfte Aussagen in diesen Text eingearbeitet.`, '',
      ...report.answer.split('\n').map(line => `> ${line}`), '',
      '**Aktueller Stand: abgebrochen. Die im historischen Bericht angekündigte Fortsetzung findet nicht statt.**', '',
      '## Benannte Lücken beim Abbruch', '',
      'Postfach, Ordner und Datum stammen aus den vorhandenen, aktuell freigegebenen Quellenmetadaten. Die Zeiträume umfassen nur die datierten gespeicherten Lücken je Postfach und Ordner; sie belegen keine vollständige Durchsicht dieses Zeitraums. Fehlende oder nicht mehr freigegebene Angaben bleiben ausdrücklich unbekannt.', '',
      ...(gaps.length ? gaps.map(gap => {
        const name = escape(disclosedGapNames.get(gap.source_ref) ?? 'Quellenbezeichnung nicht mehr verfügbar; Postfach, Ordner und Datum nicht feststellbar')
        return `- **${name}:** ${gap.pending ? 'Beim Abbruch noch nicht vollständig gelesen oder ausgewertet.' : 'Beim Abbruch nicht verfügbar; der Inhalt ist nicht abgedeckt.'}`
      }) : ['Im gespeicherten Lesestand sind keine einzelnen offenen Quellen ausgewiesen. Das ist bei unbekanntem Gesamtumfang kein Vollständigkeitsnachweis.']),
    ].join('\n')
    const sources = await resolveAll(this.db, refs)
    if (sources.length !== refs.length || !sources.every(readable)) throw new Error('CANCELLED_RESEARCH_REPORT_SOURCE_UNAVAILABLE')
    const [{ evidenceReportService }, { evidenceEmailMessageHref }] = await Promise.all([
      import('../services/EvidenceReportService'), import('../services/evidence-research/evidenceSource'),
    ])
    const existingNotice = await this.db.selectFrom('chat_messages').select(['content', 'message_params'])
      .where('thread_id', '=', research.thread_id).where('role', '=', 'system')
      .where(sql<boolean>`message_params->>'operational_notice_key' = ${noticeKey}`).executeTakeFirst()
    const previous = record(existingNotice?.message_params)
    const retainedArtifact = existingNotice && typeof previous.cancelled_report_note_id === 'string' &&
      typeof previous.cancelled_report_note_url === 'string' && typeof previous.cancelled_report_pdf_asset_id === 'string' &&
      typeof previous.cancelled_report_pdf_url === 'string'
      ? { note_id: previous.cancelled_report_note_id, note_url: previous.cancelled_report_note_url,
          pdf_asset_id: previous.cancelled_report_pdf_asset_id, pdf_url: previous.cancelled_report_pdf_url } : null
    const fullContentFor = (artifact: { note_url: string; pdf_url: string | null }) =>
      `${markdown}\n\n[Abschlussbericht öffnen](${artifact.note_url})` +
      (artifact.pdf_url ? ` · [PDF herunterladen](${artifact.pdf_url})` : '')
    const contentFor = (artifact: { note_url: string; pdf_url: string | null }) => [
      '# Abgebrochen – Abschluss mit Teilergebnis', '',
      `[Abschlussbericht öffnen](${artifact.note_url})` +
        (artifact.pdf_url ? ` · [PDF herunterladen](${artifact.pdf_url})` : ''), '',
      'Die Recherche ist beendet. Es werden keine weiteren Quelleninhalte gelesen.', '',
      `**Lesestand beim Abbruch:** ${summary}`, '',
      `- **Nicht vollständig gelesen:** ${review.mails.pending} Mails, ${review.threads.pending} Verläufe, ${review.attachments.pending} Anhänge.`,
      `- **Nicht verfügbar:** ${review.mails.unavailable} Mails, ${review.threads.unavailable} Verläufe, ${review.attachments.unavailable} Anhänge.`, '',
      review.total_scope_known ? 'Der erfasste Quellenumfang ist bekannt; die genannten Lücken bleiben offen.'
        : 'Der vollständige Quellenumfang ist nicht bekannt.', '',
      `Der vollständige Bericht enthält den gespeicherten geprüften Befundstand vom ${date} (Wiener Zeit), das getrennt ausgewiesene Inventar und alle ${gaps.length} benannten Lücken. Frühere Fortsetzungszusagen sind aufgehoben.`,
    ].join('\n')
    if (existingNotice && (!retainedArtifact ||
        previous.research_report_run_id !== research.id ||
        (research.report_note_id && research.report_note_id !== retainedArtifact.note_id) ||
        typeof research.report_markdown !== 'string' ||
        ![fullContentFor(retainedArtifact), contentFor(retainedArtifact),
          typeof research.report_markdown === 'string'
            ? `${research.report_markdown}\n\n[Abschlussbericht öffnen](${retainedArtifact.note_url}) · [PDF herunterladen](${retainedArtifact.pdf_url})` : null,
        ].includes(existingNotice.content))) {
      throw new Error('CANCELLED_RESEARCH_REPORT_SNAPSHOT_CHANGED')
    }
    retainedNoticeContent = existingNotice?.content ?? null
    const refreshArtifact = retainedArtifact &&
      (previous.cancelled_report_source_labels !== 2 || research.report_markdown !== markdown)
    const artifact = (refreshArtifact ? null : retainedArtifact) ?? await this.db.transaction().execute(async transaction => {
      // The existing Research row serializes artifact publication as well as message recovery.
      if (!await disclose(transaction)) throw new Error('CANCELLED_RESEARCH_REPORT_SOURCE_UNAVAILABLE')
      const generated = await evidenceReportService.create({
        tenantId: input.tenantId, userId: research.user_id, agentId: research.user_id,
        agentSessionId: broker.agent_session_id, agentSessionRunId: broker.agent_session_run_id,
        title: 'Abgebrochene Recherche – Abschluss mit Teilergebnis', markdown, formats: ['markdown', 'pdf'], status: 'final',
        ...(refreshArtifact ? { replaceNote: { id: retainedArtifact.note_id, previousMarkdown: research.report_markdown } } : {}),
        sources: sources.map(source => {
          const id = source.ref.slice(source.ref.indexOf(':') + 1)
          const messageId = source.source_kind === 'email_message' ? id
            : source.parent_ref?.startsWith('email_message:') ? source.parent_ref.slice('email_message:'.length) : null
          return { title: source.title ?? 'Quelle ohne Titel', kind: source.source_kind === 'email_message' ? 'email_message' as const : 'document_text' as const,
            entity_type: source.source_kind, entity_id: id, evidence_ids: [source.ref], url: evidenceEmailMessageHref(messageId) }
        }),
      })
      if (!generated.report.pdf_asset_id || !generated.report.pdf_url) throw new Error('CANCELLED_RESEARCH_REPORT_PDF_MISSING')
      return generated.report
    })
    noticeContent = contentFor(artifact)
    retainedFullContent = fullContentFor(artifact)
    const message = await new ChatService(this.db as any).createMessage(research.thread_id, input.tenantId, {
      role: 'system', content: noticeContent,
      reasoning_content: null, used_snippets: [], sources, agent_session_id: broker.agent_session_id,
      agent_session_run_id: broker.agent_session_run_id,
      message_params: { research_report_kind: 'closing', research_report_run_id: research.id,
        research_report_revision: report.report_revision, cancelled: true, cancelled_report_summary: true,
        cancelled_report_source_labels: 2,
        cancelled_report_note_id: artifact.note_id, cancelled_report_note_url: artifact.note_url,
        cancelled_report_pdf_asset_id: artifact.pdf_asset_id, cancelled_report_pdf_url: artifact.pdf_url },
    }, research.user_id, { operationalNoticeKey: noticeKey,
      operationalNoticeDisclosure: disclose, refreshOperationalNotice: true })
    await this.db.updateTable('evidence_research_run').set({
      report_markdown: markdown, report_note_id: artifact.note_id,
      report_pdf_asset_id: artifact.pdf_asset_id, updated_at: new Date(),
      interim_result_json: sql`jsonb_set(coalesce(interim_result_json, '{}'::jsonb), '{cancelled_closing_report}',
        ${JSON.stringify({ message_id: message.id, source_report_revision: report.report_revision, scope_revision: revision })}::jsonb)`,
    }).where('tenant_id', '=', input.tenantId).where('id', '=', research.id)
      .where('status', '=', 'cancelled').where('user_id', '=', research.user_id)
      .where(sql<boolean>`COALESCE(input_json->>'_scope_revision', '0') = ${String(revision)}`)
      .where(sql<boolean>`interim_result_json->'chat_report' = ${JSON.stringify(raw)}::jsonb`).execute()
    return { messageId: message.id, summary, revision: report.report_revision, scopeRevision: revision as number }
  }

  private async finalizeCancelledHandoff(input: {
    tenantId: string
    runId: string
    broker: any
  }): Promise<WorkPlannerChatHandoffResult> {
    const finalizedBroker =
      input.broker.status === 'cancelled'
        ? input.broker
        : await this.brokerRuns.transition({
            tenantId: input.tenantId,
            runId: input.broker.id,
            from: ['cancel_requested'],
            to: 'cancelled',
            statusMessage: 'Background research was cancelled before final delivery.',
          })
    if (finalizedBroker.status !== 'cancelled') {
      return {
        kind: 'not_ready',
        workplanner_run_id: input.runId,
        broker_run_id: input.broker.id,
        chat: null,
      }
    }
    const research = await this.db.transaction().execute(async (trx: any) => {
      const current = await trx.selectFrom('evidence_research_run').selectAll()
        .where('tenant_id', '=', input.tenantId).where('workplanner_run_id', '=', input.runId)
        .where('tool_broker_run_id', '=', finalizedBroker.id)
        .where('execution_strategy', '=', 'workplanner_v2').forUpdate().executeTakeFirst()
      if (current && isEvidenceResearchReportRecoveryInScope(current) &&
          !['completed', 'completed_with_warnings'].includes(current.status)) {
        await new EvidenceResearchStore(trx).projectWorkPlannerRun({
          tenantId: input.tenantId, runId: current.id, plannerStatus: 'cancelled',
          statusMessage: 'Die Recherche wurde abgebrochen. Bisherige Ergebnisse bleiben erhalten.',
          preserveCanonicalFinal: true,
        })
      }
      return current && isEvidenceResearchReportRecoveryInScope(current) ? current : null
    })
    // A cancellation after successful final delivery must not replace that retained success.
    if (research && ['completed', 'completed_with_warnings'].includes(research.status)) {
      return { kind: 'already_delivered', workplanner_run_id: input.runId,
        broker_run_id: finalizedBroker.id, chat: null }
    }
    if (input.broker.status !== 'cancelled') {
      await this.brokerRuns
        .appendEvent({
          tenantId: input.tenantId,
          runId: input.broker.id,
          category: 'terminal',
          eventType: 'workplanner.handoff.cancelled',
          phase: 'background_handoff',
          status: 'cancelled',
          safeDetail: {
            workplanner_run_id: input.runId,
            chat_handoff_ready: false,
            success_result_delivered: false,
          },
          coverage: {},
        })
        .catch(() => undefined)
    }
    if (!finalizedBroker.agent_session_id || !finalizedBroker.agent_session_run_id) {
      return {
        kind: 'not_linked',
        workplanner_run_id: input.runId,
        broker_run_id: input.broker.id,
        chat: null,
      }
    }
    const originRun = await getWorkPlannerChatOriginRun(agentSessionScope(input.tenantId, (this.db as any)), { runId: finalizedBroker.agent_session_run_id, sessionId: finalizedBroker.agent_session_id })
    if (!originRun?.chat_turn_id) {
      return {
        kind: 'not_linked',
        workplanner_run_id: input.runId,
        broker_run_id: input.broker.id,
        chat: null,
      }
    }
    const chat = await this.chatTurns.cancelBackgroundDependency({
      tenantId: input.tenantId,
      turnId: originRun.chat_turn_id,
      sessionId: finalizedBroker.agent_session_id,
      originRunId: finalizedBroker.agent_session_run_id,
      dependencyType: 'workplanner',
      dependencyRunId: input.runId,
      brokerRunId: input.broker.id,
    })
    if (research && (chat.kind === 'cancelled' || chat.kind === 'terminal')) {
      const turn = chat.turn
      if (!turn || turn.thread_id !== research.thread_id ||
          turn.requested_by_user_id !== research.user_id ||
          finalizedBroker.requested_by !== research.user_id) throw new Error('CANCELLED_RESEARCH_ORIGIN_MISMATCH')
      const notice = await new ChatService(this.db as any).createMessage(
        turn.thread_id, input.tenantId, {
          role: 'system',
          content: 'Die Recherche wurde abgebrochen. Bisherige Ergebnisse bleiben erhalten; es wird kein weiteres Rechercheergebnis geliefert.',
          reasoning_content: null, used_snippets: [], sources: [],
          agent_session_id: finalizedBroker.agent_session_id,
          agent_session_run_id: finalizedBroker.agent_session_run_id,
        }, research.user_id, { operationalNoticeKey: `workplanner.cancelled:${input.runId}` })
      await supersedeBackgroundHandoff({
        db: this.db, threadId: turn.thread_id, turnId: turn.id,
        runId: finalizedBroker.agent_session_run_id, supersedingMessageId: notice.id,
      })
      const closing = await this.deliverCancelledResearchReport({
        ...input, research, broker: finalizedBroker, turnId: turn.id,
      })
      await new NotificationService(this.db as any).notifyWorkPlannerCancelled({
        tenantId: input.tenantId, userId: research.user_id, runId: input.runId,
        sourceRunId: finalizedBroker.agent_session_run_id, threadId: turn.thread_id,
        ...(closing ? { closingSummary: closing.summary, closingMessageId: closing.messageId } : {}),
      })
      // Complete only after both writers succeed; intentional lane-test bell suppression succeeds.
      await this.db.updateTable('workplanner_run').set({
        metrics_json: sql`jsonb_set(coalesce(metrics_json, '{}'::jsonb), '{chat_handoff_cancellation}',
          jsonb_build_object('broker_run_id', ${finalizedBroker.id}::text,
            'notice_message_id', ${notice.id}::text) || ${JSON.stringify(closing ? {
              closing_message_id: closing.messageId, closing_notification_message_id: closing.messageId,
              closing_source_report_revision: closing.revision,
              closing_scope_revision: closing.scopeRevision,
            } : {})}::jsonb)`,
      }).where('tenant_id', '=', input.tenantId).where('id', '=', input.runId).execute()
    }
    return {
      kind:
        chat.kind === 'cancelled'
          ? 'cancelled'
          : chat.kind === 'terminal'
            ? 'already_delivered'
            : 'not_linked',
      workplanner_run_id: input.runId,
      broker_run_id: input.broker.id,
      chat,
    }
  }

  private async deliverEvidenceResearchChildHandoff(input: {
    tenantId: string
    runId: string
    brokerRunId: string
    executionSnapshot: unknown
  }): Promise<WorkPlannerChatHandoffResult> {
    const rawBinding = record(input.executionSnapshot).child_binding
    const parsedBinding = evidenceResearchChildBindingSchema.safeParse(rawBinding)
    if (!parsedBinding.success) {
      throw new Error('Evidence Research child binding is malformed; refusing Chat fallback.')
    }
    const binding = parsedBinding.data
    if (
      binding.tenant_id !== input.tenantId ||
      binding.capability_id !== EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID
    ) {
      throw new Error(
        'Evidence Research child binding does not match the handoff tenant/capability.'
      )
    }

    const committed = await this.db.transaction().execute(async (trx: any) => {
      // The WorkPlanner row is the shared serialization fence with cancellation and the
      // producer's dependency-wait park. Keep it first in the lock order.
      const planner = await trx
        .selectFrom('workplanner_run')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .forUpdate()
        .executeTakeFirst()
      if (!planner) return { kind: 'missing' as const }
      if (!planner.parent_broker_run_id || planner.parent_broker_run_id !== input.brokerRunId) {
        return { kind: 'not_linked' as const }
      }
      if (!HANDOFF_READY_STATUSES.has(planner.status as WorkPlannerRunStatus)) {
        return { kind: 'not_ready' as const }
      }

      const childSession = await lockWorkPlannerResearchChildSession(agentSessionScope(input.tenantId, trx), { sessionId: binding.child_session_id })
      const childRun = await lockWorkPlannerResearchChildRun(agentSessionScope(input.tenantId, trx), { sessionId: binding.child_session_id, runId: binding.child_run_id })
      const dispatch = await trx
        .selectFrom('agent_subprocess_dispatch')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', binding.dispatch_id)
        .executeTakeFirst()
      const broker = await trx
        .selectFrom('tool_broker_run')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.brokerRunId)
        .forUpdate()
        .executeTakeFirst()
      if (!childSession || !childRun || !dispatch || !broker) {
        return { kind: 'not_linked' as const }
      }

      const executionSnapshot = record(broker.execution_snapshot_json)
      const persistedBinding = executionSnapshot.child_binding
      const dispatchRefs: Record<string, unknown>[] = Array.isArray(dispatch.context_refs_json)
        ? dispatch.context_refs_json.map(record)
        : []
      const sourceTurnRefs = dispatchRefs.filter(
        (ref) => ref.ref_type === 'source_chat_turn' && ref.ref_id === binding.source_chat_turn_id
      )
      const graphRefs = dispatchRefs.filter(
        (ref) =>
          ref.ref_type === 'capability_graph_snapshot' &&
          ref.ref_id === binding.capability_graph_snapshot_id
      )
      const sourceRun = await getWorkPlannerResearchParentRun(agentSessionScope(input.tenantId, trx), { sessionId: binding.parent_session_id, runId: binding.parent_run_id })
      const parentSession = await getWorkPlannerResearchParentSession(agentSessionScope(input.tenantId, trx), { sessionId: binding.parent_session_id })
      const sourceTurn = await trx
        .selectFrom('chat_turn')
        .select([
          'id',
          'tenant_id',
          'thread_id',
          'requested_by_user_id',
          'agent_id',
          'agent_session_id',
          'active_run_id',
        ])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', binding.source_chat_turn_id)
        .executeTakeFirst()
      const dispatchBudget = record(dispatch.budget_reserved_json)
      const dispatchScopes = record(dispatch.write_scope_json).data_scopes
      const planNodeList = Array.isArray(record(planner.plan_json).nodes)
        ? (record(planner.plan_json).nodes as unknown[])
        : []
      const bindingsMatch =
        exactChildBindingMatches(persistedBinding, binding) &&
        broker.capability_id === EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID &&
        broker.capability_version === EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION &&
        broker.agent_session_id === binding.child_session_id &&
        broker.agent_session_run_id === binding.child_run_id &&
        broker.requested_by === binding.requested_by_user_id &&
        planner.capability_id === EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID &&
        planner.capability_version === EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION &&
        binding.deadline_at === dispatch.deadline_at?.toISOString() &&
        binding.agent_id === dispatch.owner_employee_id &&
        binding.dispatch_id === dispatch.id &&
        binding.child_session_id === dispatch.child_session_id &&
        binding.parent_session_id === dispatch.parent_session_id &&
        binding.parent_run_id === dispatch.parent_run_id &&
        exactChildBindingMatches(record(record(planNodeList[0]).input).child_binding, binding) &&
        dispatchRefs.length > 0 &&
        sourceTurnRefs.length === 1 &&
        graphRefs.length === 1 &&
        canonicalJson(dispatchBudget) === canonicalJson(binding.budget_reserved) &&
        canonicalJson(dispatchScopes) === canonicalJson(binding.data_scopes) &&
        childSession.tenant_id === input.tenantId &&
        childSession.agent_id === binding.agent_id &&
        childSession.source_entity_type === 'agent_subprocess_dispatch' &&
        childSession.source_entity_id === dispatch.id &&
        childSession.active_run_id === binding.child_run_id &&
        childRun.session_id === binding.child_session_id &&
        childRun.chat_turn_id === null &&
        sourceRun?.chat_turn_id === binding.source_chat_turn_id &&
        sourceRun?.session_id === binding.parent_session_id &&
        parentSession?.session_type === 'chat' &&
        parentSession?.source_entity_type === 'chat_thread' &&
        parentSession?.source_entity_id === sourceTurn?.thread_id &&
        parentSession?.agent_id === binding.agent_id &&
        sourceTurn?.requested_by_user_id === binding.requested_by_user_id &&
        sourceTurn.agent_id === binding.agent_id &&
        sourceTurn.agent_session_id === binding.parent_session_id
      if (!bindingsMatch) {
        throw new Error('Evidence Research child lineage or immutable authority binding mismatch.')
      }
      if (
        TERMINAL_BROKER_STATUSES.has(broker.status as ToolBrokerRunStatus) &&
        broker.status !== 'cancelled' &&
        terminalHandoffWorkPlannerRunId(broker) !== input.runId
      ) {
        return { kind: 'not_ready' as const }
      }

      const nowResult = await sql<{ now: Date }>`select now() as now`.execute(trx)
      const now = nowResult.rows[0]?.now ?? new Date()
      const existingResult = await trx
        .selectFrom('agent_subprocess_result')
        .select([
          'id',
          'terminal_status',
          'outbox_state',
          'result_json',
          'blocked_reason',
          'lease_owner',
          'lease_until',
          'delivered_at',
        ])
        .where('tenant_id', '=', input.tenantId)
        .where('subprocess_id', '=', dispatch.id)
        .forUpdate()
        .executeTakeFirst()
      if (
        !existingResult &&
        (broker.status === 'cancel_requested' ||
          broker.status === 'cancelled' ||
          planner.cancel_requested_at !== null ||
          planner.status === 'cancelled')
      ) {
        return { kind: 'not_ready' as const }
      }

      const researchRun = await trx
        .selectFrom('evidence_research_run')
        .select(['id', 'status'])
        .where('tenant_id', '=', input.tenantId)
        .where('workplanner_run_id', '=', input.runId)
        .where('execution_strategy', '=', 'workplanner_v2')
        .forUpdate()
        .executeTakeFirst()
      if (!researchRun) throw new Error('Bound Evidence Research run is missing.')
      const persistedNodes = await trx
        .selectFrom('workplanner_node')
        .select(['node_key', 'node_type', 'status', 'input_json', 'output_json'])
        .where('tenant_id', '=', input.tenantId)
        .where('run_id', '=', input.runId)
        .orderBy('created_at', 'asc')
        .execute()
      if (
        planNodeList.length === 0 ||
        !planNodeList.every((node) =>
          exactChildBindingMatches(record(record(node).input).child_binding, binding)
        ) ||
        persistedNodes.length === 0 ||
        !persistedNodes.every((node: any) =>
          exactChildBindingMatches(record(node.input_json).child_binding, binding)
        )
      ) {
        throw new Error(
          'Evidence Research child binding is not pinned identically in the plan DAG.'
        )
      }
      const finalNodes = persistedNodes.filter((node: any) => node.node_type === 'final_pack')
      const finalNode = finalNodes.length === 1 ? finalNodes[0] : null
      const rawFinalPack = finalNode?.output_json
      const finalPackSchemaValid =
        finalNode?.status === 'completed' &&
        validateEvidenceResearchFinalPack({
          output: rawFinalPack,
          researchRunId: researchRun.id,
          expectedOutputSchema: dispatch.expected_output_schema_json,
        })
      const declaredDeadline = planner.operation_deadline_at
      // Dispatch expiry was enforced at spawn admission; only an explicit operation limit
      // can expire durable research after that point. Exact binding equality stays above.
      const deadlineExceeded = declaredDeadline instanceof Date && declaredDeadline <= now
      const cancelWon =
        broker.status === 'cancel_requested' ||
        broker.status === 'cancelled' ||
        planner.cancel_requested_at !== null ||
        planner.status === 'cancelled'
      const plannerTimedOut = planner.status === 'timed_out'
      const terminalStatus =
        existingResult?.terminal_status ??
        (cancelWon
          ? 'cancelled'
          : deadlineExceeded || plannerTimedOut
            ? 'deadline_exceeded'
            : finalPackSchemaValid
              ? 'completed'
              : 'failed')
      const resultJson =
        finalPackSchemaValid && !deadlineExceeded && !cancelWon
          ? rawFinalPack
          : {
              schema: 'sara.evidence-research.child-terminal-failure.v1',
              status: terminalStatus,
              ...(isEvidenceResearchFinalPack(rawFinalPack, researchRun.id)
                ? { research_run_ref: record(rawFinalPack).research_run_ref }
                : {}),
              reason_code: cancelWon
                ? 'cancelled_by_parent'
                : deadlineExceeded || plannerTimedOut
                  ? 'dispatch_deadline_exceeded'
                  : finalNode?.status === 'completed'
                    ? 'final_pack_schema_invalid'
                    : 'final_pack_unavailable',
            }
      const terminal = await commitResearchChildTerminalResultInTransaction({
        db: this.db as any,
        trx,
        tenantId: input.tenantId,
        sessionId: binding.child_session_id,
        dispatch,
        terminalStatus,
        resultJson,
        evidenceRefs:
          finalPackSchemaValid && !deadlineExceeded && !cancelWon
            ? (record(rawFinalPack).evidence_refs as string[]).map((evidence_ref) => ({
                evidence_ref,
              }))
            : [],
      })

      if (
        terminal.terminalStatus === 'deadline_exceeded' &&
        existingResult?.terminal_status === 'deadline_exceeded' &&
        existingResult.outbox_state === 'delivery_blocked' &&
        existingResult.blocked_reason === 'parent_session_terminal' &&
        existingResult.lease_owner === null &&
        existingResult.lease_until === null &&
        existingResult.delivered_at === null &&
        existingResult.id === terminal.resultId &&
        !cancelWon &&
        planner.status === 'timed_out' &&
        broker.status === 'timed_out' &&
        isExactDeadlineFailureEnvelope(existingResult.result_json, researchRun.id)
      ) {
        const requeued = await requeueParentTerminalDeadlineSubprocessDeliveryInTransaction(trx, {
          tenantId: input.tenantId,
          resultId: existingResult.id,
          subprocessId: dispatch.id,
          observedAt: now,
        })
        if (!requeued) {
          throw new Error('Exact parent-terminal timeout result lost its requeue fence.')
        }
      }

      if (terminal.terminalStatus === 'deadline_exceeded' && planner.status === 'timed_out') {
        await new EvidenceResearchStore(trx).projectWorkPlannerRun({
          tenantId: input.tenantId,
          runId: researchRun.id,
          plannerStatus: 'timed_out',
          statusMessage:
            'The research deadline elapsed; partial evidence is preserved and the report is incomplete.',
          coverage: record(planner.coverage_json),
          partialResult: record(planner.final_result_json ?? planner.partial_result_json),
        })
      }

      const matchingWaits = await trx
        .selectFrom('agent_session_wait')
        .select([
          'request_id',
          'status',
          'expected_session_version',
          'resolution_json',
          'payload_json',
          'run_id',
          'session_id',
          'call_id',
        ])
        .where('tenant_id', '=', input.tenantId)
        .where('session_id', '=', binding.child_session_id)
        .where('run_id', '=', binding.child_run_id)
        .where('kind', '=', 'dependency')
        .where('status', 'in', ['open', 'resolved'])
        .forUpdate()
        .execute()
      const boundWaits = matchingWaits.filter((wait: any) => {
        const dependency = workPlannerDependencyFromWait(wait.payload_json)
        return Boolean(
          dependency &&
          dependency.workplanner_run_id === input.runId &&
          dependency.broker_run_id === input.brokerRunId &&
          dependency.evidence_research_run_id === researchRun.id &&
          dependency.dispatch_id === dispatch.id &&
          dependency.child_session_id === binding.child_session_id &&
          dependency.child_run_id === binding.child_run_id
        )
      })
      if (matchingWaits.length !== boundWaits.length || boundWaits.length > 1) {
        throw new Error('Child dependency wait is ambiguous or bound to another operation.')
      }
      const wait = boundWaits[0]
      if (wait?.status === 'open') {
        if (
          !childRun.finished_at ||
          childRun.stop_reason !== 'wait_for_dependency' ||
          childSession.awaiting_input !== true ||
          wait.expected_session_version !== childSession.session_version
        ) {
          throw new Error('Open child dependency wait lost its parked session/run fence.')
        }
        const resolved = await new WaitRequestService(trx).resolveWaitAsSystem({
          requestId: wait.request_id,
          tenantId: input.tenantId,
          mechanic: 'dependency',
          now,
          resolution: {
            schema: WORKPLANNER_DEPENDENCY_WAIT_SCHEMA,
            dispatch_id: dispatch.id,
            result_id: terminal.resultId,
            terminal_status: terminal.terminalStatus,
          },
        })
        if (resolved.outcome !== 'resolved') {
          throw new Error(`Exact child dependency wait did not resolve: ${resolved.outcome}.`)
        }
      } else if (wait?.status === 'resolved') {
        const resolution = record(wait.resolution_json)
        if (
          resolution.schema !== WORKPLANNER_DEPENDENCY_WAIT_SCHEMA ||
          resolution.dispatch_id !== dispatch.id ||
          resolution.result_id !== terminal.resultId ||
          resolution.terminal_status !== terminal.terminalStatus
        ) {
          throw new Error('Resolved child dependency wait belongs to a different terminal result.')
        }
      } else if (childRun.finished_at && childRun.stop_reason === 'wait_for_dependency') {
        throw new Error('Parked child run is missing its exact dependency wait.')
      }

      const completed = terminal.terminalStatus === 'completed'
      const cancelled = terminal.terminalStatus === 'cancelled'
      const sessionStatus = completed ? 'completed' : cancelled ? 'cancelled' : 'failed'
      const decisionState = completed ? 'done_candidate' : cancelled ? 'cancelled' : 'blocked'
      const existingTerminalRunWinner = Boolean(
        existingResult &&
        childRun.finished_at &&
        existingResult.terminal_status === terminal.terminalStatus &&
        childRun.stop_reason === terminal.terminalStatus
      )
      if (!childRun.finished_at) {
        await updateRunStopState({ tenantId: input.tenantId,
          db: trx,
          runId: binding.child_run_id,
          leaseOwner: childRun.lease_owner ?? '',
          leaseGeneration: childRun.lease_generation,
          stopReason: terminal.terminalStatus,
          decisionState,
        })
      } else if (childRun.stop_reason !== 'wait_for_dependency' && !existingTerminalRunWinner) {
        throw new Error(
          'Finished child run is not owned by the exact dependency or terminal winner.'
        )
      }
      await supersedeTerminalSubprocessTimerWakeCauses({
        db: trx,
        tenantId: input.tenantId,
        sessionId: binding.child_session_id,
        terminalRunId: binding.child_run_id,
        supersededAt: now,
      })
      await updateSessionState({
        db: trx,
        tenantId: input.tenantId,
        sessionId: binding.child_session_id,
        runId: binding.child_run_id,
        status: sessionStatus,
        decisionState,
        awaitingInput: false,
        nextRecheckAt: null,
        lastForcedYieldReason: terminal.terminalStatus,
        promptHash: childSession.last_prompt_hash,
        lastTaskSnapshotHash: childSession.last_task_snapshot_hash,
        lastTaskSnapshotAt: childSession.last_task_snapshot_at,
        consecutiveFailures: childSession.consecutive_failures,
        activeRunId: binding.child_run_id,
      })
      return {
        kind: 'committed' as const,
        resultId: terminal.resultId,
        terminalStatus: terminal.terminalStatus,
        evidenceResearchRunId: researchRun.id,
        coverage: planner.coverage_json ?? {},
        priorOutboxState: existingResult?.outbox_state ?? null,
      }
    })

    if (committed.kind !== 'committed') {
      return {
        kind: committed.kind,
        workplanner_run_id: input.runId,
        broker_run_id: input.brokerRunId,
        chat: null,
      }
    }
    const broker = await this.brokerRuns.get(input.tenantId, input.brokerRunId)
    if (broker && !TERMINAL_BROKER_STATUSES.has(broker.status as ToolBrokerRunStatus)) {
      const resultRow = await (this.db as any)
        .selectFrom('agent_subprocess_result')
        .select(['result_json'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', committed.resultId)
        .executeTakeFirst()
      const brokerStatus: ToolBrokerRunStatus =
        committed.terminalStatus === 'cancelled'
          ? 'cancelled'
          : committed.terminalStatus === 'deadline_exceeded'
            ? 'timed_out'
            : committed.terminalStatus === 'completed'
              ? record(resultRow?.result_json).status === 'partial'
                ? 'partial'
                : 'completed'
              : 'failed'
      await this.brokerRuns.transition({
        tenantId: input.tenantId,
        runId: input.brokerRunId,
        from: [
          'created',
          'planning',
          'executing',
          'waiting_for_provider',
          'paginating',
          'cancel_requested',
        ],
        to: brokerStatus,
        statusMessage: `Evidence Research child reached ${committed.terminalStatus}.`,
        result: resultRow?.result_json ?? null,
        coverage: committed.coverage,
        metrics: {
          ...record(broker.metrics_json),
          terminal_workplanner_run_id: input.runId,
        },
        ...(brokerStatus === 'failed' || brokerStatus === 'timed_out'
          ? { error: { code: `EVIDENCE_RESEARCH_CHILD_${brokerStatus.toUpperCase()}` } }
          : {}),
      })
    }
    const delivery = await processDueSubprocessResultDeliveries(this.db as any, {
      tenantId: input.tenantId,
      resultId: committed.resultId,
      limit: 1,
    })
    const resultRow = await (this.db as any)
      .selectFrom('agent_subprocess_result')
      .select(['outbox_state', 'terminal_status'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', committed.resultId)
      .executeTakeFirst()
    const { rows: receiptRuns } = await listWorkPlannerDeliveryReceiptRunsPage(agentSessionScope(input.tenantId, this.db), { sessionId: binding.parent_session_id, resultId: committed.resultId }, { size: 2 })
    if (receiptRuns.length > 1) {
      throw new Error('Terminal Chat delivery receipt is ambiguous for the exact result.')
    }
    if (receiptRuns[0]) {
      const receipt = chatSubprocessResultDeliveryReceiptSchema.parse(
        record(receiptRuns[0].tool_scope_snapshot_json).delivery_receipt
      )
      const parentSession = await getWorkPlannerDeliveryParentSession(agentSessionScope(input.tenantId, (this.db as any)), { sessionId: binding.parent_session_id })
      const currentResearch = await (this.db as any)
        .selectFrom('evidence_research_run')
        .select(['id', 'thread_id', 'user_id', 'tool_broker_run_id', 'final_message_id', 'status'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', committed.evidenceResearchRunId)
        .executeTakeFirst()
      if (
        resultRow?.outbox_state !== 'delivered' ||
        resultRow.terminal_status !== committed.terminalStatus ||
        receipt.tenant_id !== input.tenantId ||
        receipt.thread_id !== parentSession?.source_entity_id ||
        parentSession?.source_entity_type !== 'chat_thread' ||
        receipt.requester_user_id !== binding.requested_by_user_id ||
        receipt.dispatch_id !== binding.dispatch_id ||
        receipt.result_id !== committed.resultId ||
        receipt.parent_session_id !== binding.parent_session_id ||
        receipt.parent_run_id !== binding.parent_run_id ||
        receipt.child_session_id !== binding.child_session_id ||
        receipt.child_run_id !== binding.child_run_id ||
        receipt.evidence_research_run_id !== currentResearch?.id ||
        receipt.workplanner_run_id !== input.runId ||
        currentResearch?.tool_broker_run_id !== input.brokerRunId ||
        (committed.terminalStatus === 'deadline_exceeded' &&
          currentResearch?.status !== 'failed') ||
        (currentResearch?.thread_id !== null && currentResearch?.thread_id !== receipt.thread_id) ||
        (currentResearch?.user_id !== null &&
          currentResearch?.user_id !== receipt.requester_user_id) ||
        receiptRuns[0].id !==
          terminalChatSubprocessReceiptRunId({
            tenantId: input.tenantId,
            dispatchId: binding.dispatch_id,
            resultId: committed.resultId,
          })
      ) {
        throw new Error('Terminal Chat receipt does not match the exact Research child lineage.')
      }
      if (receipt.outcome === 'assistant_message') {
        const message = await (this.db as any)
          .selectFrom('chat_messages')
          .select(['id', 'thread_id', 'role', 'agent_session_run_id'])
          .where('id', '=', receipt.message_id)
          .executeTakeFirst()
        if (
          !message ||
          message.thread_id !== receipt.thread_id ||
          message.role !== 'assistant' ||
          message.agent_session_run_id !== receiptRuns[0].id ||
          currentResearch?.final_message_id !== receipt.message_id
        ) {
          throw new Error('Terminal Chat assistant-message receipt is missing its exact message.')
        }
        return {
          kind: delivery.delivered > 0 ? 'delivered' : 'already_delivered',
          workplanner_run_id: input.runId,
          broker_run_id: input.brokerRunId,
          chat: null,
        }
      }
      if (currentResearch?.final_message_id !== null) {
        throw new Error('Inbox-only Chat receipt must not claim a final assistant message.')
      }
      return {
        kind: 'owner_inbox_only',
        workplanner_run_id: input.runId,
        broker_run_id: input.brokerRunId,
        chat: null,
      }
    }
    return {
      kind:
        delivery.delivered > 0
          ? 'delivered'
          : resultRow?.outbox_state === 'delivered'
            ? 'already_delivered'
            : 'queued',
      workplanner_run_id: input.runId,
      broker_run_id: input.brokerRunId,
      chat: null,
    }
  }

  /** Repair only the projection back-link of an already committed direct Research reply.
   * Dry-run is SELECT-only. Unproven rows remain visible in before/after and ambiguous.
   */
  async repairMissingFinalMessageLinks(input: {
    tenantId: string
    apply: boolean
    workplannerRunId?: string
    createdBefore?: Date
  }): Promise<{ before: number; repaired: number; after: number; ambiguous: number }> {
    return repairWorkPlannerFinalMessageBacklinks(agentSessionScope(input.tenantId, this.db), input)
  }

  /** A closing receipt is durable authority to finish its broker, not to publish again. */
  private async closeDeliveredResearchReport(input: {
    tenantId: string; runId: string; researchId: string; brokerRunId: string; report: unknown
  }): Promise<boolean> {
    return this.db.transaction().execute(async (trx: any) => {
      // Keep the same lock order as report delivery and cancellation.
      const planner = await trx.selectFrom('workplanner_run').selectAll()
        .where('tenant_id', '=', input.tenantId).where('id', '=', input.runId).forUpdate().executeTakeFirst()
      const broker = await trx.selectFrom('tool_broker_run').selectAll()
        .where('tenant_id', '=', input.tenantId).where('id', '=', input.brokerRunId).forUpdate().executeTakeFirst()
      const research = await trx.selectFrom('evidence_research_run').selectAll()
        .where('tenant_id', '=', input.tenantId).where('id', '=', input.researchId).forUpdate().executeTakeFirst()
      if (!planner || !broker || !research || planner.parent_broker_run_id !== broker.id ||
          planner.capability_id !== 'workspace.evidence-research' || broker.capability_id !== 'workspace.evidence-research' ||
          broker.surface !== 'chat' || record(broker.execution_snapshot_json).child_binding !== undefined ||
          research.execution_strategy !== 'workplanner_v2' || research.workplanner_run_id !== planner.id ||
          research.tool_broker_run_id !== broker.id || planner.cancel_requested_at || broker.cancel_requested_at ||
          research.cancelled_at || ['cancelled', 'cancel_requested'].includes(broker.status) ||
          !['failed', 'timed_out', 'completed', 'partial'].includes(planner.status) ||
          !['completed', 'completed_with_warnings'].includes(research.status)) return false
      const scope = record(research.input_json)._scope_revision ?? 0
      if (!Number.isSafeInteger(scope) || (scope as number) < 0) return false
      const report = readEvidenceResearchChatReport(record(research.interim_result_json).chat_report,
        research.id, scope as number)
      const receipt = record(record(research.interim_result_json).chat_report_delivery)
      if (!report || report.report_kind !== 'closing' || canonicalJson(report) !== canonicalJson(input.report) ||
          receipt.report_kind !== 'closing' || receipt.report_revision !== report.report_revision ||
          typeof receipt.message_id !== 'string' || receipt.message_id !== research.final_message_id) return false
      const message = await trx.selectFrom('chat_messages').select(['id', 'thread_id', 'role', 'agent_session_id', 'chat_turn_id', 'message_params'])
        .where('id', '=', receipt.message_id).where('thread_id', '=', research.thread_id).executeTakeFirst()
      const params = record(message?.message_params)
      if (!message || message.role !== 'assistant' || message.agent_session_id !== broker.agent_session_id ||
          message.chat_turn_id !== (params.research_report_kind === 'closing' ? research.chat_turn_id : null) ||
          params.research_report_run_id !== research.id || params.research_report_revision !== report.report_revision ||
          !['closing', 'addendum'].includes(String(params.research_report_kind))) return false
      if (TERMINAL_BROKER_STATUSES.has(broker.status as ToolBrokerRunStatus)) return true
      const finalized = await new ToolBrokerRunService(trx).transition({
        tenantId: input.tenantId, runId: broker.id,
        from: ['created', 'planning', 'executing', 'waiting_for_provider', 'paginating'],
        to: brokerTerminalStatus(planner.status),
        statusMessage: `Background research reached ${planner.status}.`,
        // The report and any pre-existing result retain their existing canonical storage.
        metrics: { ...record(broker.metrics_json), terminal_workplanner_run_id: planner.id },
        ...(planner.status === 'failed' || planner.status === 'timed_out'
          ? { error: planner.error_json ?? { code: `WORKPLANNER_${planner.status.toUpperCase()}` } } : {}),
      })
      return TERMINAL_BROKER_STATUSES.has(finalized.status as ToolBrokerRunStatus)
    })
  }

  /** Deliver reviewed milestones; a terminal closing receipt also settles its parent broker. */
  private async deliverResearchChatReport(input: { tenantId: string; runId: string }, planner: any): Promise<WorkPlannerChatHandoffResult | null> {
    if (planner.capability_id !== 'workspace.evidence-research' || !planner.parent_broker_run_id ||
        planner.cancel_requested_at || planner.status === 'cancelled') return null
    const research = await this.db.selectFrom('evidence_research_run').selectAll()
      .where('tenant_id', '=', input.tenantId).where('workplanner_run_id', '=', input.runId)
      .where('execution_strategy', '=', 'workplanner_v2').executeTakeFirst()
    if (research && planner.status === 'failed' && !isEvidenceResearchReportRecoveryInScope(research)) {
      return { kind: 'not_ready', workplanner_run_id: input.runId,
        broker_run_id: planner.parent_broker_run_id, chat: null }
    }
    const raw = record(research?.interim_result_json).chat_report
    if (raw === undefined) {
      // Owner 09:15Z: a failed research operation still owes its reviewed partial report.
      // The existing producer/recovery path supplies it; a bare failure is not the answer.
      if (research && planner.status === 'failed') {
        // Workplanner owns this exact failed-only, report-only recovery; no business restart.
        // Delivered with the companion 15/60-minute producer head.
        await this.planner.requestEvidenceResearchReportRecovery(input.tenantId, input.runId)
        return { kind: 'not_ready', workplanner_run_id: input.runId,
          broker_run_id: planner.parent_broker_run_id, chat: null }
      }
      return null
    }
    const scopeRevision = record(research!.input_json)._scope_revision ?? 0
    if (!Number.isSafeInteger(scopeRevision) || (scopeRevision as number) < 0) {
      throw new Error('EVIDENCE_RESEARCH_CHAT_REPORT_SCOPE_INVALID')
    }
    const report = readEvidenceResearchChatReport(raw, research!.id, scopeRevision as number)
    const { report_kind, report_revision, report_scope_revision, report_at, ...pack } = report ?? {}
    if (!report || !isEvidenceResearchFinalPack(pack, research!.id)) {
      throw new Error('EVIDENCE_RESEARCH_CHAT_REPORT_INVALID')
    }
    const broker = await this.brokerRuns.get(input.tenantId, planner.parent_broker_run_id)
    const outcome = (kind: WorkPlannerChatHandoffResult['kind']): WorkPlannerChatHandoffResult => ({
      kind, workplanner_run_id: input.runId, broker_run_id: planner.parent_broker_run_id, chat: null,
    })
    if (!broker || broker.id !== research!.tool_broker_run_id || broker.surface !== 'chat' ||
        !broker.agent_session_id || !broker.agent_session_run_id ||
        broker.status === 'cancelled' || broker.status === 'cancel_requested' ||
        research!.status === 'cancelled' || !research!.chat_turn_id || !research!.user_id) return outcome('not_linked')
    let originSessionId = broker.agent_session_id
    let originRunId = broker.agent_session_run_id
    const rawChildBinding = record(broker.execution_snapshot_json).child_binding
    if (rawChildBinding !== undefined) {
      const parsed = evidenceResearchChildBindingSchema.safeParse(rawChildBinding)
      if (!parsed.success) throw new Error('EVIDENCE_RESEARCH_CHAT_REPORT_CHILD_BINDING_INVALID')
      const child = parsed.data
      const dispatch = await this.db.selectFrom('agent_subprocess_dispatch').selectAll()
        .where('tenant_id', '=', input.tenantId).where('id', '=', child.dispatch_id).executeTakeFirst()
      if (child.tenant_id !== input.tenantId || child.requested_by_user_id !== research!.user_id ||
          child.source_chat_turn_id !== research!.chat_turn_id || child.child_run_id !== broker.agent_session_run_id ||
          child.child_session_id !== broker.agent_session_id || !dispatch ||
          dispatch.parent_run_id !== child.parent_run_id || dispatch.parent_session_id !== child.parent_session_id ||
          dispatch.child_session_id !== child.child_session_id ||
          dispatch.owner_employee_id !== child.agent_id ||
          dispatch.deadline_at.toISOString() !== child.deadline_at ||
          canonicalJson(dispatch.budget_reserved_json) !== canonicalJson(child.budget_reserved) ||
          canonicalJson(record(dispatch.write_scope_json).data_scopes) !== canonicalJson(child.data_scopes)) return outcome('not_linked')
      originSessionId = child.parent_session_id
      originRunId = child.parent_run_id
    }
    const origin = await getWorkPlannerResearchOriginIdentity(agentSessionScope(input.tenantId, this.db), { runId: originRunId })
    if (origin?.chat_turn_id !== research!.chat_turn_id || origin.session_id !== originSessionId) {
      return outcome('not_linked')
    }
    // Receipt replay closes only the broker: no disclosure, message, notification or research replay.
    const savedReceipt = record(record(research!.interim_result_json).chat_report_delivery)
    if (rawChildBinding === undefined && report.report_kind === 'closing' && research!.final_message_id &&
        savedReceipt.report_kind === 'closing' && savedReceipt.report_revision === report.report_revision &&
        savedReceipt.message_id === research!.final_message_id) {
      const closed = await this.closeDeliveredResearchReport({ ...input,
        researchId: research!.id, brokerRunId: broker.id, report: raw })
      return outcome(closed ? 'already_delivered' : 'not_ready')
    }
    if (planner.status === 'failed' && report.report_kind === 'interim' && !research!.final_message_id) {
      // A delivered interim milestone does not settle the closing-report debt of a failed run.
      // Reuse the current-scope, failed-only producer after validating the saved snapshot/linkage.
      await this.planner.requestEvidenceResearchReportRecovery(input.tenantId, input.runId)
      return outcome('not_ready')
    }
    const refs = [...new Set(report.evidence_refs)]
    // The existing source resolver has a 256-ref capacity. Never silently drop a report's refs.
    if (refs.length > 256) throw new Error('EVIDENCE_RESEARCH_CHAT_REPORT_SOURCE_CAPACITY')
    let sources: Awaited<ReturnType<typeof resolveEvidenceSources>> = []
    const revalidateDisclosure = async () => {
      const current = await this.db.selectFrom('evidence_research_run')
        .select(['user_id', 'status', 'interim_result_json', 'input_json'])
        .where('tenant_id', '=', input.tenantId).where('id', '=', research!.id).executeTakeFirst()
      if (current?.user_id !== research!.user_id || current.status === 'cancelled' ||
          (record(current.input_json)._scope_revision ?? 0) !== report.report_scope_revision ||
          canonicalJson(record(current.interim_result_json).chat_report) !== canonicalJson(raw)) return false
      const currentPlanner = await this.db.selectFrom('workplanner_run').select(['status', 'cancel_requested_at'])
        .where('tenant_id', '=', input.tenantId).where('id', '=', input.runId).executeTakeFirst()
      if (!currentPlanner || currentPlanner.cancel_requested_at || currentPlanner.status === 'cancelled') return false
      sources = await resolveEvidenceSources(this.db, { tenantId: input.tenantId, userId: research!.user_id, refs })
      return sources.length === refs.length && sources.every(source => source.source_kind !== 'unknown' &&
        source.backing_state !== 'unavailable' && !record(source).resolution_failed)
    }
    if (!(await revalidateDisclosure())) throw new Error('EVIDENCE_RESEARCH_CHAT_REPORT_SOURCE_UNAVAILABLE')
    const reportTurn = await this.chatTurns.get(input.tenantId, research!.chat_turn_id)
    // The old failed-operation path may already have completed Chat with a failure explanation.
    // Preserve that one attributed final; deliver the reviewed report as its plain supplement.
    const completedMessage = report.report_kind === 'closing' && reportTurn?.status === 'completed' && reportTurn.final_message_id
      ? await this.db.selectFrom('chat_messages').select('message_params')
        .where('thread_id', '=', research!.thread_id!).where('id', '=', reportTurn.final_message_id).executeTakeFirst()
      : null
    const completedParams = record(completedMessage?.message_params)
    const thisClosingAlreadyCommitted = completedParams.research_report_kind === 'closing' &&
      completedParams.research_report_run_id === research!.id &&
      completedParams.research_report_revision === report.report_revision
    const deliveryKind = report.report_kind === 'closing' && reportTurn?.status === 'completed' && !thisClosingAlreadyCommitted
      ? 'addendum' : report.report_kind
    const delivered = await this.chatTurns.finalizeBackgroundDependencyResult({
      tenantId: input.tenantId, turnId: research!.chat_turn_id, sessionId: originSessionId,
      originRunId, dependencyType: 'workplanner', dependencyRunId: input.runId,
      brokerRunId: broker.id, content: report.answer, sources, evidenceResearchRunId: research!.id,
      researchReport: { runId: research!.id, kind: deliveryKind,
        revision: report.report_revision },
      messageParams: { incomplete: record(report.coverage).status !== 'complete' }, revalidateDisclosure,
      ...(report.report_kind === 'closing' && reportTurn?.status === 'failed' && reportTurn.final_message_id
        ? { expectedFailedMessageId: reportTurn.final_message_id } : {}),
    })
    if (delivered.message && ['created', 'already_finalized'].includes(delivered.kind)) {
      const receipt = { report_kind: report.report_kind, report_revision: report.report_revision,
        message_id: delivered.message.id }
      await this.db.transaction().execute(async (trx: any) => {
        const currentPlanner = await trx.selectFrom('workplanner_run').select(['status', 'cancel_requested_at'])
          .where('tenant_id', '=', input.tenantId).where('id', '=', input.runId).forUpdate().executeTakeFirst()
        const currentBroker = await trx.selectFrom('tool_broker_run').select(['status', 'cancel_requested_at'])
          .where('tenant_id', '=', input.tenantId).where('id', '=', broker.id).forUpdate().executeTakeFirst()
        if (!currentPlanner || currentPlanner.cancel_requested_at ||
            ['cancelled', 'cancel_requested'].includes(currentPlanner.status) || !currentBroker ||
            currentBroker.cancel_requested_at || ['cancelled', 'cancel_requested'].includes(currentBroker.status)) return
        const settlesResearch = report.report_kind === 'closing' &&
          ['failed', 'timed_out', 'completed', 'partial'].includes(currentPlanner.status)
        const complete = pack.status === 'completed' && record(report.coverage).status === 'complete'
        const updated = await trx.updateTable('evidence_research_run').set({
          ...(report.report_kind === 'closing' ? { final_message_id: delivered.message!.id } : {}),
          ...(settlesResearch ? {
            status: complete ? 'completed' : 'completed_with_warnings',
            completed_at: sql`coalesce(completed_at, now())`,
            progress_key: complete ? 'workplanner.completed' : 'workplanner.partial',
            progress_label: complete ? 'Recherche abgeschlossen' : 'Recherche mit Einschränkungen abgeschlossen',
            status_message: complete ? 'Der Abschlussbericht ist verfügbar.' : 'Der Abschlussbericht mit den bisherigen Ergebnissen und Einschränkungen ist verfügbar.',
          } : {}),
          interim_result_json: sql<any>`jsonb_set(coalesce(interim_result_json, '{}'::jsonb),
            '{chat_report_delivery}', ${JSON.stringify(receipt)}::jsonb)`, updated_at: new Date(),
        }).where('tenant_id', '=', input.tenantId).where('id', '=', research!.id)
          .where('status', '<>', 'cancelled').where('cancelled_at', 'is', null)
          .where(sql<boolean>`interim_result_json->'chat_report' = ${JSON.stringify(raw)}::jsonb`)
          .where((eb: any) => eb.or([eb('final_message_id', 'is', null), eb('final_message_id', '=', delivered.message!.id),
            ...(report.report_kind !== 'closing' ? [sql<boolean>`true`] : [])])).returning('id').executeTakeFirst()
        if (updated && settlesResearch) {
          const notifications = new NotificationService(trx)
          const origin = await notifications.getSourceRunOrigin({ tenantId: input.tenantId, sourceRunId: originRunId })
          await notifications.notifyResultReady({ tenantId: input.tenantId, userId: research!.user_id!, origin,
            entityType: 'evidence_research_run', entityId: research!.id, title: 'Recherchebericht verfügbar',
            body: complete ? 'Der Abschlussbericht ist im ursprünglichen Gespräch verfügbar.'
              : 'Der Abschlussbericht mit bisherigen Ergebnissen und Einschränkungen ist im ursprünglichen Gespräch verfügbar.',
            href: `/chat?conversation=${encodeURIComponent(research!.thread_id!)}`,
            metadata: { workplanner_run_id: input.runId, status: complete ? 'completed' : 'completed_with_warnings' },
          })
        }
      })
    }
    if (rawChildBinding === undefined && report.report_kind === 'closing' && delivered.message && ['created', 'already_finalized'].includes(delivered.kind)) {
      await this.closeDeliveredResearchReport({ ...input, researchId: research!.id, brokerRunId: broker.id, report: raw })
    }
    return outcome(delivered.kind === 'created' ? 'delivered' : delivered.kind === 'already_finalized'
      ? 'already_delivered' : delivered.kind === 'cancelled' ? 'cancelled' : 'not_ready')
  }

  async deliverForRun(input: {
    tenantId: string
    runId: string
  }): Promise<WorkPlannerChatHandoffResult> {
    const plannerRow = await (this.db as any)
      .selectFrom('workplanner_run')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .executeTakeFirst()
    if (!plannerRow) {
      return {
        kind: 'missing',
        workplanner_run_id: input.runId,
        broker_run_id: null,
        chat: null,
      }
    }

    const broker = plannerRow.parent_broker_run_id
      ? await this.brokerRuns.get(input.tenantId, plannerRow.parent_broker_run_id) : null
    // Cancellation must reach its lifecycle finalizer before the report producer can reject it.
    if (broker && (broker.status === 'cancel_requested' || broker.status === 'cancelled')) {
      if (hasOwn(record(broker.execution_snapshot_json), 'child_binding')) {
        return this.deliverEvidenceResearchChildHandoff({ tenantId: input.tenantId, runId: input.runId,
          brokerRunId: broker.id, executionSnapshot: broker.execution_snapshot_json })
      }
      return this.finalizeCancelledHandoff({ ...input, broker })
    }
    const reportDelivery = await this.deliverResearchChatReport(input, plannerRow)
    if (reportDelivery) return reportDelivery
    const plannerStatus = plannerRow.status as WorkPlannerRunStatus
    if (!HANDOFF_READY_STATUSES.has(plannerStatus)) {
      return {
        kind: 'not_ready',
        workplanner_run_id: input.runId,
        broker_run_id: plannerRow.parent_broker_run_id ?? null,
        chat: null,
      }
    }
    if (!plannerRow.parent_broker_run_id) {
      return {
        kind: 'not_linked',
        workplanner_run_id: input.runId,
        broker_run_id: null,
        chat: null,
      }
    }

    if (!broker) {
      return {
        kind: 'missing',
        workplanner_run_id: input.runId,
        broker_run_id: plannerRow.parent_broker_run_id,
        chat: null,
      }
    }
    if (hasOwn(record(broker.execution_snapshot_json), 'child_binding')) {
      return this.deliverEvidenceResearchChildHandoff({
        tenantId: input.tenantId,
        runId: input.runId,
        brokerRunId: broker.id,
        executionSnapshot: broker.execution_snapshot_json,
      })
    }
    if (broker.status === 'cancel_requested' || broker.status === 'cancelled') {
      return this.finalizeCancelledHandoff({
        tenantId: input.tenantId,
        runId: input.runId,
        broker,
      })
    }
    // A terminal chat consumer may only receive its retained result. Never route it through
    // freshTerminalBrief/briefFreshFromRecovery, which can execute new business work.
    const deliveryOrigin = broker.agent_session_id && broker.agent_session_run_id
      ? await getWorkPlannerDeliveryOriginRun(agentSessionScope(input.tenantId, this.db), { runId: broker.agent_session_run_id, sessionId: broker.agent_session_id })
      : null
    const deliveryTurn = deliveryOrigin?.chat_turn_id
      ? await this.chatTurns.get(input.tenantId, deliveryOrigin.chat_turn_id)
      : null
    if (deliveryTurn && ['failed', 'completed', 'cancelled'].includes(deliveryTurn.status)) {
      const outcome = (kind: WorkPlannerChatHandoffResult['kind']): WorkPlannerChatHandoffResult => ({
        kind, workplanner_run_id: input.runId, broker_run_id: broker.id, chat: null,
      })
      if (deliveryTurn.status === 'cancelled' || deliveryTurn.cancel_requested_at) return outcome('cancelled')
      if (deliveryTurn.status === 'completed') {
        await this.repairMissingFinalMessageLinks({
          tenantId: input.tenantId, workplannerRunId: input.runId, apply: true,
        })
        return outcome('already_delivered')
      }
      const scope = {
        tenantId: input.tenantId, turnId: deliveryTurn.id,
        sessionId: broker.agent_session_id!, originRunId: broker.agent_session_run_id!,
        dependencyType: 'workplanner' as const, dependencyRunId: input.runId, brokerRunId: broker.id,
        expectedFailedMessageId: deliveryTurn.final_message_id ?? undefined,
      }
      const eligible = await this.chatTurns.readFailedBackgroundDelivery(scope)
      const binding = terminalHandoffWorkPlannerBinding(broker)
      if (!eligible || binding.kind !== 'bound' || binding.runId !== input.runId) return outcome('not_ready')
      const finalNodes = await this.db.selectFrom('workplanner_node')
        .select(['node_key', 'status', 'output_json'])
        .where('tenant_id', '=', input.tenantId).where('run_id', '=', input.runId)
        .where('node_type', '=', 'final_pack').orderBy('created_at', 'asc').execute()
      const facts = briefSourceScopeFactsFromFinalNodes(finalNodes)
      if (!facts) return outcome('not_ready')
      const revalidateDisclosure = async () => {
        const resolution = await this.sourceAuthority.resolve({
          tenantId: input.tenantId, requestedBy: eligible.requesterUserId,
          workPlannerRunId: input.runId, sourceScopeFacts: facts,
        })
        if (resolution.kind === 'unavailable' && resolution.reason === 'source_resolution_failed') {
          throw new Error('BACKGROUND_DELIVERY_SOURCE_PROBE_FAILED')
        }
        // fresh_only can authorize an empty current set; it is never authority for old prose.
        if (resolution.kind !== 'exact') return false
        if (!(await this.sourceAuthority.authorizeResolution(input.tenantId, resolution))) {
          // The canonical authorizer deliberately hides denial vs probe failure. Both stay
          // undisclosed; the existing bounded handoff retry handles a transient failure.
          throw new Error('BACKGROUND_DELIVERY_SOURCE_UNAVAILABLE')
        }
        return true
      }
      if (!(await revalidateDisclosure())) return outcome('not_ready')
      // Preserve the exact canonical envelope, including partial evidence, limitations and
      // any fresh-reexecution disclosure. Current exact source policy gates all retained prose.
      const safeResult = eligible.retainedResult
      // Policy is checked again immediately before egress and at the exact failed-message commit.
      const current = await this.chatTurns.readFailedBackgroundDelivery({ ...scope,
        expectedFailedMessageId: eligible.failedMessageId })
      if (!current || !(await revalidateDisclosure())) return outcome('not_ready')
      const reply = await collectStoppedChatReply(this.db, {
        tenantId: input.tenantId, threadId: eligible.turn.thread_id,
        userMessageId: eligible.turn.user_message_id, runId: eligible.failedRunId,
        userId: eligible.requesterUserId,
      }, 'background_delivery_failed', undefined, safeResult, async () =>
        Boolean(await this.chatTurns.readFailedBackgroundDelivery({ ...scope,
          expectedFailedMessageId: eligible.failedMessageId })) && await revalidateDisclosure())
      if (!reply) throw new Error('BACKGROUND_DELIVERY_REPLY_UNAVAILABLE')
      const delivered = await this.chatTurns.finalizeBackgroundDependencyResult({
        ...scope, expectedFailedMessageId: eligible.failedMessageId,
        content: reply.content, sources: reply.sources, messageParams: reply.messageParams,
        revalidateDisclosure,
      })
      if (delivered.kind === 'created') return outcome('delivered')
      if (delivered.kind === 'already_finalized') return outcome('already_delivered')
      if (delivered.kind === 'cancelled') return outcome('cancelled')
      return outcome('not_ready')
    }
    if (TERMINAL_BROKER_STATUSES.has(broker.status as ToolBrokerRunStatus)) {
      const binding = terminalHandoffWorkPlannerBinding(broker)
      if (binding.kind === 'missing' && broker.capability_id === TOOL_BROKER_BRIEF_CAPABILITY_ID) {
        return this.freshTerminalBrief({
          tenantId: input.tenantId,
          workPlannerRunId: input.runId,
          plan: plannerRow.plan_json,
          broker,
        })
      }
      if (binding.kind !== 'bound' || binding.runId !== input.runId) {
        return {
          kind: 'not_ready',
          workplanner_run_id: input.runId,
          broker_run_id: broker.id,
          chat: null,
        }
      }
    }
    const caseReread =
      broker.capability_id === CASE_RESEARCH_CAPABILITY_ID
        ? parseCaseResearchRereadMetadata(broker.execution_snapshot_json)
        : null
    const briefRecoveryRequestedAt =
      broker.capability_id === TOOL_BROKER_BRIEF_CAPABILITY_ID
        ? briefFreshRecoveryRequestedAt(plannerRow.plan_json)
        : null
    const briefTerminalReplayRequestedAtValue =
      broker.capability_id === TOOL_BROKER_BRIEF_CAPABILITY_ID
        ? briefTerminalReplayRequestedAt(broker.plan_json)
        : null
    const brokerFreshReexecution = caseReread
      ? caseResearchRereadDisclosure(caseReread)
      : broker.capability_id === TOOL_BROKER_BRIEF_CAPABILITY_ID
        ? (briefRereadDisclosure(broker.result_json) ?? briefRereadDisclosure(broker.plan_json))
        : null

    const evidenceProjection = await (this.db as any)
      .selectFrom('evidence_research_run')
      .select([
        'id',
        'status',
        'handoff_message_id',
        'final_message_id',
        'thread_id',
        'user_id',
        'tool_broker_run_id',
        'interim_result_json',
        'coverage_json',
        'result_json',
        'sources_json',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('workplanner_run_id', '=', input.runId)
      .where('execution_strategy', '=', 'workplanner_v2')
      .executeTakeFirst()
    const finalNodes = await (this.db as any)
      .selectFrom('workplanner_node')
      .select(['node_key', 'status', 'output_json'])
      .where('tenant_id', '=', input.tenantId)
      .where('run_id', '=', input.runId)
      .where('node_type', '=', 'final_pack')
      .orderBy('created_at', 'asc')
      .limit(8)
      .execute()
    const briefSourceScopeFacts = briefSourceScopeFactsFromFinalNodes(finalNodes)
    const briefSourceResolution = briefSourceScopeFacts
      ? await this.sourceAuthority.resolve({
          tenantId: input.tenantId,
          requestedBy: typeof broker.requested_by === 'string' ? broker.requested_by : null,
          workPlannerRunId: input.runId,
          sourceScopeFacts: briefSourceScopeFacts,
        })
      : broker.capability_id === TOOL_BROKER_BRIEF_CAPABILITY_ID
        ? ({ kind: 'unavailable', reason: 'source_scope_facts_missing_or_invalid' } as const)
        : null
    const briefSourceAuthorization =
      briefSourceResolution?.kind === 'exact' ? briefSourceResolution.source_authorization : null
    const briefSourceAuthorized = briefSourceResolution
      ? await this.sourceAuthority.authorizeResolution(input.tenantId, briefSourceResolution)
      : false
    const briefSourceUnavailableRequiresFreshRun =
      briefSourceResolution?.kind === 'unavailable' &&
      !briefSourceUnavailableIsBindingFailure(briefSourceResolution.reason)
    const terminalBriefNeedsFreshBroker =
      broker.capability_id === TOOL_BROKER_BRIEF_CAPABILITY_ID &&
      TERMINAL_BROKER_STATUSES.has(broker.status as ToolBrokerRunStatus) &&
      (briefSourceResolution?.kind === 'fresh_only' ||
        briefSourceUnavailableRequiresFreshRun ||
        (briefSourceResolution?.kind === 'exact' && !briefSourceAuthorized))
    if (terminalBriefNeedsFreshBroker) {
      return this.freshTerminalBrief({
        tenantId: input.tenantId,
        workPlannerRunId: input.runId,
        plan: plannerRow.plan_json,
        broker,
      })
    }
    if (
      broker.capability_id === TOOL_BROKER_BRIEF_CAPABILITY_ID &&
      (plannerStatus === 'completed' || plannerStatus === 'partial') &&
      (briefSourceUnavailableRequiresFreshRun ||
        ((briefSourceResolution?.kind === 'exact' ||
          briefSourceResolution?.kind === 'fresh_only') &&
          !briefSourceAuthorized))
    ) {
      const reconstructed = reconstructToolBrokerBriefInput(plannerRow.plan_json)
      if (!reconstructed) {
        throw new Error('Background brief canonical recovery plan is missing or malformed.')
      }
      const successor = await this.briefBroker.briefFreshFromRecovery(
        {
          ...reconstructed,
          tenantId: input.tenantId,
          requestedBy: typeof broker.requested_by === 'string' ? broker.requested_by : null,
          agentSessionId:
            typeof broker.agent_session_id === 'string' ? broker.agent_session_id : null,
          agentSessionRunId:
            typeof broker.agent_session_run_id === 'string' ? broker.agent_session_run_id : null,
          surface: 'worker',
          background: true,
          priorWorkPlannerRunId: input.runId,
        },
        broker.id
      )
      return {
        kind: 'not_ready',
        workplanner_run_id: successor.workplanner_run_id,
        broker_run_id: successor.broker_run_id,
        chat: null,
      }
    }
    const nestedFreshReexecution =
      briefSourceResolution?.kind === 'fresh_only'
        ? (briefSourceResolution.nested_runs.find((run) => run.fresh_reexecution)
            ?.fresh_reexecution ?? null)
        : null
    const freshReexecution =
      brokerFreshReexecution ??
      (briefRecoveryRequestedAt || briefTerminalReplayRequestedAtValue
        ? toolBrokerRereadNotice(new Date().toISOString())
        : null) ??
      nestedFreshReexecution
    const freshOnlyLimitations =
      briefSourceResolution?.kind === 'fresh_only' ? briefSourceResolution.limitations : []
    const failedRequiredNode =
      plannerStatus === 'failed' || plannerStatus === 'timed_out'
        ? await (this.db as any)
            .selectFrom('workplanner_node')
            .select(['node_type'])
            .where('tenant_id', '=', input.tenantId)
            .where('run_id', '=', input.runId)
            .where('required', '=', true)
            .where('status', '=', 'failed')
            .orderBy('finished_at', 'asc')
            .executeTakeFirst()
        : null
    let finalOutputs = finalNodes.map((node: any) => ({
      node_key: node.node_key,
      status: node.status,
      ...safeOutputProjection(node.output_json),
    }))
    if (
      plannerStatus !== 'cancelled' &&
      !finalOutputs.some((output: any) => output.schema === EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA)
    ) {
      if (evidenceProjection) {
        const existing = safeOutputProjection(evidenceProjection.result_json)
        if (existing.schema === EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA) {
          finalOutputs = [
            {
              node_key: 'persisted_final_pack',
              status: 'completed',
              ...existing,
            },
          ]
        }
      }
    }
    const baseSafeResult =
      evidenceProjection && (plannerStatus === 'failed' || plannerStatus === 'timed_out')
        ? evidenceResearchFailureProjection({
            status: plannerStatus,
            stage: failedRequiredNode?.node_type,
            partialEvidencePreserved: Boolean(
              evidenceProjection.interim_result_json || plannerRow.partial_result_json
            ),
            coverage: plannerRow.coverage_json,
          })
        : {
            schema: 'sara.workplanner.background-result.v1',
            workplanner_run_id: input.runId,
            broker_run_id: broker.id,
            status: plannerStatus,
            coverage: plannerRow.coverage_json ?? {},
            partial_result: safeWorkPlannerPartialResultProjection(plannerRow.partial_result_json),
            final_outputs: finalOutputs,
          }
    const disclosureLimitations = [
      ...freshOnlyLimitations,
      ...(freshReexecution ? [freshReexecution.message] : []),
    ]
    const safeResult =
      disclosureLimitations.length > 0
        ? {
            ...baseSafeResult,
            ...(freshReexecution ? { fresh_reexecution: freshReexecution } : {}),
            limitations: boundedStrings(
              [...boundedStrings(record(baseSafeResult).limitations, 31), ...disclosureLimitations],
              32
            ),
          }
        : baseSafeResult

    const targetBrokerStatus = brokerTerminalStatus(plannerStatus)
    if (
      broker.capability_id === TOOL_BROKER_BRIEF_CAPABILITY_ID &&
      (targetBrokerStatus === 'completed' || targetBrokerStatus === 'partial') &&
      (!briefSourceResolution || briefSourceResolution.kind === 'unavailable')
    ) {
      throw new Error('Background brief source authorization is missing or malformed.')
    }
    const terminalTransition: Parameters<ToolBrokerRunService['transition']>[0] = {
      tenantId: input.tenantId,
      runId: broker.id,
      from: ['created', 'planning', 'executing', 'waiting_for_provider', 'paginating'],
      to: targetBrokerStatus,
      statusMessage:
        plannerStatus === 'waiting_for_user'
          ? 'Background research requires user input.'
          : `Background research reached ${plannerStatus}.`,
      result: safeResult,
      coverage: plannerRow.coverage_json ?? {},
      metrics: {
        ...record(plannerRow.metrics_json),
        terminal_workplanner_run_id: input.runId,
      },
      ...(briefSourceAuthorization ? { sourceAuthorization: briefSourceAuthorization } : {}),
      ...(plannerStatus === 'failed' || plannerStatus === 'timed_out'
        ? {
            error: plannerRow.error_json ?? { code: `WORKPLANNER_${plannerStatus.toUpperCase()}` },
          }
        : {}),
    }
    if (briefSourceResolution && !briefSourceAuthorized) {
      throw new Error('Background brief source authorization was revoked before publication.')
    }
    const finalizedBroker = await this.brokerRuns.transition(terminalTransition)
    if (finalizedBroker.status === 'cancel_requested' || finalizedBroker.status === 'cancelled') {
      return {
        kind: 'not_ready',
        workplanner_run_id: input.runId,
        broker_run_id: broker.id,
        chat: null,
      }
    }
    if (terminalHandoffWorkPlannerRunId(finalizedBroker) !== input.runId) {
      return {
        kind: 'not_ready',
        workplanner_run_id: input.runId,
        broker_run_id: broker.id,
        chat: null,
      }
    }
    const hasOriginSessionRun =
      Boolean(finalizedBroker.agent_session_id) && Boolean(finalizedBroker.agent_session_run_id)
    const originRun = hasOriginSessionRun
      ? await getWorkPlannerCompletedChatOriginRun(agentSessionScope(input.tenantId, (this.db as any)), { runId: finalizedBroker.agent_session_run_id, sessionId: finalizedBroker.agent_session_id })
      : null
    const originTurn = originRun?.chat_turn_id
      ? await (this.db as any).selectFrom('chat_turn').select('thread_id')
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', originRun.chat_turn_id)
          .executeTakeFirst()
      : null
    const chatHandoffReady = Boolean(originRun?.chat_turn_id)
    if (!TERMINAL_BROKER_STATUSES.has(broker.status as ToolBrokerRunStatus)) {
      await this.brokerRuns
        .appendEvent({
          tenantId: input.tenantId,
          runId: broker.id,
          category: 'terminal',
          eventType: `workplanner.handoff.${plannerStatus}`,
          phase: 'background_handoff',
          status: targetBrokerStatus,
          safeDetail: {
            workplanner_run_id: input.runId,
            chat_handoff_ready: chatHandoffReady,
            ...(chatHandoffReady
              ? {}
              : {
                  chat_handoff_blocked_reason: originRun
                    ? 'origin_chat_turn_missing'
                    : 'origin_session_run_missing',
                }),
          },
          coverage: plannerRow.coverage_json ?? {},
        })
        .catch(() => undefined)
    }

    if (!finalizedBroker.agent_session_id || !finalizedBroker.agent_session_run_id) {
      return {
        kind: 'not_linked',
        workplanner_run_id: input.runId,
        broker_run_id: broker.id,
        chat: null,
      }
    }
    if (!originRun?.chat_turn_id) {
      return {
        kind: 'not_linked',
        workplanner_run_id: input.runId,
        broker_run_id: broker.id,
        chat: null,
      }
    }

    const evidenceFinal = finalOutputs.find(
      (output: any) => output.schema === EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA
    )
    if (evidenceProjection && typeof evidenceFinal?.answer === 'string') {
      const ownerMatchesOrigin = Boolean(
        evidenceProjection.user_id &&
        evidenceProjection.user_id === finalizedBroker.requested_by &&
        evidenceProjection.thread_id === originTurn?.thread_id
      )
      const storedSources = Array.isArray(evidenceProjection.sources_json)
        ? evidenceProjection.sources_json : []
      const webRefs = ownerMatchesOrigin ? storedSources.flatMap((value: unknown) => {
        const source = record(value)
        return source.source_scope === 'web' && typeof source.ref === 'string' ? [source.ref] : []
      }) : []
      const currentWebSources = webRefs.length
        ? await resolveEvidenceSources(this.db as any, {
            tenantId: input.tenantId,
            userId: evidenceProjection.user_id,
            refs: webRefs,
          })
        : []
      const evidenceSources = messageSourcesFromEvidenceResearch(
        evidenceFinal?.evidence_refs,
        storedSources,
        currentWebSources,
        ownerMatchesOrigin
      )
      const direct = await this.chatTurns.finalizeBackgroundDependencyResult({
        tenantId: input.tenantId,
        turnId: originRun.chat_turn_id,
        sessionId: finalizedBroker.agent_session_id,
        originRunId: finalizedBroker.agent_session_run_id,
        dependencyType: 'workplanner',
        dependencyRunId: input.runId,
        brokerRunId: broker.id,
        content: evidenceFinal.answer,
        sources: evidenceSources,
        // That the research read again is said by the server, beside the answer.
        ...(freshReexecution ? { messageParams: { fresh_reexecution_notice: freshReexecution.message } } : {}),
        evidenceResearchRunId: evidenceProjection.handoff_message_id ? null : evidenceProjection.id,
      })
      if (direct.message) {
        await (this.db as any)
          .updateTable('evidence_research_run')
          .set({ final_message_id: direct.message.id, updated_at: new Date() })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', evidenceProjection.id)
          .where((expression: any) =>
            expression.or([
              expression('final_message_id', 'is', null),
              expression('final_message_id', '=', direct.message!.id),
            ])
          )
          .execute()
      }
      return {
        kind:
          direct.kind === 'created'
            ? 'delivered'
            : direct.kind === 'already_finalized'
              ? 'already_delivered'
              : 'not_linked',
        workplanner_run_id: input.runId,
        broker_run_id: broker.id,
        chat: null,
      }
    }

    const chat = await this.chatTurns.resumeBackgroundDependency({
      tenantId: input.tenantId,
      turnId: originRun.chat_turn_id,
      sessionId: finalizedBroker.agent_session_id,
      originRunId: finalizedBroker.agent_session_run_id,
      dependencyType: 'workplanner',
      dependencyRunId: input.runId,
      brokerRunId: broker.id,
      dependencyStatus: plannerStatus,
      safeResult,
    })
    return {
      kind:
        chat.kind === 'dispatched'
          ? 'delivered'
          : chat.kind === 'queued'
            ? 'queued'
            : chat.kind === 'terminal' || chat.kind === 'already_resumed'
              ? 'already_delivered'
              : 'not_linked',
      workplanner_run_id: input.runId,
      broker_run_id: broker.id,
      chat,
    }
  }

  private async reconcileTerminalResearchRows(tenantId: string, limit: number): Promise<void> {
    await this.db.transaction().execute(async (trx: any) => {
      // Lock the research row used by report publication before checking its canonical result.
      // Each pass drains another page; rows skipped by concurrent workers remain for the next pass.
      const candidates = await sql<{
        id: string
        planner_status: 'failed' | 'timed_out' | 'cancelled'
        status_message: string | null
        coverage_json: Record<string, unknown> | null
        partial_result_json: Record<string, unknown> | null
      }>`SELECT research.id, planner.status AS planner_status, planner.status_message,
          planner.coverage_json, planner.partial_result_json
        FROM evidence_research_run research
        JOIN workplanner_run planner ON planner.id = research.workplanner_run_id
          AND planner.tenant_id = research.tenant_id
        WHERE research.tenant_id = ${tenantId}::uuid
          AND research.execution_strategy = 'workplanner_v2'
          AND research.status IN ('running', 'queued')
          AND planner.status IN ('failed', 'timed_out', 'cancelled')
          AND research.result_json->>'schema' IS DISTINCT FROM ${EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA}
        ORDER BY research.id
        LIMIT ${limit}
        FOR UPDATE OF research SKIP LOCKED`.execute(trx)
      const store = new EvidenceResearchStore(trx)
      for (const row of candidates.rows) {
        await store.projectWorkPlannerRun({
          tenantId, runId: row.id, plannerStatus: row.planner_status,
          statusMessage: row.status_message, coverage: record(row.coverage_json),
          partialResult: row.partial_result_json,
        })
      }
    })
  }

  async recoverReadyHandoffs(input: {
    tenantId: string
    limit?: number
  }): Promise<{ scanned: number; delivered: number; failed: number }> {
    const limit = Math.min(Math.max(Math.floor(input.limit ?? 32), 1), 100)
    await this.reconcileTerminalResearchRows(input.tenantId, limit)
    const reportRecoveryScope = sql<boolean>`(report.id = ${EVIDENCE_RESEARCH_REPORT_RECOVERY_EXCEPTION}::uuid
      OR report.created_at >= ${new Date(EVIDENCE_RESEARCH_REPORT_RECOVERY_FROM)})`
    // Retry cancellation's operational delivery even after Research or its original turn is terminal.
    const pendingCancellation = sql<boolean>`broker.status IN ('cancel_requested', 'cancelled')
      AND NOT COALESCE(broker.execution_snapshot_json ? 'child_binding', FALSE)
      AND (planner.metrics_json #>> '{chat_handoff_cancellation,broker_run_id}' IS DISTINCT FROM broker.id::text
        OR EXISTS (SELECT 1 FROM evidence_research_run closing_debt
          WHERE closing_debt.tenant_id = planner.tenant_id AND closing_debt.workplanner_run_id = planner.id
            AND closing_debt.tool_broker_run_id = broker.id
            AND closing_debt.interim_result_json->'chat_report' IS NOT NULL
            AND planner.metrics_json #>> '{chat_handoff_cancellation,closing_scope_revision}'
              IS DISTINCT FROM COALESCE(closing_debt.input_json->>'_scope_revision', '0'))
        OR EXISTS (SELECT 1 FROM chat_messages closing_message
          JOIN evidence_research_run closing_research
            ON closing_research.tenant_id = planner.tenant_id
            AND closing_research.workplanner_run_id = planner.id
            AND closing_research.tool_broker_run_id = broker.id
            AND closing_research.id::text = closing_message.message_params->>'research_report_run_id'
          WHERE closing_message.thread_id = turn.thread_id AND closing_message.role = 'system'
            AND closing_message.message_params->>'operational_notice_key' =
              'workplanner.cancelled_report:' || planner.id::text || ':r' ||
                COALESCE(closing_research.input_json->>'_scope_revision', '0')
            AND (closing_message.message_params->>'cancelled_report_summary' IS DISTINCT FROM 'true'
              OR closing_message.message_params->>'cancelled_report_source_labels' IS DISTINCT FROM '2'
              OR planner.metrics_json #>> '{chat_handoff_cancellation,closing_notification_message_id}'
                IS DISTINCT FROM closing_message.id::text))
        OR EXISTS (SELECT 1 FROM chat_messages handoff
          WHERE handoff.thread_id = turn.thread_id AND handoff.semantic_type = 'background_handoff'
            AND handoff.superseded_by_message_id IS NULL
            AND (handoff.chat_turn_id = turn.id OR handoff.agent_session_run_id = broker.agent_session_run_id)))
      AND EXISTS (SELECT 1 FROM evidence_research_run cancelled_research
        WHERE cancelled_research.tenant_id = planner.tenant_id
          AND cancelled_research.workplanner_run_id = planner.id
          AND cancelled_research.tool_broker_run_id = broker.id
          AND cancelled_research.execution_strategy = 'workplanner_v2'
          AND (cancelled_research.id = ${EVIDENCE_RESEARCH_REPORT_RECOVERY_EXCEPTION}::uuid
            OR cancelled_research.created_at >= ${new Date(EVIDENCE_RESEARCH_REPORT_RECOVERY_FROM)})
          AND cancelled_research.status NOT IN ('completed', 'completed_with_warnings'))`
    // Reuse this existing queue recovery scan for producer-admitted report milestones.
    // A delivered receipt removes a running research run from the scan until its next report.
    const pendingResearchReport = sql<boolean>`EXISTS (
      SELECT 1 FROM evidence_research_run report
      WHERE report.tenant_id = planner.tenant_id AND report.workplanner_run_id = planner.id
        AND report.tool_broker_run_id = broker.id AND report.status <> 'cancelled'
        AND planner.status NOT IN ('cancelled', 'cancel_requested')
        AND broker.status NOT IN ('cancelled', 'cancel_requested')
        AND (planner.status <> 'failed' OR ${reportRecoveryScope})
        AND report.interim_result_json->'chat_report' IS NOT NULL
        AND ((report.interim_result_json->'chat_report'->>'report_kind',
             report.interim_result_json->'chat_report'->>'report_revision') IS DISTINCT FROM
            (report.interim_result_json->'chat_report_delivery'->>'report_kind',
             report.interim_result_json->'chat_report_delivery'->>'report_revision')
          OR (report.interim_result_json->'chat_report'->>'report_kind' = 'closing'
            AND ${reportRecoveryScope}
            AND planner.status IN ('failed', 'timed_out', 'completed', 'partial')
            AND report.status NOT IN ('completed', 'completed_with_warnings', 'failed', 'cancelled'))))`
    // A crash after the receipt but before the broker CAS must remain selectable.
    const pendingBrokerClose = sql<boolean>`broker.status IN ('created', 'planning', 'executing', 'waiting_for_provider', 'paginating')
      AND NOT COALESCE(broker.execution_snapshot_json ? 'child_binding', FALSE)
      AND planner.cancel_requested_at IS NULL AND broker.cancel_requested_at IS NULL
      AND planner.status IN ('failed', 'timed_out', 'completed', 'partial')
      AND EXISTS (SELECT 1 FROM evidence_research_run report
        WHERE report.tenant_id = planner.tenant_id AND report.workplanner_run_id = planner.id
          AND report.tool_broker_run_id = broker.id AND report.execution_strategy = 'workplanner_v2'
          AND report.status IN ('completed', 'completed_with_warnings') AND report.cancelled_at IS NULL
          AND report.interim_result_json #>> '{chat_report,report_kind}' = 'closing'
          AND report.interim_result_json #>> '{chat_report_delivery,report_kind}' = 'closing'
          AND report.interim_result_json #>> '{chat_report,report_revision}' =
            report.interim_result_json #>> '{chat_report_delivery,report_revision}'
          AND report.interim_result_json #>> '{chat_report,report_scope_revision}' =
            COALESCE(report.input_json->>'_scope_revision', '0')
          AND report.final_message_id::text = report.interim_result_json #>> '{chat_report_delivery,message_id}')`
    const failedResearchReport = sql<boolean>`EXISTS (
      SELECT 1 FROM evidence_research_run report
      WHERE report.tenant_id = planner.tenant_id AND report.workplanner_run_id = planner.id
        AND report.tool_broker_run_id = broker.id AND report.execution_strategy = 'workplanner_v2'
        AND report.status <> 'cancelled' AND planner.status = 'failed'
        AND ${reportRecoveryScope}
        AND (report.interim_result_json->'chat_report' IS NULL
          OR (report.interim_result_json->'chat_report'->>'report_kind' = 'interim'
            AND report.final_message_id IS NULL)))`
    const { rows } = await listWorkPlannerReadyHandoffsPage(agentSessionScope(input.tenantId, this.db), { readyStatuses: Array.from(HANDOFF_READY_STATUSES), reportRecoveryScope, pendingCancellation, pendingResearchReport, failedResearchReport, pendingBrokerClose }, { size: limit })

    let delivered = 0
    let failed = 0
    for (const row of rows) {
      try {
        const result = await this.deliverForRun({ tenantId: input.tenantId, runId: row.id })
        if (
          result.kind === 'delivered' ||
          result.kind === 'owner_inbox_only' ||
          result.kind === 'queued'
        ) {
          delivered += 1
        }
        if (record(row.metrics_json).chat_handoff_recovery) {
          await this.db.updateTable('workplanner_run').set({
            metrics_json: sql`metrics_json - 'chat_handoff_recovery'`,
          }).where('tenant_id', '=', input.tenantId).where('id', '=', row.id).execute()
        }
      } catch (error) {
        failed += 1
        const code = typeof (error as any)?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test((error as any).code)
          ? (error as any).code as string : 'HANDOFF_RECOVERY_FAILED'
        await this.db.transaction().execute(async transaction => {
          const attempts = sql<number>`LEAST(3, COALESCE((metrics_json #>> '{chat_handoff_recovery,failed_attempts}')::integer, 0) + 1)`
          const updated = await transaction.updateTable('workplanner_run').set({
            metrics_json: sql`jsonb_set(metrics_json, '{chat_handoff_recovery}', jsonb_build_object(
              'failed_attempts', ${attempts}, 'last_error_code', ${code}::text,
              'state', CASE WHEN ${attempts} >= 3 THEN 'needs_attention' ELSE 'retry_pending' END,
              'failed_at', ${new Date().toISOString()}::text))`,
            status_message: sql`CASE WHEN ${attempts} >= 3
              THEN 'Die Ergebnisübergabe braucht Eingriff. Die bisherigen Ergebnisse bleiben erhalten.'
              ELSE status_message END`,
          }).where('tenant_id', '=', input.tenantId).where('id', '=', row.id)
            .where(sql<boolean>`metrics_json #>> '{chat_handoff_recovery,state}' IS DISTINCT FROM 'needs_attention'`)
            .returning('metrics_json').executeTakeFirst()
          const recovery = record(record(updated?.metrics_json).chat_handoff_recovery)
          if (recovery.state === 'needs_attention') {
            const userId = row.requested_by ?? row.broker_requested_by
            if (userId) {
              // A missing notification source must not roll back the durable retry limit.
              await sql`SAVEPOINT handoff_attention_notification`.execute(transaction)
              try {
                await new NotificationService(transaction as any).notifyWorkPlannerNeedsAttention({
                  tenantId: input.tenantId, userId, runId: row.id,
                  sourceRunId: row.source_run_id, threadId: row.thread_id,
                })
              } catch {
                await sql`ROLLBACK TO SAVEPOINT handoff_attention_notification`.execute(transaction)
                console.error('WorkPlanner handoff needs attention: notification unavailable', {
                  tenant_id: input.tenantId, run_id: row.id,
                })
              }
              await sql`RELEASE SAVEPOINT handoff_attention_notification`.execute(transaction)
            }
          }
          console.error('WorkPlanner handoff recovery failed', {
            tenant_id: input.tenantId, run_id: row.id, error_code: code,
            failed_attempts: recovery.failed_attempts, state: recovery.state,
          })
        })
      }
    }
    return { scanned: rows.length, delivered, failed }
  }
}

export const workPlannerChatHandoffService = new WorkPlannerChatHandoffService()

export const workPlannerChatHandoffInternals = {
  HANDOFF_READY_STATUSES,
  TERMINAL_BROKER_STATUSES,
  brokerTerminalStatus,
  safeOutputProjection,
  safeWorkPlannerPartialResultProjection,
  safeBriefOutputProjection,
  messageSourcesFromEvidenceRefs,
  evidenceResearchFailureProjection,
  reconstructToolBrokerBriefInput,
  briefFreshRecoveryRequestedAt,
  briefTerminalReplayRequestedAt,
  terminalHandoffWorkPlannerRunId,
  exactChildBindingMatches,
  isEvidenceResearchFinalPack,
  validateEvidenceResearchFinalPack,
  workPlannerDependencyFromWait,
  WORKPLANNER_DEPENDENCY_WAIT_SCHEMA,
  briefSourceScopeFactsFromFinalNodes,
}
