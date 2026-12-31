import { describe, expect, it, vi } from 'vitest'
vi.mock('../../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService', () => ({
  materializeGovernedChatCandidate: vi.fn(), createChatRegistry: vi.fn(), readSourceContext: vi.fn(),
}))
import { researchSourceCandidate } from './ResearchContactKnowledge'
import { validateAtomicUnitCandidate } from '../../atomic-units/AtomicUnitCandidateValidator'
import { evidenceRefAddress, type AtomicEvidenceRefV1 } from '../../atomic-units/AtomicUnitTypes'

const tenantId = '00000000-0000-4000-8000-000000000001'
const evidence: AtomicEvidenceRefV1 = {
  object: { tenant_id: tenantId, object_type: 'asset_version', object_id: '11111111-1111-4111-8111-111111111111' },
  source_version: '1', source_hash: 'a'.repeat(64), quote: 'TEST 1.78 1800 works with TEST Company.',
  locator: { type: 'structured_field', field_path: ['source_text'] }, role: 'supporting',
  observed_at: '2026-11-09T17:00:00.000Z', visibility_scope: 'scope', sensitivity: 'normal',
  trust_tier: 'untrusted', allowed_use: ['candidate_generation', 'context', 'memory'],
  provenance: { source: 'document', form: 'literal', origin: 'background_run' },
}
const input = { tenantId, runId: '22222222-2222-4222-8222-222222222222',
  findingId: '33333333-3333-4333-8333-333333333333', objectType: 'contact' as const,
  objectId: '44444444-4444-4444-8444-444444444444', quote: evidence.quote!, evidence }
const context = { expected_tenant_id: tenantId, mode: 'activation' as const,
  subject_resolution: 'resolved' as const, scope_resolution: 'resolved' as const,
  coverage: 'complete' as const, confirmation: 'unreviewed' as const,
  actor_competent: true, policy_gate_satisfied: true,
  evidence: { [evidenceRefAddress(evidence)]: { source_class: 'source_explicit' as const,
    freshness: 'current' as const, source_lineage: evidence.source_hash!, no_ai_usage: false, locator_valid: true } },
}

describe('literal research knowledge through the existing unit contract', () => {
  it.each(['contact', 'company'] as const)('accepts an exact source observation about %s with existing label/authority policy', objectType => {
    const candidate = researchSourceCandidate({ ...input, objectType })
    const admitted = validateAtomicUnitCandidate(candidate, context)
    expect(admitted.ok, JSON.stringify(admitted)).toBe(true)
    expect(candidate.meaning.value).toEqual({ type: 'string', value: evidence.quote })
    expect(candidate.evidence_refs[0]!.provenance).toEqual(evidence.provenance)
    expect(candidate.origin.kind).toBe('deterministic')
    expect(candidate.origin_run).toBeUndefined()
    expect(candidate.origin_turn).toBeUndefined()
  })

  it('keeps repeated research run bookkeeping out of fingerprint meaning', () => {
    const first = researchSourceCandidate(input)
    const second = researchSourceCandidate({ ...input, runId: '55555555-5555-4555-8555-555555555555' })
    expect(second.id).not.toBe(first.id)
    expect(second.meaning).toEqual(first.meaning)
    expect(second.scopes).toEqual(first.scopes)
  })

  it('preserves a different sourced value as different meaning, without rewriting a CRM field', () => {
    const changed = researchSourceCandidate({ ...input, quote: 'TEST 1.78 1800: another sourced phone.' })
    expect(changed.meaning.value).not.toEqual(researchSourceCandidate(input).meaning.value)
    expect(changed.meaning.label).toEqual({ key: 'chat.source_fact', version: 3 })
  })

  it('fails closed when the existing authority layer marks the source NoAI or the evidence stale', () => {
    const candidate = researchSourceCandidate(input)
    expect(validateAtomicUnitCandidate(candidate, { ...context,
      evidence: { [evidenceRefAddress(evidence)]: { ...context.evidence[evidenceRefAddress(evidence)]!, no_ai_usage: true } },
    }).ok).toBe(false)
    expect(validateAtomicUnitCandidate(candidate, { ...context,
      evidence: { [evidenceRefAddress(evidence)]: { ...context.evidence[evidenceRefAddress(evidence)]!, freshness: 'expired' } },
    }).ok).toBe(false)
  })
})
