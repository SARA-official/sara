import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { FastifyRequest } from 'fastify'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../../config/database'
import type { AuthorizedContactScope } from '../read/scope/AuthorizedContactScope'
import { NO_MAIL_ACCOUNT_COVERAGE } from '../read/scope/MailCoverage'

const mocks = vi.hoisted(() => ({ scope: vi.fn() }))
vi.mock('../read/scope/AuthorizedContactScope', () => ({
  resolveAuthorizedContactScope: mocks.scope,
  ContactScopeError: class ContactScopeError extends Error {
    constructor(readonly code: string) {
      super(code)
    }
  },
}))

import {
  ActivityCursorError,
  activityCount,
  decodeActivityCursor,
  encodeActivityCursor,
} from './page'
import {
  ContactCalendarReader,
  calendarCoverage,
  calendarDay,
  calendarTimeZone,
} from './calendar-reader'
import { ContactTimelineReader, presentTimelineRow } from './timeline-reader'
import { ContactLinkedNotesReader, presentLinkedNote } from './linked-notes-reader'
import { ContactLinkedRecordsReader, presentLinkedRecord } from './linked-records-reader'
import { ContactClosedTasksReader } from './closed-tasks-reader'

const tenantId = '00000000-0000-4000-8000-0000000000a1'
const principalId = '00000000-0000-4000-8000-0000000000a2'
const contactId = '00000000-0000-4000-8000-0000000000a3'
const rowId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const request = { tenantId, user: { id: principalId } } as unknown as FastifyRequest

function scope(overrides: Partial<AuthorizedContactScope> = {}): AuthorizedContactScope {
  return {
    tenantId,
    principalId,
    contactId,
    perspective: 'personal',
    accountIds: [],
    addresses: ['ada@example.test', 'ada.l@example.test'],
    permissionRevision: 'revision-1',
    sourceKnown: false,
    sourceCoverage: 'unknown',
    sourceWatermark: null,
    mailCoverage: NO_MAIL_ACCOUNT_COVERAGE,
    fingerprint: 'fingerprint-1',
    ...overrides,
  }
}

/** A database that records every statement and answers from the first matching rule. */
function fakeDb(rules: Array<[match: (sql: string) => boolean, rows: unknown[] | Error]>) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        const rows = rules.find(([match]) => match(query.sql))?.[1] ?? []
        if (rows instanceof Error) throw rows
        return { rows }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('not used')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (kysely) => new PostgresIntrospector(kysely),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, statements }
}

beforeEach(() => {
  mocks.scope.mockReset()
  mocks.scope.mockResolvedValue(scope())
})

describe('contact activity paging', () => {
  it('keeps the microsecond sort key and refuses a cursor of another read', () => {
    const cursor = encodeActivityCursor('timeline', {
      at: '2026-09-19T10:00:00.123456Z',
      id: rowId(1),
    })
    expect(decodeActivityCursor('timeline', cursor)).toEqual({
      at: '2026-09-19T10:00:00.123456Z',
      id: rowId(1),
    })
    expect(() => decodeActivityCursor('linked_notes', cursor)).toThrow(ActivityCursorError)
    expect(() => decodeActivityCursor('timeline', 'not-a-cursor')).toThrow(ActivityCursorError)
    expect(decodeActivityCursor('timeline', undefined)).toBeNull()
  })

  it('states a count as exact only for a complete source and never as 0 when unknown', () => {
    expect(activityCount(4, 'complete')).toEqual({ value: 4, relation: 'exact' })
    expect(activityCount(4, 'partial')).toEqual({ value: 4, relation: 'lower_bound' })
    expect(activityCount(0, 'unknown')).toEqual({ value: null, relation: 'unknown' })
  })
})

