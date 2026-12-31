import { describe, expect, it } from 'vitest'
import {
  evidenceRefAddress,
  type AtomicEvidenceRefV1,
  type AtomicUnitCandidateV1,
} from './AtomicUnitTypes'
import {
  type AtomicUnitCandidateValidationContext,
  validateAtomicUnitCandidate,
} from './AtomicUnitCandidateValidator'

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '22222222-2222-4222-8222-222222222222'
const threadRef = {
  tenant_id: tenantId,
  object_type: 'chat_thread' as const,
  object_id: 'thread-1',
}
const messageRef = {
  tenant_id: tenantId,
  object_type: 'chat_message' as const,
  object_id: 'message-1',
}
const segmentRef = {
  tenant_id: tenantId,
  object_type: 'source_text_segment' as const,
  object_id: 'segment-1',
}

describe('Atomic Unit candidate validation', () => {
  it('requires the exact server-owned working-note safety attestations', () => {
    const tenant = { tenant_id: tenantId, object_type: 'tenant' as const, object_id: tenantId }
    const evidence: AtomicEvidenceRefV1 = {
      ...textEvidence('supporting'),
      locator: { type: 'whole_object' },
    }
    const candidate = baseCandidate({
      meaning: {
        subject: tenant,
        label: { key: 'sara.working_note', version: 1 },
        unit_type: 'observation',
        value: { type: 'structured', schema_id: 'working_note.v1', fields: {
          note: 'Read the exact brief first.', reason: 'It prevents scope drift.',
          judgment: 'working_method_only',
        } },
        qualifiers: emptyQualifiers(),
      },
      scopes: { primary: { class: 'tenant', ref: tenant }, additional: [] },
      source_refs: [{ ...evidence, role: 'contextual' }],
      evidence_refs: [evidence],
      contradiction_refs: [],
      persistence_intent: 'cross_scope_candidate',
      origin: { kind: 'model', key: 'sara-working-note-v1', version: '1',
        model_provider: 'test', model_name: 'classifier', prompt_version: '1' },
    })
    candidate.origin_run = { tenant_id: tenantId, object_type: 'chat_run', object_id: 'run-1' }
    candidate.origin_turn = { tenant_id: tenantId, object_type: 'chat_turn', object_id: 'turn-1' }
    candidate.terminal_artifact = messageRef
    const verified = {
      ...activationContext(candidate, 'model_inferred', 'message-1'),
      sara_working_note_verified: true,
      working_note_run_eligible: true,
      working_note_no_foreign_content_read: true,
      canonical_state_current: false,
    }
    expect(validateAtomicUnitCandidate(candidate, verified)).toMatchObject({
      ok: true,
      authority: { decision: 'activate', head_action: 'preserve',
        authority_policy_id: 'sara-working-note-v1' },
    })
    expect(validateAtomicUnitCandidate(candidate, {
      ...verified,
      working_note_no_foreign_content_read: false,
    })).toMatchObject({ ok: false, reasons: ['confirmation_required'] })

    const quoted = structuredClone(candidate)
    quoted.origin = { kind: 'deterministic', key: 'sara-working-note-v1', version: '1' }
    const quotedContext = {
      ...activationContext(quoted, 'user_explicit', 'message-1'),
      sara_working_note_verified: true,
      working_note_run_eligible: true,
      working_note_no_foreign_content_read: false,
      explicit_user_quote_verified: true,
      canonical_state_current: false,
    }
    expect(validateAtomicUnitCandidate(quoted, quotedContext)).toMatchObject({ ok: true })
    expect(validateAtomicUnitCandidate(quoted, {
      ...quotedContext,
      explicit_user_quote_verified: false,
    })).toMatchObject({ ok: false, reasons: ['confirmation_required'] })

    const foreignSubject = structuredClone(candidate)
    foreignSubject.meaning.subject.object_id = otherTenantId
    expect(validateAtomicUnitCandidate(foreignSubject, verified)).toMatchObject({
      ok: false,
      reasons: ['policy_denied'],
    })
  })

  it('requires a server-verified literal user quote for the explicit preference producer', () => {
    const user = { tenant_id: tenantId, object_type: 'user' as const, object_id: 'user-1' }
    const candidate = baseCandidate({
      meaning: { subject: user, label: { key: 'user.communication_preference', version: 1 },
        unit_type: 'preference', value: { type: 'structured', schema_id: 'preference.v1',
          fields: { dimension: 'communication', preference: 'Ergebnis zuerst.' } },
        qualifiers: { schema_id: 'preference.v1', schema_version: 1, fields: { dimension: 'communication' } } },
      scopes: { primary: { class: 'user', ref: user }, additional: [] },
      source_refs: [textEvidence('contextual')], evidence_refs: [textEvidence('supporting')],
      contradiction_refs: [], persistence_intent: 'cross_scope_candidate',
      origin: { kind: 'deterministic', key: 'chat-explicit-preference-v1', version: '1' },
    })
    const context = activationContext(candidate, 'user_explicit', 'message-1')
    expect(validateAtomicUnitCandidate(candidate, context)).toMatchObject({ ok: false, reasons: ['confirmation_required'] })
    expect(validateAtomicUnitCandidate(candidate, { ...context, explicit_user_quote_verified: true }))
      .toMatchObject({ ok: true, authority: { decision: 'activate', authority_policy_id: 'chat-explicit-preference-v1' } })
    const foreign = structuredClone(candidate)
    foreign.meaning.subject = { ...foreign.meaning.subject, object_id: 'another-user' }
    expect(validateAtomicUnitCandidate(foreign, { ...context, explicit_user_quote_verified: true })).toMatchObject({ ok: false })
    expect(validateAtomicUnitCandidate(candidate, { ...context, explicit_user_quote_verified: true,
      evidence: mapEvidenceContext(candidate, { source_class: 'source_explicit', freshness: 'current',
        source_lineage: 'message-1', no_ai_usage: false, locator_valid: true }) })).toMatchObject({ ok: false })
    const weekly = structuredClone(candidate)
    weekly.meaning.label.key = 'user.weekly_priority'
    expect(validateAtomicUnitCandidate(weekly, { ...context, explicit_user_quote_verified: true }))
      .toMatchObject({ ok: false, reasons: ['invalid_condition'] })
  })
  it('abstains when the proposed subject is ambiguous', () => {
    const fixture = chatCandidate()
    expect(
      validateAtomicUnitCandidate(fixture.candidate, {
        ...fixture.context,
        subject_resolution: 'ambiguous',
      })
    ).toMatchObject({ ok: false, disposition: 'abstained', reasons: ['ambiguous_subject'] })
  })

  it('rejects cross-tenant and unknown object references', () => {
    const fixture = chatCandidate()
    const crossTenant = structuredClone(fixture.candidate)
    crossTenant.meaning.subject.tenant_id = otherTenantId
    expect(validateAtomicUnitCandidate(crossTenant, fixture.context)).toMatchObject({
      ok: false,
      disposition: 'rejected',
      reasons: ['invalid_ref'],
    })
  })

  it('accepts bounded conditional semantics without executing the condition', () => {
    const fixture = initiativeConditionalCandidate()
    expect(validateAtomicUnitCandidate(fixture.candidate, fixture.context)).toMatchObject({
      ok: true,
      authority: { decision: 'activate_conditional', head_action: 'preserve' },
    })
  })

  it('requires current completed visual evidence for visual assertions', () => {
    const fixture = visualCandidate()
    expect(validateAtomicUnitCandidate(fixture.candidate, fixture.context)).toMatchObject({
      ok: true,
    })
    const incomplete = mapEvidenceContext(fixture.candidate, {
      source_class: 'source_explicit',
      freshness: 'current',
      source_lineage: 'asset-version-1',
      no_ai_usage: false,
      locator_valid: true,
      visual_inspection_complete: false,
    })
    expect(
      validateAtomicUnitCandidate(fixture.candidate, { ...fixture.context, evidence: incomplete })
    ).toMatchObject({
      ok: false,
      disposition: 'abstained',
      reasons: ['evidence_missing'],
    })
  })

  it('does not count the same source lineage as independent confirmation', () => {
    const fixture = chatCandidate()
    fixture.candidate.evidence_refs.push({
      ...fixture.candidate.evidence_refs[0],
      role: 'independent_confirmation',
    })
    expect(validateAtomicUnitCandidate(fixture.candidate, fixture.context)).toMatchObject({
      ok: false,
      disposition: 'rejected',
      reasons: ['evidence_locator_invalid'],
    })
  })

  it('keeps proposed and canonical Initiative labels under different authority', () => {
    const proposed = initiativeDateCandidate('initiative.proposed_target_date')
    const canonical = initiativeDateCandidate('initiative.target_date')
    expect(validateAtomicUnitCandidate(proposed.candidate, proposed.context)).toMatchObject({
      ok: true,
      label: { canonical_state_role: 'proposed_change' },
      authority: { head_action: 'coexist' },
    })
    expect(validateAtomicUnitCandidate(canonical.candidate, canonical.context)).toMatchObject({
      ok: true,
      label: { canonical_state_role: 'canonical_current' },
      authority: { head_action: 'select' },
    })
  })

  it('fails closed for unknown labels and fields', () => {
    const fixture = chatCandidate()
    const unknownLabel = structuredClone(fixture.candidate)
    unknownLabel.meaning.label.key = 'model.created_label'
    expect(validateAtomicUnitCandidate(unknownLabel, fixture.context)).toMatchObject({
      ok: false,
      disposition: 'rejected',
      reasons: ['unknown_label'],
    })
    expect(
      validateAtomicUnitCandidate(
        { ...fixture.candidate, model_authority: 'final' },
        fixture.context
      )
    ).toMatchObject({
      ok: false,
      disposition: 'rejected',
    })
  })

  it('rejects every candidate derived from a no_ai_usage source', () => {
    const fixture = chatCandidate()
    const blockedEvidence = mapEvidenceContext(fixture.candidate, {
      source_class: 'user_explicit',
      freshness: 'current',
      source_lineage: 'message-1',
      no_ai_usage: true,
      locator_valid: true,
    })
    expect(
      validateAtomicUnitCandidate(fixture.candidate, {
        ...fixture.context,
        evidence: blockedEvidence,
      })
    ).toMatchObject({
      ok: false,
      disposition: 'rejected',
      reasons: ['source_blocked'],
    })
  })

  it('abstains model candidates without a successful terminal fence', () => {
    const fixture = chatCandidate()
    fixture.candidate.origin = {
      kind: 'model',
      key: 'chat.extractor',
      version: '1',
      model_provider: 'openrouter',
      model_name: 'test-model',
      prompt_version: '1',
    }
    fixture.candidate.origin_run = {
      tenant_id: tenantId,
      object_type: 'chat_run',
      object_id: 'run-1',
    }
    fixture.candidate.origin_turn = {
      tenant_id: tenantId,
      object_type: 'chat_turn',
      object_id: 'turn-1',
    }
    fixture.candidate.terminal_artifact = {
      tenant_id: tenantId,
      object_type: 'tool_artifact',
      object_id: 'artifact-1',
    }
    expect(
      validateAtomicUnitCandidate(fixture.candidate, {
        ...fixture.context,
        origin_terminal_state: 'cancelled',
      })
    ).toMatchObject({ ok: false, disposition: 'abstained', reasons: ['cancelled_origin'] })
  })
})

