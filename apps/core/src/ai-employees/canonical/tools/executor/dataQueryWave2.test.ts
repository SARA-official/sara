import { describe, expect, it } from 'vitest'
import { dataQueryExecutionSchema, dataQuerySchema, workspaceReadSingleSchema } from '../schemas'
import { prepareWorkspaceDataQuery, workspaceDataQueryResult } from './dataQueryTools'

const scope = { tenantId: 'server-tenant', userId: 'server-user' }
const f = (field: string, comparison: string, value: unknown) => ({ field, comparison, value })
const payload = (entity: string, filter: unknown[] = [], extra = {}) => ({
  operation: 'data.query',
  domain: entity === 'event' ? 'calendar' : entity,
  entity,
  filter,
  ...extra,
})
const prepare = (entity: string, filter: unknown[] = [], extra = {}) =>
  prepareWorkspaceDataQuery(payload(entity, filter, extra), scope)

// Independently specified native selectors, not generated from the translator.
const wave2Cases = [
  {
    entity: 'note',
    filter: [
      f('text', 'text', 'Muster & Partner'),
      f('status', 'eq', 'all'),
      f('pinned', 'eq', true),
      f('mine', 'eq', true),
    ],
    native: {
      domain: 'note',
      read_mode: 'search',
      query: 'Muster & Partner',
      note_filters: { status: 'all', pinned_only: true, mine_only: true },
    },
  },
  {
    entity: 'initiative',
    filter: [f('status', 'in', ['active', 'paused']), f('type', 'eq', 'project')],
    native: {
      domain: 'initiative',
      read_mode: 'overview',
      status: ['active', 'paused'],
      type: 'project',
    },
  },
  {
    entity: 'company',
    filter: [f('name', 'text', 'Solvik')],
    native: { domain: 'company', read_mode: 'list', name: 'Solvik' },
  },
  {
    entity: 'chat',
    filter: [
      f('date', 'eq', '2026-10-25'),
      f('archived', 'eq', true),
      f('text', 'text', 'contract'),
    ],
    native: {
      domain: 'chat',
      read_mode: 'topic_search',
      question: 'contract',
      include_archived: true,
      date_range: { from: '2026-10-24T22:00:00.000Z', to: '2026-10-25T23:00:00.000Z' },
    },
  },
  {
    entity: 'product_help',
    filter: [f('locale', 'eq', 'de'), f('text', 'text', 'calendar')],
    native: { domain: 'product_help', read_mode: 'search', locale: 'de', query: 'calendar' },
  },
  {
    entity: 'activity',
    filter: [f('date', 'gte', '2026-11-01'), f('date', 'lte', '2026-11-07')],
    native: {
      domain: 'activity',
      read_mode: 'daily_metrics',
      date_range: { from: '2026-10-31T23:00:00.000Z', to: '2026-11-07T22:59:59.999Z' },
    },
  },
  {
    entity: 'board',
    filter: [f('board', 'eq', '00000000-0000-4000-8000-000000000002')],
    native: {
      domain: 'board',
      read_mode: 'query_page',
      board_id: '00000000-0000-4000-8000-000000000002',
    },
  },
  {
    entity: 'lagebild',
    filter: [f('section', 'eq', 'weekly_priorities'), f('days', 'eq', '8')],
    native: { domain: 'lagebild', read_mode: 'overview', section: 'weekly_priorities', days: 8 },
  },
]

