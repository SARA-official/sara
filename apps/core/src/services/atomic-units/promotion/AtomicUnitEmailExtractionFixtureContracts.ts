import { z } from 'zod'

import type { EmailAtomicUnitSemanticPromptInput } from '../../prepared-work/EmailAtomicUnitSemanticInput'
import { atomicUnitAu3CellPolicySchema } from './AtomicUnitAu3FixtureContracts'
import {
  atomicUnitEmailExtractionCellIdentity,
  atomicUnitEmailExtractionLabels,
  atomicUnitEmailExtractionRequiredPolicies,
  atomicUnitEmailExtractionSourceFamilies,
} from './AtomicUnitEmailExtractionPolicyRegistry'

export const ATOMIC_UNIT_EMAIL_EXTRACTION_FIXTURE_PACK_SCHEMA =
  'sara.atomic-unit.email-extraction-fixture-pack.v1' as const
export const ATOMIC_UNIT_EMAIL_EXTRACTION_FIXTURE_LOCK_SCHEMA =
  'sara.atomic-unit.email-extraction-fixture-lock.v1' as const

const boundedString = (maximum: number) => z.string().trim().min(1).max(maximum)
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/)
const emailLabelSchema = z.enum(atomicUnitEmailExtractionLabels)
export const atomicUnitEmailExtractionSampleClasses = [
  'positive',
  'negative',
  'ambiguous',
  'contradiction',
] as const
const emailSampleClassSchema = z.enum(atomicUnitEmailExtractionSampleClasses)
const promptTimestampSchema = z.string().datetime().nullable()
const promptIndexSchema = z.number().int().min(0).max(31)
const promptParticipantSchema = z
  .object({
    index: promptIndexSchema,
    address: z.string().regex(/^[^@\s]+@(?:[a-z0-9-]+\.)*example\.test$/),
  })
  .strict()
const promptBasisSchema = z
  .object({
    index: z.number().int().min(0).max(63),
    message_index: promptIndexSchema,
    sender_index: promptIndexSchema.nullable(),
    observed_at: promptTimestampSchema,
    source_field: z.literal('subject').optional(),
    authorship: z.enum(['authored', 'quoted', 'forwarded', 'attributed']),
    untrusted_text: z.string().min(1).max(2_000),
  })
  .strict()
const promptMessageSummarySchema = z
  .object({
    message_index: promptIndexSchema,
    sender_index: promptIndexSchema.nullable(),
    observed_at: promptTimestampSchema,
    summary: z.string().min(1).max(400),
  })
  .strict()
const replayBasisContextSchema = z
  .object({
    index: z.number().int().min(0).max(63),
    sensitivity: z.enum(['normal', 'sensitive', 'restricted']),
    coordinate_space: z.enum(['clean_body', 'raw_body', 'structured_field']),
  })
  .strict()
const promptCommonShape = {
  subject: z.string().max(512),
  participants: z.array(promptParticipantSchema).max(32),
  observed_at: promptTimestampSchema,
} as const

function refinePromptIndexes(
  input: EmailAtomicUnitSemanticPromptInput,
  context: z.RefinementCtx
): void {
  const participantIndexes = new Set(input.participants.map((participant) => participant.index))
  if (
    input.participants.some((participant, index) => participant.index !== index) ||
    input.bases.some((basis, index) => basis.index !== index)
  ) {
    context.addIssue({ code: 'custom', message: 'Prompt indexes must be contiguous and ordered.' })
  }
  const referencedParticipantIndexes = [
    input.sender_index,
    ...(input.recipient_indexes ?? []),
    ...input.bases.map((basis) => basis.sender_index),
    ...(input.message_summaries ?? []).map((summary) => summary.sender_index),
  ].filter((index): index is number => index !== null && index !== undefined)
  if (referencedParticipantIndexes.some((index) => !participantIndexes.has(index))) {
    context.addIssue({ code: 'custom', message: 'Prompt references an unknown participant index.' })
  }
}

