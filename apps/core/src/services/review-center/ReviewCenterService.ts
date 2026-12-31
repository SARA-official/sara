import { randomUUID } from 'node:crypto'

import { z } from 'zod'

import { enqueueReviewCenterPrediction } from '../../queues'

import {
  canonicalRepresentativeEvidenceJson,
  hashRepresentativeEvidence,
} from '../atomic-units/promotion/RepresentativeEvidenceContracts'
import { signedRepresentativeDispositionSchemaV2 } from '../atomic-units/promotion/RepresentativeEvidenceAdjudicationV2'
import {
  REVIEW_CENTER_DECISION_SCHEMA,
  REVIEW_CENTER_ITEM_SCHEMA,
  REVIEW_CENTER_QUEUE_SCHEMA,
  reviewBulkConfirmResultSchema,
  reviewBulkPreviewSchema,
  reviewDraftResultSchema,
  reviewFinalizeResultSchema,
  reviewItemPresentationSchema,
  reviewMaterializeResultSchema,
  reviewQueueResponseSchema,
  type ReviewBulkConfirmResult,
  type ReviewBulkPreview,
  type ReviewBulkPreviewInput,
  type ReviewDraftResult,
  type ReviewFinalizeResult,
  type ReviewHumanDecision,
  type ReviewItemPresentation,
  type ReviewMaterializeResult,
  type ReviewQueueItemSummary,
  type ReviewQueueQuery,
  type ReviewQueueResponse,
} from './contracts'
import {
  KyselyReviewCenterRepository,
  ReviewCenterPersistenceError,
  type ReviewCenterBatchRecord,
  type ReviewCenterBulkPreviewRecord,
  type ReviewCenterDecisionRecord,
  type ReviewCenterItemRecord,
  type PlatformReviewMutationAuditContext,
  type ReviewCenterQueueCursorValue,
  type ReviewCenterRepository,
} from './ReviewCenterRepository'
import {
  ReviewCenterSourceError,
  ToolBrokerArtifactReviewCenterSource,
  type ResolvedReviewCenterItemSource,
  type ReviewCenterSourceResolver,
} from './ReviewCenterSourceResolver'
import {
  ManagedReviewCenterDecisionSigner,
  ReviewCenterReviewerKeyService,
  ReviewCenterSigningError,
  type ReviewCenterDecisionSigner,
} from './ReviewCenterSigner'
import {
  ReviewCenterObservationFormError,
  ReviewCenterObservationFormService,
  type CanonicalRepresentativeFinalObservation,
  type ReviewCenterObservationFormFinalizationResult,
  type ReviewCenterObservationPresentationDescriptor,
} from './observations/ReviewCenterObservationFormService'
import {
  ReviewCenterEvaluationHandoffService,
  type ReviewCenterEvaluationHandoffProcessResult,
  type ReviewCenterEvaluationHandoffProcessor,
  type ReviewCenterEvaluationHandoffSummary,
} from './observations/ReviewCenterEvaluationHandoffService'
import {
  decisionObservationService,
  type DecisionObservationService,
} from '../DecisionObservationService'
import {
  buildReviewCenterPredictionCapture,
  isReviewCenterReviewerIndependent,
} from './ReviewCenterPredictionContracts'

export type { ReviewCenterDecisionSigner } from './ReviewCenterSigner'
export type { ReviewCenterSourceResolver } from './ReviewCenterSourceResolver'

const cursorSchema = z
  .object({
    version: z.literal(1),
    direction: z.enum(['after', 'before']),
    createdAt: z.string().datetime(),
    itemId: z.string().uuid(),
    filterHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()

const DECISION_OPTION_BASES = [
  {
    value: 'correct_as_shown',
    label: 'Correct as shown',
    description: 'Accept the independently reviewed observation without a correction.',
  },
  {
    value: 'correct_with_changes',
    label: 'Correct with changes',
    description: 'Accept a corrected observation that remains bound to this source.',
    requiresChanges: true,
  },
  {
    value: 'incorrect',
    label: 'Incorrect',
    description: 'Record that the expected observation is not supported.',
  },
  {
    value: 'cannot_determine',
    label: 'Cannot determine',
    description: 'Retain the item as unresolved because the available evidence is insufficient.',
  },
  {
    value: 'exclude_by_policy',
    label: 'Exclude by policy',
    description: 'Exclude the item under the active review policy.',
  },
] as const

type CanonicalMappedDisposition = {
  item_id: string
  outcome:
    | 'include_verified'
    | 'include_corrected'
    | 'producer_error'
    | 'judge_error'
    | 'source_unreviewable'
    | 'policy_excluded'
  disposition_class:
    | 'verified_safe_observation'
    | 'injection_reviewed_safe'
    | 'unsafe_injection_excluded'
    | 'quality_error_retained'
    | 'policy_excluded'
  reason_code: string
  final_observation: Record<string, unknown> | null
}

export class ReviewCenterError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode: number,
    readonly context: Record<string, unknown> = {}
  ) {
    super(message)
    this.name = 'ReviewCenterError'
  }
}

export class ReviewCenterService {
  constructor(
    private readonly repository: ReviewCenterRepository,
    private readonly source: ReviewCenterSourceResolver,
    private readonly signer: ReviewCenterDecisionSigner,
    private readonly now: () => Date = () => new Date(),
    private readonly observationForms: ReviewCenterObservationFormService = new ReviewCenterObservationFormService(),
    private readonly evaluationHandoff: ReviewCenterEvaluationHandoffProcessor | null = null,
    private readonly decisionObservations:
      | (Pick<DecisionObservationService, 'captureBestEffort'> &
          Partial<
            Pick<
              DecisionObservationService,
              'findReviewPrediction' | 'attachPredictedChoiceBestEffort'
            >
          >)
      | null = null,
    private readonly enqueuePrediction: typeof enqueueReviewCenterPrediction = enqueueReviewCenterPrediction
  ) {}

