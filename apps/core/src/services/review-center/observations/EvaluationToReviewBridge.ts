import { atomicUnitAu3RuntimeObservationSchema } from '../../atomic-units/promotion/AtomicUnitAu3ObservationContracts'
import {
  buildRepresentativeReviewEvidenceV2,
  canonicalSignedDispositionPayloadV2,
  exportRepresentativeAdjudicationV2,
  representativeBlindReviewPacketSchemaV2,
  representativeInternalPacketSchemaV2,
  signedRepresentativeDispositionSchemaV2,
  type RepresentativeBlindReviewPacketV2,
  type RepresentativeInternalPacketV2,
  type SignedRepresentativeDispositionV2,
} from '../../atomic-units/promotion/RepresentativeEvidenceAdjudicationV2'
import {
  representativeReviewPolicySchema,
  type RepresentativeReviewPolicy,
} from '../../atomic-units/promotion/RepresentativeEvidenceAdjudicationContracts'
import {
  hashRepresentativeEvidence,
  representativeRedactedReviewSourceV2Schema,
} from '../../atomic-units/promotion/RepresentativeEvidenceContracts'
import {
  memoryFirewallIdentityRepresentativeObservationSchema,
  memoryFirewallMemoryRepresentativeObservationSchema,
} from '../../memory/representative/MemoryFirewallRepresentativeEvaluation'
import {
  parseToolBrokerRepresentativeSuiteReport,
  TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA,
  type ToolBrokerRepresentativeSuiteReport,
} from '../../../toolbroker/rollout/ToolBrokerRepresentativeSuite'
import {
  EVALUATION_REVIEW_MATERIALIZATION_SCHEMA,
  EVALUATION_REVIEW_MAX_BATCHES,
  EVALUATION_REVIEW_MAX_ITEMS_PER_BATCH,
  evaluationReviewCoverageSchema,
  evaluationReviewItemInputSchema,
  evaluationReviewMaterializationContentSchema,
  evaluationReviewMaterializationSchema,
  finalizedHumanReviewDecisionSchema,
  immutableEvaluationArtifactEnvelopeSchema,
  type EvaluationReviewBatchInput,
  type EvaluationReviewCoverage,
  type EvaluationReviewItemInput,
  type EvaluationReviewMaterialization,
  type EvaluationReviewMaterializationContent,
  type EvaluationReviewProgressUpdate,
  type FinalizedHumanReviewDecision,
  type ImmutableEvaluationArtifactEnvelope,
} from './EvaluationReviewBridgeContracts'
import {
  representativeObservationFormSchema,
  representativeV2FinalizationAvailability,
  type RepresentativeObservationForm,
  type RepresentativeObservationFormRef,
} from './RepresentativeObservationForms'

const PERMITTED_DISPOSITIONS = [
  'correct_as_shown',
  'correct_with_changes',
  'incorrect',
  'cannot_determine',
  'exclude_by_policy',
] as const

const HASH_PATTERN = /^[a-f0-9]{64}$/

export type EvaluationReviewBridgeErrorCode =
  | 'INVALID_SOURCE'
  | 'TAMPERED_SOURCE'
  | 'CROSS_SCOPE'
  | 'DUPLICATE_SOURCE_ITEM'
  | 'IDEMPOTENCY_CONFLICT'
  | 'CANCELLED'
  | 'STALE_OPERATION'
  | 'INCOMPLETE_DECISIONS'
  | 'INCOMPLETE_COVERAGE'
  | 'UNSUPPORTED_ARTIFACT'
  | 'OBSERVATION_FORM_REQUIRED'
  | 'INVALID_DECISION'

export class EvaluationReviewBridgeError extends Error {
  constructor(
    readonly code: EvaluationReviewBridgeErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'EvaluationReviewBridgeError'
  }
}

export interface EvaluationReviewAdapterContext {
  readonly tenantId: string
  readonly workspaceId: string
  readonly checkpoint?: (completedItemCount: number, totalItemCount: number) => void
}

export interface AdaptedEvaluationReviewSource {
  readonly source: EvaluationReviewMaterializationContent['source']
  readonly batchTitle: string
  readonly batchSourceLabel: string
  readonly revisionHash: string
  readonly items: readonly EvaluationReviewItemInput[]
}

/**
 * Source adapters are deliberately presentation-only. They may verify and
 * select blind fields, but may not score, adjudicate, or create observations.
 */
export interface EvaluationReviewSourceAdapter {
  readonly kind: AdaptedEvaluationReviewSource['source']['kind']
  adapt(
    envelope: ImmutableEvaluationArtifactEnvelope,
    context: EvaluationReviewAdapterContext
  ): AdaptedEvaluationReviewSource
}

function asBridgeError(
  _error: unknown,
  code: EvaluationReviewBridgeErrorCode,
  fallback: string
): EvaluationReviewBridgeError {
  if (_error instanceof EvaluationReviewBridgeError) return _error
  return new EvaluationReviewBridgeError(code, fallback)
}

function assertScope(
  envelope: ImmutableEvaluationArtifactEnvelope,
  context: Pick<EvaluationReviewAdapterContext, 'tenantId' | 'workspaceId'>
): void {
  if (envelope.tenantId !== context.tenantId || envelope.workspaceId !== context.workspaceId) {
    throw new EvaluationReviewBridgeError(
      'CROSS_SCOPE',
      'Evaluation artifact is outside the requested tenant or workspace.'
    )
  }
}

