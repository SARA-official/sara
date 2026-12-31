import { describe, expect, it, vi } from 'vitest'
import { MemoryFirewallService } from './memory/MemoryFirewallService'
import { PreparedObjectRegistrationService } from './prepared-metadata/PreparedObjectRegistrationService'
import { PreparedMetadataDeterministicService } from './prepared-metadata/PreparedMetadataDeterministicService'
import {
  CalendarPreparedSemanticsService,
  eventStartDate,
  deriveCalendarPreparedSemantics,
  resolveCalendarSeriesKey,
} from './CalendarPreparedSemanticsService'

const baseRow = {
  id: 'event-1',
  tenant_id: 'tenant-1',
  user_id: 'user-1',
  source_provider: 'google',
  source_account_id: 'account-1',
  source_object_id: 'source-event-1',
  ical_uid: null,
  calendar_container_id: 'calendar-1',
  title: 'Project Alpha reserved slot',
  description: null,
  location: null,
  is_all_day: false,
  start_time: new Date('2026-04-27T10:00:00.000Z'),
  end_time: new Date('2026-04-27T11:00:00.000Z'),
  start_date: null,
  end_date: null,
  status: 'confirmed',
  visibility: 'default',
  recurrence_rule: null,
  recurrence_raw: null,
  series_master_source_object_id: null,
  recurrence_id: null,
  original_start_time: null,
  conference: null,
  raw: {},
  ai_summary: null,
  ai_action_items: null,
}

const emptyContext = {
  vocabulary: [],
  contacts: [],
  companies: [],
  topics: [],
}

describe('CalendarPreparedSemanticsService', () => {
  it('does not treat an empty provider attendee source as no participants', () => {
    const prepared = deriveCalendarPreparedSemantics({
      row: baseRow,
      attendees: [],
      context: emptyContext,
      now: new Date('2026-04-26T10:00:00.000Z'),
    })

    expect(prepared.attendee_source_state).toBe('empty')
    expect(prepared.semantic_source).toBe('event')
    expect(prepared.display_policy).toBe('show')
    expect(prepared.attendee_count_source).toBe(0)
    expect(prepared.detail_required).toBe(true)
    expect(prepared.safe_to_answer_from_overview).toBe(false)
    expect(prepared.recommended_next_tool_calls[0]).toMatchObject({
      tool: 'calendar_event_lookup_one',
    })
  })

  it('infers calendar scheduling semantics from user vocabulary', () => {
    const prepared = deriveCalendarPreparedSemantics({
      row: baseRow,
      attendees: [],
      context: {
        ...emptyContext,
        vocabulary: [
          {
            id: 'vocab-1',
            term: 'reserved slot',
            normalized_meaning: 'reserved slot for a possible but not yet confirmed meeting',
            semantic_type: 'calendar_availability_marker',
            applies_to: ['calendar_event'],
            confidence: 0.92,
            is_active: true,
          },
        ],
      },
      now: new Date('2026-04-26T10:00:00.000Z'),
    })

    expect(prepared.calendar_intent_type).toBe('scheduling_option')
    expect(prepared.confirmation_state).toBe('proposed')
    expect(prepared.availability_semantics).toBe('reserved_slot')
    expect(prepared.semantic_matches).toHaveLength(1)
  })

  it('infers companies from title content and raises detail inspection', () => {
    const prepared = deriveCalendarPreparedSemantics({
      row: {
        ...baseRow,
        title: 'Acme GmbH planning',
      },
      attendees: [],
      context: {
        ...emptyContext,
        companies: [{ id: 'company-1', name: 'Acme GmbH' }],
      },
      now: new Date('2026-04-26T10:00:00.000Z'),
    })

    expect(prepared.inferred_companies[0]).toMatchObject({
      entity_type: 'company',
      entity_id: 'company-1',
      label: 'Acme GmbH',
    })
    expect(prepared.detail_required).toBe(true)
    expect(prepared.importance_score).toBeGreaterThan(50)
  })

  it('infers organization candidates from calendar title/description without CRM rows', () => {
    const prepared = deriveCalendarPreparedSemantics({
      row: {
        ...baseRow,
        title: 'BLOCKER: TIBAU',
        description: 'TIBAU Hoch- und Tiefbaugesellschaft m.b.H.',
      },
      attendees: [],
      context: emptyContext,
      now: new Date('2026-04-26T10:00:00.000Z'),
    })

    expect(prepared.inferred_companies.length).toBeGreaterThan(0)
    expect(prepared.inferred_companies.map((item) => item.label)).toContain('TIBAU')
    expect(prepared.attendee_count_inferred).toBeGreaterThanOrEqual(1)
    expect(prepared.calendar_intent_type).toBe('confirmed_meeting')
    expect(prepared.importance_score).toBeGreaterThan(50)
  })

  it('treats provider untitled markers as missing title', () => {
    const prepared = deriveCalendarPreparedSemantics({
      row: {
        ...baseRow,
        title: 'Untitled',
        description: null,
        location: null,
      },
      attendees: [],
      context: emptyContext,
      now: new Date('2026-04-26T10:00:00.000Z'),
    })

    expect(prepared.missing_data_flags).toContain('missing_meaningful_title')
    expect(prepared.preparation_status).toBe('missing')
  })

  it('resolves recurring series keys without grouping unrelated one-off events by title', () => {
    expect(resolveCalendarSeriesKey(baseRow)).toBeNull()

    const prepared = resolveCalendarSeriesKey({
      ...baseRow,
      recurrence_rule: 'RRULE:FREQ=WEEKLY',
      ical_uid: 'weekly-series@example.com',
    })

    expect(prepared).toMatchObject({
      series_key_source: 'ical_uid',
    })
    expect(prepared?.series_key).toContain('weekly-series@example.com')
  })
})

