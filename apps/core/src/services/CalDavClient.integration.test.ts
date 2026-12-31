import { withOccurrences } from './calendarOccurrenceStore'
import type { CalDavEvent } from './calendarRecurrence'
import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it, vi } from 'vitest'
import pg from 'pg'
import { assertSafeIntegrationDatabase, verifyIntegrationDatabaseIdentity } from '../../../../scripts/validation/integration-database'
import { closeDatabase, getDatabase } from '../config/database-runtime'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { integrationAccountService } from './IntegrationAccountService'
import { encryptionService } from './EncryptionService'
import { CalDavClient, calendarEndpoint } from './CalDavClient'
import { calendarExportService } from './CalendarExportService'
import { executeDavDecisions, prepareDavDecision } from './calendarDavDecision'

vi.mock('../security/VersionedKeyRing', async importOriginal => {
  const keys = await importOriginal<typeof import('../security/VersionedKeyRing')>()
  const key = randomUUID()
  return { ...keys, getGeneralEncryptionKeyRing: () => ({ source: 'file', activeVersion: 'fixture',
    activeKey: () => key, legacyKey: () => key, keyForVersion: () => key }) }
})
const db = getDatabase()
afterAll(closeDatabase)

describe('CalDAV credential separation', () => {
  it('keeps new credentials unreadable by Apple-only workers, scoped to one account and endpoint', async () => {
    const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
    if (!url) throw new Error('Isolated Schema V1 admin database required')
    const guard = { ...process.env, TEST_DATABASE_URL: url } as NodeJS.ProcessEnv
    for (const key of ['DATABASE_URL','ADMIN_DATABASE_URL','SARA_MIGRATION_DATABASE_URL']) {
      if (guard[key] === url) delete guard[key]
    }
    const target = assertSafeIntegrationDatabase(guard)
    await verifyIntegrationDatabaseIdentity(target, process.env)
    const tenantId = randomUUID(), userId = randomUUID()
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    try {
      await admin.query("select set_config('app.is_platform_admin','true',false), set_config('app.tenant_id',$1,false)", [tenantId])
      await admin.query("insert into public.tenant(id,name) values ($1,$2)",[tenantId,'Calendar '+tenantId])
      await admin.query("insert into auth.users(id,aud,role,email,encrypted_password) values ($1,'authenticated','authenticated',$2,'x')", [userId,userId+'@example.invalid'])
      await admin.query("insert into user_profiles(id,user_id,email,full_name,tenant_id,role) values ($1,$1,$2,'Calendar fixture',$3,'user') on conflict do nothing", [userId,userId+'@example.invalid',tenantId])
      await admin.query("insert into user_roles(tenant_id,user_id,role) values ($1,$2,'user') on conflict do nothing", [tenantId,userId])
    } finally { await admin.end() }
    await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', login: { userId, guest: null } }, async () => {
      const fixture = { tenantId, userId, appleId: 'owner@example.test', appPassword: randomUUID() }
      const apple = (await integrationAccountService.upsertCaldavAccount(fixture)).account
      const endpoint = calendarEndpoint('https://calendar.example.test')
      const other = (await integrationAccountService.upsertCaldavAccount({ ...fixture, endpoint, appPassword: randomUUID() })).account
      expect(apple.id).not.toBe(other.id)
      expect((await integrationAccountService.getCalendarCredentials(apple)).endpoint).toBeUndefined()
      expect((await integrationAccountService.getCalendarCredentials(other)).endpoint).toBe(endpoint)
      await expect(integrationAccountService.getImapSecret(other.id)).rejects.toThrow()
      const row = await db.selectFrom('integration_secret').select('secret_ciphertext')
        .where('integration_account_id', '=', other.id).executeTakeFirstOrThrow()
      // The old worker invoked the unmodified general decryptor directly.
      await expect(encryptionService.decrypt(row.secret_ciphertext)).rejects.toThrow()
      await expect(integrationAccountService.getCalendarCredentials({ ...other, user_id: randomUUID() })).rejects.toThrow()
      await expect(integrationAccountService.getCalendarCredentials({ ...apple, user_id: randomUUID() })).rejects.toThrow()
      await expect(integrationAccountService.getCalendarCredentials({ ...other, tenant_id: randomUUID() })).rejects.toThrow()
      const client = new CalDavClient(await integrationAccountService.getCalendarCredentials(other))
      expect(() => client.member(endpoint, 'https://other.example.test/a.ics')).toThrow()
      expect(() => calendarEndpoint('https://caldav.icloud.com')).toThrow()
      const appleClient = new CalDavClient(await integrationAccountService.getCalendarCredentials(apple))
      await expect(appleClient.writeObject({ url: 'https://caldav.icloud.com/', displayName: 'Fixture', canDelete: true },
        { url: 'https://evil.example.test/a.ics', etag: '"fixture"', data: '' }, null)).rejects.toThrow()

      const containerId = randomUUID()
      const calendar = { url: 'https://calendar.example.test/home/work/', displayName: 'Work',
        owner: true, canEdit: true, canDelete: true, canCreate: true }
      await db.insertInto('external_container').values({ id: containerId, tenant_id: tenantId, user_id: userId,
        source_provider: 'caldav', source_account_id: other.id, product: 'calendar', container_type: 'calendar',
        source_container_id: calendar.url, name: calendar.displayName } as any).execute()
      const data = ['BEGIN:VCALENDAR','VERSION:2.0','BEGIN:VEVENT','UID:weekly','DTSTART:20270101T100000Z',
        'DTEND:20270101T110000Z','RRULE:FREQ=WEEKLY;COUNT=4','SUMMARY:Weekly','X-RETAIN:unchanged',
        'END:VEVENT','END:VCALENDAR'].join('\r\n')
      const resource = { url: calendar.url + 'weekly.ics', etag: '"v1"', data }
      const master = resource.url + '#weekly'
      vi.spyOn(CalDavClient.prototype,'discoverCalendars').mockResolvedValue([calendar])
      const get = vi.spyOn(CalDavClient.prototype,'getObject').mockResolvedValue(resource)
      const put = vi.spyOn(CalDavClient.prototype,'writeObject').mockResolvedValue(undefined)
      try {
        const writes = []
        for (const day of ['01','08']) {
          const eventId = randomUUID(), original = '2027-01-' + day + 'T10:00:00.000Z'
          await db.insertInto('calendar_event').values({ id: eventId, tenant_id: tenantId, user_id: userId,
            source_provider: 'caldav', source_account_id: other.id, calendar_container_id: containerId,
            source_object_id: master+'#'+encodeURIComponent(original), series_master_source_object_id: master,
            recurrence_id: original, ical_uid: 'weekly', source_etag: resource.etag, title: 'Weekly',
            start_time: new Date(original), end_time: new Date(Date.parse(original)+3600000) } as any).execute()
          const request = { db, tenantId, userId, eventId, action: 'remove_copy' as const, scope: 'occurrence' as const }
          writes.push({ ...request, idempotencyKey: randomUUID(), evidence: await prepareDavDecision(request) })
        }
        await executeDavDecisions(writes)
        expect(put).toHaveBeenCalledTimes(1)
        const combined = put.mock.calls[0]![2]!
        expect(combined).toContain('EXDATE:20270101T100000Z')
        expect(combined).toContain('EXDATE:20270108T100000Z')
        expect(combined).toContain('X-RETAIN:unchanged')
        get.mockResolvedValue({ ...resource, etag: '"v2"' })
        await expect(executeDavDecisions(writes)).rejects.toThrow()
        expect(put).toHaveBeenCalledTimes(1)
      } finally { vi.restoreAllMocks() }
    })
  })
})


