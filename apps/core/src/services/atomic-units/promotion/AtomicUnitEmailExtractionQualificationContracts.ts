import { createHash } from 'node:crypto'

import { z } from 'zod'

import {
  EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
} from '../EmailAtomicUnitMaterializationContract'
import { canonicalAtomicUnitEmailExtractionJson } from './AtomicUnitEmailExtractionFixtureRegistry'
import {
  atomicUnitEmailExtractionCellIdentity,
  atomicUnitEmailExtractionLabels,
  atomicUnitEmailExtractionRequiredPolicies,
  atomicUnitEmailExtractionSourceFamilies,
  type AtomicUnitEmailExtractionSourceFamily,
} from './AtomicUnitEmailExtractionPolicyRegistry'

export const ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_SCHEMA =
  'sara.atomic-unit.email-extraction-qualification.v1' as const
export const ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_SCHEMA =
  'sara.atomic-unit.email-extraction-qualification-reproduction.v1' as const
export const ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_KIND =
  'email_extraction_qualification' as const
export const ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_ARTIFACT_KIND =
  'email_extraction_qualification_reproduction' as const

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/)
const boundedIdentitySchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9:._-]{1,300}$/)
const nonNegativeIntegerSchema = z.number().int().min(0)
const sourceFamilySchema = z.enum(atomicUnitEmailExtractionSourceFamilies)
const labelSchema = z.enum(atomicUnitEmailExtractionLabels)

const versionBundleSchema = z
  .object({
    build_identity_hash: sha256Schema,
    processing_revision: sha256Schema,
    prompt_version: boundedIdentitySchema,
    provider_model_identity_hash: sha256Schema,
    source_snapshot_hash: sha256Schema,
    request_profile_hash: sha256Schema,
    manifest_hash: sha256Schema,
  })
  .strict()

const qualificationBindingSchema = z
  .object({
    tenant_scope_hash: sha256Schema,
    capability_id: boundedIdentitySchema,
    capability_version: boundedIdentitySchema,
    pack_key: boundedIdentitySchema,
    pack_version: boundedIdentitySchema,
    pack_hash: sha256Schema,
    corpus_id: boundedIdentitySchema,
    corpus_hash: sha256Schema,
    corpus_observation_count: z.number().int().min(1).max(20_000),
    collection_run_id: boundedIdentitySchema,
    trusted_reviewer_registry_hash: sha256Schema,
    adjudication_method: z.enum(['blind_human', 'approved_model_with_human_audit']),
    critical_diffs_reviewed: z.literal(true),
    version_bundle: versionBundleSchema,
    version_bundle_hash: sha256Schema,
  })
  .strict()

const reportBindingSchema = z
  .object({
    report_id: boundedIdentitySchema,
    report_hash: sha256Schema,
    report_status: z.enum(['passed', 'failed', 'incomplete']),
    report_promotion_eligible: z.boolean(),
    family_scorecard_id: boundedIdentitySchema,
    family_scorecard_hash: sha256Schema,
    family_scorecard_input_hash: sha256Schema,
    canonical_tool_broker_scorecard_id: boundedIdentitySchema,
    canonical_tool_broker_scorecard_hash: sha256Schema,
    family_status: z.enum(['passed', 'failed', 'incomplete']),
    family_promotion_eligible: z.boolean(),
    representative_observations: nonNegativeIntegerSchema,
    synthetic_replay_observations: nonNegativeIntegerSchema,
  })
  .strict()

const policyCellCaseSchema = z
  .object({
    source_family: sourceFamilySchema,
    label_key: labelSchema,
    label_schema_version: z.literal('1.0.0'),
    source_class: z.literal('model_inferred'),
    policy_identity: z.string().min(1).max(500),
    cell_key: z.string().min(1).max(500),
    case_hash: sha256Schema,
    status: z.enum(['passed', 'failed', 'incomplete']),
  })
  .strict()

export type AtomicUnitEmailExtractionQualificationPolicyCellCase = z.infer<
  typeof policyCellCaseSchema
>
export type AtomicUnitEmailExtractionQualificationPolicyCellCaseWithoutHash = Omit<
  AtomicUnitEmailExtractionQualificationPolicyCellCase,
  'case_hash'
>

const qualificationArtifactObjectSchema = z
  .object({
    schema: z.literal(ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_SCHEMA),
    artifact_kind: z.literal(ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_KIND),
    qualification_id: boundedIdentitySchema,
    source_family: sourceFamilySchema,
    status: z.enum(['passed', 'failed', 'incomplete']),
    authority: z
      .object({
        corpus_stage: z.literal('representative'),
        representative_evidence: z.literal(true),
        pilot_evidence: z.literal(false),
        formal_threshold_credit: z.literal(true),
        promotion_allowed: z.literal(true),
        rollout_mutation_allowed: z.literal(false),
      })
      .strict(),
    binding: qualificationBindingSchema,
    scorecard: reportBindingSchema,
    policy_cell_cases: z.array(policyCellCaseSchema).length(atomicUnitEmailExtractionLabels.length),
    artifact_hash: sha256Schema,
  })
  .strict()

