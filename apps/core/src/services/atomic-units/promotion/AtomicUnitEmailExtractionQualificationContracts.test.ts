import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { canonicalAtomicUnitEmailExtractionJson } from './AtomicUnitEmailExtractionFixtureRegistry'
import {
  EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY,
} from '../../semantic-memory/sources/EmailAtomicUnitMaterializationIdentity'
import {
  ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_KIND,
  ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_SCHEMA,
  assertPassingAtomicUnitEmailExtractionQualification,
  atomicUnitEmailExtractionQualificationArtifactSchema,
  atomicUnitEmailExtractionQualificationReproductionSchema,
  buildAtomicUnitEmailExtractionQualification,
  createAtomicUnitEmailExtractionQualificationReproduction,
  hashAtomicUnitEmailExtractionQualificationArtifact,
  hashAtomicUnitEmailExtractionQualificationPolicyCellCase,
  hashAtomicUnitEmailExtractionQualificationReproduction,
  reproduceAtomicUnitEmailExtractionQualification,
  type AtomicUnitEmailExtractionExpectedQualificationIdentity,
  type AtomicUnitEmailExtractionQualificationArtifact,
  type AtomicUnitEmailExtractionQualificationArtifactWithoutHash,
  type AtomicUnitEmailExtractionQualificationReproduction,
  type AtomicUnitEmailExtractionQualificationReplayInput,
} from './AtomicUnitEmailExtractionQualificationContracts'
import {
  atomicUnitEmailExtractionCellIdentity,
  atomicUnitEmailExtractionLabels,
  type AtomicUnitEmailExtractionSourceFamily,
} from './AtomicUnitEmailExtractionPolicyRegistry'

const HASHES = '0123456789abcdef'

function hash(index: number): string {
  return HASHES[index % HASHES.length]!.repeat(64)
}

function qualification(
  sourceFamily: AtomicUnitEmailExtractionSourceFamily = 'email_message'
): AtomicUnitEmailExtractionQualificationArtifact {
  const versionBundle = {
    build_identity_hash: hash(1),
    processing_revision: hash(2),
    prompt_version: EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY[sourceFamily],
    provider_model_identity_hash: hash(3),
    source_snapshot_hash: hash(4),
    request_profile_hash: hash(5),
    manifest_hash: hash(6),
  }
  const policyCellCases = atomicUnitEmailExtractionLabels.map((labelKey) => {
    const withoutHash = {
      source_family: sourceFamily,
      label_key: labelKey,
      label_schema_version: '1.0.0' as const,
      source_class: 'model_inferred' as const,
      policy_identity: atomicUnitEmailExtractionCellIdentity({
        label_key: labelKey,
        source_class: 'model_inferred',
        source_family: sourceFamily,
      }),
      cell_key: [labelKey, '1.0.0', 'model_inferred'].join('\u001f'),
      status: 'passed' as const,
    }
    return {
      ...withoutHash,
      case_hash: hashAtomicUnitEmailExtractionQualificationPolicyCellCase(withoutHash),
    }
  })
  const withoutHash = {
    schema: ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_SCHEMA,
    artifact_kind: ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_KIND,
    qualification_id: `email-qualification-${sourceFamily}-v1`,
    source_family: sourceFamily,
    status: 'passed' as const,
    authority: {
      corpus_stage: 'representative' as const,
      representative_evidence: true as const,
      pilot_evidence: false as const,
      formal_threshold_credit: true as const,
      promotion_allowed: true as const,
      rollout_mutation_allowed: false as const,
    },
    binding: {
      tenant_scope_hash: hash(7),
      capability_id: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY[sourceFamily],
      capability_version: '1.0.0',
      pack_key: 'email-extraction-representative-v1',
      pack_version: '1.0.0',
      pack_hash: hash(8),
      corpus_id: 'email-extraction-corpus-v1',
      corpus_hash: hash(9),
      corpus_observation_count: 4_800,
      collection_run_id: 'email-extraction-collection-v1',
      trusted_reviewer_registry_hash: hash(10),
      adjudication_method: 'blind_human' as const,
      critical_diffs_reviewed: true as const,
      version_bundle: versionBundle,
      version_bundle_hash: hashCanonicalVersionBundle(versionBundle),
    },
    scorecard: {
      report_id: 'email-extraction-scorecard-v1',
      report_hash: hash(11),
      report_status: 'passed' as const,
      report_promotion_eligible: true,
      family_scorecard_id: `email-extraction-scorecard-v1:${sourceFamily}`,
      family_scorecard_hash: hash(12),
      family_scorecard_input_hash: hash(13),
      canonical_tool_broker_scorecard_id: `tool-broker-scorecard-${sourceFamily}-v1`,
      canonical_tool_broker_scorecard_hash: hash(14),
      family_status: 'passed' as const,
      family_promotion_eligible: true,
      representative_observations: 2_400,
      synthetic_replay_observations: 4,
    },
    policy_cell_cases: policyCellCases,
  } satisfies AtomicUnitEmailExtractionQualificationArtifactWithoutHash
  return atomicUnitEmailExtractionQualificationArtifactSchema.parse({
    ...withoutHash,
    artifact_hash: hashAtomicUnitEmailExtractionQualificationArtifact(withoutHash),
  })
}

