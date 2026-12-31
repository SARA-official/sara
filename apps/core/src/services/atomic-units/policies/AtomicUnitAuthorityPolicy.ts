import type {
  AuthorityDecision,
  AuthorityInput,
  AuthorityPolicy,
  AtomicUnitCandidateV1,
  CanonicalStateRole,
  ProducerIdentity,
  SourceClass,
  UnitType,
} from '../AtomicUnitTypes'
import { CHAT_MEMORY_AGREEMENT_PRODUCER } from '../AtomicUnitTypes'

export const ATOMIC_UNIT_CHAT_EXPLICIT_MATERIALIZATION_LABELS = Object.freeze([
  'chat.current_goal',
  'chat.confirmed_decision',
  'chat.user_correction',
  'chat.stable_constraint',
  'chat.open_question',
  'chat.commitment',
  'chat.pending_action',
  'chat.terminology',
] as const)

export const ATOMIC_UNIT_CHAT_EXPLICIT_MATERIALIZATION_POLICY_ID =
  'chat-explicit-materializer-v1' as const

export const ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_POLICY_ID = 'chat-explicit-preference-v1' as const
export const ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_LABELS = Object.freeze([
  'user.communication_preference', 'user.terminology_preference',
  'user.scheduling_preference', 'user.weekly_priority',
] as const)

export const ATOMIC_UNIT_SARA_WORKING_NOTE_POLICY_ID = 'sara-working-note-v1' as const
export const ATOMIC_UNIT_SARA_WORKING_NOTE_LABEL = 'sara.working_note' as const

/**
 * Shape alone grants no authority. The candidate validator additionally requires the server-owned
 * semantic and live-run attestations for this exact producer/subject/scope tuple.
 */
export function isSaraWorkingNoteCandidate(candidate: AtomicUnitCandidateV1): boolean {
  const subject = candidate.meaning.subject
  const primary = candidate.scopes.primary
  return candidate.meaning.label.key === ATOMIC_UNIT_SARA_WORKING_NOTE_LABEL &&
    subject.object_type === 'tenant' && subject.object_id === candidate.tenant_id &&
    primary.class === 'tenant' && primary.ref.object_type === 'tenant' &&
    primary.ref.object_id === candidate.tenant_id &&
    candidate.persistence_intent === 'cross_scope_candidate' &&
    candidate.origin.key === ATOMIC_UNIT_SARA_WORKING_NOTE_POLICY_ID &&
    (candidate.origin.kind === 'model' || candidate.origin.kind === 'deterministic')
}

/** Shape alone grants no authority; the caller must also verify the persisted user quote. */
export function isExplicitChatPreferenceCandidate(candidate: AtomicUnitCandidateV1): boolean {
  return candidate.origin.kind === 'deterministic' &&
    candidate.origin.key === ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_POLICY_ID &&
    (ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_LABELS as readonly string[]).includes(candidate.meaning.label.key) &&
    candidate.meaning.subject.object_type === 'user' && candidate.scopes.primary.class === 'user' &&
    candidate.scopes.primary.ref.object_type === 'user' &&
    candidate.scopes.primary.ref.object_id === candidate.meaning.subject.object_id &&
    candidate.persistence_intent === 'cross_scope_candidate'
}

