import { describe, expect, it } from 'vitest'
import {
  ATOMIC_UNIT_SARA_WORKING_NOTE_POLICY_ID,
  evaluateAtomicUnitAuthority,
  evaluateExplicitChatMaterializationAuthority,
  getAtomicUnitAuthorityPolicy,
} from './AtomicUnitAuthorityPolicy'

describe('Atomic Unit authority policy', () => {
  it('allows only canonical authority to activate canonical current state', () => {
    const policy = getAtomicUnitAuthorityPolicy('canonical-current-v1')!
    expect(
      evaluateAtomicUnitAuthority(policy, {
        source_classes: ['canonical_source'],
        freshness: ['current'],
        confirmation: 'unreviewed',
        temporal_applicability: 'current',
        actor_competent: false,
        canonical_state_current: true,
      })
    ).toMatchObject({ decision: 'activate', head_action: 'select' })
    expect(
      evaluateAtomicUnitAuthority(policy, {
        source_classes: ['model_inferred'],
        freshness: ['current'],
        confirmation: 'user_confirmed',
        temporal_applicability: 'current',
        actor_competent: true,
      })
    ).toMatchObject({ decision: 'reject', reason_codes: ['policy_denied'] })
  })

  it('does not resolve authority from confidence or arrival order', () => {
    const policy = getAtomicUnitAuthorityPolicy('proposed-change-v1')!
    expect(
      evaluateAtomicUnitAuthority(policy, {
        source_classes: ['user_explicit'],
        freshness: ['current'],
        confirmation: 'user_confirmed',
        temporal_applicability: 'current',
        actor_competent: true,
        authority_tied: true,
      })
    ).toMatchObject({ decision: 'needs_review', reason_codes: ['authority_tied'] })
  })

  it('requires Memory Firewall review for durable preference authority', () => {
    const policy = getAtomicUnitAuthorityPolicy('memory-preference-v1')!
    expect(
      evaluateAtomicUnitAuthority(policy, {
        source_classes: ['user_explicit'],
        freshness: ['current'],
        confirmation: 'user_confirmed',
        temporal_applicability: 'current',
        actor_competent: true,
      })
    ).toMatchObject({ decision: 'needs_review', reason_codes: ['confirmation_required'] })
  })

  it('keeps verified SARA working notes advisory while admitting their semantic head', () => {
    const policy = getAtomicUnitAuthorityPolicy(ATOMIC_UNIT_SARA_WORKING_NOTE_POLICY_ID)!
    expect(policy).toMatchObject({
      allowed_source_classes: ['user_explicit', 'model_inferred'],
      decisive_source_classes: ['user_explicit', 'model_inferred'],
      canonical_state_role: 'observation_only',
      confirmation_policy: 'none',
    })
    expect(evaluateAtomicUnitAuthority(policy, {
      source_classes: ['model_inferred'],
      freshness: ['current'],
      confirmation: 'unreviewed',
      temporal_applicability: 'current',
      actor_competent: false,
      canonical_state_current: false,
    })).toMatchObject({ decision: 'activate', head_action: 'preserve' })
  })

  it('allows only current source-explicit evidence under email semantic authority', () => {
    const policy = getAtomicUnitAuthorityPolicy('email-semantic-v1')!
    expect(policy).toMatchObject({
      id: 'email-semantic-v1',
      version: 1,
      allowed_source_classes: ['source_explicit'],
      decisive_source_classes: ['source_explicit'],
      canonical_state_role: 'observation_only',
      confirmation_policy: 'none',
      tie_outcome: 'abstain',
    })
    expect(
      evaluateAtomicUnitAuthority(policy, {
        source_classes: ['source_explicit'],
        freshness: ['current'],
        confirmation: 'unreviewed',
        temporal_applicability: 'current',
        actor_competent: false,
      })
    ).toMatchObject({
      authority_policy_id: 'email-semantic-v1',
      authority_policy_version: 1,
      decision: 'activate',
      head_action: 'preserve',
    })
    expect(
      evaluateAtomicUnitAuthority(policy, {
        source_classes: ['model_inferred'],
        freshness: ['current'],
        confirmation: 'system_confirmed',
        temporal_applicability: 'current',
        actor_competent: true,
      })
    ).toMatchObject({ decision: 'reject', reason_codes: ['policy_denied'] })
  })

  it('abstains from tied email semantic authority', () => {
    const policy = getAtomicUnitAuthorityPolicy('email-semantic-v1')!
    expect(
      evaluateAtomicUnitAuthority(policy, {
        source_classes: ['source_explicit'],
        freshness: ['current'],
        confirmation: 'system_confirmed',
        temporal_applicability: 'current',
        actor_competent: true,
        authority_tied: true,
      })
    ).toMatchObject({
      decision: 'abstain',
      head_action: 'none',
      reason_codes: ['authority_tied'],
    })
  })

  it('activates only the exact explicit chat materialization cell', () => {
    const base = {
      source_classes: ['user_explicit'] as const,
      freshness: ['current'] as const,
      confirmation: 'unreviewed' as const,
      temporal_applicability: 'current' as const,
      actor_competent: true,
      label_key: 'chat.current_goal',
      unit_type: 'state' as const,
      origin_kind: 'extractor' as const,
      explicit_user_source: true,
      subject_resolution: 'resolved' as const,
      scope_resolution: 'resolved' as const,
    }
    expect(evaluateExplicitChatMaterializationAuthority(base)).toMatchObject({
      decision: 'activate',
      head_action: 'historical_only',
    })

    expect(
      evaluateExplicitChatMaterializationAuthority({
        ...base,
        label_key: 'chat.active_object',
        unit_type: 'relationship',
      })
    ).toMatchObject({ decision: 'abstain', reason_codes: ['policy_denied'] })
  })

  it.each([
    { origin_kind: 'dossier_adapter' as const, reason: 'policy_denied' as const },
    { explicit_user_source: false, reason: 'confirmation_required' as const },
    { sensitive: true, reason: 'sensitivity_review_required' as const },
    { credential_detected: true, reason: 'sensitivity_review_required' as const },
    { secret_value_detected: true, reason: 'sensitivity_review_required' as const },
    { subject_resolution: 'ambiguous' as const, reason: 'ambiguous_subject' as const },
    { scope_resolution: 'missing' as const, reason: 'ambiguous_scope' as const },
    { source_classes: ['model_inferred'] as const, reason: 'policy_denied' as const },
  ])('abstains from unsafe explicit-chat materialization: $reason', (override) => {
    const result = evaluateExplicitChatMaterializationAuthority({
      source_classes: ['user_explicit'],
      freshness: ['current'],
      confirmation: 'unreviewed',
      temporal_applicability: 'current',
      actor_competent: true,
      label_key: 'chat.current_goal',
      unit_type: 'state',
      origin_kind: 'extractor',
      explicit_user_source: true,
      subject_resolution: 'resolved',
      scope_resolution: 'resolved',
      ...override,
    })
    expect(result).toMatchObject({ decision: 'abstain', reason_codes: [override.reason] })
  })
})