async function project(input: ReturnType<typeof calendarExportService.mergeICal>) {
  return withOccurrences(async store => {
    await input.project(store)
    const occurrences: CalDavEvent[] = []
    for await (const page of store.pages()) for (const event of page) occurrences.push(event)
    return { ...input, occurrences }
  })
}

it('preserves the original ICS rule, exclusions, moved overrides, owner changes and requested future range', async () => {
  const calendar = ['BEGIN:VCALENDAR','VERSION:2.0','BEGIN:VEVENT','UID:series','SEQUENCE:2',
    'DTSTART;TZID=Europe/Vienna:20270320T100000','DTEND;TZID=Europe/Vienna:20270320T110000',
    'RRULE:FREQ=YEARLY','RDATE:20270410T080000Z','EXDATE:20280320T090000Z','SUMMARY:Original',
    'X-RETAIN:yes','END:VEVENT','BEGIN:VEVENT','UID:series','RECURRENCE-ID:20270410T080000Z',
    'DTSTART:20270410T100000Z','DTEND:20270410T110000Z','SUMMARY:Moved','END:VEVENT','END:VCALENDAR'].join('\r\n')
  const [input] = calendarExportService.parseICal(calendar)
  const merged = await project(calendarExportService.mergeICal(input!, undefined, new Date('2032-01-01T00:00:00Z')))
  expect(merged.occurrences.map(item => item.startDateTime)).toEqual([
    '2027-03-20T09:00:00.000Z','2027-04-10T10:00:00.000Z','2029-03-20T09:00:00.000Z',
    '2030-03-20T09:00:00.000Z','2031-03-20T09:00:00.000Z',
  ])
  const output = calendarExportService.exportImportedSeries(merged.source, [{
    original: '2029-03-20T09:00:00.000Z', start: '2029-03-20T11:00:00.000Z', end: '2029-03-20T12:00:00.000Z',
    removed: false, allDay: false, title: 'Owner edit', description: null, location: null,
  }])
  expect(output).toContain('RRULE:FREQ=YEARLY')
  expect(output).toContain('X-RETAIN:yes')
  expect(output).toContain('SUMMARY:Moved')
  expect(output).toContain('RECURRENCE-ID:20290320T090000Z')
  const [roundTrip] = calendarExportService.parseICal(output)
  const next = await project(calendarExportService.mergeICal(roundTrip!, merged.source, new Date('2032-01-01T00:00:00Z')))
  expect(next.occurrences).toHaveLength(5)
  expect(next.occurrences[2]?.title).toBe('Owner edit')
})