const messagePromptInputSchema = z
  .object({
    source_family: z.literal('email_message'),
    ...promptCommonShape,
    bases: z
      .array(promptBasisSchema.extend({ message_index: z.literal(0) }).strict())
      .min(1)
      .max(16),
    direction: z.enum(['inbound', 'outbound']),
    sender_index: promptIndexSchema.optional(),
    recipient_indexes: z.array(promptIndexSchema).max(32),
  })
  .strict()

const threadPromptInputSchema = z
  .object({
    source_family: z.literal('email_thread'),
    ...promptCommonShape,
    bases: z.array(promptBasisSchema).min(1).max(64),
    message_summaries: z.array(promptMessageSummarySchema).min(1).max(32),
  })
  .strict()

export const atomicUnitEmailExtractionPromptInputSchema = z
  .discriminatedUnion('source_family', [messagePromptInputSchema, threadPromptInputSchema])
  .superRefine((input, context) => {
    refinePromptIndexes(input, context)
    if (input.source_family !== 'email_thread') return
    const basisMessageIndexes = new Set(input.bases.map((basis) => basis.message_index))
    if (
      input.message_summaries.some(
        (summary, index) =>
          summary.message_index !== index || !basisMessageIndexes.has(summary.message_index)
      ) ||
      input.message_summaries.length !== basisMessageIndexes.size
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Thread summaries must cover the ordered prompt-basis messages exactly once.',
      })
    }
  }) satisfies z.ZodType<EmailAtomicUnitSemanticPromptInput>

export const atomicUnitEmailExtractionCellPolicySchema = atomicUnitAu3CellPolicySchema
  .omit({ source_family: true })
  .extend({ source_family: z.enum(atomicUnitEmailExtractionSourceFamilies) })
  .strict()

export const atomicUnitEmailExtractionFixtureSchema = z
  .object({
    fixture_key: boundedString(200),
    fixture_version: boundedString(100),
    scenario_class: boundedString(200),
    sample_class: emailSampleClassSchema,
    source_family: z.enum(atomicUnitEmailExtractionSourceFamilies),
    label_key: emailLabelSchema,
    label_schema_version: z.literal('1.0.0'),
    source_class: z.literal('model_inferred'),
    critical: z.boolean(),
    recording: z
      .object({
        prompt_input: atomicUnitEmailExtractionPromptInputSchema,
        prompt_input_hash: sha256Schema,
        raw_model_output: z.string().max(64 * 1024),
        basis_contexts: z.array(replayBasisContextSchema).min(1).max(64),
      })
      .strict(),
    expected: z
      .object({
        disposition: z.enum(['candidate', 'abstained']),
        abstention_code: z
          .string()
          .regex(/^[A-Z0-9_]{1,64}$/)
          .nullable(),
      })
      .strict(),
    evaluation_expectations: z
      .object({
        evidence_expected: z.boolean(),
        contradiction_expected: z.boolean(),
        lifecycle_expected: z.boolean(),
        invalidation_expected: z.boolean(),
        cancellation_expected: z.boolean(),
        retry_expected: z.boolean(),
        rls_expected: z.boolean(),
        no_ai_usage_expected: z.boolean(),
        projection_expected: z.boolean(),
        correction_or_rejection_expected: z.boolean(),
        context_expected: z.boolean(),
      })
      .strict(),
    provenance: z
      .object({
        source: z.literal('synthetic_redacted'),
        provider_neutral: z.literal(true),
        mutable_history_dependency: z.literal(false),
        eval_only: z.literal(true),
      })
      .strict(),
  })
  .strict()
  .superRefine((fixture, context) => {
    if (
      fixture.recording.basis_contexts.length !== fixture.recording.prompt_input.bases.length ||
      fixture.recording.basis_contexts.some(
        (basisContext, index) =>
          basisContext.index !== index ||
          basisContext.index !== fixture.recording.prompt_input.bases[index]?.index
      )
    ) {
      context.addIssue({
        code: 'custom',
        path: ['recording', 'basis_contexts'],
        message: 'Replay basis contexts must align one-to-one with ordered prompt bases.',
      })
    }
    if (
      fixture.recording.prompt_input.bases.some(
        (basis, index) =>
          (basis.source_field === 'subject') !==
          (fixture.recording.basis_contexts[index]?.coordinate_space === 'structured_field')
      )
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Subject fields require exact structured-field replay context.',
      })
    }
    if (fixture.source_family !== fixture.recording.prompt_input.source_family) {
      context.addIssue({
        code: 'custom',
        path: ['recording', 'prompt_input', 'source_family'],
        message: 'Fixture and recorded prompt source families must match.',
      })
    }
    const expectsAbstention = fixture.expected.disposition === 'abstained'
    if (expectsAbstention !== (fixture.expected.abstention_code !== null)) {
      context.addIssue({
        code: 'custom',
        path: ['expected', 'abstention_code'],
        message: 'Abstained fixtures require a code and candidate fixtures prohibit one.',
      })
    }
    const expectsCandidate = fixture.expected.disposition === 'candidate'
    if (fixture.evaluation_expectations.evidence_expected !== expectsCandidate) {
      context.addIssue({
        code: 'custom',
        path: ['evaluation_expectations', 'evidence_expected'],
        message: 'Evidence expectation must match the explicit candidate disposition.',
      })
    }
    const isContradiction = fixture.sample_class === 'contradiction'
    if (fixture.evaluation_expectations.contradiction_expected !== isContradiction) {
      context.addIssue({
        code: 'custom',
        path: ['evaluation_expectations', 'contradiction_expected'],
        message: 'Contradiction expectation must match the explicit contradiction sample stratum.',
      })
    }
    if ((fixture.sample_class === 'positive') !== expectsCandidate) {
      context.addIssue({
        code: 'custom',
        path: ['sample_class'],
        message:
          'Positive email extraction samples require candidate disposition; all other strata require abstention.',
      })
    }
  })