describe('data.query wave 2', () => {
  it('passes a listed record type reference through the existing board filter into board_id', () => {
    const target = 'record_type:30000000-0000-4000-8000-000000000001'
    const prepared = prepare('board', [f('board', 'eq', target)])
    expect(prepared.workspace).toMatchObject({ domain: 'board', read_mode: 'query_page', board_id: target })
    expect(prepared.applied.workspace).toEqual(prepared.workspace)
  })

  it('admits exactly the thirteen entities with matching execution domains', () => {
    expect(dataQuerySchema.shape.entity.options).toHaveLength(13)
    for (const entity of dataQuerySchema.shape.entity.options) {
      expect(dataQueryExecutionSchema.safeParse(payload(entity)).success).toBe(true)
      expect(
        dataQueryExecutionSchema.safeParse({ ...payload(entity), domain: 'wrong' }).success
      ).toBe(false)
    }
    expect(dataQuerySchema.safeParse({ entity: 'knowledge' }).success).toBe(false)
  })
  it.each(wave2Cases)(
    'maps $entity to independently specified native selectors',
    ({ entity, filter, native }) => {
      const actual = prepare(entity, filter).workspace
      const expected = workspaceReadSingleSchema.parse({
        ...native,
        answer_contract: 'list',
        count: 25,
      })
      expect(actual).toEqual(expected)
    }
  )
  it.each(wave2Cases)(
    'refuses unsupported fields and client authority for $entity',
    ({ entity }) => {
      expect(() => prepare(entity, [f('invented_field', 'eq', 'x')])).toThrow(
        /DATA_QUERY_UNSUPPORTED_FIELD/
      )
      expect(() =>
        prepareWorkspaceDataQuery({ ...payload(entity), tenant_id: 'forged' }, scope)
      ).toThrow()
      expect(() => prepareWorkspaceDataQuery(payload(entity), { ...scope, userId: null })).toThrow(
        /ACTOR_REQUIRED/
      )
    }
  )
  it.each(['note', 'initiative', 'company', 'chat', 'board'])(
    'keeps %s continuation and discloses fixed order',
    (entity) => {
      const result = prepare(entity, entity === 'note' ? [f('text', 'text', 'Muster & Partner')] : [], {
        page: { size: 3, cursor: 'issued-cursor' },
        order_by: { field: 'updated_at', direction: 'asc' },
      })
      const key = entity === 'chat' ? 'continuation_token' : `${entity}_cursor`
      expect(result.workspace).toMatchObject({ [key]: 'issued-cursor', count: 3 })
      expect(result.requested.order_by).toEqual({ field: 'updated_at', direction: 'asc' })
      expect(result.applied.order).toBe('adapter default')
      expect(result.limitations.join(' ')).toContain('adapter default')
    }
  )
  it('refuses missing locale, incompatible route/text and one-sided or oversized activity windows by name', () => {
    expect(() => prepare('product_help', [f('text', 'text', 'calendar')])).toThrow(
      /LOCALE_REQUIRED.*locale/
    )
    expect(() =>
      prepare('product_help', [
        f('locale', 'eq', 'de'),
        f('text', 'text', 'calendar'),
        f('route', 'eq', 'today'),
      ])
    ).toThrow(/COMBINATION/)
    expect(() => prepare('activity', [f('date', 'gte', '2026-11-01')])).toThrow(
      /ACTIVITY_BOUNDS_REQUIRED/
    )
    expect(() =>
      prepare('activity', [f('date', 'gte', '2026-01-01'), f('date', 'lte', '2026-11-01')])
    ).toThrow(/92 days/)
    expect(prepare('activity').applied.page).toEqual({ size: 20 })
    expect(
      prepare('product_help', [f('locale', 'eq', 'en'), f('route', 'eq', 'today')]).workspace
    ).toMatchObject({ read_mode: 'for_route', route_id: 'today', locale: 'en' })
  })
  it('preserves native lagebild records, coverage, unavailable sections and source references', () => {
    const records = [
      {
        sections: [{ section: 'calendar', state: 'unavailable', data: null }],
        source_refs: ['event:1'],
      },
    ]
    const meta = {
      coverage: {
        examined_count: 1,
        has_more: false,
        predicate_exhausted: false,
        negative_claims_allowed: false,
      },
      continuation: { token: null },
      limitations: ['calendar unavailable'],
    }
    const native = { records, read_adapter_meta: meta, source_refs: ['event:1'] }
    const result = workspaceDataQueryResult(prepare('lagebild'), native)
    expect(result.records).toBe(records)
    expect(result.read_adapter_meta).toBe(meta)
    expect(result.source_refs).toEqual(native.source_refs)
    expect(result.coverage.absence_proven).toBe(false)
  })
})
