import { z } from 'zod'

import { representativeObservationFormRefSchema } from './RepresentativeObservationForms'

export const EVALUATION_REVIEW_MATERIALIZATION_SCHEMA =
  'sara.review-center.evaluation-materialization.v1' as const
export const EVALUATION_REVIEW_MAX_ITEMS_PER_BATCH = 250
export const EVALUATION_REVIEW_MAX_BATCHES = 80

const boundedString = (maximum: number) => z.string().trim().min(1).max(maximum)
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/)
const scopeIdSchema = z.string().uuid()

export const humanReviewDispositionSchema = z.enum([
  'correct_as_shown',
  'correct_with_changes',
  'incorrect',
  'cannot_determine',
  'exclude_by_policy',
])

export type HumanReviewDisposition = z.infer<typeof humanReviewDispositionSchema>

export const evaluationReviewCoverageSchema = z
  .object({
    state: z.enum(['complete', 'partial', 'missing']),
    expectedItemCount: z.number().int().min(0).max(20_000).nullable(),
    limitations: z.array(boundedString(1_000)).max(50),
  })
  .strict()
  .superRefine((coverage, context) => {
    if (coverage.state !== 'complete' && coverage.limitations.length === 0) {
      context.addIssue({
        code: 'custom',
        path: ['limitations'],
        message: 'Incomplete coverage requires an explicit limitation.',
      })
    }
  })

export type EvaluationReviewCoverage = z.infer<typeof evaluationReviewCoverageSchema>

export const immutableEvaluationArtifactEnvelopeSchema = z
  .object({
    tenantId: scopeIdSchema,
    workspaceId: scopeIdSchema,
    artifactId: boundedString(300),
    artifactSchema: boundedString(200),
    artifactHash: hashSchema,
    capturedAt: z.string().datetime({ offset: true }),
    payload: z.unknown(),
  })
  .strict()

export type ImmutableEvaluationArtifactEnvelope = z.infer<
  typeof immutableEvaluationArtifactEnvelopeSchema
>

const humanReviewPresentationSchema = z
  .object({
    title: boundedString(240),
    sourceLabel: boundedString(240),
    question: boundedString(1_000),
    whyReviewNeeded: boundedString(1_000),
    risk: z.enum(['attention_required', 'unspecified']),
    redactedContext: z.unknown().nullable(),
    warnings: z.array(boundedString(1_000)).max(20),
    limitations: z.array(boundedString(1_000)).max(50),
    permittedDispositions: z.array(humanReviewDispositionSchema).min(1).max(5),
    blockedDispositions: z
      .array(
        z
          .object({
            disposition: humanReviewDispositionSchema,
            reason: z.enum(['reviewer_observation_form_required']),
            requiredFormSchema: boundedString(200),
          })
          .strict()
      )
      .max(5),
  })
  .strict()
  .superRefine((presentation, context) => {
    const permitted = presentation.permittedDispositions
    const blocked = presentation.blockedDispositions.map((item) => item.disposition)
    if (
      new Set(permitted).size !== permitted.length ||
      new Set(blocked).size !== blocked.length ||
      permitted.some((disposition) => blocked.includes(disposition)) ||
      new Set([...permitted, ...blocked]).size !== 5
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Every human disposition must be permitted or explicitly blocked exactly once.',
      })
    }
    if (
      presentation.redactedContext !== null &&
      Buffer.byteLength(JSON.stringify(presentation.redactedContext), 'utf8') > 32 * 1024
    ) {
      context.addIssue({
        code: 'custom',
        path: ['redactedContext'],
        message: 'Review context exceeds the 32 KiB presentation boundary.',
      })
    }
  })

const technicalMetadataValueSchema = z.union([
  boundedString(500),
  z.number().finite(),
  z.boolean(),
  z.null(),
])

const technicalMetadataSchema = z
  .record(boundedString(100), technicalMetadataValueSchema)
  .superRefine((metadata, context) => {
    if (Object.keys(metadata).length > 30) {
      context.addIssue({ code: 'custom', message: 'Technical metadata exceeds 30 fields.' })
    }
  })

export const evaluationReviewItemInputSchema = z
  .object({
    itemId: hashSchema,
    sourceItemRef: boundedString(500),
    sourceItemHash: hashSchema,
    revisionHash: hashSchema,
    reviewType: z.enum([
      'atomic_unit_observation',
      'identity_observation',
      'memory_observation',
      'tool_broker_ambiguous_diff',
    ]),
    human: humanReviewPresentationSchema,
    technical: z
      .object({
        sourceSchema: boundedString(200),
        sourceArtifactId: boundedString(300),
        sourceArtifactHash: hashSchema,
        immutableArtifactRef: boundedString(500),
        immutableArtifactHash: hashSchema,
        metadata: technicalMetadataSchema,
      })
      .strict(),
  })
  .strict()

export type EvaluationReviewItemInput = z.infer<typeof evaluationReviewItemInputSchema>