it.each(['REQUEST','CANCEL'])('checks the master organizer on a first detached ICS %s', async method => {
  const event = (change: boolean, organizer: string) => [
    'BEGIN:VCALENDAR','VERSION:2.0','METHOD:' + (change ? method : 'REQUEST'),'BEGIN:VEVENT',
    'UID:weekly','SEQUENCE:' + (change ? 2 : 1),'DTSTAMP:20261010T100000Z',
    change ? 'RECURRENCE-ID:20270328T090000Z' : 'RRULE:FREQ=WEEKLY;COUNT=3',
    change ? 'DTSTART:20270328T120000Z' : 'DTSTART;TZID=Europe/Vienna:20270321T110000',
    'DURATION:PT1H','ORGANIZER:mailto:' + organizer + '@example.invalid','END:VEVENT','END:VCALENDAR',
  ].join('\r\n')
  const parse = (change: boolean, organizer: string) => calendarExportService.parseICal(event(change, organizer))[0]!
  const head = calendarExportService.mergeICal(parse(false, 'owner'))
  expect(() => calendarExportService.mergeICal(parse(true, 'other'), head.source)).toThrow('ICS_ORGANIZER_CONFLICT')
  const updated = await project(calendarExportService.mergeICal(parse(true, 'owner'), head.source))
  expect(updated.occurrences).toHaveLength(method === 'CANCEL' ? 2 : 3)
  expect(updated.occurrences.every(row => row.attendees.some(a => a.isOrganizer && a.email === 'owner@example.invalid'))).toBe(true)
})

it('reconstructs the same original ICS identities across exclusions and moved or deleted slots', async () => {
  const data = ['BEGIN:VCALENDAR','VERSION:2.0','BEGIN:VEVENT','UID:seconds','DTSTART:20270101T100000Z',
    'DURATION:PT1S','RRULE:FREQ=SECONDLY;COUNT=256','EXDATE:20270101T100001Z,20270101T100014Z',
    'END:VEVENT','BEGIN:VEVENT','UID:seconds','RECURRENCE-ID:20270101T100044Z',
    'DTSTART:20270102T101200Z','DURATION:PT3M','SUMMARY:Moved','END:VEVENT','BEGIN:VEVENT','UID:seconds',
    'RECURRENCE-ID:20270101T100112Z','STATUS:CANCELLED','END:VEVENT','END:VCALENDAR'].join('\r\n')
  const [input] = calendarExportService.parseICal(data)
  const merged = calendarExportService.mergeICal(input!,undefined,new Date('2028-01-01'))
  const { occurrences } = await project(merged)
  expect(occurrences).toHaveLength(253)
  await withOccurrences(async store => {
    await merged.project(store,true)
    expect(await store.call('count')).toBe(2)
    const keys = occurrences.map(event => event.sourceObjectId)
    await store.call('restore',keys)
    expect(await store.call('find',keys)).toEqual(occurrences)
  })
})
