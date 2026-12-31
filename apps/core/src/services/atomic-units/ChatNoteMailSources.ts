import { evidenceRefAddress, type AtomicEvidenceRefV1, type AtomicUnitCandidateV1 } from './AtomicUnitTypes'
import { isSaraChatNoteCandidate } from './policies/AtomicUnitAuthorityPolicy'

/**
 * The caller supplies only selected, canonically authorized and quote-verified mail sources.
 * Quotations are contextual evidence; the SARA-run evidence remains the authorship authority.
 */
export function appendProactiveChatNoteMailSources(
  candidate: AtomicUnitCandidateV1,
  sources: readonly AtomicEvidenceRefV1[]
): AtomicUnitCandidateV1 {
  if (!sources.length) return candidate
  const note = candidate.meaning.value
  if (!isSaraChatNoteCandidate(candidate) || !candidate.evidence_refs.length ||
      candidate.evidence_refs.some(ref => ref.provenance?.origin !== 'proactive_wake') ||
      note.type !== 'string') throw new Error('CHAT_NOTE_MAIL_SOURCE_INVALID')
  const contextual = sources.map(source => {
    if (source.object.tenant_id !== candidate.tenant_id || source.object.object_type !== 'email_message' ||
        !source.source_hash || !source.source_version || !source.quote?.trim() || source.locator.type !== 'text_span' ||
        source.provenance?.source !== 'mail' ||
        source.provenance.origin !== 'proactive_wake' || source.trust_tier === 'malicious_suspected' ||
        ['restricted', 'audit_only'].includes(source.visibility_scope) ||
        !source.allowed_use.includes('candidate_generation') || !source.allowed_use.includes('memory'))
      throw new Error('CHAT_NOTE_MAIL_SOURCE_INVALID')
    return { ...source, role: 'contextual' as const,
      provenance: { source: 'mail' as const, form: 'inferred' as const, origin: 'proactive_wake' as const } }
  })
  const refs = new Map(candidate.source_refs.map(ref => [evidenceRefAddress(ref), ref]))
  for (const ref of contextual) refs.set(evidenceRefAddress(ref), ref)
  const evidence = new Map(candidate.evidence_refs.map(ref => [evidenceRefAddress(ref), ref]))
  for (const ref of contextual) evidence.set(evidenceRefAddress(ref), ref)
  return { ...candidate, source_refs: [...refs.values()], evidence_refs: [...evidence.values()] }
}
