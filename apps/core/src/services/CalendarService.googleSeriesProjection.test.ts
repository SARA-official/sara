vi.mock('./OwnIdentityService', () => ({ ownIdentityService: { getAddressRoles: vi.fn(async () => new Map([['owner@example.test', 'own']])) } }))
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'

const state = vi.hoisted(() => ({ db: null as any, row: null as any, contextRows: [] as any[], queries: [] as CompiledQuery[] }))
vi.mock('../config/database', () => ({ getDatabase: () => new Proxy({}, { get: (_target, key) => {
  const value = state.db?.[key]
  return typeof value === 'function' ? value.bind(state.db) : value
} }) }))
vi.mock('./logging/AuditLogService', () => ({ auditLogService: {} }))
vi.mock('./CalendarPreparedSemanticsService', () => ({ CalendarPreparedSemanticsService: class {} }))
vi.mock('./IntegrationAccountService', () => ({ integrationAccountService: {} }))
vi.mock('./KnowledgeJobService', () => ({ getKnowledgeJobService: () => ({}) }))
vi.mock('./prepared-metadata', () => ({ preparedObjectRegistrationService: {} }))

import { CalendarService } from './CalendarService'

let service: CalendarService
beforeEach(() => {
  state.queries = []
  state.contextRows = []
  const projectedAt = new Date('2026-10-30T08:00:00Z')
  state.row = { id: 'master', tenant_id: 'tenant', user_id: 'owner', source_provider: 'google',
    source_object_id: 'provider-master', title: 'Existing series link',
    start_time: new Date('2026-11-02T09:00:00Z'), end_time: new Date('2026-11-02T09:15:00Z'),
    deleted_at: projectedAt, raw: { sara_series_projection: { deleted_at: projectedAt.toISOString() } } }
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    state.queries.push(query)
    if (query.sql.includes('FROM calendar_event context_event')) return { rows: state.contextRows }
    const own = query.parameters.includes('tenant') && query.parameters.includes('owner') && query.parameters.includes('master')
    return { rows: query.sql.includes('from "calendar_event" as "ce"') && own ? [state.row] : [] }
  }, streamQuery: async function* () { throw Error('unused') } }) as never
  state.db = new Kysely({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  service = new CalendarService()
})
afterEach(async () => { await state.db.destroy() })

describe('exact Google master links after instance projection', () => {
  it('preserves the old link and original dates without changing tenant/user/id scoping', async () => {
    expect(await service.getById('tenant', 'owner', 'master')).toMatchObject({ id: 'master',
      title: 'Existing series link', start_time: new Date('2026-11-02T09:00:00Z') })
    const select = state.queries[0]!
    expect(select.sql).toContain('"ce"."tenant_id" =')
    expect(select.sql).toContain('"ce"."user_id" =')
    expect(select.sql).toContain('"ce"."id" =')
  })

  it.each(['provider deletion', 'later deletion', 'another provider', 'unmarked deletion'])('rejects %s', async reason => {
    if (reason === 'provider deletion') state.row.raw.sara_provider_deletion = { reason: 'deleted by provider' }
    if (reason === 'later deletion') state.row.deleted_at = new Date('2026-10-30T08:01:00Z')
    if (reason === 'another provider') state.row.source_provider = 'microsoft'
    if (reason === 'unmarked deletion') state.row.raw = {}
    await expect(service.getById('tenant', 'owner', 'master')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it.each(['needsAction', 'declined'])('adds source and %s without dropping the original event', async status => {
    state.contextRows = [{ id: 'master', source_provider: 'google', source_account_id: 'account',
      calendar_container_id: 'calendar', account_label: 'Owner Google', account_email: 'owner@example.test',
      calendar_name: 'Calendar', calendar_owner_settings: {}, provider_calendar_id: 'provider-calendar',
      self_responses: status === 'needsAction' ? ['declined', 'needsAction'] : ['declined'] }]
    expect(await service.getById('tenant', 'owner', 'master')).toMatchObject({ id: 'master',
      own_response_status: status, source: { provider: 'google', account_id: 'account',
        account_label: 'Owner Google', account_email: 'owner@example.test', calendar_name: 'Calendar' } })
  })

  it('rejects another tenant or user rather than exposing the projected head', async () => {
    await expect(service.getById('other', 'owner', 'master')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(service.getById('tenant', 'other', 'master')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})