/** A session note is SARA's observation about this thread, never owner knowledge. */
export function isSaraChatNoteCandidate(candidate: AtomicUnitCandidateV1): boolean {
  const qualifiers = candidate.meaning.qualifiers
  const unconfirmedAgreement = candidate.origin.kind === 'deterministic' &&
    candidate.origin.key === CHAT_MEMORY_AGREEMENT_PRODUCER && qualifiers.schema_id === 'agreement.v1' &&
    qualifiers.fields.confirmation === 'unconfirmed' &&
    qualifiers.fields.confirmed_by_class !== 'owner' && qualifiers.fields.confirmed_by_class !== 'owner_attributed'
  const runEvidence = (ref: AtomicUnitCandidateV1['evidence_refs'][number]) =>
    ref.object.tenant_id === candidate.tenant_id && ref.object.object_type === 'chat_run' &&
    ref.object.object_id === candidate.origin_run?.object_id && ref.locator.type === 'whole_object' &&
    ref.provenance?.source === 'sara' && ref.provenance.form === 'inferred'
  const historicalSplit = candidate.limitations.some(item => item.detail === 'HISTORICAL_SCRATCHPAD_SPLIT')
  const quotedContext = (ref: AtomicUnitCandidateV1['evidence_refs'][number]) =>
    ref.object.tenant_id === candidate.tenant_id && ref.role === 'contextual' &&
    ref.locator.type === 'text_span' && Boolean(ref.quote?.trim()) &&
    ref.locator.segment_ref.tenant_id === candidate.tenant_id &&
    ref.locator.segment_ref.object_type === ref.object.object_type &&
    ref.locator.segment_ref.object_id === ref.object.object_id &&
    ref.locator.start_offset >= 0 && ref.locator.end_offset - ref.locator.start_offset === ref.quote!.length &&
    Boolean(ref.source_hash && ref.source_version) &&
    (ref.provenance?.form === 'inferred' ||
      (unconfirmedAgreement && ref.provenance?.form === 'literal' && ref.object.object_type === 'chat_message')) &&
    ['chat', 'proactive_wake'].includes(ref.provenance.origin ?? '') &&
    ((historicalSplit && ref.object.object_type === 'atomic_unit' && ref.provenance.source === 'sara' && ref.provenance.object_type === 'atomic_unit') ||
      (ref.object.object_type === 'email_message' && ref.provenance.source === 'mail') ||
      (ref.object.object_type === 'asset' && ref.provenance.source === 'document') ||
      (ref.object.object_type === 'chat_run' && ['tool', 'web'].includes(ref.provenance.source)) ||
      (ref.object.object_type === 'chat_message' && ['owner', 'sara', 'agent'].includes(ref.provenance.source)))
  const proactiveNote = candidate.evidence_refs.some(ref => runEvidence(ref) && ref.provenance?.origin === 'proactive_wake')
  return candidate.meaning.label.key === 'sara.chat_note' && candidate.meaning.label.version === 1 &&
    candidate.meaning.unit_type === 'observation' && candidate.meaning.subject.object_type === 'chat_thread' &&
    candidate.scopes.primary.class === 'thread' && candidate.scopes.primary.ref.object_type === 'chat_thread' &&
    candidate.meaning.subject.object_id === candidate.scopes.primary.ref.object_id &&
    candidate.scopes.additional.length === 0 && candidate.persistence_intent === 'thread_scoped' &&
    (unconfirmedAgreement || (candidate.origin.kind === 'model' && candidate.origin.key === 'sara-chat-note-v1')) &&
    candidate.origin_run?.object_type === 'chat_run' && candidate.origin_turn?.object_type === 'chat_turn' &&
    candidate.source_refs.some(ref => ref.object.object_type === 'chat_turn' && ref.object.object_id === candidate.origin_turn?.object_id) &&
    candidate.source_refs.every(ref => quotedContext(ref) || (historicalSplit && ref.object.tenant_id === candidate.tenant_id &&
      ref.role === 'contextual' && ref.locator.type === 'whole_object' && ref.provenance?.source === 'sara' &&
      ref.provenance.object_type === 'atomic_unit' && ref.provenance.form === 'inferred' && ref.provenance.origin === 'proactive_wake' &&
      Boolean(ref.source_hash && ref.source_version)) || (ref.object.object_type === 'chat_run' && ref.object.object_id === candidate.origin_run?.object_id) ||
      (ref.object.object_type === 'chat_turn' && ref.object.object_id === candidate.origin_turn?.object_id) ||
      // Mail lineage describes B's observation; it can never replace the SARA-run evidence below.
      (proactiveNote && ref.object.tenant_id === candidate.tenant_id && ref.object.object_type === 'email_message' &&
        ref.role === 'contextual' && ref.locator.type === 'whole_object' &&
        ref.provenance?.source === 'mail' && ref.provenance.form === 'inferred' &&
        ref.provenance.origin === 'proactive_wake')) &&
    candidate.evidence_refs.some(runEvidence) &&
    candidate.evidence_refs.every(ref => runEvidence(ref) || quotedContext(ref))
}

