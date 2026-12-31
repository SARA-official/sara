import { describe, expect, it } from 'vitest'

import { EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY } from '../../src/services/atomic-units/EmailAtomicUnitMaterializationContract'

import {
  ATOMIC_UNIT_EMAIL_EXTRACTION_CANARY_EVIDENCE_SCHEMA,
  atomicUnitEmailExtractionCanaryEvidenceSchema,
  collectAtomicUnitEmailExtractionCanaryEvidence,
  hashAtomicUnitEmailExtractionCanaryEvidence,
  type AtomicUnitEmailExtractionCanaryEvidenceWithoutHash,
} from './AtomicUnitEmailExtractionCanaryContracts'

function withoutHash(): AtomicUnitEmailExtractionCanaryEvidenceWithoutHash {
  return {
    schema: ATOMIC_UNIT_EMAIL_EXTRACTION_CANARY_EVIDENCE_SCHEMA,
    canary_id: 'email-canary-window-001',
    source_family: 'email_message',
    captured_at: '2026-08-15T02:11:00.000Z',
    measurement_status: 'complete',
    outcome: 'passed',
    authority: {
      representative_evidence: false,
      formal_threshold_credit: false,
      rollout_mutation_allowed: false,
      promotion_allowed: false,
    },
    window: {
      started_at: '2026-08-15T02:00:00.000Z',
      ended_at: '2026-08-15T02:10:00.000Z',
    },
    binding: {
      tenant_scope_hash: '1'.repeat(64),
      build_identity_hash: '2'.repeat(64),
      fixture_pack_hash: '3'.repeat(64),
      scorecard_report_hash: '4'.repeat(64),
      scorecard_input_hash: '5'.repeat(64),
      capability_id: 'atomic-units.email-message-extraction',
      capability_version: '1.0.0',
      processing_revision: '6'.repeat(64),
      prompt_version: EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY.email_message,
      rollout_decision_id: '00000000-0000-4000-8000-000000000001',
      rollout_decision_hash: '7'.repeat(64),
      canonical_scorecard_id: '00000000-0000-4000-8000-000000000002',
      canonical_scorecard_hash: '8'.repeat(64),
      provider_model_identity_hash: '9'.repeat(64),
      source_snapshot_hash: 'a'.repeat(64),
      request_profile_hash: 'b'.repeat(64),
      manifest_hash: 'c'.repeat(64),
    },
    execution: {
      rollout_stage: 'canary_read',
      bounded_single_tenant: true,
      live_email_only: true,
      historical_backfill_enabled: false,
      model_calls: 3,
      external_provider_calls: 3,
      provider_attempts: 3,
      attempted_extractions: 3,
      completed_extractions: 3,
      candidate_extractions: 1,
      abstained_extractions: 2,
      failed_extractions: 0,
      validation_rejection_settlements: 0,
      critical_zero_events: 0,
      raw_source_content_persisted: false,
      prompts_persisted: false,
      raw_model_output_persisted: false,
      input_tokens: 300,
      output_tokens: 60,
      actual_cost_microunits: 20,
      budget_microunits: 100,
      within_budget: true,
    },
    review: {
      review_evidence_hash: 'd'.repeat(64),
      reviewed_extractions: 3,
      correct_candidate_extractions: 1,
      correct_abstentions: 2,
      false_abstentions: 0,
      invalid_evidence_candidates: 0,
      contradiction_preservation_failures: 0,
    },
  }
}

function evidence(overrides: Record<string, unknown> = {}) {
  const base = { ...withoutHash(), ...overrides }
  return { ...base, evidence_hash: hashAtomicUnitEmailExtractionCanaryEvidence(base) }
}