describe('calendar brief source lifecycle', () => {
  it('preserves the calendar day of pg DATE values across winter and summer offsets', () => {
    for (const [month, day] of [
      [9, 26],
      [6, 1],
    ]) {
      const date = new Date(2026, month, day)
      const expected = `2026-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}T00:00:00.000Z`
      expect(
        eventStartDate({ ...baseRow, start_time: null, start_date: date })?.toISOString()
      ).toBe(expected)
      expect(
        eventStartDate({
          ...baseRow,
          start_time: null,
          start_date: expected.slice(0, 10),
        })?.toISOString()
      ).toBe(expected)
    }
  })

  it('does not fabricate a start for missing or invalid calendar dates', async () => {
    for (const startDate of [null, 'invalid', '2026-02-30', new Date(NaN)]) {
      const row = { ...baseRow, start_time: null, start_date: startDate }
      expect(eventStartDate(row)).toBeNull()
      const prepared = deriveCalendarPreparedSemantics({
        row,
        attendees: [],
        context: emptyContext,
      })
      expect(prepared.missing_data_flags).toContain('missing_start')
      expect(prepared.detail_reason).toContain('ohne Beginn')
      const query = { where: vi.fn().mockReturnThis(), execute: vi.fn().mockResolvedValue([]) }
      const db = { deleteFrom: vi.fn().mockReturnValue(query), insertInto: vi.fn() }
      const service = new CalendarPreparedSemanticsService(db as any)
      await (service as any).upsertPreparedBrief(row, prepared)
      expect(db.insertInto).not.toHaveBeenCalled()
      expect(db.deleteFrom).toHaveBeenCalledWith('prepared_schedule_brief')
      expect(query.where.mock.calls).toEqual([
        ['tenant_id', '=', 'tenant-1'],
        ['user_id', '=', 'user-1'],
        ['calendar_event_id', '=', 'event-1'],
      ])
    }
  })

  it('writes the real all-day start and end instead of the build time', async () => {
    const row = {
      ...baseRow,
      is_all_day: true,
      start_time: null,
      end_time: null,
      start_date: new Date(2026, 9, 26),
      end_date: new Date(2026, 9, 27),
    }
    const prepared = deriveCalendarPreparedSemantics({ row, attendees: [], context: emptyContext })
    const query = {
      values: vi.fn().mockReturnThis(),
      onConflict: vi.fn().mockReturnThis(),
      execute: vi.fn().mockResolvedValue([]),
    }
    const db = { insertInto: vi.fn().mockReturnValue(query) }
    const service = new CalendarPreparedSemanticsService(db as any)
    vi.spyOn(service as any, 'replaceSourceLinks').mockResolvedValue(undefined)
    await (service as any).upsertPreparedBrief(row, prepared)
    expect(query.values.mock.calls[0][0]).toMatchObject({
      start_at: new Date('2026-10-26T00:00:00Z'),
      end_at: new Date('2026-10-27T00:00:00Z'),
      is_all_day: true,
    })
  })
})

