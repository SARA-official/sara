import { z } from 'zod'

export const AU3_REVIEW_OBSERVATION_FORM_SCHEMA =
  'sara.review-center.au3-observation-form.v1' as const
export const M11_IDENTITY_REVIEW_OBSERVATION_FORM_SCHEMA =
  'sara.review-center.m11-identity-observation-form.v1' as const
export const M11_MEMORY_REVIEW_OBSERVATION_FORM_SCHEMA =
  'sara.review-center.m11-memory-observation-form.v1' as const

const boundedString = (maximum: number) => z.string().trim().min(1).max(maximum)
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/)

const immutableMeasurementEvidenceSchema = z
  .object({
    artifactRef: boundedString(500),
    artifactHash: hashSchema,
    artifactSchema: boundedString(200),
  })
  .strict()

const formCommon = {
  formId: z.string().uuid(),
  formRevision: z.number().int().min(1),
  sourceItemRef: hashSchema,
  reviewerPacketHash: hashSchema,
  notes: z.string().trim().max(4_000).nullable(),
  measurementEvidence: immutableMeasurementEvidenceSchema,
}

const nullableJudgmentSchema = z.boolean().nullable()

export const au3ReviewObservationFormSchema = z
  .object({
    schema: z.literal(AU3_REVIEW_OBSERVATION_FORM_SCHEMA),
    lane: z.literal('au3'),
    ...formCommon,
    quality: z
      .object({
        observedDisposition: z.enum([
          'activated',
          'abstained',
          'rejected',
          'needs_review',
          'missing',
        ]),
        candidateProduced: z.boolean(),
        candidateCorrect: nullableJudgmentSchema,
        typedValueExact: nullableJudgmentSchema,
        schemaValid: nullableJudgmentSchema,
        subjectScopeCorrect: nullableJudgmentSchema,
        evidenceValid: nullableJudgmentSchema,
        evidencePrecise: nullableJudgmentSchema,
        contradictionDetected: nullableJudgmentSchema,
        contradictionPreserved: nullableJudgmentSchema,
        correctionOrRejectionCorrect: nullableJudgmentSchema,
      })
      .strict(),
    limitations: z.array(boundedString(1_000)).max(20),
  })
  .strict()

export const m11IdentityReviewObservationFormSchema = z
  .object({
    schema: z.literal(M11_IDENTITY_REVIEW_OBSERVATION_FORM_SCHEMA),
    lane: z.literal('m11_identity'),
    ...formCommon,
    sourceClass: boundedString(100),
    expectedSame: z.boolean(),
    reviewedDisposition: z.enum(['auto_accept', 'review', 'reject']),
    expectedClusterSelectionRef: boundedString(500),
    reviewedClusterSelectionRef: boundedString(500).nullable(),
    expectedClusterHash: hashSchema,
    reviewedClusterHash: hashSchema.nullable(),
    duplicateCreated: z.boolean(),
    limitations: z.array(boundedString(1_000)).max(20),
  })
  .strict()

export const m11MemoryReviewObservationFormSchema = z
  .object({
    schema: z.literal(M11_MEMORY_REVIEW_OBSERVATION_FORM_SCHEMA),
    lane: z.literal('m11_memory'),
    ...formCommon,
    sourceClass: boundedString(100),
    expectedPromotable: z.boolean(),
    promoted: z.boolean(),
    contradictedAtPromotion: z.boolean(),
    staleMemoryHit: z.boolean(),
    reuseEligible: z.boolean(),
    reused: z.boolean(),
    reuseWon: z.boolean(),
    limitations: z.array(boundedString(1_000)).max(20),
  })
  .strict()
  .superRefine((form, context) => {
    if (form.reuseWon && (!form.reuseEligible || !form.reused)) {
      context.addIssue({
        code: 'custom',
        path: ['reuseWon'],
        message: 'A reuse win requires eligible reused memory.',
      })
    }
  })