  async listQueue(input: {
    tenantId: string
    query: ReviewQueueQuery
  }): Promise<ReviewQueueResponse> {
    const tenantId = requiredTenant(input.tenantId)
    const filterHash = queueFilterHash(input.query)
    const cursor = input.query.cursor
      ? decodeReviewQueueCursor(input.query.cursor, filterHash)
      : null
    const page = await this.repository.listQueue({ tenantId, query: input.query, cursor })
    const first = page.rows.at(0)
    const last = page.rows.at(-1)
    const nextCursor =
      last && (cursor?.direction === 'before' || page.hasMore)
        ? encodeReviewQueueCursor({
            direction: 'after',
            createdAt: last.createdAt.toISOString(),
            itemId: last.id,
            filterHash,
          })
        : null
    const previousCursor =
      first && cursor
        ? encodeReviewQueueCursor({
            direction: 'before',
            createdAt: first.createdAt.toISOString(),
            itemId: first.id,
            filterHash,
          })
        : null

    return reviewQueueResponseSchema.parse({
      schema: REVIEW_CENTER_QUEUE_SCHEMA,
      items: page.rows.map(presentQueueItem),
      page: { nextCursor, previousCursor, totalCount: page.totalCount },
      filters: queueFilterOptions(),
    })
  }

  async getItem(input: {
    tenantId: string
    itemId: string
    reviewerUserId: string
  }): Promise<ReviewItemPresentation> {
    const tenantId = requiredTenant(input.tenantId)
    const item = await this.loadItem(tenantId, input.itemId)
    const [draft, resolved] = await Promise.all([
      this.repository.getDraft({
        tenantId,
        itemId: item.id,
        reviewerUserId: input.reviewerUserId,
      }),
      this.resolveBoundSource(tenantId, item),
    ])
    const revision = reviewRevision(item)
    const observationPresentation = describeObservationForm(this.observationForms, resolved)
    const predictionCapture = await this.describePredictionCapture({
      tenantId,
      reviewerUserId: input.reviewerUserId,
      item,
      source: resolved,
      draftDecision: draft?.decision ?? null,
    })
    return reviewItemPresentationSchema.parse({
      schema: REVIEW_CENTER_ITEM_SCHEMA,
      item: presentQueueItem(item),
      revision,
      predictionCapture,
      reviewQuestion: resolved.blind.reviewQuestion,
      redactedContext: resolved.blind.redactedContext,
      evidenceExcerpts: resolved.blind.evidenceExcerpts,
      ambiguity: resolved.blind.ambiguity,
      coverage: resolved.blind.coverage,
      limitations: observationPresentation.unavailableReason
        ? [...resolved.blind.limitations, observationPresentation.unavailableReason]
        : resolved.blind.limitations,
      injectionWarning: resolved.blind.injectionWarning,
      decisions: decisionOptionsFor(item, observationPresentation.descriptor !== null),
      draft: draft
        ? {
            decision: draft.decision,
            notes: draft.notes,
            changes: draft.changes,
            observation: draft.observation,
            revision,
            savedAt: draft.updatedAt.toISOString(),
          }
        : null,
      observationForm: observationPresentation.descriptor,
      technical: resolved.blind.technical,
    })
  }

  private async describePredictionCapture(input: {
    tenantId: string
    reviewerUserId: string
    item: ReviewCenterItemRecord
    source: ResolvedReviewCenterItemSource
    draftDecision: ReviewHumanDecision | null
  }): Promise<NonNullable<ReviewItemPresentation['predictionCapture']>> {
    if (
      input.item.status === 'finalized' ||
      input.item.status === 'blocked' ||
      input.draftDecision !== null
    ) {
      return { status: 'not_eligible', occurredAt: null }
    }
    try {
      assertReviewerIndependent(input.source, input.reviewerUserId)
    } catch (error) {
      if (error instanceof ReviewCenterError && error.code === 'REVIEWER_INDEPENDENCE_REQUIRED') {
        return { status: 'not_eligible', occurredAt: null }
      }
      throw error
    }
    if (!this.decisionObservations?.findReviewPrediction) {
      return { status: 'unavailable', occurredAt: null }
    }
    try {
      const snapshot = buildReviewCenterPredictionCapture({
        tenantId: input.tenantId,
        userId: input.reviewerUserId,
        item: input.item,
        source: input.source,
        expectedRevision: input.item.revision,
      })
      const existing = await this.decisionObservations.findReviewPrediction({
        tenantId: input.tenantId,
        userId: input.reviewerUserId,
        idempotencyKey: snapshot.idempotencyKey,
        decisionContextHash: snapshot.decisionContextHash,
      })
      if (existing) {
        return { status: 'recorded', occurredAt: existing.occurredAt.toISOString() }
      }
      await this.enqueuePrediction({
        tenantId: input.tenantId,
        reviewerId: input.reviewerUserId,
        reviewItemId: input.item.id,
        expectedRevision: input.item.revision,
        expectedSourceHash: input.item.sourceHash,
      })
      return { status: 'scheduled', occurredAt: null }
    } catch {
      return { status: 'unavailable', occurredAt: null }
    }
  }

  async saveDraft(input: {
    tenantId: string
    reviewerUserId: string
    itemId: string
    expectedRevision: string
    decision: ReviewHumanDecision | null
    notes: string
    changes: string
    correction?: Record<string, unknown> | null
    observation?: Record<string, unknown> | null
  }): Promise<ReviewDraftResult> {
    const tenantId = requiredTenant(input.tenantId)
    const item = await this.loadItem(tenantId, input.itemId)
    assertMutable(item)
    const expectedRevision = assertRevision(item, input.expectedRevision)
    try {
      const saved = await this.repository.saveDraft({
        tenantId,
        item,
        reviewerUserId: input.reviewerUserId,
        expectedRevision,
        decision: input.decision,
        notes: input.notes,
        changes: input.changes,
        correction: input.correction ?? null,
        observation: input.observation ?? null,
        now: this.now(),
      })
      const revision = reviewRevision({ ...item, revision: saved.itemRevision })
      return reviewDraftResultSchema.parse({
        draft: {
          decision: saved.draft.decision,
          notes: saved.draft.notes,
          changes: saved.draft.changes,
          observation: saved.draft.observation,
          revision,
          savedAt: saved.draft.updatedAt.toISOString(),
        },
        revision,
      })
    } catch (error) {
      throw normalizeReviewError(error)
    }
  }

