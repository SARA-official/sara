import { describe, expect, it } from 'vitest'
import {
  appendQueryParams,
  applyExactTargetPathTemplate,
  applyPathTemplate,
  buildFieldIndexRows,
  buildPayloadDiff,
  extractRecordsFromResponse,
  getValueAtPath,
  hashPayload,
  inferOperation,
  normalizeObjectType,
  operationBindingIsCompatible,
  operationPathUsesExactTarget,
} from '../../services/uconnector/recordUtils'

describe('uConnector record utilities', () => {
  it('extracts record arrays from configured and common response roots', () => {
    expect(extractRecordsFromResponse({ invoices: [{ id: 1 }] }, 'invoices')).toEqual([{ id: 1 }])
    expect(extractRecordsFromResponse({ data: [{ id: 2 }] })).toEqual([{ id: 2 }])
    expect(extractRecordsFromResponse({ items: [{ id: 3 }] })).toEqual([{ id: 3 }])
    expect(extractRecordsFromResponse({ id: 4 })).toEqual([{ id: 4 }])
  })

  it('handles common REST envelopes without counting empty wrappers as records', () => {
    expect(extractRecordsFromResponse({ success: true, data: null })).toEqual([])
    expect(extractRecordsFromResponse({ success: true, data: [] })).toEqual([])
    expect(extractRecordsFromResponse({ success: true, data: { id: 306 } })).toEqual([{ id: 306 }])
    expect(extractRecordsFromResponse({ success: true, data: [{ id: 306 }] })).toEqual([
      { id: 306 },
    ])
  })

  it('reads nested values and hashes objects stably', () => {
    const left = { b: 2, a: { c: 1 } }
    const right = { a: { c: 1 }, b: 2 }

    expect(getValueAtPath(left, 'a.c')).toBe(1)
    expect(hashPayload(left)).toBe(hashPayload(right))
  })

  it('normalizes object types and fills path templates', () => {
    expect(normalizeObjectType(' Pipedrive Deals! ')).toBe('pipedrive_deals')
    expect(applyPathTemplate('/deals/{id}/comments', { id: 'abc 123' })).toBe(
      '/deals/abc%20123/comments'
    )
    expect(applyPathTemplate('/deals/:external_id', { external_id: 'abc 123' })).toBe(
      '/deals/abc%20123'
    )
    expect(() => applyPathTemplate('/deals/{id}', {})).toThrow(/Missing value/)
  })

  it('requires method-role compatibility and an exact path target for deletes', () => {
    expect(operationBindingIsCompatible('delete', 'DELETE')).toBe(true)
    expect(operationBindingIsCompatible('delete', 'POST')).toBe(false)
    expect(operationBindingIsCompatible('update', 'DELETE')).toBe(false)
    expect(operationBindingIsCompatible('list', 'GET')).toBe(true)
    expect(operationPathUsesExactTarget('/deals/{id}')).toBe(true)
    expect(operationPathUsesExactTarget('/deals/:external_id')).toBe(true)
    expect(operationPathUsesExactTarget('/deals')).toBe(false)
    expect(operationPathUsesExactTarget('/companies/{company_id}/deals/{deal_id}')).toBe(false)
    expect(applyExactTargetPathTemplate('/deals/{deal_id}', 'abc 123')).toBe('/deals/abc%20123')
    expect(() =>
      applyExactTargetPathTemplate('/companies/{company_id}/deals/{deal_id}', 'deal-42')
    ).toThrow(/exactly one path parameter/)
  })

  it('appends query params without overwriting the base path', () => {
    expect(
      appendQueryParams('/invoices?status=open', {
        from: '2026-01-01',
        limit: 50,
      })
    ).toBe('/invoices?status=open&from=2026-01-01&limit=50')
  })

  it('infers generic operation roles from discovered operations', () => {
    const operations = [
      { method: 'GET', path: '/deals' },
      { method: 'GET', path: '/deals/{id}' },
      { method: 'POST', path: '/deals' },
      { method: 'PATCH', path: '/deals/{id}' },
      { method: 'POST', path: '/deals/{id}/comments', summary: 'Create comment' },
      { method: 'DELETE', path: '/deals/{id}' },
      { method: 'DELETE', path: '/deals' },
    ]

    expect(inferOperation(operations, 'list')?.path).toBe('/deals')
    expect(inferOperation(operations, 'get')?.path).toBe('/deals/{id}')
    expect(inferOperation(operations, 'create')?.path).toBe('/deals')
    expect(inferOperation(operations, 'update')?.path).toBe('/deals/{id}')
    expect(inferOperation(operations, 'comment')?.path).toBe('/deals/{id}/comments')
    expect(inferOperation(operations, 'delete')?.path).toBe('/deals/{id}')
  })

  it('does not infer a collection DELETE as a governed exact-target operation', () => {
    expect(inferOperation([{ method: 'DELETE', path: '/deals' }], 'delete')).toBeNull()
  })

  it('does not infer lifecycle actions as generic creates', () => {
    const operations = [
      { method: 'GET', path: '/invoices' },
      { method: 'GET', path: '/invoices/{id}' },
      { method: 'POST', path: '/invoices/{id}/validate', summary: 'Validate invoice' },
      { method: 'POST', path: '/invoices/{id}/payments', summary: 'Register payment' },
    ]

    expect(inferOperation(operations, 'create')).toBeNull()
    expect(
      inferOperation([{ method: 'POST', path: '/invoices' }, ...operations], 'create')?.path
    ).toBe('/invoices')
  })

  it('builds field-level writeback diffs', () => {
    expect(buildPayloadDiff({ title: 'Old', value: 1 }, { title: 'New', value: 1 })).toEqual({
      mode: 'update',
      before: { title: 'Old', value: 1 },
      after: { title: 'New', value: 1 },
      changed_fields: ['title'],
    })
  })

  it('builds typed field index rows from generic payloads', () => {
    const rows = buildFieldIndexRows(
      [
        { field_key: 'invoice_date', external_path: 'invoice.date', value_type: 'date' },
        { field_key: 'total', external_path: 'invoice.total', value_type: 'currency' },
        { field_key: 'paid', external_path: 'invoice.paid', value_type: 'boolean' },
        { field_key: 'customer', external_path: 'customer.name', value_type: 'string' },
        {
          field_key: 'write_only',
          external_path: 'internal.secret',
          value_type: 'string',
          direction: 'write',
        },
      ],
      {
        invoice: {
          date: '2026-07-01',
          total: '123,45',
          paid: 'yes',
        },
        customer: {
          name: 'Acme GmbH',
        },
        internal: {
          secret: 'blocked',
        },
      }
    )

    expect(rows.map((row) => row.field_key)).toEqual(['invoice_date', 'total', 'paid', 'customer'])
    expect(rows.find((row) => row.field_key === 'invoice_date')?.value_date?.toISOString()).toBe(
      '2026-07-01T00:00:00.000Z'
    )
    expect(rows.find((row) => row.field_key === 'total')?.value_number).toBe(123.45)
    expect(rows.find((row) => row.field_key === 'paid')?.value_bool).toBe(true)
    expect(rows.find((row) => row.field_key === 'customer')?.normalized_value).toBe('acme gmbh')
  })
})
