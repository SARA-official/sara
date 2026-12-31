import { describe, expect, it } from 'vitest'
import { prepareDocumentDataQuery, documentDataQueryResult } from './dataQueryTools'
import type { ReadAdapterResult } from '../../../../services/read-adapters/ReadAdapter'

const scope = { tenantId: 'server-tenant', userId: 'server-user' }
const PDF = 'application/pdf'
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
const query = (filter: unknown[] = []) => ({ operation: 'data.query', domain: 'document', entity: 'document', filter })
function page(records: Record<string, unknown>[], options: { more?: boolean; cursor?: string | null; deadline?: boolean; exhausted?: boolean } = {}) {
  return { records, meta: {
    coverage: { examined_count: records.length + (options.more ? 1 : 0), returned_count: records.length,
      has_more: options.more ?? false, predicate_exhausted: options.exhausted ?? !options.more,
      negative_claims_allowed: true },
    continuation: { supported: true, token: options.cursor ?? null }, limitations: [],
    ...(options.deadline ? { read_outcome: { status: 'deadline' } } : {}),
  } } as unknown as ReadAdapterResult<Record<string, unknown>>
}
const record = (id: string, kind = 'match') => ({ asset_id: id, ref: `asset:${id}`, title: `Title ${id}`,
  original_filename: `${id}.pdf`, mime: PDF, created_at: '2026-10-20T12:00:00.000Z', data_query_match: kind,
  ...(kind === 'gap' ? { data_query_gap_reason: 'not_extracted' } : {}) })

describe('data.query documents translation', () => {
  it('keeps exact requested dimensions, server authority and Vienna bounds across the DST window', () => {
    const payload = query([
      { field: 'mime', comparison: 'in', value: [PDF, PPTX] },
      { field: 'created_at', comparison: 'gte', value: '2026-10-15' },
      { field: 'created_at', comparison: 'lte', value: '2026-10-26' },
      { field: 'text', comparison: 'text', value: 'ASMÖ' },
    ])
    const before = JSON.stringify(payload)
    const prepared = prepareDocumentDataQuery(payload, scope)
    expect(prepared.input).toMatchObject({ domain: 'document', tenantId: scope.tenantId, userId: scope.userId,
      readMode: 'enumeration', answerContract: 'list', filters: { status: 'all' }, count: 25,
      dataQuery: { mimeTypes: [PDF, PPTX], text: 'ASMÖ', direction: 'desc', createdAt: [
        { comparison: 'gte', value: '2026-10-14T22:00:00.000Z' },
        { comparison: 'lt', value: '2026-10-26T23:00:00.000Z' },
      ] } })
    expect(prepared.applied.filter).toEqual(payload.filter)
    expect(prepared.applied.time_zone).toBe('Europe/Vienna')
    expect(prepared.applied.effective_instants).toEqual([
      { filter_index: 1, comparison: 'gte', value: '2026-10-14T22:00:00.000Z' },
      { filter_index: 2, comparison: 'lt', value: '2026-10-26T23:00:00.000Z' },
    ])
    expect(JSON.stringify(payload)).toBe(before)
  })

  it('treats date-only equality as the entire 25-hour Vienna DST day and preserves explicit instant precision', () => {
    const prepared = prepareDocumentDataQuery(query([{ field: 'created_at', comparison: 'eq', value: '2026-10-25' }]), scope)
    expect(prepared.input.dataQuery?.createdAt).toEqual([
      { comparison: 'gte', value: '2026-10-24T22:00:00.000Z' },
      { comparison: 'lt', value: '2026-10-25T23:00:00.000Z' },
    ])
    expect(prepareDocumentDataQuery(query([{ field: 'created_at', comparison: 'lt', value: '2026-10-26T12:34:56.789+01:00' }]), scope)
      .input.dataQuery?.createdAt).toEqual([{ comparison: 'lt', value: '2026-10-26T11:34:56.789Z' }])
    expect(prepareDocumentDataQuery(query([{ field: 'created_at', comparison: 'gt', value: '2026-10-25' }]), scope)
      .input.dataQuery?.createdAt).toEqual([{ comparison: 'gte', value: '2026-10-25T23:00:00.000Z' }])
  })

  it('ANDs exact MIME restrictions, including a contradictory empty intersection, without type-class widening', () => {
    const prepared = prepareDocumentDataQuery(query([
      { field: 'mime', comparison: 'in', value: [PDF, PPTX] },
      { field: 'mime', comparison: 'eq', value: PDF },
    ]), scope)
    expect(prepared.input.dataQuery?.mimeTypes).toEqual([PDF])
    expect(prepareDocumentDataQuery(query([
      { field: 'mime', comparison: 'eq', value: PDF },
      { field: 'mime', comparison: 'eq', value: PPTX },
    ]), scope).input.dataQuery?.mimeTypes).toEqual([])
    expect(() => prepareDocumentDataQuery(query([{ field: 'mime', comparison: 'eq', value: 'presentation' }]), scope))
      .toThrow('exact MIME strings')
  })

  it.each([
    [{ field: 'mime_class', comparison: 'eq', value: 'presentation' }, 'DATA_QUERY_UNSUPPORTED_FIELD'],
    [{ field: 'text', comparison: 'eq', value: 'ASMÖ' }, 'DATA_QUERY_UNSUPPORTED_COMPARISON'],
    [{ field: 'created_at', comparison: 'gte', value: '2026-02-30' }, 'DATA_QUERY_INVALID_DATE'],
    [{ field: 'created_at', comparison: 'gte', value: '2026-10-25T02:30' }, 'DATA_QUERY_TIME_ZONE_REQUIRED'],
    [{ field: 'created_at', comparison: 'ne', value: '2026-10-25' }, 'DATA_QUERY_UNSUPPORTED_COMPARISON'],
    [{ field: 'created_at', comparison: 'lt', value: '2026-10-26T12:34:56.123456+01:00' }, 'DATA_QUERY_UNSUPPORTED_TIME_PRECISION'],
  ])('refuses an unsupported or invalid dimension before a read: %j', (filter, reason) => {
    expect(() => prepareDocumentDataQuery(query([filter]), scope)).toThrow(reason)
  })

  it('rejects conflicting literal dimensions, forged authority and missing actor instead of dropping fields', () => {
    expect(() => prepareDocumentDataQuery(query([
      { field: 'text', comparison: 'text', value: 'ASMÖ' },
      { field: 'text', comparison: 'text', value: 'another literal' },
    ]), scope)).toThrow('DATA_QUERY_UNSUPPORTED_FILTER_COMBINATION')
    expect(() => prepareDocumentDataQuery({ ...query(), tenantId: 'forged-tenant' }, scope)).toThrow()
    expect(() => prepareDocumentDataQuery({ ...query(), userId: 'forged-user', role: 'admin' }, scope)).toThrow()
    expect(() => prepareDocumentDataQuery(query(), { ...scope, userId: null })).toThrow('DATA_QUERY_ACTOR_REQUIRED')
  })
})

