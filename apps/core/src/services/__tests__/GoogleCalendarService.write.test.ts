import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  GoogleCalendarService,
  googleCalendarEventIdForIdempotencyKey,
  googleCalendarIdempotencyMarker,
} from '../GoogleCalendarService'

const harness = vi.hoisted(() => ({
  calendarFactory: vi.fn(),
  events: {
    insert: vi.fn(),
    get: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
  setCredentials: vi.fn(),
}))

vi.mock('googleapis', () => ({
  google: { calendar: harness.calendarFactory },
}))

vi.mock('google-auth-library', () => ({
  OAuth2Client: class {
    setCredentials = harness.setCredentials
  },
}))

const eventResponse = (id: string, privateMarker?: string) => ({
  id,
  summary: 'Planning',
  start: { dateTime: '2026-10-03T09:00:00.000Z' },
  end: { dateTime: '2026-10-03T10:00:00.000Z' },
  ...(privateMarker
    ? { extendedProperties: { private: { sara_idempotency_marker: privateMarker } } }
    : {}),
})

describe('Google Calendar provider writes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    harness.calendarFactory.mockReturnValue({ events: harness.events })
  })

  it('uses a deterministic provider event id and maps exact attendee addresses for creates', async () => {
    const service = new GoogleCalendarService()
    const key = 'server-session-run-step-owner-tool'
    const eventId = googleCalendarEventIdForIdempotencyKey(key)
    harness.events.insert.mockResolvedValue({ data: eventResponse(eventId) })

    await service.createEvent(
      'tenant-token',
      {
        title: 'Planning',
        start_time: new Date('2026-10-03T09:00:00.000Z'),
        end_time: new Date('2026-10-03T10:00:00.000Z'),
        all_day: false,
        attendees: [
          {
            email: 'Exact+tag@example.test',
            name: 'Invitee',
            is_required: false,
            response_status: 'needs_action',
            is_organizer: false,
          },
        ],
      },
      'primary',
      { idempotencyKey: key }
    )

    expect(harness.setCredentials).toHaveBeenCalledWith({ access_token: 'tenant-token' })
    expect(harness.events.insert).toHaveBeenCalledWith({
      calendarId: 'primary',
      sendUpdates: 'none',
      conferenceDataVersion: 1,
      requestBody: expect.objectContaining({
        id: eventId,
        extendedProperties: {
          private: { sara_idempotency_marker: googleCalendarIdempotencyMarker(key) },
        },
        attendees: [
          {
            email: 'Exact+tag@example.test',
            displayName: 'Invitee',
            responseStatus: 'needsAction',
            optional: true,
            comment: undefined,
          },
        ],
      }),
    })
    expect(eventId).toMatch(/^[0-9a-f]{64}$/)
  })

  it('reads back the matching provider event after a same-step duplicate-id conflict', async () => {
    const service = new GoogleCalendarService()
    const key = 'retry-same-server-step'
    const eventId = googleCalendarEventIdForIdempotencyKey(key)
    const marker = googleCalendarIdempotencyMarker(key)
    harness.events.insert.mockRejectedValue({ response: { status: 409 } })
    harness.events.get.mockResolvedValue({ data: eventResponse(eventId, marker) })

    const result = await service.createEvent(
      'tenant-token',
      {
        title: 'Planning',
        start_time: new Date('2026-10-03T09:00:00.000Z'),
        end_time: new Date('2026-10-03T10:00:00.000Z'),
        all_day: false,
      },
      'calendar-provider-id',
      { idempotencyKey: key }
    )

    expect(result.provider_event_id).toBe(eventId)
    expect(harness.events.get).toHaveBeenCalledWith({ calendarId: 'calendar-provider-id', eventId })
  })

  it('checks the live Google audience and pins personal updates to that exact version', async () => {
    const service = new GoogleCalendarService()
    const event = { id: 'one', etag: 'version', organizer: { self: true } }
    for (const [extra, guests] of [
      [{}, false], [{ attendees: [{ self: true }] }, false],
      [{ attendees: [{ self: true }, { email: 'guest@example.invalid' }] }, true],
      [{ attendees: [{ self: true, additionalGuests: 1 }] }, true],
      [{ organizer: { email: 'host@example.invalid' }, attendees: [{ self: true, email: 'me@example.invalid' }] }, true],
    ] as const) {
      harness.events.get.mockResolvedValueOnce({ data: { ...event, ...extra } })
      expect(await service.directWriteAudience('offline', 'calendar', 'one')).toEqual({ etag: 'version', guests })
    }
    harness.events.get.mockResolvedValueOnce({ data: { ...event, attendeesOmitted: true } })
    await expect(service.directWriteAudience('offline', 'calendar', 'one')).rejects.toThrow('could not be verified')
    expect(harness.events.patch).not.toHaveBeenCalled()
    harness.events.patch.mockResolvedValueOnce({ data: eventResponse('one') })
    await service.updateEvent('offline', 'one', { title: 'Meeting' }, 'calendar', 'version')
    expect(harness.events.patch).toHaveBeenCalledWith(
      { calendarId: 'calendar', eventId: 'one', sendUpdates: 'none', requestBody: { summary: 'Meeting' } },
      { headers: { 'If-Match': 'version' }, retry: false })
  })

  it('suppresses notifications explicitly on delete', async () => {
    harness.events.delete.mockResolvedValue({})
    await new GoogleCalendarService().deleteEvent('token', 'event-1', 'calendar-1')
    expect(harness.events.delete).toHaveBeenCalledWith({ calendarId: 'calendar-1', eventId: 'event-1', sendUpdates: 'none' })
  })

  it('patches supplied attendees including an explicit empty list', async () => {
    const service = new GoogleCalendarService()
    harness.events.patch.mockResolvedValue({ data: eventResponse('provider-event') })

    await service.updateEvent('tenant-token', 'provider-event', { attendees: [] }, 'calendar-1')

    expect(harness.events.patch).toHaveBeenCalledWith({
      calendarId: 'calendar-1',
      sendUpdates: 'none',
      eventId: 'provider-event',
      requestBody: { attendees: [] },
    })
  })
})