function expected(
  artifact: AtomicUnitEmailExtractionQualificationArtifact
): AtomicUnitEmailExtractionExpectedQualificationIdentity {
  return {
    qualification_id: artifact.qualification_id,
    source_family: artifact.source_family,
    binding: artifact.binding,
    scorecard: artifact.scorecard,
  }
}

function replayInput(
  artifact: AtomicUnitEmailExtractionQualificationArtifact
): AtomicUnitEmailExtractionQualificationReplayInput {
  return {
    qualification_id: artifact.qualification_id,
    source_family: artifact.source_family,
    binding: artifact.binding,
    scorecard: artifact.scorecard,
    policy_cell_cases: artifact.policy_cell_cases,
  }
}

function reseal(
  artifact: AtomicUnitEmailExtractionQualificationArtifact
): AtomicUnitEmailExtractionQualificationArtifact {
  const { artifact_hash: _oldHash, ...withoutHash } = artifact
  void _oldHash
  return {
    ...withoutHash,
    artifact_hash: hashAtomicUnitEmailExtractionQualificationArtifact(withoutHash),
  }
}

function resealReproduction(
  reproduction: AtomicUnitEmailExtractionQualificationReproduction
): AtomicUnitEmailExtractionQualificationReproduction {
  const { artifact_hash: _oldHash, ...withoutHash } = reproduction
  void _oldHash
  return {
    ...withoutHash,
    artifact_hash: hashAtomicUnitEmailExtractionQualificationReproduction(withoutHash),
  }
}

