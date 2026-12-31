import { describe, expect, it, vi } from 'vitest'
import { companyStructuredMetadata, verifyCompanySourceRefs, companySourceReadContainsUrl } from './CompanyStructuredFields'

const ref = { ref: 'https://firmen.wko.at/source', run_id: '66666666-6666-4666-8666-666666666666', step_id: '77777777-7777-4777-8777-777777777777' }
function sourceDb(row: unknown) {
  const query: any = {}
  for (const key of ['innerJoin', 'select', 'where']) query[key] = vi.fn(() => query)
  query.executeTakeFirst = vi.fn(async () => row)
  return { selectFrom: vi.fn(() => query) } as any
}

describe('structured company facts and provenance', () => {
  it('preserves unrelated metadata and additive provenance while keeping facts out of names/notes', () => {
    const before = { source: 'research', unrelated: { keep: true }, source_refs: [ref] }
    expect(companyStructuredMetadata(before, { vat_id: ' atu57096109 ', services: ['Controlling'], source_refs: [ref] })).toEqual({
      ...before, vat_id: 'ATU' + '57096109', services: ['Controlling'], source_refs: [ref],
    })
    expect(before).not.toHaveProperty('vat_id')
    expect(companyStructuredMetadata(before, {})).toEqual(before)
  })
  it('accepts a literal URL only after its exact stored source read passed the canonical query', async () => {
    await expect(verifyCompanySourceRefs(sourceDb({ input_json: { capability_id: 'sara.web.research', mode: 'page_read', url: ref.ref }, result_json: { tool_result: JSON.stringify({ result: { status: 'success', records: [{ url: ref.ref, text: 'Source text' }] } }) } }), 'tenant', 'owner', [ref])).resolves.toBeUndefined()
  })
  it('does not treat a URL in search prose, a failed page, an empty page or a fabricated URL as provenance', () => {
    const input_json = { capability_id: 'sara.web.research', mode: 'page_read', url: ref.ref }
    const result_json = { tool_result: { result: { status: 'success', records: [{ url: ref.ref, text: 'Source text' }] } } }
    expect(companySourceReadContainsUrl({ input_json, result_json }, ref.ref)).toBe(true)
    expect(companySourceReadContainsUrl({ input_json, result_json }, 'https://fabricated.invalid')).toBe(false)
    expect(companySourceReadContainsUrl({ input_json: { ...input_json, mode: 'search' }, result_json }, ref.ref)).toBe(false)
    expect(companySourceReadContainsUrl({ input_json, result_json: { tool_result: { result: { status: 'error', records: [] } } } }, ref.ref)).toBe(false)
  })
  it('rejects a missing, query-filtered inaccessible or unrelated source row', async () => {
    await expect(verifyCompanySourceRefs(sourceDb(undefined), 'tenant', 'owner', [ref])).rejects.toMatchObject({ code: 'COMPANY_SOURCE_UNVERIFIED' })
    await expect(verifyCompanySourceRefs(sourceDb({ input_json: {}, result_json: { text: 'Not the cited page' } }), 'tenant', 'owner', [ref])).rejects.toMatchObject({ code: 'COMPANY_SOURCE_UNVERIFIED' })
  })
})
