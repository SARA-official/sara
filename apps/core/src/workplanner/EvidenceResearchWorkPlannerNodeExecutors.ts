import type { Kysely } from 'kysely'
import { createHash } from 'node:crypto'
import { assetService } from '../services/AssetService'
import { resolveEvidenceSources, registerEvidenceResearchWebCapture } from './EvidenceSourceResolution'
import { UNTRUSTED_PAGE_CONTENT_NOTICE, WEB_BROWSE_CAPTURE_SCHEMA } from '../services/browser/WebBrowseService'
import { discoverEvidenceResearchWeb, type EvidenceResearchWebDiscoveryState } from './EvidenceResearchWebDiscovery'
import { evidenceResearchReadableStatus } from './EvidenceResearchStore'

import { getDatabase, type Database } from '../config/database'
import { evidenceResearchChildBindingSchema } from '../ai-employees/canonical/subprocess/contracts'
import { ModelEvidenceResearchAnswerSynthesizer } from '../services/evidence-research/EvidenceResearchModelStages'
import type {
  WorkPlannerNodeExecutionContext,
  WorkPlannerNodeExecutor,
} from './EmailRetrievalWorkPlannerNodeExecutor'
import {
  KyselyEvidenceResearchExecutionKernel,
  type EvidenceResearchExecutionKernelPort,
  type EvidenceResearchPartition,
} from './EvidenceResearchExecutionKernel'
import { recordEvidenceResearchStep } from '../services/evidence-research/ProgressNarration'
import {
  parseFrontierTermsInput,
  resolveFrontierLeadSelection,
} from '../services/evidence-research/FrontierLeadSelection'
import {
  callerSuppliedAnchorResolution,
  isEvidenceResearchParticipantTerm,
  evidenceResearchParticipantSelectors,
  evidenceResearchSubjectHasNoMailMatches,
  resolveEvidenceResearchAnchors,
} from '../services/evidence-research/TermAnchoring'
import {
  EVIDENCE_RESEARCH_NODE_TIMEOUT_MS,
  describeEvidenceResearchSeal,
  inspectEvidenceResearchRecall,
  resolveEvidenceResearchRecallBudget,
} from '../services/evidence-research/RecallGovernor'
import type { EvidenceResearchAnswerSynthesizer } from '../services/evidence-research/ResearchStageContracts'
import {
  EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA,
  EVIDENCE_RESEARCH_SYNTHESIS_SCHEMA,
  reductionClaimsFromValue,
  selectSynthesisFindings,
} from '../services/evidence-research/ResearchSynthesisSelection'
import {
  buildEvidenceResearchChatDeliveryFence,
  buildEvidenceResearchMailboxInsufficientPartition,
  EVIDENCE_RESEARCH_PLAN_SCHEMA,
  EvidenceResearchDateRangeError,
  assertEvidenceResearchDateRange,
  normalizeEvidenceResearchPlanRequest,
  evidenceResearchSearchTerms,
  type EvidenceResearchCoverageGoal,
  type EvidenceResearchNormalizedRequest,
} from './EvidenceResearchPlanBuilder'
import {
  EvidenceResearchStore,
  stableEvidenceResearchKey,
  type EvidenceResearchFindingInput,
} from './EvidenceResearchStore'
import {
  type WorkPlannerDynamicChildNodePlan,
  type WorkPlannerNodeContinuation,
  type WorkPlannerNodeExecutionResult,
  type WorkPlannerNodeType,
} from './types'
import {
  EvidenceResearchInputReplyError,
  assertActive,
  buildPartitions,
  candidateDiscoveryModeFrom,
  checkpointCursor,
  contextScopeRevision,
  continuation,
  cursorFrom,
  deadlineContext,
  dependencyOutput,
  digest,
  frontierExpansionWouldRelaxRequest,
  partitionChildren,
  partitionNodeKey,
  partitionFromInput,
  preserveBoundInputReplyQuestion,
  record,
  requestWithInputReply,
  scopeExpansionKey,
  scopeNodeKey,
  segmentCursorFrom,
  stringList,
  stringValue,
  writeFence,
  type EvidenceResearchInputContract,
} from './EvidenceResearchNodePlans'

export { EvidenceResearchInputReplyError }

export type { EvidenceResearchAnswerSynthesizer } from '../services/evidence-research/ResearchStageContracts'
export {
  EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA,
  EVIDENCE_RESEARCH_SYNTHESIS_COMPLETE_MARKER,
  EVIDENCE_RESEARCH_SYNTHESIS_SCHEMA,
  finalizeEvidenceSynthesisPresentation,
  normalizeEvidenceSynthesisCitations,
  selectSynthesisFindings,
} from '../services/evidence-research/ResearchSynthesisSelection'

function inputContract(context: WorkPlannerNodeExecutionContext): EvidenceResearchInputContract {
  if (context.input.schema !== EVIDENCE_RESEARCH_PLAN_SCHEMA) {
    throw new Error('Unsupported Evidence Research WorkPlanner input schema.')
  }
  const researchRunId = stringValue(context.input.research_run_id)
  if (!researchRunId) throw new Error('Evidence Research WorkPlanner input requires a run id.')
  const coverageGoal = context.input.coverage_goal
  if (!['targeted', 'sufficient', 'exhaustive'].includes(String(coverageGoal))) {
    throw new Error('Evidence Research WorkPlanner input requires a coverage goal.')
  }
  const scopeRevision = contextScopeRevision(context)
  const rawChildBinding = context.input.child_binding
  const parsedChildBinding =
    rawChildBinding === undefined
      ? null
      : evidenceResearchChildBindingSchema.safeParse(rawChildBinding)
  if (
    parsedChildBinding &&
    (!parsedChildBinding.success ||
      parsedChildBinding.data.tenant_id !== context.tenantId ||
      parsedChildBinding.data.requested_by_user_id !== context.requestedBy)
  ) {
    throw new Error('Evidence Research WorkPlanner child binding is invalid for this run.')
  }
  const plannedFormat =
    record(dependencyOutput(context, 'request_normalization').request).report_format ??
    record(dependencyOutput(context, 'source_partition').planned_request).report_format ??
    record(dependencyOutput(context, 'dossier_reduction').interim).report_format ??
    dependencyOutput(context, 'answer_synthesis').report_format
  const request = normalizeEvidenceResearchPlanRequest({
    ...record(context.input.request),
    ...(plannedFormat === 'chronological_activity' ? { report_format: plannedFormat } : {}),
  } as unknown as EvidenceResearchNormalizedRequest)
  return {
    researchRunId,
    coverageGoal: coverageGoal as EvidenceResearchCoverageGoal,
    scopeRevision,
    request: requestWithInputReply(context, request, scopeRevision),
    ...(parsedChildBinding ? { childBinding: parsedChildBinding.data } : {}),
  }
}

function preparationChildren(
  partition: EvidenceResearchPartition,
  researchRunId: string,
  scopeRevision: number,
  assets: Array<{
    asset_id: string
    asset_version_id: string
    filename: string
    preparation_requirement: 'native_text' | 'ocr'
  }>
): WorkPlannerDynamicChildNodePlan[] {
  const children: WorkPlannerDynamicChildNodePlan[] = []
  const uniqueAssets = [...new Map(assets.map((asset) => [asset.asset_version_id, asset])).values()]
  for (const asset of uniqueAssets) {
    const batch = [asset]
    const identity = digest(`${partition.partition_key}:${asset.asset_version_id}`)
    const startKey = scopeNodeKey(`evidence_preparation_start_${identity}`, scopeRevision)
    const waitKey = scopeNodeKey(`evidence_preparation_wait_${identity}`, scopeRevision)
    children.push(
      {
        expansion_key: scopeExpansionKey(`preparation-start/${identity}`, scopeRevision),
        node_key: startKey,
        node_type: 'extraction_job_start',
        execution_pool: 'preparation',
        input: {
          operation: 'ensure_asset_text',
          research_run_id: researchRunId,
          assets: batch,
          ...(scopeRevision > 0 ? { scope_revision: scopeRevision } : {}),
        },
        required: false,
        priority: 650,
        cost_class: 'high',
        latency_class: 'background',
        parallelizable: true,
        timeout_ms: EVIDENCE_RESEARCH_NODE_TIMEOUT_MS,
        max_attempts: 3,
      },
      {
        expansion_key: scopeExpansionKey(`preparation-wait/${identity}`, scopeRevision),
        node_key: waitKey,
        node_type: 'extraction_job_wait',
        execution_pool: 'preparation',
        depends_on: [startKey],
        input: {
          operation: 'wait_for_asset_text',
          research_run_id: researchRunId,
          assets: batch,
          ...(scopeRevision > 0 ? { scope_revision: scopeRevision } : {}),
        },
        required: false,
        priority: 640,
        cost_class: 'low',
        latency_class: 'background',
        parallelizable: true,
        timeout_ms: EVIDENCE_RESEARCH_NODE_TIMEOUT_MS,
        max_attempts: 3,
      }
    )
  }
  return children
}

async function expandDynamicChildren(
  context: WorkPlannerNodeExecutionContext,
  children: WorkPlannerDynamicChildNodePlan[],
  unavailableMessage: string
): Promise<{ insertedNodeCount: number; refusedNodeKeys: Set<string> }> {
  if (!context.expandChildren) {
    throw new Error(unavailableMessage)
  }
  let insertedNodeCount = 0
  const refusedNodeKeys = new Set<string>()
  for (let offset = 0; offset < children.length; offset += 32) {
    const expanded = await context.expandChildren(children.slice(offset, offset + 32))
    insertedNodeCount += expanded.inserted_node_count
    for (const nodeKey of expanded.refused_node_keys ?? []) refusedNodeKeys.add(nodeKey)
  }
  return { insertedNodeCount, refusedNodeKeys }
}

function measureEvidenceResearchStage<T>(context: WorkPlannerNodeExecutionContext, stage: string, operation: () => Promise<T>): Promise<T> {
  return context.measureStage ? context.measureStage(stage, operation) : operation()
}

