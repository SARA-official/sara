import { z } from 'zod'
import { getAtomicLabelDefinition } from './AtomicLabelRegistry'
import {
  AtomicUnitCandidateV1Schema,
  CHAT_MEMORY_AGREEMENT_PRODUCER,
  evidenceRefAddress,
  objectRefAddress,
  type AbstentionReason,
  type AtomicUnitCandidateV1,
  type AuthorityDecision,
  type ConfirmationState,
  type FreshnessState,
  type LabelDefinition,
  type ObjectRef,
  type SourceClass,
  type TemporalApplicability,
  type TypedQualifierSet,
  type TypedValue,
} from './AtomicUnitTypes'
import {
  evaluateAtomicUnitAuthority,
  getAtomicUnitAuthorityPolicy,
  ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_POLICY_ID,
  ATOMIC_UNIT_SARA_WORKING_NOTE_LABEL,
  isExplicitChatPreferenceCandidate,
  isSaraWorkingNoteCandidate,
  isSaraChatNoteCandidate,
} from './policies/AtomicUnitAuthorityPolicy'

export interface EvidenceValidationContext {
  readonly source_class: SourceClass
  readonly freshness: FreshnessState
  readonly source_lineage: string
  readonly no_ai_usage: boolean
  readonly locator_valid: boolean
  readonly visual_inspection_complete?: boolean
}

export interface AtomicUnitCandidateValidationContext {
  /** Set only by the claimed post-reply memory pass, after its source fence is verified. */
  readonly sara_chat_note_verified?: boolean
  /** The memory-pass writer verified both saved messages and the server-owned confirmer class. */
  readonly chat_agreement_verified?: boolean
  readonly expected_tenant_id?: string
  readonly subject_resolution?: 'resolved' | 'ambiguous' | 'missing'
  readonly scope_resolution?: 'resolved' | 'ambiguous' | 'missing'
  readonly known_refs?: ReadonlySet<string>
  readonly evidence?: Readonly<Record<string, EvidenceValidationContext>>
  readonly coverage?: 'complete' | 'partial' | 'unavailable'
  readonly confirmation?: ConfirmationState
  readonly temporal_applicability?: TemporalApplicability
  readonly actor_competent?: boolean
  /** Set only by the source reader after matching the authenticated, persisted user message. */
  readonly explicit_user_quote_verified?: boolean
  /** Bounded model semantic verdict, transferred only by the server-owned materialization path. */
  readonly sara_working_note_verified?: boolean
  /** The server bound the candidate to the current ordinary chat run and turn. */
  readonly working_note_run_eligible?: boolean
  /** The server observed no mail, document, or third-party read in the bound run. */
  readonly working_note_no_foreign_content_read?: boolean
  readonly policy_gate_satisfied?: boolean
  readonly authority_tied?: boolean
  readonly canonical_state_current?: boolean
  readonly origin_terminal_state?:
    | 'successful'
    | 'eligible_partial'
    | 'cancelled'
    | 'stale'
    | 'non_terminal'
  readonly mode?: 'shape' | 'activation'
}

export type AtomicUnitCandidateValidationResult =
  | {
      readonly ok: true
      readonly candidate: AtomicUnitCandidateV1
      readonly label: LabelDefinition
      readonly authority: AuthorityDecision | null
    }
  | {
      readonly ok: false
      readonly disposition: 'rejected' | 'abstained' | 'needs_review'
      readonly reasons: readonly AbstentionReason[]
      readonly issues: readonly string[]
      readonly candidate?: AtomicUnitCandidateV1
    }

export function parseAtomicUnitCandidate(input: unknown) {
  return AtomicUnitCandidateV1Schema.safeParse(input)
}

