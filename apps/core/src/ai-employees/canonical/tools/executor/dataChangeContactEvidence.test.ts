import { describe, expect, it, vi } from 'vitest'
import { ContactMailFieldSelectionSchema } from '../../../../services/atomic-units/ContactMailEnrichmentContracts'
import { mapDataChangeContactEvidence } from './dataChangeContactEvidence'

const contactId = '00000000-0000-4000-8000-000000000011'
const mailId = '00000000-0000-4000-8000-000000000012'
const evidence = { mail_id: mailId, excerpt: 'Gerald Blumberg\nMusterstraße 12\nLeitung\nSolvik', proof: 'Literal signature of this contact' }
const page = (sources: unknown[], nextCursor: string | null = null) => JSON.stringify({
  status: 'formality_selection_pending', formalityEvidence: { sources, hasMore: nextCursor !== null, nextCursor },
})

describe('data.change contact mail-evidence mapping', () => {
  it('maps Harald address, role and company without replacing native source checks', async () => {
    const execute = vi.fn()
    const result = await mapDataChangeContactEvidence({
      contactId, fields: { address: 'Musterstraße 12', role: 'Leitung', company: 'Solvik' }, evidence,
    }, execute)
    expect(execute).not.toHaveBeenCalled()
    expect(result).toEqual({ arguments: { contact_id: contactId, selections: [
      { field: 'address', value: 'Musterstraße 12', sourceMailId: mailId, excerpt: evidence.excerpt, proof: evidence.proof, kind: 'person_signature' },
      { field: 'role', value: 'Leitung', sourceMailId: mailId, excerpt: evidence.excerpt, proof: evidence.proof, kind: 'person_signature' },
      { field: 'company', value: 'Solvik', sourceMailId: mailId, excerpt: evidence.excerpt, proof: evidence.proof, kind: 'person_signature' },
    ] } })
    if ('arguments' in result) for (const selection of result.arguments.selections) {
      expect(ContactMailFieldSelectionSchema.safeParse(selection).success).toBe(true)
    }
  })

  it('resolves Nora du from current native discovery and follows its continuation', async () => {
    const execute = vi.fn().mockResolvedValueOnce(page([], 'cursor-issued-by-host'))
      .mockResolvedValueOnce(page([{ sourceMailId: mailId, evidenceRef: 'current-host-evidence-ref' }]))
    const result = await mapDataChangeContactEvidence({
      contactId, fields: { salutation: 'du' }, evidence: { ...evidence, excerpt: 'Liebe Nora, danke dir!' },
    }, execute)
    expect(execute.mock.calls).toEqual([
      ['crm_contact_enrich_from_mail', { contact_id: contactId, selections: [] }],
      ['crm_contact_enrich_from_mail', { contact_id: contactId, selections: [], formality_cursor: 'cursor-issued-by-host' }],
    ])
    expect(result).toEqual({ arguments: { contact_id: contactId, selections: [{
      field: 'formality', value: 'du', sourceMailId: mailId, evidenceRef: 'current-host-evidence-ref',
      excerpt: 'Liebe Nora, danke dir!', proof: evidence.proof, kind: 'owner_sent_formality',
    }] } })
  })

  it('does not mint a reference for an unavailable or wrong-owner source', async () => {
    const result = await mapDataChangeContactEvidence({ contactId, fields: { salutation: 'Sie' }, evidence },
      vi.fn().mockResolvedValue(page([{ sourceMailId: contactId, evidenceRef: 'unrelated-ref' }])))
    expect(result).toMatchObject({ arguments: { selections: [{ field: 'formality', sourceMailId: mailId }] } })
    if ('arguments' in result) expect(result.arguments.selections[0]).not.toHaveProperty('evidenceRef')
  })

  it('returns the native permission refusal unchanged and never manufactures selections', async () => {
    const raw = JSON.stringify({ error_code: 'POLICY_DENIED', message: 'Native writer denied this principal' })
    const result = await mapDataChangeContactEvidence({ contactId, fields: { salutation: 'du' }, evidence }, vi.fn().mockResolvedValue(raw))
    expect(result).toEqual({ refusal: raw })
  })

  it('reports incomplete discovery explicitly rather than pretending the cited mail is absent', async () => {
    const execute = vi.fn().mockResolvedValue(page([], 'repeated-cursor'))
    const result = await mapDataChangeContactEvidence({ contactId, fields: { salutation: 'du' }, evidence }, execute)
    expect(execute).toHaveBeenCalledTimes(2)
    expect('refusal' in result && JSON.parse(result.refusal)).toMatchObject({
      status: 'rejected', error_code: 'DATA_CHANGE_EVIDENCE_DISCOVERY_UNAVAILABLE',
      detected: { reason: 'invalid_or_repeated_formality_cursor' },
    })
  })

  it('preserves literal evidence for the native author and excerpt verification', async () => {
    const foreign = { ...evidence, excerpt: 'Quoted foreign address', proof: 'Claimed signature' }
    const result = await mapDataChangeContactEvidence({ contactId, fields: { address: 'foreign address' }, evidence: foreign }, vi.fn())
    expect(result).toMatchObject({ arguments: { selections: [{ excerpt: foreign.excerpt, proof: foreign.proof }] } })
  })
})