describe('AtomicUnitEmailExtractionQualificationContracts', () => {
  it.each(['email_message', 'email_thread'] as const)(
    'asserts and deep-freezes exact passing %s qualification',
    (sourceFamily) => {
      const artifact = qualification(sourceFamily)
      const asserted = assertPassingAtomicUnitEmailExtractionQualification(
        artifact,
        expected(artifact)
      )

      expect(asserted.binding.capability_id).toBe(
        EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY[sourceFamily]
      )
      expect(asserted.policy_cell_cases).toHaveLength(12)
      expect(asserted.policy_cell_cases.map((policyCase) => policyCase.label_key)).toEqual(
        atomicUnitEmailExtractionLabels
      )
      expect(Object.isFrozen(asserted)).toBe(true)
      expect(Object.isFrozen(asserted.binding.version_bundle)).toBe(true)
    }
  )

  it.each([
    ['pilot evidence', (value: any) => (value.authority.corpus_stage = 'pilot')],
    [
      'non-representative evidence',
      (value: any) => (value.authority.representative_evidence = false),
    ],
    ['non-promotion evidence', (value: any) => (value.authority.promotion_allowed = false)],
    ['rollout authority', (value: any) => (value.authority.rollout_mutation_allowed = true)],
    [
      'mismatched family capability',
      (value: any) => (value.binding.capability_id = 'atomic-units.email-thread-extraction'),
    ],
    [
      'mismatched prompt family',
      (value: any) => (value.binding.version_bundle.prompt_version = 'email-thread-extraction.v3'),
    ],
    [
      'stale version bundle',
      (value: any) => (value.binding.version_bundle.build_identity_hash = hash(15)),
    ],
    ['policy order drift', (value: any) => value.policy_cell_cases.reverse()],
    ['policy case hash drift', (value: any) => (value.policy_cell_cases[0].case_hash = hash(15))],
  ])('rejects %s even with a resealed outer artifact', (_name, mutate) => {
    const value = structuredClone(qualification())
    mutate(value)
    expect(() =>
      atomicUnitEmailExtractionQualificationArtifactSchema.parse(reseal(value))
    ).toThrow()
  })

  it('rejects extra fields and content-bearing payloads', () => {
    const topLevel = { ...qualification(), raw_model_output: 'private content' }
    expect(() => atomicUnitEmailExtractionQualificationArtifactSchema.parse(topLevel)).toThrow()

    const nested = structuredClone(qualification()) as any
    nested.binding.prompt = 'private email body'
    expect(() => atomicUnitEmailExtractionQualificationArtifactSchema.parse(nested)).toThrow()
  })

  it('rejects stale hashes and a different expected report/family identity', () => {
    const artifact = qualification()
    expect(() =>
      atomicUnitEmailExtractionQualificationArtifactSchema.parse({
        ...artifact,
        artifact_hash: hash(15),
      })
    ).toThrow(/hash/i)
    expect(() =>
      assertPassingAtomicUnitEmailExtractionQualification(artifact, {
        ...expected(artifact),
        scorecard: { ...artifact.scorecard, report_hash: hash(15) },
      })
    ).toThrow('EMAIL_EXTRACTION_QUALIFICATION_EXPECTED_IDENTITY_MISMATCH')
  })

  it.each([
    [
      'canonical Tool Broker scorecard id',
      (value: AtomicUnitEmailExtractionQualificationArtifact) =>
        (value.scorecard.canonical_tool_broker_scorecard_id = 'substituted-scorecard'),
    ],
    [
      'canonical Tool Broker scorecard hash',
      (value: AtomicUnitEmailExtractionQualificationArtifact) =>
        (value.scorecard.canonical_tool_broker_scorecard_hash = hash(15)),
    ],
  ])('rejects a resealed substituted %s against the expected binding', (_name, mutate) => {
    const artifact = qualification()
    const tampered = structuredClone(artifact)
    mutate(tampered)
    expect(() =>
      assertPassingAtomicUnitEmailExtractionQualification(reseal(tampered), expected(artifact))
    ).toThrow('EMAIL_EXTRACTION_QUALIFICATION_EXPECTED_IDENTITY_MISMATCH')
  })

  it('reproduces the exact qualification and rejects reproduction drift', () => {
    const artifact = qualification()
    const reproduction = createAtomicUnitEmailExtractionQualificationReproduction(
      replayInput(artifact)
    )
    expect(reproduction).not.toHaveProperty('qualification')
    expect(
      reproduceAtomicUnitEmailExtractionQualification(reproduction, expected(artifact))
    ).toEqual(artifact)

    const inputDrift = structuredClone(reproduction)
    inputDrift.expected_qualification_input_hash = hash(15)
    expect(() =>
      atomicUnitEmailExtractionQualificationReproductionSchema.parse(resealReproduction(inputDrift))
    ).toThrow(/input hash/i)

    const familyDrift = structuredClone(reproduction)
    familyDrift.replay_input.source_family = 'email_thread'
    expect(() =>
      atomicUnitEmailExtractionQualificationReproductionSchema.parse(
        resealReproduction(familyDrift)
      )
    ).toThrow(/rebuild a passing qualification/i)
  })

  it('cannot hide tampering of the separately persisted qualification behind reproduction', () => {
    const separatelyPersisted = qualification()
    const reproduction = createAtomicUnitEmailExtractionQualificationReproduction(
      replayInput(separatelyPersisted)
    )
    const tamperedSeparate = structuredClone(separatelyPersisted)
    tamperedSeparate.scorecard.canonical_tool_broker_scorecard_hash = hash(15)
    const resealedSeparate = reseal(tamperedSeparate)

    const reproduced = reproduceAtomicUnitEmailExtractionQualification(
      reproduction,
      expected(separatelyPersisted)
    )
    expect(reproduced.artifact_hash).not.toBe(resealedSeparate.artifact_hash)
    expect(() =>
      reproduceAtomicUnitEmailExtractionQualification(reproduction, expected(resealedSeparate))
    ).toThrow('EMAIL_EXTRACTION_QUALIFICATION_EXPECTED_IDENTITY_MISMATCH')
  })

  it('cannot hide replay-input substitution by deriving a new expected artifact from it', () => {
    const separatelyPersisted = qualification()
    const substitutedInput = structuredClone(replayInput(separatelyPersisted))
    substitutedInput.scorecard.canonical_tool_broker_scorecard_id = 'substituted-scorecard'
    const substitutedReproduction =
      createAtomicUnitEmailExtractionQualificationReproduction(substitutedInput)

    expect(() =>
      reproduceAtomicUnitEmailExtractionQualification(
        substitutedReproduction,
        expected(separatelyPersisted)
      )
    ).toThrow('EMAIL_EXTRACTION_QUALIFICATION_EXPECTED_IDENTITY_MISMATCH')

    const substitutedQualification = buildAtomicUnitEmailExtractionQualification(substitutedInput)
    const reproducedFromSubstitution = reproduceAtomicUnitEmailExtractionQualification(
      substitutedReproduction,
      expected(substitutedQualification)
    )
    expect(reproducedFromSubstitution.artifact_hash).not.toBe(separatelyPersisted.artifact_hash)
  })

  it('retains non-passing representative evidence but never asserts it as qualification', () => {
    const value = structuredClone(qualification())
    value.status = 'failed'
    value.scorecard.report_status = 'failed'
    value.scorecard.report_promotion_eligible = false
    value.scorecard.family_status = 'failed'
    value.scorecard.family_promotion_eligible = false
    value.policy_cell_cases[0]!.status = 'failed'
    const { case_hash: _oldCaseHash, ...caseWithoutHash } = value.policy_cell_cases[0]!
    void _oldCaseHash
    value.policy_cell_cases[0]!.case_hash =
      hashAtomicUnitEmailExtractionQualificationPolicyCellCase(caseWithoutHash)
    const failed = atomicUnitEmailExtractionQualificationArtifactSchema.parse(reseal(value))
    expect(failed.status).toBe('failed')
    expect(() =>
      assertPassingAtomicUnitEmailExtractionQualification(failed, expected(failed))
    ).toThrow('EMAIL_EXTRACTION_QUALIFICATION_NOT_PASSING')
  })
})

function hashCanonicalVersionBundle(value: unknown): string {
  return createHash('sha256').update(canonicalAtomicUnitEmailExtractionJson(value)).digest('hex')
}