export const atomicUnitEmailExtractionQualificationArtifactSchema =
  qualificationArtifactObjectSchema.superRefine((artifact, context) => {
    addQualificationIssues(artifact, context)
    const { artifact_hash: artifactHash, ...withoutHash } = artifact
    if (hashAtomicUnitEmailExtractionQualificationArtifact(withoutHash) !== artifactHash) {
      context.addIssue({
        code: 'custom',
        path: ['artifact_hash'],
        message: 'Email extraction qualification artifact hash is stale.',
      })
    }
  })

export type AtomicUnitEmailExtractionQualificationArtifact = z.infer<
  typeof atomicUnitEmailExtractionQualificationArtifactSchema
>
export type AtomicUnitEmailExtractionQualificationArtifactWithoutHash = Omit<
  AtomicUnitEmailExtractionQualificationArtifact,
  'artifact_hash'
>

export const atomicUnitEmailExtractionQualificationReplayInputSchema = z
  .object({
    qualification_id: boundedIdentitySchema,
    source_family: sourceFamilySchema,
    binding: qualificationBindingSchema,
    scorecard: reportBindingSchema,
    policy_cell_cases: z.array(policyCellCaseSchema).length(atomicUnitEmailExtractionLabels.length),
  })
  .strict()

export type AtomicUnitEmailExtractionQualificationReplayInput = z.infer<
  typeof atomicUnitEmailExtractionQualificationReplayInputSchema
>

const qualificationReproductionObjectSchema = z
  .object({
    schema: z.literal(ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_SCHEMA),
    artifact_kind: z.literal(ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_ARTIFACT_KIND),
    replay_input: atomicUnitEmailExtractionQualificationReplayInputSchema,
    expected_qualification_artifact_hash: sha256Schema,
    expected_qualification_input_hash: sha256Schema,
    artifact_hash: sha256Schema,
  })
  .strict()

export const atomicUnitEmailExtractionQualificationReproductionSchema =
  qualificationReproductionObjectSchema.superRefine((reproduction, context) => {
    if (
      reproduction.expected_qualification_input_hash !==
      hashAtomicUnitEmailExtractionQualificationReplayInput(reproduction.replay_input)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['expected_qualification_input_hash'],
        message: 'Email qualification reproduction input hash is stale.',
      })
    }
    try {
      const rebuilt = buildAtomicUnitEmailExtractionQualification(reproduction.replay_input)
      if (reproduction.expected_qualification_artifact_hash !== rebuilt.artifact_hash) {
        context.addIssue({
          code: 'custom',
          path: ['expected_qualification_artifact_hash'],
          message: 'Email qualification reproduction output hash is stale.',
        })
      }
    } catch {
      context.addIssue({
        code: 'custom',
        path: ['replay_input'],
        message: 'Email qualification reproduction input cannot rebuild a passing qualification.',
      })
    }
    const { artifact_hash: artifactHash, ...withoutHash } = reproduction
    if (hashAtomicUnitEmailExtractionQualificationReproduction(withoutHash) !== artifactHash) {
      context.addIssue({
        code: 'custom',
        path: ['artifact_hash'],
        message: 'Email qualification reproduction artifact hash is stale.',
      })
    }
  })

export type AtomicUnitEmailExtractionQualificationReproduction = z.infer<
  typeof atomicUnitEmailExtractionQualificationReproductionSchema
>
export type AtomicUnitEmailExtractionQualificationReproductionWithoutHash = Omit<
  AtomicUnitEmailExtractionQualificationReproduction,
  'artifact_hash'
>

export interface AtomicUnitEmailExtractionExpectedQualificationIdentity {
  readonly qualification_id: string
  readonly source_family: AtomicUnitEmailExtractionSourceFamily
  readonly binding: z.input<typeof qualificationBindingSchema>
  readonly scorecard: z.input<typeof reportBindingSchema>
}

export function hashAtomicUnitEmailExtractionQualificationArtifact(
  artifact: AtomicUnitEmailExtractionQualificationArtifactWithoutHash
): string {
  return sha256(artifact)
}

export function hashAtomicUnitEmailExtractionQualificationPolicyCellCase(
  policyCase: AtomicUnitEmailExtractionQualificationPolicyCellCaseWithoutHash
): string {
  return sha256(policyCase)
}