export function validateAtomicUnitCandidate(
  input: unknown,
  context: AtomicUnitCandidateValidationContext = {}
): AtomicUnitCandidateValidationResult {
  const labelRef = readLabelRef(input)
  if (labelRef && !getAtomicLabelDefinition(labelRef.key, labelRef.version)) {
    return failure(
      'rejected',
      ['unknown_label'],
      [`Unknown label ${labelRef.key}@${labelRef.version}`]
    )
  }

  const parsed = AtomicUnitCandidateV1Schema.safeParse(input)
  if (!parsed.success) {
    return failure(
      'rejected',
      reasonsForZodError(parsed.error),
      parsed.error.issues.map(formatZodIssue)
    )
  }

  const candidate = parsed.data
  const label = getAtomicLabelDefinition(
    candidate.meaning.label.key,
    candidate.meaning.label.version,
    candidate.meaning.qualifiers,
  )
  if (!label || label.status !== 'active') {
    return failure('rejected', ['unknown_label'], ['Label is not registered and active'], candidate)
  }

  const semanticFailure = validateLabelContract(candidate, label, context)
  if (semanticFailure) return { ...semanticFailure, candidate }

  const referenceFailure = validateReferences(candidate, context)
  if (referenceFailure) return { ...referenceFailure, candidate }

  if (context.subject_resolution === 'ambiguous' || context.subject_resolution === 'missing') {
    return failure(
      'abstained',
      ['ambiguous_subject'],
      ['Subject resolution is not deterministic'],
      candidate
    )
  }
  if (context.scope_resolution === 'ambiguous' || context.scope_resolution === 'missing') {
    return failure(
      'abstained',
      ['ambiguous_scope'],
      ['Scope resolution is not deterministic'],
      candidate
    )
  }

  if ((context.mode ?? 'activation') === 'shape') {
    return { ok: true, candidate, label, authority: null }
  }

  const fenceFailure = validateOriginFence(candidate, context)
  if (fenceFailure) return { ...fenceFailure, candidate }

  const evidenceResult = validateEvidence(candidate, label, context)
  if (!evidenceResult.ok) return { ...evidenceResult, candidate }

  if (candidate.proposed_support === 'not_supported' && context.coverage !== 'complete') {
    return failure(
      'abstained',
      ['coverage_insufficient'],
      ['A negative support proposal requires complete capability-specific coverage'],
      candidate
    )
  }

  const authorityPolicy = getAtomicUnitAuthorityPolicy(
    context.explicit_user_quote_verified && isExplicitChatPreferenceCandidate(candidate)
      ? ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_POLICY_ID : label.authority_policy_id
  )
  if (!authorityPolicy) {
    return failure(
      'rejected',
      ['policy_denied'],
      ['Label references an unknown authority policy'],
      candidate
    )
  }
  const authority = evaluateAtomicUnitAuthority(authorityPolicy, {
    source_classes: evidenceResult.sourceClasses,
    freshness: evidenceResult.freshness,
    confirmation: context.confirmation ?? 'unreviewed',
    temporal_applicability:
      context.temporal_applicability ??
      (candidate.meaning.condition ? 'conditional_pending' : 'current'),
    actor_competent: context.actor_competent ?? false,
    policy_gate_satisfied: context.policy_gate_satisfied,
    authority_tied: context.authority_tied,
    canonical_state_current: context.canonical_state_current,
  })

  if (authority.decision === 'reject') {
    return failure(
      'rejected',
      authority.reason_codes,
      ['Authority policy rejected the candidate'],
      candidate
    )
  }
  if (authority.decision === 'abstain') {
    return failure(
      'abstained',
      authority.reason_codes,
      ['Authority policy could not reach an activation decision'],
      candidate
    )
  }
  if (authority.decision === 'needs_review') {
    return failure(
      'needs_review',
      authority.reason_codes,
      ['Authority policy requires a registered review gate'],
      candidate
    )
  }

  return { ok: true, candidate, label, authority }
}

