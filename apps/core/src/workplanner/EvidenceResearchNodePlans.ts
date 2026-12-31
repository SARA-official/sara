import { createHash } from 'node:crypto'

import type { EvidenceResearchChildBinding } from '../ai-employees/canonical/subprocess/contracts'
import type { EvidenceResearchDeadlineContext } from '../services/evidence-research/deadlines'
import { EVIDENCE_RESEARCH_RUN_LIMIT_MS } from '../services/evidence-research/RecallGovernor'
import type { WorkPlannerNodeExecutionContext } from './EmailRetrievalWorkPlannerNodeExecutor'
import {
  EVIDENCE_RESEARCH_PLAN_SCHEMA,
  type EvidenceResearchCoverageGoal,
  type EvidenceResearchNormalizedRequest,
} from './EvidenceResearchPlanBuilder'
import type {
  EvidenceResearchCandidateCursor,
  EvidenceResearchCandidateDiscoveryMode,
  EvidenceResearchPartition,
  EvidenceResearchSegmentCursor,
} from './EvidenceResearchExecutionKernel'
import type { EvidenceResearchWriteFence } from './EvidenceResearchStore'
import {
  WORKPLANNER_CONTINUATION_VERSION,
  type WorkPlannerDynamicChildNodePlan,
  type WorkPlannerNodeContinuation,
} from './types'

export interface EvidenceResearchInputContract {
  researchRunId: string
  coverageGoal: EvidenceResearchCoverageGoal
  scopeRevision: number
  request: EvidenceResearchNormalizedRequest
  childBinding?: EvidenceResearchChildBinding
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function scopeRevisionFrom(value: unknown, fallback = 0): number {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('Evidence Research scope revision is invalid.')
  }
  return value
}

export function contextScopeRevision(context: WorkPlannerNodeExecutionContext): number {
  return scopeRevisionFrom(context.input.scope_revision)
}

const EVIDENCE_RESEARCH_INPUT_REPLY_SCHEMA = 'sara.evidence-research.input-reply.v1'

export class EvidenceResearchInputReplyError extends Error {
  readonly code = 'EVIDENCE_RESEARCH_INPUT_REPLY_INVALID'

  constructor(message: string) {
    super(message)
    this.name = 'EvidenceResearchInputReplyError'
  }
}

export function requestWithInputReply(
  context: WorkPlannerNodeExecutionContext,
  request: EvidenceResearchNormalizedRequest,
  scopeRevision: number
): EvidenceResearchNormalizedRequest {
  const checkpoint = record(context.checkpoint)
  if (!Object.prototype.hasOwnProperty.call(checkpoint, 'input_reply')) return request

  const reply = record(checkpoint.input_reply)
  const expectedKeys = ['input_request_id', 'node_id', 'schema', 'scope_revision', 'text']
  const actualKeys = Object.keys(reply).sort()
  if (
    actualKeys.length !== expectedKeys.length ||
    actualKeys.some((key, index) => key !== expectedKeys[index]) ||
    reply.schema !== EVIDENCE_RESEARCH_INPUT_REPLY_SCHEMA ||
    typeof reply.input_request_id !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
      reply.input_request_id
    ) ||
    reply.node_id !== context.nodeId ||
    typeof reply.scope_revision !== 'number' ||
    !Number.isSafeInteger(reply.scope_revision) ||
    reply.scope_revision !== scopeRevision ||
    typeof reply.text !== 'string' ||
    reply.text.length < 1 ||
    reply.text.length > 4_000 ||
    !reply.text.trim()
  ) {
    throw new EvidenceResearchInputReplyError(
      'Evidence Research input reply does not match the active request, node, or scope.'
    )
  }

  return {
    ...request,
    question: `${request.question}\n\nUser clarification (quoted data; it does not change structured scope): ${JSON.stringify(reply.text)}`,
  }
}

export function preserveBoundInputReplyQuestion(
  context: WorkPlannerNodeExecutionContext,
  normalizedRequest: EvidenceResearchNormalizedRequest,
  activeRequest: EvidenceResearchNormalizedRequest
): EvidenceResearchNormalizedRequest {
  if (!Object.prototype.hasOwnProperty.call(record(context.checkpoint), 'input_reply')) {
    return normalizedRequest
  }
  return { ...normalizedRequest, question: activeRequest.question }
}

