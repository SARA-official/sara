import { describe, expect, it } from 'vitest'
import {
  parseResearchContactObservations,
  readStoredResearchContactObservations,
  type ResearchContactObservationRejectionReason,
} from './ResearchContactObservation'

const sourceRef = 'email_message:44444444-4444-4444-8444-444444444444'
const sourceUrl = 'https://example.test/test-178'
const sourceQuote = 'Dr. TEST 1.78 1530, MBA — TEST Firma, https://example.test; test178@example.test; +43 123456; Forschung.'
const person = {
  kind: 'person', first_name: 'TEST', last_name: '1.78 1530',
  title_before: 'Dr.', title_after: 'MBA', company_name: 'TEST Firma',
  company_website: 'https://example.test', email: 'test178@example.test',
  phone: '+43 123456', role: 'Forschung',
  source_ref: sourceRef, source_url: sourceUrl, source_quote: sourceQuote,
}
const pins = { source_version: '2026-11-09T15:30:00.000Z', source_hash: 'a'.repeat(64) }
const finding = { summary_text: sourceQuote, source_refs: [sourceRef], metadata: { source_url: sourceUrl } }

function parse(
  value: unknown,
  findings: Parameters<typeof parseResearchContactObservations>[1] = [finding]
) {
  const reasons: ResearchContactObservationRejectionReason[] = []
  const observations = parseResearchContactObservations(value, findings, (reason) => reasons.push(reason))
  return { observations, reasons }
}