export function hashAtomicUnitEmailExtractionQualificationInput(
  artifact: AtomicUnitEmailExtractionQualificationArtifact
): string {
  return hashAtomicUnitEmailExtractionQualificationReplayInput({
    qualification_id: artifact.qualification_id,
    source_family: artifact.source_family,
    binding: artifact.binding,
    scorecard: artifact.scorecard,
    policy_cell_cases: artifact.policy_cell_cases,
  })
}

export function hashAtomicUnitEmailExtractionQualificationReplayInput(
  replayInput: AtomicUnitEmailExtractionQualificationReplayInput
): string {
  return sha256(replayInput)
}

export function hashAtomicUnitEmailExtractionQualificationReproduction(
  reproduction: AtomicUnitEmailExtractionQualificationReproductionWithoutHash
): string {
  return sha256(reproduction)
}

export function assertPassingAtomicUnitEmailExtractionQualification(
  value: unknown,
  expected: AtomicUnitEmailExtractionExpectedQualificationIdentity
): AtomicUnitEmailExtractionQualificationArtifact {
  const artifact = atomicUnitEmailExtractionQualificationArtifactSchema.parse(value)
  const normalizedExpected = {
    qualification_id: boundedIdentitySchema.parse(expected.qualification_id),
    source_family: sourceFamilySchema.parse(expected.source_family),
    binding: qualificationBindingSchema.parse(expected.binding),
    scorecard: reportBindingSchema.parse(expected.scorecard),
  }
  if (
    artifact.qualification_id !== normalizedExpected.qualification_id ||
    artifact.source_family !== normalizedExpected.source_family ||
    canonicalAtomicUnitEmailExtractionJson(artifact.binding) !==
      canonicalAtomicUnitEmailExtractionJson(normalizedExpected.binding) ||
    canonicalAtomicUnitEmailExtractionJson(artifact.scorecard) !==
      canonicalAtomicUnitEmailExtractionJson(normalizedExpected.scorecard)
  ) {
    throw new Error('EMAIL_EXTRACTION_QUALIFICATION_EXPECTED_IDENTITY_MISMATCH')
  }
  if (!qualificationPassed(artifact)) {
    throw new Error('EMAIL_EXTRACTION_QUALIFICATION_NOT_PASSING')
  }
  return deepFreeze(artifact)
}

export function reproduceAtomicUnitEmailExtractionQualification(
  value: unknown,
  expected: AtomicUnitEmailExtractionExpectedQualificationIdentity
): AtomicUnitEmailExtractionQualificationArtifact {
  const reproduction = atomicUnitEmailExtractionQualificationReproductionSchema.parse(value)
  const rebuilt = buildAtomicUnitEmailExtractionQualification(reproduction.replay_input)
  if (rebuilt.artifact_hash !== reproduction.expected_qualification_artifact_hash) {
    throw new Error('EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_OUTPUT_MISMATCH')
  }
  return assertPassingAtomicUnitEmailExtractionQualification(rebuilt, expected)
}

export function createAtomicUnitEmailExtractionQualificationReproduction(
  replayInputValue: unknown
): AtomicUnitEmailExtractionQualificationReproduction {
  const replayInput =
    atomicUnitEmailExtractionQualificationReplayInputSchema.parse(replayInputValue)
  const qualification = buildAtomicUnitEmailExtractionQualification(replayInput)
  const withoutHash = {
    schema: ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_SCHEMA,
    artifact_kind: ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_ARTIFACT_KIND,
    replay_input: replayInput,
    expected_qualification_artifact_hash: qualification.artifact_hash,
    expected_qualification_input_hash:
      hashAtomicUnitEmailExtractionQualificationReplayInput(replayInput),
  } as const
  return deepFreeze(
    atomicUnitEmailExtractionQualificationReproductionSchema.parse({
      ...withoutHash,
      artifact_hash: hashAtomicUnitEmailExtractionQualificationReproduction(withoutHash),
    })
  )
}

export function buildAtomicUnitEmailExtractionQualification(
  replayInputValue: unknown
): AtomicUnitEmailExtractionQualificationArtifact {
  const replayInput =
    atomicUnitEmailExtractionQualificationReplayInputSchema.parse(replayInputValue)
  const withoutHash = {
    schema: ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_SCHEMA,
    artifact_kind: ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_KIND,
    qualification_id: replayInput.qualification_id,
    source_family: replayInput.source_family,
    status: 'passed' as const,
    authority: {
      corpus_stage: 'representative' as const,
      representative_evidence: true as const,
      pilot_evidence: false as const,
      formal_threshold_credit: true as const,
      promotion_allowed: true as const,
      rollout_mutation_allowed: false as const,
    },
    binding: replayInput.binding,
    scorecard: replayInput.scorecard,
    policy_cell_cases: replayInput.policy_cell_cases,
  }
  return deepFreeze(
    atomicUnitEmailExtractionQualificationArtifactSchema.parse({
      ...withoutHash,
      artifact_hash: hashAtomicUnitEmailExtractionQualificationArtifact(withoutHash),
    })
  )
}