describe('contact calendar by attendee', () => {
  it('knows what it cannot know: no address is unknown, a synced provider a lower bound', () => {
    expect(calendarCoverage(['google'], false)).toEqual({
      quality: 'unknown',
      reason_codes: ['contact_has_no_address'],
    })
    expect(calendarCoverage(['sara'], true)).toEqual({
      quality: 'complete',
      reason_codes: ['no_provider_calendar'],
    })
    expect(calendarCoverage([], true).quality).toBe('complete')
    expect(calendarCoverage(['sara', 'microsoft'], true)).toEqual({
      quality: 'partial',
      reason_codes: ['calendar_sync_window'],
    })
  })

  it('links a meeting to its day in the viewer’s zone; an all-day event keeps its date', () => {
    const late = { starts_at: new Date('2026-09-19T22:30:00Z'), start_day: null, all_day: false }
    expect(calendarDay(late, 'Europe/Vienna')).toBe('2026-09-20')
    expect(calendarDay(late, 'UTC')).toBe('2026-09-19')
    expect(
      calendarDay(
        { starts_at: new Date('2026-09-18T22:00:00Z'), start_day: '2026-09-19', all_day: true },
        'America/New_York'
      )
    ).toBe('2026-09-19')
    expect(calendarTimeZone('Not/AZone')).toBeNull()
    expect(calendarTimeZone('Europe/Vienna')).toBe('Europe/Vienna')
  })

  it('reads only the principal’s own calendar, counts exactly and pages past meetings newest first', async () => {
    const { db, statements } = fakeDb([
      [(sql) => sql.includes('FROM external_container'), [{ provider: 'google' }]],
      [(sql) => sql.includes('count(*)::text AS total FROM calendar_event'), [{ total: '3' }]],
      [
        (sql) => sql.includes('AS attendee_count'),
        [1, 2, 3].map((n) => ({
          id: rowId(n),
          title: n === 2 ? null : `Meeting ${n}`,
          starts_at: new Date(`2026-09-0${n}T08:00:00Z`),
          sort_key: `2026-09-0${n}T08:00:00.000001Z`,
          start_day: null,
          ends_at: null,
          all_day: false,
          location: null,
          status: n === 3 ? 'cancelled' : 'confirmed',
          provider: 'google',
          organizer: n === 1,
          response_status: 'accepted',
          attendee_count: '4',
        })),
      ],
    ])
    const reader = new ContactCalendarReader(db, () => new Date('2026-09-19T00:00:00Z'))
    const page = await reader.read(request, contactId, { when: 'past', limit: 2 })
    expect(page.count).toEqual({ value: 3, relation: 'lower_bound' })
    expect(page.coverage.reason_codes).toEqual(['calendar_sync_window'])
    expect(page.items.map((item) => [item.title, item.contact_role, item.status])).toEqual([
      ['Meeting 1', 'organizer', 'confirmed'],
      [null, 'attendee', 'confirmed'],
    ])
    expect(page.items[0]!.href).toBe('/calendar?view=day&date=2026-09-01')
    expect(decodeActivityCursor('calendar:past', page.next_cursor!)).toEqual({
      at: '2026-09-02T08:00:00.000001Z',
      id: rowId(2),
    })
    const events = statements.find((query) => query.sql.includes('AS attendee_count'))!
    expect(events.sql).toContain('ce.user_id = $')
    expect(events.sql).toContain('ORDER BY starts_at DESC, id DESC')
    expect(events.sql).toMatch(/< \$\d+::timestamptz/)
    expect(events.parameters).toEqual(
      expect.arrayContaining([principalId, tenantId, 'ada@example.test', 'ada.l@example.test'])
    )
  })

  it('lists upcoming meetings soonest first and answers unknown without an address', async () => {
    const { db, statements } = fakeDb([
      [(sql) => sql.includes('FROM external_container'), [{ provider: 'sara' }]],
      [(sql) => sql.includes('count(*)::text AS total FROM calendar_event'), [{ total: '0' }]],
    ])
    const upcoming = await new ContactCalendarReader(db).read(request, contactId, {
      when: 'upcoming',
    })
    expect(upcoming.count).toEqual({ value: 0, relation: 'exact' })
    expect(upcoming.coverage.reason_codes).toEqual(['no_provider_calendar'])
    expect(statements.find((query) => query.sql.includes('AS attendee_count'))!.sql).toContain(
      'ORDER BY starts_at ASC, id ASC'
    )

    mocks.scope.mockResolvedValue(scope({ addresses: [] }))
    const none = fakeDb([
      [(sql) => sql.includes('FROM external_container'), [{ provider: 'google' }]],
    ])
    const unknown = await new ContactCalendarReader(none.db).read(request, contactId, {
      when: 'past',
    })
    expect(unknown.count).toEqual({ value: null, relation: 'unknown' })
    expect(unknown.coverage).toEqual({
      quality: 'unknown',
      reason_codes: ['contact_has_no_address'],
    })
    expect(none.statements.some((query) => query.sql.includes('calendar_attendee'))).toBe(false)
  })

  it('says the calendar source is unavailable instead of failing on an older schema', async () => {
    const driverError = Object.assign(new Error('relation does not exist'), { code: '42P01' })
    const { db } = fakeDb([[() => true, driverError]])
    const page = await new ContactCalendarReader(db).read(request, contactId, { when: 'past' })
    expect(page.coverage).toEqual({
      quality: 'unknown',
      reason_codes: ['calendar_source_unavailable'],
    })
  })
})

