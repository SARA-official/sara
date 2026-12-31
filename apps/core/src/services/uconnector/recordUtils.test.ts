import type { UconnectorResourceOperation, UconnectorOperationEffect } from './types'
import { describe, expect, it } from 'vitest'

import {
  operationEffectFingerprint,
  checkSingleRecordReadResult,
  extractRecordsFromResponse,
  pathTemplateTargetsSingleRecord,
  requestedSingleRecordId,
  inferOperation,
  isSafeReadOperation,
  hasRequiredOperationInputs,
} from './recordUtils'

function assessed(operation: UconnectorResourceOperation, effects: UconnectorOperationEffect[], enabled = true): UconnectorResourceOperation {
  return { ...operation, effect_assessment: { schema: 'sara.uconnector.operation_effect.v1',
    id: '11111111-1111-4111-8111-111111111111', operation_fingerprint: operationEffectFingerprint(operation),
    effects, explanation: 'Aus der API-Dokumentation bewertet.', evidence_quotes: ['Provider-Dokumentation'],
    source_url: 'https://example.test/docs', source_retrieved_at: '2026-10-27T00:00:00.000Z',
    classified_at: '2026-10-27T00:00:00.000Z', provider: 'fixture', model: 'fixture',
    authorization: { enabled, revision: 1, enabled_at: '2026-10-27T00:00:00.000Z',
      enabled_by: '22222222-2222-4222-8222-222222222222' } } }
}

describe('sevDesk response and read safety regressions', () => {
  it('unwraps objects without mistaking an empty provider list for a record', () => {
    const invoice = { id: '21', invoiceNumber: 'RE-21', items: [{ id: 'line-1' }] }
    expect(extractRecordsFromResponse({ total: '1', objects: [invoice] })).toEqual([invoice])
    expect(extractRecordsFromResponse({ objects: [invoice] }, null, true)).toEqual([invoice])
    expect(extractRecordsFromResponse({ objects: [] })).toEqual([])
    expect(extractRecordsFromResponse(invoice, null, true)).toEqual([invoice])
  })

  it('uses current model effects rather than action words for inferred reads and writes', () => {
    const action = assessed({ method: 'GET', path: '/Invoice/{id}/sendViaEmail', operation_id: 'sendInvoiceViaEmail' }, ['send_to_third_parties'], false)
    const list = assessed({ method: 'GET', path: '/Invoice', operation_id: 'getInvoices' }, ['read'])
    const detail = assessed({ method: 'GET', path: '/Invoice/{invoiceId}', operation_id: 'getInvoiceById' }, ['read'])
    expect(isSafeReadOperation(action)).toBe(false)
    expect(isSafeReadOperation({ ...list, path: '/changed-documentation' })).toBe(false)
    expect(isSafeReadOperation(assessed({ method: 'GET', path: '/payment/status' }, ['read']))).toBe(true)
    expect(isSafeReadOperation(assessed({ method: 'GET', path: '/ordinary' }, ['change']))).toBe(false)
    expect(isSafeReadOperation(assessed({ method: 'GET', path: '/ordinary' }, ['read'], false))).toBe(false)

    expect(inferOperation([action, list], 'list')).toEqual(list)
    expect(inferOperation([action, detail], 'get')).toEqual(detail)
    expect(inferOperation([{ method: 'GET', path: '/Invoice/sendAllInvoices' }], 'list')).toBeNull()
    expect(inferOperation([assessed({ method: 'POST', path: '/Invoice', operation_id: 'createInvoice' }, ['create_draft'])], 'create'))
      .toMatchObject({ method: 'POST' })
    expect(inferOperation([{ method: 'POST', path: '/Invoice/{id}/payment' }], 'update')).toBeNull()
  })

  it('does not guess required query or path inputs for automatic probes', () => {
    expect(hasRequiredOperationInputs({ method: 'GET', path: '/Report', schema_json: {
      parameters: [{ in: 'query', name: 'year', required: true }],
    } })).toBe(true)
    expect(hasRequiredOperationInputs({ method: 'GET', path: '/Invoice/{id}' })).toBe(true)
    expect(hasRequiredOperationInputs({ method: 'GET', path: '/Invoice', schema_json: {
      parameters: [{ in: 'query', name: 'limit', required: false }],
    } })).toBe(false)
  })
})

/**
 * Regression cover for the "Expanding workspace search × 5" investigation
 * of 2026-08-19.
 *
 * `extractRecordsFromResponse` is the single generic extraction step behind every
 * connector's `connected_system_read`/`connected_result_read` GET call. For a *list* response, an
 * `items`/`data`/`results`/`records` key legitimately means "the list of records" and the
 * heuristic below is correct. For a `get_detail` (single-record) response it is not: the
 * fetched object itself IS the record, and a provider whose detail shape happens to nest a
 * same-named key underneath — as Moco invoices do, for their own line items — was silently
 * having that nested array substituted for the record it was asked to fetch, still reporting
 * `result_status: success`.
 *
 * ## Fixture
 *
 * The shape is the one Moco documents for `GET /invoices/{id}`: one flat object with the invoice's own
 * fields and a top-level `items` array of line items. Ids, number, title and amount are invented.
 */