function chatCandidate(): Fixture {
  const source = textEvidence('contextual')
  const supporting = textEvidence('supporting')
  const candidate = baseCandidate({
    meaning: {
      subject: threadRef,
      label: { key: 'chat.current_goal', version: 1 },
      unit_type: 'state',
      value: { type: 'string', value: 'Prepare the launch plan' },
      qualifiers: emptyQualifiers(),
    },
    scopes: { primary: { class: 'thread', ref: threadRef }, additional: [] },
    source_refs: [source],
    evidence_refs: [supporting],
    contradiction_refs: [],
    persistence_intent: 'thread_scoped',
  })
  return {
    candidate,
    context: activationContext(candidate, 'user_explicit', 'message-1'),
  }
}

function initiativeConditionalCandidate(): Fixture {
  const initiativeRef = {
    tenant_id: tenantId,
    object_type: 'initiative' as const,
    object_id: 'initiative-1',
  }
  const candidate = baseCandidate({
    meaning: {
      subject: initiativeRef,
      label: { key: 'initiative.conditional_decision', version: 1 },
      unit_type: 'decision',
      value: {
        type: 'structured',
        schema_id: 'decision.v1',
        fields: { summary: 'Move the target after approval', target: initiativeRef },
      },
      qualifiers: emptyQualifiers(),
      condition: {
        type: 'predicate',
        label_or_event: 'object.status',
        subject: initiativeRef,
        comparator: 'in_interval',
        operand: {
          type: 'interval',
          lower: { type: 'date', value: '2026-08-01' },
          upper: { type: 'date', value: '2026-09-30' },
          lower_inclusive: true,
          upper_inclusive: true,
        },
      },
    },
    scopes: { primary: { class: 'object', ref: initiativeRef }, additional: [] },
    source_refs: [textEvidence('contextual')],
    evidence_refs: [textEvidence('supporting')],
    contradiction_refs: [],
    persistence_intent: 'object_scoped',
  })
  return {
    candidate,
    context: {
      ...activationContext(candidate, 'source_explicit', 'message-1'),
      temporal_applicability: 'conditional_pending',
    },
  }
}