const policies = [
  policy('sara-chat-note-v1', ['model_inferred'], ['model_inferred'], 'observation_only', 'none', 'abstain'),
  policy(
    'chat-memory-agreement-v1',
    ['source_explicit', 'user_confirmed', 'user_attributed'],
    ['user_confirmed', 'user_attributed'],
    'no_canonical_mapping',
    'competent_actor',
    'abstain'
  ),
  policy(
    'canonical-current-v1',
    ['canonical_source', 'coreengine_result'],
    ['canonical_source', 'coreengine_result'],
    'canonical_current',
    'none',
    'contested'
  ),
  policy(
    'proposed-change-v1',
    ['user_explicit', 'user_confirmed', 'source_explicit', 'model_inferred'],
    ['user_confirmed', 'user_explicit'],
    'proposed_change',
    'competent_actor',
    'needs_review'
  ),
  policy(
    'source-observation-v1',
    [
      'provider_structured',
      'tenant_internal_structured',
      'source_explicit',
      'corroborated_observation',
      'model_inferred',
    ],
    [
      'provider_structured',
      'tenant_internal_structured',
      'source_explicit',
      'corroborated_observation',
    ],
    'observation_only',
    'none',
    'abstain'
  ),
  policy(
    'visual-observation-v1',
    ['source_explicit', 'corroborated_observation', 'model_inferred'],
    ['source_explicit', 'corroborated_observation'],
    'observation_only',
    'none',
    'needs_review'
  ),
  policy(
    'thread-semantic-v1',
    ['user_explicit', 'user_confirmed', 'source_explicit', 'model_inferred'],
    // `source_explicit` became decisive in quality wave 2 (owner decision
    //): the shared person.* vocabulary is now also produced from emails, where the
    // explicit statement is the SENDER's own ("meine Katze Minka ..."), classed source_explicit.
    // The sender is exactly as decisive about their own life as the user is in chat. Chat
    // outcomes are unchanged — chat evidence is user_explicit, decisive before and after.
    ['user_confirmed', 'user_explicit', 'source_explicit'],
    'no_canonical_mapping',
    'competent_actor',
    'abstain'
  ),
  policy(
    'email-semantic-v1',
    ['source_explicit'],
    ['source_explicit'],
    'observation_only',
    'none',
    'abstain'
  ),
  policy(
    ATOMIC_UNIT_CHAT_EXPLICIT_MATERIALIZATION_POLICY_ID,
    ['user_explicit', 'user_confirmed'],
    ['user_explicit', 'user_confirmed'],
    'no_canonical_mapping',
    'competent_actor',
    'abstain'
  ),
  policy(
    'memory-preference-v1',
    ['user_explicit', 'user_confirmed', 'corroborated_observation'],
    ['user_confirmed', 'user_explicit'],
    'no_canonical_mapping',
    'memory_firewall',
    'needs_review'
  ),
  policy(
    ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_POLICY_ID,
    ['user_explicit'], ['user_explicit'], 'no_canonical_mapping', 'competent_actor', 'abstain'
  ),
  policy(
    ATOMIC_UNIT_SARA_WORKING_NOTE_POLICY_ID,
    ['user_explicit', 'model_inferred'],
    ['user_explicit', 'model_inferred'],
    // The materializer owns the semantic head; this is never canonical business state.
    'observation_only',
    'none',
    'abstain'
  ),
  policy(
    'relationship-observation-v1',
    [
      'provider_structured',
      'tenant_internal_structured',
      'user_explicit',
      'user_confirmed',
      'source_explicit',
      'model_inferred',
    ],
    ['provider_structured', 'tenant_internal_structured', 'user_confirmed'],
    'observation_only',
    'none',
    'needs_review'
  ),
] as const

