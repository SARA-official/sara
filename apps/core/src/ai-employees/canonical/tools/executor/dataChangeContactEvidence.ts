import type { ContactMailFieldSelection } from '../../../../services/atomic-units/ContactMailEnrichmentContracts'
import { parseCanonicalAgentToolError } from '../contracts/errors'

export interface DataChangeContactEvidenceInput {
  contactId: string
  fields: Record<string, unknown>
  evidence: { mail_id: string; excerpt: string; proof: string }
}

export type DataChangeContactEvidenceMapping = {
  arguments: { contact_id: string; selections: ContactMailFieldSelection[] }
} | { refusal: string }

type ExecuteEnrichment = (toolName: 'crm_contact_enrich_from_mail', args: Record<string, unknown>) => Promise<string>

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null
}

function discoveryRefusal(reason: string): DataChangeContactEvidenceMapping {
  return { refusal: JSON.stringify({
    status: 'rejected', error_code: 'DATA_CHANGE_EVIDENCE_DISCOVERY_UNAVAILABLE',
    message: 'Der Mail-Beleg für die Anrede konnte nicht vollständig geprüft werden. Es wurde nichts geändert.',
    detected: { reason }, runtime_retryable: false, planner_retryable: true,
  }) }
}

/** Translate the model's field judgment; source/author/provenance authority stays with the native adapter. */
export async function mapDataChangeContactEvidence(
  input: DataChangeContactEvidenceInput,
  executeNative: ExecuteEnrichment,
): Promise<DataChangeContactEvidenceMapping> {
  let evidenceRef: string | undefined
  if (Object.hasOwn(input.fields, 'salutation')) {
    let cursor: string | undefined
    const visited = new Set<string>()
    // Follow the existing source reader's continuation without an arbitrary result cap.
    // Matching the cited mail is identity resolution, never a semantic formality decision.
    while (true) {
      const raw = await executeNative('crm_contact_enrich_from_mail', {
        contact_id: input.contactId, selections: [], ...(cursor ? { formality_cursor: cursor } : {}),
      })
      if (parseCanonicalAgentToolError(raw)) return { refusal: raw }
      let parsed: unknown
      try { parsed = JSON.parse(raw) } catch { return discoveryRefusal('invalid_discovery_result') }
      const result = object(parsed)
      const evidence = object(result?.formalityEvidence)
      if (!evidence || !Array.isArray(evidence.sources)) return discoveryRefusal('missing_formality_evidence')
      for (const value of evidence.sources) {
        const source = object(value)
        if (source?.sourceMailId === input.evidence.mail_id && typeof source.evidenceRef === 'string' && source.evidenceRef.length) {
          evidenceRef = source.evidenceRef
          break
        }
      }
      if (evidenceRef || evidence.hasMore === false) break
      if (evidence.hasMore !== true || typeof evidence.nextCursor !== 'string' ||
          !evidence.nextCursor.length || visited.has(evidence.nextCursor)) {
        return discoveryRefusal('invalid_or_repeated_formality_cursor')
      }
      cursor = evidence.nextCursor
      visited.add(cursor)
    }
  }

  const selections: ContactMailFieldSelection[] = []
  for (const key of ['address', 'salutation', 'role', 'company'] as const) {
    const value = input.fields[key]
    if (value === undefined) continue
    if (typeof value !== 'string') return discoveryRefusal('invalid_evidence_field_value')
    selections.push({
      field: key === 'salutation' ? 'formality' : key,
      value,
      sourceMailId: input.evidence.mail_id,
      excerpt: input.evidence.excerpt,
      proof: input.evidence.proof,
      kind: key === 'salutation' ? 'owner_sent_formality' : 'person_signature',
      ...(key === 'salutation' && evidenceRef ? { evidenceRef } : {}),
    })
  }
  // An absent reference is intentionally left absent: the native adapter skips that
  // selection with its canonical reason rather than trusting caller-provided source identity.
  return { arguments: { contact_id: input.contactId, selections } }
}
