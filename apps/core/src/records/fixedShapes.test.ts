// The shapes and refusals of the failed steps of the runs of 2027-01-01, one case each.
import { describe, expect, it } from 'vitest'
import { normalizeToolArguments } from '../ai-runtime/tools/ToolCallNormalizer'
import { workspaceReadSingleSchema } from '../ai-employees/canonical/tools/schemas'
import { decodeDataChange } from '../ai-employees/canonical/runtime/dataChange'
import { resolveModelReferences } from '../toolbroker/ModelReferenceBroker'

const id = '11111111-1111-4111-8111-111111111111'
const refusal = (value: unknown) => { try { decodeDataChange(value) } catch (error) { return (error as Error).message } return 'accepted' }
const company = (fields: object) => ({ entity: 'company', fields: { name: 'Musterwerk', ...fields } })

describe('Shapes with one reading', () => {
  it('takes a text where a list belongs', () => {
    expect(decodeDataChange(company({ services: 'Proofreading, Translation (DE, EN)' })).fields.services).toEqual(['Proofreading', 'Translation (DE, EN)'])
  })
  it('takes the address, phone and e-mail under the names a model guesses', () => {
    expect(decodeDataChange(company({ address: { street: 'Musterweg 1', zip: '1010', city: 'Wien' }, phone: '+43 1 5550100', email: 'office@musterwerk.example' })).fields)
      .toMatchObject({ postal_addresses: [{ line_1: 'Musterweg 1', postal_code: '1010', locality: 'Wien' }], phones: [{ number: '+43 1 5550100' }], emails: [{ address: 'office@musterwerk.example' }] })
  })
  it('takes field_provenance written inside fields', () => {
    const change = decodeDataChange({ entity: 'contact_company', reference: 'contact:' + id, fields: { company_id: id, role_title: 'Owner',
      field_provenance: { role_title: { source_ref: 'email_message:' + id, quote_or_reason: 'Owner' } } } })
    expect(change.field_provenance?.role_title?.quote_or_reason).toBe('Owner')
    expect(change.fields).not.toHaveProperty('field_provenance')
  })
  it('answers a wrong size with the allowed values', () => {
    const said = refusal(company({ size: 'EPU' }))
    expect(said).toContain('"1-10", "11-50"')
    expect(said).toContain('send "1-10" for a one-person business')
    expect(said).toContain('Nothing was changed')
  })
  it('says what an address needs', () => {
    expect(refusal(company({ postal_addresses: 'Musterweg 1, Wien' }))).toContain('takes a list of objects such as {line_1: "Musterweg 1"')
    expect(refusal(company({ postal_addresses: [{ postal_code: '1010' }] }))).toContain('needs line_1 (street and number) or locality (city)')
  })
  it('takes max_results as the count of a read', () => {
    expect(normalizeToolArguments('workspace_read', { domain: 'email', read_mode: 'list', answer_contract: 'list', max_results: 5 }, workspaceReadSingleSchema))
      .toEqual({ domain: 'email', read_mode: 'list', answer_contract: 'list', count: 5 })
  })
  it('refuses a sign with the number 0 as unknown instead of reading it', () => {
    expect(() => resolveModelReferences({ record_ref: 'broker_reference_0' }, { modelReferences: new Map() },
      { tenantId: id, actorId: id, sessionId: id, runId: id, turnId: id })).toThrow('no read of this turn showed it')
  })
})