export interface ExplicitChatMaterializationAuthorityInput extends AuthorityInput {
  readonly label_key: string
  readonly unit_type: UnitType
  readonly origin_kind: ProducerIdentity['kind']
  /** True only when the source reader matched the exact persisted user message. */
  readonly explicit_user_source: boolean
  readonly subject_resolution?: 'resolved' | 'ambiguous' | 'missing'
  readonly scope_resolution?: 'resolved' | 'ambiguous' | 'missing'
  readonly sensitive?: boolean
  readonly credential_detected?: boolean
  readonly secret_value_detected?: boolean
}

/**
 * Authority boundary for the first real chat materializer cell.
 *
 * The extractor may interpret a user message, but it can never provide
 * authority by itself. Only the exact authenticated user source can do that.
 */
export function evaluateExplicitChatMaterializationAuthority(
  input: ExplicitChatMaterializationAuthorityInput
): AuthorityDecision {
  const base = {
    authority_policy_id: ATOMIC_UNIT_CHAT_EXPLICIT_MATERIALIZATION_POLICY_ID,
    authority_policy_version: 1,
  } as const

  if (
    !(ATOMIC_UNIT_CHAT_EXPLICIT_MATERIALIZATION_LABELS as readonly string[]).includes(
      input.label_key
    )
  ) {
    return { ...base, decision: 'abstain', head_action: 'none', reason_codes: ['policy_denied'] }
  }
  if (input.unit_type === 'relationship') {
    return { ...base, decision: 'abstain', head_action: 'none', reason_codes: ['policy_denied'] }
  }
  if (input.subject_resolution !== 'resolved') {
    return {
      ...base,
      decision: 'abstain',
      head_action: 'none',
      reason_codes: ['ambiguous_subject'],
    }
  }
  if (input.scope_resolution !== 'resolved') {
    return { ...base, decision: 'abstain', head_action: 'none', reason_codes: ['ambiguous_scope'] }
  }
  if (input.sensitive || input.credential_detected || input.secret_value_detected) {
    return {
      ...base,
      decision: 'abstain',
      head_action: 'none',
      reason_codes: ['sensitivity_review_required'],
    }
  }
  if (!input.explicit_user_source) {
    return {
      ...base,
      decision: 'abstain',
      head_action: 'none',
      reason_codes: ['confirmation_required'],
    }
  }
  if (input.origin_kind === 'dossier_adapter') {
    return { ...base, decision: 'abstain', head_action: 'none', reason_codes: ['policy_denied'] }
  }
  if (
    input.source_classes.some(
      (sourceClass) => sourceClass !== 'user_explicit' && sourceClass !== 'user_confirmed'
    )
  ) {
    return { ...base, decision: 'abstain', head_action: 'none', reason_codes: ['policy_denied'] }
  }

  return evaluateAtomicUnitAuthority(
    getAtomicUnitAuthorityPolicy(ATOMIC_UNIT_CHAT_EXPLICIT_MATERIALIZATION_POLICY_ID)!,
    input
  )
}

export const ATOMIC_UNIT_AUTHORITY_POLICIES: ReadonlyMap<string, AuthorityPolicy> = new Map(
  policies.map((entry) => [entry.id, Object.freeze(entry)])
)

export function getAtomicUnitAuthorityPolicy(id: string): AuthorityPolicy | undefined {
  return ATOMIC_UNIT_AUTHORITY_POLICIES.get(id)
}

