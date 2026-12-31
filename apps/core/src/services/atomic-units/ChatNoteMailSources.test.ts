import { describe, expect, it } from 'vitest'
import { compileChatNoteCandidate } from './ChatNoteAdmission'
import { appendProactiveChatNoteMailSources } from './ChatNoteMailSources'
import { validateAtomicUnitCandidate } from './AtomicUnitCandidateValidator'
import { evidenceRefAddress, type AtomicEvidenceRefV1, type AtomicUnitCandidateV1 } from './AtomicUnitTypes'
import { isSaraChatNoteCandidate } from './policies/AtomicUnitAuthorityPolicy'

const id = (n: number) => `${n.toString().padStart(8, '0')}-1111-4111-8111-111111111111`
const source = { tenantId: id(1), requestedByUserId: id(2), threadId: id(3), turnId: id(4),
  sessionId: id(5), sourceRunId: id(6), userMessageId: id(7), replyMessageId: id(8) }
const mailId = id(9)
const note = 'TEST: Newsletter gelesen; der Arbeitsschritt ist abgeschlossen.'
function candidate(origin: 'chat' | 'proactive_wake' = 'proactive_wake') {
  const evidence: AtomicEvidenceRefV1 = {
    object: { tenant_id: source.tenantId, object_type: 'chat_run', object_id: source.sourceRunId },
    locator: { type: 'whole_object' }, role: 'supporting', source_hash: 'a'.repeat(64), source_version: '1',
    visibility_scope: 'scope', sensitivity: 'normal', trust_tier: 'tenant_internal',
    allowed_use: ['candidate_generation', 'memory', 'context'],
    provenance: { source: 'sara', form: 'inferred', origin },
  }
  return compileChatNoteCandidate({ source, note, observedAt: new Date('2026-11-07T21:00:00Z'),
    provider: 'fixture', model: 'fixture', foreignContentPossible: true, evidence,
    originContext: { ...evidence, role: 'contextual',
      object: { tenant_id: source.tenantId, object_type: 'chat_turn', object_id: source.turnId } } })
}
function mail(): AtomicEvidenceRefV1 {
  return { object: { tenant_id: source.tenantId, object_type: 'email_message', object_id: mailId },
    locator: { type: 'text_span', segment_ref: { tenant_id: source.tenantId, object_type: 'email_message', object_id: mailId }, start_offset: 0, end_offset: 16 }, quote: 'TEST: Invitation', role: 'contextual', source_hash: 'b'.repeat(64), source_version: '2',
    visibility_scope: 'scope', sensitivity: 'normal', trust_tier: 'untrusted',
    allowed_use: ['candidate_generation', 'memory', 'context'],
    provenance: { source: 'mail', form: 'inferred', origin: 'proactive_wake' } }
}
const validation = (c: AtomicUnitCandidateV1) => ({
  expected_tenant_id: source.tenantId, sara_chat_note_verified: true, origin_terminal_state: 'successful' as const,
  coverage: 'complete' as const, confirmation: 'unreviewed' as const,
  subject_resolution: 'resolved' as const, scope_resolution: 'resolved' as const,
  evidence: Object.fromEntries(c.source_refs.map(ref => [evidenceRefAddress(ref), {
    source_class: 'model_inferred' as const, freshness: 'current' as const,
    source_lineage: ref.source_hash!, no_ai_usage: false, locator_valid: true }])) })