describe('AtomicUnitEmailExtractionCanaryContracts', () => {
  it('collects only an exact, hash-bound model-calling canary and deeply freezes it', () => {
    const value = evidence()
    const collected = collectAtomicUnitEmailExtractionCanaryEvidence({
      value,
      expected: {
        canary_id: value.canary_id,
        source_family: value.source_family,
        binding: value.binding,
      },
    })

    expect(collected).toEqual(value)
    expect(Object.isFrozen(collected)).toBe(true)
    expect(Object.isFrozen(collected.binding)).toBe(true)
    expect(Object.isFrozen(collected.execution)).toBe(true)
    expect(collected.execution.raw_model_output_persisted).toBe(false)
    expect(collected).not.toHaveProperty('raw_model_output')
    expect(collected.authority).toEqual({
      representative_evidence: false,
      formal_threshold_credit: false,
      rollout_mutation_allowed: false,
      promotion_allowed: false,
    })
  })

  it.each([
    ['zero model calls', { model_calls: 0 }],
    ['provider mismatch', { external_provider_calls: 2 }],
    ['attempt mismatch', { provider_attempts: 2 }],
    ['extraction mismatch', { attempted_extractions: 4 }],
    ['completion mismatch', { completed_extractions: 2 }],
    ['missing input usage', { input_tokens: 2 }],
    ['budget overrun', { actual_cost_microunits: 101 }],
  ])('rejects %s', (_name, executionOverride) => {
    const base = withoutHash()
    const value = evidence({ execution: { ...base.execution, ...executionOverride } })
    expect(() => atomicUnitEmailExtractionCanaryEvidenceSchema.parse(value)).toThrow()
  })

  it.each([
    ['wrong stage', { rollout_stage: 'shadow' }],
    ['backfill enabled', { historical_backfill_enabled: true }],
    ['raw source retained', { raw_source_content_persisted: true }],
    ['prompt retained', { prompts_persisted: true }],
    ['raw output retained', { raw_model_output_persisted: true }],
    ['validation rejection', { validation_rejection_settlements: 1 }],
    ['critical zero', { critical_zero_events: 1 }],
  ])('rejects the fail-closed execution violation: %s', (_name, executionOverride) => {
    const base = withoutHash()
    const value = evidence({ execution: { ...base.execution, ...executionOverride } })
    expect(() => atomicUnitEmailExtractionCanaryEvidenceSchema.parse(value)).toThrow()
  })

  it('retains failed and incomplete evidence without granting authority', () => {
    const base = withoutHash()
    const failed = evidence({
      measurement_status: 'incomplete',
      outcome: 'failed',
      execution: {
        ...base.execution,
        model_calls: 0,
        external_provider_calls: 0,
        provider_attempts: 1,
        attempted_extractions: 1,
        completed_extractions: 0,
        candidate_extractions: 0,
        abstained_extractions: 0,
        failed_extractions: 1,
        validation_rejection_settlements: 1,
        critical_zero_events: 1,
        raw_source_content_persisted: true,
        prompts_persisted: true,
        raw_model_output_persisted: true,
        input_tokens: 0,
        output_tokens: 0,
        actual_cost_microunits: null,
        within_budget: false,
      },
      review: {
        ...base.review,
        reviewed_extractions: 0,
        correct_candidate_extractions: 0,
        correct_abstentions: 0,
      },
    })

    expect(atomicUnitEmailExtractionCanaryEvidenceSchema.parse(failed)).toMatchObject({
      measurement_status: 'incomplete',
      outcome: 'failed',
      authority: { rollout_mutation_allowed: false, promotion_allowed: false },
    })
  })

  it('rejects a passed outcome with incomplete evidence and a failed outcome without a signal', () => {
    expect(() =>
      atomicUnitEmailExtractionCanaryEvidenceSchema.parse(
        evidence({ measurement_status: 'incomplete' })
      )
    ).toThrow(/passing email canary evidence is incomplete/i)
    expect(() =>
      atomicUnitEmailExtractionCanaryEvidenceSchema.parse(evidence({ outcome: 'failed' }))
    ).toThrow(/lacks a failure signal/i)
  })

  it.each([
    ['false abstention', { false_abstentions: 1 }],
    ['invalid evidence', { invalid_evidence_candidates: 1 }],
    ['contradiction loss', { contradiction_preservation_failures: 1 }],
    ['review count mismatch', { reviewed_extractions: 2 }],
    ['candidate review mismatch', { correct_candidate_extractions: 0 }],
    ['abstention review mismatch', { correct_abstentions: 1 }],
  ])('rejects the review violation: %s', (_name, reviewOverride) => {
    const base = withoutHash()
    const value = evidence({ review: { ...base.review, ...reviewOverride } })
    expect(() => atomicUnitEmailExtractionCanaryEvidenceSchema.parse(value)).toThrow()
  })

  it('rejects stale hashes and all unexpected fields', () => {
    expect(() =>
      atomicUnitEmailExtractionCanaryEvidenceSchema.parse({
        ...evidence(),
        evidence_hash: 'f'.repeat(64),
      })
    ).toThrow(/hash is stale/i)
    expect(() =>
      atomicUnitEmailExtractionCanaryEvidenceSchema.parse({
        ...evidence(),
        raw_email_body: 'private',
      })
    ).toThrow()
  })

  it('rejects family, capability, prompt, and expected-identity drift', () => {
    const base = withoutHash()
    const wrongCapability = evidence({
      binding: { ...base.binding, capability_id: 'atomic-units.email-thread-extraction' },
    })
    expect(() => atomicUnitEmailExtractionCanaryEvidenceSchema.parse(wrongCapability)).toThrow(
      /capability does not match/i
    )
    const wrongPrompt = evidence({
      binding: {
        ...base.binding,
        prompt_version: EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY.email_thread,
      },
    })
    expect(() => atomicUnitEmailExtractionCanaryEvidenceSchema.parse(wrongPrompt)).toThrow(
      /prompt version/i
    )

    const value = evidence()
    expect(() =>
      collectAtomicUnitEmailExtractionCanaryEvidence({
        value,
        expected: { ...value, canary_id: 'different-canary' },
      })
    ).toThrow()
  })

  it('rejects invalid measurement chronology', () => {
    const base = withoutHash()
    expect(() =>
      atomicUnitEmailExtractionCanaryEvidenceSchema.parse(
        evidence({
          window: {
            ...base.window,
            ended_at: base.window.started_at,
          },
        })
      )
    ).toThrow(/window must end after/i)
    expect(() =>
      atomicUnitEmailExtractionCanaryEvidenceSchema.parse(
        evidence({ captured_at: '2026-08-15T02:05:00.000Z' })
      )
    ).toThrow(/cannot be captured before/i)
  })

  it('hashes canonically regardless of object-key order', () => {
    const first = withoutHash()
    const reordered = Object.fromEntries(Object.entries(first).reverse())
    expect(hashAtomicUnitEmailExtractionCanaryEvidence(first)).toBe(
      hashAtomicUnitEmailExtractionCanaryEvidence(
        reordered as AtomicUnitEmailExtractionCanaryEvidenceWithoutHash
      )
    )
  })
})