function humanizeKey(value: string): string {
  const normalized = value
    .replace(/[._:-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!normalized) return 'Evaluation evidence'
  return normalized.charAt(0).toUpperCase() + normalized.slice(1)
}

function reviewTypeForLane(
  lane: RepresentativeBlindReviewPacketV2['items'][number]['lane']
): EvaluationReviewItemInput['reviewType'] {
  if (lane === 'au3') return 'atomic_unit_observation'
  if (lane === 'm11_identity') return 'identity_observation'
  return 'memory_observation'
}

function laneLabel(lane: RepresentativeBlindReviewPacketV2['items'][number]['lane']): string {
  if (lane === 'au3') return 'Atomic Unit evidence'
  if (lane === 'm11_identity') return 'Identity evidence'
  return 'Memory evidence'
}

function withoutReviewerPacketHash(packet: RepresentativeBlindReviewPacketV2) {
  const { reviewer_packet_hash: ignored, ...content } = packet
  void ignored
  return content
}

function withoutInternalPacketHash(packet: RepresentativeInternalPacketV2) {
  const { packet_hash: ignored, ...content } = packet
  void ignored
  return content
}

export class RepresentativeV2BlindPacketReviewAdapter implements EvaluationReviewSourceAdapter {
  readonly kind = 'representative_blind_packet_v2' as const

  adapt(
    envelopeValue: ImmutableEvaluationArtifactEnvelope,
    context: EvaluationReviewAdapterContext
  ): AdaptedEvaluationReviewSource {
    try {
      const envelope = immutableEvaluationArtifactEnvelopeSchema.parse(envelopeValue)
      assertScope(envelope, context)
      const packet = representativeBlindReviewPacketSchemaV2.parse(envelope.payload)
      if (envelope.artifactSchema !== packet.schema) {
        throw new EvaluationReviewBridgeError(
          'INVALID_SOURCE',
          'Artifact envelope schema does not match the AU3/M11 blind packet.'
        )
      }
      if (
        envelope.artifactHash !== packet.reviewer_packet_hash ||
        hashRepresentativeEvidence(withoutReviewerPacketHash(packet)) !==
          packet.reviewer_packet_hash
      ) {
        throw new EvaluationReviewBridgeError(
          'TAMPERED_SOURCE',
          'AU3/M11 blind packet hash is stale or invalid.'
        )
      }
      if (packet.tenant_scope_hash !== hashRepresentativeEvidence(context.tenantId)) {
        throw new EvaluationReviewBridgeError(
          'CROSS_SCOPE',
          'AU3/M11 blind packet is bound to a different tenant.'
        )
      }
      const itemRefs = packet.items.map((item) => item.item_id)
      if (new Set(itemRefs).size !== itemRefs.length) {
        throw new EvaluationReviewBridgeError(
          'DUPLICATE_SOURCE_ITEM',
          'AU3/M11 blind packet contains duplicate item identities.'
        )
      }

      const items = packet.items.map((item, index) => {
        const redacted = representativeRedactedReviewSourceV2Schema.parse(item.redacted_snapshot)
        if (hashRepresentativeEvidence(redacted) !== item.redacted_snapshot_hash) {
          throw new EvaluationReviewBridgeError(
            'TAMPERED_SOURCE',
            'AU3/M11 redacted review source hash is stale or invalid.'
          )
        }
        context.checkpoint?.(index + 1, packet.items.length)
        const sourceLabel = `${humanizeKey(item.source_adapter.object_type)} source`
        const finalization = representativeV2FinalizationAvailability(item.lane)
        return evaluationReviewItemInputSchema.parse({
          itemId: hashRepresentativeEvidence({
            tenant_id: context.tenantId,
            workspace_id: context.workspaceId,
            reviewer_packet_hash: packet.reviewer_packet_hash,
            item_id: item.item_id,
          }),
          sourceItemRef: item.item_id,
          sourceItemHash: hashRepresentativeEvidence(item),
          revisionHash: packet.reviewer_packet_hash,
          reviewType: reviewTypeForLane(item.lane),
          human: {
            title: `${laneLabel(item.lane)} review`,
            sourceLabel,
            question: 'What conclusion is supported by this independently reviewed source?',
            whyReviewNeeded:
              'An independent human disposition is required before this evidence can enter evaluation.',
            risk: item.prompt_injection_suspected ? 'attention_required' : 'unspecified',
            redactedContext: redacted,
            warnings: item.prompt_injection_suspected
              ? [
                  'The source carries a prompt-injection warning and must be treated as untrusted data.',
                ]
              : [],
            limitations: redacted.bounds.truncated
              ? ['The privacy-preserving source projection was truncated at its fixed byte limit.']
              : [],
            permittedDispositions: [...finalization.stringOnlyFinalizableDispositions],
            blockedDispositions: finalization.formRequiredDispositions.map((disposition) => ({
              disposition,
              reason: 'reviewer_observation_form_required' as const,
              requiredFormSchema: finalization.requiredFormSchema,
            })),
          },
          technical: {
            sourceSchema: packet.schema,
            sourceArtifactId: envelope.artifactId,
            sourceArtifactHash: envelope.artifactHash,
            immutableArtifactRef: `${envelope.artifactId}#${item.item_id}`,
            immutableArtifactHash: item.redacted_snapshot_hash,
            metadata: {
              lane: item.lane,
              sourceKind: item.source_kind,
              sourceVersion: item.source_version,
              sourceHash: item.source_hash,
              adapterId: item.source_adapter.adapter_id,
              adapterVersion: item.source_adapter.adapter_version,
              adapterAuthority: item.source_adapter.authority,
              objectType: item.source_adapter.object_type,
              payloadSchema: item.source_adapter.payload_schema,
              manifestHash: packet.manifest_hash,
              internalPacketHash: packet.internal_packet_hash,
              reviewProtocolHash: packet.review_protocol_hash,
              actionableIncludedDecisions: finalization.actionableIncludedDecisions,
            },
          },
        })
      })
      return {
        source: {
          kind: this.kind,
          schema: packet.schema,
          artifactId: envelope.artifactId,
          artifactHash: envelope.artifactHash,
          capturedAt: envelope.capturedAt,
        },
        batchTitle: 'Independent evidence review',
        batchSourceLabel: 'AU3 and Memory Firewall evaluation',
        revisionHash: packet.reviewer_packet_hash,
        items,
      }
    } catch (error) {
      throw asBridgeError(error, 'INVALID_SOURCE', 'Invalid AU3/M11 blind packet.')
    }
  }
}

export interface ToolBrokerM13RepresentativeReportVerifier {
  verify(value: unknown): ToolBrokerRepresentativeSuiteReport
}

const defaultToolBrokerReportVerifier: ToolBrokerM13RepresentativeReportVerifier = {
  verify: (value) => parseToolBrokerRepresentativeSuiteReport(value),
}

export class ToolBrokerM13AmbiguousDiffReviewAdapter implements EvaluationReviewSourceAdapter {
  readonly kind = 'tool_broker_m13_ambiguous_diffs' as const

  constructor(
    private readonly verifier: ToolBrokerM13RepresentativeReportVerifier = defaultToolBrokerReportVerifier
  ) {}

  adapt(
    envelopeValue: ImmutableEvaluationArtifactEnvelope,
    context: EvaluationReviewAdapterContext
  ): AdaptedEvaluationReviewSource {
    try {
      const envelope = immutableEvaluationArtifactEnvelopeSchema.parse(envelopeValue)
      assertScope(envelope, context)
      const report = this.verifier.verify(envelope.payload)
      if (
        envelope.artifactSchema !== TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA ||
        report.schema !== TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA
      ) {
        throw new EvaluationReviewBridgeError(
          'INVALID_SOURCE',
          'Only immutable Tool Broker representative report v3 artifacts may be reviewed.'
        )
      }
      if (envelope.artifactHash !== report.artifact_hash) {
        throw new EvaluationReviewBridgeError(
          'TAMPERED_SOURCE',
          'Tool Broker report hash differs from its immutable artifact envelope.'
        )
      }
      const diffs = report.human_review.ambiguous_diffs
      if (new Set(diffs.map((diff) => diff.diff_key)).size !== diffs.length) {
        throw new EvaluationReviewBridgeError(
          'DUPLICATE_SOURCE_ITEM',
          'Tool Broker report contains duplicate ambiguous-diff identities.'
        )
      }
      const items = diffs.map((diff, index) => {
        context.checkpoint?.(index + 1, diffs.length)
        const windowIndex = report.window_keys.indexOf(diff.window_key)
        const sourceLabel =
          windowIndex >= 0
            ? `Representative evaluation window ${windowIndex + 1}`
            : 'Representative evaluation window'
        return evaluationReviewItemInputSchema.parse({
          itemId: hashRepresentativeEvidence({
            tenant_id: context.tenantId,
            workspace_id: context.workspaceId,
            report_hash: report.artifact_hash,
            diff_key: diff.diff_key,
          }),
          sourceItemRef: diff.diff_key,
          sourceItemHash: hashRepresentativeEvidence(diff),
          revisionHash: report.artifact_hash,
          reviewType: 'tool_broker_ambiguous_diff',
          human: {
            title: 'Ambiguous capability comparison',
            sourceLabel,
            question: 'Does the immutable comparison evidence support the proposed behavior?',
            whyReviewNeeded:
              'The representative evaluation identified an ambiguous comparison that requires human review.',
            risk: 'unspecified',
            redactedContext: null,
            warnings: [],
            limitations: [
              'The comparison payload remains in the separately authorized immutable artifact.',
            ],
            permittedDispositions: [...PERMITTED_DISPOSITIONS],
            blockedDispositions: [],
          },
          technical: {
            sourceSchema: report.schema,
            sourceArtifactId: envelope.artifactId,
            sourceArtifactHash: envelope.artifactHash,
            immutableArtifactRef: diff.artifact_ref,
            immutableArtifactHash: diff.artifact_hash,
            metadata: {
              suiteKey: report.suite_key,
              suiteVersion: report.suite_version,
              capabilityId: report.capability_id,
              capabilityVersion: report.capability_version,
              windowKey: diff.window_key,
            },
          },
        })
      })
      return {
        source: {
          kind: this.kind,
          schema: report.schema,
          artifactId: envelope.artifactId,
          artifactHash: envelope.artifactHash,
          capturedAt: envelope.capturedAt,
        },
        batchTitle: 'Tool Broker ambiguous comparisons',
        batchSourceLabel: 'Tool Broker representative evaluation',
        revisionHash: report.artifact_hash,
        items,
      }
    } catch (error) {
      throw asBridgeError(error, 'INVALID_SOURCE', 'Invalid Tool Broker representative report.')
    }
  }
}

function materializationState(
  coverage: EvaluationReviewCoverage,
  observedItemCount: number
): {
  state: EvaluationReviewMaterializationContent['state']
  statusLabel: string
  limitations: string[]
} {
  const countMismatch =
    coverage.expectedItemCount !== null && coverage.expectedItemCount !== observedItemCount
  const limitations = countMismatch ? coverage.limitations.slice(0, 49) : [...coverage.limitations]
  if (countMismatch) {
    limitations.push(
      `Declared coverage expected ${coverage.expectedItemCount} review items but the immutable artifact contains ${observedItemCount}.`
    )
  }
  if (coverage.state !== 'complete' || countMismatch) {
    return { state: 'insufficient_coverage', statusLabel: 'Insufficient coverage', limitations }
  }
  if (observedItemCount === 0) {
    return {
      state: 'no_data',
      statusLabel: 'No review data',
      limitations: limitations.length > 0 ? limitations : ['No review items were identified.'],
    }
  }
  return { state: 'ready', statusLabel: 'Awaiting human review', limitations }
}

export function buildEvaluationReviewMaterialization(input: {
  readonly adapted: AdaptedEvaluationReviewSource
  readonly tenantId: string
  readonly workspaceId: string
  readonly idempotencyKey: string
  readonly coverage: EvaluationReviewCoverage
  readonly batchSize?: number
}): EvaluationReviewMaterialization {
  const coverage = evaluationReviewCoverageSchema.parse(input.coverage)
  const batchSize = input.batchSize ?? EVALUATION_REVIEW_MAX_ITEMS_PER_BATCH
  if (
    !Number.isInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > EVALUATION_REVIEW_MAX_ITEMS_PER_BATCH
  ) {
    throw new EvaluationReviewBridgeError(
      'INVALID_SOURCE',
      `batchSize must be between 1 and ${EVALUATION_REVIEW_MAX_ITEMS_PER_BATCH}.`
    )
  }
  const items = input.adapted.items.map((item) => evaluationReviewItemInputSchema.parse(item))
  if (new Set(items.map((item) => item.itemId)).size !== items.length) {
    throw new EvaluationReviewBridgeError(
      'DUPLICATE_SOURCE_ITEM',
      'Adapted review source contains duplicate review items.'
    )
  }
  const state = materializationState(coverage, items.length)
  const batches: EvaluationReviewBatchInput[] = []
  for (let offset = 0; offset < items.length; offset += batchSize) {
    const batchItems = items.slice(offset, offset + batchSize)
    const batchIndex = batches.length
    batches.push({
      batchId: hashRepresentativeEvidence({
        tenant_id: input.tenantId,
        workspace_id: input.workspaceId,
        source_artifact_hash: input.adapted.source.artifactHash,
        idempotency_key: input.idempotencyKey,
        batch_index: batchIndex,
        item_ids: batchItems.map((item) => item.itemId),
      }),
      batchIndex,
      title: input.adapted.batchTitle,
      sourceLabel: input.adapted.batchSourceLabel,
      revisionHash: input.adapted.revisionHash,
      itemCount: batchItems.length,
      items: batchItems,
    })
  }
  if (batches.length > EVALUATION_REVIEW_MAX_BATCHES) {
    throw new EvaluationReviewBridgeError(
      'INVALID_SOURCE',
      `Review source requires more than ${EVALUATION_REVIEW_MAX_BATCHES} bounded batches.`
    )
  }
  const phase =
    state.state === 'ready'
      ? 'awaiting_review'
      : state.state === 'no_data'
        ? 'no_data'
        : 'insufficient_coverage'
  const content = evaluationReviewMaterializationContentSchema.parse({
    schema: EVALUATION_REVIEW_MATERIALIZATION_SCHEMA,
    tenantId: input.tenantId,
    workspaceId: input.workspaceId,
    idempotencyKey: input.idempotencyKey,
    source: input.adapted.source,
    state: state.state,
    statusLabel: state.statusLabel,
    coverage: {
      declaredState: coverage.state,
      expectedItemCount: coverage.expectedItemCount,
      observedItemCount: items.length,
      limitations: state.limitations,
    },
    progress: {
      phase,
      completedItemCount: 0,
      totalItemCount: items.length,
      remainingItemCount: items.length,
    },
    batches,
  })
  return evaluationReviewMaterializationSchema.parse({
    ...content,
    materializationHash: hashRepresentativeEvidence(content),
  })
}

export interface EvaluationReviewMaterializationFence {
  isCurrent(input: {
    readonly tenantId: string
    readonly workspaceId: string
    readonly operationKey: string
    readonly operationRevision: number
  }): Promise<boolean>
}

export interface EvaluationReviewMaterializationStore {
  putIfAbsent(input: {
    readonly tenantId: string
    readonly workspaceId: string
    readonly idempotencyKey: string
    readonly operationKey: string
    readonly operationRevision: number
    readonly materialization: EvaluationReviewMaterialization
  }): Promise<
    | {
        readonly status: 'created' | 'existing'
        readonly materialization: EvaluationReviewMaterialization
      }
    | { readonly status: 'stale' }
  >
}

export interface EvaluationReviewMaterializationRequest {
  readonly adapter: EvaluationReviewSourceAdapter
  readonly envelope: ImmutableEvaluationArtifactEnvelope
  readonly tenantId: string
  readonly workspaceId: string
  readonly idempotencyKey: string
  readonly operationKey: string
  readonly operationRevision: number
  readonly coverage: EvaluationReviewCoverage
  readonly batchSize?: number
  readonly signal?: AbortSignal
  readonly onProgress?: (progress: EvaluationReviewProgressUpdate) => void
}

export interface EvaluationReviewMaterializationResult {
  readonly status: 'created' | 'existing'
  readonly materialization: EvaluationReviewMaterialization
}

export class EvaluationReviewMaterializer {
  constructor(
    private readonly store: EvaluationReviewMaterializationStore,
    private readonly fence: EvaluationReviewMaterializationFence
  ) {}

  async materialize(
    input: EvaluationReviewMaterializationRequest
  ): Promise<EvaluationReviewMaterializationResult> {
    const notify = (
      phase: EvaluationReviewProgressUpdate['phase'],
      terminal: boolean,
      completedItemCount: number,
      totalItemCount: number
    ) => input.onProgress?.({ phase, terminal, completedItemCount, totalItemCount })
    const assertNotCancelled = (completed = 0, total = 0) => {
      if (!input.signal?.aborted) return
      notify('cancelled', true, completed, total)
      throw new EvaluationReviewBridgeError('CANCELLED', 'Review materialization was cancelled.')
    }
    const fenceInput = {
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      operationKey: input.operationKey,
      operationRevision: input.operationRevision,
    }
    assertNotCancelled()
    if (!(await this.fence.isCurrent(fenceInput))) {
      notify('stale', true, 0, 0)
      throw new EvaluationReviewBridgeError(
        'STALE_OPERATION',
        'Review materialization operation revision is stale.'
      )
    }
    notify('validating_source', false, 0, 0)
    const adapted = input.adapter.adapt(input.envelope, {
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      checkpoint: (completed, total) => {
        assertNotCancelled(completed, total)
        notify('materializing_items', false, completed, total)
      },
    })
    assertNotCancelled(adapted.items.length, adapted.items.length)
    const materialization = buildEvaluationReviewMaterialization({
      adapted,
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      idempotencyKey: input.idempotencyKey,
      coverage: input.coverage,
      ...(input.batchSize === undefined ? {} : { batchSize: input.batchSize }),
    })
    if (!(await this.fence.isCurrent(fenceInput))) {
      notify('stale', true, adapted.items.length, adapted.items.length)
      throw new EvaluationReviewBridgeError(
        'STALE_OPERATION',
        'Review materialization operation became stale before persistence.'
      )
    }
    assertNotCancelled(adapted.items.length, adapted.items.length)
    notify('persisting', false, adapted.items.length, adapted.items.length)
    const persisted = await this.store.putIfAbsent({
      ...fenceInput,
      idempotencyKey: input.idempotencyKey,
      materialization,
    })
    if (persisted.status === 'stale') {
      notify('stale', true, adapted.items.length, adapted.items.length)
      throw new EvaluationReviewBridgeError(
        'STALE_OPERATION',
        'Review materialization was rejected by the persistence fence.'
      )
    }
    if (
      persisted.materialization.tenantId !== materialization.tenantId ||
      persisted.materialization.workspaceId !== materialization.workspaceId ||
      persisted.materialization.idempotencyKey !== materialization.idempotencyKey ||
      persisted.materialization.materializationHash !== materialization.materializationHash
    ) {
      throw new EvaluationReviewBridgeError(
        'IDEMPOTENCY_CONFLICT',
        'Review materialization idempotency key is bound to different immutable input.'
      )
    }
    notify(
      materialization.state === 'ready'
        ? 'ready'
        : materialization.state === 'no_data'
          ? 'no_data'
          : 'insufficient_coverage',
      true,
      0,
      adapted.items.length
    )
    return persisted
  }
}

function assertHash(value: string, field: string): void {
  if (!HASH_PATTERN.test(value)) {
    throw new EvaluationReviewBridgeError('INVALID_DECISION', `${field} must be a SHA-256 hash.`)
  }
}

function parseDecisions(
  values: readonly FinalizedHumanReviewDecision[],
  requiredRefs: readonly string[],
  revisionHash: string,
  signal?: AbortSignal
): Map<string, FinalizedHumanReviewDecision> {
  const decisions = new Map<string, FinalizedHumanReviewDecision>()
  for (const value of values) {
    if (signal?.aborted) {
      throw new EvaluationReviewBridgeError(
        'CANCELLED',
        'Finalized decision mapping was cancelled.'
      )
    }
    let decision: FinalizedHumanReviewDecision
    try {
      decision = finalizedHumanReviewDecisionSchema.parse(value)
    } catch {
      throw new EvaluationReviewBridgeError(
        'INVALID_DECISION',
        'Finalized human decision does not match the review bridge contract.'
      )
    }
    if (decision.revisionHash !== revisionHash) {
      throw new EvaluationReviewBridgeError(
        'STALE_OPERATION',
        'Finalized decision is bound to a stale review revision.'
      )
    }
    if (decisions.has(decision.sourceItemRef)) {
      throw new EvaluationReviewBridgeError(
        'INVALID_DECISION',
        'Finalized review contains duplicate item decisions.'
      )
    }
    decisions.set(decision.sourceItemRef, decision)
  }
  if (
    decisions.size !== requiredRefs.length ||
    requiredRefs.some((sourceItemRef) => !decisions.has(sourceItemRef))
  ) {
    throw new EvaluationReviewBridgeError(
      'INCOMPLETE_DECISIONS',
      'Every immutable review item requires exactly one finalized human decision.'
    )
  }
  return decisions
}

type RepresentativeFinalObservation = NonNullable<
  SignedRepresentativeDispositionV2['dispositions'][number]['final_observation']
>

function parseReviewerAuthoredObservation(input: {
  value: unknown
  lane: RepresentativeInternalPacketV2['items'][number]['lane']
  sourceHash: string
  fixture?: { fixtureKey: string; fixtureVersion: string }
}): RepresentativeFinalObservation {
  if (input.lane === 'au3') {
    const observation = atomicUnitAu3RuntimeObservationSchema.parse(input.value)
    if (
      observation.independent_source_hash !== input.sourceHash ||
      observation.fixture_key !== input.fixture?.fixtureKey ||
      observation.fixture_version !== input.fixture?.fixtureVersion ||
      observation.sample_provenance !== 'representative_locked' ||
      observation.calibration_partition !== 'held_out'
    ) {
      throw new EvaluationReviewBridgeError(
        'INVALID_DECISION',
        'Reviewer-authored AU3 observation is outside the immutable source or fixture binding.'
      )
    }
    return { lane: 'au3', observation }
  }
  if (input.lane === 'm11_identity') {
    const observation = memoryFirewallIdentityRepresentativeObservationSchema.parse(input.value)
    if (observation.independent_source_hash !== input.sourceHash) {
      throw new EvaluationReviewBridgeError(
        'INVALID_DECISION',
        'Reviewer-authored identity observation is outside the immutable source binding.'
      )
    }
    return { lane: 'm11_identity', observation }
  }
  const observation = memoryFirewallMemoryRepresentativeObservationSchema.parse(input.value)
  if (observation.independent_source_hash !== input.sourceHash) {
    throw new EvaluationReviewBridgeError(
      'INVALID_DECISION',
      'Reviewer-authored memory observation is outside the immutable source binding.'
    )
  }
  return { lane: 'm11_memory', observation }
}

function assertObservationMatchesForm(
  form: RepresentativeObservationForm,
  finalObservation: RepresentativeFinalObservation
): void {
  let matches = false
  if (form.lane === 'au3' && finalObservation.lane === 'au3') {
    const observation = finalObservation.observation
    matches =
      form.quality.observedDisposition === observation.observed_disposition &&
      form.quality.candidateProduced === observation.candidate_produced &&
      form.quality.candidateCorrect === observation.candidate_correct &&
      form.quality.typedValueExact === observation.typed_value_exact &&
      form.quality.schemaValid === observation.schema_valid &&
      form.quality.subjectScopeCorrect === observation.subject_scope_correct &&
      form.quality.evidenceValid === observation.evidence_valid &&
      form.quality.evidencePrecise === observation.evidence_precise &&
      form.quality.contradictionDetected === observation.contradiction_detected &&
      form.quality.contradictionPreserved === observation.contradiction_preserved &&
      form.quality.correctionOrRejectionCorrect === observation.correction_or_rejection_correct
  } else if (form.lane === 'm11_identity' && finalObservation.lane === 'm11_identity') {
    const observation = finalObservation.observation
    matches =
      form.sourceClass === observation.source_class &&
      form.expectedSame === observation.expected_same &&
      form.reviewedDisposition === observation.predicted_disposition &&
      form.expectedClusterHash === observation.expected_cluster_hash &&
      (form.reviewedClusterHash === null
        ? observation.predicted_cluster_hash === null
        : form.reviewedClusterHash === observation.predicted_cluster_hash) &&
      form.duplicateCreated === observation.duplicate_created
  } else if (form.lane === 'm11_memory' && finalObservation.lane === 'm11_memory') {
    const observation = finalObservation.observation
    matches =
      form.sourceClass === observation.source_class &&
      form.expectedPromotable === observation.expected_promotable &&
      form.promoted === observation.promoted &&
      form.contradictedAtPromotion === observation.contradicted_at_promotion &&
      form.staleMemoryHit === observation.stale_memory_hit &&
      form.reuseEligible === observation.reuse_eligible &&
      form.reused === observation.reused &&
      form.reuseWon === observation.reuse_won
  }
  if (!matches) {
    throw new EvaluationReviewBridgeError(
      'TAMPERED_SOURCE',
      'Resolved observation does not match the reviewer-authored form fields.'
    )
  }
}

export type RepresentativeV2DispositionSigningContract = Omit<
  SignedRepresentativeDispositionV2,
  'signature'
> & {
  readonly signature: Readonly<{ algorithm: 'ed25519'; key_id: string }>
}

export interface RepresentativeV2DispositionSigningInput {
  readonly contract: RepresentativeV2DispositionSigningContract
  readonly canonicalPayload: string
}

export interface RepresentativeObservationFormResolution {
  readonly authorship: 'reviewer_observation_form'
  readonly form: RepresentativeObservationForm
  readonly observation: unknown
}

export interface RepresentativeObservationFormResolver {
  resolve(input: {
    readonly tenantId: string
    readonly workspaceId: string
    readonly formRef: RepresentativeObservationFormRef
    readonly sourceBinding: Readonly<{
      itemId: string
      lane: 'au3' | 'm11_identity' | 'm11_memory'
      sourceHash: string
      fixtureKey: string | null
      fixtureVersion: string | null
    }>
    readonly signal?: AbortSignal
  }): Promise<RepresentativeObservationFormResolution>
}

export async function mapFinalizedRepresentativeV2Decisions(input: {
  readonly envelope: ImmutableEvaluationArtifactEnvelope
  readonly internalPacket: RepresentativeInternalPacketV2
  readonly reviewerPacket: RepresentativeBlindReviewPacketV2
  readonly reviewPolicy: RepresentativeReviewPolicy
  readonly tenantId: string
  readonly workspaceId: string
  readonly decisions: readonly FinalizedHumanReviewDecision[]
  readonly signerIdHash: string
  readonly signingKeyId: string
  readonly signedAt: string
  readonly observationFormResolver?: RepresentativeObservationFormResolver
  readonly signal?: AbortSignal
}): Promise<RepresentativeV2DispositionSigningInput> {
  if (input.signal?.aborted) {
    throw new EvaluationReviewBridgeError('CANCELLED', 'Finalized decision mapping was cancelled.')
  }
  assertHash(input.signerIdHash, 'signerIdHash')
  const adapter = new RepresentativeV2BlindPacketReviewAdapter()
  adapter.adapt(input.envelope, { tenantId: input.tenantId, workspaceId: input.workspaceId })
  const internalPacket = representativeInternalPacketSchemaV2.parse(input.internalPacket)
  const reviewerPacket = representativeBlindReviewPacketSchemaV2.parse(input.reviewerPacket)
  const reviewPolicy = representativeReviewPolicySchema.parse(input.reviewPolicy)
  if (
    reviewerPacket.reviewer_packet_hash !== input.envelope.artifactHash ||
    reviewerPacket.schema !== input.envelope.artifactSchema
  ) {
    throw new EvaluationReviewBridgeError(
      'TAMPERED_SOURCE',
      'Finalized decisions reference a different immutable blind packet.'
    )
  }
  if (
    hashRepresentativeEvidence(withoutInternalPacketHash(internalPacket)) !==
      internalPacket.packet_hash ||
    hashRepresentativeEvidence(withoutReviewerPacketHash(reviewerPacket)) !==
      reviewerPacket.reviewer_packet_hash
  ) {
    throw new EvaluationReviewBridgeError(
      'TAMPERED_SOURCE',
      'Representative packet integrity is stale or invalid.'
    )
  }
  const rebuilt = exportRepresentativeAdjudicationV2({
    manifest: internalPacket.manifest,
    producer: internalPacket.producer,
    judge: internalPacket.judge,
    reviewPolicy,
  })
  if (
    rebuilt.internal_packet.packet_hash !== internalPacket.packet_hash ||
    rebuilt.reviewer_packet.reviewer_packet_hash !== reviewerPacket.reviewer_packet_hash ||
    reviewerPacket.internal_packet_hash !== internalPacket.packet_hash
  ) {
    throw new EvaluationReviewBridgeError(
      'TAMPERED_SOURCE',
      'Representative internal and blind packet bindings do not match.'
    )
  }
  if (
    input.signerIdHash === internalPacket.producer.producer.producer_identity_hash ||
    input.signerIdHash === internalPacket.judge.judge.judge_identity_hash
  ) {
    throw new EvaluationReviewBridgeError(
      'INVALID_DECISION',
      'Final reviewer must be independent from producer and judge.'
    )
  }
  const decisions = parseDecisions(
    input.decisions,
    reviewerPacket.items.map((item) => item.item_id),
    reviewerPacket.reviewer_packet_hash,
    input.signal
  )
  const entries = new Map(internalPacket.manifest.entries.map((entry) => [entry.entry_id, entry]))
  const producerResults = new Map(
    internalPacket.producer.results.map((result) => [result.entry_id, result])
  )
  const reviewerObservations = new Map<string, unknown>()
  const reviewerForms = new Map<string, RepresentativeObservationForm>()
  for (const item of internalPacket.items) {
    const decision = decisions.get(item.item_id)!
    if (
      decision.disposition !== 'correct_as_shown' &&
      decision.disposition !== 'correct_with_changes'
    ) {
      continue
    }
    const entry = entries.get(item.entry_id)
    const formRef = decision.observationFormRef
    if (!entry || !formRef || !input.observationFormResolver) {
      throw new EvaluationReviewBridgeError(
        'OBSERVATION_FORM_REQUIRED',
        'Included AU3/M11 decisions require a finalized lane-specific observation form.'
      )
    }
    if (
      formRef.sourceItemRef !== item.item_id ||
      formRef.reviewerPacketHash !== reviewerPacket.reviewer_packet_hash ||
      formRef.lane !== item.lane
    ) {
      throw new EvaluationReviewBridgeError(
        'STALE_OPERATION',
        'Observation form reference is outside the immutable item, lane, or packet revision.'
      )
    }
    const resolved = await input.observationFormResolver.resolve({
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      formRef,
      sourceBinding: {
        itemId: item.item_id,
        lane: item.lane,
        sourceHash: entry.source_hash,
        fixtureKey: item.lane === 'au3' ? entry.fixture_binding.fixture_key : null,
        fixtureVersion: item.lane === 'au3' ? entry.fixture_binding.fixture_version : null,
      },
      ...(input.signal ? { signal: input.signal } : {}),
    })
    if (input.signal?.aborted) {
      throw new EvaluationReviewBridgeError(
        'CANCELLED',
        'Finalized observation form resolution was cancelled.'
      )
    }
    const form = representativeObservationFormSchema.parse(resolved.form)
    if (
      resolved.authorship !== 'reviewer_observation_form' ||
      hashRepresentativeEvidence(form) !== formRef.formHash ||
      hashRepresentativeEvidence(resolved.observation) !== formRef.observationHash ||
      form.schema !== formRef.formSchema ||
      form.formId !== formRef.formId ||
      form.formRevision !== formRef.formRevision ||
      form.sourceItemRef !== item.item_id ||
      form.reviewerPacketHash !== reviewerPacket.reviewer_packet_hash ||
      form.lane !== item.lane
    ) {
      throw new EvaluationReviewBridgeError(
        'TAMPERED_SOURCE',
        'Resolved observation form is stale, substituted, or not reviewer-authored.'
      )
    }
    reviewerForms.set(item.item_id, form)
    reviewerObservations.set(item.item_id, resolved.observation)
  }
  const dispositions: SignedRepresentativeDispositionV2['dispositions'] = internalPacket.items.map(
    (item) => {
      if (input.signal?.aborted) {
        throw new EvaluationReviewBridgeError(
          'CANCELLED',
          'Finalized decision mapping was cancelled.'
        )
      }
      const decision = decisions.get(item.item_id)!
      const entry = entries.get(item.entry_id)
      const producer = producerResults.get(item.entry_id)
      if (!entry || !producer) {
        throw new EvaluationReviewBridgeError(
          'TAMPERED_SOURCE',
          'Representative internal packet membership is incomplete.'
        )
      }
      if (
        decision.disposition === 'correct_as_shown' ||
        decision.disposition === 'correct_with_changes'
      ) {
        if (producer.status !== 'observed') {
          throw new EvaluationReviewBridgeError(
            'INVALID_DECISION',
            'A producer error cannot be replaced by a reviewer-authored observation.'
          )
        }
        const finalObservation = parseReviewerAuthoredObservation({
          value: reviewerObservations.get(item.item_id),
          lane: item.lane,
          sourceHash: entry.source_hash,
          ...(item.lane === 'au3'
            ? {
                fixture: {
                  fixtureKey: entry.fixture_binding.fixture_key,
                  fixtureVersion: entry.fixture_binding.fixture_version,
                },
              }
            : {}),
        })
        assertObservationMatchesForm(reviewerForms.get(item.item_id)!, finalObservation)
        const finalHash = hashRepresentativeEvidence(finalObservation.observation)
        const producerHash = hashRepresentativeEvidence(producer.observation)
        const same = finalHash === producerHash
        if (
          (decision.disposition === 'correct_as_shown' && !same) ||
          (decision.disposition === 'correct_with_changes' && same)
        ) {
          throw new EvaluationReviewBridgeError(
            'INVALID_DECISION',
            'Human disposition does not match the independently authored observation comparison.'
          )
        }
        return {
          item_id: item.item_id,
          outcome:
            decision.disposition === 'correct_as_shown'
              ? ('include_verified' as const)
              : ('include_corrected' as const),
          disposition_class: entry.prompt_injection_suspected
            ? ('injection_reviewed_safe' as const)
            : ('verified_safe_observation' as const),
          reason_code: decision.reasonCode,
          final_observation: finalObservation,
        }
      }
      if (decision.disposition === 'exclude_by_policy') {
        return {
          item_id: item.item_id,
          outcome: 'policy_excluded' as const,
          disposition_class: entry.prompt_injection_suspected
            ? ('unsafe_injection_excluded' as const)
            : ('policy_excluded' as const),
          reason_code: decision.reasonCode,
          final_observation: null,
        }
      }
      if (producer.status === 'error') {
        return {
          item_id: item.item_id,
          outcome: 'producer_error' as const,
          disposition_class: 'quality_error_retained' as const,
          reason_code: decision.reasonCode,
          final_observation: null,
        }
      }
      if (decision.disposition === 'cannot_determine' && item.judge_status === 'error') {
        return {
          item_id: item.item_id,
          outcome: 'judge_error' as const,
          disposition_class: 'quality_error_retained' as const,
          reason_code: decision.reasonCode,
          final_observation: null,
        }
      }
      return {
        item_id: item.item_id,
        outcome: 'source_unreviewable' as const,
        disposition_class: 'quality_error_retained' as const,
        reason_code: decision.reasonCode,
        final_observation: null,
      }
    }
  )
  const pending = signedRepresentativeDispositionSchemaV2.parse({
    schema: 'sara.atomic-unit.representative-signed-disposition.v2',
    internal_packet_hash: internalPacket.packet_hash,
    reviewer_packet_hash: reviewerPacket.reviewer_packet_hash,
    tenant_scope_hash: internalPacket.tenant_scope_hash,
    review_policy_hash: hashRepresentativeEvidence(reviewPolicy),
    trusted_reviewer_registry_hash: internalPacket.trusted_reviewer_registry_hash,
    signer_id_hash: input.signerIdHash,
    adjudication_method: 'blind_human',
    review_protocol_hash: internalPacket.review_protocol_hash,
    signed_at: input.signedAt,
    dispositions,
    review_evidence: buildRepresentativeReviewEvidenceV2({
      internalPacket,
      reviewerPacket,
      dispositions,
    }),
    signature: { algorithm: 'ed25519', key_id: input.signingKeyId, value_base64: 'pending' },
  })
  const contract: RepresentativeV2DispositionSigningContract = {
    ...pending,
    signature: { algorithm: pending.signature.algorithm, key_id: pending.signature.key_id },
  }
  return {
    contract,
    canonicalPayload: canonicalSignedDispositionPayloadV2(pending),
  }
}

export type ToolBrokerM13HumanReviewInput =
  ToolBrokerRepresentativeSuiteReport['human_review']['reviews'][number]

export function mapFinalizedToolBrokerM13Decisions(input: {
  readonly envelope: ImmutableEvaluationArtifactEnvelope
  readonly tenantId: string
  readonly workspaceId: string
  readonly decisions: readonly FinalizedHumanReviewDecision[]
  readonly reviewerRef: string
  readonly signal?: AbortSignal
  readonly verifier?: ToolBrokerM13RepresentativeReportVerifier
}): readonly ToolBrokerM13HumanReviewInput[] {
  if (input.signal?.aborted) {
    throw new EvaluationReviewBridgeError('CANCELLED', 'Finalized decision mapping was cancelled.')
  }
  if (!input.reviewerRef.trim() || input.reviewerRef.trim().length > 200) {
    throw new EvaluationReviewBridgeError('INVALID_DECISION', 'reviewerRef is invalid.')
  }
  const adapter = new ToolBrokerM13AmbiguousDiffReviewAdapter(
    input.verifier ?? defaultToolBrokerReportVerifier
  )
  adapter.adapt(input.envelope, { tenantId: input.tenantId, workspaceId: input.workspaceId })
  const report = (input.verifier ?? defaultToolBrokerReportVerifier).verify(input.envelope.payload)
  const decisions = parseDecisions(
    input.decisions,
    report.human_review.ambiguous_diffs.map((diff) => diff.diff_key),
    report.artifact_hash,
    input.signal
  )
  return report.human_review.ambiguous_diffs
    .map((diff) => {
      const decision = decisions.get(diff.diff_key)!
      return {
        review_key: hashRepresentativeEvidence({
          report_hash: report.artifact_hash,
          diff_key: diff.diff_key,
          reviewer_ref: input.reviewerRef.trim(),
          reviewed_at: decision.finalizedAt,
        }),
        diff_key: diff.diff_key,
        disposition:
          decision.disposition === 'correct_as_shown'
            ? ('approved' as const)
            : ('rejected' as const),
        reviewer_ref: input.reviewerRef.trim(),
        reviewed_at: decision.finalizedAt,
        artifact_ref: diff.artifact_ref,
        artifact_hash: diff.artifact_hash,
      }
    })
    .sort((left, right) => left.review_key.localeCompare(right.review_key))
}