const mocoInvoiceDetailResponseFixture = {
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

describe('extractRecordsFromResponse', () => {
  it('still treats a list response`s `items` key as the list of records (unchanged behaviour)', () => {
    const listResponse = { items: [{ id: 1 }, { id: 2 }] }
    expect(extractRecordsFromResponse(listResponse, null)).toEqual([{ id: 1 }, { id: 2 }])
    // Explicit opt-in has no effect on an actual list shape with more than one entry: the
    // single-record short-circuit only applies when the caller declares a single-record read.
  })

  it('a single-record (get_detail) read of a Moco invoice returns the invoice itself, not its own line items', () => {
    const records = extractRecordsFromResponse(
      mocoInvoiceDetailResponseFixture,
      null,
      /* singleRecord */ true
    )

    expect(records).toHaveLength(1)
    // Pre-fix, this returns the invoice's own first line item ({ id: 40000021, title:
    // "Durchführung ...", net_total: 480 }) instead of the invoice ({ id: 9000101, identifier:
    // "AR-2026-0101", ... }), because `items` is on both the READ_ROOT_CANDIDATES list and the
    // real Moco detail response, and the un-fixed heuristic cannot tell "this response wraps a
    // list of records" from "this single record happens to contain a field named items".
    expect(records[0]).toEqual(mocoInvoiceDetailResponseFixture)
  })

  it('a single-record read still honors an explicit response_root_path when the caller supplies one', () => {
    const wrapped = { data: { id: 9000101, identifier: 'AR-2026-0101' } }
    expect(extractRecordsFromResponse(wrapped, 'data', true)).toEqual([
      { id: 9000101, identifier: 'AR-2026-0101' },
    ])
  })
})

/**
 * Read-mode discrimination.
 *
 * #518 fixed the extraction itself but left the *decision* — "is this a single-record read?" —
 * at the call site, opted into by the Tool Broker alone. Every other reader of a provider,
 * including the six generic `uconnector_connection_action` sites and the controlled-write
 * canary, still asked for a detail record and got the list heuristic. These cases pin the
 * provider-agnostic discriminator that replaces the per-call-site opt-in.
 */
describe('pathTemplateTargetsSingleRecord', () => {
  it('treats a trailing path parameter as a single-record address', () => {
    expect(pathTemplateTargetsSingleRecord('/invoices/{id}')).toBe(true)
    expect(pathTemplateTargetsSingleRecord('/api/v1/invoices/{invoice_id}')).toBe(true)
    expect(pathTemplateTargetsSingleRecord('/events/:id')).toBe(true)
    expect(pathTemplateTargetsSingleRecord('/invoices/{id}.json')).toBe(true)
    expect(pathTemplateTargetsSingleRecord('/invoices/{id}?include=lines')).toBe(true)
  })

  it('does NOT treat a parameter-scoped sub-collection as a single record', () => {
    // The reason this is a separate predicate from `operationPathUsesExactTarget`: each of
    // these has exactly one path parameter and every one of them returns a LIST. Counting
    // parameters would silently convert real list reads into detail reads.
    expect(pathTemplateTargetsSingleRecord('/deals/{id}/flow')).toBe(false)
    expect(pathTemplateTargetsSingleRecord('/projects/{id}/tasks')).toBe(false)
    expect(pathTemplateTargetsSingleRecord('/deals/{id}/mailMessages')).toBe(false)
  })

  it('does not treat a plain collection path as a single record', () => {
    expect(pathTemplateTargetsSingleRecord('/invoices')).toBe(false)
    expect(pathTemplateTargetsSingleRecord('/')).toBe(false)
    expect(pathTemplateTargetsSingleRecord('')).toBe(false)
    expect(pathTemplateTargetsSingleRecord(null)).toBe(false)
    // An already-interpolated concrete path carries no parameter to recognise, so the
    // derivation stays off and an explicit caller flag remains the only way to enable it.
    expect(pathTemplateTargetsSingleRecord('/invoices/9000101')).toBe(false)
  })
})

describe('requestedSingleRecordId', () => {
  it('reads the identifier bound to the trailing path parameter', () => {
    expect(requestedSingleRecordId('/invoices/{id}', { id: 9000101 })).toBe('9000101')
    expect(requestedSingleRecordId('/invoices/{invoice_id}', { invoice_id: 'AR-1' })).toBe('AR-1')
    // The canary binds both `id` and `external_id`; either resolves the trailing parameter.
    expect(requestedSingleRecordId('/events/{id}', { external_id: 'evt-9' })).toBe('evt-9')
  })

  it('returns null when no identity comparison is possible', () => {
    expect(requestedSingleRecordId('/invoices', { id: '1' })).toBeNull()
    expect(requestedSingleRecordId('/deals/{id}/flow', { id: '1' })).toBeNull()
    expect(requestedSingleRecordId('/invoices/{id}', {})).toBeNull()
    expect(requestedSingleRecordId('/invoices/{id}', null)).toBeNull()
  })
})

describe('checkSingleRecordReadResult', () => {
  it('rejects the exact silent substitution from the incident: a different record under success', () => {
    // The record the un-fixed extraction handed back for `GET /invoices/{id}` with id 9000101.
    const wrongRecord = mocoInvoiceDetailResponseFixture.items[0]!
    expect(checkSingleRecordReadResult([wrongRecord], '9000101')).toEqual({
      reason: 'identity_mismatch',
      requested_id: '9000101',
      returned_record_count: 1,
      returned_id: '40000021',
    })
  })

  it('rejects a detail read that did not return exactly one record', () => {
    expect(checkSingleRecordReadResult([], '9000101')?.reason).toBe('not_exactly_one_record')
    expect(checkSingleRecordReadResult([{ id: 1 }, { id: 2 }], '9000101')?.reason).toBe(
      'not_exactly_one_record'
    )
  })

  it('accepts the record that was actually asked for', () => {
    expect(checkSingleRecordReadResult([mocoInvoiceDetailResponseFixture], '9000101')).toBeNull()
    // Numeric/string identifier forms are the same identifier.
    expect(checkSingleRecordReadResult([{ id: 9000101 }], '9000101')).toBeNull()
  })

  it('accepts a record addressed by a business reference that also carries a primary id', () => {
    // Regression, found by review after #580 merged. A detail read addressed by a business
    // reference -- `GET /invoices/ref/{ref}`, or a resource whose activation `external_id_path`
    // is not the provider's primary key, which the controlled-write canary binds into the
    // trailing `{id}` parameter -- comes back with BOTH the reference that was asked for and the
    // record's own numeric `id`. Comparing only the first identity key present rejects that
    // correct response with PROVIDER_RESPONSE_INVALID.
    expect(
      checkSingleRecordReadResult([{ id: 9000101, ref: 'AR-2026-0101' }], 'AR-2026-0101')
    ).toBeNull()
    expect(checkSingleRecordReadResult([{ id: 771, external_id: 'evt-9' }], 'evt-9')).toBeNull()
    expect(
      checkSingleRecordReadResult(
        [{ id: 12, uuid: '3f2b0c4e-0000-4000-8000-000000000001' }],
        '3f2b0c4e-0000-4000-8000-000000000001'
      )
    ).toBeNull()
  })

  it('still rejects a substituted record that carries several identity keys, none of them the one asked for', () => {
    // The true positive must survive the fix above: matching ANY identity key is not the same as
    // matching none, and a record whose every identity value is a different object is still the
    // silent substitution #580 exists to catch.
    expect(checkSingleRecordReadResult([{ id: 40000021, ref: 'AR-2026-0102' }], '9000101')).toEqual(
      {
        reason: 'identity_mismatch',
        requested_id: '9000101',
        returned_record_count: 1,
        returned_id: '40000021',
      }
    )
  })

  it('does not invent a mismatch it cannot see', () => {
    // No identifier was requested, or the record exposes no primary identity key: the count
    // check still applies, the identity check must not fire on an unrelated business number.
    expect(checkSingleRecordReadResult([{ id: 1 }], null)).toBeNull()
    expect(checkSingleRecordReadResult([{ number: 'AR-2026-0101' }], '9000101')).toBeNull()
  })
})

describe('extractRecordsFromResponse single-record shape discrimination', () => {
  it('keeps a record that identifies itself, ignoring its own list-shaped field', () => {
    expect(extractRecordsFromResponse(mocoInvoiceDetailResponseFixture, null, true)).toEqual([
      mocoInvoiceDetailResponseFixture,
    ])
  })

  it('unwraps an envelope that does not identify itself', () => {
    // Pipedrive's detail shape. Returning the body verbatim here would be the same silent
    // wrong-object substitution as #518, only in the other direction.
    expect(
      extractRecordsFromResponse({ success: true, data: { id: 42, title: 'deal' } }, null, true)
    ).toEqual([{ id: 42, title: 'deal' }])
  })

  it('surfaces a multi-entry envelope as-is so the caller`s count check can reject it', () => {
    expect(extractRecordsFromResponse({ data: [{ id: 1 }, { id: 2 }] }, null, true)).toEqual([
      { id: 1 },
      { id: 2 },
    ])
  })
})