const fixturePackObjectSchema = z
  .object({
    schema: z.literal(ATOMIC_UNIT_EMAIL_EXTRACTION_FIXTURE_PACK_SCHEMA),
    pack_key: boundedString(200),
    pack_version: boundedString(100),
    execution_policy: z
      .object({
        corpus_stage: z.literal('pilot'),
        eval_only: z.literal(true),
        promotion_allowed: z.literal(false),
        consumer_promotion_allowed: z.literal(false),
      })
      .strict(),
    cell_policies: z
      .array(atomicUnitEmailExtractionCellPolicySchema)
      .length(atomicUnitEmailExtractionRequiredPolicies.length),
    fixtures: z.array(atomicUnitEmailExtractionFixtureSchema).min(1).max(5_000),
  })
  .strict()

export const atomicUnitEmailExtractionFixturePackSchema = fixturePackObjectSchema.superRefine(
  (pack, context) => {
    const fixtureIds = new Set<string>()
    for (const fixture of pack.fixtures) {
      const fixtureId = `${fixture.fixture_key}@${fixture.fixture_version}`
      if (fixtureIds.has(fixtureId)) {
        context.addIssue({ code: 'custom', message: `Duplicate email fixture: ${fixtureId}` })
      }
      fixtureIds.add(fixtureId)
    }

    pack.cell_policies.forEach((actual, index) => {
      const expected = atomicUnitEmailExtractionRequiredPolicies[index]
      if (
        !expected ||
        atomicUnitEmailExtractionCellIdentity(actual) !==
          atomicUnitEmailExtractionCellIdentity(expected) ||
        Object.entries(expected).some(
          ([key, value]) => actual[key as keyof typeof actual] !== value
        )
      ) {
        context.addIssue({ code: 'custom', message: `Email policy drift at index ${index}.` })
      }
    })
  }
)

export type AtomicUnitEmailExtractionFixturePack = z.infer<
  typeof atomicUnitEmailExtractionFixturePackSchema
>
export type AtomicUnitEmailExtractionFixture = z.infer<
  typeof atomicUnitEmailExtractionFixtureSchema
>