function visualCandidate(): Fixture {
  const versionRef = {
    tenant_id: tenantId,
    object_type: 'asset_version' as const,
    object_id: 'version-1',
  }
  const pageRef = {
    tenant_id: tenantId,
    object_type: 'prepared_document_page' as const,
    object_id: 'page-7',
  }
  const visual: AtomicEvidenceRefV1 = {
    object: versionRef,
    source_version: '1',
    source_hash: 'b'.repeat(64),
    locator: {
      type: 'document_page',
      page_ref: pageRef,
      region: { x: 0.1, y: 0.7, width: 0.4, height: 0.2, coordinate_space: 'normalized' },
    },
    role: 'visual_confirmation',
    visibility_scope: 'scope',
    sensitivity: 'normal',
    trust_tier: 'tenant_internal',
    allowed_use: ['candidate_generation', 'context'],
  }
  const candidate = baseCandidate({
    meaning: {
      subject: versionRef,
      label: { key: 'document.signature_state', version: 1 },
      unit_type: 'state',
      value: { type: 'enum', value: 'visibly_signed' },
      qualifiers: emptyQualifiers(),
    },
    scopes: { primary: { class: 'object', ref: versionRef }, additional: [] },
    source_refs: [visual],
    evidence_refs: [visual],
    contradiction_refs: [],
    persistence_intent: 'object_scoped',
    origin: { kind: 'deterministic', key: 'visual.inspection.adapter', version: '1' },
  })
  return {
    candidate,
    context: {
      ...activationContext(candidate, 'source_explicit', 'asset-version-1'),
      evidence: mapEvidenceContext(candidate, {
        source_class: 'source_explicit',
        freshness: 'current',
        source_lineage: 'asset-version-1',
        no_ai_usage: false,
        locator_valid: true,
        visual_inspection_complete: true,
      }),
    },
  }
}