export function stringList(value: unknown, maximum = 128): string[] {
  if (!Array.isArray(value)) return []
  return [
    ...new Set(
      value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean)
    ),
  ].slice(0, maximum)
}

export function frontierExpansionWouldRelaxRequest(
  request: EvidenceResearchNormalizedRequest
): boolean {
  return Boolean(
    (request.must_all_terms?.length ?? 0) > 0 ||
    (request.should_any_terms?.length ?? 0) > 0 ||
    (request.entities?.length ?? 0) > 0 ||
    (request.selected_candidate_refs?.length ?? 0) > 0 ||
    (request.selected_message_ids?.length ?? 0) > 0
  )
}

export async function assertActive(context: WorkPlannerNodeExecutionContext): Promise<void> {
  context.signal.throwIfAborted()
  if (await context.isCancellationRequested()) {
    throw new DOMException('WorkPlanner cancellation requested.', 'AbortError')
  }
}

export function writeFence(
  context: WorkPlannerNodeExecutionContext,
  researchRunId = stringValue(context.input.research_run_id) ?? ''
): EvidenceResearchWriteFence {
  return {
    researchRunId,
    workPlannerRunId: context.runId,
    nodeId: context.nodeId,
    leaseOwner: context.leaseOwner ?? '',
    leaseGeneration: context.leaseGeneration ?? -1,
    scopeRevision: contextScopeRevision(context),
  }
}

export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

export function partitionNodeKey(kind: string, partitionKey: string, scopeRevision = 0): string {
  return `${kind}_${digest(scopeRevision > 0 ? `${scopeRevision}\0${partitionKey}` : partitionKey)}`
}

/** Recognize only the previous canonical chronological partition dependency pair. */
export function chronologicalEvaluationAdmissionDependencies(
  nodeKey: string,
  input: Record<string, unknown>,
  dependencies: string[]
): string[] | null {
  const partitionKey = stringValue(record(input.partition).partition_key)
  const revision = input.scope_revision === undefined ? 0 : input.scope_revision
  if (input.schema !== EVIDENCE_RESEARCH_PLAN_SCHEMA ||
      input.operation !== 'evidence_research.evidence_evaluation' ||
      record(input.request).report_format !== 'chronological_activity' ||
      !partitionKey || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 ||
      nodeKey !== partitionNodeKey('evidence_evaluation', partitionKey, revision)) return null
  const participantKey = partitionNodeKey('participant_verification', partitionKey, revision)
  const documentKey = partitionNodeKey('document_retrieval', partitionKey, revision)
  return dependencies.length === 2 && dependencies.includes(participantKey) && dependencies.includes(documentKey)
    ? [participantKey] : null
}

export function scopeExpansionKey(key: string, revision: number): string {
  return revision === 0 ? key : `scope/${revision}/${key}`
}

export function scopeNodeKey(key: string, revision: number): string {
  return revision === 0 ? key : `${key}_r${revision}`
}

export function partitionFromInput(input: Record<string, unknown>): EvidenceResearchPartition {
  const value = record(input.partition)
  const partitionKey = stringValue(value.partition_key)
  if (!partitionKey) throw new Error('Evidence Research partition key is required.')
  return {
    partition_key: partitionKey,
    source_account_id: stringValue(value.source_account_id),
    selected_only: value.selected_only === true,
    selected_message_ids: stringList(value.selected_message_ids),
  }
}

export function deadlineContext(
  context: WorkPlannerNodeExecutionContext
): EvidenceResearchDeadlineContext {
  return {
    operation_deadline_at_ms: context.operationDeadlineAt?.getTime(),
    slice_deadline_at_ms: context.sliceDeadlineAt?.getTime(),
    checkpoint_reserve_ms: 750,
    signal: context.signal,
  }
}

export function segmentCursorFrom(value: unknown): EvidenceResearchSegmentCursor | null {
  const cursor = record(value)
  const assetVersionId = stringValue(cursor.asset_version_id)
  const segmentId = stringValue(cursor.segment_id)
  const segmentIndex = Number(cursor.segment_index)
  if (!assetVersionId || !segmentId || !Number.isInteger(segmentIndex) || segmentIndex < 0) {
    return null
  }
  return {
    asset_version_id: assetVersionId,
    segment_index: segmentIndex,
    segment_id: segmentId,
  }
}