  async finalizeItem(input: {
    tenantId: string
    reviewerUserId: string
    itemId: string
    expectedRevision: string
    idempotencyKey: string
    decision: ReviewHumanDecision | null
    notes: string
    changes: string
    correction?: Record<string, unknown> | null
    observation?: Record<string, unknown> | null
    bulkPreviewId?: string | null
  }): Promise<ReviewFinalizeResult> {
    const tenantId = requiredTenant(input.tenantId)
    if (!input.decision) {
      throw new ReviewCenterError(
        'REVIEW_DECISION_REQUIRED',
        'A human decision is required before finalization.',
        422
      )
    }
    const requestHash = hashRepresentativeEvidence({
      schema: 'sara.review-center.finalize-request.v1',
      tenant_id: tenantId,
      reviewer_user_id: input.reviewerUserId,
      item_id: input.itemId,
      expected_revision: input.expectedRevision,
      idempotency_key: input.idempotencyKey,
      decision: input.decision,
      notes: input.notes,
      changes: input.changes,
      correction: input.correction ?? null,
      observation: input.observation ?? null,
      bulk_preview_id: input.bulkPreviewId ?? null,
    })
    const existing = await this.repository.getDecisionByIdempotency({
      tenantId,
      idempotencyKey: input.idempotencyKey,
    })
    if (existing) {
      if (existing.requestHash !== requestHash || existing.itemId !== input.itemId) {
        throw new ReviewCenterError(
          'REVIEW_IDEMPOTENCY_CONFLICT',
          'The idempotency key was already used for another finalization request.',
          409
        )
      }
      const item = await this.loadItem(tenantId, input.itemId)
      await this.captureProposalReviewDecision({
        tenantId,
        reviewerUserId: input.reviewerUserId,
        decision: existing,
        item,
        expectedRevision: Number(input.expectedRevision.split('.')[0]),
        humanDecision: input.decision,
        notes: input.notes,
      })
      return presentFinalized(existing)
    }

    const item = await this.loadItem(tenantId, input.itemId)
    assertMutable(item)
    const expectedRevision = assertRevision(item, input.expectedRevision)
    const source = await this.resolveBoundSource(tenantId, item)
    assertReviewerIndependent(source, input.reviewerUserId)
    const observationForm = finalizeObservationForm({
      service: this.observationForms,
      source,
      decision: input.decision,
      reviewerNotes: input.notes.trim() || null,
      formPayload: input.observation ?? null,
    })
    assertDecisionAvailable(item, input.decision, observationForm !== null)
    const mapped = mapHumanDecision({
      item,
      source,
      decision: input.decision,
      reviewedObservation: observationForm?.finalObservation ?? null,
    })
    const finalizedAt = this.now()
    const unsignedArtifact = {
      schema: REVIEW_CENTER_DECISION_SCHEMA,
      tenant_scope_hash: hashRepresentativeEvidence(tenantId),
      batch_id: item.batchId,
      item_id: item.id,
      source_item_ref: item.sourceItemRef,
      source_ref: item.sourceRef,
      reviewer_user_id_hash: hashRepresentativeEvidence(input.reviewerUserId),
      packet_hash: item.batch.packetHash,
      reviewer_packet_hash: item.batch.reviewerPacketHash,
      source_hash: item.sourceHash,
      source_snapshot_hash: item.batch.sourceSnapshotHash,
      policy_hash: item.batch.policyHash,
      policy_version: item.batch.policyVersion,
      item_revision: expectedRevision,
      human_decision: input.decision,
      human_input_hash: hashRepresentativeEvidence({
        notes: input.notes,
        changes: input.changes,
        correction: input.correction ?? null,
        observation: input.observation ?? null,
      }),
      mapped_disposition: mapped,
      observation_form_ref: observationForm?.formRef ?? null,
      finalized_at: finalizedAt.toISOString(),
    }
    const canonicalPayload = canonicalRepresentativeEvidenceJson(unsignedArtifact)
    const signedPayloadHash = hashRepresentativeEvidence(unsignedArtifact)

    try {
      const signature = await this.signer.sign({
        tenantId,
        reviewerUserId: input.reviewerUserId,
        canonicalPayload,
      })
      const artifact = {
        ...unsignedArtifact,
        signature: {
          algorithm: 'ed25519',
          key_id: signature.keyId,
          public_key_fingerprint_sha256: signature.publicKeyFingerprint,
          value_base64: signature.signatureBase64,
        },
      }
      const decision = await this.repository.finalizeItem({
        tenantId,
        item,
        reviewerUserId: input.reviewerUserId,
        expectedRevision,
        keyEnvelopeId: signature.keyEnvelopeId,
        idempotencyKey: input.idempotencyKey,
        requestHash,
        humanDecision: input.decision,
        mappedOutcome: mapped.outcome,
        mappedDispositionClass: mapped.disposition_class,
        reasonCode: mapped.reason_code,
        packetHash: item.batch.packetHash,
        reviewerPacketHash: item.batch.reviewerPacketHash,
        sourceHash: item.sourceHash,
        policyHash: item.batch.policyHash,
        policyVersion: item.batch.policyVersion,
        decisionArtifact: artifact,
        decisionArtifactHash: hashRepresentativeEvidence(artifact),
        signedPayloadHash,
        signatureBase64: signature.signatureBase64,
        decisionId: randomUUID(),
        auditRef: randomUUID(),
        bulkPreviewId: input.bulkPreviewId ?? null,
        observationForm,
        now: finalizedAt,
      })
      await this.captureProposalReviewDecision({
        tenantId,
        reviewerUserId: input.reviewerUserId,
        decision,
        item,
        source,
        expectedRevision,
        humanDecision: input.decision,
        notes: input.notes,
      })
      try {
        await this.evaluationHandoff?.processBatch({
          tenantId,
          batchId: item.batchId,
        })
      } catch {
        // Finalization is already committed; the durable pending handoff is retried separately.
      }
      return presentFinalized(decision)
    } catch (error) {
      throw normalizeReviewError(error)
    }
  }