function validateLabelContract(
  candidate: AtomicUnitCandidateV1,
  label: LabelDefinition,
  context: AtomicUnitCandidateValidationContext
): Extract<AtomicUnitCandidateValidationResult, { ok: false }> | null {
  const { meaning, scopes } = candidate
  if (meaning.label.key === 'chat.confirmed_decision' && meaning.qualifiers.schema_id === 'agreement.v1' &&
      (candidate.origin.kind !== 'deterministic' || candidate.origin.key !== CHAT_MEMORY_AGREEMENT_PRODUCER ||
        scopes.primary.class !== 'thread' || scopes.primary.ref.object_type !== 'chat_thread' ||
        scopes.additional.length !== 0 ||
        ((context.mode ?? 'activation') !== 'shape' && context.chat_agreement_verified !== true))) {
    return failure('rejected', ['policy_denied'], ['An agreement requires the verified thread memory pass'])
  }
  if (meaning.label.key === 'sara.chat_note' && (!isSaraChatNoteCandidate(candidate) ||
      ((context.mode ?? 'activation') !== 'shape' && context.sara_chat_note_verified !== true))) {
    return failure('rejected', ['policy_denied'], ['Chat notes require their own verified post-reply admission'])
  }
  if (
    meaning.label.key === ATOMIC_UNIT_SARA_WORKING_NOTE_LABEL &&
    !isSaraWorkingNoteCandidate(candidate)
  ) {
    return failure(
      'rejected',
      ['policy_denied'],
      ['SARA working notes require the registered tenant subject, scope, and producer']
    )
  }
  if (!label.allowed_subject_types.includes(meaning.subject.object_type)) {
    return failure('rejected', ['invalid_ref'], ['Subject type is not allowed for the label'])
  }
  if (!label.allowed_scope_classes.includes(scopes.primary.class)) {
    return failure(
      'rejected',
      ['ambiguous_scope'],
      ['Primary scope class is not allowed for the label']
    )
  }
  if (!label.allowed_unit_types.includes(meaning.unit_type)) {
    return failure('rejected', ['invalid_value'], ['Unit type is not allowed for the label'])
  }
  const valueResult = label.value_schema.safeParse(meaning.value)
  if (!valueResult.success) {
    return failure('rejected', ['invalid_value'], valueResult.error.issues.map(formatZodIssue))
  }
  const qualifierResult = label.qualifier_schema.safeParse(meaning.qualifiers)
  if (!qualifierResult.success) {
    return failure(
      'rejected',
      ['invalid_qualifier'],
      qualifierResult.error.issues.map(formatZodIssue)
    )
  }
  if (label.condition_policy === 'required' && !meaning.condition) {
    return failure('rejected', ['invalid_condition'], ['The label requires a condition'])
  }
  if (label.condition_policy === 'prohibited' && meaning.condition) {
    return failure('rejected', ['invalid_condition'], ['The label prohibits conditions'])
  }
  if (meaning.label.key === 'user.weekly_priority' && !meaning.valid_time?.until) {
    return failure('rejected', ['invalid_condition'], ['A weekly priority requires its Sunday expiry'])
  }
  if (label.persistence_policy === 'virtual_only' && candidate.persistence_intent !== 'ephemeral') {
    return failure(
      'rejected',
      ['policy_denied'],
      ['Canonical virtual labels cannot request stored persistence']
    )
  }
  if (
    label.persistence_policy === 'memory_firewall' &&
    candidate.persistence_intent === 'cross_scope_candidate' &&
    candidate.origin.kind !== 'memory_firewall' &&
    !(context.explicit_user_quote_verified && isExplicitChatPreferenceCandidate(candidate)) &&
    !isVerifiedSaraWorkingNote(candidate, context)
  ) {
    return failure(
      'needs_review',
      ['confirmation_required'],
      ['Cross-scope persistence requires Memory Firewall']
    )
  }
  return null
}

function validateReferences(
  candidate: AtomicUnitCandidateV1,
  context: AtomicUnitCandidateValidationContext
): Extract<AtomicUnitCandidateValidationResult, { ok: false }> | null {
  const expectedTenant = context.expected_tenant_id ?? candidate.tenant_id
  if (candidate.tenant_id !== expectedTenant) {
    return failure(
      'rejected',
      ['invalid_ref'],
      ['Candidate tenant does not match validation tenant']
    )
  }

  const refs = collectCandidateRefs(candidate)
  for (const ref of refs) {
    if (ref.tenant_id !== expectedTenant) {
      return failure(
        'rejected',
        ['invalid_ref'],
        [`Cross-tenant reference rejected: ${objectRefAddress(ref)}`]
      )
    }
    if (context.known_refs && !context.known_refs.has(objectRefAddress(ref))) {
      return failure(
        'rejected',
        ['invalid_ref'],
        [`Unknown object reference: ${objectRefAddress(ref)}`]
      )
    }
  }
  return null
}

function validateOriginFence(
  candidate: AtomicUnitCandidateV1,
  context: AtomicUnitCandidateValidationContext
): Extract<AtomicUnitCandidateValidationResult, { ok: false }> | null {
  if (isSaraWorkingNoteCandidate(candidate)) {
    if (!candidate.origin_run || !candidate.origin_turn) {
      return failure(
        'abstained',
        ['terminal_fence_missing'],
        ['SARA working notes require the current run and turn refs']
      )
    }
    if (!isVerifiedSaraWorkingNote(candidate, context)) {
      return failure(
        'abstained',
        ['confirmation_required'],
        ['The server did not verify this working note and its live-run safety boundary']
      )
    }
    if (context.origin_terminal_state === 'cancelled' || context.origin_terminal_state === 'stale') {
      return failure(
        'abstained',
        [context.origin_terminal_state === 'cancelled' ? 'cancelled_origin' : 'terminal_fence_missing'],
        ['A cancelled or stale run cannot activate a working note']
      )
    }
    return null
  }
  const terminalDependent = ['model', 'extractor', 'dossier_adapter'].includes(
    candidate.origin.kind
  )
  if (!terminalDependent) return null
  if (!candidate.origin_run || !candidate.origin_turn || !candidate.terminal_artifact) {
    return failure(
      'abstained',
      ['terminal_fence_missing'],
      ['Terminal-derived candidates require run, turn, and artifact refs']
    )
  }
  if (context.origin_terminal_state === 'cancelled') {
    return failure(
      'abstained',
      ['cancelled_origin'],
      ['Cancelled origins cannot activate candidates']
    )
  }
  if (
    context.origin_terminal_state === 'stale' ||
    context.origin_terminal_state === 'non_terminal' ||
    context.origin_terminal_state === undefined
  ) {
    return failure(
      'abstained',
      ['terminal_fence_missing'],
      ['A current eligible terminal fence is required']
    )
  }
  return null
}