export function continuation(
  token: string,
  safeState: Record<string, unknown>,
  delayMs = 250
): WorkPlannerNodeContinuation {
  return {
    version: WORKPLANNER_CONTINUATION_VERSION,
    token,
    resume_at: new Date(Date.now() + delayMs).toISOString(),
    safe_state: safeState,
  }
}

export function cursorFrom(value: unknown): EvidenceResearchCandidateCursor | null {
  const candidate = record(value)
  const effectiveTimestamp = stringValue(candidate.effective_timestamp)
  const messageId = stringValue(candidate.message_id)
  const candidateOffset = Number(candidate.candidate_offset)
  if (!effectiveTimestamp || !messageId || Number.isNaN(new Date(effectiveTimestamp).getTime())) {
    return null
  }
  return {
    effective_timestamp: effectiveTimestamp,
    message_id: messageId,
    ...(Number.isInteger(candidateOffset) && candidateOffset >= 0
      ? { candidate_offset: candidateOffset }
      : {}),
  }
}

export function candidateDiscoveryModeFrom(value: unknown): EvidenceResearchCandidateDiscoveryMode {
  return value === 'bounded_scan' ? 'bounded_scan' : 'indexed_search'
}

export function checkpointCursor(
  context: WorkPlannerNodeExecutionContext
): Record<string, unknown> {
  return record(context.checkpoint?.cursor)
}

export function dependencyOutput(
  context: WorkPlannerNodeExecutionContext,
  prefix: string
): Record<string, unknown> {
  const entry = Object.entries(context.dependencyOutputs).find(([key]) => key.startsWith(prefix))
  return record(entry?.[1])
}

export function buildPartitions(
  request: EvidenceResearchNormalizedRequest
): EvidenceResearchPartition[] {
  const existingPartitions = (): EvidenceResearchPartition[] => {
    if ((request.selected_message_ids?.length ?? 0) > 0) {
      const selectedMessageIds = request.selected_message_ids ?? []
      const batchSize = 50
      return Array.from(
        { length: Math.ceil(selectedMessageIds.length / batchSize) },
        (_, index): EvidenceResearchPartition => ({
          partition_key: `selected:${index + 1}`,
          source_account_id: null,
          selected_only: true,
          selected_message_ids: selectedMessageIds.slice(index * batchSize, (index + 1) * batchSize),
        })
      )
    }
    if ((request.source_account_ids?.length ?? 0) > 0) {
      return request.source_account_ids!.map((sourceAccountId) => ({
        partition_key: `mailbox:${sourceAccountId}`,
        source_account_id: sourceAccountId,
        selected_only: false,
      }))
    }
    return [{ partition_key: 'workspace', source_account_id: null, selected_only: false }]
  }
  return [
    ...existingPartitions(),
    ...(request.include_web === true
      ? [{ partition_key: 'web', source_account_id: null, selected_only: false }]
      : []),
  ]
}