describe('calendar deterministic enrichment bridge', () => {
  it('builds the event brief inside the existing deterministic job with source owner scope', async () => {
    const prepare = vi
      .spyOn(CalendarPreparedSemanticsService.prototype, 'prepareEventById')
      .mockResolvedValue(undefined)
    const query = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      executeTakeFirst: vi
        .fn()
        .mockResolvedValue({ ...baseRow, attendee_count: 0, organizer_count: 0 }),
    }
    const db = { selectFrom: vi.fn().mockReturnValue(query) }
    const service = new PreparedMetadataDeterministicService(db as any)
    try {
      await (service as any).buildCalendarEventProjection({
        tenant_id: 'tenant-1',
        object_id: 'event-1',
      })
      expect(prepare).toHaveBeenCalledWith('tenant-1', 'user-1', 'event-1')
      expect(query.where).toHaveBeenCalledWith('event.tenant_id', '=', 'tenant-1')
      expect(query.where).toHaveBeenCalledWith('event.deleted_at', 'is', null)
    } finally {
      prepare.mockRestore()
    }
  })

  it('updates an active event moved into the past without applying the bulk future window', async () => {
    const row = { ...baseRow, start_time: new Date('2025-04-27T10:00:00Z') }
    const query = {
      leftJoin: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      execute: vi.fn().mockResolvedValue([row]),
    }
    const service = new CalendarPreparedSemanticsService({
      selectFrom: vi.fn().mockReturnValue(query),
    } as any)
    const prepare = vi.spyOn(service, 'prepareRowsForTool').mockResolvedValue(new Map())
    vi.spyOn(service as any, 'loadAttendeesByEventIds').mockResolvedValue(new Map())
    const remove = vi.spyOn(service, 'removePreparedBriefForEvent').mockResolvedValue(undefined)
    await service.prepareEventById('tenant-1', 'user-1', 'event-1')
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ rows: [row] }))
    expect(remove).not.toHaveBeenCalled()
    expect(query.where).toHaveBeenCalledWith('ce.tenant_id', '=', 'tenant-1')
    expect(query.where).toHaveBeenCalledWith('ce.user_id', '=', 'user-1')
    expect(query.where).toHaveBeenCalledWith('ce.id', '=', 'event-1')
    const predicates = query.where.mock.calls.map(
      ([predicate]) => predicate.toOperationNode?.().sqlFragments?.join('') ?? predicate
    )
    expect(predicates.join(' ')).not.toContain('NOW()')
  })
})