function initiativeDateCandidate(
  label: 'initiative.target_date' | 'initiative.proposed_target_date'
): Fixture {
  const initiativeRef = {
    tenant_id: tenantId,
    object_type: 'initiative' as const,
    object_id: 'initiative-1',
  }
  const isCanonical = label === 'initiative.target_date'
  const source = isCanonical
    ? structuredEvidence(initiativeRef, 'structured_field', 'contextual')
    : textEvidence('contextual')
  const evidence = isCanonical
    ? structuredEvidence(initiativeRef, 'structured_field', 'supporting')
    : textEvidence('supporting')
  const candidate = baseCandidate({
    meaning: {
      subject: initiativeRef,
      label: { key: label, version: 1 },
      unit_type: 'state',
      value: { type: 'date', value: '2026-09-01' },
      qualifiers: isCanonical
        ? emptyQualifiers()
        : {
            schema_id: 'proposal.v1',
            schema_version: 1,
            fields: { proposer: { tenant_id: tenantId, object_type: 'user', object_id: 'user-1' } },
          },
    },
    scopes: { primary: { class: 'object', ref: initiativeRef }, additional: [] },
    source_refs: [source],
    evidence_refs: [evidence],
    contradiction_refs: [],
    persistence_intent: isCanonical ? 'ephemeral' : 'object_scoped',
    origin: isCanonical
      ? { kind: 'deterministic', key: 'initiative.virtual.provider', version: '1' }
      : { kind: 'user', key: 'chat.user.statement', version: '1' },
  })
  const sourceClass = isCanonical ? 'canonical_source' : 'user_explicit'
  return {
    candidate,
    context: {
      ...activationContext(
        candidate,
        sourceClass,
        isCanonical ? 'initiative-field-1' : 'message-1'
      ),
      canonical_state_current: isCanonical ? true : undefined,
    },
  }
}