export const evaluationReviewBatchInputSchema = z
  .object({
    batchId: hashSchema,
    batchIndex: z
      .number()
      .int()
      .min(0)
      .max(EVALUATION_REVIEW_MAX_BATCHES - 1),
    title: boundedString(240),
    sourceLabel: boundedString(240),
    revisionHash: hashSchema,
    itemCount: z.number().int().min(1).max(EVALUATION_REVIEW_MAX_ITEMS_PER_BATCH),
    items: z
      .array(evaluationReviewItemInputSchema)
      .min(1)
      .max(EVALUATION_REVIEW_MAX_ITEMS_PER_BATCH),
  })
  .strict()
  .superRefine((batch, context) => {
    if (batch.itemCount !== batch.items.length) {
      context.addIssue({ code: 'custom', message: 'Batch item count is stale.' })
    }
    if (new Set(batch.items.map((item) => item.itemId)).size !== batch.items.length) {
      context.addIssue({ code: 'custom', message: 'Batch contains duplicate review items.' })
    }
  })

export type EvaluationReviewBatchInput = z.infer<typeof evaluationReviewBatchInputSchema>

export const evaluationReviewMaterializationContentSchema = z
  .object({
    schema: z.literal(EVALUATION_REVIEW_MATERIALIZATION_SCHEMA),
    tenantId: scopeIdSchema,
    workspaceId: scopeIdSchema,
    idempotencyKey: boundedString(300),
    source: z
      .object({
        kind: z.enum(['representative_blind_packet_v2', 'tool_broker_m13_ambiguous_diffs']),
        schema: boundedString(200),
        artifactId: boundedString(300),
        artifactHash: hashSchema,
        capturedAt: z.string().datetime({ offset: true }),
      })
      .strict(),
    state: z.enum(['ready', 'no_data', 'insufficient_coverage']),
    statusLabel: boundedString(240),
    coverage: z
      .object({
        declaredState: z.enum(['complete', 'partial', 'missing']),
        expectedItemCount: z.number().int().min(0).max(20_000).nullable(),
        observedItemCount: z.number().int().min(0).max(20_000),
        limitations: z.array(boundedString(1_000)).max(50),
      })
      .strict(),
    progress: z
      .object({
        phase: z.enum(['awaiting_review', 'no_data', 'insufficient_coverage']),
        completedItemCount: z.number().int().min(0).max(20_000),
        totalItemCount: z.number().int().min(0).max(20_000),
        remainingItemCount: z.number().int().min(0).max(20_000),
      })
      .strict(),
    batches: z.array(evaluationReviewBatchInputSchema).max(EVALUATION_REVIEW_MAX_BATCHES),
  })
  .strict()
  .superRefine((materialization, context) => {
    const observed = materialization.batches.reduce((count, batch) => count + batch.itemCount, 0)
    if (observed !== materialization.coverage.observedItemCount) {
      context.addIssue({ code: 'custom', message: 'Materialized coverage count is stale.' })
    }
    if (materialization.state === 'no_data' && observed !== 0) {
      context.addIssue({
        code: 'custom',
        message: 'No-data materialization contains review items.',
      })
    }
    if (materialization.state === 'ready' && observed === 0) {
      context.addIssue({ code: 'custom', message: 'Ready materialization has no review items.' })
    }
    if (
      materialization.progress.totalItemCount !== observed ||
      materialization.progress.remainingItemCount !== observed ||
      materialization.progress.completedItemCount !== 0
    ) {
      context.addIssue({ code: 'custom', message: 'Initial semantic progress is inconsistent.' })
    }
  })

export type EvaluationReviewMaterializationContent = z.infer<
  typeof evaluationReviewMaterializationContentSchema
>

export const evaluationReviewMaterializationSchema = evaluationReviewMaterializationContentSchema
  .extend({ materializationHash: hashSchema })
  .strict()

export type EvaluationReviewMaterialization = z.infer<typeof evaluationReviewMaterializationSchema>

export const finalizedHumanReviewDecisionSchema = z
  .object({
    sourceItemRef: boundedString(500),
    revisionHash: hashSchema,
    disposition: humanReviewDispositionSchema,
    reasonCode: boundedString(100),
    finalizedAt: z.string().datetime({ offset: true }),
    observationFormRef: representativeObservationFormRefSchema.optional(),
  })
  .strict()
  .superRefine((decision, context) => {
    if (
      !['correct_as_shown', 'correct_with_changes'].includes(decision.disposition) &&
      Object.prototype.hasOwnProperty.call(decision, 'observationFormRef')
    ) {
      context.addIssue({
        code: 'custom',
        path: ['observationFormRef'],
        message: 'An excluded decision cannot carry an observation form reference.',
      })
    }
  })

export type FinalizedHumanReviewDecision = z.infer<typeof finalizedHumanReviewDecisionSchema>

export type EvaluationReviewProgressPhase =
  | 'validating_source'
  | 'materializing_items'
  | 'persisting'
  | 'ready'
  | 'no_data'
  | 'insufficient_coverage'
  | 'cancelled'
  | 'stale'

export interface EvaluationReviewProgressUpdate {
  readonly phase: EvaluationReviewProgressPhase
  readonly terminal: boolean
  readonly completedItemCount: number
  readonly totalItemCount: number
}