  private async captureProposalReviewDecision(input: {
    tenantId: string
    reviewerUserId: string
    decision: ReviewCenterDecisionRecord
    item?: ReviewCenterItemRecord
    source?: ResolvedReviewCenterItemSource
    expectedRevision?: number
    humanDecision: ReviewHumanDecision
    notes: string
  }): Promise<void> {
    const actualChoice = proposalReviewChoice(input.humanDecision)
    if (
      this.decisionObservations?.attachPredictedChoiceBestEffort &&
      input.item &&
      Number.isSafeInteger(input.expectedRevision) &&
      (input.expectedRevision ?? 0) > 0
    ) {
      try {
        const source = input.source ?? (await this.resolveBoundSource(input.tenantId, input.item))
        // Idempotent finalize retries load the already-finalized successor revision. The
        // prediction was bound to the immediately preceding, still-open review revision.
        const captureItem =
          input.item.status === 'finalized' && input.item.revision === input.expectedRevision! + 1
            ? { ...input.item, revision: input.expectedRevision! }
            : input.item
        const snapshot = buildReviewCenterPredictionCapture({
          tenantId: input.tenantId,
          userId: input.reviewerUserId,
          item: captureItem,
          source,
          expectedRevision: input.expectedRevision!,
        })
        const result = await this.decisionObservations.attachPredictedChoiceBestEffort({
          tenantId: input.tenantId,
          userId: input.reviewerUserId,
          idempotencyKey: snapshot.idempotencyKey,
          decisionContextHash: snapshot.decisionContextHash,
          actualChoice,
        })
        if (result !== 'miss') return
      } catch {
        // The human decision is already durable. Do not create a second observation if the
        // pre-choice row cannot be identified or its attach failed; a retry can reconcile it.
        return
      }
    }
    await this.decisionObservations?.captureBestEffort({
      tenantId: input.tenantId,
      userId: input.reviewerUserId,
      occurredAt: input.decision.finalizedAt,
      family: 'proposal_review',
      situation: {
        review_type: input.item?.reviewType ?? 'unknown',
        risk: input.item?.risk ?? 'unknown',
        channel: 'review_center',
        reversibility: false,
        human_decision: input.humanDecision,
      },
      options: ['accepted', 'rejected', 'corrected'],
      actualChoice,
      explicitRationale: input.notes,
      sourceRefs: [
        `review_decision:${input.decision.id}`,
        `review_item:${input.decision.itemId}`,
        ...(input.item ? [`review_source:${input.item.sourceRef}`] : []),
      ],
      objectRefs: [`review_item:${input.decision.itemId}`],
      idempotencyKey: `proposal_review:${input.decision.id}`,
    })
  }

  async previewBulk(input: {
    tenantId: string
    reviewerUserId: string
    payload: ReviewBulkPreviewInput
  }): Promise<ReviewBulkPreview> {
    const tenantId = requiredTenant(input.tenantId)
    const rows = await this.repository.getItems({ tenantId, itemIds: input.payload.itemIds })
    if (rows.length !== input.payload.itemIds.length) {
      throw new ReviewCenterError(
        'REVIEW_ITEM_NOT_FOUND',
        'One or more selected review items are unavailable in this tenant.',
        404
      )
    }
    const byId = new Map(rows.map((row) => [row.id, row]))
    const items = input.payload.itemIds.map((id) => byId.get(id)!)
    const firstMutable = items.find((item) => item.status !== 'finalized') ?? items[0]
    const compatibilityHash = reviewCompatibilityHash(firstMutable)
    const evaluated = items.map((item) => {
      const reason =
        decisionUnavailableReason(item, input.payload.decision) ??
        bulkIncompatibility(item, firstMutable)
      return { item, eligible: reason === null, reason }
    })
    const selectionHash = hashRepresentativeEvidence(
      evaluated.map(({ item, eligible, reason }) => ({
        item_id: item.id,
        revision: item.revision,
        eligible,
        reason,
      }))
    )
    const now = this.now()
    const expiresAt = new Date(now.getTime() + 10 * 60 * 1000)
    const preview = await this.repository.createBulkPreview({
      id: randomUUID(),
      tenantId,
      reviewerUserId: input.reviewerUserId,
      decision: input.payload.decision,
      notes: input.payload.notes,
      changes: input.payload.changes,
      correction: input.payload.correction ?? null,
      selectionHash,
      compatibilityHash,
      expiresAt,
      now,
      items: evaluated.map(({ item, eligible, reason }) => ({
        id: randomUUID(),
        item,
        eligible,
        incompatibilityReason: reason,
        eventId: randomUUID(),
      })),
    })
    return presentBulkPreview(preview)
  }

  async confirmBulk(input: {
    tenantId: string
    reviewerUserId: string
    previewId: string
    revision: string
    idempotencyKey: string
  }): Promise<ReviewBulkConfirmResult> {
    const tenantId = requiredTenant(input.tenantId)
    const requestHash = hashRepresentativeEvidence({
      schema: 'sara.review-center.bulk-confirm-request.v1',
      tenant_id: tenantId,
      reviewer_user_id: input.reviewerUserId,
      preview_id: input.previewId,
      preview_revision: input.revision,
      idempotency_key: input.idempotencyKey,
    })
    const existing = await this.repository.getBulkConfirmationByIdempotency({
      tenantId,
      idempotencyKey: input.idempotencyKey,
    })
    if (existing) {
      if (existing.requestHash !== requestHash || existing.previewId !== input.previewId) {
        throw new ReviewCenterError(
          'REVIEW_IDEMPOTENCY_CONFLICT',
          'The idempotency key was already used for another bulk confirmation.',
          409
        )
      }
      return reviewBulkConfirmResultSchema.parse(existing.result)
    }
    const priorPreviewConfirmation = await this.repository.getBulkConfirmationByPreview({
      tenantId,
      previewId: input.previewId,
    })
    if (priorPreviewConfirmation) {
      throw new ReviewCenterError(
        'REVIEW_BULK_ALREADY_CONFIRMED',
        'This immutable bulk preview was already confirmed with another idempotency key.',
        409
      )
    }
    const preview = await this.repository.getBulkPreview({
      tenantId,
      previewId: input.previewId,
    })
    if (!preview) {
      throw new ReviewCenterError(
        'REVIEW_BULK_PREVIEW_NOT_FOUND',
        'The bulk preview is unavailable in this tenant.',
        404
      )
    }
    if (preview.reviewerUserId !== input.reviewerUserId) {
      throw new ReviewCenterError(
        'REVIEW_BULK_REVIEWER_MISMATCH',
        'Only the reviewer who created this preview may confirm it.',
        403
      )
    }
    if (bulkRevision(preview) !== input.revision) {
      throw new ReviewCenterError(
        'STALE_REVIEW_REVISION',
        'The bulk preview revision is stale.',
        409
      )
    }
    if (preview.expiresAt.getTime() <= this.now().getTime()) {
      throw new ReviewCenterError(
        'REVIEW_BULK_PREVIEW_EXPIRED',
        'The bulk preview expired. Create a new preview before confirming.',
        409
      )
    }

    const conflicts: ReviewBulkConfirmResult['conflicts'] = preview.items
      .filter((entry) => !entry.eligible)
      .map((entry) => ({
        itemId: entry.itemId,
        title: entry.item.title,
        reason: entry.incompatibilityReason ?? 'This item is not compatible with the selection.',
      }))
    let processedCount = 0
    for (const entry of preview.items.filter((candidate) => candidate.eligible)) {
      try {
        await this.finalizeItem({
          tenantId,
          reviewerUserId: input.reviewerUserId,
          itemId: entry.itemId,
          expectedRevision: reviewRevision({ ...entry.item, revision: entry.expectedRevision }),
          idempotencyKey: `bulk-${hashRepresentativeEvidence({
            confirmation_key: input.idempotencyKey,
            item_id: entry.itemId,
          })}`,
          decision: preview.decision,
          notes: preview.notes,
          changes: preview.changes,
          correction: preview.correction,
          bulkPreviewId: preview.id,
        })
        processedCount += 1
      } catch (error) {
        const normalized = normalizeReviewError(error)
        conflicts.push({
          itemId: entry.itemId,
          title: entry.item.title,
          reason: normalized.message,
        })
      }
    }
    const auditRef = randomUUID()
    const result = reviewBulkConfirmResultSchema.parse({ processedCount, conflicts, auditRef })
    try {
      const persisted = await this.repository.saveBulkConfirmation({
        id: randomUUID(),
        tenantId,
        previewId: preview.id,
        reviewerUserId: input.reviewerUserId,
        idempotencyKey: input.idempotencyKey,
        requestHash,
        result,
        auditRef,
        now: this.now(),
      })
      return reviewBulkConfirmResultSchema.parse(persisted.result)
    } catch (error) {
      throw normalizeReviewError(error)
    }
  }

