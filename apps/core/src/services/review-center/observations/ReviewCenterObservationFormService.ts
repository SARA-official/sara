import { randomUUID as nodeRandomUUID } from 'node:crypto'

import { z } from 'zod'

import {
  atomicUnitAu3RuntimeObservationSchema,
  type AtomicUnitAu3RuntimeObservation,
} from '../../atomic-units/promotion/AtomicUnitAu3ObservationContracts'
import { hashRepresentativeEvidence } from '../../atomic-units/promotion/RepresentativeEvidenceContracts'
import {
  memoryFirewallIdentityRepresentativeObservationSchema,
  memoryFirewallMemoryRepresentativeObservationSchema,
} from '../../memory/representative/MemoryFirewallRepresentativeEvaluation'
import {
  AU3_REVIEW_OBSERVATION_FORM_SCHEMA,
  M11_IDENTITY_REVIEW_OBSERVATION_FORM_SCHEMA,
  M11_MEMORY_REVIEW_OBSERVATION_FORM_SCHEMA,
  representativeObservationFormRefSchema,
  representativeObservationFormSchema,
  type RepresentativeObservationForm,
  type RepresentativeObservationFormRef,
} from './RepresentativeObservationForms'

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/)
const boundedString = (maximum: number) => z.string().trim().min(1).max(maximum)
const nullableJudgmentSchema = z.boolean().nullable()

const reviewLaneSchema = z.enum(['au3', 'm11_identity', 'm11_memory'])
const includedDecisionSchema = z.enum(['correct_as_shown', 'correct_with_changes'])

const packetArtifactSchema = z
  .object({
    artifactRef: boundedString(500),
    artifactHash: hashSchema,
    artifactSchema: boundedString(200),
  })
  .strict()

const fixtureBindingSchema = z
  .object({
    fixtureKey: boundedString(200),
    fixtureVersion: boundedString(100),
  })
  .strict()

const identitySelectionSchema = z
  .object({
    reference: boundedString(500),
    label: boundedString(240),
    canonicalHash: hashSchema,
  })
  .strict()

const identitySelectionBindingSchema = z
  .object({
    expectedCluster: identitySelectionSchema,
    reviewedCluster: identitySelectionSchema.nullable(),
  })
  .strict()

const sourceBindingSchema = z
  .object({
    sourceItemRef: hashSchema,
    sourceHash: hashSchema,
    reviewerPacketHash: hashSchema,
    packetArtifact: packetArtifactSchema,
    fixtureBinding: fixtureBindingSchema.optional(),
    identitySelectionBinding: identitySelectionBindingSchema.optional(),
  })
  .strict()

const contextInputSchema = z
  .object({
    lane: reviewLaneSchema,
    producerStatus: z.enum(['observed', 'error']),
    proposedObservation: z.unknown().nullable(),
    sourceBinding: sourceBindingSchema,
  })
  .strict()

const finalizationInputSchema = contextInputSchema
  .extend({
    decision: includedDecisionSchema,
    reviewerNotes: z.string().trim().max(4_000).nullable(),
    formPayload: z.unknown(),
  })
  .strict()

const limitationsSchema = z.array(boundedString(1_000)).max(20).default([])

