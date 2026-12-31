vi.mock('./OwnIdentityService', () => ({ ownIdentityService: { getAddressRoles: vi.fn(async () => new Map([['owner@example.test', 'own']])) } }))
import { describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../config/database'
vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
import { calendarOwnResponse, readCalendarEventContexts, strongestCalendarOwnResponse, unknownCalendarEventContext } from './CalendarEventContext'

const scope = { tenantId: '00000000-0000-4000-8000-000000000001', userId: '10000000-0000-4000-8000-000000000001' }
const eventId = '20000000-0000-4000-8000-000000000001'
function fixture() {
  const queries: CompiledQuery[] = [], driver = new DummyDriver()
  let rows: any[] = []
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    return { rows: query.sql.includes('FROM calendar_event context_event') ? rows : [] }
  } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: value => new PostgresIntrospector(value), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, queries, setRows: (value: any[]) => { rows = value } }
}

describe('calendar event source and own RSVP', () => {
  it('uses exact own addresses and never a group-calendar is_self flag', () => {
    const attendees=[{is_self:true,email:'calendar@group.calendar.google.com',response_status:'declined'},
      {is_self:false,email:'owner@example.test',response_status:'accepted'}]
    expect(calendarOwnResponse(attendees,['owner@example.test'])).toBe('accepted')
    expect(calendarOwnResponse(attendees,[])).toBeNull()
    expect(calendarOwnResponse(attendees,['calendar@group.calendar.google.com'])).toBeNull()
    expect(calendarOwnResponse([{is_self:false,email:'owner@example.test',response_status:'declined'}],['owner@example.test'])).toBe('declined')
    expect(strongestCalendarOwnResponse(['declined','accepted','needsAction'])).toBe('accepted')
    expect(unknownCalendarEventContext()).toMatchObject({own_response_status:'unknown',own_response_changed_at:null})
  })

  it('loads every requested stored event with scoped account/calendar labels and self status, without event filtering', async () => {
    const { db, queries, setRows } = fixture()
    const declinedId = '20000000-0000-4000-8000-000000000002'
    setRows([eventId, declinedId].map((id, index) => ({ id, source_provider: 'google', source_account_id: 'account',
      calendar_container_id: 'calendar', account_label: 'Owner Google', account_email: 'owner@example.test',
      calendar_name: 'Stored calendar', calendar_owner_settings: { display_name: 'Owner calendar' },
      provider_calendar_id: 'provider-calendar', self_responses: (index ? ['declined'] : ['declined', 'needsAction']).map(response_status=>({response_status,changed_at:'2026-11-12T07:00:00Z'})) })))
    try {
      const result = await readCalendarEventContexts(db, scope, [eventId, declinedId, eventId])
      expect(result.size).toBe(2)
      expect(result.get(eventId)).toEqual({ source: { provider: 'google', account_id: 'account',
        account_label: 'Owner Google', account_email: 'owner@example.test', calendar_id: 'calendar',
        calendar_name: 'Owner calendar', provider_calendar_id: 'provider-calendar' }, own_response_status: 'needsAction',own_response_changed_at:'2026-11-12T07:00:00Z' })
      expect(result.get(declinedId)?.own_response_status).toBe('declined')
      const query = queries.find(query => query.sql.includes('FROM calendar_event context_event'))!
      expect(query.parameters).toContain(scope.tenantId); expect(query.parameters).toContain(scope.userId)
      expect(query.parameters).toContainEqual([eventId, declinedId])
      for (const predicate of ['context_event.tenant_id =', 'context_event.user_id =', 'account.tenant_id = context_event.tenant_id',
        'account.user_id = context_event.user_id', 'container.tenant_id = context_event.tenant_id',
        'container.user_id = context_event.user_id', 'container.source_account_id = context_event.source_account_id',
        'account_attendee.calendar_event_id=context_event.id', 'calendar_attendee_response_clock']) expect(query.sql).toContain(predicate)
      expect(query.sql).not.toMatch(/LIMIT|response_status\s*(?:<>|!=)|status\s*(?:<>|!=)/)
      expect(query.sql).not.toContain('attendee.is_self = true')
      expect(query.sql).not.toContain('series_master_source_object_id')
      expect(queries[0]?.parameters).toContain('30000')
    } finally { await db.destroy() }
  })

  it('does not query or infer an own event for missing identities', async () => {
    const { db, queries } = fixture()
    try {
      expect(await readCalendarEventContexts(db, scope, [])).toEqual(new Map())
      expect(queries).toEqual([])
      expect(await readCalendarEventContexts(db, scope, [eventId])).toEqual(new Map())
      expect(unknownCalendarEventContext({ provider: 'google' })).toMatchObject({
        source: { provider: 'google', account_email: null }, own_response_status: 'unknown' })
    } finally { await db.destroy() }
  })
})