interface Fixture {
  candidate: AtomicUnitCandidateV1
  context: AtomicUnitCandidateValidationContext
}

function baseCandidate(
  overrides: Pick<
    AtomicUnitCandidateV1,
    | 'meaning'
    | 'scopes'
    | 'source_refs'
    | 'evidence_refs'
    | 'contradiction_refs'
    | 'persistence_intent'
  > &
    Partial<Pick<AtomicUnitCandidateV1, 'origin'>>
): AtomicUnitCandidateV1 {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    tenant_id: tenantId,
    state: 'pending',
    ...overrides,
    proposed_support: 'supported',
    confidence: { kind: 'model_self_assessment', value: 0.99 },
    origin: overrides.origin ?? { kind: 'user', key: 'chat.user.statement', version: '1' },
    semantic_fingerprint: 'a'.repeat(64),
    idempotency_key: 'candidate-1',
    reason_code: 'explicit_source_statement',
    limitations: [],
  }
}

function textEvidence(role: AtomicEvidenceRefV1['role']): AtomicEvidenceRefV1 {
  return {
    object: messageRef,
    source_version: '1',
    source_hash: 'b'.repeat(64),
    locator: { type: 'text_span', segment_ref: segmentRef, start_offset: 0, end_offset: 24 },
    role,
    visibility_scope: 'scope',
    sensitivity: 'normal',
    trust_tier: 'first_party',
    allowed_use: ['candidate_generation', 'context'],
  }
}

function structuredEvidence(
  object: AtomicEvidenceRefV1['object'],
  locatorType: 'structured_field',
  role: AtomicEvidenceRefV1['role']
): AtomicEvidenceRefV1 {
  return {
    object,
    source_version: '1',
    source_hash: 'c'.repeat(64),
    locator: { type: locatorType, field_path: ['target_date'] },
    role,
    visibility_scope: 'scope',
    sensitivity: 'normal',
    trust_tier: 'first_party',
    allowed_use: ['candidate_generation', 'context'],
  }
}

function emptyQualifiers(): AtomicUnitCandidateV1['meaning']['qualifiers'] {
  return { schema_id: 'empty.v1', schema_version: 1, fields: {} }
}

function activationContext(
  candidate: AtomicUnitCandidateV1,
  sourceClass: Parameters<typeof mapEvidenceContext>[1]['source_class'],
  sourceLineage: string
): AtomicUnitCandidateValidationContext {
  return {
    expected_tenant_id: tenantId,
    subject_resolution: 'resolved',
    scope_resolution: 'resolved',
    evidence: mapEvidenceContext(candidate, {
      source_class: sourceClass,
      freshness: 'current',
      source_lineage: sourceLineage,
      no_ai_usage: false,
      locator_valid: true,
    }),
    coverage: 'complete',
    confirmation: 'user_confirmed',
    actor_competent: true,
    temporal_applicability: 'current',
  }
}

function mapEvidenceContext(
  candidate: AtomicUnitCandidateV1,
  value: NonNullable<AtomicUnitCandidateValidationContext['evidence']>[string]
): Record<string, typeof value> {
  return Object.fromEntries(
    [...candidate.source_refs, ...candidate.evidence_refs, ...candidate.contradiction_refs].map(
      (ref) => [evidenceRefAddress(ref), value]
    )
  )
}