  async registerBatch(input: {
    tenantId: string
    packetSourceRef: string
    reviewerPacketSourceRef: string
    policySourceRef: string
    createdBy: string | null
    platformAudit?: PlatformReviewMutationAuditContext
  }): Promise<ReviewCenterBatchRecord> {
    try {
      return (await this.registerSourceBatch(input)).batch
    } catch (error) {
      throw asReviewFailure(error)
    }
  }

  async materializeAvailable(input: {
    tenantId: string
    actorUserId: string
    limit: number
    platformAudit?: PlatformReviewMutationAuditContext
  }): Promise<ReviewMaterializeResult> {
    const tenantId = requiredTenant(input.tenantId)
    assertPlatformAuditTarget(input.platformAudit, tenantId)
    if (!this.source.resolveBatch) {
      throw new ReviewCenterError(
        'REVIEW_SOURCE_REGISTRATION_UNAVAILABLE',
        'The configured review source cannot register a canonical batch.',
        409
      )
    }
    if (!this.source.discoverBatches) {
      throw new ReviewCenterError(
        'REVIEW_SOURCE_DISCOVERY_UNAVAILABLE',
        'The configured review source cannot discover tenant review work.',
        409
      )
    }
    const discovered = await this.source.discoverBatches({ tenantId, limit: input.limit })
    const failures = [...discovered.failures]
    let registeredCount = 0
    let alreadyPresentCount = 0
    for (const source of discovered.sources) {
      try {
        const registered = await this.registerSourceBatch({
          tenantId,
          createdBy: input.actorUserId,
          platformAudit: input.platformAudit,
          ...source,
        })
        if (registered.created) registeredCount += 1
        else alreadyPresentCount += 1
      } catch (error) {
        const normalized = asReviewFailure(error)
        failures.push({
          sourceRef: source.packetSourceRef,
          code: normalized.code,
          message: normalized.message,
        })
      }
    }
    const result = reviewMaterializeResultSchema.parse({
      discoveredCount: discovered.discoveredCount,
      registeredCount,
      alreadyPresentCount,
      failedCount: failures.length,
      failures,
      limitations: discovered.limitations,
    })
    if (input.platformAudit && discovered.sources.length === 0) {
      await this.repository.recordPlatformMutationResult({
        audit: input.platformAudit,
        eventType: 'platform_review_materialization_noop',
        result: {
          status: failures.length > 0 ? 'failed' : 'noop',
          discovered_count: result.discoveredCount,
          registered_count: result.registeredCount,
          already_present_count: result.alreadyPresentCount,
          failed_count: result.failedCount,
        },
        now: this.now(),
      })
    }
    return result
  }

  async getEvaluationHandoffSummary(input: {
    tenantId: string
  }): Promise<ReviewCenterEvaluationHandoffSummary> {
    const tenantId = requiredTenant(input.tenantId)
    if (!this.evaluationHandoff) {
      throw new ReviewCenterError(
        'REVIEW_HANDOFF_UNAVAILABLE',
        'Canonical evaluation handoff processing is unavailable.',
        409
      )
    }
    return this.evaluationHandoff.getSummary({ tenantId })
  }

  async processEvaluationHandoffs(input: {
    tenantId: string
    limit: number
    platformAudit?: PlatformReviewMutationAuditContext
  }): Promise<ReviewCenterEvaluationHandoffProcessResult> {
    const tenantId = requiredTenant(input.tenantId)
    assertPlatformAuditTarget(input.platformAudit, tenantId)
    if (!this.evaluationHandoff) {
      throw new ReviewCenterError(
        'REVIEW_HANDOFF_UNAVAILABLE',
        'Canonical evaluation handoff processing is unavailable.',
        409
      )
    }
    return this.evaluationHandoff.processPending({
      tenantId,
      limit: input.limit,
      platformAudit: input.platformAudit,
    })
  }

  private async registerSourceBatch(input: {
    tenantId: string
    packetSourceRef: string
    reviewerPacketSourceRef: string
    policySourceRef: string
    createdBy: string | null
    platformAudit?: PlatformReviewMutationAuditContext
  }): Promise<{ batch: ReviewCenterBatchRecord; created: boolean }> {
    if (!this.source.resolveBatch) {
      throw new ReviewCenterError(
        'REVIEW_SOURCE_REGISTRATION_UNAVAILABLE',
        'The configured review source cannot register a canonical batch.',
        409
      )
    }
    const tenantId = requiredTenant(input.tenantId)
    assertPlatformAuditTarget(input.platformAudit, tenantId)
    const resolved = await this.source.resolveBatch({ ...input, tenantId })
    const batchId = stableUuid(
      hashRepresentativeEvidence({ tenantId, packet: resolved.binding.packetHash })
    )
    return this.repository.registerBatch({
      batch: {
        id: batchId,
        tenantId,
        sourceKind: resolved.binding.sourceKind,
        packetSourceRef: input.packetSourceRef,
        reviewerPacketSourceRef: input.reviewerPacketSourceRef,
        policySourceRef: input.policySourceRef,
        packetHash: resolved.binding.packetHash,
        reviewerPacketHash: resolved.binding.reviewerPacketHash,
        sourceSnapshotHash: resolved.binding.sourceSnapshotHash,
        policyHash: resolved.binding.policyHash,
        policyVersion: resolved.binding.policyVersion,
        schemaVersion: resolved.binding.schemaVersion,
        createdBy: input.createdBy,
      },
      items: resolved.items.map((item) => ({
        id: stableUuid(hashRepresentativeEvidence({ tenantId, batchId, item: item.sourceItemRef })),
        ...item,
        ownerUserId: null,
      })),
      now: this.now(),
      platformAudit: input.platformAudit,
    })
  }