describe('source-grounded research CRM observations', () => {
  it('retains separately typed real fields and the exact source identity/quote', () => {
    expect(parse([person])).toEqual({ observations: [person], reasons: [] })
  })

  it('preserves a complete sourced address without inventing address parts', () => {
    const address = 'TEST Gasse 1, 1010 TEST Ort'
    const quote = `${sourceQuote} Adresse: ${address}.`
    const observation = { ...person, address, source_quote: quote }
    expect(parse([observation], [{ ...finding, summary_text: quote }]).observations)
      .toEqual([observation])
    expect(parse([{ ...person, address }]).reasons).toEqual(['crm_entity_field_not_in_quote'])
    expect(parse([{ ...observation, address: 'x'.repeat(1001) }]).reasons)
      .toEqual(['crm_entity_invalid_shape'])
    expect(readStoredResearchContactObservations([{ ...observation, ...pins }])).toEqual([{ ...observation, ...pins }])
  })

  it('accepts no observations from an old evaluation without the optional field', () => {
    expect(parse(undefined)).toEqual({ observations: [], reasons: [] })
  })

  it('accepts case/NFKC field matching without altering source quotation bytes', () => {
    expect(parse([{ ...person, first_name: 'test', last_name: '１.７８ １５３０' }]).observations)
      .toHaveLength(1)
  })

  it('requires one cited text, not a stitched quotation or text in another source', () => {
    expect(parse([{ ...person, source_quote: `${sourceQuote} fabricated` }]).reasons)
      .toEqual(['crm_entity_quote_not_in_source'])
    expect(parse([{ ...person, source_ref: 'email_message:uncited' }]).reasons)
      .toEqual(['crm_entity_source_not_cited'])
    const split = [{ ...finding, summary_text: 'Dr. TEST' }, { ...finding, summary_text: '1.78 1530, MBA' }]
    expect(parse([{ ...person, source_quote: 'Dr. TEST 1.78 1530, MBA' }], split).observations).toEqual([])
  })

  it('accepts a named source excerpt already supplied as metadata', () => {
    expect(parse([person], [{ ...finding, summary_text: 'A summary.', metadata: {
      source_url: sourceUrl, source_excerpt: sourceQuote,
    } }]).observations).toEqual([person])
  })

  it('does not accept quote text hidden in unrelated metadata or another citation', () => {
    const findings = [{ ...finding, summary_text: 'Other text.', metadata: { source_url: sourceUrl, arbitrary_text: sourceQuote } }]
    expect(parse([person], findings).reasons).toEqual(['crm_entity_quote_not_in_source'])
  })

  it('does not trust fabricated attributes, partial words or combined names', () => {
    expect(parse([{ ...person, mobile: '+43 999999' }]).reasons).toEqual(['crm_entity_field_not_in_quote'])
    expect(parse([{ ...person, title_before: 'Fors' }]).reasons).toEqual(['crm_entity_field_not_in_quote'])
    const nameMix = { ...person, first_name: 'TEST', last_name: 'Firma' }
    expect(parse([nameMix]).reasons).toEqual(['crm_entity_field_not_in_quote'])
  })

  it('requires a source-backed URL, never an invented page identity', () => {
    expect(parse([{ ...person, source_url: 'https://invented.test/' }]).reasons)
      .toEqual(['crm_entity_source_url_not_grounded'])
    const quotedUrl = { ...person, source_url: 'https://example.test' }
    expect(parse([quotedUrl], [{ ...finding, metadata: {} }]).observations).toHaveLength(1)
  })

  it('does not ground an identifier by a prefix of a different address or URL', () => {
    const quote = 'TEST 1.78 1530 test178@example.test.evil https://example.test.evil'
    expect(parse([{ ...person, source_quote: quote, title_before: undefined,
      title_after: undefined, company_name: undefined, company_website: undefined,
      phone: undefined, role: undefined }], [{ ...finding, summary_text: quote }]).reasons)
      .toEqual(['crm_entity_field_not_in_quote'])
    expect(parse([{ ...person, source_quote: quote, source_url: 'https://example.test' }], [
      { ...finding, summary_text: quote, metadata: {} },
    ]).reasons).toEqual(['crm_entity_source_url_not_grounded'])
  })

  it('requires a company name and website literally from the quotation', () => {
    const company = {
      kind: 'company', name: 'TEST Firma', website: 'https://example.test',
      source_ref: sourceRef, source_url: sourceUrl, source_quote: sourceQuote,
    }
    expect(parse([company]).observations).toEqual([company])
    expect(parse([{ ...company, website: undefined }]).reasons).toEqual(['crm_entity_invalid_shape'])
  })

  it.each([
    { ...person, extra: 'unadmitted field' },
    { ...person, email: 'not-an-email' },
    { ...person, linkedin_url: 'javascript:bad' },
    { ...person, website: 'https://user:password@example.test' },
    { ...person, first_name: '' },
    { ...person, source_quote: 'x'.repeat(1501) },
  ])('ignores a malformed observation without rejecting another valid one', (invalid) => {
    const result = parse([invalid, person])
    expect(result.observations).toEqual([person])
    expect(result.reasons).toEqual(['crm_entity_invalid_shape'])
  })

  it('keeps multibyte observations inside the bounded metadata allowance', () => {
    const quote = `${sourceQuote} ${'漢'.repeat(1300)}`
    const large = { ...person, source_quote: quote }
    const values = Array.from({ length: 16 }, () => large)
    const result = parse(values, [{ ...finding, summary_text: quote }])
    expect(result.observations.length).toBeGreaterThan(0)
    expect(result.observations.length).toBeLessThan(16)
    expect(Buffer.byteLength(JSON.stringify(result.observations), 'utf8')).toBeLessThanOrEqual(24000)
    expect(result.reasons).toContain('crm_entities_budget_exceeded')
    expect(readStoredResearchContactObservations(values)).toEqual([])
  })

  it('bounds the array and stored metadata without silently accepting excess entries', () => {
    expect(parse([{ ...person, ...pins }]).reasons).toEqual(['crm_entity_invalid_shape'])
    expect(parse(Array.from({ length: 17 }, () => person)).reasons).toEqual(['crm_entities_limit_exceeded'])
    expect(parse({ ...person }).reasons).toEqual(['crm_entities_invalid_shape'])
    expect(readStoredResearchContactObservations([person])).toEqual([])
    expect(readStoredResearchContactObservations([{ ...person, ...pins }])).toEqual([{ ...person, ...pins }])
    expect(readStoredResearchContactObservations([{ ...person, extra: true }])).toEqual([])
    expect(readStoredResearchContactObservations(Array.from({ length: 17 }, () => person))).toEqual([])
  })
})
