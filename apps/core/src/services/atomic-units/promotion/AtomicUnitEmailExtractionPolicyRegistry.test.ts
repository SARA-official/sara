import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { serializeEmailAtomicUnitSemanticInput } from '../../prepared-work/EmailAtomicUnitSemanticInput'
import {
  ATOMIC_UNIT_EMAIL_EXTRACTION_FIXTURE_PACK_SCHEMA,
  atomicUnitEmailExtractionFixturePackSchema,
} from './AtomicUnitEmailExtractionFixtureContracts'
import {
  atomicUnitEmailExtractionLabels,
  atomicUnitEmailExtractionRequiredPolicies,
  atomicUnitEmailExtractionScopedActivationPermits,
  atomicUnitEmailExtractionScopedActivationWaivers,
  atomicUnitEmailExtractionSourceFamilies,
} from './AtomicUnitEmailExtractionPolicyRegistry'

function pilotPack() {
  const promptInput = {
    source_family: 'email_message' as const,
    subject: 'Synthetic project decision',
    participants: [{ index: 0, address: 'sender@example.test' }],
    observed_at: '2026-08-14T10:00:00.000Z',
    bases: [
      {
        index: 0,
        message_index: 0,
        sender_index: 0,
        observed_at: '2026-08-14T10:00:00.000Z',
        authorship: 'authored' as const,
        untrusted_text: 'We approved the synthetic launch plan.',
      },
    ],
    direction: 'inbound' as const,
    sender_index: 0,
    recipient_indexes: [0],
  }
  return {
    schema: ATOMIC_UNIT_EMAIL_EXTRACTION_FIXTURE_PACK_SCHEMA,
    pack_key: 'atomic-unit-email-extraction',
    pack_version: '1.0.0-pilot.1',
    execution_policy: {
      corpus_stage: 'pilot',
      eval_only: true,
      promotion_allowed: false,
      consumer_promotion_allowed: false,
    },
    cell_policies: atomicUnitEmailExtractionRequiredPolicies,
    fixtures: [
      {
        fixture_key: 'message-confirmed-decision-positive',
        fixture_version: '1.0.0',
        scenario_class: 'sender explicitly confirms a decision',
        sample_class: 'positive' as const,
        source_family: 'email_message',
        label_key: 'email.confirmed_decision',
        label_schema_version: '1.0.0',
        source_class: 'model_inferred',
        critical: true,
        recording: {
          prompt_input: promptInput,
          prompt_input_hash: createHash('sha256')
            .update(serializeEmailAtomicUnitSemanticInput(promptInput))
            .digest('hex'),
          raw_model_output: '{"basis_index":0,"abstain":false}',
          basis_contexts: [{ index: 0, sensitivity: 'normal', coordinate_space: 'clean_body' }],
        },
        expected: { disposition: 'candidate', abstention_code: null },
        evaluation_expectations: {
          evidence_expected: true,
          contradiction_expected: false,
          lifecycle_expected: false,
          invalidation_expected: false,
          cancellation_expected: false,
          retry_expected: false,
          rls_expected: false,
          no_ai_usage_expected: false,
          projection_expected: false,
          correction_or_rejection_expected: false,
          context_expected: false,
        },
        provenance: {
          source: 'synthetic_redacted',
          provider_neutral: true,
          mutable_history_dependency: false,
          eval_only: true,
        },
      },
    ],
  }
}

