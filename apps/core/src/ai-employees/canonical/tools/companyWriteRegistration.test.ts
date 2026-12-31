import { describe, expect, it } from 'vitest'
import { getCanonicalAgentToolRegistryEntry } from './registry'
import { canonicalAgentToolSchemas, compileProviderSafeJsonSchema } from './schemas'

const COMPANY_ID = '55555555-5555-4555-8555-555555555555'
const CONTACT_ID = '66666666-6666-4666-8666-666666666666'

describe('Company write tool contracts', () => {
  it('accepts Company create fields and an exact optional existing contact id', () => {
    expect(
      canonicalAgentToolSchemas.company_create.safeParse({
        name: 'Northwind',
        website: 'https://northwind.example',
        industry: 'Logistics',
        size: '1-50 employees',
        contact_id: CONTACT_ID,
      }).success
    ).toBe(true)
    expect(
      canonicalAgentToolSchemas.company_create.safeParse({
        name: 'Northwind',
        contact_id: 'not-a-contact-id',
      }).success
    ).toBe(false)
    expect(
      canonicalAgentToolSchemas.company_create.safeParse({
        name: 'Northwind',
        tenant_id: COMPANY_ID,
      }).success
    ).toBe(false)
  })

  it('accepts field updates or an exact contact link by itself, but not an empty update', () => {
    expect(
      canonicalAgentToolSchemas.company_update.safeParse({
        company_id: COMPANY_ID,
        industry: 'Software',
        contact_id: CONTACT_ID,
      }).success
    ).toBe(true)
    expect(
      canonicalAgentToolSchemas.company_update.safeParse({
        company_id: COMPANY_ID,
        contact_id: CONTACT_ID,
      }).success
    ).toBe(true)
    expect(
      canonicalAgentToolSchemas.company_update.safeParse({ company_id: COMPANY_ID }).success
    ).toBe(false)
  })

  it('accepts only an exact Company ID for restore', () => {
    expect(
      canonicalAgentToolSchemas.company_restore.safeParse({ company_id: COMPANY_ID }).success
    ).toBe(true)
    expect(
      canonicalAgentToolSchemas.company_restore.safeParse({
        company_id: COMPANY_ID,
        tenant_id: '11111111-1111-4111-8111-111111111111',
      }).success
    ).toBe(false)
  })

  it.each([
    [
      'company_create',
      'company.create',
      ['name', 'website', 'domain', 'industry', 'size', 'contact_id'],
    ],
    [
      'company_update',
      'company.update',
      ['company_id', 'name', 'website', 'domain', 'industry', 'size', 'contact_id'],
    ],
    ['company_restore', 'company.restore', ['company_id']],
  ] as const)('registers %s as one idempotent Chat CoreEngine write', (name, intent, keys) => {
    const entry = getCanonicalAgentToolRegistryEntry(name)
    const providerSchema = compileProviderSafeJsonSchema(canonicalAgentToolSchemas[name])

    expect(entry.scopes).toEqual(['chat'])
    expect(entry.handlerKind).toBe('coreengine_intent')
    expect(entry.coreEngineIntent).toBe(intent)
    expect(entry.aliases).toEqual([])
    expect(entry.metadata).toMatchObject({ idempotent: true, side_effects: true })
    expect(Object.keys(providerSchema.properties as Record<string, unknown>).sort()).toEqual(
      [...keys].sort()
    )
    expect(providerSchema.additionalProperties).toBe(false)
    expect(entry.description).toContain('explicitly asks')
    if (name === 'company_restore') {
      expect(entry.description).toContain('company_id')
      expect(entry.description).toContain('never guess')
    } else {
      expect(entry.description).toContain('contact_id')
    }
  })
})