describe('calendar marker registration', () => {
  it('queues deterministic preparation for a holiday without scheduling full AI enrichment', async () => {
    const event = {
      ...baseRow,
      updated_at: new Date('2026-10-22T20:00:00Z'),
      title: 'Nationalfeiertag',
      calendar_name: 'Feiertage',
      deleted_at: null,
    }
    const eventQuery = {
      leftJoin: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn().mockResolvedValue(event),
    }
    const attendeeQuery = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn().mockResolvedValue({ attendee_count: 0, organizer_count: 0 }),
    }
    const linksQuery = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      execute: vi.fn().mockResolvedValue([]),
      executeTakeFirst: vi.fn().mockResolvedValue({ calendar_event_id: 'event-1' }),
    }
    const db = {
      selectFrom: vi.fn((table) =>
        table === 'calendar_event as ce'
          ? eventQuery
          : table === 'calendar_attendee'
            ? attendeeQuery
            : linksQuery
      ),
    }
    const service = new PreparedObjectRegistrationService(db as any)
    const metadata = {
      registerObjectRef: vi.fn().mockResolvedValue({ id: 'object-ref' }),
      enqueueObjectEnrichment: vi.fn().mockResolvedValue(undefined),
    }
    ;(service as any).metadataService = metadata
    const invalidate = vi
      .spyOn(MemoryFirewallService.prototype, 'invalidateStaleCandidates')
      .mockResolvedValue(undefined as any)
    try {
      await service.registerCalendarEventById('tenant-1', 'event-1')
      expect(metadata.registerObjectRef).toHaveBeenCalledWith(
        expect.objectContaining({ fullEnrichmentEligible: false })
      )
      expect(metadata.enqueueObjectEnrichment).toHaveBeenCalledTimes(1)
      expect(metadata.enqueueObjectEnrichment).toHaveBeenCalledWith(
        expect.objectContaining({
          recipeKey: 'deterministic.object_ref_v1',
          fullEnrichmentEligible: false,
        })
      )
    } finally {
      invalidate.mockRestore()
    }
  })
})

describe('calendar brief restoration', () => {
  it('refreshes only the deterministic recipe with a stable source-row key when its brief is missing', async () => {
    const event = { ...baseRow, description: 'Meeting agenda', deleted_at: null, updated_at: new Date('2026-10-22T20:00:00Z') }
    const query = {
      leftJoin: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      execute: vi.fn().mockResolvedValue([]),
      executeTakeFirst: vi.fn().mockResolvedValue(event),
    }
    const briefQuery = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn().mockResolvedValue(undefined),
    }
    const service = new PreparedObjectRegistrationService({
      selectFrom: vi.fn((table) => (table === 'prepared_schedule_brief' ? briefQuery : query)),
    } as any)
    const metadata = {
      registerObjectRef: vi.fn().mockResolvedValue({ id: 'same-object-ref' }),
      enqueueObjectEnrichment: vi.fn().mockResolvedValue('job'),
    }
    ;(service as any).metadataService = metadata
    const invalidate = vi
      .spyOn(MemoryFirewallService.prototype, 'invalidateStaleCandidates')
      .mockResolvedValue(undefined as any)
    try {
      await service.registerCalendarEventById('tenant-1', 'event-1')
      await service.registerCalendarEventById('tenant-1', 'event-1')
      event.updated_at = new Date('2026-10-22T21:00:00Z')
      await service.registerCalendarEventById('tenant-1', 'event-1')
      const deterministic = metadata.enqueueObjectEnrichment.mock.calls
        .map(([input]) => input)
        .filter((input) => input.recipeKey === 'deterministic.object_ref_v1')
      expect(deterministic.map((input) => input.refreshKey)).toEqual([
        'calendar-brief:2026-10-22T20:00:00.000Z',
        'calendar-brief:2026-10-22T20:00:00.000Z',
        'calendar-brief:2026-10-22T21:00:00.000Z',
      ])
      expect(deterministic.every((input) => input.forceRefresh === true)).toBe(true)
      Object.assign(event, {
        start_time: null,
        start_date: null,
        updated_at: new Date('2026-10-22T22:00:00Z'),
      })
      await service.registerCalendarEventById('tenant-1', 'event-1')
      expect(metadata.enqueueObjectEnrichment.mock.calls.at(-2)?.[0]).toMatchObject({
        recipeKey: 'deterministic.object_ref_v1',
      })
      expect(metadata.enqueueObjectEnrichment.mock.calls.at(-2)?.[0].forceRefresh).toBeUndefined()
      const agentic = metadata.enqueueObjectEnrichment.mock.calls
        .map(([input]) => input)
        .filter((input) => input.recipeKey === 'agentic.deep_object_review_v1')
      expect(agentic).toHaveLength(4)
      expect(
        agentic.every((input) => input.forceRefresh === undefined && input.refreshKey === undefined)
      ).toBe(true)
      expect(briefQuery.where.mock.calls.slice(0, 3)).toEqual([
        ['tenant_id', '=', 'tenant-1'],
        ['user_id', '=', 'user-1'],
        ['calendar_event_id', '=', 'event-1'],
      ])
    } finally {
      invalidate.mockRestore()
    }
  })
})