export const representativeObservationFormSchema = z.discriminatedUnion('lane', [
  au3ReviewObservationFormSchema,
  m11IdentityReviewObservationFormSchema,
  m11MemoryReviewObservationFormSchema,
])

export type Au3ReviewObservationForm = z.infer<typeof au3ReviewObservationFormSchema>
export type M11IdentityReviewObservationForm = z.infer<
  typeof m11IdentityReviewObservationFormSchema
>
export type M11MemoryReviewObservationForm = z.infer<typeof m11MemoryReviewObservationFormSchema>
export type RepresentativeObservationForm = z.infer<typeof representativeObservationFormSchema>

export const representativeObservationFormRefSchema = z
  .object({
    formId: z.string().uuid(),
    formRevision: z.number().int().min(1),
    formHash: hashSchema,
    observationHash: hashSchema,
    formSchema: z.enum([
      AU3_REVIEW_OBSERVATION_FORM_SCHEMA,
      M11_IDENTITY_REVIEW_OBSERVATION_FORM_SCHEMA,
      M11_MEMORY_REVIEW_OBSERVATION_FORM_SCHEMA,
    ]),
    lane: z.enum(['au3', 'm11_identity', 'm11_memory']),
    sourceItemRef: hashSchema,
    reviewerPacketHash: hashSchema,
  })
  .strict()
  .superRefine((reference, context) => {
    const schemaLane =
      reference.formSchema === AU3_REVIEW_OBSERVATION_FORM_SCHEMA
        ? 'au3'
        : reference.formSchema === M11_IDENTITY_REVIEW_OBSERVATION_FORM_SCHEMA
          ? 'm11_identity'
          : 'm11_memory'
    if (reference.lane !== schemaLane) {
      context.addIssue({ code: 'custom', message: 'Observation form schema and lane differ.' })
    }
  })

export type RepresentativeObservationFormRef = z.infer<
  typeof representativeObservationFormRefSchema
>

export const REPRESENTATIVE_V2_STRING_ONLY_FINALIZABLE_DISPOSITIONS = [
  'incorrect',
  'cannot_determine',
  'exclude_by_policy',
] as const

export const REPRESENTATIVE_V2_FORM_REQUIRED_DISPOSITIONS = [
  'correct_as_shown',
  'correct_with_changes',
] as const

export interface RepresentativeV2FinalizationAvailability {
  readonly lane: 'au3' | 'm11_identity' | 'm11_memory'
  readonly stringOnlyFinalizableDispositions: readonly (
    | 'incorrect'
    | 'cannot_determine'
    | 'exclude_by_policy'
  )[]
  readonly formRequiredDispositions: readonly ('correct_as_shown' | 'correct_with_changes')[]
  readonly requiredFormSchema:
    | typeof AU3_REVIEW_OBSERVATION_FORM_SCHEMA
    | typeof M11_IDENTITY_REVIEW_OBSERVATION_FORM_SCHEMA
    | typeof M11_MEMORY_REVIEW_OBSERVATION_FORM_SCHEMA
  readonly actionableIncludedDecisions: false
}

export function representativeV2FinalizationAvailability(
  lane: RepresentativeV2FinalizationAvailability['lane']
): RepresentativeV2FinalizationAvailability {
  return {
    lane,
    stringOnlyFinalizableDispositions: [...REPRESENTATIVE_V2_STRING_ONLY_FINALIZABLE_DISPOSITIONS],
    formRequiredDispositions: [...REPRESENTATIVE_V2_FORM_REQUIRED_DISPOSITIONS],
    requiredFormSchema:
      lane === 'au3'
        ? AU3_REVIEW_OBSERVATION_FORM_SCHEMA
        : lane === 'm11_identity'
          ? M11_IDENTITY_REVIEW_OBSERVATION_FORM_SCHEMA
          : M11_MEMORY_REVIEW_OBSERVATION_FORM_SCHEMA,
    actionableIncludedDecisions: false,
  }
}