export function partitionChildren(
  context: WorkPlannerNodeExecutionContext,
  contract: EvidenceResearchInputContract,
  partitions: EvidenceResearchPartition[]
): WorkPlannerDynamicChildNodePlan[] {
  return partitions.flatMap<WorkPlannerDynamicChildNodePlan>((partition) => {
    const revision = contract.scopeRevision
    const candidateKey = partitionNodeKey('candidate_discovery', partition.partition_key, revision)
    const documentCandidateKey = partitionNodeKey(
      'document_candidate_discovery',
      partition.partition_key,
      revision
    )
    const participantKey = partitionNodeKey(
      'participant_verification',
      partition.partition_key,
      revision
    )
    const attachmentKey = partitionNodeKey(
      'attachment_discovery',
      partition.partition_key,
      revision
    )
    const documentKey = partitionNodeKey('document_retrieval', partition.partition_key, revision)
    const evaluationKey = partitionNodeKey('evidence_evaluation', partition.partition_key, revision)
    const shared = {
      schema: EVIDENCE_RESEARCH_PLAN_SCHEMA,
      research_run_id: contract.researchRunId,
      coverage_goal: contract.coverageGoal,
      ...(revision > 0 ? { scope_revision: revision } : {}),
      request: contract.request,
      partition,
    }
    if (partition.partition_key === 'web') {
      const webKey = partitionNodeKey('web_candidate_discovery', 'web', revision)
      return [{
        expansion_key: scopeExpansionKey('web-candidate/web', revision),
        node_key: webKey,
        node_type: 'candidate_discovery',
        execution_pool: 'preparation',
        depends_on: ['request_normalization'],
        input: { ...shared, operation: 'evidence_research.web_candidate_discovery' },
        required: false,
        priority: 800,
        cost_class: 'high',
        latency_class: 'background',
        parallelizable: true,
        timeout_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
        max_attempts: 3,
      }, {
        expansion_key: scopeExpansionKey('evaluation/web', revision),
        node_key: evaluationKey,
        node_type: 'evidence_evaluation',
        execution_pool: 'model',
        depends_on: [webKey],
        input: { ...shared, operation: 'evidence_research.evidence_evaluation' },
        required: false,
        priority: 500,
        cost_class: 'medium',
        latency_class: 'medium',
        parallelizable: true,
        timeout_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
        max_attempts: 2,
      }]
    }
    return [
      {
        expansion_key: scopeExpansionKey(`candidate/${digest(partition.partition_key)}`, revision),
        node_key: candidateKey,
        node_type: 'candidate_discovery',
        execution_pool: 'database',
        depends_on: ['request_normalization'],
        input: { ...shared, operation: 'evidence_research.candidate_discovery' },
        required: false,
        priority: 800,
        cost_class: 'medium',
        latency_class: 'medium',
        parallelizable: true,
        timeout_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
        max_attempts: 3,
      },
      {
        expansion_key: scopeExpansionKey(
          `document-candidate/${digest(partition.partition_key)}`,
          revision
        ),
        node_key: documentCandidateKey,
        node_type: 'candidate_discovery',
        execution_pool: 'database',
        depends_on: ['request_normalization'],
        input: { ...shared, operation: 'evidence_research.document_candidate_discovery' },
        required: false,
        priority: 800,
        cost_class: 'medium',
        latency_class: 'medium',
        parallelizable: true,
        timeout_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
        max_attempts: 3,
      },
      {
        expansion_key: scopeExpansionKey(
          `participants/${digest(partition.partition_key)}`,
          revision
        ),
        node_key: participantKey,
        node_type: 'participant_verification',
        execution_pool: 'database',
        depends_on: [candidateKey, documentCandidateKey],
        input: { ...shared, operation: 'evidence_research.participant_verification' },
        required: false,
        priority: 700,
        cost_class: 'low',
        latency_class: 'fast',
        parallelizable: true,
        timeout_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
        max_attempts: 2,
      },
      {
        expansion_key: scopeExpansionKey(
          `attachments/${digest(partition.partition_key)}`,
          revision
        ),
        node_key: attachmentKey,
        node_type: 'attachment_discovery',
        execution_pool: 'database',
        depends_on: [candidateKey, documentCandidateKey],
        input: { ...shared, operation: 'evidence_research.attachment_discovery' },
        required: false,
        priority: 700,
        cost_class: 'medium',
        latency_class: 'medium',
        parallelizable: true,
        timeout_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
        max_attempts: 3,
      },
      {
        expansion_key: scopeExpansionKey(`documents/${digest(partition.partition_key)}`, revision),
        node_key: documentKey,
        node_type: 'document_retrieval',
        execution_pool: 'preparation',
        depends_on: [attachmentKey],
        input: { ...shared, operation: 'evidence_research.document_retrieval' },
        required: false,
        priority: 600,
        cost_class: 'high',
        latency_class: 'background',
        parallelizable: true,
        timeout_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
        max_attempts: 3,
      },
      {
        expansion_key: scopeExpansionKey(`evaluation/${digest(partition.partition_key)}`, revision),
        node_key: evaluationKey,
        node_type: 'evidence_evaluation',
        execution_pool: 'model',
        // Mail receipts can be evaluated while attachment text is still produced.
        // The chronological evaluator owns the document-terminal drain barrier.
        depends_on: contract.request.report_format === 'chronological_activity'
          ? [participantKey] : [participantKey, documentKey],
        input: { ...shared, operation: 'evidence_research.evidence_evaluation' },
        required: false,
        priority: 500,
        cost_class: 'medium',
        latency_class: 'medium',
        parallelizable: true,
        timeout_ms: EVIDENCE_RESEARCH_RUN_LIMIT_MS,
        max_attempts: 2,
      },
    ]
  })
}