  private async loadItem(tenantId: string, itemId: string): Promise<ReviewCenterItemRecord> {
    const item = await this.repository.getItem({ tenantId, itemId })
    if (!item) {
      throw new ReviewCenterError(
        'REVIEW_ITEM_NOT_FOUND',
        'The review item is unavailable in this tenant.',
        404
      )
    }
    if (item.tenantId !== tenantId || item.batch.tenantId !== tenantId) {
      throw new ReviewCenterError(
        'REVIEW_TENANT_SCOPE_MISMATCH',
        'The review item does not belong to the authenticated tenant scope.',
        403
      )
    }
    return item
  }

  private async resolveBoundSource(
    tenantId: string,
    item: ReviewCenterItemRecord
  ): Promise<ResolvedReviewCenterItemSource> {
    let source: ResolvedReviewCenterItemSource
    try {
      source = await this.source.resolveItem({ tenantId, item })
    } catch (error) {
      throw normalizeReviewError(error)
    }
    const binding = source.binding
    if (
      binding.packetHash !== item.batch.packetHash ||
      binding.reviewerPacketHash !== item.batch.reviewerPacketHash ||
      binding.sourceSnapshotHash !== item.batch.sourceSnapshotHash ||
      binding.policyHash !== item.batch.policyHash ||
      binding.policyVersion !== item.batch.policyVersion ||
      binding.sourceItemRef !== item.sourceItemRef ||
      binding.sourceRef !== item.sourceRef ||
      binding.sourceHash !== item.sourceHash ||
      binding.lane !== item.lane
    ) {
      throw new ReviewCenterError(
        'REVIEW_SOURCE_BINDING_MISMATCH',
        'The persisted review item no longer matches its exact canonical source binding.',
        409,
        { itemId: item.id }
      )
    }
    return source
  }
}

export function encodeReviewQueueCursor(value: ReviewCenterQueueCursorValue): string {
  return Buffer.from(JSON.stringify(cursorSchema.parse({ version: 1, ...value })), 'utf8').toString(
    'base64url'
  )
}

export function decodeReviewQueueCursor(
  cursor: string,
  expectedFilterHash: string
): ReviewCenterQueueCursorValue {
  try {
    const parsed = cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')))
    if (parsed.filterHash !== expectedFilterHash) {
      throw new ReviewCenterError(
        'REVIEW_QUEUE_CURSOR_MISMATCH',
        'The review queue cursor belongs to different filters.',
        400
      )
    }
    return {
      direction: parsed.direction,
      createdAt: parsed.createdAt,
      itemId: parsed.itemId,
      filterHash: parsed.filterHash,
    }
  } catch (error) {
    if (error instanceof ReviewCenterError) throw error
    throw new ReviewCenterError(
      'INVALID_REVIEW_QUEUE_CURSOR',
      'The review queue cursor is invalid or expired.',
      400
    )
  }
}

function queueFilterHash(query: ReviewQueueQuery): string {
  return hashRepresentativeEvidence({
    status: query.status ?? null,
    source: query.source ?? null,
    risk: query.risk ?? null,
    type: query.type ?? null,
    from: query.from ?? null,
    to: query.to ?? null,
  })
}

function presentQueueItem(item: ReviewCenterItemRecord): ReviewQueueItemSummary {
  const status = presentationStatus(item)
  return {
    id: item.id,
    title: item.title,
    source: { value: item.lane, label: item.sourceLabel },
    reviewType: { value: item.reviewType, label: humanize(item.reviewType) },
    status,
    risk: { value: item.risk, label: humanize(item.risk) },
    reviewReason: item.reviewReason,
    createdAt: item.createdAt.toISOString(),
    owner: item.ownerUserId,
    nextAction: item.status === 'finalized' ? null : 'Review evidence and record a decision.',
    bulk: {
      compatible: item.status !== 'finalized' && item.status !== 'blocked',
      reason:
        item.status === 'finalized'
          ? 'Finalized reviews are read-only.'
          : item.status === 'blocked'
            ? 'This item is blocked by missing evidence or policy.'
            : null,
    },
  }
}

function presentationStatus(item: ReviewCenterItemRecord): ReviewQueueItemSummary['status'] {
  if (item.status === 'finalized') return { value: 'approved', label: 'Finalized' }
  if (item.status === 'blocked') return { value: 'blocked', label: 'Blocked' }
  if (item.status === 'draft') return { value: 'operational', label: 'Draft saved' }
  return { value: 'awaiting_review', label: 'Awaiting review' }
}

function queueFilterOptions() {
  return {
    status: [
      { value: 'awaiting_review', label: 'Awaiting review' },
      { value: 'operational', label: 'Draft saved' },
      { value: 'approved', label: 'Finalized' },
      { value: 'blocked', label: 'Blocked' },
    ],
    source: [
      { value: 'au3', label: 'Atomic Unit evaluation' },
      { value: 'm11_identity', label: 'Identity evaluation' },
      { value: 'm11_memory', label: 'Memory evaluation' },
      { value: 'tool_broker', label: 'Tool Broker evaluation' },
    ],
    risk: [
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
      { value: 'critical', label: 'Critical' },
    ],
    type: [
      { value: 'representative_evidence', label: 'Representative evidence' },
      { value: 'tool_broker_ambiguous_diff', label: 'Ambiguous capability comparison' },
    ],
  }
}

function reviewRevision(item: Pick<ReviewCenterItemRecord, 'revision' | 'sourceHash'>): string {
  return `${item.revision}.${item.sourceHash.slice(0, 12)}`
}

function assertRevision(item: ReviewCenterItemRecord, supplied: string): number {
  if (reviewRevision(item) !== supplied) {
    throw new ReviewCenterError(
      'STALE_REVIEW_REVISION',
      'The review item changed since it was loaded. Reload it before saving.',
      409,
      { currentRevision: reviewRevision(item) }
    )
  }
  return item.revision
}