export function evaluateAtomicUnitAuthority(
  policy: AuthorityPolicy,
  input: AuthorityInput
): AuthorityDecision {
  const base = {
    authority_policy_id: policy.id,
    authority_policy_version: policy.version,
  } as const

  if (
    input.freshness.some(
      (state) => state === 'expired' || state === 'retracted' || state === 'deleted'
    )
  ) {
    return { ...base, decision: 'reject', head_action: 'none', reason_codes: ['source_blocked'] }
  }
  if (
    input.freshness.length === 0 ||
    input.freshness.some((state) => state === 'unknown' || state === 'stale')
  ) {
    return { ...base, decision: 'abstain', head_action: 'none', reason_codes: ['evidence_stale'] }
  }
  if (input.source_classes.length === 0) {
    return { ...base, decision: 'abstain', head_action: 'none', reason_codes: ['evidence_missing'] }
  }
  if (
    input.source_classes.some((sourceClass) => !policy.allowed_source_classes.includes(sourceClass))
  ) {
    return { ...base, decision: 'reject', head_action: 'none', reason_codes: ['policy_denied'] }
  }
  if (
    !input.source_classes.some((sourceClass) =>
      policy.decisive_source_classes.includes(sourceClass)
    )
  ) {
    return {
      ...base,
      decision: 'abstain',
      head_action: 'none',
      reason_codes: ['confirmation_required'],
    }
  }
  if (input.confirmation === 'user_rejected') {
    return { ...base, decision: 'reject', head_action: 'none', reason_codes: ['policy_denied'] }
  }
  if (
    (policy.confirmation_policy === 'memory_firewall' ||
      policy.confirmation_policy === 'human_review') &&
    !input.policy_gate_satisfied
  ) {
    return {
      ...base,
      decision: 'needs_review',
      head_action: 'none',
      reason_codes: ['confirmation_required'],
    }
  }
  if (policy.confirmation_policy === 'competent_actor' && !input.actor_competent) {
    return {
      ...base,
      decision: 'needs_review',
      head_action: 'none',
      reason_codes: ['confirmation_required'],
    }
  }
  if (input.authority_tied) {
    const decision = policy.tie_outcome === 'needs_review' ? 'needs_review' : 'abstain'
    const headAction = policy.tie_outcome === 'contested' ? 'contest' : 'none'
    return { ...base, decision, head_action: headAction, reason_codes: ['authority_tied'] }
  }
  if (
    policy.canonical_state_role === 'canonical_current' &&
    input.canonical_state_current === false
  ) {
    return {
      ...base,
      decision: 'abstain',
      head_action: 'none',
      reason_codes: ['canonical_state_uncertain'],
    }
  }
  if (input.temporal_applicability === 'unknown') {
    return {
      ...base,
      decision: 'abstain',
      head_action: 'none',
      reason_codes: ['condition_unknown'],
    }
  }
  if (
    input.temporal_applicability === 'expired' ||
    input.temporal_applicability === 'condition_failed'
  ) {
    return { ...base, decision: 'reject', head_action: 'none', reason_codes: ['invalid_condition'] }
  }
  if (
    input.temporal_applicability === 'conditional_pending' ||
    input.temporal_applicability === 'future'
  ) {
    return { ...base, decision: 'activate_conditional', head_action: 'preserve', reason_codes: [] }
  }

  return {
    ...base,
    decision: 'activate',
    head_action: headActionFor(policy.canonical_state_role),
    reason_codes: [],
  }
}

function policy(
  id: string,
  allowedSourceClasses: readonly SourceClass[],
  decisiveSourceClasses: readonly SourceClass[],
  canonicalStateRole: CanonicalStateRole,
  confirmationPolicy: AuthorityPolicy['confirmation_policy'],
  tieOutcome: AuthorityPolicy['tie_outcome']
): AuthorityPolicy {
  return {
    id,
    version: 1,
    allowed_source_classes: allowedSourceClasses,
    decisive_source_classes: decisiveSourceClasses,
    canonical_state_role: canonicalStateRole,
    confirmation_policy: confirmationPolicy,
    tie_outcome: tieOutcome,
  }
}

function headActionFor(role: CanonicalStateRole): AuthorityDecision['head_action'] {
  if (role === 'canonical_current') return 'select'
  if (role === 'proposed_change') return 'coexist'
  if (role === 'observation_only') return 'preserve'
  return 'historical_only'
}