describe('data.query page result', () => {
  it('accepts the existing page field as next and refuses model-supplied signed cursors', () => {
    const continued = prepareDocumentDataQuery({ ...query(), page: 'next' }, scope)
    expect(continued.continuing).toBe(true)
    expect(continued.input.cursor).toBeUndefined()
    expect(() => prepareDocumentDataQuery({ ...query(), page: { size: 25, cursor: 'signed-private-cursor' } }, scope)).toThrow()
  })
  it('keeps one visible gap slot distinct from a proven match and retains the exact next cursor', () => {
    const prepared = prepareDocumentDataQuery({ ...query([{ field: 'text', comparison: 'text', value: 'ASMÖ' }]), page: { size: 2 } }, scope)
    const result = documentDataQueryResult(prepared, page([record('match'), record('gap', 'gap')], { more: true, cursor: 'opaque-native-cursor' }))
    expect(result.records).toEqual([{ id: 'match', handle: 'asset:match', title: 'Title match', filename: 'match.pdf', mime: PDF, created_at: '2026-10-20T12:00:00.000Z' }])
    expect(result.gaps).toEqual([{ id: 'gap', handle: 'asset:gap', title: 'Title gap', filename: 'gap.pdf', mime: PDF, created_at: '2026-10-20T12:00:00.000Z', reason: 'not_extracted' }])
    expect(result.coverage).toEqual({ examined: 3, returned: 1, omitted: 1, source_total: null, coverage: 'partial', has_more: true, absence_proven: false })
    expect(result.next).toEqual({ cursor: 'opaque-native-cursor' })
  })

  it('allows a negative claim only for a complete first-page empty population', () => {
    const prepared = prepareDocumentDataQuery(query(), scope)
    expect(documentDataQueryResult(prepared, page([])).coverage.absence_proven).toBe(true)
    const continued = prepareDocumentDataQuery({ ...query(), page: 'next' }, scope)
    expect(documentDataQueryResult(continued, page([])).coverage).toMatchObject({ coverage: 'partial', absence_proven: false })
    expect(documentDataQueryResult(prepared, page([], { deadline: true })).coverage)
      .toMatchObject({ coverage: 'deadline', absence_proven: false })
  })

  it('retains byte fragments and continuation as unknown instead of reporting an empty completed query', () => {
    const prepared = prepareDocumentDataQuery(query(), scope)
    const fragment = { content_fragment: { encoding: 'json', offset_unit: 'unicode_code_point', offset: 0, end: 10, total: 30, text: '{"records"' } }
    const result = documentDataQueryResult(prepared, page([fragment], { more: true, cursor: 'fragment-next' }))
    expect(result.fragments).toEqual([fragment])
    expect(result.fragment_notice).toContain('not an empty query result')
    expect(result.coverage).toMatchObject({ coverage: 'unknown', has_more: true, absence_proven: false })
    expect(result.next.cursor).toBe('fragment-next')
  })

  it('refuses unclassified metadata instead of treating unknown as a positive match', () => {
    const prepared = prepareDocumentDataQuery(query(), scope)
    expect(() => documentDataQueryResult(prepared, page([{ asset_id: 'unknown' }])))
      .toThrow('DATA_QUERY_UNCLASSIFIED_RECORD')
  })
})

it('applies the user time zone to offsetless instants and keeps explicit offsets authoritative', () => {
  const local = { ...scope, timeZone: 'America/New_York' }
  const timed = (value: string) => prepareDocumentDataQuery(query([{ field: 'created_at', comparison: 'gte', value }]), local)
  expect(timed('2026-03-08T03:30').input.dataQuery?.createdAt).toEqual([{ comparison: 'gte', value: '2026-03-08T07:30:00.000Z' }])
  expect(timed('2026-03-08T03:30').limitations.join(' ')).toContain('America/New_York')
  expect(timed('2026-03-08T03:30:00+01:00').input.dataQuery?.createdAt?.[0]?.value).toBe('2026-03-08T02:30:00.000Z')
  expect(() => timed('2026-03-08T02:30')).toThrow('DATA_QUERY_TIME_ZONE_REQUIRED')
})