function addQualificationIssues(
  artifact: z.infer<typeof qualificationArtifactObjectSchema>,
  context: z.RefinementCtx
): void {
  const family = artifact.source_family
  if (
    artifact.binding.capability_id !==
    EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY[family]
  ) {
    context.addIssue({
      code: 'custom',
      path: ['binding', 'capability_id'],
      message: 'Capability family mismatch.',
    })
  }
  if (
    artifact.binding.capability_version !== EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION
  ) {
    context.addIssue({
      code: 'custom',
      path: ['binding', 'capability_version'],
      message: 'Capability version mismatch.',
    })
  }
  if (
    artifact.binding.version_bundle.prompt_version !==
    EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY[family]
  ) {
    context.addIssue({
      code: 'custom',
      path: ['binding', 'version_bundle', 'prompt_version'],
      message: 'Prompt family mismatch.',
    })
  }
  if (sha256(artifact.binding.version_bundle) !== artifact.binding.version_bundle_hash) {
    context.addIssue({
      code: 'custom',
      path: ['binding', 'version_bundle_hash'],
      message: 'Version bundle hash is stale.',
    })
  }
  const minimumRepresentativeObservations = atomicUnitEmailExtractionRequiredPolicies
    .filter((policy) => policy.source_family === family)
    .reduce((total, policy) => total + policy.minimum_observations, 0)
  if (
    artifact.scorecard.representative_observations < minimumRepresentativeObservations ||
    artifact.scorecard.representative_observations > artifact.binding.corpus_observation_count
  ) {
    context.addIssue({
      code: 'custom',
      path: ['scorecard', 'representative_observations'],
      message: 'Representative observation count cannot satisfy the exact Email policy cells.',
    })
  }
  if (
    artifact.status !== artifact.scorecard.family_status ||
    artifact.scorecard.report_promotion_eligible !==
      (artifact.scorecard.report_status === 'passed') ||
    artifact.scorecard.family_promotion_eligible !==
      (artifact.scorecard.family_status === 'passed') ||
    (artifact.scorecard.report_status === 'passed' && artifact.scorecard.family_status !== 'passed')
  ) {
    context.addIssue({
      code: 'custom',
      path: ['scorecard'],
      message: 'Email qualification status and promotion evidence are inconsistent.',
    })
  }
  artifact.policy_cell_cases.forEach((policyCase, index) => {
    const label = atomicUnitEmailExtractionLabels[index]
    const expectedPolicyIdentity = label
      ? atomicUnitEmailExtractionCellIdentity({
          label_key: label,
          source_class: 'model_inferred',
          source_family: family,
        })
      : null
    const expectedCellKey = label ? [label, '1.0.0', 'model_inferred'].join('\u001f') : null
    if (
      policyCase.source_family !== family ||
      policyCase.label_key !== label ||
      policyCase.policy_identity !== expectedPolicyIdentity ||
      policyCase.cell_key !== expectedCellKey ||
      hashAtomicUnitEmailExtractionQualificationPolicyCellCase({
        source_family: policyCase.source_family,
        label_key: policyCase.label_key,
        label_schema_version: policyCase.label_schema_version,
        source_class: policyCase.source_class,
        policy_identity: policyCase.policy_identity,
        cell_key: policyCase.cell_key,
        status: policyCase.status,
      }) !== policyCase.case_hash
    ) {
      context.addIssue({
        code: 'custom',
        path: ['policy_cell_cases', index],
        message: 'Email qualification policy-cell identity drift.',
      })
    }
  })
  if (artifact.status === 'passed' && !qualificationPassed(artifact)) {
    context.addIssue({ code: 'custom', message: 'Passing email qualification is incomplete.' })
  }
}

function qualificationPassed(artifact: z.infer<typeof qualificationArtifactObjectSchema>): boolean {
  return (
    artifact.status === 'passed' &&
    artifact.scorecard.report_status === 'passed' &&
    artifact.scorecard.report_promotion_eligible &&
    artifact.scorecard.family_status === 'passed' &&
    artifact.scorecard.family_promotion_eligible &&
    artifact.scorecard.representative_observations > 0 &&
    artifact.policy_cell_cases.every((policyCase) => policyCase.status === 'passed')
  )
}

function sha256(value: unknown): string {
  return createHash('sha256').update(canonicalAtomicUnitEmailExtractionJson(value)).digest('hex')
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  }
  return value
}
