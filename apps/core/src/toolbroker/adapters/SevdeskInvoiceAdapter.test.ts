import { describe, expect, it } from 'vitest'
import { defaultSemanticConnectorAdapters } from './SemanticConnectorAdapters'

const adapter = defaultSemanticConnectorAdapters().find((entry) => entry.provider === 'sevdesk')!
const context = { connection_ref: 'sevdesk-1', source_mode: 'live' as const,
  fetched_at: '2026-10-18T14:00:00Z', request_ref: 'test-request' }
const intent = { operation: 'read' as const, provider: 'sevdesk', entity: 'invoice',
  mode: 'latest_n', count: 3, order_by: 'newest_first' as const,
  result_level: 'preview' as const }

describe('sevDesk invoice semantic adapter', () => {
  it('binds the documented HTTPS API and exact case-sensitive resource, not a renamed foreign connection', () => {
    const connection = (base_url: string) => ({ id: 'one', display_name: 'sevDesk',
      status: 'connected', base_url, metadata_json: { provider: 'sevdesk' } })
    expect(adapter.matchesConnection(connection('https://my.sevdesk.de/api/v1'))).toBe(true)
    for (const base of ['https://tenant.mocoapp.com/api/v1', 'https://my.sevdesk.de.attacker.test/api/v1',
      'http://my.sevdesk.de/api/v1', 'https://my.sevdesk.de/api/v2',
      'https://my.sevdesk.de:8443/api/v1', 'https://my.sevdesk.de/api/v1?elsewhere=1']) {
      expect(adapter.matchesConnection(connection(base))).toBe(false)
    }
    const resource = (key: string, path: string) => ({ id: 'resource', resource_key: key,
      display_name: 'Invoices', operations: [{ method: 'GET', path, operation_id: null }] })
    expect(adapter.matchesResource(resource('invoice', '/Invoice'))).toBe(true)
    expect(adapter.matchesResource(resource('invoices', '/invoices'))).toBe(false)
    expect(adapter.matchesResource(resource('invoice', '/invoice'))).toBe(false)
    expect(adapter.matchesResource(resource('invoice', '/Invoice/Factory/saveInvoice'))).toBe(false)
  })

  it('advertises an optional literal query and an unfiltered latest_n example', () => {
    expect(adapter.capability_card.when_to_use).toContain(
      '"Was sind die letzten drei sevdesk Rechnungen?"'
    )
    expect(adapter.capability_card.when_to_use).toContain(
      'mode=latest_n with count=3 and order_by=newest_first and omit query'
    )
    expect(adapter.capability_card.when_to_use).toContain('query is optional')
    expect(adapter.capability_card.when_to_use).toContain('query=WMV')
    expect(adapter.capability_card.when_to_use).toContain('filters.contact_id')
    expect(adapter.capability_card.when_not_to_use).toContain(
      'an unfiltered latest_n read requires query to be omitted'
    )
  })

  it('omits fulltextSearch for an unfiltered newest-three request', () => {
    const request = adapter.buildRequest(intent)
    expect(request).toEqual({ method: 'GET', path: '/Invoice', query: {
      limit: 100, offset: 0, countAll: true, embed: 'contact', showAll: true,
    } })
    expect(request.query).not.toHaveProperty('fulltextSearch')
  })

  it.each(['latest_n', 'search'])('sends a literal fulltext restriction and pagination for %s without inventing invoice-date sorting', (mode) => {
    const request = adapter.buildRequest({ ...intent, mode, query: 'WMV' })
    expect(request).toEqual({ method: 'GET', path: '/Invoice', query: {
      limit: 100, offset: 0, countAll: true, embed: 'contact', showAll: true, fulltextSearch: 'WMV',
    } })
    expect(adapter.requiresProviderRead?.({ ...intent, mode, query: 'WMV' })).toBe(true)
    expect(adapter.canHandle({ ...intent, provider: 'moco', mode, query: 'WMV' })).toBe(false)
  })

  it('preserves exact customer identity and ISO timezone bounds', () => {
    const from = '2026-10-01T00:00:00+02:00'
    const to = '2026-10-18T23:59:59+02:00'
    expect(adapter.buildRequest({ ...intent, filters: { contact_id: 42, status: 750 },
      date_range: { from, to } }).query).toMatchObject({
      'contact[id]': '42', 'contact[objectName]': 'Contact', status: 750,
      startDate: Date.parse(from) / 1000, endDate: Date.parse(to) / 1000,
    })
  })

  it('normalizes the sevDesk objects envelope and keeps source, net/gross and replay truth', () => {
    const rows = [
      { id: '1', invoiceNumber: 'RE-1', invoiceDate: '2026-10-01T00:00:00+02:00',
        contact: { id: '42', name: 'WMV Example' }, sumNet: '10.50', sumGross: '12.60',
        currency: 'EUR', status: 200, private_debug_data: 'must-not-leak' },
      { id: '2', invoiceNumber: 'RE-2', invoiceDate: '2026-10-17T00:00:00+02:00',
        contact: { id: '42' }, address: 'WMV Example\nPrivate Street 7', sumNet: '20',
        sumGross: '24', currency: 'EUR', status: 1000 },
      { id: '3', invoiceNumber: 'RE-3', invoiceDate: '2026-10-10T00:00:00+02:00',
        contact: { id: '43', name: 'Third Example' }, sumNet: '30', sumGross: '36',
        currency: 'EUR', status: 200 },
      { id: '4', invoiceNumber: 'RE-4', invoiceDate: '2026-09-20T00:00:00+02:00',
        contact: { id: '44', name: 'Fourth Example' }, sumNet: '40', sumGross: '48',
        currency: 'EUR', status: 200 },
    ]
    const result = adapter.normalize({ objects: rows }, intent, context)
    expect(result.records.map((entry) => entry.external_id)).toEqual(['2', '3', '1'])
    expect(result.records[0]).toMatchObject({ ref: 'sevdesk:invoice:2', provider: 'sevdesk',
      title: 'RE-2', customer_id: '42', customer_name: 'WMV Example', amount: 20,
      fields: { amount_basis: 'net', gross_amount: 24 } })
    expect(result.coverage.negative_claims_allowed).toBe(false)
    expect(result.status).toBe('partial')
    expect(result.warnings.some((entry) => entry.code === 'QUERY_NOT_APPLIED')).toBe(false)
    expect(result.provenance).toMatchObject({ provider: 'sevdesk', connection_ref: 'sevdesk-1',
      resource: 'invoice', operation: 'GET /Invoice' })
    expect(result.trust).toMatchObject({ data_classification: 'untrusted_observation', prompt_authority: false })
    const replay = adapter.captureReplayInput!(rows, intent, context, 'live')
    expect(adapter.replayNormalization!(replay).records).toEqual(result.records)
    expect(JSON.stringify(replay)).not.toContain('Private Street')
    expect(JSON.stringify(result)).not.toContain('must-not-leak')
  })

  it('applies oldest-first only to examined records until the Broker proves the complete scan', () => {
    const result = adapter.normalize([{ id: '2', invoiceNumber: '2', invoiceDate: '2026-10-17' },
      { id: '1', invoiceNumber: '1', invoiceDate: '2026-10-01' }],
    { ...intent, order_by: 'oldest_first' }, context)
    expect(result.records.map((entry) => entry.external_id)).toEqual(['1', '2'])
    expect(result.coverage.semantic_sort.direction).toBe('asc')
    expect(result.status).toBe('partial')
  })

  it('expands only sevDesk invoice identities and rejects a foreign-provider reference', () => {
    expect(adapter.buildRequest({ ...intent, mode: 'get_detail', record_ref: 'sevdesk:invoice:42' }))
      .toEqual({ method: 'GET', path: '/Invoice/42', query: {} })
    expect(() => adapter.buildRequest({ ...intent, mode: 'get_detail', record_ref: 'moco:invoice:42' }))
      .toThrow(/sevDesk detail reads require/)
    expect(() => adapter.buildRequest({ ...intent, mode: 'get_detail', record_ref: 'sevdesk:invoice:Factory' }))
      .toThrow(/sevDesk detail reads require/)
  })

  it('does not turn a provider error object into an empty invoice list', () => {
    expect(() => adapter.normalize({ error: { code: 'TOKEN_INVALID' } }, intent, context))
      .toThrow(/instead of records/)
  })
})