export class EvidenceResearchWorkPlannerNodeExecutor implements WorkPlannerNodeExecutor {
  private storeInstance?: EvidenceResearchStore
  private synthesizerInstance?: EvidenceResearchAnswerSynthesizer

  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    store?: EvidenceResearchStore,
    private readonly kernel: EvidenceResearchExecutionKernelPort = new KyselyEvidenceResearchExecutionKernel(
      db
    ),
    synthesizer?: EvidenceResearchAnswerSynthesizer
  ) {
    this.storeInstance = store
    this.synthesizerInstance = synthesizer
  }

  // Store imports the planner's persisted-value helpers. Its singleton constructs this
  // executor during module loading; defer the back-reference until execution, after loading.
  private get store(): EvidenceResearchStore {
    return this.storeInstance ??= new EvidenceResearchStore(this.db)
  }

  private get synthesizer(): EvidenceResearchAnswerSynthesizer {
    return this.synthesizerInstance ??= new ModelEvidenceResearchAnswerSynthesizer(this.store)
  }

  supports(nodeType: WorkPlannerNodeType, input: Readonly<Record<string, unknown>>): boolean {
    return (
      typeof input.operation === 'string' &&
      input.operation.startsWith('evidence_research.') &&
      [
        'request_normalization',
        'source_partition',
        'candidate_discovery',
        'participant_verification',
        'attachment_discovery',
        'document_retrieval',
        'evidence_evaluation',
        'dossier_reduction',
        'answer_synthesis',
        'final_pack',
        'chat_delivery',
      ].includes(nodeType)
    )
  }

  async execute(context: WorkPlannerNodeExecutionContext): Promise<WorkPlannerNodeExecutionResult> {
    return this.executeOperation(context)
  }

  async resume(
    context: WorkPlannerNodeExecutionContext,
    continuationValue: WorkPlannerNodeContinuation
  ): Promise<WorkPlannerNodeExecutionResult> {
    return this.executeOperation(context, continuationValue)
  }

  private async executeOperation(
    context: WorkPlannerNodeExecutionContext,
    continuationValue?: WorkPlannerNodeContinuation
  ): Promise<WorkPlannerNodeExecutionResult> {
    const result = await this.runOperation(context, continuationValue)
    await recordEvidenceResearchStep(this.store as never, {
      tenantId: context.tenantId,
      runId: String(context.input.research_run_id ?? ''),
      nodeId: context.nodeId,
      operation: String(context.input.operation),
      nodeType: context.nodeType,
      status: result.status,
      output: (result as { output?: Record<string, unknown> }).output,
      coverage: (result as { coverage?: Record<string, unknown> }).coverage,
    })
    return result
  }

  private runStartedAtMs(context: WorkPlannerNodeExecutionContext): number {
    const startedAtMs = context.runStartedAt?.getTime()
    if (startedAtMs === undefined || !Number.isFinite(startedAtMs)) {
      throw new Error('Evidence Research requires the persisted run start clock.')
    }
    return startedAtMs
  }

  /** Stop recall, never the required report chain. Uses the same clock on every node. */
  private async sealExpiredRecall(context: WorkPlannerNodeExecutionContext): Promise<string | null> {
    const contract = inputContract(context)
    const budget = resolveEvidenceResearchRecallBudget({
      coverageGoal: contract.coverageGoal,
      basePartitionCount: buildPartitions(contract.request).length,
      reportFormat: contract.request.report_format,
    })
    const elapsedMs = Date.now() - this.runStartedAtMs(context)
    if (budget.delivery_deadline_ms === null || elapsedMs < budget.delivery_deadline_ms) return null
    const reason = describeEvidenceResearchSeal({ reason: 'delivery_deadline', runCandidates: 0, budget })
    await measureEvidenceResearchStage(context, 'store.sealExpansionForRecallBudget', () =>
      this.store.sealExpansionForRecallBudget({ tenantId: context.tenantId,
        fence: writeFence(context), reason, exhaustedReason: 'delivery_deadline' }))
    await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
      measureStage: context.measureStage, tenantId: context.tenantId,
      runId: contract.researchRunId, fence: writeFence(context), coverageGoal: contract.coverageGoal,
      reportFormat: contract.request.report_format, coverageStatus: 'partial', nextCursor: null,
      limitation: reason,
    }))
    return reason
  }

  private async runOperation(
    context: WorkPlannerNodeExecutionContext,
    continuationValue?: WorkPlannerNodeContinuation
  ): Promise<WorkPlannerNodeExecutionResult> {
    await assertActive(context)
    const operation = String(context.input.operation)
    if ([
      'evidence_research.source_partition',
      'evidence_research.candidate_discovery',
      'evidence_research.document_candidate_discovery',
      'evidence_research.web_candidate_discovery',
      'evidence_research.participant_verification',
      'evidence_research.attachment_discovery',
      'evidence_research.document_retrieval',
      'evidence_research.evidence_evaluation',
      'evidence_research.frontier_expansion',
    ].includes(operation)) {
      const limitation = await this.sealExpiredRecall(context)
      if (limitation) {
        const normalizedRequest = dependencyOutput(context, 'request_normalization').request
        return {
          status: 'completed',
          output: {
            stop_reason: 'recall_budget_exhausted',
            budget_exhausted: true,
            scope_limitations: [limitation],
            planned_request: normalizedRequest ?? inputContract(context).request,
          },
          coverage: { status: 'partial', limitation },
        }
      }
    }
    if (operation === 'evidence_research.request_normalization') {
      try {
        return await this.normalize(context)
      } catch (error) {
        if (!(error instanceof EvidenceResearchDateRangeError)) throw error
        context.signal.throwIfAborted()
        return {
          status: 'waiting_for_user',
          output: {
            checkpoint_reason: 'date_range_invalid',
            clarification_question: error.question ??
              'Für welchen genauen Zeitraum soll ich recherchieren? Bitte nenne Anfang und Ende mit Datum.',
          },
          coverage: { status: 'blocked', blocked_reason: 'date_range_invalid' },
          safe_detail: { checkpoint_reason: 'date_range_invalid' },
        }
      }
    }
    if (operation === 'evidence_research.source_partition') {
      return this.partition(context, continuationValue)
    }
    if (operation === 'evidence_research.candidate_discovery') {
      return this.discoverCandidates(context, continuationValue)
    }
    if (operation === 'evidence_research.web_candidate_discovery') {
      return this.discoverWebCandidates(context)
    }
    if (operation === 'evidence_research.document_candidate_discovery') {
      return this.discoverDocumentCandidates(context, continuationValue)
    }
    if (operation === 'evidence_research.participant_verification') {
      return this.verifyParticipants(context, continuationValue)
    }
    if (operation === 'evidence_research.attachment_discovery') {
      return this.discoverAttachments(context, continuationValue)
    }
    if (operation === 'evidence_research.document_retrieval') {
      return this.retrieveDocuments(context, continuationValue)
    }
    if (operation === 'evidence_research.evidence_evaluation') {
      return this.evaluateEvidence(context, continuationValue)
    }
    if (operation === 'evidence_research.frontier_expansion') {
      return this.expandFrontier(context, continuationValue)
    }
    if (operation === 'evidence_research.dossier_reduction_chunk') {
      return this.reduceDossierChunk(context)
    }
    if (operation === 'evidence_research.dossier_reduction') {
      return this.reduceDossier(context)
    }
    if (operation === 'evidence_research.report_snapshot') {
      return this.reportSnapshot(context)
    }
    if (operation === 'evidence_research.answer_synthesis') {
      return this.synthesizeAnswer(context)
    }
    if (operation === 'evidence_research.final_pack') {
      return this.finalPack(context)
    }
    if (operation === 'evidence_research.chat_delivery_fence') {
      const contract = inputContract(context)
      return buildEvidenceResearchChatDeliveryFence(contract.researchRunId, contract.childBinding)
    }
    throw new Error(`Unsupported Evidence Research WorkPlanner operation: ${operation}`)
  }

  private async normalize(
    context: WorkPlannerNodeExecutionContext
  ): Promise<WorkPlannerNodeExecutionResult> {
    const contract = inputContract(context)
    const actorUserId = stringValue(context.requestedBy)
    if (!actorUserId) throw new Error('Evidence Research planning requires an authenticated actor.')
    if (context.input.finish_now === true) {
      const anchoring = callerSuppliedAnchorResolution(contract.request.must_all_terms ?? [])
      const request = contract.request
      return {
        status: 'completed',
        output: {
          schema: 'sara.evidence-research.normalized-request.v2',
          research_run_ref: `evidence_research_run:${contract.researchRunId}`,
          coverage_goal: contract.coverageGoal,
          request,
          anchoring: { anchors: anchoring.anchors, ...anchoring.telemetry },
          stop_reason: 'user_requested_finish_now',
        },
        coverage: { requested_goal: contract.coverageGoal, status: 'partial' },
        safe_detail: {
          coverage_goal: contract.coverageGoal,
          selected_candidate_count: request.selected_message_ids?.length ?? 0,
          user_language: request.user_language ?? 'model-resolved',
          anchor_outcome: anchoring.telemetry.outcome,
          anchor_count: anchoring.anchors.length,
          unmeasured_term_count: anchoring.telemetry.unmeasured_term_count,
          stop_reason: 'user_requested_finish_now',
        },
      }
    }
    if (!this.synthesizer.planRequest) {
      throw new Error('Evidence Research requires an LLM request planner.')
    }
    const plannedRequest = await measureEvidenceResearchStage(context, 'synthesizer.planRequest', () => this.synthesizer.planRequest!({
      tenantId: context.tenantId,
      actorUserId,
      ...(contract.childBinding ? { childBinding: contract.childBinding } : {}),
      researchRunId: contract.researchRunId,
      request: contract.request,
      signal: context.signal,
    }))
    // Validate the exact authoritative window before anchors, partitioning or SQL.
    // Never turn an invalid constraint into an unrestricted search.
    assertEvidenceResearchDateRange(contract.request.date_range ?? plannedRequest.date_range)
    // The planner cannot see the corpus, so terms arrive equally weighted; see
    // TermAnchoring. A caller-supplied constraint is authoritative.
    const anchoring =
      (contract.request.must_all_terms?.length ?? 0) > 0
        ? callerSuppliedAnchorResolution(contract.request.must_all_terms ?? [])
        : await resolveEvidenceResearchAnchors({
            kernel: this.kernel,
            synthesizer: this.synthesizer,
            actorUserId,
            ...(contract.childBinding ? { childBinding: contract.childBinding } : {}),
            planned: plannedRequest,
            tenantId: context.tenantId,
            researchRunId: contract.researchRunId,
            signal: context.signal,
          })
    const normalizedRequest = normalizeEvidenceResearchPlanRequest({
      ...plannedRequest,
      question: contract.request.question,
      user_language: contract.request.user_language ?? plannedRequest.user_language,
      intent: contract.request.intent ?? plannedRequest.intent,
      order_by: contract.request.order_by ?? plannedRequest.order_by,
      entities:
        (contract.request.entities?.length ?? 0) > 0
          ? contract.request.entities
          : plannedRequest.entities,
      source_account_ids:
        (contract.request.source_account_ids?.length ?? 0) > 0
          ? contract.request.source_account_ids
          : plannedRequest.source_account_ids,
      account_emails:
        (contract.request.account_emails?.length ?? 0) > 0
          ? contract.request.account_emails
          : plannedRequest.account_emails,
      must_all_terms: anchoring.anchors.filter(term => !isEvidenceResearchParticipantTerm(term, plannedRequest)),
      should_any_terms:
        contract.scopeRevision > 0
          ? contract.request.should_any_terms
          : plannedRequest.should_any_terms,
      exclude_terms: [
        ...(contract.request.exclude_terms ?? []),
        ...(plannedRequest.exclude_terms ?? []),
      ],
      selected_candidate_refs:
        (contract.request.selected_candidate_refs?.length ?? 0) > 0
          ? contract.request.selected_candidate_refs
          : plannedRequest.selected_candidate_refs,
      selected_message_ids:
        (contract.request.selected_message_ids?.length ?? 0) > 0
          ? contract.request.selected_message_ids
          : plannedRequest.selected_message_ids,
      date_range: contract.request.date_range ?? plannedRequest.date_range,
      direction:
        contract.request.direction !== 'all'
          ? contract.request.direction
          : plannedRequest.direction,
      include_web: contract.request.include_web === true || plannedRequest.include_web === true,
      include_document_text:
        contract.request.include_document_text === false ||
        plannedRequest.include_document_text === false
          ? false
          : true,
      queue_extraction_if_missing:
        contract.request.queue_extraction_if_missing === false ||
        plannedRequest.queue_extraction_if_missing === false
          ? false
          : true,
    })
    const request = preserveBoundInputReplyQuestion(context, normalizedRequest, contract.request)
    const participantEntries = (request.entities ?? []).filter(entity =>
      ['person', 'email'].includes(entity.kind) && entity.role !== 'document_subject')
    const participantSelectors = evidenceResearchParticipantSelectors(request)
    const unresolvedParticipants = participantEntries.length - participantSelectors.selectors.length
    return {
      status: 'completed',
      output: {
        schema: 'sara.evidence-research.normalized-request.v2',
        research_run_ref: `evidence_research_run:${contract.researchRunId}`,
        coverage_goal: contract.coverageGoal,
        request,
        scope_limitations: participantSelectors.complete || participantEntries.length === 0
          ? [] : [`Für ${unresolvedParticipants} von ${participantEntries.length} Beteiligtenangaben fehlt eine ausdrückliche Mailadresse. Es wurde kein unvollständiger Beteiligtenfilter angewendet; ungeklärte Angaben (${unresolvedParticipants}) bleiben im Suchumfang.`],
        // An unanchored run reads identically to an anchored one until its
        // candidate count explodes. The resolution is recorded on the node so
        // the run states which anchors constrain it - or exactly why none do.
        anchoring: {
          anchors: anchoring.anchors,
          ...anchoring.telemetry,
        },
      },
      coverage: { requested_goal: contract.coverageGoal, status: 'not_started' },
      safe_detail: {
        coverage_goal: contract.coverageGoal,
        selected_candidate_count: request.selected_message_ids?.length ?? 0,
        user_language: request.user_language ?? 'model-resolved',
        anchor_outcome: anchoring.telemetry.outcome,
        anchor_count: anchoring.anchors.length,
        unmeasured_term_count: anchoring.telemetry.unmeasured_term_count,
      },
    }
  }

  private async partition(
    context: WorkPlannerNodeExecutionContext,
    continuationValue?: WorkPlannerNodeContinuation
  ): Promise<WorkPlannerNodeExecutionResult> {
    const contract = inputContract(context)
    const normalizedOutput = dependencyOutput(context, 'request_normalization')
    const normalizedRequest = normalizedOutput.request
      ? normalizeEvidenceResearchPlanRequest(
          record(normalizedOutput.request) as unknown as EvidenceResearchNormalizedRequest
        )
      : contract.request
    const plannedRequest = preserveBoundInputReplyQuestion(
      context,
      normalizedRequest,
      contract.request
    )
    if (context.input.finish_now === true) {
      const limitation =
        'Research was stopped at your request; this result uses only evidence already gathered.'
      const interim = await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage,
        tenantId: context.tenantId,
        runId: contract.researchRunId,
        fence: writeFence(context),
        coverageGoal: contract.coverageGoal,
        reportFormat: contract.request.report_format,
        coverageStatus: 'partial',
        nextCursor: null,
        limitation,
      }))
      return {
        status: 'completed',
        output: {
          schema: 'sara.evidence-research.partitions.v2',
          partition_count: 0,
          partition_refs: [],
          child_node_count: 0,
          planned_request: plannedRequest,
          stop_reason: 'user_requested_finish_now',
          limitation,
        },
        coverage: {
          ...record(interim.counts),
          requested_goal: contract.coverageGoal,
          status: 'partial',
        },
        safe_detail: { partition_count: 0, stop_reason: 'user_requested_finish_now' },
      }
    }
    // Only the requesting user's own active mailboxes are read; see scopeEvidenceResearchRequest.
    const scoped = await measureEvidenceResearchStage(context, 'kernel.scopeRequestToActorMailboxes', () => this.kernel.scopeRequestToActorMailboxes({
      tenantId: context.tenantId,
      actorUserId: context.requestedBy ?? '',
      request: plannedRequest,
    }))
    if (!scoped.mailboxScope.readable && !plannedRequest.include_web) {
      await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage,
        tenantId: context.tenantId,
        runId: contract.researchRunId,
        fence: writeFence(context),
        coverageGoal: contract.coverageGoal,
        reportFormat: contract.request.report_format,
        coverageStatus: 'partial',
        limitation: scoped.limitation,
      }))
      return buildEvidenceResearchMailboxInsufficientPartition(contract.coverageGoal, scoped)
    }
    const request = { ...scoped.request, include_web: plannedRequest.include_web === true }
    const anchoring = record(normalizedOutput.anchoring)
    const measuredTerms = Array.isArray(anchoring.measured) ? anchoring.measured.map(record).map(row => ({
      term: stringValue(row.term) ?? '', matches: typeof row.matches === 'number' ? row.matches : -1,
      is_workspace_identity: row.is_workspace_identity === true,
    })) : []
    const mailSubjectEmpty = anchoring.outcome === 'subject_terms_zero' && evidenceResearchSubjectHasNoMailMatches(request, measuredTerms)
    if (mailSubjectEmpty && !request.include_web) {
      const measured = measuredTerms.filter(row => !row.is_workspace_identity && row.matches === 0)
      const limitation = `0 Mail-Treffer für ${measured.length} Suchbegriffe zum Thema „${request.question}“ ` +
        `in ${scoped.mailboxScope.sourceAccountIds.length} aktiven eigenen Postfächern. ` +
        'Dokumente und Anhänge wurden nicht geprüft. Eine Suche nach anderen Kontextthemen wurde nicht gestartet.'
      const interim = await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage, tenantId: context.tenantId, runId: contract.researchRunId,
        fence: writeFence(context), coverageGoal: contract.coverageGoal,
        reportFormat: contract.request.report_format, coverageStatus: 'partial', nextCursor: null, limitation,
      }))
      return {
        status: 'completed',
        output: { schema: 'sara.evidence-research.partitions.v2', partition_count: 0,
          partition_refs: [], child_node_count: 0, planned_request: request,
          stop_reason: 'subject_terms_zero', scope_limitations: [limitation] },
        coverage: { ...record(interim.counts), requested_goal: contract.coverageGoal, status: 'partial' },
        safe_detail: { partition_count: 0, stop_reason: 'subject_terms_zero', measured_subject_terms: measured.length },
      }
    }
    if (!context.expandChildren) {
      throw new Error('WorkPlanner v2 dynamic expansion is unavailable.')
    }
    const resolvedContract = { ...contract, request }
    const skipMailboxPartitions = !scoped.mailboxScope.readable || mailSubjectEmpty ||
      Boolean(scoped.emptySourceAccountIds?.length && !request.source_account_ids?.length)
    const partitions = buildPartitions(request).filter(partition =>
      partition.partition_key === 'web' || !skipMailboxPartitions)
    const requestedOffset = Number(
      continuationValue?.safe_state?.partition_offset ?? context.checkpoint?.partition_offset ?? 0
    )
    const offset =
      Number.isInteger(requestedOffset) && requestedOffset >= 0
        ? Math.min(requestedOffset, partitions.length)
        : 0
    const partitionBatch = partitions.slice(offset, offset + 20)
    const children = partitionChildren(context, resolvedContract, partitionBatch)
    const expanded = await context.expandChildren(children)
    // Children the fan-out budget refused were never inserted and can never
    // become terminal. `areWorkPlannerNodesTerminal` requires every requested
    // key to exist, so counting a refused key here would leave the governor
    // polling forever and the reduction/synthesis/delivery chain unclaimable --
    // the exact failure the 2026-07-28 canaries produced. Excluding them is what
    // makes a budget refusal complete the run with what it has.
    const refusedNodeKeys = new Set(expanded.refused_node_keys ?? [])
    const childKeys = children
      .map((child) => child.node_key)
      .filter((nodeKey) => !refusedNodeKeys.has(nodeKey))
    const childState = await measureEvidenceResearchStage(context, 'store.areWorkPlannerNodesTerminal', () => this.store.areWorkPlannerNodesTerminal({
      tenantId: context.tenantId,
      workPlannerRunId: context.runId,
      nodeKeys: childKeys,
    }))
    const nextOffset = offset + partitionBatch.length

    // The recall governor. This node polls for the whole life of the run, so it
    // is where the operation decides it has spent enough and must deliver.
    // Without it both 2026-07-28 canaries expanded until they were cancelled and
    // returned nothing: expansion kept scheduling work, so the terminal
    // reduction/synthesis/delivery chain never became claimable.
    const budget = resolveEvidenceResearchRecallBudget({
      coverageGoal: contract.coverageGoal,
      basePartitionCount: partitions.length,
      reportFormat: request.report_format,
    })
    // The persisted run clock includes normalization, expansion and every resume.
    const startedAtMs = this.runStartedAtMs(context)
    const runCounts = await measureEvidenceResearchStage(context, 'store.counts', () => this.store.counts(context.tenantId, contract.researchRunId))
    const recall = inspectEvidenceResearchRecall({
      budget,
      runCandidates: runCounts.candidates,
      elapsedMs: Date.now() - startedAtMs,
    })
    // When both limits are reached at the same observation, preserve the
    // delivery-deadline behavior: candidate exhaustion alone is the case where
    // already collected evidence remains useful to evaluate.
    const exhaustedReason =
      recall.remaining_ms !== null && recall.remaining_ms <= 0
        ? 'delivery_deadline'
        : recall.exhausted_reason
    if (exhaustedReason && !childState.allTerminal) {
      const reason = describeEvidenceResearchSeal({
        reason: exhaustedReason,
        runCandidates: runCounts.candidates,
        budget,
      })
      const sealed = await measureEvidenceResearchStage(context, 'store.sealExpansionForRecallBudget', () => this.store.sealExpansionForRecallBudget({
        tenantId: context.tenantId,
        fence: writeFence(context),
        reason,
        exhaustedReason,
      }))
      await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage,
        tenantId: context.tenantId,
        runId: contract.researchRunId,
        counts: runCounts,
        fence: writeFence(context),
        coverageGoal: contract.coverageGoal,
        reportFormat: contract.request.report_format,
        // Explicitly partial, never 'sufficient'. Sealing means leads were left
        // unexamined; relying on coverage derivation to notice the blocked nodes
        // would make honesty depend on evaluation order.
        coverageStatus: 'partial',
        nextCursor: null,
        limitation: reason,
      }))
      await context.checkpointProgress?.({
        checkpoint: {
          run_started_at_ms: startedAtMs,
          partition_offset: nextOffset,
          partition_count: partitions.length,
          sealed_reason: exhaustedReason,
          sealed_node_count: sealed.sealed_node_count,
        },
        progressFingerprint: `partitions:sealed:${exhaustedReason}:${runCounts.candidates}`,
        disposition: 'progressed',
      })
      return {
        status: 'completed',
        output: {
          schema: 'sara.evidence-research.partitions.v2',
          partition_count: partitions.length,
          partition_refs: partitions.map(
            (partition) => `evidence_research_partition:${partition.partition_key}`
          ),
          stop_reason: 'recall_budget_exhausted',
          sealed_node_count: sealed.sealed_node_count,
          run_candidate_count: runCounts.candidates,
          planned_request: request,
          scope_limitations: scoped.limitation ? [scoped.limitation] : [],
          empty_source_account_ids: scoped.emptySourceAccountIds ?? [],
          empty_scope_confirmed: !request.include_web && (scoped.emptySourceAccountIds?.length ?? 0) > 0 && !request.source_account_ids?.length,
        },
        coverage: {
          requested_goal: contract.coverageGoal,
          partitions_total: partitions.length,
          budget_exhausted: true,
          budget_profile: budget.profile,
          limitation: reason,
        },
        safe_detail: {
          partition_count: partitions.length,
          sealed_node_count: sealed.sealed_node_count,
        },
      }
    }

    if (childState.allTerminal && nextOffset >= partitions.length) {
      await context.checkpointProgress?.({
        checkpoint: {
          partition_offset: partitions.length,
          partition_count: partitions.length,
          complete: true,
        },
        progressFingerprint: `partitions:${partitions.length}:complete`,
        disposition: 'progressed',
      })
      return {
        status: 'completed',
        output: {
          schema: 'sara.evidence-research.partitions.v2',
          partition_count: partitions.length,
          partition_refs: partitions.map(
            (partition) => `evidence_research_partition:${partition.partition_key}`
          ),
          child_node_count: childKeys.length,
          planned_request: request,
          scope_limitations: scoped.limitation ? [scoped.limitation] : [],
          empty_source_account_ids: scoped.emptySourceAccountIds ?? [],
          empty_scope_confirmed: !request.include_web && (scoped.emptySourceAccountIds?.length ?? 0) > 0 && !request.source_account_ids?.length,
        },
        coverage: {
          requested_goal: contract.coverageGoal,
          partitions_total: partitions.length,
          partitions_terminal: partitions.length,
        },
        safe_detail: {
          partition_count: partitions.length,
          inserted_child_count: expanded.inserted_node_count,
        },
      }
    }
    const continuationOffset = childState.allTerminal ? nextOffset : offset
    await context.checkpointProgress?.({
      checkpoint: {
        run_started_at_ms: startedAtMs,
        partition_offset: continuationOffset,
        partition_count: partitions.length,
        active_partition_keys: partitionBatch.map((partition) => partition.partition_key),
        run_candidate_count: runCounts.candidates,
        recall_state: recall.state,
      },
      progressFingerprint: `partitions:${continuationOffset}:${childState.terminalCount}/${childKeys.length}`,
      disposition: childState.allTerminal ? 'progressed' : 'waiting',
    })
    const interim = await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage,
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      counts: runCounts,
      fence: writeFence(context),
      coverageGoal: contract.coverageGoal,
      reportFormat: contract.request.report_format,
      coverageStatus: 'in_progress',
      nextCursor: {
        partition_offset: continuationOffset,
        partition_count: partitions.length,
        pending_child_nodes: childKeys.length - childState.terminalCount,
      },
      limitation: scoped.limitation,
    }))
    return {
      status: 'waiting_for_background',
      output: {
        schema: 'sara.evidence-research.partitions.v2',
        partition_count: partitions.length,
        partition_offset: continuationOffset,
        pending_child_nodes: childKeys.filter((key) => !childState.terminalNodeKeys.includes(key)),
        interim_result_ref: `evidence_research_run:${contract.researchRunId}`,
        planned_request: request,
          scope_limitations: scoped.limitation ? [scoped.limitation] : [],
          empty_source_account_ids: scoped.emptySourceAccountIds ?? [],
          empty_scope_confirmed: !request.include_web && (scoped.emptySourceAccountIds?.length ?? 0) > 0 && !request.source_account_ids?.length,
      },
      coverage: record(interim.counts),
      safe_detail: {
        partition_count: partitions.length,
        inserted_child_count: expanded.inserted_node_count,
      },
      continuation: continuation(
        `partition-barrier:${digest(context.runId)}`,
        {
          partition_count: partitions.length,
          child_node_count: childKeys.length,
          partition_offset: continuationOffset,
        },
        1_000
      ),
    }
  }

  private async discoverCandidates(
    context: WorkPlannerNodeExecutionContext,
    continuationValue?: WorkPlannerNodeContinuation
  ): Promise<WorkPlannerNodeExecutionResult> {
    const contract = inputContract(context)
    const partition = partitionFromInput(context.input)
    // Only the canonical normalizer's inferred anchors may be relaxed. A
    // caller-supplied or legacy/unknown mandatory predicate stays authoritative.
    const anchorDecision = record(dependencyOutput(context, 'request_normalization').anchoring)
    const inferredAnchors = new Set(anchorDecision.outcome === 'anchored'
      ? stringList(anchorDecision.anchors).filter(term => (contract.request.must_all_terms ?? []).includes(term)) : [])
    const retryRequest = { ...contract.request, must_all_terms:
      (contract.request.must_all_terms ?? []).filter(term => !inferredAnchors.has(term)) }
    let cursor =
      cursorFrom(continuationValue?.safe_state?.cursor) || cursorFrom(checkpointCursor(context))
    const discoveryMode = candidateDiscoveryModeFrom(
      continuationValue?.safe_state?.discovery_mode ?? context.checkpoint?.discovery_mode
    )
    const indexedRetryCount = Math.max(
      0,
      Number(
        continuationValue?.safe_state?.indexed_retry_count ??
          context.checkpoint?.indexed_retry_count ??
          0
      ) || 0
    )
    const remainingSliceMs = context.sliceDeadlineAt
      ? Math.max(1_000, context.sliceDeadlineAt.getTime() - Date.now() - 500)
      : 30_000
    let unanchoredRetry = continuationValue?.safe_state?.unanchored_retry === true ||
      context.checkpoint?.unanchored_retry === true
    // A checkpoint written while switching to the retry supersedes an older
    // continuation cursor, including after a crash before the retry's first page.
    if (context.checkpoint?.unanchored_retry === true &&
        continuationValue?.safe_state?.unanchored_retry !== true) {
      cursor = cursorFrom(context.checkpoint.cursor)
    }
    const priorPartitionCount = Math.max(0, Number(context.checkpoint?.partition_candidate_count ?? 0) || 0)
    const discoveryDeadlineAt = Date.now() + remainingSliceMs
    const discover = () => this.kernel.discoverCandidates({
      tenantId: context.tenantId,
      actorUserId: context.requestedBy ?? '',
      request: unanchoredRetry ? retryRequest : contract.request,
      partition,
      cursor,
      discoveryMode,
      pageSize: 500,
      deadline: {
        ...deadlineContext(context),
        phase_deadline_at_ms: { email_discovery: discoveryDeadlineAt },
      },
      signal: context.signal,
    })
    let page = await discover()
    const persistedPartitionCount = await measureEvidenceResearchStage(context, 'store.countPartitionEmailCandidates', () => this.store.countPartitionEmailCandidates(
      context.tenantId, contract.researchRunId, partition.partition_key))
    if (!unanchoredRetry && !page.checkpoint_reason && !page.has_more &&
        Math.max(priorPartitionCount, persistedPartitionCount) === 0 && page.candidates.length === 0 &&
        inferredAnchors.size > 0) {
      unanchoredRetry = true
      cursor = null
      await context.checkpointProgress?.({ checkpoint: { cursor: null, unanchored_retry: true,
        partition_key: partition.partition_key, discovery_mode: discoveryMode },
        progressFingerprint: `${partition.partition_key}:unanchored_retry`, disposition: 'progressed' })
      page = await discover()
    }
    if (page.checkpoint_reason) {
      const retryIndexed =
        page.checkpoint_reason === 'statement_timeout' &&
        discoveryMode === 'indexed_search' &&
        indexedRetryCount < 2
      const resumeMode = retryIndexed ? 'indexed_search' : (page.resume_mode ?? discoveryMode)
      const nextIndexedRetryCount = retryIndexed ? indexedRetryCount + 1 : indexedRetryCount
      await context.checkpointProgress?.({
        checkpoint: {
          cursor,
          partition_key: partition.partition_key,
          unanchored_retry: unanchoredRetry,
          partition_candidate_count: Math.max(priorPartitionCount, persistedPartitionCount),
          checkpoint_reason: page.checkpoint_reason,
          discovery_mode: resumeMode,
          indexed_retry_count: nextIndexedRetryCount,
        },
        progressFingerprint: `${partition.partition_key}:${cursor?.message_id ?? 'start'}:${page.checkpoint_reason}:${resumeMode}:${nextIndexedRetryCount}`,
        disposition:
          retryIndexed || (page.resume_mode && page.resume_mode !== discoveryMode)
            ? 'progressed'
            : 'unchanged',
      })
      return {
        status: 'waiting_for_background',
        output: {
          schema: 'sara.evidence-research.candidate-page.v2',
          partition_ref: `evidence_research_partition:${partition.partition_key}`,
          checkpoint_reason: page.checkpoint_reason,
        },
        coverage: {
          requested_goal: contract.coverageGoal,
          partition_complete: false,
          checkpoint_reason: page.checkpoint_reason,
        },
        continuation: continuation(
          `candidate:${digest(partition.partition_key)}`,
          {
            cursor,
            partition_key: partition.partition_key,
          unanchored_retry: unanchoredRetry,
            discovery_mode: resumeMode,
            indexed_retry_count: nextIndexedRetryCount,
          },
          retryIndexed ? 1_000 : 250
        ),
      }
    }
    const persisted = await measureEvidenceResearchStage(context, 'store.upsertCandidates', () => this.store.upsertCandidates({
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      fence: writeFence(context),
      candidates: page.candidates,
    }))
    const partitionCandidateCount = Math.max(priorPartitionCount, await measureEvidenceResearchStage(context, 'store.countPartitionEmailCandidates', () => this.store.countPartitionEmailCandidates(
      context.tenantId, contract.researchRunId, partition.partition_key)))
    const checkpoint = {
      cursor: page.next_cursor,
      partition_key: partition.partition_key,
          unanchored_retry: unanchoredRetry,
      discovered_count: partitionCandidateCount,
      partition_candidate_count: partitionCandidateCount,
      page_candidate_count: persisted.length,
      discovery_mode: page.resume_mode ?? discoveryMode,
    }
    await context.checkpointProgress?.({
      checkpoint,
      progressFingerprint: `${partition.partition_key}:${page.next_cursor?.message_id ?? 'complete'}:${partitionCandidateCount}`,
      disposition: 'progressed',
    })
    await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage,
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      fence: writeFence(context),
      coverageGoal: contract.coverageGoal,
      reportFormat: contract.request.report_format,
      coverageStatus: page.has_more ? 'in_progress' : 'sufficient',
      nextCursor: page.has_more
        ? {
            phase: 'candidate_discovery',
            partition_key: partition.partition_key,
          unanchored_retry: unanchoredRetry,
            cursor: page.next_cursor,
            discovery_mode: page.resume_mode ?? discoveryMode,
          }
        : null,
    }))
    if (page.has_more && page.next_cursor) {
      return {
        status: 'waiting_for_background',
        output: {
          schema: 'sara.evidence-research.candidate-page.v2',
          partition_ref: `evidence_research_partition:${partition.partition_key}`,
          candidate_count: partitionCandidateCount,
          candidate_refs: persisted.slice(0, 24).map((candidate) => candidate.source_ref),
        },
        coverage: {
          requested_goal: contract.coverageGoal,
          candidate_count: partitionCandidateCount,
          partition_complete: false,
        },
        safe_detail: {
          page_candidate_count: persisted.length,
          partition_complete: false,
        },
        continuation: continuation(`candidate:${digest(partition.partition_key)}`, {
          cursor: page.next_cursor,
          partition_key: partition.partition_key,
          unanchored_retry: unanchoredRetry,
          discovery_mode: page.resume_mode ?? discoveryMode,
        }),
      }
    }
    return {
      status: 'completed',
      output: {
        schema: 'sara.evidence-research.candidate-page.v2',
        partition_ref: `evidence_research_partition:${partition.partition_key}`,
        candidate_count: partitionCandidateCount,
        candidate_refs: persisted.slice(0, 24).map((candidate) => candidate.source_ref),
        next_cursor: null,
      },
      coverage: {
        requested_goal: contract.coverageGoal,
        candidate_count: partitionCandidateCount,
        partition_complete: true,
      },
      safe_detail: {
        page_candidate_count: persisted.length,
        partition_complete: true,
      },
    }
  }

  private async verifyParticipants(
    context: WorkPlannerNodeExecutionContext,
    continuationValue?: WorkPlannerNodeContinuation
  ): Promise<WorkPlannerNodeExecutionResult> {
    const contract = inputContract(context)
    const partition = partitionFromInput(context.input)
    const after =
      stringValue(context.checkpoint?.after_candidate_key) ??
      stringValue(continuationValue?.safe_state?.after_candidate_key)
    const candidates = await measureEvidenceResearchStage(context, 'store.listCandidates', () => this.store.listCandidates({
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      partitionKey: partition.partition_key,
      sourceKinds: ['email_message'],
      afterCandidateKey: after,
      limit: 100,
    }))
    const findings: EvidenceResearchFindingInput[] = candidates.map((candidate) => {
      const participants = stringList(candidate.metadata.participants, 32)
      return {
        candidate_id: candidate.id,
        finding_key: stableEvidenceResearchKey('participants', candidate.candidate_key),
        finding_kind: 'coverage',
        claim_status: participants.length > 0 ? 'supported' : 'unknown',
        summary_text:
          participants.length === 1
            ? '1 indexierter Beteiligtenverweis zu dieser Mail geprüft.'
            : participants.length > 1
              ? `${participants.length} indexierte Beteiligtenverweise zu dieser Mail geprüft.`
              : '0 indexierte Beteiligtenverweise zu dieser Mail verfügbar.',
        source_refs: [candidate.source_ref],
        metadata: { participant_count: participants.length },
      }
    })
    await measureEvidenceResearchStage(context, 'store.upsertFindings', () => this.store.upsertFindings({
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      fence: writeFence(context),
      findings,
    }))
    const lastKey = candidates.at(-1)?.candidate_key ?? after
    await context.checkpointProgress?.({
      checkpoint: { after_candidate_key: lastKey, verified_count: candidates.length },
      progressFingerprint: `${partition.partition_key}:${lastKey ?? 'complete'}:${findings.length}`,
      disposition: findings.length > 0 ? 'progressed' : 'unchanged',
    })
    await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage,
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      fence: writeFence(context),
      coverageGoal: contract.coverageGoal,
      reportFormat: contract.request.report_format,
      coverageStatus: 'in_progress',
      nextCursor:
        candidates.length === 100
          ? { phase: 'participant_verification', after_candidate_key: lastKey }
          : null,
    }))
    if (candidates.length === 100 && lastKey) {
      return {
        status: 'waiting_for_background',
        output: {
          participant_finding_count: findings.length,
          evidence_refs: candidates.slice(0, 24).map((candidate) => candidate.source_ref),
        },
        continuation: continuation(`participants:${digest(partition.partition_key)}`, {
          after_candidate_key: lastKey,
        }),
      }
    }
    return {
      status: 'completed',
      output: {
        participant_finding_count: findings.length,
        evidence_refs: candidates.slice(0, 24).map((candidate) => candidate.source_ref),
      },
    }
  }

  private async discoverDocumentCandidates(
    context: WorkPlannerNodeExecutionContext,
    continuationValue?: WorkPlannerNodeContinuation
  ): Promise<WorkPlannerNodeExecutionResult> {
    const contract = inputContract(context)
    const partition = partitionFromInput(context.input)
    const requestedRetryCount = Number(
      continuationValue?.safe_state?.document_seed_retry_count ??
        context.checkpoint?.document_seed_retry_count ??
        0
    )
    const documentSeedRetryCount =
      Number.isInteger(requestedRetryCount) && requestedRetryCount >= 0 ? requestedRetryCount : 0
    const cursor =
      cursorFrom(continuationValue?.safe_state?.cursor) || cursorFrom(checkpointCursor(context))
    const remainingSliceMs = context.sliceDeadlineAt
      ? Math.max(1_000, context.sliceDeadlineAt.getTime() - Date.now() - 500)
      : 30_000
    const page = await measureEvidenceResearchStage(context, 'kernel.discoverDocumentLinkedCandidates', () => this.kernel.discoverDocumentLinkedCandidates({
      tenantId: context.tenantId,
      actorUserId: context.requestedBy ?? '',
      request: contract.request,
      partition,
      cursor,
      pageSize: 500,
      deadline: {
        ...deadlineContext(context),
        phase_deadline_at_ms: { document_text: Date.now() + remainingSliceMs },
      },
      signal: context.signal,
    }))
    if (page.checkpoint_reason) {
      const nextRetryCount = documentSeedRetryCount + 1
      const retryExhausted = nextRetryCount >= 2
      await context.checkpointProgress?.({
        checkpoint: {
          cursor,
          partition_key: partition.partition_key,
          checkpoint_reason: page.checkpoint_reason,
          document_seed_retry_count: nextRetryCount,
          document_seed_skipped: retryExhausted,
        },
        progressFingerprint: `document-seed:${partition.partition_key}:${cursor?.message_id ?? 'start'}:${page.checkpoint_reason}:${nextRetryCount}`,
        disposition: 'progressed',
      })
      if (retryExhausted) {
        const limitation =
          `Indexed document-parent seed discovery for ${partition.partition_key} was skipped ` +
          `after ${nextRetryCount} bounded ${page.checkpoint_reason} checkpoints. ` +
          'Email candidate, attachment, and canonical document retrieval paths continued.'
        await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage,
          tenantId: context.tenantId,
          runId: contract.researchRunId,
          fence: writeFence(context),
          coverageGoal: contract.coverageGoal,
          reportFormat: contract.request.report_format,
          coverageStatus: 'partial',
          limitation,
          nextCursor: null,
        }))
        return {
          status: 'completed',
          output: {
            schema: 'sara.evidence-research.document-candidate-page.v2',
            partition_ref: `evidence_research_partition:${partition.partition_key}`,
            checkpoint_reason: page.checkpoint_reason,
            document_seed_skipped: true,
            retry_count: nextRetryCount,
            limitation,
          },
          coverage: {
            requested_goal: contract.coverageGoal,
            partition_complete: false,
            checkpoint_reason: page.checkpoint_reason,
            retrieval_strategy: 'indexed_document_parent_seed',
            uncovered_scope: `document_parent_seed:${partition.partition_key}`,
          },
          safe_detail: {
            document_seed_skipped: true,
            retry_count: nextRetryCount,
          },
        }
      }
      return {
        status: 'waiting_for_background',
        output: {
          schema: 'sara.evidence-research.document-candidate-page.v2',
          partition_ref: `evidence_research_partition:${partition.partition_key}`,
          checkpoint_reason: page.checkpoint_reason,
          retry_count: nextRetryCount,
        },
        coverage: {
          requested_goal: contract.coverageGoal,
          partition_complete: false,
          checkpoint_reason: page.checkpoint_reason,
          retrieval_strategy: 'indexed_document_parent_seed',
        },
        continuation: continuation(`document-candidate:${digest(partition.partition_key)}`, {
          cursor,
          partition_key: partition.partition_key,
          document_seed_retry_count: nextRetryCount,
        }),
      }
    }
    const persisted = await measureEvidenceResearchStage(context, 'store.upsertCandidates', () => this.store.upsertCandidates({
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      fence: writeFence(context),
      candidates: page.candidates,
    }))
    const counts = await measureEvidenceResearchStage(context, 'store.counts', () => this.store.counts(context.tenantId, contract.researchRunId))
    await context.checkpointProgress?.({
      checkpoint: {
        cursor: page.next_cursor,
        partition_key: partition.partition_key,
        document_seed_count: persisted.length,
      },
      progressFingerprint: `document-seed:${partition.partition_key}:${page.next_cursor?.message_id ?? 'complete'}:${counts.candidates}`,
      disposition: 'progressed',
    })
    await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage,
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      counts,
      fence: writeFence(context),
      coverageGoal: contract.coverageGoal,
      reportFormat: contract.request.report_format,
      coverageStatus: page.has_more ? 'in_progress' : 'sufficient',
      nextCursor:
        page.has_more && page.next_cursor
          ? {
              phase: 'document_candidate_discovery',
              partition_key: partition.partition_key,
              cursor: page.next_cursor,
            }
          : null,
    }))
    if (page.has_more && page.next_cursor) {
      return {
        status: 'waiting_for_background',
        output: {
          schema: 'sara.evidence-research.document-candidate-page.v2',
          partition_ref: `evidence_research_partition:${partition.partition_key}`,
          candidate_count: counts.source_counts.email_message ?? 0,
          candidate_refs: persisted.slice(0, 24).map((candidate) => candidate.source_ref),
        },
        coverage: {
          requested_goal: contract.coverageGoal,
          candidate_count: counts.source_counts.email_message ?? 0,
          partition_complete: false,
          retrieval_strategy: 'indexed_document_parent_seed',
        },
        continuation: continuation(`document-candidate:${digest(partition.partition_key)}`, {
          cursor: page.next_cursor,
          partition_key: partition.partition_key,
        }),
      }
    }
    return {
      status: 'completed',
      output: {
        schema: 'sara.evidence-research.document-candidate-page.v2',
        partition_ref: `evidence_research_partition:${partition.partition_key}`,
        candidate_count: counts.source_counts.email_message ?? 0,
        candidate_refs: persisted.slice(0, 24).map((candidate) => candidate.source_ref),
        next_cursor: null,
      },
      coverage: {
        requested_goal: contract.coverageGoal,
        candidate_count: counts.source_counts.email_message ?? 0,
        partition_complete: true,
        retrieval_strategy: 'indexed_document_parent_seed',
      },
      safe_detail: {
        page_candidate_count: persisted.length,
        partition_complete: true,
        retrieval_strategy: 'indexed_document_parent_seed',
      },
    }
  }

  private async expandNextThread(
    context: WorkPlannerNodeExecutionContext
  ): Promise<WorkPlannerNodeExecutionResult | null> {
    const contract = inputContract(context)
    if (
      contract.coverageGoal !== 'exhaustive' ||
      contract.request.report_format !== 'chronological_activity'
    )
      return null
    if (!this.kernel.expandThreadCandidates)
      throw new Error('Complete report intake requires the canonical thread reader.')
    const partition = partitionFromInput(context.input)
    const candidates = await measureEvidenceResearchStage(context, 'store.listUnexpandedThreads', () => this.store.listUnexpandedThreads({
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      partitionKey: partition.partition_key,
      priorityTerms: evidenceResearchSearchTerms(contract.request),
    }))
    let expandedCount = 0
    let lastCandidate: (typeof candidates)[number] | null = null
    let checkpointReason: 'deadline_exhausted' | 'statement_timeout' | null = null
    // Rank one worklist per batch, then keep canonical authority fresh for each
    // thread. No bodies or authorization decisions are cached by the worklist.
    for (const candidate of candidates) {
      context.signal.throwIfAborted()
      lastCandidate = candidate
      const expanded = await measureEvidenceResearchStage(context, 'kernel.expandThreadCandidates', () => this.kernel.expandThreadCandidates!({
        tenantId: context.tenantId,
        actorUserId: context.requestedBy ?? '',
        request: contract.request,
        partition,
        candidate,
        deadline: deadlineContext(context),
        signal: context.signal,
      }))
      checkpointReason = expanded.checkpoint_reason
      if (checkpointReason) break
      context.signal.throwIfAborted()
      const persisted = await measureEvidenceResearchStage(context, 'store.upsertCandidates', () => this.store.upsertCandidates({
        tenantId: context.tenantId,
        runId: contract.researchRunId,
        fence: writeFence(context),
        candidates: expanded.candidates,
      }))
      await measureEvidenceResearchStage(context, 'store.markSourceReadState', () => this.store.markSourceReadState({
        tenantId: context.tenantId,
        runId: contract.researchRunId,
        fence: writeFence(context),
        candidateIds: [...new Set([candidate.id, ...persisted.map((row) => row.id)])],
        metadata: {
          thread_enumerated: true,
          ...(candidate.metadata.thread_id && !partition.selected_only && !persisted.length
            ? {
                source_unavailable_reason:
                  'The admitted thread has no currently authorized messages in the requested mailbox/date scope.',
              }
            : {}),
        },
      }))
      expandedCount += 1
    }
    if (!lastCandidate) return null
    await context.checkpointProgress?.({
      checkpoint: {
        thread_candidate_id: lastCandidate.id,
        thread_id: lastCandidate.metadata.thread_id ?? null,
        enumerated_thread_count: expandedCount,
        checkpoint_reason: checkpointReason,
      },
      progressFingerprint: `thread:${lastCandidate.id}:${expandedCount}:${checkpointReason ?? 'enumerated'}`,
      disposition: checkpointReason ? 'waiting' : 'progressed',
    })
    await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
      measureStage: context.measureStage,
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      fence: writeFence(context),
      coverageGoal: contract.coverageGoal,
      reportFormat: contract.request.report_format,
      coverageStatus: 'in_progress',
      nextCursor: { phase: 'thread_enumeration', thread_id: lastCandidate.metadata.thread_id ?? null },
    }))
    return {
      status: 'waiting_for_background',
      output: {
        phase: 'thread_enumeration',
        thread_id: lastCandidate.metadata.thread_id ?? null,
        enumerated_thread_count: expandedCount,
        checkpoint_reason: checkpointReason,
      },
      continuation: continuation(`attachments:${digest(partition.partition_key)}`, {}),
    }
  }

  private async discoverAttachments(
    context: WorkPlannerNodeExecutionContext,
    continuationValue?: WorkPlannerNodeContinuation
  ): Promise<WorkPlannerNodeExecutionResult> {
    const contract = inputContract(context)
    const expandedThread = await this.expandNextThread(context)
    if (expandedThread) return expandedThread
    const partition = partitionFromInput(context.input)
    const after =
      stringValue(continuationValue?.safe_state?.after_candidate_key) ??
      stringValue(context.checkpoint?.after_candidate_key)
    const messages = await measureEvidenceResearchStage(context, 'store.listCandidates', () => this.store.listCandidates({
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      partitionKey: partition.partition_key,
      sourceKinds: ['email_message'],
      afterCandidateKey: after,
      limit: 100,
    }))
    const attachments = await measureEvidenceResearchStage(context, 'kernel.discoverAttachments', () => this.kernel.discoverAttachments({
      tenantId: context.tenantId,
      actorUserId: context.requestedBy ?? '',
      messageCandidates: messages,
      deadline: deadlineContext(context),
      signal: context.signal,
    }))
    if (attachments.checkpoint_reason) {
      await context.checkpointProgress?.({
        checkpoint: {
          after_candidate_key: after,
          checkpoint_reason: attachments.checkpoint_reason,
        },
        progressFingerprint: `${partition.partition_key}:${after ?? 'start'}:${attachments.checkpoint_reason}`,
        disposition: 'waiting',
      })
      await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage,
        tenantId: context.tenantId,
        runId: contract.researchRunId,
        fence: writeFence(context),
        coverageGoal: contract.coverageGoal,
        reportFormat: contract.request.report_format,
        coverageStatus: 'in_progress',
        nextCursor: {
          phase: 'attachment_discovery',
          partition_key: partition.partition_key,
          after_candidate_key: after,
          checkpoint_reason: attachments.checkpoint_reason,
        },
      }))
      return {
        status: 'waiting_for_background',
        output: { checkpoint_reason: attachments.checkpoint_reason },
        coverage: {
          partition_complete: false,
          checkpoint_reason: attachments.checkpoint_reason,
        },
        continuation: continuation(`attachments:${digest(partition.partition_key)}`, {
          after_candidate_key: after,
        }),
      }
    }
    const persisted = await measureEvidenceResearchStage(context, 'store.upsertCandidates', () => this.store.upsertCandidates({
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      fence: writeFence(context),
      candidates: attachments.candidates,
    }))
    const files = persisted.filter((candidate) => candidate.source_kind === 'attachment')
    if (contract.request.report_format === 'chronological_activity') {
      await measureEvidenceResearchStage(context, 'store.markSourceReadState', () => this.store.markSourceReadState({
        tenantId: context.tenantId,
        runId: contract.researchRunId,
        fence: writeFence(context),
        candidateIds: messages.map((row) => row.id),
        metadata: { attachments_enumerated: true },
      }))
    }
    const lastKey = messages.at(-1)?.candidate_key ?? after
    await context.checkpointProgress?.({
      checkpoint: { after_candidate_key: lastKey, attachment_count: files.length },
      progressFingerprint: `${partition.partition_key}:${lastKey ?? 'complete'}:${persisted.length}`,
      disposition: persisted.length > 0 ? 'progressed' : 'unchanged',
    })
    await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage,
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      fence: writeFence(context),
      coverageGoal: contract.coverageGoal,
      reportFormat: contract.request.report_format,
      coverageStatus: 'in_progress',
      nextCursor:
        messages.length === 100
          ? { phase: 'attachment_discovery', after_candidate_key: lastKey }
          : null,
    }))
    if (messages.length === 100 && lastKey) {
      return {
        status: 'waiting_for_background',
        output: {
          attachment_count: files.length,
          candidate_refs: files.slice(0, 24).map((candidate) => candidate.source_ref),
        },
        continuation: continuation(`attachments:${digest(partition.partition_key)}`, {
          after_candidate_key: lastKey,
        }),
      }
    }
    return {
      status: 'completed',
      output: {
        attachment_count: files.length,
        candidate_refs: files.slice(0, 24).map((candidate) => candidate.source_ref),
      },
    }
  }

  private async retrieveDocuments(
    context: WorkPlannerNodeExecutionContext,
    continuationValue?: WorkPlannerNodeContinuation
  ): Promise<WorkPlannerNodeExecutionResult> {
    const contract = inputContract(context)
    const partition = partitionFromInput(context.input)
    const after =
      stringValue(continuationValue?.safe_state?.after_candidate_key) ??
      stringValue(context.checkpoint?.after_candidate_key)
    const segmentCursor =
      segmentCursorFrom(continuationValue?.safe_state?.segment_cursor) ??
      segmentCursorFrom(context.checkpoint?.segment_cursor)
    const attachments = await measureEvidenceResearchStage(context, 'store.listCandidates', () => this.store.listCandidates({
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      partitionKey: partition.partition_key,
      sourceKinds: ['attachment'],
      afterCandidateKey: after,
      limit: 50,
    }))
    let documents = await measureEvidenceResearchStage(context, 'kernel.retrieveDocuments', () => this.kernel.retrieveDocuments({
      tenantId: context.tenantId,
      runId: context.runId,
      attachmentCandidates: attachments,
      queuePreparation: contract.request.queue_extraction_if_missing !== false,
      segmentCursor,
      segmentPageSize: 100,
      deadline: deadlineContext(context),
      signal: context.signal,
    }))
    if (documents.checkpoint_reason) {
      await context.checkpointProgress?.({
        checkpoint: {
          after_candidate_key: after,
          segment_cursor: segmentCursor,
          checkpoint_reason: documents.checkpoint_reason,
        },
        progressFingerprint: `${partition.partition_key}:${after ?? 'start'}:${documents.checkpoint_reason}`,
        disposition: 'waiting',
      })
      await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage,
        tenantId: context.tenantId,
        runId: contract.researchRunId,
        fence: writeFence(context),
        coverageGoal: contract.coverageGoal,
        reportFormat: contract.request.report_format,
        coverageStatus: 'in_progress',
        nextCursor: {
          phase: 'document_retrieval',
          partition_key: partition.partition_key,
          after_candidate_key: after,
          segment_cursor: segmentCursor,
          checkpoint_reason: documents.checkpoint_reason,
        },
      }))
      return {
        status: 'waiting_for_background',
        output: { checkpoint_reason: documents.checkpoint_reason },
        coverage: {
          partition_complete: false,
          checkpoint_reason: documents.checkpoint_reason,
        },
        continuation: continuation(`documents:${digest(partition.partition_key)}`, {
          after_candidate_key: after,
          segment_cursor: segmentCursor,
        }),
      }
    }
    if (
      contract.request.report_format === 'chronological_activity' &&
      documents.blocked_attachment_ids.length
    ) {
      await measureEvidenceResearchStage(context, 'store.markSourceReadState', () => this.store.markSourceReadState({
        tenantId: context.tenantId,
        runId: contract.researchRunId,
        fence: writeFence(context),
        candidateIds: documents.blocked_attachment_ids,
        metadata: {
          source_unavailable_reason:
            'Attachment text is unavailable or unsupported for the exact stored asset version.',
        },
      }))
    }
    let preparationAssets = documents.preparation_assets ?? []
    if (preparationAssets.length > 0) {
      if (!context.expandChildren) {
        throw new Error('WorkPlanner v2 preparation expansion is unavailable.')
      }
      const preparation = preparationChildren(
        partition,
        contract.researchRunId,
        contract.scopeRevision,
        preparationAssets
      )
      const preparationExpansion = await expandDynamicChildren(
        context,
        preparation,
        'WorkPlanner v2 preparation expansion is unavailable.'
      )
      const insertedPreparationNodeCount = preparationExpansion.insertedNodeCount
      const preparationState = await measureEvidenceResearchStage(context, 'store.areWorkPlannerNodesTerminal', () => this.store.areWorkPlannerNodesTerminal({
        tenantId: context.tenantId,
        workPlannerRunId: context.runId,
        // A budget-refused child was never inserted, so it can never become
        // terminal. Waiting on it would hang the run the budget exists to bound.
        nodeKeys: preparation
          .map((node) => node.node_key)
          .filter((nodeKey) => !preparationExpansion.refusedNodeKeys.has(nodeKey)),
      }))
      if (preparationState.allTerminal) {
        documents = await measureEvidenceResearchStage(context, 'kernel.retrieveDocuments', () => this.kernel.retrieveDocuments({
          tenantId: context.tenantId,
          runId: context.runId,
          attachmentCandidates: attachments,
          queuePreparation: false,
          segmentCursor,
          segmentPageSize: 100,
          deadline: deadlineContext(context),
          signal: context.signal,
        }))
        preparationAssets = documents.preparation_assets ?? []
      }
      if (!preparationState.allTerminal || preparationAssets.length > 0) {
        await context.checkpointProgress?.({
          checkpoint: {
            after_candidate_key: after,
            segment_cursor: segmentCursor,
            waiting_asset_version_ids: documents.waiting_asset_version_ids,
            preparation_node_count: preparation.length,
          },
          progressFingerprint: `document-preparation:${digest(
            JSON.stringify([
              partition.partition_key,
              after ?? 'start',
              documents.waiting_asset_version_ids,
            ])
          )}`,
          disposition: 'waiting',
        })
        await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage,
          tenantId: context.tenantId,
          runId: contract.researchRunId,
          fence: writeFence(context),
          coverageGoal: contract.coverageGoal,
          reportFormat: contract.request.report_format,
          coverageStatus: 'in_progress',
          nextCursor: {
            phase: 'document_preparation',
            partition_key: partition.partition_key,
            after_candidate_key: after,
            segment_cursor: segmentCursor,
            waiting_asset_version_ids: documents.waiting_asset_version_ids,
          },
        }))
        return {
          status: 'waiting_for_background',
          output: {
            preparation_node_count: preparation.length,
            inserted_preparation_node_count: insertedPreparationNodeCount,
            waiting_asset_version_ids: documents.waiting_asset_version_ids,
          },
          coverage: {
            partition_complete: false,
            waiting_preparation: documents.waiting_asset_version_ids.length,
          },
          continuation: continuation(
            `document-preparation:${digest(partition.partition_key)}`,
            { after_candidate_key: after, segment_cursor: segmentCursor },
            2_000
          ),
        }
      }
    }
    const persisted = await measureEvidenceResearchStage(context, 'store.upsertCandidates', () => this.store.upsertCandidates({
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      fence: writeFence(context),
      candidates: documents.candidates,
    }))
    if (documents.blocked_attachment_ids.length > 0) {
      await measureEvidenceResearchStage(context, 'store.upsertFindings', () => this.store.upsertFindings({
        tenantId: context.tenantId,
        runId: contract.researchRunId,
        fence: writeFence(context),
        findings: documents.blocked_attachment_ids.map((attachmentId) => ({
          candidate_id: attachmentId,
          finding_key: stableEvidenceResearchKey('preparation-blocked', attachmentId),
          finding_kind: 'limitation',
          claim_status: 'unknown',
          summary_text: `Document text preparation is unavailable for this attachment: ${
            stringValue(attachments.find((candidate) => candidate.id === attachmentId)?.metadata.filename) ?? 'no file name stored'}.`,
          source_refs: [],
          metadata: { attachment_candidate_id: attachmentId },
        })),
      }))
    }
    if (documents.waiting_asset_version_ids.length > 0) {
      await context.checkpointProgress?.({
        checkpoint: {
          after_candidate_key: after,
          segment_cursor: segmentCursor,
          waiting_asset_version_count: documents.waiting_asset_version_ids.length,
        },
        progressFingerprint: `${partition.partition_key}:${after ?? 'start'}:waiting:${documents.waiting_asset_version_ids.length}`,
        disposition: 'waiting',
      })
      await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage,
        tenantId: context.tenantId,
        runId: contract.researchRunId,
        fence: writeFence(context),
        coverageGoal: contract.coverageGoal,
        reportFormat: contract.request.report_format,
        coverageStatus: 'in_progress',
        nextCursor: {
          phase: 'document_retrieval',
          after_candidate_key: after,
          segment_cursor: segmentCursor,
          waiting_asset_version_ids: documents.waiting_asset_version_ids,
        },
      }))
      return {
        status: 'waiting_for_background',
        output: {
          document_candidate_count: persisted.length,
          waiting_asset_version_ids: documents.waiting_asset_version_ids,
          candidate_refs: persisted.slice(0, 24).map((candidate) => candidate.source_ref),
        },
        coverage: {
          waiting_preparation: documents.waiting_asset_version_ids.length,
          ready_documents: persisted.length,
        },
        continuation: continuation(
          `documents:${digest(partition.partition_key)}`,
          { after_candidate_key: after, segment_cursor: segmentCursor },
          2_000
        ),
      }
    }
    const lastKey = attachments.at(-1)?.candidate_key ?? after
    await context.checkpointProgress?.({
      checkpoint: {
        after_candidate_key: documents.has_more_segments ? after : lastKey,
        segment_cursor: documents.next_segment_cursor,
        document_candidate_count: persisted.length,
      },
      progressFingerprint: `${partition.partition_key}:${lastKey ?? 'complete'}:${persisted.length}`,
      disposition: persisted.length > 0 ? 'progressed' : 'unchanged',
    })
    await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage,
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      fence: writeFence(context),
      coverageGoal: contract.coverageGoal,
      reportFormat: contract.request.report_format,
      coverageStatus: 'in_progress',
      nextCursor: documents.has_more_segments
        ? {
            phase: 'document_segments',
            after_candidate_key: after,
            segment_cursor: documents.next_segment_cursor,
          }
        : attachments.length === 50
          ? { phase: 'document_retrieval', after_candidate_key: lastKey }
          : null,
      limitation:
        documents.blocked_attachment_ids.length > 0
          ? `${documents.blocked_attachment_ids.length} attachment(s) could not be prepared.`
          : null,
    }))
    if (documents.has_more_segments && documents.next_segment_cursor) {
      return {
        status: 'waiting_for_background',
        output: {
          document_candidate_count: persisted.length,
          candidate_refs: persisted.slice(0, 24).map((candidate) => candidate.source_ref),
        },
        continuation: continuation(`document-segments:${digest(partition.partition_key)}`, {
          after_candidate_key: after,
          segment_cursor: documents.next_segment_cursor,
        }),
      }
    }
    if (attachments.length === 50 && lastKey) {
      return {
        status: 'waiting_for_background',
        output: {
          document_candidate_count: persisted.length,
          candidate_refs: persisted.slice(0, 24).map((candidate) => candidate.source_ref),
        },
        continuation: continuation(`documents:${digest(partition.partition_key)}`, {
          after_candidate_key: lastKey,
        }),
      }
    }
    return {
      status: 'completed',
      output: {
        document_candidate_count: persisted.length,
        blocked_attachment_count: documents.blocked_attachment_ids.length,
        candidate_refs: persisted.slice(0, 24).map((candidate) => candidate.source_ref),
      },
    }
  }

  private async discoverWebCandidates(
    context: WorkPlannerNodeExecutionContext
  ): Promise<WorkPlannerNodeExecutionResult> {
    const contract = inputContract(context)
    const actorUserId = stringValue(context.requestedBy)
    if (!actorUserId) throw new Error('Web research requires an authenticated actor.')
    const saved = record(context.checkpoint?.web_discovery)
    const existing = await this.store.listCandidates({ tenantId: context.tenantId,
      runId: contract.researchRunId, partitionKey: 'web', sourceKinds: ['document'], limit: 500 })
    // A crash after the candidate commit but before the node checkpoint must not browse it again.
    if (Array.isArray(saved.queries)) {
      saved.completed_urls = [...new Set([...stringList(saved.completed_urls),
        ...existing.flatMap(candidate => typeof candidate.metadata.requested_url === 'string'
          ? [candidate.metadata.requested_url] : [])])]
    }
    const result = await measureEvidenceResearchStage(context, 'web.discovery', () => discoverEvidenceResearchWeb({
      tenantId: context.tenantId, actorUserId, researchRunId: contract.researchRunId,
      question: contract.request.question, signal: context.signal,
      ...(contract.childBinding ? { childBinding: contract.childBinding } : {}),
      ...(Array.isArray(saved.queries) ? { state: saved as unknown as EvidenceResearchWebDiscoveryState } : {}),
      onCheckpoint: async (state) => {
        await assertActive(context)
        await context.checkpointProgress?.({
          checkpoint: { web_discovery: state },
          progressFingerprint: `web:${state.searched_queries.length}:${state.completed_urls.length}:${state.selected_urls?.length ?? 0}`,
          disposition: 'progressed',
        })
      },
      onPage: async (page) => {
        await assertActive(context)
        try {
          await registerEvidenceResearchWebCapture(this.db, {
            tenantId: context.tenantId, actorUserId, page,
          })
        } catch (error) {
          if (!(error instanceof Error) || error.message !== 'WEB_RESEARCH_CAPTURE_UNAVAILABLE') throw error
          page.limitations.push(`The captured public-web page is unavailable as pinned evidence: ${page.requested_url}`)
          await this.store.upsertFindings({ tenantId: context.tenantId, runId: contract.researchRunId,
            fence: writeFence(context), findings: [{
              finding_key: stableEvidenceResearchKey('web-unavailable', page.requested_url),
              finding_kind: 'limitation', claim_status: 'unknown', source_refs: [],
              summary_text: `The captured public-web page is unavailable as pinned evidence: ${page.requested_url}`,
            }] })
          return
        }
        await this.store.upsertCandidates({
          tenantId: context.tenantId, runId: contract.researchRunId, fence: writeFence(context),
          candidates: [{
            candidate_key: stableEvidenceResearchKey('web', page.url),
            source_kind: 'document', source_ref: page.ref, partition_key: 'web',
            metadata: {
              web_source: true, title: page.title, filename: page.title,
              url: page.url, requested_url: page.requested_url, asset_id: page.asset_id, asset_version_id: page.asset_version_id,
              revision: page.revision, content_hash: page.content_hash,
              source_scope: page.source_scope, backing_state: page.backing_state,
              limitations: page.limitations,
            },
          }],
        })
      },
    }))
    const persistedPages = await this.store.listCandidates({ tenantId: context.tenantId,
      runId: contract.researchRunId, partitionKey: 'web', sourceKinds: ['document'], limit: 500 })
    await this.store.upsertCandidates({ tenantId: context.tenantId, runId: contract.researchRunId,
      fence: writeFence(context), candidates: persistedPages.map(candidate => ({ ...candidate,
        metadata: { ...candidate.metadata, limitations: result.limitations },
      })) })
    // Limitations are ordinary durable findings and also enter the shared interim coverage.
    await this.store.upsertFindings({
      tenantId: context.tenantId, runId: contract.researchRunId, fence: writeFence(context),
      findings: result.limitations.map(limitation => ({
        finding_key: stableEvidenceResearchKey('web-limitation', limitation),
        finding_kind: 'limitation', claim_status: 'unknown', summary_text: limitation,
        source_refs: [],
      })),
    })
    await this.store.persistInterim({
      measureStage: context.measureStage, tenantId: context.tenantId,
      runId: contract.researchRunId, fence: writeFence(context), coverageGoal: contract.coverageGoal,
      coverageStatus: result.limitations.length ? 'partial' : 'in_progress',
      limitation: result.limitations.length ? result.limitations.join('\n') : null,
    })
    return { status: 'completed', output: {
      source_scope: 'web', query_count: result.queries.length,
      selected_page_count: result.selected_urls.length,
      scope_limitations: result.limitations,
    }, coverage: { partition_complete: true, limitations: result.limitations } }
  }

  private async evaluateWebEvidence(
    context: WorkPlannerNodeExecutionContext
  ): Promise<WorkPlannerNodeExecutionResult> {
    const contract = inputContract(context)
    const actorUserId = stringValue(context.requestedBy)
    if (!actorUserId || !this.synthesizer.evaluateEvidence) {
      throw new Error('Web evidence evaluation requires an authenticated actor and evaluator.')
    }
    const candidates = await this.store.listCandidates({
      tenantId: context.tenantId, runId: contract.researchRunId, partitionKey: 'web',
      sourceKinds: ['document'], pendingSourceReads: true, limit: 500,
    })
    for (const candidate of candidates) {
      await assertActive(context)
      const [source] = await resolveEvidenceSources(this.db, {
        tenantId: context.tenantId, userId: actorUserId, refs: [candidate.source_ref],
      })
      let pageText: string | null = null
      const limitations = stringList(candidate.metadata.limitations)
      if (source?.source_scope === 'web' && source.backing_state === 'complete' &&
          source.revision === candidate.metadata.revision &&
          source.content_hash === candidate.metadata.content_hash) {
        const stored = await assetService.readPersistedVersion({
          tenantId: context.tenantId, assetVersionId: String(candidate.metadata.asset_version_id),
        })
        if (stored?.bytes && createHash('sha256').update(stored.bytes).digest('hex') === source.content_hash) {
          try {
            const capture = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(stored.bytes)))
            if (capture.schema === WEB_BROWSE_CAPTURE_SCHEMA &&
                capture.content_trust === 'untrusted_external_page' && typeof capture.text === 'string') {
              pageText = `${UNTRUSTED_PAGE_CONTENT_NOTICE}\n${capture.text}`
              if (capture.text_truncated_by_setting === true) {
                limitations.push(`The browser capture contains only part of the page text: ${source.url}`)
              }
            }
          } catch {
            limitations.push(`The stored web capture could not be decoded: ${candidate.metadata.url}`)
          }
        }
      }
      const unavailable = pageText === null ? 'The exact public-web capture is unavailable or no longer authorized.' : null
      const findings = pageText === null ? [] : await measureEvidenceResearchStage(context,
        'synthesizer.evaluateWebEvidence', () => this.synthesizer.evaluateEvidence!({
          tenantId: context.tenantId, actorUserId,
          ...(contract.childBinding ? { childBinding: contract.childBinding } : {}),
          researchRunId: contract.researchRunId, question: contract.request.question,
          findings: [{
            candidate_id: candidate.id, finding_key: stableEvidenceResearchKey('web-page', candidate.source_ref),
            finding_kind: 'claim', claim_status: 'unknown', summary_text: pageText,
            source_refs: [candidate.source_ref],
            metadata: { subject: source?.title, url: source?.url, source_read_complete: true,
              read_limitation: limitations.join('\n'), content_trust: 'untrusted_external_page' },
          }], signal: context.signal,
        }))
      context.signal.throwIfAborted()
      await this.store.upsertFindings({
        tenantId: context.tenantId, runId: contract.researchRunId, fence: writeFence(context),
        findings: [...findings, ...[...limitations, ...(unavailable ? [unavailable] : [])].map(limitation => ({
          candidate_id: candidate.id,
          finding_key: stableEvidenceResearchKey('web-read-limitation', `${candidate.source_ref}:${limitation}`),
          finding_kind: 'limitation' as const, claim_status: 'unknown' as const, summary_text: limitation,
          source_refs: [],
        }))],
        evaluatedCandidates: pageText === null ? [] : [{ id: candidate.id, source_ref: candidate.source_ref }],
        sourceRead: { candidateId: candidate.id, sourceRef: candidate.source_ref,
          complete: pageText !== null, unavailableReason: unavailable,
          checkpoint: { last_web_candidate_key: candidate.candidate_key } },
      })
    }
    const interim = await this.store.persistInterim({
      measureStage: context.measureStage, tenantId: context.tenantId,
      runId: contract.researchRunId, fence: writeFence(context), coverageGoal: contract.coverageGoal,
    })
    const allPages = await this.store.listCandidates({ tenantId: context.tenantId,
      runId: contract.researchRunId, partitionKey: 'web', sourceKinds: ['document'], limit: 500 })
    const limitations = [...new Set(allPages.flatMap(candidate => [
      ...stringList(candidate.metadata.limitations),
      ...(typeof candidate.metadata.source_unavailable_reason === 'string'
        ? [`${candidate.metadata.url}: ${candidate.metadata.source_unavailable_reason}`] : []),
    ]))]
    return { status: 'completed', output: { evaluated_page_count: candidates.length,
      scope_limitations: limitations },
      coverage: { ...record(interim.counts), partition_complete: true } }
  }

  private async evaluateEvidence(
    context: WorkPlannerNodeExecutionContext,
    continuationValue?: WorkPlannerNodeContinuation
  ): Promise<WorkPlannerNodeExecutionResult> {
    const contract = inputContract(context)
    const partition = partitionFromInput(context.input)
    if (partition.partition_key === 'web') return this.evaluateWebEvidence(context)
    const completeSources = contract.request.report_format === 'chronological_activity'
    const canonicalPageSize = completeSources ? 50 : 500
    const sourceCursor =
      context.checkpoint && Object.hasOwn(context.checkpoint, 'source_cursor')
        ? stringValue(context.checkpoint.source_cursor)
        : stringValue(continuationValue?.safe_state?.source_cursor)
    const after =
      stringValue(continuationValue?.safe_state?.after_candidate_key) ??
      stringValue(context.checkpoint?.after_candidate_key)
    const sourceCandidateKey = stringValue(context.checkpoint?.source_candidate_key) ??
      stringValue(continuationValue?.safe_state?.source_candidate_key)
    const legacySourceCandidateId = sourceCursor && !sourceCandidateKey
      ? stringList(context.checkpoint?.evaluation_pending_mail_candidate_ids, 500)[0] ?? null
      : null
    let evaluationShard = context.input.evaluation_shard ?? context.checkpoint?.evaluation_shard ??
      continuationValue?.safe_state?.evaluation_shard
    const parallelNodeKey = scopeNodeKey(`evaluation_parallel_${digest(context.nodeKey)}`, contract.scopeRevision)
    let siblingState: Awaited<ReturnType<EvidenceResearchStore['areWorkPlannerNodesTerminal']>> | undefined
    if (completeSources && evaluationShard === undefined && !sourceCursor) {
      // Expansion and this node's checkpoint are separate commits. Recover an
      // admitted sibling before considering stop/refusal or unsharded fallback.
      siblingState = await measureEvidenceResearchStage(context, 'store.areWorkPlannerNodesTerminal', () => this.store.areWorkPlannerNodesTerminal({
        tenantId: context.tenantId,
        workPlannerRunId: context.runId,
        nodeKeys: [parallelNodeKey],
      }))
      if (siblingState.presentNodeKeys.includes(parallelNodeKey)) evaluationShard = 0
    }
    if (completeSources && evaluationShard === undefined && !sourceCursor &&
        context.input.finish_now !== true && context.expandChildren) {
      // Two disjoint thread worklists use the existing model-node pool admission
      // (global/per-tenant), cancellation, lease fences and dynamic DAG barrier.
      const siblingInput: Record<string, unknown> = { ...context.input, evaluation_shard: 1 }
      // Run policy is applied afresh by the canonical dispatcher. Transient
      // overlays must not change a durable child's identity after recovery.
      delete siblingInput.fanout_budget_exhausted
      delete siblingInput.fanout_budget_disclosure
      const expanded = await context.expandChildren([{
        expansion_key: scopeExpansionKey(`evaluation-parallel/${digest(context.nodeKey)}`, contract.scopeRevision),
        node_key: parallelNodeKey,
        node_type: 'evidence_evaluation',
        execution_pool: 'model',
        depends_on: [],
        input: siblingInput,
        required: false,
        priority: 500,
        cost_class: 'medium',
        latency_class: 'medium',
        parallelizable: true,
        timeout_ms: EVIDENCE_RESEARCH_NODE_TIMEOUT_MS,
        max_attempts: 2,
      }])
      if (!expanded.refused_node_keys?.includes(parallelNodeKey)) evaluationShard = 0
    }
    const evaluationState = evaluationShard === 0 || evaluationShard === 1
      ? { evaluation_shard: evaluationShard }
      : {}
    const candidateQuery: Parameters<EvidenceResearchStore['listCandidates']>[0] = {
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      partitionKey: partition.partition_key,
      sourceKinds: completeSources
        ? ['email_message', 'document']
        : ['email_message', 'document', 'document_segment'],
      // Old partial checkpoints identify their current source by the former
      // key cursor. Finish it first, then switch to receipt-owned ordering.
      afterCandidateKey: sourceCursor && !sourceCandidateKey && !legacySourceCandidateId ? after : undefined,
      ...(completeSources ? {
        pendingSourceReads: !sourceCursor,
        priorityTerms: evidenceResearchSearchTerms(contract.request),
        sourceCandidateKey: sourceCursor ? sourceCandidateKey : null,
        sourceCandidateId: legacySourceCandidateId,
        evaluationShard: evaluationShard === 0 || evaluationShard === 1 ? evaluationShard : null,
      } : { afterCandidateKey: after }),
      limit: sourceCursor ? 1 : canonicalPageSize,
    }
    let candidates = await measureEvidenceResearchStage(context, 'store.listCandidates', () => this.store.listCandidates(candidateQuery))
    if (completeSources && sourceCursor && candidates.length > 0) {
      // Resume the exact partial source first, but let its final page share the
      // existing batch with other unread threads. The kernel stops at any new
      // partial source, and receipts keep the remainder reachable next slice.
      const pending = await measureEvidenceResearchStage(context, 'store.listCandidates', () => this.store.listCandidates({
        ...candidateQuery,
        sourceCandidateKey: null,
        sourceCandidateId: null,
        afterCandidateKey: undefined,
        pendingSourceReads: true,
        limit: canonicalPageSize,
      }))
      const pinnedId = candidates[0]!.id
      candidates = [candidates[0]!, ...pending.filter((candidate) => candidate.id !== pinnedId)]
        .slice(0, canonicalPageSize)
    }
    let documentProducerIncomplete = false
    if (completeSources && candidates.length === 0) {
      const documentKey = partitionNodeKey('document_retrieval', partition.partition_key, contract.scopeRevision)
      const documentState = await measureEvidenceResearchStage(context, 'store.areWorkPlannerNodesTerminal', () => this.store.areWorkPlannerNodesTerminal({
        tenantId: context.tenantId,
        workPlannerRunId: context.runId,
        nodeKeys: [documentKey],
      }))
      if (!documentState.allTerminal) {
        return {
          status: 'waiting_for_background',
          output: { document_retrieval_pending: true },
          continuation: continuation(`evaluation:${digest(partition.partition_key)}`, {
            ...evaluationState,
            after_candidate_key: after ?? null,
          }),
        }
      }
      documentProducerIncomplete = !documentState.completedNodeKeys.includes(documentKey)
      // The first empty read can precede the producer's final commit. Once its
      // terminal state is visible, recheck receipts rather than the key cursor.
      candidates = await measureEvidenceResearchStage(context, 'store.listCandidates', () => this.store.listCandidates(candidateQuery))
    }
    if (completeSources && candidates.length === 0 && evaluationShard === 0) {
      const sibling = siblingState ?? await measureEvidenceResearchStage(context, 'store.areWorkPlannerNodesTerminal', () => this.store.areWorkPlannerNodesTerminal({
        tenantId: context.tenantId,
        workPlannerRunId: context.runId,
        nodeKeys: [parallelNodeKey],
      }))
      if (!sibling.allTerminal) {
        return {
          status: 'waiting_for_background',
          output: { evaluation_parallel_pending: true },
          continuation: continuation(`evaluation:${digest(partition.partition_key)}`, {
            ...evaluationState,
            after_candidate_key: after ?? null,
          }),
        }
      }
      if (!sibling.completedNodeKeys.includes(parallelNodeKey)) {
        // The sibling owns its attempts. A failed or withheld half remains an
        // explicit coverage gap; it must not become a new retry in this node.
        return {
          status: 'completed',
          output: { finding_count: 0, partition_complete: false, evaluation_parallel_incomplete: true },
          coverage: { partition_complete: false, reason: 'parallel_evaluation_incomplete' },
        }
      }
      // The sibling may have drained before a frontier/rediscovery inserted a
      // lower-key mail in its half. Once it is terminal, this node owns the tail
      // across both halves and must recheck receipts before releasing its parent.
      candidates = await measureEvidenceResearchStage(context, 'store.listCandidates', () => this.store.listCandidates({
        ...candidateQuery,
        evaluationShard: null,
      }))
    }
    await context.checkpointProgress?.({
      checkpoint: {
        ...evaluationState,
        after_candidate_key: after ?? null,
        source_cursor: sourceCursor,
        source_candidate_key: sourceCursor ? candidates[0]?.candidate_key ?? sourceCandidateKey : null,
        evaluation_pending_mail_candidate_ids: candidates
          .filter((candidate) => candidate.source_kind === 'email_message')
          .map((candidate) => candidate.id),
      },
      progressFingerprint: `${partition.partition_key}:${after ?? 'start'}:evaluation_pending`,
      disposition: 'progressed',
    })
    const evaluation = await measureEvidenceResearchStage(context, 'kernel.evaluateCandidates', () => this.kernel.evaluateCandidates({
      tenantId: context.tenantId,
      actorUserId: context.requestedBy ?? '',
      runId: contract.researchRunId,
      request: contract.request,
      candidates,
      completeSources,
      sourceCursor,
      deadline: deadlineContext(context),
      signal: context.signal,
    }))
    if (evaluation.checkpoint_reason) {
      await context.checkpointProgress?.({
        checkpoint: {
          ...evaluationState,
          after_candidate_key: after,
          source_cursor: sourceCursor,
          source_candidate_key: sourceCursor ? candidates[0]?.candidate_key ?? sourceCandidateKey : null,
          evaluation_pending_mail_candidate_ids: candidates
            .filter((candidate) => candidate.source_kind === 'email_message')
            .map((candidate) => candidate.id),
          checkpoint_reason: evaluation.checkpoint_reason,
        },
        progressFingerprint: `${partition.partition_key}:${after ?? 'start'}:${evaluation.checkpoint_reason}`,
        disposition: 'waiting',
      })
      await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage,
        tenantId: context.tenantId,
        runId: contract.researchRunId,
        fence: writeFence(context),
        coverageGoal: contract.coverageGoal,
        reportFormat: contract.request.report_format,
        coverageStatus: 'in_progress',
        nextCursor: {
          phase: 'evidence_evaluation',
          partition_key: partition.partition_key,
          ...evaluationState,
          after_candidate_key: after,
          source_cursor: sourceCursor,
          source_candidate_key: sourceCursor ? candidates[0]?.candidate_key ?? sourceCandidateKey : null,
          checkpoint_reason: evaluation.checkpoint_reason,
        },
      }))
      return {
        status: 'waiting_for_background',
        output: { checkpoint_reason: evaluation.checkpoint_reason },
        coverage: {
          partition_complete: false,
          checkpoint_reason: evaluation.checkpoint_reason,
        },
        continuation: continuation(`evaluation:${digest(partition.partition_key)}`, {
          ...evaluationState,
          after_candidate_key: after,
          source_cursor: sourceCursor,
          source_candidate_key: sourceCursor ? candidates[0]?.candidate_key ?? sourceCandidateKey : null,
        }),
      }
    }
    const actorUserId = stringValue(context.requestedBy)
    if (!actorUserId) throw new Error('Evidence evaluation requires an authenticated actor.')
    if (!this.synthesizer.evaluateEvidence) {
      throw new Error('Evidence Research requires an LLM evidence evaluator.')
    }
    // Once excerpts are available, record the exact mails actually offered
    // to the semantic evaluator, without copying any body text into checkpoints.
    await context.checkpointProgress?.({
      checkpoint: {
        ...evaluationState,
        after_candidate_key: after ?? null,
        source_cursor: sourceCursor,
        source_candidate_key: sourceCursor ? candidates[0]?.candidate_key ?? sourceCandidateKey : null,
        evaluation_pending_mail_candidate_ids: evaluation.findings.flatMap((finding) =>
          finding.candidate_id &&
          finding.source_refs?.some((ref) => ref.startsWith('email_message:'))
            ? [finding.candidate_id]
            : []
        ),
      },
      progressFingerprint: `${partition.partition_key}:${after ?? 'start'}:semantic_evaluation_pending`,
      disposition: 'progressed',
    })
    const findings = await measureEvidenceResearchStage(context, 'synthesizer.evaluateEvidence', () => this.synthesizer.evaluateEvidence({
      tenantId: context.tenantId,
      actorUserId,
      ...(contract.childBinding ? { childBinding: contract.childBinding } : {}),
      researchRunId: contract.researchRunId,
      question: contract.request.question,
      ...(completeSources ? { reportFormat: 'chronological_activity' as const } : {}),
      findings: evaluation.findings,
      signal: context.signal,
    }))
    context.signal.throwIfAborted()
    await measureEvidenceResearchStage(context, 'store.upsertFindings', () => this.store.upsertFindings({
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      fence: writeFence(context),
      findings,
      ...(completeSources ? {
        sourceReads: (evaluation.source_reads ?? (candidates[0] ? [{
          candidate_id: candidates[0].id,
          candidate_key: candidates[0].candidate_key,
          source_ref: candidates[0].source_ref,
          complete: evaluation.source_read_complete === true,
          unavailable_reason: evaluation.unavailable_reason ?? null,
          next_source_cursor: evaluation.next_source_cursor ?? null,
        }] : [])).map((receipt) => ({
          candidateId: receipt.candidate_id,
          sourceRef: receipt.source_ref,
          complete: receipt.complete,
          unavailableReason: receipt.unavailable_reason,
          checkpoint: {
            ...evaluationState,
            after_candidate_key: receipt.next_source_cursor ? (after ?? null) : receipt.candidate_key,
            source_cursor: receipt.next_source_cursor,
            source_candidate_key: receipt.next_source_cursor ? receipt.candidate_key : null,
            evaluation_pending_mail_candidate_ids: receipt.next_source_cursor ? [receipt.candidate_id] : [],
          },
        })),
      } : {}),
      evaluatedCandidates: candidates
        .filter((candidate) =>
          (!completeSources || (evaluation.source_reads
            ? evaluation.source_reads.some((receipt) => receipt.candidate_id === candidate.id && receipt.complete)
            : evaluation.source_read_complete === true)) &&
          evaluation.findings.some((finding) => finding.candidate_id === candidate.id &&
            finding.source_refs?.includes(candidate.source_ref)))
        .map((candidate) => ({ id: candidate.id, source_ref: candidate.source_ref })),
    }))
    const deadlineLimitation = await this.sealExpiredRecall(context)
    if (deadlineLimitation) {
      return { status: 'completed', output: { finding_count: findings.length,
        budget_exhausted: true, scope_limitations: [deadlineLimitation],
        stop_reason: 'recall_budget_exhausted' }, coverage: { status: 'partial' } }
    }
    const frontierHistory = stringList(context.input.frontier_history, 4_096)
    // Candidate-budget exhaustion stops new retrieval, not semantic evaluation
    // of candidates already persisted for this operation.
    const candidateBudgetExhausted = context.input.candidate_budget_exhausted === true
    const sourceReadDenied = completeSources && evaluation.findings.length === 0 && Boolean(
      evaluation.unavailable_reason || (evaluation.source_reads?.length &&
        evaluation.source_reads.every((receipt) => receipt.unavailable_reason))
    )
    const discoveredLeads = !candidateBudgetExhausted && !sourceReadDenied && this.synthesizer.discoverFrontier
      ? await measureEvidenceResearchStage(context, 'synthesizer.discoverFrontier', () => this.synthesizer.discoverFrontier!({
          tenantId: context.tenantId,
          actorUserId: context.requestedBy ?? '',
          ...(contract.childBinding ? { childBinding: contract.childBinding } : {}),
          researchRunId: contract.researchRunId,
          question: contract.request.question,
          candidates: candidates.map((candidate) => ({
            source_ref: candidate.source_ref,
            metadata: candidate.metadata,
          })),
          findings,
          history: frontierHistory,
          signal: context.signal,
        }))
      : []
    // Every pursued lead becomes an unanchored search, so discovery alone is
    // not enough: leads are measured against the corpus and chosen with the
    // counts in sight, and a lead naming the workspace itself is refused
    // outright. See FrontierLeadSelection.
    const frontier = candidateBudgetExhausted
      ? {
          leads: [],
          telemetry: {
            outcome: 'no_leads' as const,
            offered: 0,
            measured: [],
            corpus_size: null,
            unmeasured_lead_count: 0,
            excluded_identity: [],
            model_chosen: [],
            filtered_out: [],
            pursued: [],
            error: null,
          },
        }
      : await resolveFrontierLeadSelection({
          kernel: this.kernel,
          synthesizer: this.synthesizer,
          tenantId: context.tenantId,
          actorUserId: context.requestedBy ?? '',
          ...(contract.childBinding ? { childBinding: contract.childBinding } : {}),
          researchRunId: contract.researchRunId,
          question: contract.request.question ?? '',
          request: contract.request,
          leads: discoveredLeads,
          signal: context.signal,
      })
    const frontierDeadlineLimitation = await this.sealExpiredRecall(context)
    if (frontierDeadlineLimitation) {
      return { status: 'completed', output: { finding_count: findings.length,
        budget_exhausted: true, scope_limitations: [frontierDeadlineLimitation],
        stop_reason: 'recall_budget_exhausted' }, coverage: { status: 'partial' } }
    }
    const frontierTerms = frontier.leads
    const frontierExpansionWithheldForConstraints =
      contract.scopeRevision > 0 && frontierExpansionWouldRelaxRequest(contract.request)
    const frontierExpansionWithheld =
      candidateBudgetExhausted || frontierExpansionWithheldForConstraints
    const frontierExpansionLimitation = candidateBudgetExhausted
      ? 'Additional frontier expansion was withheld after the operation reached its candidate budget.'
      : frontierExpansionWithheldForConstraints
        ? 'Additional frontier expansion was withheld to preserve the amended request constraints.'
        : null
    if (!frontierExpansionWithheld && frontierTerms.length > 0 && context.expandChildren) {
      const identity = digest(
        `${context.nodeKey}:${partition.partition_key}:${frontierTerms
          .map((term) => term.fingerprint)
          .sort()
          .join('\0')}`
      )
      await context.expandChildren([
        {
          expansion_key: scopeExpansionKey(`frontier/${identity}`, contract.scopeRevision),
          node_key: scopeNodeKey(`evidence_frontier_${identity}`, contract.scopeRevision),
          node_type: 'source_partition',
          execution_pool: 'coordinator',
          depends_on: [context.nodeKey],
          input: {
            schema: EVIDENCE_RESEARCH_PLAN_SCHEMA,
            operation: 'evidence_research.frontier_expansion',
            research_run_id: contract.researchRunId,
            coverage_goal: contract.coverageGoal,
            ...(contract.scopeRevision > 0 ? { scope_revision: contract.scopeRevision } : {}),
            request: contract.request,
            partition,
            frontier_terms: frontierTerms.map((term) => ({
              ...term,
              discovery_node_key: context.nodeKey,
              discovery_partition_key: partition.partition_key,
            })),
            frontier_history: [
              ...frontierHistory,
              ...(contract.request.must_all_terms ?? []),
              ...(contract.request.should_any_terms ?? []),
            ],
          },
          required: false,
          priority: 490,
          cost_class: 'low',
          latency_class: 'fast',
          parallelizable: true,
          timeout_ms: EVIDENCE_RESEARCH_NODE_TIMEOUT_MS,
          max_attempts: 1,
        },
      ])
    }
    // Completed page work is immediately ready for the next free model slot.
    // Empty producer/sibling waits above retain their continuation delay.
    const lastRead = evaluation.source_reads?.at(-1)
    const activeCandidate = lastRead
      ? candidates.find((candidate) => candidate.id === lastRead.candidate_id)
      : candidates[0]
    if (completeSources && candidates.length) {
      if (evaluation.next_source_cursor) {
        await context.checkpointProgress?.({
          checkpoint: {
            ...evaluationState,
            after_candidate_key: after ?? null,
            source_cursor: evaluation.next_source_cursor,
            source_candidate_key: activeCandidate!.candidate_key,
            evaluation_pending_mail_candidate_ids: candidates
              .filter((row) => row.source_kind === 'email_message')
              .map((row) => row.id),
          },
          progressFingerprint: `${partition.partition_key}:${activeCandidate!.id}:${digest(evaluation.next_source_cursor)}`,
          disposition: 'progressed',
        })
        await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage,
          tenantId: context.tenantId,
          runId: contract.researchRunId,
          fence: writeFence(context),
          coverageGoal: contract.coverageGoal,
          reportFormat: contract.request.report_format,
          coverageStatus: 'in_progress',
          nextCursor: {
            phase: 'evidence_evaluation',
            ...evaluationState,
            after_candidate_key: after ?? null,
            source_ref: activeCandidate!.source_ref,
            source_cursor: evaluation.next_source_cursor,
            source_candidate_key: activeCandidate!.candidate_key,
          },
        }))
        return {
          status: 'waiting_for_background',
          output: {
            finding_count: findings.length,
            source_ref: activeCandidate!.source_ref,
            source_read_complete: false,
          },
          continuation: continuation(`evaluation:${digest(partition.partition_key)}`, {
            ...evaluationState,
            after_candidate_key: after ?? null,
            source_cursor: evaluation.next_source_cursor,
            source_candidate_key: activeCandidate!.candidate_key,
          }, 0),
        }
      }
    }
    const lastKey = lastRead?.candidate_key ?? candidates.at(-1)?.candidate_key ?? after
    await context.checkpointProgress?.({
      checkpoint: {
        ...evaluationState,
        after_candidate_key: lastKey,
        source_cursor: null,
        finding_count: findings.length,
        evaluation_pending_mail_candidate_ids: [],
      },
      progressFingerprint: `${partition.partition_key}:${lastKey ?? 'complete'}:${findings.length}`,
      disposition: findings.length > 0 ? 'progressed' : 'unchanged',
    })
    await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage,
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      fence: writeFence(context),
      coverageGoal: contract.coverageGoal,
      reportFormat: contract.request.report_format,
      coverageStatus: 'in_progress',
      nextCursor:
        (completeSources ? candidates.length > 0 : candidates.length === canonicalPageSize)
          ? { phase: 'evidence_evaluation', after_candidate_key: lastKey }
          : null,
      limitation: frontierExpansionLimitation,
    }))
    if ((completeSources ? candidates.length > 0 : candidates.length === canonicalPageSize) && lastKey) {
      return {
        status: 'waiting_for_background',
        output: {
          finding_count: findings.length,
          evidence_refs: completeSources
            ? [...new Set(findings.flatMap((finding) => finding.source_refs ?? []))]
            : findings.flatMap((finding) => finding.source_refs ?? []).slice(0, 96),
        },
        continuation: continuation(`evaluation:${digest(partition.partition_key)}`, {
          ...evaluationState,
          after_candidate_key: lastKey,
        }, completeSources ? 0 : 250),
      }
    }
    return {
      status: 'completed',
      ...(documentProducerIncomplete ? {
        coverage: { partition_complete: false, reason: 'document_retrieval_incomplete' },
      } : {}),
      output: {
        finding_count: findings.length,
        ...(documentProducerIncomplete ? { partition_complete: false, document_retrieval_incomplete: true } : {}),
        frontier_term_count: frontierTerms.length,
        ...(frontierExpansionWithheld
          ? {
              frontier_expansion_withheld: true,
              ...(candidateBudgetExhausted
                ? { frontier_expansion_withheld_reason: 'candidate_budget_exhausted' }
                : {}),
            }
          : {}),
        // The full lead decision: what was discovered, measured, refused and
        // pursued. A frontier sweep must be a stated choice on the node, not
        // something reconstructed later from a candidate explosion.
        frontier: frontier.telemetry,
        evidence_refs: completeSources
            ? [...new Set(findings.flatMap((finding) => finding.source_refs ?? []))]
            : findings.flatMap((finding) => finding.source_refs ?? []).slice(0, 96),
      },
    }
  }
  private async expandFrontier(
    context: WorkPlannerNodeExecutionContext,
    continuationValue?: WorkPlannerNodeContinuation
  ): Promise<WorkPlannerNodeExecutionResult> {
    const contract = inputContract(context)
    const parentPartition = partitionFromInput(context.input)
    const frontierTerms = parseFrontierTermsInput(context.input.frontier_terms)
    const offset =
      Number(
        continuationValue?.safe_state?.frontier_offset ?? context.checkpoint?.frontier_offset
      ) || 0
    const termGroups = Array.from({ length: Math.ceil(frontierTerms.length / 8) }, (_, index) =>
      frontierTerms.slice(index * 8, (index + 1) * 8)
    )
    const frontierScope = await measureEvidenceResearchStage(context, 'kernel.scopeRequestToActorMailboxes', () => this.kernel.scopeRequestToActorMailboxes({
      tenantId: context.tenantId, actorUserId: context.requestedBy ?? '', request: contract.request,
    }))
    const sourcePartitions =
      frontierScope.emptySourceAccountIds?.length && !frontierScope.request.source_account_ids?.length ? [] :
      frontierScope.request.source_account_ids && frontierScope.request.source_account_ids.length > 0
        ? frontierScope.request.source_account_ids.map((sourceAccountId) => ({
            partition_key: `mailbox:${sourceAccountId}`,
            source_account_id: sourceAccountId,
            selected_only: false,
          }))
        : [parentPartition]
    const groupsPerSlice = Math.min(4, Math.max(1, Math.floor(32 / (sourcePartitions.length * 6))))
    const groups = termGroups.slice(offset, offset + groupsPerSlice)
    const deadlineLimitation = await this.sealExpiredRecall(context)
    if (deadlineLimitation) {
      return { status: 'completed', output: { budget_exhausted: true,
        scope_limitations: [deadlineLimitation], stop_reason: 'recall_budget_exhausted' },
        coverage: { status: 'partial' } }
    }
    if (groups.length > 0 && context.expandChildren) {
      const history = stringList(context.input.frontier_history, 4_096)
      const children = groups.flatMap((terms) => {
        const identity = digest(
          terms
            .map((term) => term.value.toLocaleLowerCase('en-US'))
            .sort()
            .join('\0')
        )
        // A frontier search drops the anchor AND the original entities: it
        // exists to follow one vetted lead, and discovery ORs entity values
        // into its text filter, so a retained entity naming the question's
        // subject re-runs the base sweep under the lead's name (2026-08-03:
        // two leads matching 9 messages produced 6,026 candidates because
        // `Winfred Bieger` rode along). The pursued lead IS the search.
        const request: EvidenceResearchNormalizedRequest = {
          ...contract.request,
          must_all_terms: [],
          should_any_terms: terms.map((term) => term.value),
          entities: [],
          selected_candidate_refs: [],
          selected_message_ids: [],
        }
        return partitionChildren(
          context,
          { ...contract, request },
          sourcePartitions.map((partition) => ({
            ...partition,
            partition_key: `frontier:${identity}:${partition.partition_key}`,
          }))
        ).map((child) => ({
          ...child,
          input: {
            ...child.input,
            frontier_history: [...history, ...terms.map((term) => term.value)],
            frontier_source_refs: [...new Set(terms.flatMap((term) => term.source_refs))].slice(
              0,
              96
            ),
          },
        }))
      })
      await context.expandChildren(children)
    }
    const nextOffset = offset + groups.length
    await context.checkpointProgress?.({
      checkpoint: {
        frontier_offset: nextOffset,
        frontier_term_count: frontierTerms.length,
      },
      progressFingerprint: `${context.nodeKey}:${nextOffset}:${frontierTerms.length}`,
      disposition: groups.length > 0 ? 'progressed' : 'unchanged',
    })
    if (nextOffset < termGroups.length) {
      return {
        status: 'waiting_for_background',
        output: {
          expanded_term_count: Math.min(nextOffset * 8, frontierTerms.length),
          total_term_count: frontierTerms.length,
        },
        continuation: continuation(`frontier:${context.nodeKey}`, {
          frontier_offset: nextOffset,
        }),
      }
    }
    return {
      status: 'completed',
      output: {
        expanded_term_count: frontierTerms.length,
        evidence_refs: [...new Set(frontierTerms.flatMap((term) => term.source_refs))].slice(0, 96),
      },
    }
  }

  private async reduceDossier(
    context: WorkPlannerNodeExecutionContext
  ): Promise<WorkPlannerNodeExecutionResult> {
    const contract = inputContract(context)
    const deadlineLimitation = await this.sealExpiredRecall(context)
    const sourcePartition = dependencyOutput(context, 'source_partition')
    const normalizedRequest = sourcePartition.planned_request
      ? normalizeEvidenceResearchPlanRequest(
          record(sourcePartition.planned_request) as unknown as EvidenceResearchNormalizedRequest
        )
      : contract.request
    const plannedRequest = preserveBoundInputReplyQuestion(
      context,
      normalizedRequest,
      contract.request
    )
    const counts = await measureEvidenceResearchStage(context, 'store.counts', () => this.store.counts(context.tenantId, contract.researchRunId))
    if (plannedRequest.report_format === 'chronological_activity') {
      // The full document consumes every persisted evaluated activity directly.
      // Summary reduction must not spend the source fan-out allowance on a
      // second, lossy representation of those same report entries.
      const interim = await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage, tenantId: context.tenantId,
        runId: contract.researchRunId, counts, fence: writeFence(context), coverageGoal: contract.coverageGoal,
        reportFormat: plannedRequest.report_format, coverageStatus: deadlineLimitation ? 'partial' : 'complete',
        ...(deadlineLimitation ? { limitation: deadlineLimitation } : {}), nextCursor: null }))
      return { status: 'completed', output: { schema: 'sara.evidence-research.dossier-reduction.v3',
        ...(deadlineLimitation ? { budget_exhausted: true, scope_limitations: [deadlineLimitation] } : {}),
        reduction_status: 'report_entries_retained', dossier_ref: `evidence_research_run:${contract.researchRunId}`,
        interim: { ...interim, report_format: plannedRequest.report_format, user_language: plannedRequest.user_language ?? null } }, coverage: counts }
    }
    const reductionNodePrefix =
      contract.scopeRevision === 0
        ? 'dossier_reduce_'
        : `dossier_reduce_r${contract.scopeRevision}_`
    const baseReductionOutputs = Object.entries(context.dependencyOutputs)
      .filter(([key]) => key.startsWith(reductionNodePrefix))
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, output]) => output)

    let reductionRefusedChunkCount = 0
    if (counts.findings > 0 && baseReductionOutputs.length === 0 && context.expandChildren) {
      const chunkSize = 40
      const chunkCount = Math.max(1, Math.ceil(counts.findings / chunkSize))
      const children: WorkPlannerDynamicChildNodePlan[] = Array.from(
        { length: chunkCount },
        (_, chunkIndex) => ({
          expansion_key: scopeExpansionKey(
            `dossier-reduction:${chunkIndex}`,
            contract.scopeRevision
          ),
          node_key: `${reductionNodePrefix}${String(chunkIndex).padStart(2, '0')}`,
          node_type: 'dossier_reduction',
          execution_pool: 'model',
          depends_on: [],
          input: {
            ...context.input,
            operation: 'evidence_research.dossier_reduction_chunk',
            reduction_chunk_index: chunkIndex,
            reduction_chunk_size: chunkSize,
            reduction_total_findings: counts.findings,
          },
          required: true,
          priority: 280,
          cost_class: 'medium',
          latency_class: 'background',
          parallelizable: true,
          timeout_ms: EVIDENCE_RESEARCH_NODE_TIMEOUT_MS,
          max_attempts: 3,
        })
      )
      const { insertedNodeCount, refusedNodeKeys } = await expandDynamicChildren(
        context,
        children,
        'WorkPlanner v2 reduction expansion is unavailable.'
      )
      await context.checkpointProgress?.({
        checkpoint: {
          reduction_chunk_count: chunkCount,
          reduction_total_findings: counts.findings,
        },
        progressFingerprint: `reduction:${counts.findings}:${chunkCount}`,
        disposition: 'progressed',
      })
      const everyChunkRefused =
        children.length > 0 && children.every((child) => refusedNodeKeys.has(child.node_key))
      if (everyChunkRefused) {
        // No child exists to release this barrier. Keep the run's fan-out budget
        // authoritative and let the existing partial synthesis/review/delivery
        // path work from the persisted findings instead of parking forever.
        reductionRefusedChunkCount = children.length
      } else {
        return {
          status: 'waiting_for_background',
          output: {
            schema: 'sara.evidence-research.dossier-reduction.v3',
            reduction_status: 'parallel_reduction',
            reduction_chunk_count: chunkCount,
            reduction_total_findings: counts.findings,
            inserted_child_count: insertedNodeCount,
          },
          coverage: counts,
          safe_detail: {
            reduction_chunk_count: chunkCount,
            reduction_total_findings: counts.findings,
          },
          continuation: continuation(`dossier-reduction:${digest(context.runId)}`, {
            reduction_chunk_count: chunkCount,
            reduction_total_findings: counts.findings,
          }),
        }
      }
    }

    let reductionOutputs = baseReductionOutputs
    let reductionLevel = 0
    for (;;) {
      const nextLevel = reductionLevel + 1
      const prefix =
        contract.scopeRevision === 0
          ? `dossier_merge_${String(nextLevel).padStart(2, '0')}_`
          : `dossier_merge_r${contract.scopeRevision}_${String(nextLevel).padStart(2, '0')}_`
      const completedMergeOutputs = Object.entries(context.dependencyOutputs)
        .filter(([key]) => key.startsWith(prefix))
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([, output]) => output)
      if (completedMergeOutputs.length > 0) {
        reductionOutputs = completedMergeOutputs
        reductionLevel = nextLevel
        continue
      }
      const claims = reductionOutputs.flatMap((output) => reductionClaimsFromValue(output.claims))
      if (claims.length <= 80 || !context.expandChildren) break
      const groups = Array.from({ length: Math.ceil(claims.length / 40) }, (_, index) =>
        claims.slice(index * 40, (index + 1) * 40)
      )
      const children: WorkPlannerDynamicChildNodePlan[] = groups.map((group, index) => ({
        expansion_key: scopeExpansionKey(
          `dossier-merge:${nextLevel}:${index}`,
          contract.scopeRevision
        ),
        node_key: `${prefix}${String(index).padStart(4, '0')}`,
        node_type: 'dossier_reduction',
        execution_pool: 'model',
        depends_on: [],
        input: {
          ...context.input,
          operation: 'evidence_research.dossier_reduction_chunk',
          reduction_chunk_index: index,
          reduction_claims: group,
          reduction_level: nextLevel,
        },
        required: true,
        priority: 270 - nextLevel,
        cost_class: 'medium',
        latency_class: 'background',
        parallelizable: true,
        timeout_ms: EVIDENCE_RESEARCH_NODE_TIMEOUT_MS,
        max_attempts: 3,
      }))
      const { insertedNodeCount, refusedNodeKeys } = await expandDynamicChildren(
        context,
        children,
        'WorkPlanner v2 reduction expansion is unavailable.'
      )
      if (children.every((child) => refusedNodeKeys.has(child.node_key))) {
        // Preserve completed lower-level claims and let partial synthesis continue.
        reductionRefusedChunkCount = children.length
        break
      }
      return {
        status: 'waiting_for_background',
        output: {
          schema: 'sara.evidence-research.dossier-reduction.v3',
          reduction_status: 'hierarchical_reduction',
          reduction_level: nextLevel,
          reduction_chunk_count: children.length,
          inserted_child_count: insertedNodeCount,
        },
        coverage: counts,
        continuation: continuation(`dossier-merge:${nextLevel}:${digest(context.runId)}`, {
          reduction_level: nextLevel,
          reduction_chunk_count: children.length,
        }),
      }
    }

    const reductionBudgetLimitation =
      reductionRefusedChunkCount > 0
        ? `Dossier reduction could not be scheduled because the WorkPlanner fan-out budget refused all ${reductionRefusedChunkCount} requested reduction chunk(s). The available persisted findings will continue through synthesis and review.`
        : null
    const interim = await measureEvidenceResearchStage(context, 'persist_interim', () => this.store.persistInterim({
        measureStage: context.measureStage,
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      fence: writeFence(context),
      coverageGoal: contract.coverageGoal,
      reportFormat: contract.request.report_format,
      coverageStatus: reductionBudgetLimitation || deadlineLimitation ? 'partial' : 'complete',
      ...(reductionBudgetLimitation || deadlineLimitation
        ? { limitation: [deadlineLimitation, reductionBudgetLimitation].filter(Boolean).join(' ') } : {}),
      nextCursor: null,
    }))
    const reductionChunks = reductionOutputs.map((output) => ({
      chunk_index: Number(output.chunk_index ?? 0),
      examined_count: Number(output.examined_count ?? 0),
      selected_count: Number(output.selected_count ?? 0),
      claims: reductionClaimsFromValue(output.claims),
      limitations: stringList(output.limitations, 8),
    }))
    const reducedInterim: Record<string, unknown> = {
      ...interim,
      user_language: plannedRequest.user_language ?? null,
      ...(plannedRequest.report_format ? { report_format: plannedRequest.report_format } : {}),
      ...(reductionBudgetLimitation
        ? {
            reduction_status: 'fanout_budget_refused',
            reduction_requested_chunk_count: reductionRefusedChunkCount,
            reduction_total_findings: counts.findings,
            ...(reductionChunks.length > 0
              ? {
                  reduction_schema: 'sara.evidence-research.parallel-reduction.v1',
                  reduction_level: reductionLevel,
                  reduction_chunks: reductionChunks,
                  reduction_examined_count: reductionChunks.reduce(
                    (total, chunk) => total + chunk.examined_count,
                    0
                  ),
                  reduction_claim_count: reductionChunks.reduce(
                    (total, chunk) => total + chunk.claims.length,
                    0
                  ),
                }
              : {}),
          }
        : {
            reduction_schema: 'sara.evidence-research.parallel-reduction.v1',
            reduction_level: reductionLevel,
            reduction_chunks: reductionChunks,
            reduction_examined_count: reductionChunks.reduce(
              (total, chunk) => total + chunk.examined_count,
              0
            ),
            reduction_claim_count: reductionChunks.reduce(
              (total, chunk) => total + chunk.claims.length,
              0
            ),
          }),
    }
    const interimEvidenceRefs = Array.isArray(interim.findings)
      ? interim.findings.flatMap((finding) => stringList(record(finding).source_refs, 24))
      : []
    return {
      status: 'completed',
      output: {
        schema: 'sara.evidence-research.dossier-reduction.v3',
        ...(deadlineLimitation ? { budget_exhausted: true, scope_limitations: [deadlineLimitation] } : {}),
        ...(reductionBudgetLimitation
          ? {
              reduction_status: 'fanout_budget_refused',
              reduction_refused_chunk_count: reductionRefusedChunkCount,
            }
          : {}),
        dossier_ref: `evidence_research_run:${contract.researchRunId}`,
        interim: reducedInterim,
        evidence_refs: (reductionBudgetLimitation
          ? interimEvidenceRefs
          : reductionChunks.flatMap((chunk) => chunk.claims.flatMap((claim) => claim.source_refs))
        ).slice(0, 128),
      },
      coverage: {
        ...record(reducedInterim.counts),
        ...(reductionBudgetLimitation || deadlineLimitation ? { status: 'partial' } : {}),
      },
      safe_detail: {
        candidate_count: Number(record(reducedInterim.counts).candidates ?? 0),
        finding_count: Number(record(reducedInterim.counts).findings ?? 0),
        ...(reductionBudgetLimitation ? { reduction_status: 'fanout_budget_refused' } : {}),
        reduction_chunk_count: reductionChunks.length,
        reduction_examined_count: reducedInterim.reduction_examined_count,
        reduction_claim_count: reducedInterim.reduction_claim_count,
      },
    }
  }

  private async reduceDossierChunk(
    context: WorkPlannerNodeExecutionContext
  ): Promise<WorkPlannerNodeExecutionResult> {
    const contract = inputContract(context)
    const chunkIndex = Math.max(0, Number(context.input.reduction_chunk_index ?? 0))
    const chunkSize = Math.max(
      1,
      Math.min(100_000, Number(context.input.reduction_chunk_size ?? 1))
    )
    const suppliedClaims = Array.isArray(context.input.reduction_claims)
      ? reductionClaimsFromValue(context.input.reduction_claims)
      : []
    const rows =
      suppliedClaims.length > 0
        ? []
        : await measureEvidenceResearchStage(context, 'store.listSynthesisFindings', () => this.store.listSynthesisFindings({
            tenantId: context.tenantId,
            runId: contract.researchRunId,
            offset: chunkIndex * chunkSize,
            limit: chunkSize,
          }))
    await assertActive(context)
    const findings =
      suppliedClaims.length > 0
        ? suppliedClaims.map((claim) => ({
            finding_kind: 'claim',
            claim_status: claim.claim_status,
            summary: claim.summary,
            source_ref: claim.source_refs[0]!,
            source_refs: claim.source_refs,
            source_kind: claim.source_refs[0]!.split(':', 1)[0] ?? 'unknown',
            metadata: { corroborating_source_refs: claim.source_refs },
            score: 0,
          }))
        : selectSynthesisFindings(rows, contract.request.question)
    const actorUserId = stringValue(context.requestedBy)
    if (!actorUserId) throw new Error('Evidence reduction requires an authenticated actor.')
    if (!this.synthesizer.reduceChunk) {
      throw new Error('Evidence Research requires an LLM dossier reducer.')
    }
    const reduction = await measureEvidenceResearchStage(context, 'synthesizer.reduceChunk', () => this.synthesizer.reduceChunk!({
      tenantId: context.tenantId,
      actorUserId,
      ...(contract.childBinding ? { childBinding: contract.childBinding } : {}),
      researchRunId: contract.researchRunId,
      question: contract.request.question,
      chunkIndex,
      examinedCount: suppliedClaims.length || rows.length,
      findings,
      signal: context.signal,
    }))
    return {
      status: 'completed',
      output: {
        schema: 'sara.evidence-research.reduction-chunk.v1',
        ...reduction,
      },
      coverage: {
        examined_findings: suppliedClaims.length || rows.length,
        retained_claims: reduction.claims.length,
      },
      safe_detail: {
        chunk_index: chunkIndex,
        examined_count: suppliedClaims.length || rows.length,
        selected_count: findings.length,
        claim_count: reduction.claims.length,
      },
    }
  }

  /** A report never waits for the expanding research DAG to reach its fixed point. */
  private async reportSnapshot(
    context: WorkPlannerNodeExecutionContext
  ): Promise<WorkPlannerNodeExecutionResult> {
    const contract = inputContract(context)
    const requestedKind = context.input.report_kind
    const revision = context.input.report_revision
    if ((requestedKind !== 'interim' && requestedKind !== 'closing') || typeof revision !== 'number' ||
        revision !== contract.scopeRevision * 3 + (requestedKind === 'interim' ? 1 : 2)) {
      throw new Error('EVIDENCE_RESEARCH_REPORT_MILESTONE_INVALID')
    }
    const actorUserId = stringValue(context.requestedBy)
    if (!actorUserId) throw new Error('Evidence synthesis requires an authenticated actor.')
    const publication = await this.store.loadInterim(context.tenantId, contract.researchRunId)
    const existing = record(publication.chat_report)
    const kind = publication.origin_answer_delivered === true ? 'addendum' : requestedKind
    const backgroundContinues = context.input.report_background_continues !== false
    // A recovered completed snapshot must not repeat its paid synthesis/review.
    if (Number(existing.report_revision) >= revision) {
      return { status: 'completed', output: existing }
    }
    // A delivery receipt may lag a reviewed model result. Resume its durable node
    // output instead of paying for the same synthesis/review again.
    const retained = context.continuation?.token === 'report-publication'
      ? await this.store.loadReviewedNodeChatReport(context.tenantId, context.runId, context.nodeId) : {}
    if (retained.report_revision === revision) return this.publishReportSnapshot(context, retained)
    const [counts, coverage, review] = await Promise.all([
      this.store.counts(context.tenantId, contract.researchRunId),
      this.store.deriveCoverage({ tenantId: context.tenantId, runId: contract.researchRunId,
        coverageGoal: contract.coverageGoal }),
      this.store.sourceReviewProgress(context.tenantId, contract.researchRunId),
    ])
    const sourceReview = { threads: review.threads, mails: review.mails,
      attachments: review.attachments, total_scope_known: review.total_scope_known }
    const reportSources = await this.readableReportSources(context, actorUserId)
    const { readableRefs, unavailableRefs } = reportSources
    const result = await measureEvidenceResearchStage(context, 'synthesizer.synthesize', () => this.synthesizer.synthesize({
      tenantId: context.tenantId, actorUserId,
      ...(contract.childBinding ? { childBinding: contract.childBinding } : {}),
      researchRunId: contract.researchRunId, question: contract.request.question,
      interim: { counts, coverage: { ...coverage, source_review: sourceReview },
        allowed_source_refs: [...readableRefs],
        unavailable_report_sources: reportSources.sourceNames,
        coverage_status: 'partial', source_review: sourceReview,
        report_task: { kind, unavailable_sources: reportSources.sourceNames, deadline_at: context.input.report_deadline_at,
          background_continues: backgroundContinues,
          instructions: 'Write the report from the reviewed evidence available now. Name EACH unavailable source by its supplied display_name, without source_ref handles or guessing stale subjects/senders. State the exact reviewed, pending and unavailable mail/thread/attachment counts and whether the total scope is known. Never imply complete coverage. ' +
            (backgroundContinues ? 'Further reading continues in the background and later findings arrive as an addendum; a closing report closes the waiting conversation, not the background research.'
              : 'The research has stopped. Deliver the best available partial result and its gaps; do not promise that further reading or an addendum is running.') },
        limitations: [backgroundContinues
          ? 'Research is continuing; this is a snapshot of reviewed evidence, not a complete corpus report.'
          : 'Research stopped before full coverage; this report preserves the reviewed evidence and disclosed gaps.',
          ...reportSources.limitations] },
      signal: context.signal,
    }))
    await assertActive(context)
    if (!result.answer.trim()) throw new Error('Evidence Research requires a reviewed report answer.')
    const report = { schema: EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA,
      report_kind: kind, report_revision: revision, report_scope_revision: contract.scopeRevision,
      report_at: new Date().toISOString(), status: 'partial',
      research_run_ref: `evidence_research_run:${contract.researchRunId}`,
      dossier_ref: `evidence_research_run:${contract.researchRunId}`,
      coverage_goal: contract.coverageGoal, answer: result.answer,
      evidence_refs: result.evidence_refs, limitations: result.limitations,
      coverage: { ...coverage, ...counts, source_review: sourceReview, status: 'partial',
        report_unavailable_sources: unavailableRefs, background_continues: backgroundContinues } }
    return this.publishReportSnapshot(context, report)
  }

  private async publishReportSnapshot(context: WorkPlannerNodeExecutionContext,
    report: Record<string, unknown>): Promise<WorkPlannerNodeExecutionResult> {
    const contract = inputContract(context)
    const published = await this.store.persistReviewedChatReport({ tenantId: context.tenantId,
      runId: contract.researchRunId, fence: writeFence(context), report })
    return published
      ? { status: 'completed', output: report, coverage: record(report.coverage) }
      : { status: 'waiting_for_background', output: { reviewed_chat_report: report },
          continuation: continuation('report-publication', {}, 2_000) }
  }

  /** Both normal and milestone reports use the same current requester-bound source checks.
   * A missing source is a disclosed evidence gap before synthesis/review, not a
   * batch-registration exception after the reviewed answer has been written.
   */
  private async readableReportSources(context: WorkPlannerNodeExecutionContext, actorUserId: string) {
    const contract = inputContract(context)
    const rows = await this.store.listSynthesisFindings({
      tenantId: context.tenantId, runId: contract.researchRunId,
    })
    const refs = [...new Set(rows.flatMap(row => Array.isArray(row.source_refs_json)
      ? row.source_refs_json.filter((ref): ref is string => typeof ref === 'string') : []))]
    const readableRefs = new Set<string>()
    const currentNames = new Map<string, string>()
    for (let offset = 0; offset < refs.length; offset += 128) {
      const resolved = await this.store.resolveReadableReportSources({ tenantId: context.tenantId,
        runId: contract.researchRunId, actorUserId, fence: writeFence(context),
        refs: refs.slice(offset, offset + 128), signal: context.signal })
      for (const source of resolved.sources) {
        if (source.source_scope && source.title) currentNames.set(source.ref, source.title)
        if (source.source_scope && source.backing_state !== 'unavailable' && !source.resolution_failed) {
          readableRefs.add(source.ref)
        }
      }
    }
    const unavailableRefs = refs.filter(ref => !readableRefs.has(ref))
    // A current authorized envelope may name an unreadable body. Never disclose
    // stale subject/sender metadata for a revoked source; use its report-local
    // position instead, without a raw handle or an invented deletion reason.
    const sourceNames = unavailableRefs.map(ref => {
      const family = ref.startsWith('email_message:') ? 'Mailquelle'
        : ref.startsWith('email_attachment:') ? 'Mailanhang' : 'Quelle'
      return { source_ref: ref, display_name: currentNames.get(ref) ?? `${family} ${refs.indexOf(ref) + 1}` }
    })
    return { readableRefs, unavailableRefs, sourceNames,
      limitations: sourceNames.map(source =>
        `${source.display_name} ist derzeit nicht verfügbar oder nicht mehr freigegeben. ` +
        'Ihr Inhalt wird nicht als Beleg verwendet; der Bericht ist insoweit unvollständig.'),
    }
  }

  private async synthesizeAnswer(
    context: WorkPlannerNodeExecutionContext
  ): Promise<WorkPlannerNodeExecutionResult> {
    const contract = inputContract(context)
    const dossier = dependencyOutput(context, 'dossier_reduction')
    const interim = record(dossier.interim)
    const actorUserId = stringValue(context.requestedBy)
    if (!actorUserId) throw new Error('Evidence synthesis requires an authenticated actor.')
    const sourceCoverage = await measureEvidenceResearchStage(context, 'store.deriveCoverage', () => this.store.deriveCoverage({
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      coverageGoal: contract.coverageGoal,
    }))
    let reportDocument: Record<string, unknown> | undefined
    if (contract.request.report_format === 'chronological_activity') {
      await assertActive(context)
      const report = await measureEvidenceResearchStage(context, 'store.prepareChronologicalReport', () => this.store.prepareChronologicalReport({
        tenantId: context.tenantId,
        runId: contract.researchRunId,
        actorUserId,
        agentId: contract.childBinding?.agent_id,
        fence: writeFence(context),
        title: contract.request.question,
        language: contract.request.user_language,
        limitations: [
          ...stringList(interim.limitations),
          ...sourceCoverage.uncovered.scopes,
          ...sourceCoverage.blocked.scopes,
        ],
        sourceCoverageComplete: evidenceResearchReadableStatus({
          status: 'completed',
          coverage_json: sourceCoverage,
        }).source_coverage_complete,
        signal: context.signal,
      }))
      if (report.pending) {
        await context.checkpointProgress?.({
          checkpoint: report.checkpoint ?? {},
          progressFingerprint: `report:${record(report.checkpoint).phase}:${record(report.checkpoint).source_offset ?? 'artifacts'}`,
          disposition:
            record(report.checkpoint).phase === 'report_sources' ? 'progressed' : 'waiting',
        })
        return {
          status: 'waiting_for_background',
          output: {
            report_format: 'chronological_activity',
            report_generation_pending: true,
            ...report.checkpoint,
          },
          continuation: continuation(
            `report:${contract.researchRunId}`,
            report.checkpoint ?? {},
            2_000
          ),
        }
      }
      reportDocument = report.document
      await assertActive(context)
    }
    const reportSources = await measureEvidenceResearchStage(context, 'store.readableReportSources',
      () => this.readableReportSources(context, actorUserId))
    const sourceCoverageComplete = evidenceResearchReadableStatus({
      status: 'completed',
      coverage_json: sourceCoverage,
    }).source_coverage_complete
    const emptyResultsConfirmed =
      Number(record(interim.counts).candidates) === 0 &&
      ((sourceCoverageComplete && (sourceCoverage.searched_sources?.length ?? 0) > 0) ||
        sourceCoverage.empty_scope_confirmed === true)
    const readableStatus = evidenceResearchReadableStatus({ status: 'completed', coverage_json: sourceCoverage,
      result_json: { empty_results_confirmed: emptyResultsConfirmed } })
    const result = await measureEvidenceResearchStage(context, 'synthesizer.synthesize', () => this.synthesizer.synthesize({
      tenantId: context.tenantId,
      actorUserId,
      ...(contract.childBinding ? { childBinding: contract.childBinding } : {}),
      researchRunId: contract.researchRunId,
      question: contract.request.question,
      interim: {
        ...interim,
        ...(reportDocument ? { report_document: reportDocument } : {}),
        coverage: sourceCoverage,
        coverage_status: readableStatus.source_coverage_complete && !reportSources.unavailableRefs.length ? 'complete' : 'partial',
        allowed_source_refs: [...reportSources.readableRefs],
        unavailable_report_sources: reportSources.sourceNames,
        report_task: { unavailable_sources: reportSources.sourceNames, instructions: 'Deliver the best available report from currently readable evidence. Name EACH unavailable source by its supplied display_name and explain the gap in the user language. Do not print source_ref handles or infer a subject/sender from stale evidence. Do not postpone the report because a source is unavailable.' },
        readable_research_status: readableStatus,
        limitations: [...stringList(interim.limitations), ...readableStatus.limitations,
          ...reportSources.limitations,
          ...(!readableStatus.source_coverage_complete ? [readableStatus.coverage_summary] : [])],
        empty_results_confirmed: emptyResultsConfirmed },
      signal: context.signal,
    }))
    return {
      status: 'completed',
      output: {
        schema: EVIDENCE_RESEARCH_SYNTHESIS_SCHEMA,
        ...(contract.request.report_format
          ? { report_format: contract.request.report_format }
          : {}),
        ...(reportDocument ? { report_document: reportDocument } : {}),
        synthesis_status: 'completed',
        unavailable_report_sources: reportSources.sourceNames,
        answer: result.answer,
        evidence_refs: stringList(result.evidence_refs, 128),
        limitations: stringList(result.limitations, 32),
        dossier_ref: `evidence_research_run:${contract.researchRunId}`,
      },
      coverage: record(interim.counts),
    }
  }

  private async finalPack(
    context: WorkPlannerNodeExecutionContext
  ): Promise<WorkPlannerNodeExecutionResult> {
    const contract = inputContract(context)
    const synthesis = dependencyOutput(context, 'answer_synthesis')
    const interim = await measureEvidenceResearchStage(context, 'store.loadInterim', () => this.store.loadInterim(context.tenantId, contract.researchRunId))
    const derivedCoverage = await measureEvidenceResearchStage(context, 'store.deriveCoverage', () => this.store.deriveCoverage({
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      coverageGoal: contract.coverageGoal,
    }))
    const finishNow = context.input.finish_now === true
    const fanoutBudgetExhausted = context.input.fanout_budget_exhausted === true
    const partialCoverage = !evidenceResearchReadableStatus({ status: 'completed',
      coverage_json: derivedCoverage }).source_coverage_complete
    const emptyResultsConfirmed = Number(record(interim.counts).candidates) === 0 &&
      ((!partialCoverage && (derivedCoverage.searched_sources?.length ?? 0) > 0) ||
        derivedCoverage.empty_scope_confirmed === true)
    const partial =
      (contract.request.report_format === 'chronological_activity' && record(synthesis.report_document).source_coverage_complete !== true) ||
      emptyResultsConfirmed || partialCoverage ||
      (Array.isArray(synthesis.unavailable_report_sources) && synthesis.unavailable_report_sources.length > 0) ||
      finishNow ||
      fanoutBudgetExhausted ||
      interim.coverage_status === 'partial' ||
      interim.partial === true
    const answer = stringValue(synthesis.answer)
    if (!answer) throw new Error('Evidence Research final pack requires a reviewed LLM answer.')
    const limitations = [
      ...stringList(interim.limitations, 32),
      ...stringList(synthesis.limitations, 32),
    ]
    // R1 disclosure. When the fan-out budget refused further expansion the
    // search was capped, so the pack must say so rather than present a capped
    // search as a complete one. The sentence names the goal that bound and the
    // one move that lifts it.
    const fanoutBudgetDisclosure = stringValue(context.input.fanout_budget_disclosure)
    const pack = {
      schema: EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA,
      ...(contract.request.report_format === 'chronological_activity' ? {
        report_format: contract.request.report_format, report_document: synthesis.report_document,
        evidence_refs_preview: true, complete_source_access: record(synthesis.report_document).note_url,
      } : {}),
      status: partial || fanoutBudgetExhausted ? 'partial' : 'completed',
      ...(finishNow ? { stop_reason: 'user_requested_finish_now' } : {}),
      research_run_ref: `evidence_research_run:${contract.researchRunId}`,
      dossier_ref: `evidence_research_run:${contract.researchRunId}`,
      coverage_goal: contract.coverageGoal,
      empty_results_confirmed: emptyResultsConfirmed,
      answer,
      evidence_refs: stringList(synthesis.evidence_refs, 128),
      coverage: {
        ...derivedCoverage,
        report_unavailable_sources: Array.isArray(synthesis.unavailable_report_sources)
          ? synthesis.unavailable_report_sources.map(source => record(source).source_ref) : [],
        ...record(interim.counts),
        status: partial || fanoutBudgetExhausted ? 'partial' : 'complete',
        ...(fanoutBudgetExhausted ? { fanout_budget_exhausted: true } : {}),
        ...(finishNow ? { stop_reason: 'user_requested_finish_now' } : {}),
        blocked: {
          count: derivedCoverage.blocked.count,
          scopes: derivedCoverage.blocked.scopes,
        },
      },
      limitations: [
        ...new Set([
          ...limitations,
          ...(partialCoverage
            ? ['Coverage is incomplete; uncovered and blocked scopes are disclosed.']
            : []),
          ...(fanoutBudgetExhausted
            ? [
                fanoutBudgetDisclosure ??
                  `Research breadth was capped by the '${contract.coverageGoal}' coverage goal; further branches were not opened.`,
              ]
            : []),
          ...(finishNow
            ? ['Research was stopped at your request; this is an honest partial result.']
            : []),
        ]),
      ].slice(0, 32),
    }
    const previousReport = record(interim.chat_report)
    const hasClosingReport = interim.origin_answer_delivered === true ||
      previousReport.report_kind === 'closing' || previousReport.report_kind === 'addendum'
    const sourceReview = Object.keys(record(interim.source_review)).length
      ? record(interim.source_review)
      : await this.store.sourceReviewProgress(context.tenantId, contract.researchRunId)
    const report = { schema: pack.schema, status: pack.status,
      research_run_ref: pack.research_run_ref, dossier_ref: pack.dossier_ref,
      coverage_goal: pack.coverage_goal, answer: pack.answer, evidence_refs: pack.evidence_refs,
      limitations: pack.limitations, ...(finishNow ? { stop_reason: 'user_requested_finish_now' } : {}),
      coverage: { ...pack.coverage, source_review: sourceReview, background_continues: false },
      report_kind: hasClosingReport ? 'addendum' : 'closing',
      report_revision: contract.scopeRevision * 3 + (hasClosingReport ? 3 : 2),
      report_scope_revision: contract.scopeRevision, report_at: new Date().toISOString() }
    if (!await this.store.persistReviewedChatReport({ tenantId: context.tenantId,
      runId: contract.researchRunId, fence: writeFence(context), report })) {
      return { status: 'waiting_for_background', output: { reviewed_chat_report: report },
        continuation: continuation('report-publication', {}, 2_000) }
    }
    await measureEvidenceResearchStage(context, 'store.finalizeProjection', () => this.store.finalizeProjection({
      tenantId: context.tenantId,
      runId: contract.researchRunId,
      fence: writeFence(context),
      finalPack: pack,
      partial,
    }))
    return {
      status: 'completed',
      output: pack,
      coverage: pack.coverage,
      safe_detail: {
        synthesis_status: synthesis.synthesis_status ?? 'unknown',
      },
    }
  }
}