describe('B notebook mail derivation sources', () => {
  it('does not invent a source from a UUID in the note when no authorized source was supplied', () => {
    const c = candidate()
    c.meaning.value = { type: 'string', value: `TEST email_message:${mailId}` }
    expect(appendProactiveChatNoteMailSources(c, [])).toBe(c)
    expect(c.source_refs.every(ref => ref.object.object_type !== 'email_message')).toBe(true)
  })

  it('keeps all selected quoted sources without requiring a UUID or matching words in the note', () => {
    const second = { ...mail(), object: { ...mail().object, object_id: id(10) },
      locator: { type: 'text_span' as const, segment_ref: { ...mail().object, object_id: id(10) }, start_offset: 0, end_offset: 16 } }
    const c = appendProactiveChatNoteMailSources(candidate(), [mail(), second])
    expect(c.source_refs.slice(2).map(ref => ref.object.object_id)).toEqual([mailId, id(10)])
  })

  it('adds contextual mail lineage through source_refs while retaining SARA-run evidence and scope', () => {
    const before = candidate()
    const c = appendProactiveChatNoteMailSources(before, [mail(), mail()])
    expect(c.source_refs).toHaveLength(3)
    expect(c.source_refs[2]).toEqual(mail())
    expect(c.evidence_refs[0]).toBe(before.evidence_refs[0])
    expect(c.evidence_refs).toHaveLength(2)
    expect(c.evidence_refs[1]).toMatchObject({ quote: 'TEST: Invitation', role: 'contextual' })
    expect(c.evidence_refs[0]?.object.object_type).toBe('chat_run')
    expect(c.scopes).toBe(before.scopes)
    expect(before.source_refs).toHaveLength(2)
    expect(isSaraChatNoteCandidate(c)).toBe(true)
    expect(validateAtomicUnitCandidate(c, validation(c)).ok).toBe(true)
  })

  it('retains the exact quote and span as contextual evidence without granting source authority', () => {
    const m = mail()
    const c = appendProactiveChatNoteMailSources(candidate(), [{ ...m,
      quote: 'TEST: Invitation', role: 'supporting', provenance: { ...m.provenance!, form: 'literal' } }])
    expect(c.source_refs[2]).toMatchObject({ role: 'contextual', locator: { type: 'text_span', start_offset: 0, end_offset: 16 },
      provenance: { source: 'mail', form: 'inferred', origin: 'proactive_wake' } })
    expect(c.source_refs[2]?.quote).toBe('TEST: Invitation')
    expect(c.evidence_refs[1]?.quote).toBe('TEST: Invitation')
  })

  it.each([
    (m: AtomicEvidenceRefV1) => { m.object.tenant_id = id(20) },
    (m: AtomicEvidenceRefV1) => { m.object.object_type = 'document' },
    (m: AtomicEvidenceRefV1) => { m.trust_tier = 'malicious_suspected' },
    (m: AtomicEvidenceRefV1) => { m.visibility_scope = 'restricted' },
    (m: AtomicEvidenceRefV1) => { m.visibility_scope = 'audit_only' },
    (m: AtomicEvidenceRefV1) => { m.source_hash = undefined },
    (m: AtomicEvidenceRefV1) => { m.quote = undefined },
    (m: AtomicEvidenceRefV1) => { m.locator = { type: 'whole_object' } },
    (m: AtomicEvidenceRefV1) => { m.allowed_use = ['context'] },
    (m: AtomicEvidenceRefV1) => { m.provenance!.origin = 'chat' },
  ])('refuses unrelated, unavailable or foreign mail lineage', mutate => {
    const m = mail(); mutate(m)
    expect(() => appendProactiveChatNoteMailSources(candidate(), [m])).toThrow('CHAT_NOTE_MAIL_SOURCE_INVALID')
  })

  it('preserves ordinary chat admission and refuses mail lineage for ordinary chat notes', () => {
    const c = candidate('chat')
    expect(appendProactiveChatNoteMailSources(c, [])).toBe(c)
    expect(isSaraChatNoteCandidate(c)).toBe(true)
    expect(() => appendProactiveChatNoteMailSources(c, [mail()])).toThrow('CHAT_NOTE_MAIL_SOURCE_INVALID')
    expect(isSaraChatNoteCandidate({ ...c, source_refs: [...c.source_refs, { ...mail(), locator: { type: 'whole_object' } }] })).toBe(false)
  })

  it.each([
    (c: AtomicUnitCandidateV1) => { c.source_refs[2]!.role = 'supporting' },
    (c: AtomicUnitCandidateV1) => { c.source_refs[2]!.locator = { type: 'text_span',
      segment_ref: c.source_refs[2]!.object, start_offset: 0, end_offset: 1 } },
    (c: AtomicUnitCandidateV1) => { c.source_refs[2]!.provenance!.source = 'owner' },
    (c: AtomicUnitCandidateV1) => { c.evidence_refs = [c.source_refs[2]!] },
    (c: AtomicUnitCandidateV1) => { c.evidence_refs = [] },
  ])('never lets quoted mail replace SARA authorship or become owner instruction', mutate => {
    const c = appendProactiveChatNoteMailSources(candidate(), [mail()]); mutate(c)
    expect(isSaraChatNoteCandidate(c)).toBe(false)
    expect(validateAtomicUnitCandidate(c, validation(c)).ok).toBe(false)
  })
})
