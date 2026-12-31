import { z } from 'zod'

export const REVIEW_CENTER_OVERVIEW_SCHEMA = 'sara.review-center.overview.v1' as const
export const REVIEW_CENTER_QUEUE_SCHEMA = 'sara.review-center.queue.v1' as const
export const REVIEW_CENTER_ITEM_SCHEMA = 'sara.review-center.item.v1' as const
export const REVIEW_CENTER_DECISION_SCHEMA = 'sara.review-center.decision.v1' as const

const labelSchema = z.string().trim().min(1).max(240)
const descriptionSchema = z.string().trim().min(1).max(1_000)
const uuidSchema = z.string().uuid()
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/)
const optionalTextSchema = z.string().max(16_000)
const changesTextSchema = z.string().max(64_000)

export const platformReviewMutationReasonSchema = z.string().trim().min(3).max(500)

export const reviewHumanDecisionSchema = z.enum([
  'correct_as_shown',
  'correct_with_changes',
  'incorrect',
  'cannot_determine',
  'exclude_by_policy',
])

export const reviewItemStatusSchema = z.enum([
  'operational',
  'evidence_needed',
  'awaiting_review',
  'approved',
  'blocked',
])

export const reviewQueueQuerySchema = z
  .object({
    status: z.string().trim().min(1).max(100).optional(),
    source: z.string().trim().min(1).max(100).optional(),
    risk: z.string().trim().min(1).max(100).optional(),
    type: z.string().trim().min(1).max(100).optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    cursor: z.string().trim().min(1).max(2_000).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict()

export const reviewQueueItemSummarySchema = z
  .object({
    id: uuidSchema,
    title: labelSchema,
    source: z.object({ value: labelSchema, label: labelSchema }).strict(),
    reviewType: z.object({ value: labelSchema, label: labelSchema }).strict(),
    status: z.object({ value: reviewItemStatusSchema, label: labelSchema }).strict(),
    risk: z.object({ value: labelSchema, label: labelSchema }).strict(),
    reviewReason: z.string().trim().min(1).max(2_000),
    createdAt: z.string().datetime(),
    owner: uuidSchema.nullable(),
    nextAction: z.string().trim().min(1).max(500).nullable(),
    bulk: z
      .object({
        compatible: z.boolean(),
        reason: z.string().trim().min(1).max(1_000).nullable(),
      })
      .strict(),
  })
  .strict()

export const reviewQueueResponseSchema = z
  .object({
    schema: z.literal(REVIEW_CENTER_QUEUE_SCHEMA),
    items: z.array(reviewQueueItemSummarySchema).max(100),
    page: z
      .object({
        nextCursor: z.string().max(2_000).nullable(),
        previousCursor: z.string().max(2_000).nullable(),
        totalCount: z.number().int().nonnegative(),
      })
      .strict(),
    filters: z
      .object({
        status: z.array(z.object({ value: labelSchema, label: labelSchema }).strict()).max(20),
        source: z.array(z.object({ value: labelSchema, label: labelSchema }).strict()).max(20),
        risk: z.array(z.object({ value: labelSchema, label: labelSchema }).strict()).max(20),
        type: z.array(z.object({ value: labelSchema, label: labelSchema }).strict()).max(20),
      })
      .strict(),
  })
  .strict()

export const reviewDecisionOptionSchema = z
  .object({
    value: reviewHumanDecisionSchema,
    label: labelSchema,
    description: descriptionSchema,
    available: z.boolean(),
    unavailableReason: z.string().trim().min(1).max(1_000).nullable(),
    requiresChanges: z.boolean().optional(),
  })
  .strict()

export const reviewDraftSchema = z
  .object({
    decision: reviewHumanDecisionSchema.nullable(),
    notes: optionalTextSchema,
    changes: changesTextSchema,
    observation: z.record(z.string(), z.unknown()).nullable(),
    revision: z.string().trim().min(1).max(200),
    savedAt: z.string().datetime().nullable(),
  })
  .strict()

export const reviewObservationPresentationFieldSchema = z
  .object({
    key: z.string().trim().min(1).max(200),
    label: labelSchema,
    description: descriptionSchema,
    controlKind: z.enum(['boolean', 'tri-state', 'select', 'text']),
    proposedValue: z.union([
      z.string().max(4_000),
      z.boolean(),
      z.null(),
      z.array(z.string().max(1_000)).max(20),
    ]),
    required: z.boolean(),
    options: z
      .array(z.object({ value: z.string().max(1_000), label: labelSchema }).strict())
      .max(100)
      .optional(),
  })
  .strict()

export const reviewObservationPresentationSchema = z
  .object({
    lane: z.enum(['au3', 'm11_identity', 'm11_memory']),
    title: labelSchema,
    fields: z.array(reviewObservationPresentationFieldSchema).min(1).max(100),
  })
  .strict()

export const reviewItemPresentationSchema = z
  .object({
    schema: z.literal(REVIEW_CENTER_ITEM_SCHEMA),
    item: reviewQueueItemSummarySchema,
    revision: z.string().trim().min(1).max(200),
    predictionCapture: z
      .object({
        status: z.enum(['scheduled', 'recorded', 'not_eligible', 'unavailable']),
        occurredAt: z.string().datetime().nullable(),
      })
      .strict()
      .optional(),
    reviewQuestion: z.string().trim().min(1).max(2_000),
    redactedContext: z.string().trim().min(1).max(128_000),
    evidenceExcerpts: z
      .array(
        z
          .object({
            id: z.string().trim().min(1).max(300),
            label: labelSchema,
            sourceLabel: labelSchema,
            excerpt: z.string().trim().min(1).max(4_000),
          })
          .strict()
      )
      .max(100),
    ambiguity: z.array(descriptionSchema).max(50),
    coverage: z.string().trim().min(1).max(2_000),
    limitations: z.array(descriptionSchema).max(50),
    injectionWarning: z.string().trim().min(1).max(2_000).nullable(),
    decisions: z.array(reviewDecisionOptionSchema).length(5),
    draft: reviewDraftSchema.nullable(),
    observationForm: reviewObservationPresentationSchema.nullable(),
    technical: z
      .array(z.object({ label: labelSchema, value: z.string().trim().min(1).max(2_000) }).strict())
      .max(50),
  })
  .strict()

const correctionSchema = z.record(z.string(), z.unknown()).nullable().optional()
const observationInputSchema = z.record(z.string(), z.unknown()).nullable().optional()

export const reviewDraftInputSchema = z
  .object({
    decision: reviewHumanDecisionSchema.nullable(),
    notes: optionalTextSchema.default(''),
    changes: changesTextSchema.default(''),
    correction: correctionSchema,
    observation: observationInputSchema,
    revision: z.string().trim().min(1).max(200),
  })
  .strict()

export const reviewDraftResultSchema = z
  .object({
    draft: reviewDraftSchema,
    revision: z.string().trim().min(1).max(200),
  })
  .strict()

export const reviewFinalizeInputSchema = reviewDraftInputSchema
  .extend({ idempotencyKey: z.string().trim().min(8).max(200) })
  .strict()

export const reviewFinalizeResultSchema = z
  .object({
    itemId: uuidSchema,
    decisionId: uuidSchema,
    finalizedAt: z.string().datetime(),
    status: z.object({ value: z.literal('approved'), label: z.literal('Finalized') }).strict(),
    auditRef: uuidSchema,
  })
  .strict()

export const reviewBulkPreviewInputSchema = z
  .object({
    itemIds: z
      .array(uuidSchema)
      .min(1)
      .max(100)
      .superRefine((ids, context) => {
        if (new Set(ids).size !== ids.length) {
          context.addIssue({ code: 'custom', message: 'Bulk item ids must be unique.' })
        }
      }),
    decision: reviewHumanDecisionSchema,
    notes: optionalTextSchema.default(''),
    changes: changesTextSchema.default(''),
    correction: correctionSchema,
  })
  .strict()

export const reviewBulkPreviewSchema = z
  .object({
    id: uuidSchema,
    revision: z.string().trim().min(1).max(200),
    decision: reviewDecisionOptionSchema,
    eligibleCount: z.number().int().nonnegative().max(100),
    incompatible: z
      .array(
        z
          .object({
            itemId: uuidSchema,
            title: labelSchema,
            reason: descriptionSchema,
          })
          .strict()
      )
      .max(100),
    expiresAt: z.string().datetime(),
  })
  .strict()

export const reviewBulkConfirmInputSchema = z
  .object({
    previewId: uuidSchema,
    revision: z.string().trim().min(1).max(200),
    idempotencyKey: z.string().trim().min(8).max(200),
  })
  .strict()

export const reviewBulkConfirmResultSchema = z
  .object({
    processedCount: z.number().int().nonnegative().max(100),
    conflicts: z
      .array(
        z
          .object({
            itemId: uuidSchema,
            title: labelSchema,
            reason: descriptionSchema,
          })
          .strict()
      )
      .max(100),
    auditRef: uuidSchema,
  })
  .strict()

const evaluationArtifactRefSchema = z
  .string()
  .trim()
  .regex(/^tool-broker-artifact:[0-9a-f-]{36}$/i)
  .max(500)

export const reviewBatchRegistrationInputSchema = z
  .object({
    packetSourceRef: evaluationArtifactRefSchema,
    reviewerPacketSourceRef: evaluationArtifactRefSchema,
    policySourceRef: evaluationArtifactRefSchema,
  })
  .strict()

export const reviewBatchRegistrationResultSchema = z
  .object({
    batchId: uuidSchema,
    status: z.enum(['open', 'finalized', 'blocked']),
    revision: z.number().int().positive(),
  })
  .strict()

export const reviewMaterializeInputSchema = z
  .object({ limit: z.coerce.number().int().min(1).max(100).default(25) })
  .strict()

export const reviewMaterializeResultSchema = z
  .object({
    discoveredCount: z.number().int().nonnegative().max(100),
    registeredCount: z.number().int().nonnegative().max(100),
    alreadyPresentCount: z.number().int().nonnegative().max(100),
    failedCount: z.number().int().nonnegative().max(100),
    failures: z
      .array(
        z
          .object({
            sourceRef: evaluationArtifactRefSchema,
            code: z.string().trim().min(1).max(120),
            message: z.string().trim().min(1).max(1_000),
          })
          .strict()
      )
      .max(100),
    limitations: z.array(descriptionSchema).max(20),
  })
  .strict()
  .superRefine((result, context) => {
    if (
      result.discoveredCount !==
      result.registeredCount + result.alreadyPresentCount + result.failedCount
    ) {
      context.addIssue({ code: 'custom', message: 'Materialization counts do not reconcile.' })
    }
  })

export const reviewerKeyEnrollmentInputSchema = z
  .object({
    reviewerUserId: uuidSchema,
    rotateExisting: z.boolean().default(false),
    reason: z.string().trim().min(1).max(2_000).optional(),
  })
  .strict()

export const reviewerKeyRevocationInputSchema = z
  .object({ reason: z.string().trim().min(1).max(2_000) })
  .strict()

export const reviewerKeyMetadataSchema = z
  .object({
    id: uuidSchema,
    reviewerUserId: uuidSchema,
    keyId: z.string().trim().min(1).max(200),
    keyVersion: z.number().int().positive(),
    algorithm: z.literal('ed25519'),
    publicKeyFingerprint: hashSchema,
    createdAt: z.string().datetime(),
    revokedAt: z.string().datetime().nullable(),
    revocationReason: z.string().trim().min(1).max(2_000).nullable(),
  })
  .strict()

export const reviewCenterNextActionSchema = z
  .object({
    kind: z.enum(['inspect_quality', 'monitor_evaluations', 'review_limitations']),
    label: labelSchema,
    description: descriptionSchema,
  })
  .strict()

export const humanReadableQualitySummarySchema = z
  .object({
    capabilityLabel: labelSchema,
    status: z.enum(['pass', 'fail', 'partial', 'blocked']),
    statusLabel: labelSchema,
    summary: descriptionSchema,
    source: z
      .object({
        kind: z.literal('tool_broker_evaluation'),
        label: z.literal('Tool Broker quality evaluation'),
      })
      .strict(),
    dates: z
      .object({
        assessedAt: z.string().datetime().nullable(),
        latestEvaluationAt: z.string().datetime().nullable(),
      })
      .strict(),
    coverage: z
      .object({
        status: z.enum(['complete', 'partial', 'missing']),
        sampleCount: z.number().int().nonnegative(),
        evaluationCount: z.number().int().nonnegative(),
        evidenceArtifactCount: z.number().int().nonnegative(),
      })
      .strict(),
    rollout: z
      .object({
        status: z.enum(['available', 'evaluation_only', 'unavailable', 'not_configured']),
        label: labelSchema,
        emergencyDisabled: z.boolean(),
      })
      .strict(),
    limitations: z.array(descriptionSchema).max(50),
    nextActions: z.array(reviewCenterNextActionSchema).max(10),
    technical: z
      .object({
        capabilityId: z.string().trim().min(1).max(200),
        capabilityVersion: z.string().trim().min(1).max(100),
      })
      .strict(),
  })
  .strict()

export const reviewCenterOverviewSchema = z
  .object({
    schema: z.literal(REVIEW_CENTER_OVERVIEW_SCHEMA),
    generatedAt: z.string().datetime(),
    status: z.enum(['ready', 'attention_required', 'blocked']),
    statusLabel: labelSchema,
    counts: z
      .object({
        reviewBatches: z.number().int().nonnegative(),
        reviewItemsAwaitingDecision: z.number().int().nonnegative(),
        qualitySummaries: z.number().int().nonnegative(),
        qualityPassing: z.number().int().nonnegative(),
        qualityNeedingAttention: z.number().int().nonnegative(),
        qualityBlocked: z.number().int().nonnegative(),
        activeEvaluations: z.number().int().nonnegative(),
        evaluationArtifacts: z.number().int().nonnegative(),
        capabilitiesAvailable: z.number().int().nonnegative(),
        capabilitiesEmergencyDisabled: z.number().int().nonnegative(),
      })
      .strict(),
    qualitySummaries: z.array(humanReadableQualitySummarySchema).max(500),
    limitations: z.array(descriptionSchema).max(50),
    nextActions: z.array(reviewCenterNextActionSchema).min(1).max(20),
  })
  .strict()

export type ReviewCenterNextAction = z.infer<typeof reviewCenterNextActionSchema>
export type HumanReadableQualitySummary = z.infer<typeof humanReadableQualitySummarySchema>
export type ReviewCenterOverview = z.infer<typeof reviewCenterOverviewSchema>
export type ReviewHumanDecision = z.infer<typeof reviewHumanDecisionSchema>
export type ReviewQueueQuery = z.infer<typeof reviewQueueQuerySchema>
export type ReviewQueueItemSummary = z.infer<typeof reviewQueueItemSummarySchema>
export type ReviewQueueResponse = z.infer<typeof reviewQueueResponseSchema>
export type ReviewItemPresentation = z.infer<typeof reviewItemPresentationSchema>
export type ReviewDraftInput = z.infer<typeof reviewDraftInputSchema>
export type ReviewDraftResult = z.infer<typeof reviewDraftResultSchema>
export type ReviewFinalizeInput = z.infer<typeof reviewFinalizeInputSchema>
export type ReviewFinalizeResult = z.infer<typeof reviewFinalizeResultSchema>
export type ReviewBulkPreviewInput = z.infer<typeof reviewBulkPreviewInputSchema>
export type ReviewBulkPreview = z.infer<typeof reviewBulkPreviewSchema>
export type ReviewBulkConfirmInput = z.infer<typeof reviewBulkConfirmInputSchema>
export type ReviewBulkConfirmResult = z.infer<typeof reviewBulkConfirmResultSchema>
export type ReviewBatchRegistrationInput = z.infer<typeof reviewBatchRegistrationInputSchema>
export type ReviewBatchRegistrationResult = z.infer<typeof reviewBatchRegistrationResultSchema>
export type ReviewMaterializeInput = z.infer<typeof reviewMaterializeInputSchema>
export type ReviewMaterializeResult = z.infer<typeof reviewMaterializeResultSchema>
export type ReviewerKeyMetadata = z.infer<typeof reviewerKeyMetadataSchema>