function isVerifiedSaraWorkingNote(
  candidate: AtomicUnitCandidateV1,
  context: AtomicUnitCandidateValidationContext
): boolean {
  if (
    !isSaraWorkingNoteCandidate(candidate) ||
    context.sara_working_note_verified !== true ||
    context.working_note_run_eligible !== true
  ) {
    return false
  }
  if (candidate.origin.kind === 'deterministic') {
    return context.explicit_user_quote_verified === true
  }
  return context.working_note_no_foreign_content_read === true
}

type EvidenceSuccess = {
  readonly ok: true
  readonly sourceClasses: readonly SourceClass[]
  readonly freshness: readonly FreshnessState[]
}

function validateEvidence(
  candidate: AtomicUnitCandidateV1,
  label: LabelDefinition,
  context: AtomicUnitCandidateValidationContext
): EvidenceSuccess | Extract<AtomicUnitCandidateValidationResult, { ok: false }> {
  const policy = label.evidence_policy
  const supporting = candidate.evidence_refs.filter(
    (ref) =>
      ref.role === 'supporting' ||
      ref.role === 'independent_confirmation' ||
      ref.role === 'visual_confirmation'
  )
  if (supporting.length < policy.minimum_supporting) {
    return failure('abstained', ['evidence_missing'], ['The label evidence minimum is not met'])
  }
  if (
    policy.required_roles &&
    !policy.required_roles.every((role) => supporting.some((ref) => ref.role === role))
  ) {
    return failure('abstained', ['evidence_missing'], ['A required evidence role is missing'])
  }

  const metadata: EvidenceValidationContext[] = []
  for (const ref of [
    ...candidate.source_refs,
    ...candidate.evidence_refs,
    ...candidate.contradiction_refs,
  ]) {
    if (
      !policy.allowed_locator_types.includes(ref.locator.type) &&
      candidate.evidence_refs.includes(ref)
    ) {
      return failure(
        'rejected',
        ['evidence_locator_invalid'],
        [`Locator ${ref.locator.type} is not allowed for the label`]
      )
    }
    if (!ref.allowed_use.includes('candidate_generation')) {
      return failure(
        'rejected',
        ['source_blocked'],
        ['Evidence does not permit candidate generation']
      )
    }
    const evidenceContext = context.evidence?.[evidenceRefAddress(ref)]
    if (!evidenceContext) {
      return failure(
        'abstained',
        ['evidence_stale'],
        ['Current evidence eligibility was not supplied']
      )
    }
    if (evidenceContext.no_ai_usage) {
      return failure('rejected', ['source_blocked'], ['A source is blocked by no_ai_usage'])
    }
    if (!evidenceContext.locator_valid) {
      return failure(
        'rejected',
        ['evidence_locator_invalid'],
        ['Evidence locator bounds or source version are invalid']
      )
    }
    if (policy.require_current_source && evidenceContext.freshness !== 'current') {
      return failure('abstained', ['evidence_stale'], ['Current source evidence is required'])
    }
    if (
      (policy.require_visual_inspection || ref.role === 'visual_confirmation') &&
      !evidenceContext.visual_inspection_complete
    ) {
      return failure(
        'abstained',
        ['evidence_missing'],
        ['A completed current visual inspection is required']
      )
    }
    metadata.push(evidenceContext)
  }

  const supportingLineages = new Set(
    supporting
      .map((ref) => context.evidence?.[evidenceRefAddress(ref)]?.source_lineage)
      .filter(isDefined)
  )
  if (supportingLineages.size < policy.require_independent_lineages) {
    return failure(
      'abstained',
      ['evidence_missing'],
      ['Insufficient independent evidence lineages']
    )
  }
  for (const ref of supporting.filter((item) => item.role === 'independent_confirmation')) {
    const lineage = context.evidence?.[evidenceRefAddress(ref)]?.source_lineage
    const otherLineages = supporting
      .filter((item) => item !== ref)
      .map((item) => context.evidence?.[evidenceRefAddress(item)]?.source_lineage)
    if (!lineage || otherLineages.includes(lineage)) {
      return failure(
        'rejected',
        ['evidence_locator_invalid'],
        ['Independent confirmation must use a distinct source lineage']
      )
    }
  }

  return {
    ok: true,
    sourceClasses: unique(metadata.map((item) => item.source_class)),
    freshness: unique(metadata.map((item) => item.freshness)),
  }
}

