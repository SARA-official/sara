import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { sql } from 'kysely'

/**
 * DATE columns come back from node-postgres as JavaScript dates at local midnight, providers send
 * day strings. This runs the real sync functions against a real Schema V1 database; only the
 * provider SDKs are fakes. Run it under several TZ values (east and west of Greenwich).
 */
const fake = vi.hoisted(() => ({
  calendars: vi.fn(), events: vi.fn(), discover: vi.fn(), query: vi.fn(), syncCalendar: vi.fn(),
}))
vi.mock('googleapis', () => ({ google: { calendar: () => ({
  calendarList: { list: fake.calendars }, events: { list: fake.events },
}) } }))
vi.mock('./CalDavClient', async importOriginal => ({
  ...(await importOriginal<typeof import('./CalDavClient')>()),
  CalDavClient: class {
    discoverCalendars = fake.discover
    queryCalendar = fake.query
    syncCalendar = fake.syncCalendar
  },
}))

import { getDatabase } from '../config/database'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { ExternalSyncService } from './ExternalSyncService'
import { integrationAccountService } from './IntegrationAccountService'
import { googleCalendarRowInWindow } from './googleCalendarSeries'

const db = getDatabase()
const service = new ExternalSyncService() as any
const tenantId = randomUUID()
const userId = randomUUID()
/** Calendar triggers require the tenant scope every real sync job runs in. */
const scoped = <A extends unknown[]>(body: (...args: A) => Promise<void>) =>
  (...args: A) => runWithDatabaseTenantContext({ tenantId, userId }, () => body(...args))

async function account(provider: 'google' | 'microsoft' | 'caldav') {
  const id = randomUUID()
  await db.insertInto('integration_account').values({
    id, tenant_id: tenantId, user_id: userId, provider, account_label: provider,
    provider_account_id: `${provider}-${id.slice(0, 8)}`, account_email: `${id.slice(0, 8)}@example.test`,
    status: 'active', enabled_products: JSON.stringify({ calendar: true }) as any, capabilities: {},
    delta_cursor: {}, processing_attempts: 0,
  } as any).execute()
  return db.selectFrom('integration_account').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
}

/** Row versions of everything a calendar sync may rewrite; any UPDATE changes xmin. */
async function versions(accountId: string) {
  const events = await sql<any>`SELECT id, xmin::text AS v FROM calendar_event
    WHERE tenant_id = ${tenantId} AND source_account_id = ${accountId} ORDER BY id`.execute(db)
  const attendees = await sql<any>`SELECT a.id, a.xmin::text AS v FROM calendar_attendee a
    JOIN calendar_event e ON e.id = a.calendar_event_id
    WHERE e.tenant_id = ${tenantId} AND e.source_account_id = ${accountId} ORDER BY a.id`.execute(db)
  return { events: events.rows, attendees: attendees.rows }
}

const iso = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)

beforeAll(async () => {
  await db.insertInto('tenant').values({ id: tenantId, name: `calendar-days-${tenantId}`, created_at: new Date() }).execute()
})
afterAll(async () => { await db.destroy() })