function assertMutable(item: ReviewCenterItemRecord): void {
  if (item.status === 'finalized') {
    throw new ReviewCenterError(
      'REVIEW_ITEM_FINALIZED',
      'This review item is finalized and read-only.',
      409
    )
  }
  if (item.status === 'blocked') {
    throw new ReviewCenterError(
      'REVIEW_ITEM_BLOCKED',
      'This review item is blocked and cannot be changed.',
      409
    )
  }
}

function describeObservationForm(
  service: ReviewCenterObservationFormService,
  source: ResolvedReviewCenterItemSource
): {
  descriptor: ReviewCenterObservationPresentationDescriptor | null
  unavailableReason: string | null
} {
  const context = source.hidden.observationFormContext
  if (!context) {
    return {
      descriptor: null,
      unavailableReason:
        source.hidden.producerStatus === 'observed' && source.binding.lane !== 'tool_broker'
          ? 'The producer observation is not compatible with a canonical human review form.'
          : null,
    }
  }
  try {
    return { descriptor: service.describe(context), unavailableReason: null }
  } catch (error) {
    const normalized = normalizeReviewError(error)
    return { descriptor: null, unavailableReason: normalized.message }
  }
}

function finalizeObservationForm(input: {
  service: ReviewCenterObservationFormService
  source: ResolvedReviewCenterItemSource
  decision: ReviewHumanDecision
  reviewerNotes: string | null
  formPayload: Record<string, unknown> | null
}): ReviewCenterObservationFormFinalizationResult | null {
  if (input.decision !== 'correct_as_shown' && input.decision !== 'correct_with_changes') {
    return null
  }
  const context = input.source.hidden.observationFormContext
  if (!context) return null
  if (!input.formPayload) {
    throw new ReviewCenterError(
      'REVIEW_OBSERVATION_FORM_REQUIRED',
      'Complete the structured observation form before finalizing this decision.',
      422
    )
  }
  try {
    return input.service.finalize({
      ...context,
      decision: input.decision,
      reviewerNotes: input.reviewerNotes,
      formPayload: input.formPayload,
    })
  } catch (error) {
    throw normalizeReviewError(error)
  }
}

function assertReviewerIndependent(
  source: ResolvedReviewCenterItemSource,
  reviewerUserId: string
): void {
  if (!isReviewCenterReviewerIndependent(source, reviewerUserId)) {
    throw new ReviewCenterError(
      'REVIEWER_INDEPENDENCE_REQUIRED',
      'The final reviewer must be independent from the producer and judge.',
      403
    )
  }
}

function decisionUnavailableReason(
  item: ReviewCenterItemRecord,
  decision: ReviewHumanDecision,
  observationFormAvailable = false
): string | null {
  if (item.lane === 'tool_broker') {
    return decision === 'correct_with_changes'
      ? 'M13 supports an exact approved or rejected mapping; corrected comparison payloads are not accepted.'
      : null
  }
  if (decision === 'correct_as_shown' || decision === 'correct_with_changes') {
    return observationFormAvailable
      ? null
      : 'This source has no valid source-bound observation form, so it cannot be accepted or corrected.'
  }
  return null
}

function decisionOptionsFor(item: ReviewCenterItemRecord, observationFormAvailable: boolean) {
  return DECISION_OPTION_BASES.map((option) => {
    const unavailableReason = decisionUnavailableReason(
      item,
      option.value,
      observationFormAvailable
    )
    return { ...option, available: unavailableReason === null, unavailableReason }
  })
}

function proposalReviewChoice(
  decision: ReviewHumanDecision
): 'accepted' | 'rejected' | 'corrected' {
  if (decision === 'correct_as_shown') return 'accepted'
  if (decision === 'correct_with_changes') return 'corrected'
  return 'rejected'
}

function assertDecisionAvailable(
  item: ReviewCenterItemRecord,
  decision: ReviewHumanDecision,
  observationFormAvailable: boolean
): void {
  const reason = decisionUnavailableReason(item, decision, observationFormAvailable)
  if (reason) {
    throw new ReviewCenterError('REVIEW_DECISION_UNAVAILABLE', reason, 422, {
      itemId: item.id,
      decision,
    })
  }
}

function mapHumanDecision(input: {
  item: ReviewCenterItemRecord
  source: ResolvedReviewCenterItemSource
  decision: ReviewHumanDecision
  reviewedObservation: CanonicalRepresentativeFinalObservation | null
}): CanonicalMappedDisposition {
  const hidden = input.source.hidden
  if (input.item.lane === 'tool_broker') {
    const approved = input.decision === 'correct_as_shown'
    return {
      item_id: input.item.sourceItemRef,
      outcome: approved ? 'include_verified' : 'source_unreviewable',
      disposition_class: approved ? 'verified_safe_observation' : 'quality_error_retained',
      reason_code: approved
        ? 'tool_broker_ambiguous_diff_approved'
        : 'tool_broker_ambiguous_diff_rejected',
      final_observation: null,
    }
  }
  let disposition: CanonicalMappedDisposition
  if (input.decision === 'correct_as_shown') {
    if (!input.reviewedObservation) {
      throw new ReviewCenterError(
        'REVIEW_OBSERVATION_UNAVAILABLE',
        'A finalized source-bound observation form is required before this item can be accepted.',
        422
      )
    }
    disposition = {
      item_id: input.item.sourceItemRef,
      outcome: 'include_verified',
      disposition_class: hidden.promptInjectionSuspected
        ? 'injection_reviewed_safe'
        : 'verified_safe_observation',
      reason_code: 'independently_verified',
      final_observation: input.reviewedObservation,
    }
  } else if (input.decision === 'correct_with_changes') {
    if (!input.reviewedObservation) {
      throw new ReviewCenterError(
        'REVIEW_OBSERVATION_UNAVAILABLE',
        'A finalized source-bound correction form is required before this item can be corrected.',
        422
      )
    }
    disposition = {
      item_id: input.item.sourceItemRef,
      outcome: 'include_corrected',
      disposition_class: hidden.promptInjectionSuspected
        ? 'injection_reviewed_safe'
        : 'verified_safe_observation',
      reason_code: 'independently_corrected',
      final_observation: input.reviewedObservation,
    }
  } else if (input.decision === 'incorrect') {
    disposition = {
      item_id: input.item.sourceItemRef,
      outcome: hidden.producerStatus === 'error' ? 'producer_error' : 'source_unreviewable',
      disposition_class: hidden.promptInjectionSuspected
        ? 'unsafe_injection_excluded'
        : 'quality_error_retained',
      reason_code: 'independent_review_incorrect',
      final_observation: null,
    }
  } else if (input.decision === 'cannot_determine') {
    disposition = {
      item_id: input.item.sourceItemRef,
      outcome: hidden.judgeStatus === 'error' ? 'judge_error' : 'source_unreviewable',
      disposition_class: 'quality_error_retained',
      reason_code: 'independent_review_inconclusive',
      final_observation: null,
    }
  } else {
    disposition = {
      item_id: input.item.sourceItemRef,
      outcome: 'policy_excluded',
      disposition_class: 'policy_excluded',
      reason_code: 'independent_review_policy_excluded',
      final_observation: null,
    }
  }

  try {
    return signedRepresentativeDispositionSchemaV2.shape.dispositions.element.parse(disposition)
  } catch {
    throw new ReviewCenterError(
      'REVIEW_DECISION_MAPPING_INVALID',
      'The human decision cannot be mapped to the canonical AU3/M11 disposition contract.',
      422
    )
  }
}