function collectCandidateRefs(candidate: AtomicUnitCandidateV1): ObjectRef[] {
  const refs: ObjectRef[] = [candidate.meaning.subject, candidate.scopes.primary.ref]
  refs.push(...candidate.scopes.additional.map((binding) => binding.scope.ref))
  collectValueRefs(candidate.meaning.value, refs)
  collectQualifierRefs(candidate.meaning.qualifiers, refs)
  if (candidate.meaning.condition) collectUnknownRefs(candidate.meaning.condition, refs)
  for (const evidence of [
    ...candidate.source_refs,
    ...candidate.evidence_refs,
    ...candidate.contradiction_refs,
  ]) {
    refs.push(evidence.object)
    collectUnknownRefs(evidence.locator, refs)
  }
  if (candidate.origin_run) refs.push(candidate.origin_run)
  if (candidate.origin_turn) refs.push(candidate.origin_turn)
  if (candidate.terminal_artifact) refs.push(candidate.terminal_artifact)
  return refs
}

function collectValueRefs(value: TypedValue, refs: ObjectRef[]): void {
  if (value.type === 'object_ref') refs.push(value.value)
  if (value.type === 'structured') collectUnknownRefs(value.fields, refs)
}

function collectQualifierRefs(qualifiers: TypedQualifierSet, refs: ObjectRef[]): void {
  collectUnknownRefs(qualifiers.fields, refs)
}

function collectUnknownRefs(value: unknown, refs: ObjectRef[]): void {
  if (!value || typeof value !== 'object') return
  if (isObjectRef(value)) {
    refs.push(value)
    return
  }
  for (const child of Object.values(value)) {
    if (Array.isArray(child)) child.forEach((entry) => collectUnknownRefs(entry, refs))
    else collectUnknownRefs(child, refs)
  }
}

function isObjectRef(value: object): value is ObjectRef {
  return 'tenant_id' in value && 'object_type' in value && 'object_id' in value
}

function readLabelRef(input: unknown): { key: string; version: number } | null {
  if (!input || typeof input !== 'object' || !('meaning' in input)) return null
  const meaning = input.meaning
  if (!meaning || typeof meaning !== 'object' || !('label' in meaning)) return null
  const label = meaning.label
  if (!label || typeof label !== 'object' || !('key' in label) || !('version' in label)) return null
  return typeof label.key === 'string' && typeof label.version === 'number'
    ? { key: label.key, version: label.version }
    : null
}

function reasonsForZodError(error: z.ZodError): AbstentionReason[] {
  const reasons = new Set<AbstentionReason>()
  for (const issue of error.issues) {
    const path = issue.path.join('.')
    if (path.includes('label')) reasons.add('unknown_label')
    else if (path.includes('qualifiers')) reasons.add('invalid_qualifier')
    else if (path.includes('condition')) reasons.add('invalid_condition')
    else if (
      path.includes('locator') ||
      path.includes('source_refs') ||
      path.includes('evidence_refs')
    ) {
      reasons.add('evidence_locator_invalid')
    } else if (path.includes('subject') || path.includes('scope') || path.includes('_ref'))
      reasons.add('invalid_ref')
    else reasons.add('invalid_value')
  }
  return [...reasons]
}

function formatZodIssue(issue: z.ZodIssue): string {
  return `${issue.path.join('.') || '<root>'}: ${issue.message}`
}

function failure(
  disposition: 'rejected' | 'abstained' | 'needs_review',
  reasons: readonly AbstentionReason[],
  issues: readonly string[],
  candidate?: AtomicUnitCandidateV1
): Extract<AtomicUnitCandidateValidationResult, { ok: false }> {
  return { ok: false, disposition, reasons: unique(reasons), issues, candidate }
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)]
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined
}