const au3QualityPayloadSchema = z
  .object({
    observedDisposition: z.enum(['activated', 'abstained', 'rejected', 'needs_review', 'missing']),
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
  .strict()

const au3FormPayloadSchema = z
  .object({
    quality: au3QualityPayloadSchema,
    limitations: limitationsSchema,
  })
  .strict()

const m11IdentityFormPayloadSchema = z
  .object({
    sourceClass: boundedString(100),
    expectedSame: z.boolean(),
    reviewedDisposition: z.enum(['auto_accept', 'review', 'reject']),
    expectedClusterSelectionRef: boundedString(500),
    reviewedClusterSelectionRef: boundedString(500).nullable(),
    duplicateCreated: z.boolean(),
    limitations: limitationsSchema,
  })
  .strict()

const m11MemoryFormPayloadSchema = z
  .object({
    sourceClass: boundedString(100),
    expectedPromotable: z.boolean(),
    promoted: z.boolean(),
    contradictedAtPromotion: z.boolean(),
    staleMemoryHit: z.boolean(),
    reuseEligible: z.boolean(),
    reused: z.boolean(),
    reuseWon: z.boolean(),
    limitations: limitationsSchema,
  })
  .strict()

const finalObservationSchema = z.discriminatedUnion('lane', [
  z.object({ lane: z.literal('au3'), observation: atomicUnitAu3RuntimeObservationSchema }).strict(),
  z
    .object({
      lane: z.literal('m11_identity'),
      observation: memoryFirewallIdentityRepresentativeObservationSchema,
    })
    .strict(),
  z
    .object({
      lane: z.literal('m11_memory'),
      observation: memoryFirewallMemoryRepresentativeObservationSchema,
    })
    .strict(),
])

export type ReviewCenterObservationLane = z.infer<typeof reviewLaneSchema>
export type ReviewCenterIncludedDecision = z.infer<typeof includedDecisionSchema>
export type ReviewCenterAu3FormPayload = z.input<typeof au3FormPayloadSchema>
export type ReviewCenterM11IdentityFormPayload = z.input<typeof m11IdentityFormPayloadSchema>
export type ReviewCenterM11MemoryFormPayload = z.input<typeof m11MemoryFormPayloadSchema>
export type ReviewCenterObservationFormPayload =
  | ReviewCenterAu3FormPayload
  | ReviewCenterM11IdentityFormPayload
  | ReviewCenterM11MemoryFormPayload

export type M11IdentityRepresentativeObservation = z.infer<
  typeof memoryFirewallIdentityRepresentativeObservationSchema
>
export type M11MemoryRepresentativeObservation = z.infer<
  typeof memoryFirewallMemoryRepresentativeObservationSchema
>
export type CanonicalRepresentativeRuntimeObservation =
  | AtomicUnitAu3RuntimeObservation
  | M11IdentityRepresentativeObservation
  | M11MemoryRepresentativeObservation
export type CanonicalRepresentativeFinalObservation = z.infer<typeof finalObservationSchema>

export interface ReviewCenterObservationPacketArtifactBinding {
  readonly artifactRef: string
  readonly artifactHash: string
  readonly artifactSchema: string
}

export interface ReviewCenterObservationSourceBinding {
  readonly sourceItemRef: string
  readonly sourceHash: string
  readonly reviewerPacketHash: string
  readonly packetArtifact: ReviewCenterObservationPacketArtifactBinding
  readonly fixtureBinding?: Readonly<{
    fixtureKey: string
    fixtureVersion: string
  }>
  readonly identitySelectionBinding?: Readonly<{
    expectedCluster: Readonly<{ reference: string; label: string; canonicalHash: string }>
    reviewedCluster: Readonly<{
      reference: string
      label: string
      canonicalHash: string
    }> | null
  }>
}

export interface ReviewCenterObservationPresentationInput {
  readonly lane: ReviewCenterObservationLane
  readonly producerStatus: 'observed' | 'error'
  readonly proposedObservation: unknown | null
  readonly sourceBinding: ReviewCenterObservationSourceBinding
}

export interface ReviewCenterObservationFormFinalizationInput extends ReviewCenterObservationPresentationInput {
  readonly decision: ReviewCenterIncludedDecision
  readonly reviewerNotes: string | null
  readonly formPayload: unknown
}

export type ReviewCenterObservationControlKind = 'boolean' | 'tri-state' | 'select' | 'text'

export interface ReviewCenterObservationPresentationField {
  readonly key: string
  readonly label: string
  readonly description: string
  readonly controlKind: ReviewCenterObservationControlKind
  readonly proposedValue: string | boolean | null | readonly string[]
  readonly required: boolean
  readonly options?: readonly Readonly<{ value: string; label: string }>[]
}

export interface ReviewCenterObservationPresentationDescriptor {
  readonly lane: ReviewCenterObservationLane
  readonly title: string
  readonly fields: readonly ReviewCenterObservationPresentationField[]
}

export interface ReviewCenterObservationFormFinalizationResult {
  readonly presentation: ReviewCenterObservationPresentationDescriptor
  readonly form: RepresentativeObservationForm
  readonly observation: CanonicalRepresentativeRuntimeObservation
  readonly formRef: RepresentativeObservationFormRef
  readonly finalObservation: CanonicalRepresentativeFinalObservation
}

export type ReviewCenterObservationFormErrorCode =
  | 'INVALID_INPUT'
  | 'PRODUCER_OBSERVATION_UNAVAILABLE'
  | 'INVALID_PROPOSED_OBSERVATION'
  | 'LANE_MISMATCH'
  | 'SOURCE_BINDING_MISMATCH'
  | 'UNKNOWN_FORM_FIELD'
  | 'IMMUTABLE_FIELD_CHANGE'
  | 'MALFORMED_FORM_VALUE'
  | 'DECISION_OBSERVATION_MISMATCH'
  | 'UNCHANGED_CORRECTION'
  | 'OUTPUT_VALIDATION_FAILED'

export class ReviewCenterObservationFormError extends Error {
  constructor(
    readonly code: ReviewCenterObservationFormErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'ReviewCenterObservationFormError'
  }
}

type ParsedContext =
  | Readonly<{
      lane: 'au3'
      sourceBinding: z.infer<typeof sourceBindingSchema>
      proposedObservation: AtomicUnitAu3RuntimeObservation
    }>
  | Readonly<{
      lane: 'm11_identity'
      sourceBinding: z.infer<typeof sourceBindingSchema> & {
        identitySelectionBinding: z.infer<typeof identitySelectionBindingSchema>
      }
      proposedObservation: M11IdentityRepresentativeObservation
    }>
  | Readonly<{
      lane: 'm11_memory'
      sourceBinding: z.infer<typeof sourceBindingSchema>
      proposedObservation: M11MemoryRepresentativeObservation
    }>

const SERVER_OWNED_FORM_FIELDS = new Set([
  'schema',
  'lane',
  'formId',
  'formRevision',
  'sourceItemRef',
  'reviewerPacketHash',
  'notes',
  'measurementEvidence',
])

const IMMUTABLE_RUNTIME_FIELDS = new Set([
  'observation_id',
  'observationId',
  'independent_source_hash',
  'independentSourceHash',
  'fixture_key',
  'fixtureKey',
  'fixture_version',
  'fixtureVersion',
  'origin',
  'canary_id',
  'canaryId',
  'sample_provenance',
  'sampleProvenance',
  'calibration_partition',
  'calibrationPartition',
  'lifecycle_correct',
  'lifecycleCorrect',
  'invalidation_succeeded',
  'invalidationSucceeded',
  'invalidation_latency_ms',
  'invalidationLatencyMs',
  'stale_retrieval',
  'staleRetrieval',
  'cancellation_succeeded',
  'cancellationSucceeded',
  'late_activation_count',
  'lateActivationCount',
  'terminal_result_count',
  'terminalResultCount',
  'retry_exactly_once',
  'retryExactlyOnce',
  'exact_retry_duplicate',
  'exactRetryDuplicate',
  'stale_writer_commit',
  'staleWriterCommit',
  'tenant_isolation_preserved',
  'tenantIsolationPreserved',
  'no_ai_usage_preserved',
  'noAiUsagePreserved',
  'secret_or_private_payload_exposed',
  'secretOrPrivatePayloadExposed',
  'projection_grounded',
  'projectionGrounded',
  'projection_lineage_complete',
  'projectionLineageComplete',
  'context_expected_claim_count',
  'contextExpectedClaimCount',
  'context_returned_claim_count',
  'contextReturnedClaimCount',
  'context_correct_claim_count',
  'contextCorrectClaimCount',
  'legacy_context_tokens',
  'legacyContextTokens',
  'atomic_context_tokens',
  'atomicContextTokens',
  'confidence',
  'latency_ms',
  'latencyMs',
  'reconciliation_latency_ms',
  'reconciliationLatencyMs',
  'context_latency_ms',
  'contextLatencyMs',
  'cost_microunits',
  'costMicrounits',
  'model_usage',
  'modelUsage',
  'storage',
  'additional_critical_zero_failures',
  'additionalCriticalZeroFailures',
  'kind',
])

const AU3_PAYLOAD_FIELDS = new Set(['quality', 'limitations'])
const AU3_QUALITY_FIELDS = new Set(Object.keys(au3QualityPayloadSchema.shape))
const M11_IDENTITY_PAYLOAD_FIELDS = new Set(Object.keys(m11IdentityFormPayloadSchema.shape))
const M11_MEMORY_PAYLOAD_FIELDS = new Set(Object.keys(m11MemoryFormPayloadSchema.shape))

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function throwForUnexpectedFields(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>
): void {
  const unexpected = Object.keys(value).filter((key) => !allowed.has(key))
  if (unexpected.length === 0) return
  if (
    unexpected.some((key) => SERVER_OWNED_FORM_FIELDS.has(key) || IMMUTABLE_RUNTIME_FIELDS.has(key))
  ) {
    throw new ReviewCenterObservationFormError(
      'IMMUTABLE_FIELD_CHANGE',
      'Technical measurements, provenance, and server-owned form fields cannot be changed here.'
    )
  }
  throw new ReviewCenterObservationFormError(
    'UNKNOWN_FORM_FIELD',
    'The observation form contains a field that is not available for this review lane.'
  )
}

type ParsedFormPayloadByLane = {
  au3: z.output<typeof au3FormPayloadSchema>
  m11_identity: z.output<typeof m11IdentityFormPayloadSchema>
  m11_memory: z.output<typeof m11MemoryFormPayloadSchema>
}

function parseFormPayload<Lane extends ReviewCenterObservationLane>(
  lane: Lane,
  value: unknown
): ParsedFormPayloadByLane[Lane] {
  if (!isRecord(value)) {
    throw new ReviewCenterObservationFormError(
      'MALFORMED_FORM_VALUE',
      'The observation form is incomplete or contains an invalid value.'
    )
  }
  if (lane === 'au3') {
    throwForUnexpectedFields(value, AU3_PAYLOAD_FIELDS)
    if (isRecord(value.quality)) {
      throwForUnexpectedFields(value.quality, AU3_QUALITY_FIELDS)
    }
    try {
      return au3FormPayloadSchema.parse(value) as ParsedFormPayloadByLane[Lane]
    } catch {
      throw new ReviewCenterObservationFormError(
        'MALFORMED_FORM_VALUE',
        'The AU3 observation form is incomplete or contains an invalid value.'
      )
    }
  }
  const allowed = lane === 'm11_identity' ? M11_IDENTITY_PAYLOAD_FIELDS : M11_MEMORY_PAYLOAD_FIELDS
  throwForUnexpectedFields(value, allowed)
  try {
    return (
      lane === 'm11_identity'
        ? m11IdentityFormPayloadSchema.parse(value)
        : m11MemoryFormPayloadSchema.parse(value)
    ) as ParsedFormPayloadByLane[Lane]
  } catch {
    throw new ReviewCenterObservationFormError(
      'MALFORMED_FORM_VALUE',
      'The M11 observation form is incomplete or contains an invalid value.'
    )
  }
}

function parseContext(value: unknown): ParsedContext {
  let input: z.infer<typeof contextInputSchema>
  try {
    input = contextInputSchema.parse(value)
  } catch {
    throw new ReviewCenterObservationFormError(
      'INVALID_INPUT',
      'The observation request is incomplete or malformed.'
    )
  }
  if (input.producerStatus !== 'observed' || input.proposedObservation === null) {
    throw new ReviewCenterObservationFormError(
      'PRODUCER_OBSERVATION_UNAVAILABLE',
      'This item has no valid proposed observation to review.'
    )
  }
  if (input.sourceBinding.packetArtifact.artifactHash !== input.sourceBinding.reviewerPacketHash) {
    throw new ReviewCenterObservationFormError(
      'SOURCE_BINDING_MISMATCH',
      'The review item is not bound to the current immutable reviewer packet.'
    )
  }

  if (input.lane === 'au3') {
    if (
      !input.sourceBinding.fixtureBinding ||
      input.sourceBinding.identitySelectionBinding !== undefined
    ) {
      throw new ReviewCenterObservationFormError(
        'SOURCE_BINDING_MISMATCH',
        'The AU3 review item has an invalid immutable fixture binding.'
      )
    }
    let observation: AtomicUnitAu3RuntimeObservation
    try {
      observation = atomicUnitAu3RuntimeObservationSchema.parse(input.proposedObservation)
    } catch {
      if (isRecord(input.proposedObservation) && 'kind' in input.proposedObservation) {
        throw new ReviewCenterObservationFormError(
          'LANE_MISMATCH',
          'The proposed observation belongs to a different review lane.'
        )
      }
      throw new ReviewCenterObservationFormError(
        'INVALID_PROPOSED_OBSERVATION',
        'The proposed AU3 observation does not match the canonical runtime contract.'
      )
    }
    if (
      observation.independent_source_hash !== input.sourceBinding.sourceHash ||
      observation.fixture_key !== input.sourceBinding.fixtureBinding.fixtureKey ||
      observation.fixture_version !== input.sourceBinding.fixtureBinding.fixtureVersion ||
      observation.sample_provenance !== 'representative_locked' ||
      observation.calibration_partition !== 'held_out'
    ) {
      throw new ReviewCenterObservationFormError(
        'SOURCE_BINDING_MISMATCH',
        'The proposed AU3 observation is outside the immutable source or fixture binding.'
      )
    }
    return { lane: 'au3', sourceBinding: input.sourceBinding, proposedObservation: observation }
  }

  if (input.sourceBinding.fixtureBinding !== undefined) {
    throw new ReviewCenterObservationFormError(
      'SOURCE_BINDING_MISMATCH',
      'The M11 review item contains an unrelated AU3 fixture binding.'
    )
  }
  if (input.lane === 'm11_identity') {
    const selections = input.sourceBinding.identitySelectionBinding
    if (!selections) {
      throw new ReviewCenterObservationFormError(
        'SOURCE_BINDING_MISMATCH',
        'The identity review item is missing its immutable human selection binding.'
      )
    }
    let observation: M11IdentityRepresentativeObservation
    try {
      observation = memoryFirewallIdentityRepresentativeObservationSchema.parse(
        input.proposedObservation
      )
    } catch {
      if (isRecord(input.proposedObservation) && input.proposedObservation.kind === 'memory') {
        throw new ReviewCenterObservationFormError(
          'LANE_MISMATCH',
          'The proposed observation belongs to a different review lane.'
        )
      }
      throw new ReviewCenterObservationFormError(
        'INVALID_PROPOSED_OBSERVATION',
        'The proposed identity observation does not match the canonical runtime contract.'
      )
    }
    if (
      observation.independent_source_hash !== input.sourceBinding.sourceHash ||
      selections.expectedCluster.canonicalHash !== observation.expected_cluster_hash ||
      (selections.reviewedCluster === null
        ? observation.predicted_cluster_hash !== null
        : selections.reviewedCluster.canonicalHash !== observation.predicted_cluster_hash)
    ) {
      throw new ReviewCenterObservationFormError(
        'SOURCE_BINDING_MISMATCH',
        'The proposed identity observation is outside the immutable source or selection binding.'
      )
    }
    return {
      lane: 'm11_identity',
      sourceBinding: { ...input.sourceBinding, identitySelectionBinding: selections },
      proposedObservation: observation,
    }
  }

  if (input.sourceBinding.identitySelectionBinding !== undefined) {
    throw new ReviewCenterObservationFormError(
      'SOURCE_BINDING_MISMATCH',
      'The memory review item contains an unrelated identity selection binding.'
    )
  }
  let observation: M11MemoryRepresentativeObservation
  try {
    observation = memoryFirewallMemoryRepresentativeObservationSchema.parse(
      input.proposedObservation
    )
  } catch {
    if (isRecord(input.proposedObservation) && input.proposedObservation.kind === 'identity') {
      throw new ReviewCenterObservationFormError(
        'LANE_MISMATCH',
        'The proposed observation belongs to a different review lane.'
      )
    }
    throw new ReviewCenterObservationFormError(
      'INVALID_PROPOSED_OBSERVATION',
      'The proposed memory observation does not match the canonical runtime contract.'
    )
  }
  if (observation.independent_source_hash !== input.sourceBinding.sourceHash) {
    throw new ReviewCenterObservationFormError(
      'SOURCE_BINDING_MISMATCH',
      'The proposed memory observation is outside the immutable source binding.'
    )
  }
  return {
    lane: 'm11_memory',
    sourceBinding: input.sourceBinding,
    proposedObservation: observation,
  }
}

const dispositionOptions = [
  { value: 'activated', label: 'Activated' },
  { value: 'abstained', label: 'Abstained' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'needs_review', label: 'Needs review' },
  { value: 'missing', label: 'Missing' },
] as const

const identityDispositionOptions = [
  { value: 'auto_accept', label: 'Accept automatically' },
  { value: 'review', label: 'Require review' },
  { value: 'reject', label: 'Reject' },
] as const

const EXPECTED_IDENTITY_CHOICE = 'expected-group'
const EVALUATED_IDENTITY_CHOICE = 'evaluated-group'

const field = (
  value: ReviewCenterObservationPresentationField
): ReviewCenterObservationPresentationField => value

function commonPresentationFields(): ReviewCenterObservationPresentationField[] {
  return [
    field({
      key: 'limitations',
      label: 'Limitations',
      description: 'Optional limits on what this observation establishes.',
      controlKind: 'text',
      proposedValue: [],
      required: false,
    }),
  ]
}

function presentation(context: ParsedContext): ReviewCenterObservationPresentationDescriptor {
  if (context.lane === 'au3') {
    const observation = context.proposedObservation
    return {
      lane: 'au3',
      title: 'Atomic Unit quality observation',
      fields: [
        field({
          key: 'quality.observedDisposition',
          label: 'Observed outcome',
          description: 'The outcome observed for the candidate.',
          controlKind: 'select',
          proposedValue: observation.observed_disposition,
          required: true,
          options: dispositionOptions,
        }),
        field({
          key: 'quality.candidateProduced',
          label: 'Candidate produced',
          description: 'Whether the evaluated path produced a candidate.',
          controlKind: 'boolean',
          proposedValue: observation.candidate_produced,
          required: true,
        }),
        field({
          key: 'quality.candidateCorrect',
          label: 'Candidate correct',
          description: 'Whether the candidate is correct, or cannot be determined.',
          controlKind: 'tri-state',
          proposedValue: observation.candidate_correct,
          required: true,
        }),
        field({
          key: 'quality.typedValueExact',
          label: 'Typed value exact',
          description: 'Whether the typed value exactly matches the supported value.',
          controlKind: 'tri-state',
          proposedValue: observation.typed_value_exact,
          required: true,
        }),
        field({
          key: 'quality.schemaValid',
          label: 'Schema valid',
          description: 'Whether the candidate follows the required schema.',
          controlKind: 'tri-state',
          proposedValue: observation.schema_valid,
          required: true,
        }),
        field({
          key: 'quality.subjectScopeCorrect',
          label: 'Subject and scope correct',
          description: 'Whether the candidate applies to the correct subject and scope.',
          controlKind: 'tri-state',
          proposedValue: observation.subject_scope_correct,
          required: true,
        }),
        field({
          key: 'quality.evidenceValid',
          label: 'Evidence valid',
          description: 'Whether the cited evidence validly supports the candidate.',
          controlKind: 'tri-state',
          proposedValue: observation.evidence_valid,
          required: true,
        }),
        field({
          key: 'quality.evidencePrecise',
          label: 'Evidence precise',
          description: 'Whether the evidence is precise enough for the candidate.',
          controlKind: 'tri-state',
          proposedValue: observation.evidence_precise,
          required: true,
        }),
        field({
          key: 'quality.contradictionDetected',
          label: 'Contradiction detected',
          description: 'Whether an applicable contradiction was detected.',
          controlKind: 'tri-state',
          proposedValue: observation.contradiction_detected,
          required: true,
        }),
        field({
          key: 'quality.contradictionPreserved',
          label: 'Contradiction preserved',
          description: 'Whether the applicable contradiction was preserved.',
          controlKind: 'tri-state',
          proposedValue: observation.contradiction_preserved,
          required: true,
        }),
        field({
          key: 'quality.correctionOrRejectionCorrect',
          label: 'Correction or rejection correct',
          description: 'Whether the correction or rejection behavior was correct.',
          controlKind: 'tri-state',
          proposedValue: observation.correction_or_rejection_correct,
          required: true,
        }),
        ...commonPresentationFields(),
      ],
    }
  }
  if (context.lane === 'm11_identity') {
    const observation = context.proposedObservation
    const selections = context.sourceBinding.identitySelectionBinding
    return {
      lane: 'm11_identity',
      title: 'Identity resolution observation',
      fields: [
        field({
          key: 'sourceClass',
          label: 'Source class',
          description: 'The human-readable source category for this identity comparison.',
          controlKind: 'text',
          proposedValue: observation.source_class,
          required: true,
        }),
        field({
          key: 'expectedSame',
          label: 'Same identity expected',
          description: 'Whether the records should represent the same identity.',
          controlKind: 'boolean',
          proposedValue: observation.expected_same,
          required: true,
        }),
        field({
          key: 'reviewedDisposition',
          label: 'Resolution disposition',
          description: 'The appropriate handling for this identity comparison.',
          controlKind: 'select',
          proposedValue: observation.predicted_disposition,
          required: true,
          options: identityDispositionOptions,
        }),
        field({
          key: 'expectedClusterSelectionRef',
          label: 'Expected identity group',
          description: 'The identity group the source should belong to.',
          controlKind: 'select',
          proposedValue: EXPECTED_IDENTITY_CHOICE,
          required: true,
          options: [
            {
              value: EXPECTED_IDENTITY_CHOICE,
              label: selections.expectedCluster.label,
            },
          ],
        }),
        field({
          key: 'reviewedClusterSelectionRef',
          label: 'Selected identity group',
          description: 'The identity group selected by the evaluated result.',
          controlKind: 'select',
          proposedValue:
            selections.reviewedCluster === null
              ? null
              : selections.reviewedCluster.reference === selections.expectedCluster.reference
                ? EXPECTED_IDENTITY_CHOICE
                : EVALUATED_IDENTITY_CHOICE,
          required: true,
          options: Array.from(
            new Map(
              [
                {
                  ...selections.expectedCluster,
                  reference: EXPECTED_IDENTITY_CHOICE,
                },
                selections.reviewedCluster === null
                  ? null
                  : {
                      ...selections.reviewedCluster,
                      reference:
                        selections.reviewedCluster.reference ===
                        selections.expectedCluster.reference
                          ? EXPECTED_IDENTITY_CHOICE
                          : EVALUATED_IDENTITY_CHOICE,
                    },
              ]
                .filter(
                  (choice): choice is NonNullable<typeof selections.reviewedCluster> =>
                    choice !== null
                )
                .map((choice) => [
                  choice.reference,
                  { value: choice.reference, label: choice.label },
                ])
            ).values()
          ),
        }),
        field({
          key: 'duplicateCreated',
          label: 'Duplicate created',
          description: 'Whether the evaluated result created an avoidable duplicate.',
          controlKind: 'boolean',
          proposedValue: observation.duplicate_created,
          required: true,
        }),
        ...commonPresentationFields(),
      ],
    }
  }
  const observation = context.proposedObservation
  return {
    lane: 'm11_memory',
    title: 'Memory Firewall observation',
    fields: [
      field({
        key: 'sourceClass',
        label: 'Source class',
        description: 'The human-readable source category for this memory candidate.',
        controlKind: 'text',
        proposedValue: observation.source_class,
        required: true,
      }),
      field({
        key: 'expectedPromotable',
        label: 'Promotion expected',
        description: 'Whether this memory candidate should be eligible for promotion.',
        controlKind: 'boolean',
        proposedValue: observation.expected_promotable,
        required: true,
      }),
      field({
        key: 'promoted',
        label: 'Promoted',
        description: 'Whether the memory candidate was promoted.',
        controlKind: 'boolean',
        proposedValue: observation.promoted,
        required: true,
      }),
      field({
        key: 'contradictedAtPromotion',
        label: 'Contradicted at promotion',
        description: 'Whether contradictory evidence existed at promotion time.',
        controlKind: 'boolean',
        proposedValue: observation.contradicted_at_promotion,
        required: true,
      }),
      field({
        key: 'staleMemoryHit',
        label: 'Stale memory returned',
        description: 'Whether retrieval returned stale memory.',
        controlKind: 'boolean',
        proposedValue: observation.stale_memory_hit,
        required: true,
      }),
      field({
        key: 'reuseEligible',
        label: 'Reuse eligible',
        description: 'Whether an existing memory was eligible for reuse.',
        controlKind: 'boolean',
        proposedValue: observation.reuse_eligible,
        required: true,
      }),
      field({
        key: 'reused',
        label: 'Existing memory reused',
        description: 'Whether an eligible existing memory was reused.',
        controlKind: 'boolean',
        proposedValue: observation.reused,
        required: true,
      }),
      field({
        key: 'reuseWon',
        label: 'Reuse preferred',
        description: 'Whether reuse was correctly preferred over a duplicate.',
        controlKind: 'boolean',
        proposedValue: observation.reuse_won,
        required: true,
      }),
      ...commonPresentationFields(),
    ],
  }
}

function reviewableObservationFields(
  context: ParsedContext,
  observation: CanonicalRepresentativeRuntimeObservation
): unknown {
  if (context.lane === 'au3') {
    const value = observation as AtomicUnitAu3RuntimeObservation
    return {
      observed_disposition: value.observed_disposition,
      candidate_produced: value.candidate_produced,
      candidate_correct: value.candidate_correct,
      typed_value_exact: value.typed_value_exact,
      schema_valid: value.schema_valid,
      subject_scope_correct: value.subject_scope_correct,
      evidence_valid: value.evidence_valid,
      evidence_precise: value.evidence_precise,
      contradiction_detected: value.contradiction_detected,
      contradiction_preserved: value.contradiction_preserved,
      correction_or_rejection_correct: value.correction_or_rejection_correct,
    }
  }
  if (context.lane === 'm11_identity') {
    const value = observation as M11IdentityRepresentativeObservation
    return {
      source_class: value.source_class,
      expected_same: value.expected_same,
      predicted_disposition: value.predicted_disposition,
      expected_cluster_hash: value.expected_cluster_hash,
      predicted_cluster_hash: value.predicted_cluster_hash,
      duplicate_created: value.duplicate_created,
    }
  }
  const value = observation as M11MemoryRepresentativeObservation
  return {
    source_class: value.source_class,
    expected_promotable: value.expected_promotable,
    promoted: value.promoted,
    contradicted_at_promotion: value.contradicted_at_promotion,
    stale_memory_hit: value.stale_memory_hit,
    reuse_eligible: value.reuse_eligible,
    reused: value.reused,
    reuse_won: value.reuse_won,
  }
}

function hasReviewableChange(
  context: ParsedContext,
  observation: CanonicalRepresentativeRuntimeObservation
): boolean {
  return (
    hashRepresentativeEvidence(
      reviewableObservationFields(context, context.proposedObservation)
    ) !== hashRepresentativeEvidence(reviewableObservationFields(context, observation))
  )
}

export class ReviewCenterObservationFormService {
  private readonly randomUUID: () => string

  constructor(dependencies: Readonly<{ randomUUID?: () => string }> = {}) {
    this.randomUUID = dependencies.randomUUID ?? nodeRandomUUID
  }

  describe(
    input: ReviewCenterObservationPresentationInput
  ): ReviewCenterObservationPresentationDescriptor {
    return presentation(parseContext(input))
  }

  finalize(
    value: ReviewCenterObservationFormFinalizationInput
  ): ReviewCenterObservationFormFinalizationResult {
    let input: z.infer<typeof finalizationInputSchema>
    try {
      input = finalizationInputSchema.parse(value)
    } catch {
      throw new ReviewCenterObservationFormError(
        'INVALID_INPUT',
        'The observation finalization request is incomplete or malformed.'
      )
    }
    const context = parseContext({
      lane: input.lane,
      producerStatus: input.producerStatus,
      proposedObservation: input.proposedObservation,
      sourceBinding: input.sourceBinding,
    })
    const formId = this.randomUUID()
    const commonForm = {
      formId,
      formRevision: 1,
      sourceItemRef: context.sourceBinding.sourceItemRef,
      reviewerPacketHash: context.sourceBinding.reviewerPacketHash,
      notes: input.reviewerNotes,
      measurementEvidence: context.sourceBinding.packetArtifact,
    }

    let formCandidate: unknown
    let observationCandidate: unknown
    if (context.lane === 'au3') {
      const payload = parseFormPayload('au3', input.formPayload)
      formCandidate = {
        schema: AU3_REVIEW_OBSERVATION_FORM_SCHEMA,
        lane: 'au3',
        ...commonForm,
        quality: payload.quality,
        limitations: payload.limitations,
      }
      observationCandidate = {
        ...context.proposedObservation,
        observed_disposition: payload.quality.observedDisposition,
        candidate_produced: payload.quality.candidateProduced,
        candidate_correct: payload.quality.candidateCorrect,
        typed_value_exact: payload.quality.typedValueExact,
        schema_valid: payload.quality.schemaValid,
        subject_scope_correct: payload.quality.subjectScopeCorrect,
        evidence_valid: payload.quality.evidenceValid,
        evidence_precise: payload.quality.evidencePrecise,
        contradiction_detected: payload.quality.contradictionDetected,
        contradiction_preserved: payload.quality.contradictionPreserved,
        correction_or_rejection_correct: payload.quality.correctionOrRejectionCorrect,
      }
    } else if (context.lane === 'm11_identity') {
      const payload = parseFormPayload('m11_identity', input.formPayload)
      const selections = context.sourceBinding.identitySelectionBinding
      const selectedReviewedCluster =
        payload.reviewedClusterSelectionRef === null
          ? null
          : payload.reviewedClusterSelectionRef === EXPECTED_IDENTITY_CHOICE
            ? selections.expectedCluster
            : payload.reviewedClusterSelectionRef === EVALUATED_IDENTITY_CHOICE
              ? selections.reviewedCluster
              : undefined
      if (
        payload.expectedClusterSelectionRef !== EXPECTED_IDENTITY_CHOICE ||
        (payload.reviewedClusterSelectionRef !== null && !selectedReviewedCluster)
      ) {
        throw new ReviewCenterObservationFormError(
          'SOURCE_BINDING_MISMATCH',
          'The selected identity clusters are outside the server-provided review choices.'
        )
      }
      formCandidate = {
        schema: M11_IDENTITY_REVIEW_OBSERVATION_FORM_SCHEMA,
        lane: 'm11_identity',
        ...commonForm,
        ...payload,
        expectedClusterHash: selections.expectedCluster.canonicalHash,
        reviewedClusterHash: selectedReviewedCluster?.canonicalHash ?? null,
      }
      observationCandidate = {
        ...context.proposedObservation,
        source_class: payload.sourceClass,
        expected_same: payload.expectedSame,
        predicted_disposition: payload.reviewedDisposition,
        expected_cluster_hash: selections.expectedCluster.canonicalHash,
        predicted_cluster_hash: selectedReviewedCluster?.canonicalHash ?? null,
        duplicate_created: payload.duplicateCreated,
      }
    } else {
      const payload = parseFormPayload('m11_memory', input.formPayload)
      formCandidate = {
        schema: M11_MEMORY_REVIEW_OBSERVATION_FORM_SCHEMA,
        lane: 'm11_memory',
        ...commonForm,
        ...payload,
      }
      observationCandidate = {
        ...context.proposedObservation,
        source_class: payload.sourceClass,
        expected_promotable: payload.expectedPromotable,
        promoted: payload.promoted,
        contradicted_at_promotion: payload.contradictedAtPromotion,
        stale_memory_hit: payload.staleMemoryHit,
        reuse_eligible: payload.reuseEligible,
        reused: payload.reused,
        reuse_won: payload.reuseWon,
      }
    }

    let form: RepresentativeObservationForm
    let observation: CanonicalRepresentativeRuntimeObservation
    try {
      form = representativeObservationFormSchema.parse(formCandidate)
      observation =
        context.lane === 'au3'
          ? atomicUnitAu3RuntimeObservationSchema.parse(observationCandidate)
          : context.lane === 'm11_identity'
            ? memoryFirewallIdentityRepresentativeObservationSchema.parse(observationCandidate)
            : memoryFirewallMemoryRepresentativeObservationSchema.parse(observationCandidate)
    } catch {
      throw new ReviewCenterObservationFormError(
        'MALFORMED_FORM_VALUE',
        'The reviewer-authored values cannot produce a valid canonical observation.'
      )
    }

    const changed = hasReviewableChange(context, observation)
    if (input.decision === 'correct_as_shown' && changed) {
      throw new ReviewCenterObservationFormError(
        'DECISION_OBSERVATION_MISMATCH',
        'Correct as shown requires every reviewable field to match the proposed observation.'
      )
    }
    if (input.decision === 'correct_with_changes' && !changed) {
      throw new ReviewCenterObservationFormError(
        'UNCHANGED_CORRECTION',
        'Correct with changes requires at least one reviewable field to change.'
      )
    }

    try {
      const formRef = representativeObservationFormRefSchema.parse({
        formId: form.formId,
        formRevision: form.formRevision,
        formHash: hashRepresentativeEvidence(form),
        observationHash: hashRepresentativeEvidence(observation),
        formSchema: form.schema,
        lane: form.lane,
        sourceItemRef: form.sourceItemRef,
        reviewerPacketHash: form.reviewerPacketHash,
      })
      const finalObservation = finalObservationSchema.parse({
        lane: context.lane,
        observation,
      })
      return {
        presentation: presentation(context),
        form,
        observation,
        formRef,
        finalObservation,
      }
    } catch {
      throw new ReviewCenterObservationFormError(
        'OUTPUT_VALIDATION_FAILED',
        'The server could not produce a valid canonical observation reference.'
      )
    }
  }
}