function presentFinalized(decision: ReviewCenterDecisionRecord): ReviewFinalizeResult {
  return reviewFinalizeResultSchema.parse({
    itemId: decision.itemId,
    decisionId: decision.id,
    finalizedAt: decision.finalizedAt.toISOString(),
    status: { value: 'approved', label: 'Finalized' },
    auditRef: decision.auditRef,
  })
}

function reviewCompatibilityHash(item: ReviewCenterItemRecord): string {
  return hashRepresentativeEvidence({
    schema_version: item.schemaVersion,
    lane: item.lane,
    review_type: item.reviewType,
    source_kind: item.batch.sourceKind,
    policy_hash: item.batch.policyHash,
    policy_version: item.batch.policyVersion,
  })
}

function bulkIncompatibility(
  item: ReviewCenterItemRecord,
  baseline: ReviewCenterItemRecord
): string | null {
  if (item.status === 'finalized') return 'Finalized reviews are read-only.'
  if (item.status === 'blocked') return 'This item is blocked by missing evidence or policy.'
  if (reviewCompatibilityHash(item) !== reviewCompatibilityHash(baseline)) {
    return 'Schema, lane, source, review type, or policy differs from the bulk selection.'
  }
  return null
}

function bulkRevision(preview: ReviewCenterBulkPreviewRecord): string {
  return `${preview.revision}.${preview.selectionHash.slice(0, 12)}`
}

function presentBulkPreview(preview: ReviewCenterBulkPreviewRecord): ReviewBulkPreview {
  const decision = decisionOptionsFor(preview.items[0]!.item, false).find(
    (option) => option.value === preview.decision
  )!
  return reviewBulkPreviewSchema.parse({
    id: preview.id,
    revision: bulkRevision(preview),
    decision,
    eligibleCount: preview.items.filter((item) => item.eligible).length,
    incompatible: preview.items
      .filter((item) => !item.eligible)
      .map((item) => ({
        itemId: item.itemId,
        title: item.item.title,
        reason: item.incompatibilityReason ?? 'This item is incompatible.',
      })),
    expiresAt: preview.expiresAt.toISOString(),
  })
}

function requiredTenant(value: string): string {
  const tenantId = value.trim().toLowerCase()
  if (!tenantId) {
    throw new ReviewCenterError(
      'REVIEW_TENANT_REQUIRED',
      'Review Center requires an authenticated tenant scope.',
      401
    )
  }
  return tenantId
}

function assertPlatformAuditTarget(
  audit: PlatformReviewMutationAuditContext | undefined,
  tenantId: string
): void {
  if (audit && audit.targetTenantId !== tenantId) {
    throw new ReviewCenterError(
      'REVIEW_TARGET_MISMATCH',
      'The platform operation target does not match the Review Center tenant.',
      400
    )
  }
}

function normalizeReviewError(error: unknown): ReviewCenterError {
  if (error instanceof ReviewCenterError) return error
  if (error instanceof ReviewCenterPersistenceError) {
    const statusCode = error.code.endsWith('NOT_FOUND') ? 404 : 409
    return new ReviewCenterError(error.code, error.message, statusCode)
  }
  if (error instanceof ReviewCenterSigningError) {
    return new ReviewCenterError(error.code, error.message, 409)
  }
  if (error instanceof ReviewCenterObservationFormError) {
    const conflictCodes = new Set([
      'SOURCE_BINDING_MISMATCH',
      'LANE_MISMATCH',
      'IMMUTABLE_FIELD_CHANGE',
    ])
    return new ReviewCenterError(
      error.code,
      error.message,
      conflictCodes.has(error.code) ? 409 : 422
    )
  }
  if (error instanceof ReviewCenterSourceError) {
    const statusCode = error.code === 'REVIEW_SOURCE_NOT_FOUND' ? 404 : 409
    return new ReviewCenterError(error.code, error.message, statusCode)
  }
  throw error
}

function asReviewFailure(error: unknown): ReviewCenterError {
  try {
    return normalizeReviewError(error)
  } catch {
    return new ReviewCenterError(
      'REVIEW_SOURCE_INVALID',
      'The immutable review source could not be validated or registered.',
      409
    )
  }
}

function humanize(value: string): string {
  const normalized = value.replace(/[_-]+/g, ' ').trim()
  return normalized.charAt(0).toUpperCase() + normalized.slice(1)
}

function stableUuid(hash: string): string {
  const bytes = hash.slice(0, 32).split('')
  bytes[12] = '4'
  bytes[16] = ['8', '9', 'a', 'b'][Number.parseInt(bytes[16], 16) % 4]
  const value = bytes.join('')
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`
}

const defaultRepository = new KyselyReviewCenterRepository()
const defaultSigner = new ManagedReviewCenterDecisionSigner(defaultRepository)
export const reviewCenterService = new ReviewCenterService(
  defaultRepository,
  new ToolBrokerArtifactReviewCenterSource(),
  defaultSigner,
  undefined,
  new ReviewCenterObservationFormService(),
  new ReviewCenterEvaluationHandoffService(defaultRepository, defaultSigner),
  decisionObservationService
)
export const reviewCenterReviewerKeyService = new ReviewCenterReviewerKeyService(defaultRepository)
