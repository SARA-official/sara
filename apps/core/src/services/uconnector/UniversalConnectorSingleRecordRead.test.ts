import { operationEffectFingerprint } from './recordUtils'
import { describe, expect, it, vi } from 'vitest'

import { UniversalConnectorService } from './UniversalConnectorService'

/**
 * — the same defect class as #518, at the generic `uconnector_connection_action`
 * call sites.
 *
 * #518 fixed `extractRecordsFromResponse` and opted the Tool Broker's two `get_detail` sites
 * into the fix. Everything else that reads a provider — the six generic
 * `uconnector_connection_action` sites in `uconnectorTools.ts`, and the controlled-write
 * canary's `'get'` role — reaches the provider through this same
 * `UniversalConnectorService.executeReadOperation`, without passing the opt-in. So a detail
 * read through any of them still had the response scanned for a nested
 * `data`/`items`/`results`/`records` key, and could silently return a *different object* under
 * a success status. These cases exercise that shared method, not a call site, because the fix
 * belongs at the boundary the call sites share.
 *
 * The `items` fixture below has the Moco `GET /invoices/{id}` shape with invented values,
 * invoice 9000101 / line item 40000021, as in `recordUtils.test.ts`.
 */
const mocoInvoiceDetail = {
  id: 9000101,
  identifier: 'AR-2026-0101',
  date: '2026-08-18',
  status: 'sent',
  customer_id: 700000041,
  net_total: 480,
  currency: 'EUR',
  items: [
    {
      id: 40000021,
      type: 'item',
      title: 'Wartungspaket Beispielseite für 3 Monate (15.08. – 14.11.2026)',
      net_total: 480,
    },
  ],
}

function buildService(responseData: unknown) {
  const fetchPath = vi.fn(async () => ({
    ok: true,
    status: 200,
    data: responseData,
  }))
  const service = new UniversalConnectorService({} as any, {} as any, { fetchPath } as any)
  const instance = service as any
  instance.getConnectionRow = vi.fn(async () => ({
    id: 'connection-1',
    tenant_id: 'tenant-1',
    base_url: 'https://example.test',
    display_name: 'Moco',
    status: 'active',
    reads_enabled: true,
    credential_api_key_id: null,
  }))
  instance.assertConnectionUsable = vi.fn()
  instance.getResourceRow = vi.fn(async () => ({
    resource_key: 'invoices',
    operations_json: [
      { method: 'GET', path: '/invoices/{id}' },
      { method: 'GET', path: '/invoices' },
      { method: 'GET', path: '/deals/{id}/flow' },
      { method: 'GET', path: '/invoices/ref/{ref}' },
    ].map(operation => ({ ...operation, effect_assessment: {
      schema: 'sara.uconnector.operation_effect.v1', id: '11111111-1111-4111-8111-111111111111',
      operation_fingerprint: operationEffectFingerprint(operation), effects: ['read'],
      explanation: 'Liest laut Provider-Dokumentation.', evidence_quotes: ['Read invoice'],
      source_url: 'https://example.test/docs', source_retrieved_at: '2026-10-27T00:00:00.000Z',
      classified_at: '2026-10-27T00:00:00.000Z', provider: 'fixture', model: 'fixture',
      authorization: { enabled: true, revision: 0, enabled_at: null, enabled_by: null },
    } })),
  }))
  instance.resolveAuth = vi.fn(async () => ({}))
  instance.resolveStaticHeaders = vi.fn(() => ({}))
  instance.recordProviderReadSuccess = vi.fn(async () => {})
  instance.recordProviderReadFailure = vi.fn(async () => {})
  return { service, fetchPath }
}

const detailOperation = { method: 'GET', path: '/invoices/{id}' } as any
const listOperation = { method: 'GET', path: '/invoices' } as any
const subCollectionOperation = { method: 'GET', path: '/deals/{id}/flow' } as any