describe('AtomicUnitEmailExtractionPolicyRegistry', () => {
  it('defines exactly one model-inferred cell per email label and source family', () => {
    expect(atomicUnitEmailExtractionLabels).toHaveLength(12)
    expect(atomicUnitEmailExtractionSourceFamilies).toEqual(['email_message', 'email_thread'])
    expect(atomicUnitEmailExtractionRequiredPolicies).toHaveLength(24)
    expect(
      new Set(
        atomicUnitEmailExtractionRequiredPolicies.map(
          (policy) => `${policy.label_key}:${policy.source_family}`
        )
      ).size
    ).toBe(24)
    expect(
      new Set(atomicUnitEmailExtractionRequiredPolicies.map((policy) => policy.source_class))
    ).toEqual(new Set(['model_inferred']))
  })

  it('preserves the AU0 common-model sample minima and promotion floors per cell', () => {
    for (const policy of atomicUnitEmailExtractionRequiredPolicies) {
      expect(policy).toMatchObject({
        minimum_observations: 200,
        minimum_positive_observations: 50,
        minimum_negative_observations: 50,
        minimum_ambiguous_observations: 25,
        minimum_contradiction_observations: 25,
        activation_precision_floor: 0.99,
        activation_recall_floor: 0.85,
        evidence_validity_floor: 1,
        contradiction_preservation_floor: 0.99,
        correct_abstention_floor: 0.95,
        false_abstention_ceiling: 0.1,
      })
    }
  })

  it('accepts only a strict pilot-first eval-only pack with recorded replay evidence', () => {
    const parsed = atomicUnitEmailExtractionFixturePackSchema.parse(pilotPack())
    expect(parsed.execution_policy).toEqual({
      corpus_stage: 'pilot',
      eval_only: true,
      promotion_allowed: false,
      consumer_promotion_allowed: false,
    })
    expect(parsed.fixtures[0]?.recording).toMatchObject({
      prompt_input: {
        source_family: 'email_message',
        participants: [{ index: 0, address: 'sender@example.test' }],
        bases: [{ index: 0, untrusted_text: 'We approved the synthetic launch plan.' }],
      },
      raw_model_output: '{"basis_index":0,"abstain":false}',
      basis_contexts: [{ index: 0, sensitivity: 'normal', coordinate_space: 'clean_body' }],
    })
    expect(parsed.fixtures[0]?.recording.prompt_input_hash).toBe(
      createHash('sha256')
        .update(serializeEmailAtomicUnitSemanticInput(parsed.fixtures[0]!.recording.prompt_input))
        .digest('hex')
    )
    expect(parsed.fixtures[0]?.provenance.source).toBe('synthetic_redacted')
    expect(parsed.fixtures[0]?.sample_class).toBe('positive')
    expect(parsed.fixtures[0]?.evaluation_expectations.evidence_expected).toBe(true)
  })

  it('accepts the bounded thread prompt shape and rejects cross-family prompt fields', () => {
    const pack = pilotPack()
    const threadPromptInput = {
      source_family: 'email_thread' as const,
      subject: 'Synthetic project thread',
      participants: [{ index: 0, address: 'sender@example.test' }],
      observed_at: '2026-08-14T10:00:00.000Z',
      bases: [
        {
          index: 0,
          message_index: 0,
          sender_index: 0,
          observed_at: '2026-08-14T10:00:00.000Z',
          authorship: 'authored' as const,
          untrusted_text: 'Synthetic thread evidence.',
        },
      ],
      message_summaries: [
        {
          message_index: 0,
          sender_index: 0,
          observed_at: '2026-08-14T10:00:00.000Z',
          summary: 'Synthetic summary.',
        },
      ],
    }
    const parsed = atomicUnitEmailExtractionFixturePackSchema.parse({
      ...pack,
      fixtures: [
        {
          ...pack.fixtures[0],
          source_family: 'email_thread',
          recording: {
            ...pack.fixtures[0].recording,
            prompt_input: threadPromptInput,
            prompt_input_hash: createHash('sha256')
              .update(serializeEmailAtomicUnitSemanticInput(threadPromptInput))
              .digest('hex'),
          },
        },
      ],
    })
    expect(parsed.fixtures[0]?.recording.prompt_input.source_family).toBe('email_thread')

    expect(() =>
      atomicUnitEmailExtractionFixturePackSchema.parse({
        ...pack,
        fixtures: [
          {
            ...pack.fixtures[0],
            recording: {
              ...pack.fixtures[0].recording,
              prompt_input: {
                ...pack.fixtures[0].recording.prompt_input,
                message_summaries: [],
              },
            },
          },
        ],
      })
    ).toThrow()
  })

  it('rejects promotion, unrecorded output, policy drift, and unexplained abstention', () => {
    expect(() =>
      atomicUnitEmailExtractionFixturePackSchema.parse({
        ...pilotPack(),
        execution_policy: { ...pilotPack().execution_policy, promotion_allowed: true },
      })
    ).toThrow()
    expect(() =>
      atomicUnitEmailExtractionFixturePackSchema.parse({
        ...pilotPack(),
        fixtures: [
          {
            ...pilotPack().fixtures[0],
            recording: {
              ...pilotPack().fixtures[0].recording,
              prompt_input: {
                ...pilotPack().fixtures[0].recording.prompt_input,
                participants: [{ index: 0, address: 'sender@real.example.com' }],
              },
            },
          },
        ],
      })
    ).toThrow()
    expect(() =>
      atomicUnitEmailExtractionFixturePackSchema.parse({
        ...pilotPack(),
        fixtures: [
          {
            ...pilotPack().fixtures[0],
            recording: {
              prompt_input_hash: pilotPack().fixtures[0].recording.prompt_input_hash,
              raw_model_output: pilotPack().fixtures[0].recording.raw_model_output,
              basis_contexts: pilotPack().fixtures[0].recording.basis_contexts,
            },
          },
        ],
      })
    ).toThrow()
    expect(() =>
      atomicUnitEmailExtractionFixturePackSchema.parse({
        ...pilotPack(),
        cell_policies: atomicUnitEmailExtractionRequiredPolicies.map((policy, index) =>
          index === 0 ? { ...policy, activation_precision_floor: 0.98 } : policy
        ),
      })
    ).toThrow(/policy drift/i)
    expect(() =>
      atomicUnitEmailExtractionFixturePackSchema.parse({
        ...pilotPack(),
        fixtures: [
          {
            ...pilotPack().fixtures[0],
            expected: { disposition: 'abstained', abstention_code: null },
          },
        ],
      })
    ).toThrow(/require a code/i)
    expect(() =>
      atomicUnitEmailExtractionFixturePackSchema.parse({
        ...pilotPack(),
        fixtures: [
          {
            ...pilotPack().fixtures[0],
            provenance: { ...pilotPack().fixtures[0].provenance, source: 'live_snapshot' },
          },
        ],
      })
    ).toThrow()
    expect(() =>
      atomicUnitEmailExtractionFixturePackSchema.parse({
        ...pilotPack(),
        fixtures: [
          {
            ...pilotPack().fixtures[0],
            recording: { ...pilotPack().fixtures[0].recording, basis_contexts: [] },
          },
        ],
      })
    ).toThrow()
    expect(() =>
      atomicUnitEmailExtractionFixturePackSchema.parse({
        ...pilotPack(),
        fixtures: [
          {
            ...pilotPack().fixtures[0],
            recording: {
              ...pilotPack().fixtures[0].recording,
              basis_contexts: [{ index: 1, sensitivity: 'normal', coordinate_space: 'clean_body' }],
            },
          },
        ],
      })
    ).toThrow(/align one-to-one/i)
    expect(() =>
      atomicUnitEmailExtractionFixturePackSchema.parse({
        ...pilotPack(),
        unexpected_activation_switch: true,
      })
    ).toThrow()
  })

  it('requires explicit sample strata and authenticated operational expectations', () => {
    const pack = pilotPack()
    const withoutSampleClass = { ...pack.fixtures[0] }
    Reflect.deleteProperty(withoutSampleClass, 'sample_class')
    expect(() =>
      atomicUnitEmailExtractionFixturePackSchema.parse({
        ...pack,
        fixtures: [withoutSampleClass],
      })
    ).toThrow()

    const withoutExpectations = { ...pack.fixtures[0] }
    Reflect.deleteProperty(withoutExpectations, 'evaluation_expectations')
    expect(() =>
      atomicUnitEmailExtractionFixturePackSchema.parse({
        ...pack,
        fixtures: [withoutExpectations],
      })
    ).toThrow()

    expect(() =>
      atomicUnitEmailExtractionFixturePackSchema.parse({
        ...pack,
        fixtures: [{ ...pack.fixtures[0], sample_class: 'negative' }],
      })
    ).toThrow(/positive.*candidate|other strata.*abstention/i)
    expect(() =>
      atomicUnitEmailExtractionFixturePackSchema.parse({
        ...pack,
        fixtures: [
          {
            ...pack.fixtures[0],
            evaluation_expectations: {
              ...pack.fixtures[0].evaluation_expectations,
              evidence_expected: false,
            },
          },
        ],
      })
    ).toThrow(/evidence expectation/i)
    expect(() =>
      atomicUnitEmailExtractionFixturePackSchema.parse({
        ...pack,
        fixtures: [
          {
            ...pack.fixtures[0],
            evaluation_expectations: {
              ...pack.fixtures[0].evaluation_expectations,
              contradiction_expected: true,
            },
          },
        ],
      })
    ).toThrow(/contradiction expectation/i)
  })
})

describe('atomicUnitEmailExtractionScopedActivationWaivers', () => {
  it('has no pre-authorized waivers and is frozen', () => {
    expect(atomicUnitEmailExtractionScopedActivationWaivers).toEqual([])
    expect(Object.isFrozen(atomicUnitEmailExtractionScopedActivationWaivers)).toBe(true)
  })

  it('never grants authority, even with a supplied historical waiver', () => {
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const address = 'erika.muster@example.invalid'
    const waiver = {
      waiver_key: 'synthetic.v1',
      authorized_by_ledger_decision: 'synthetic',
      prioritized_by_ledger_decision: 'synthetic',
      decided_on: '2026-01-01',
      tenant_id: tenantId,
      source_family: 'email_message' as const,
      sender_addresses_norm: [address],
    }
    for (const senderAddressNorm of [address, null]) {
      const source = { tenantId, sourceFamily: 'email_message', senderAddressNorm }
      expect(atomicUnitEmailExtractionScopedActivationPermits(source)).toBe(false)
      expect(atomicUnitEmailExtractionScopedActivationPermits(source, [waiver])).toBe(false)
    }
  })
})