describe('contact timeline', () => {
  it('reads typed events and legacy interactions, leaves telemetry out and says how much', async () => {
    const { db, statements } = fakeDb([
      [(sql) => sql.includes('SELECT count(*)::text AS total FROM items'), [{ total: '2' }]],
      [
        (sql) => sql.includes('SELECT count(*)::text AS total FROM timeline_event'),
        [{ total: '5' }],
      ],
      [
        (sql) => sql.includes('AS sort_key FROM items'),
        [
          {
            id: rowId(1),
            source: 'timeline_event',
            type: 'task.created',
            occurred_at: new Date('2026-09-02T10:00:00Z'),
            title: 'Write a summary',
            status: 'backlog',
            direction: null,
            task_id: rowId(9),
            sort_key: '2026-09-02T10:00:00.000000Z',
          },
          {
            id: rowId(2),
            source: 'interaction',
            type: 'interaction.chat',
            occurred_at: new Date('2026-09-01T10:00:00Z'),
            title: null,
            status: 'active',
            direction: 'outbound',
            task_id: null,
            sort_key: '2026-09-01T10:00:00.000000Z',
          },
        ],
      ],
    ])
    const page = await new ContactTimelineReader(db).read(request, contactId)
    expect(page.count).toEqual({ value: 2, relation: 'exact' })
    expect(page.omitted_telemetry).toBe(5)
    expect(page.next_cursor).toBeNull()
    expect(page.items.map((item) => [item.type, item.href])).toEqual([
      ['task.created', `/tasks/${rowId(9)}`],
      ['interaction.chat', null],
    ])
    const rows = statements.find((query) => query.sql.includes('AS sort_key FROM items'))!
    expect(rows.sql).toContain('NOT (te.event_type LIKE $')
    expect(rows.sql).toContain('FROM interaction i')
    expect(rows.sql).toContain('interaction_participant')
    expect(rows.parameters).toEqual(
      expect.arrayContaining(['coreengine.%', 'tools.%', 'test.%', contactId])
    )
  })

  it('D-2 adds task events of the contact’s tasks once each, marked as reached via the task', async () => {
    const { db, statements } = fakeDb([
      [(sql) => sql.includes('SELECT count(*)::text AS total FROM items'), [{ total: '2' }]],
      [
        (sql) => sql.includes('SELECT count(*)::text AS total FROM timeline_event'),
        [{ total: '0' }],
      ],
      [
        (sql) => sql.includes('AS sort_key FROM items'),
        [
          {
            id: rowId(1),
            source: 'timeline_event',
            type: 'task.status_changed',
            occurred_at: new Date('2026-09-03T10:00:00Z'),
            title: 'Send the offer',
            status: 'done',
            direction: null,
            task_id: rowId(9),
            link: 'task',
            sort_key: '2026-09-03T10:00:00.000000Z',
          },
          {
            id: rowId(2),
            source: 'timeline_event',
            type: 'task.created',
            occurred_at: new Date('2026-09-02T10:00:00Z'),
            title: 'Send the offer',
            status: 'backlog',
            direction: null,
            task_id: rowId(9),
            link: 'direct',
            sort_key: '2026-09-02T10:00:00.000000Z',
          },
        ],
      ],
    ])
    const page = await new ContactTimelineReader(db).read(request, contactId)
    expect(page.count).toEqual({ value: 2, relation: 'exact' })
    expect(page.sources).toEqual(['timeline_event', 'task', 'interaction'])
    expect(page.items.map((item) => [item.id, item.link])).toEqual([
      [rowId(1), 'task'],
      [rowId(2), 'direct'],
    ])
    // One statement feeds both the page and its exact total, so the via-task rows are counted.
    for (const marker of ['AS sort_key FROM items', 'SELECT count(*)::text AS total FROM items']) {
      const query = statements.find((item) => item.sql.includes(marker))!
      expect(query.sql).toContain('JOIN task t ON t.id = te.task_id AND t.tenant_id = te.tenant_id')
      expect(query.sql).toContain("te.event_type LIKE 'task.%'")
      expect(query.sql).toContain('t.deleted_at IS NULL')
      // An event that names the contact itself is already in the direct branch: never twice.
      expect(query.sql).toContain('te.contact_id IS DISTINCT FROM $')
    }
  })

  it('never turns a task id that is not an id into a link', () => {
    expect(
      presentTimelineRow({
        id: rowId(1),
        source: 'timeline_event',
        type: 'task.created',
        occurred_at: new Date('2026-09-02T10:00:00Z'),
        title: null,
        status: null,
        direction: null,
        task_id: '../admin',
      }).href
    ).toBeNull()
  })
})