describe('Google reminder evidence', () => {
  it.each([
    [undefined, 'calendar_defaults', null],
    [[], 'calendar_defaults', []],
    [[{ method: 'email', minutes: 30 }], 'calendar_defaults', [{ method: 'email', minutes: 30 }]],
  ] as const)('reports inherited reminders from the same calendar (%j)', async (defaults, mode, effective) => {
    const get = vi.fn(async () => ({ data: { id: 'target', defaultReminders: defaults } }))
    const insert = vi.fn(async (_input: unknown) => ({ data: { ...eventResponse('created'), reminders: { useDefault: true } } }))
    harness.calendarFactory.mockReturnValue({ events: { insert }, calendarList: { get } })
    const result = await new GoogleCalendarService().createEvent('fixture', { title: 'Planning' }, 'target')
    expect(result.reminder_policy).toEqual({ mode, effective })
    expect(get).toHaveBeenCalledWith(expect.objectContaining({ calendarId: 'target' }))
    expect(insert.mock.calls[0]![0]).toMatchObject({ sendUpdates: 'none', requestBody: { summary: 'Planning' } })
    expect(insert.mock.calls[0]![0]).not.toHaveProperty('requestBody.reminders')
  })

  it('distinguishes explicit overrides, explicit disablement and missing evidence without a defaults lookup', async () => {
    const overrides = [{ method: 'popup', minutes: 0 }, { method: 'email', minutes: 10 }]
    const get = vi.fn()
    const event = vi.fn().mockResolvedValueOnce({ data: { ...eventResponse('a'), reminders: { useDefault: false, overrides } } })
      .mockResolvedValueOnce({ data: { ...eventResponse('b'), reminders: { useDefault: false } } })
      .mockResolvedValueOnce({ data: eventResponse('c') })
    harness.calendarFactory.mockReturnValue({ events: { get: event }, calendarList: { get } })
    const service = new GoogleCalendarService()
    expect((await service.getEvent('fixture','a')).reminder_policy).toEqual({ mode: 'overrides', effective: overrides })
    expect((await service.getEvent('fixture','b')).reminder_policy).toEqual({ mode: 'disabled', effective: [] })
    expect((await service.getEvent('fixture','c')).reminder_policy).toEqual({ mode: 'unknown', effective: null })
    expect(get).not.toHaveBeenCalled()
  })
})

it('recovers a conflict only on the initiating client, exact provider identity and idempotency marker', async () => {
  const key = 'concurrent-requests'
  const id = googleCalendarEventIdForIdempotencyKey(key)
  const marker = googleCalendarIdempotencyMarker(key)
  let reject!: (error: unknown) => void
  const get = vi.fn().mockResolvedValueOnce({ data: eventResponse(id, marker) })
    .mockResolvedValueOnce({ data: eventResponse('other', marker) })
    .mockResolvedValueOnce({ data: eventResponse(id, 'other') })
  const insert = vi.fn().mockImplementationOnce(() => new Promise((_, no) => { reject = no }))
    .mockRejectedValue({ response: { status: 409 } })
  const other = vi.fn().mockResolvedValue({ data: eventResponse('other') })
  harness.calendarFactory.mockReturnValueOnce({ events: { insert, get } })
    .mockReturnValueOnce({ events: { get: other } }).mockReturnValue({ events: { insert, get } })
  const service = new GoogleCalendarService()
  const create = () => service.createEvent('first', { title: 'Planning' }, 'primary', { idempotencyKey: key })
  const pending = create()
  await service.getEvent('second', 'other', 'primary')
  reject({ response: { status: 409 } })
  await expect(pending).resolves.toMatchObject({ provider_event_id: id })
  await expect(create()).rejects.toThrow('already owned')
  await expect(create()).rejects.toThrow('already owned')
  expect(other).toHaveBeenCalledTimes(1)
  expect(get).toHaveBeenCalledTimes(3)
})