describe('executeReadOperation single-record reads', () => {
  it('returns the invoice, not its own line item, for a generic detail read that opts into nothing', async () => {
    // This is the call shape used by every generic call site: no `single_record` flag anywhere.
    // Pre-fix this resolves to the line item { id: 40000021, ... } and reports it as the record.
    const { service } = buildService(mocoInvoiceDetail)
    const read = await service.executeReadOperation('tenant-1', 'connection-1', 'invoices', {
      operation: detailOperation,
      path_params: { id: '9000101' },
      query_params: {},
      response_root_path: null,
      limit: 20,
    })

    expect(read.records).toHaveLength(1)
    expect(read.records[0]).toEqual(mocoInvoiceDetail)
    expect((read.records[0] as any).id).toBe(9000101)
  })

  it('fails loudly instead of reporting a different record as a success', async () => {
    // A provider whose detail response is genuinely a single wrapped object of the WRONG record.
    // Nothing downstream can tell a wrong record from a right one once it is labelled success,
    // so the read must raise rather than return.
    const { service } = buildService({ id: 40000021, title: 'a line item' })
    await expect(
      service.executeReadOperation('tenant-1', 'connection-1', 'invoices', {
        operation: detailOperation,
        path_params: { id: '9000101' },
        query_params: {},
        response_root_path: null,
      })
    ).rejects.toMatchObject({
      code: 'PROVIDER_RESPONSE_INVALID',
      safeDetails: {
        reason: 'identity_mismatch',
        requested_record_id: '9000101',
        returned_record_id: '40000021',
      },
    })
  })

  it('fails loudly when a detail read comes back with something other than one record', async () => {
    const { service } = buildService({ data: [{ id: 1 }, { id: 2 }] })
    await expect(
      service.executeReadOperation('tenant-1', 'connection-1', 'invoices', {
        operation: detailOperation,
        path_params: { id: '9000101' },
        query_params: {},
        response_root_path: null,
      })
    ).rejects.toMatchObject({
      code: 'PROVIDER_RESPONSE_INVALID',
      safeDetails: { reason: 'not_exactly_one_record' },
    })
  })

  it('leaves plain list reads alone', async () => {
    const { service } = buildService({ items: [{ id: 1 }, { id: 2 }] })
    const read = await service.executeReadOperation('tenant-1', 'connection-1', 'invoices', {
      operation: listOperation,
      query_params: {},
      response_root_path: null,
    })
    expect(read.records).toEqual([{ id: 1 }, { id: 2 }])
  })

  it('unwraps an envelope-shaped detail response instead of returning the envelope', async () => {
    // Pipedrive answers `GET /deals/{id}` with { success, data: {…} }. Treating the body as the
    // record verbatim would hand back the envelope — the same silent wrong-object failure in the
    // other direction. The body carries no identity of its own, so it is unwrapped.
    const { service } = buildService({
      success: true,
      data: { id: 9000101, title: 'AR-2026-0101' },
    })
    const read = await service.executeReadOperation('tenant-1', 'connection-1', 'invoices', {
      operation: detailOperation,
      path_params: { id: '9000101' },
      query_params: {},
      response_root_path: null,
    })
    expect(read.records).toEqual([{ id: 9000101, title: 'AR-2026-0101' }])
  })

  it('accepts a detail read addressed by a business reference on a record that also has an id', async () => {
    // Regression found by review after #580 merged: the record is exactly the one asked for, and
    // the guard rejected it because it compared only the FIRST identity key present.
    const { service } = buildService({ id: 9000101, ref: 'AR-2026-0101', status: 'sent' })
    const read = await service.executeReadOperation('tenant-1', 'connection-1', 'invoices', {
      operation: { method: 'GET', path: '/invoices/ref/{ref}' } as any,
      path_params: { ref: 'AR-2026-0101' },
      query_params: {},
      response_root_path: null,
    })
    expect(read.records).toEqual([{ id: 9000101, ref: 'AR-2026-0101', status: 'sent' }])
  })

  it('accepts a detail read whose trailing parameter was bound from external_id', async () => {
    // The controlled-write canary binds `{ id, external_id }` to the same activation-derived
    // reference; when that reference is not the provider's primary key, the correct record comes
    // back carrying its own `id` alongside it.
    const { service } = buildService({ id: 771, external_id: 'evt-9', title: 'run-1' })
    const read = await service.executeReadOperation('tenant-1', 'connection-1', 'invoices', {
      operation: detailOperation,
      path_params: { external_id: 'evt-9' },
      query_params: {},
      response_root_path: null,
    })
    expect(read.records).toEqual([{ id: 771, external_id: 'evt-9', title: 'run-1' }])
  })

  it('leaves a parameter-scoped sub-collection read alone', async () => {
    // `/deals/{id}/flow` has a path parameter and is still a list. Treating "has a parameter"
    // as "is a detail read" would break the linked-context reads at uconnectorTools.ts:954,
    // which are exactly these paths.
    const { service } = buildService({ data: [{ id: 11 }, { id: 12 }] })
    const read = await service.executeReadOperation('tenant-1', 'connection-1', 'invoices', {
      operation: subCollectionOperation,
      path_params: { id: '77' },
      query_params: {},
      response_root_path: null,
    })
    expect(read.records).toEqual([{ id: 11 }, { id: 12 }])
  })

  it('lets an explicit caller flag override the derivation in both directions', async () => {
    // The Tool Broker knows its own read mode and passes it; an explicit `false` must keep list
    // handling even on a detail-shaped path.
    const { service } = buildService({ items: [{ id: 1 }, { id: 2 }] })
    const read = await service.executeReadOperation('tenant-1', 'connection-1', 'invoices', {
      operation: detailOperation,
      path_params: { id: '9000101' },
      query_params: {},
      response_root_path: null,
      single_record: false,
    })
    expect(read.records).toEqual([{ id: 1 }, { id: 2 }])
  })

  it('still honours an explicit response_root_path on a detail read', async () => {
    const { service } = buildService({ data: { id: 9000101, identifier: 'AR-2026-0101' } })
    const read = await service.executeReadOperation('tenant-1', 'connection-1', 'invoices', {
      operation: detailOperation,
      path_params: { id: '9000101' },
      query_params: {},
      response_root_path: 'data',
    })
    expect(read.records).toEqual([{ id: 9000101, identifier: 'AR-2026-0101' }])
  })
})