describe('contact linked notes', () => {
  it('reads both link types in one list, each note once, with version, owner and link', async () => {
    const { db, statements } = fakeDb([
      [(sql) => sql.includes('count(*)::text AS total FROM notes'), [{ total: '1' }]],
      [
        (sql) => sql.includes('AS owner_name'),
        [
          {
            id: rowId(4),
            title: 'Knowledge',
            status: 'active',
            pinned: false,
            owner_id: principalId,
            owner_name: 'Owner',
            version: 3,
            link_types: ['related', 'related'],
            created_at: new Date('2026-09-01T10:00:00Z'),
            updated_at: new Date('2026-09-02T10:00:00Z'),
            sort_key: '2026-09-02T10:00:00.000000Z',
          },
        ],
      ],
    ])
    const page = await new ContactLinkedNotesReader(db).read(request, contactId)
    expect(page.count).toEqual({ value: 1, relation: 'exact' })
    expect(page.items[0]).toMatchObject({
      version: 3,
      owner: { id: principalId, name: 'Owner' },
      link_types: ['related'],
      href: `/notes?note=${rowId(4)}`,
    })
    const count = statements.find((query) =>
      query.sql.includes('count(*)::text AS total FROM notes')
    )!
    expect(count.sql).toContain("n.status <> 'deleted'")
    expect(count.sql).toContain('nl.entity_type IN ($')
    expect(count.parameters).toEqual(expect.arrayContaining(['person', 'contact', contactId]))
  })

  it('shows a note without recorded versions as having none, not version 0', () => {
    expect(
      presentLinkedNote({
        id: rowId(4),
        title: null,
        status: 'active',
        pinned: null,
        owner_id: principalId,
        owner_name: null,
        version: null,
        link_types: null,
        created_at: new Date('2026-09-01T10:00:00Z'),
        updated_at: new Date('2026-09-01T10:00:00Z'),
      })
    ).toMatchObject({ title: '', version: null, pinned: false, link_types: [] })
  })
})