describe('owner calendar context in preparation', () => {
  it('adds the current owner name and original-language context without changing provider source fields', () => {
    const description = 'Fortbildung, nur zur Info.\nOriginaltext beibehalten.'
    const row = { ...baseRow, calendar_name: 'Provider calendar',
      calendar_owner_settings: { display_name: 'Kurs (irrelevant)', description } }
    const before = structuredClone(row)
    const prepared = deriveCalendarPreparedSemantics({ row, attendees: [], context: emptyContext,
      now: new Date('2026-04-26T10:00:00.000Z') })
    const providerOnly = deriveCalendarPreparedSemantics({ row: { ...row, calendar_owner_settings: {} },
      attendees: [], context: emptyContext, now: new Date('2026-04-26T10:00:00.000Z') })
    expect(prepared.preparation_signals).toMatchObject({ calendar_name: 'Kurs (irrelevant)',
      calendar_context: 'Calendar description written by the owner: ' + description })
    expect(prepared.calendar_intent_type).toBe(providerOnly.calendar_intent_type)
    expect(prepared.availability_semantics).toBe(providerOnly.availability_semantics)
    expect(row).toEqual(before)
    expect(row.calendar_name).toBe('Provider calendar')
  })

  it.each([false, true])('refreshes stored owner context on read without writes or model preparation (cleared=%s)', async cleared => {
    const description = 'Aktuelle Beschreibung des Eigners.'
    const source = { ...baseRow, calendar_name: 'Provider calendar', updated_at: new Date('2026-10-01T00:00:00Z'),
      calendar_owner_settings: cleared ? {} : { display_name: 'Aktueller Kalender', description } }
    const stored = { calendar_event_id: baseRow.id, source_provider: baseRow.source_provider,
      source_account_id: baseRow.source_account_id, semantic_source: 'event', semantic_inherited: false,
      display_policy: 'show', prepared_at: new Date('2026-10-02T00:00:00Z'), expires_at: new Date('2099-01-01T00:00:00Z'),
      preparation_signals: { calendar_name: 'Veralteter Name', calendar_context: 'Calendar description written by the owner: Veraltet', has_agenda: true } }
    const before = structuredClone(stored)
    const query: any = { selectAll: vi.fn(() => query), where: vi.fn(() => query), execute: vi.fn(async () => [stored]) }
    const db = { selectFrom: vi.fn(() => query),
      insertInto: vi.fn(() => { throw new Error('Unexpected preparation write') }),
      updateTable: vi.fn(() => { throw new Error('Unexpected preparation write') }),
      deleteFrom: vi.fn(() => { throw new Error('Unexpected preparation write') }) }
    const service = new CalendarPreparedSemanticsService(db as never)
    const prepare = vi.spyOn(service, 'prepareRowsForTool').mockRejectedValue(new Error('Unexpected model preparation'))
    try {
      const result = await service.readPreparedRowsForTool({ tenantId: baseRow.tenant_id, userId: baseRow.user_id, rows: [source] })
      const signals = result.get(baseRow.id)!.preparation_signals
      expect(signals.calendar_name).toBe(cleared ? 'Provider calendar' : 'Aktueller Kalender')
      if (cleared) expect(signals).not.toHaveProperty('calendar_context')
      else expect(signals.calendar_context).toBe('Calendar description written by the owner: ' + description)
      expect(signals.has_agenda).toBe(true)
      expect(stored).toEqual(before)
      expect(prepare).not.toHaveBeenCalled()
      expect(db.insertInto).not.toHaveBeenCalled()
      expect(db.updateTable).not.toHaveBeenCalled()
      expect(db.deleteFrom).not.toHaveBeenCalled()
    } finally { prepare.mockRestore() }
  })
})