describe('all-day events compare as calendar days', () => {
  // Year ends and both daylight-saving switches (Europe and America).
  const days: Array<[string, string]> = [
    ['2027-01-01', '2027-01-01'], ['2027-03-28', '2027-03-29'], ['2027-10-31', '2027-10-31'],
    ['2027-03-14', '2027-03-14'], ['2027-11-07', '2027-11-08'], ['2027-12-31', '2028-01-01'],
  ]

  it.each(['google', 'microsoft', 'caldav'] as const)('a second identical %s upsert writes nothing', scoped(async (provider: 'google' | 'microsoft' | 'caldav') => {
    const owner = await account(provider)
    for (const [startDate, endDate] of days) {
      const input = { tenantId, userId, provider, sourceAccountId: owner.id, sourceObjectId: `day-${startDate}`,
        calendarContainerId: null, title: 'Holiday', startDate, endDate, status: 'confirmed', deleted: false,
        sourceLastModifiedAt: '2026-11-01T10:00:00.1234567Z', raw: { id: `day-${startDate}`, start: { date: startDate } } }
      expect((await service.upsertCalendarEvent(input)).type).toBe('created')
      const before = await versions(owner.id)
      expect((await service.upsertCalendarEvent(input)).type).toBe('unchanged')
      expect(await versions(owner.id)).toEqual(before)
      // A real change of either day is still a change.
      expect((await service.upsertCalendarEvent({ ...input, endDate: '2028-02-02' })).type).toBe('updated')
      expect((await service.upsertCalendarEvent({ ...input, endDate: '2028-02-02', startDate: '2026-12-01' })).type).toBe('updated')
      const stored = await sql<any>`SELECT start_date::text AS s, end_date::text AS e FROM calendar_event
        WHERE source_account_id = ${owner.id} AND source_object_id = ${input.sourceObjectId}`.execute(db)
      expect(stored.rows[0]).toEqual({ s: '2026-12-01', e: '2028-02-02' })
    }
  }))

  it('reads a second complete Google holiday calendar without rewriting events', scoped(async () => {
    const owner = await account('google')
    const items = [0, 1, 2].map(n => ({ id: `holiday-${n}`, summary: `Holiday ${n}`, status: 'confirmed',
      start: { date: iso(20 + n) }, end: { date: iso(21 + n) }, created: '2026-11-01T00:00:00Z',
      updated: '2026-11-01T00:00:00Z', etag: `"${n}"`, attendees: [{ email: `guest${n}@example.test` }] }))
    fake.calendars.mockResolvedValue({ data: { items: [{ id: 'holidays', summary: 'Holidays', timeZone: 'Europe/Vienna' }] } })
    // Google rejects the token of this calendar, so every run is a complete read.
    fake.events.mockImplementation(async (request: any) => {
      if (request.syncToken) throw Object.assign(new Error('Sync token is no longer valid'), { code: 410 })
      return { data: { kind: 'calendar#events', items, nextSyncToken: 'token-1' } }
    })
    const run = async () => service.syncGoogleCalendar(tenantId, userId,
      await db.selectFrom('integration_account').selectAll().where('id', '=', owner.id).executeTakeFirstOrThrow(),
      'fixture-token', { rangeMode: 'months', monthsBack: 6 })

    expect(await run()).toMatchObject({ success: true, created: 3, updated: 0 })
    const before = await versions(owner.id)
    expect(before.events).toHaveLength(3)
    expect(await run()).toMatchObject({ success: true, created: 0, updated: 0, deleted: 0, skipped: 3 })
    expect(fake.events.mock.calls.some(([request]) => request.syncToken === 'token-1')).toBe(true)
    expect(await versions(owner.id)).toEqual(before)
  }))

  it('keeps CalDAV all-day events at both window edges and leaves a second run without event writes', scoped(async () => {
    const owner = await account('caldav')
    vi.spyOn(integrationAccountService, 'getImapSecret').mockResolvedValue({ password: 'fixture' } as any)
    const compact = (day: string) => day.replaceAll('-', '')
    const ics = (uid: string, day: number) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', 'BEGIN:VEVENT',
      `UID:${uid}`, 'DTSTAMP:20261101T000000Z', `DTSTART;VALUE=DATE:${compact(iso(day))}`,
      `DTEND;VALUE=DATE:${compact(iso(day + 1))}`, `SUMMARY:${uid}`, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')
    const object = (uid: string, day: number) => ({ url: `https://caldav.example.test/cal/${uid}.ics`, etag: '"1"', data: ics(uid, day) })
    fake.discover.mockResolvedValue([{ url: 'https://caldav.example.test/cal/', displayName: 'Cal', syncToken: 't1' }])
    fake.syncCalendar.mockResolvedValue({ syncToken: 't1', objects: [], deletedUrls: [] })
    const run = async () => (await service.syncCalDav(tenantId, userId,
      await db.selectFrom('integration_account').selectAll().where('id', '=', owner.id).executeTakeFirstOrThrow())).calendar

    fake.query.mockResolvedValue([object('first-day', 0), object('middle', 5)])
    expect(await run()).toMatchObject({ success: true, created: 2 })
    const before = await versions(owner.id)
    expect(await run()).toMatchObject({ success: true, created: 0, updated: 0, deleted: 0, skipped: 2 })
    expect(await versions(owner.id)).toEqual(before)

    // A stored event that the sync does not name and no read listed is no proof of deletion.
    const outside = 15
    await service.upsertCalendarEvent({ tenantId, userId, provider: 'caldav', sourceAccountId: owner.id,
      sourceObjectId: 'outside', calendarContainerId: (await db.selectFrom('external_container').select('id')
        .where('source_account_id', '=', owner.id).executeTakeFirstOrThrow()).id,
      title: 'outside', startDate: iso(outside), endDate: iso(outside), status: 'confirmed', deleted: false, raw: {} })
    expect(await run()).toMatchObject({ success: true, deleted: 0 })
    // The provider removed today's all-day event and, like a server, names it in the sync answer.
    fake.syncCalendar.mockResolvedValue({ syncToken: 't2', objects: [], deletedUrls: [object('first-day', 0).url] })
    fake.query.mockResolvedValue([object('middle', 5)])
    expect(await run()).toMatchObject({ success: true, deleted: 1 })
    const live = await db.selectFrom('calendar_event').select('title').where('source_account_id', '=', owner.id)
      .where('deleted_at', 'is', null).orderBy('title').execute()
    expect(live.map(row => row.title)).toEqual(['middle', 'outside'])
  }))

  it('places a stored all-day row without raw days into the Google window', scoped(async () => {
    const owner = await account('google')
    const { eventId } = await service.upsertCalendarEvent({ tenantId, userId, provider: 'google',
      sourceAccountId: owner.id, sourceObjectId: 'bare', calendarContainerId: null, title: 'bare',
      startDate: '2027-01-01', endDate: '2027-01-01', status: 'confirmed', deleted: false, raw: {} })
    const row = await db.selectFrom('calendar_event').selectAll().where('id', '=', eventId).executeTakeFirstOrThrow()
    const window = { timeMin: '2027-01-01T12:00:00Z', timeMax: '2027-01-03T00:00:00Z', timeZone: 'Europe/Vienna' }
    expect(googleCalendarRowInWindow(row as any, window)).toBe(true)
    expect(googleCalendarRowInWindow(row as any, { ...window, timeMin: '2027-01-01T23:00:00Z' })).toBe(false)
  }))
})