describe('contact linked records', () => {
  it('lists the records it can open and counts the other visible kinds without naming them', async () => {
    const { db, statements } = fakeDb([
      [(sql) => sql.includes('SELECT count(*)::text AS total FROM shown'), [{ total: '1' }]],
      [
        (sql) => sql.includes('GROUP BY target_type'),
        [{ object_type: 'email_message', count: '2' }],
      ],
      [
        (sql) => sql.includes('AS sort_key FROM shown'),
        [
          {
            id: rowId(5),
            relationship_type: 'belongs_to',
            label: 'Company affiliation',
            direction: 'outgoing',
            target_type: 'company',
            target_id: rowId(6),
            target_name: 'Analytical Engines',
            source_method: 'deterministic',
            confidence: 'high',
            confidence_score: '0.9',
            valid_from: new Date('2026-05-09T16:33:29Z'),
            valid_to: null,
            evidence_count: '0',
            created_at: new Date('2026-05-09T16:33:29Z'),
            sort_key: '2026-05-09T16:33:29.424000Z',
          },
        ],
      ],
    ])
    const page = await new ContactLinkedRecordsReader(db).read(request, contactId)
    expect(page.count).toEqual({ value: 1, relation: 'exact' })
    expect(page.coverage).toEqual({ quality: 'partial', reason_codes: ['record_kinds_not_listed'] })
    expect(page.unresolved).toEqual([{ object_type: 'email_message', count: 2 }])
    expect(page.items[0]).toMatchObject({
      label: 'Company affiliation',
      target: { type: 'company', name: 'Analytical Engines', href: `/companies/${rowId(6)}` },
      confidence_score: 0.9,
    })
    const count = statements.find((query) => query.sql.includes('FROM shown'))!
    expect(count.sql).toContain("other.visibility_scope = 'tenant' OR other.owner_user_id = $")
    expect(count.sql).toContain('r.is_active = true')
  })

  it('opens only in-app routes that exist', () => {
    const row = {
      id: rowId(5),
      relationship_type: 'related_to',
      label: null,
      direction: 'incoming' as const,
      target_name: 'X',
      source_method: null,
      confidence: null,
      confidence_score: null,
      valid_from: null,
      valid_to: null,
      evidence_count: 2,
      created_at: new Date('2026-05-09T16:33:29Z'),
    }
    expect(
      presentLinkedRecord({ ...row, target_type: 'initiative', target_id: rowId(7) }).target.href
    ).toBeNull()
    expect(
      presentLinkedRecord({ ...row, target_type: 'contact', target_id: rowId(7) }).target.href
    ).toBe(`/contacts/${rowId(7)}`)
    expect(
      presentLinkedRecord({ ...row, target_type: 'task', target_id: rowId(7) }).target.href
    ).toBe(`/tasks/${rowId(7)}`)
  })
})

describe('contact closed tasks', () => {
  it('reads done and cancelled tasks linked to the contact, most recently closed first', async () => {
    const { db, statements } = fakeDb([
      [(sql) => sql.includes('count(*)::text AS total FROM task'), [{ total: '26' }]],
      [
        (sql) => sql.includes('AS closed_at'),
        Array.from({ length: 26 }, (_, index) => ({
          id: rowId(100 + index),
          title: `Task ${index}`,
          status: index % 2 ? 'cancelled' : 'done',
          completed_at: index % 2 ? null : new Date('2026-09-01T10:00:00Z'),
          updated_at: new Date('2026-09-02T10:00:00Z'),
          closed_at: new Date('2026-09-02T10:00:00Z'),
          sort_key: '2026-09-02T10:00:00.000000Z',
        })),
      ],
    ])
    const page = await new ContactClosedTasksReader(db).read(request, contactId)
    expect(page.count).toEqual({ value: 26, relation: 'exact' })
    expect(page.items).toHaveLength(25)
    expect(page.items[1]).toMatchObject({ status: 'cancelled', completed_at: null })
    expect(page.next_cursor).not.toBeNull()
    const rows = statements.find((query) => query.sql.includes('AS closed_at'))!
    expect(rows.parameters).toEqual(expect.arrayContaining(['done', 'cancelled', contactId]))
    expect(rows.sql).toContain('ORDER BY closed_at DESC, id DESC')
  })
})
