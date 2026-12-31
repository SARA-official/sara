import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  microsoftCalendarEventsPath,
  microsoftCalendarTransactionIdForIdempotencyKey,
  MicrosoftCalendarService,
} from '../MicrosoftCalendarService'

const harness = vi.hoisted(() => ({
  init: vi.fn(),
  api: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
  get: vi.fn(),
  header: vi.fn(),
  paths: [] as string[],
}))

vi.mock('@microsoft/microsoft-graph-client', async importOriginal => ({
  ...(await importOriginal<any>()),
  Client: { initWithMiddleware: harness.init },
}))

const person = vi.hoisted(() => ({ present: vi.fn(async () => true) }))
vi.mock('../GuestAccessService', () => ({ presentPersonMaySendMail: person.present }))

const graphEvent = (id = 'provider-event') => ({
  id,
  subject: 'Planning',
  start: { dateTime: '2026-10-03T09:00:00.000Z' },
  end: { dateTime: '2026-10-03T10:00:00.000Z' },
  isAllDay: false,
})

describe('Microsoft Calendar provider writes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    harness.paths.length = 0
    harness.init.mockReturnValue({ api: harness.api })
    harness.api.mockImplementation((path: string) => {
      harness.paths.push(path)
      const chain: any = { post: harness.post, patch: harness.patch, delete: harness.delete, get: harness.get,
        filter: () => chain, select: () => chain, orderby: () => chain }
      chain.header = (...args: any[]) => { harness.header(...args); return chain }
      return chain
    })
  })

  it('targets the connected account primary or selected calendar, never literal primary as user id', () => {
    expect(microsoftCalendarEventsPath({ userId: 'owner@example.test' })).toBe(
      '/users/owner%40example.test/calendar/events'
    )
    expect(
      microsoftCalendarEventsPath({ userId: 'owner@example.test', calendarId: 'AAMk-calendar' })
    ).toBe('/users/owner%40example.test/calendars/AAMk-calendar/events')
    expect(() => microsoftCalendarEventsPath({ userId: 'primary' })).toThrow(
      'connected Microsoft provider user id'
    )
  })

  it('refuses attendee creates before Graph can send invitation mail', async () => {
    await expect(new MicrosoftCalendarService().createEvent('token', {
      title: 'TEST invite', attendees: [{ email: 'test@example.test' } as any],
    }, { userId: 'owner-id' })).rejects.toThrow('CONFIRMATION_REQUIRED')
    expect(harness.post).not.toHaveBeenCalled()
    expect(harness.api).not.toHaveBeenCalled()
  })

  it('changes and deletes nothing that would mail participants unless the user does it himself', async () => {
    person.present.mockResolvedValue(false)
    const service = new MicrosoftCalendarService()
    const change = () => service.updateEvent('token', 'meeting', { title: 'TEST moved' }, { userId: 'owner-id' })
    const remove = () => service.deleteEvent('token', 'meeting', { userId: 'owner-id' })
    harness.get.mockResolvedValue({ isOrganizer: true, attendees: [{}] })
    await expect(change()).rejects.toThrow('CONFIRMATION_REQUIRED')
    await expect(remove()).rejects.toThrow('CONFIRMATION_REQUIRED')
    harness.get.mockRejectedValue(new Error('TEST offline'))
    await expect(remove()).rejects.toThrow('CONFIRMATION_REQUIRED')
    expect(harness.patch).not.toHaveBeenCalled()
    expect(harness.delete).not.toHaveBeenCalled()
    // An event of his own without participants, and an invitation he only received, mail nobody.
    harness.patch.mockResolvedValue(graphEvent())
    harness.get.mockResolvedValueOnce({ isOrganizer: true, attendees: [] }).mockResolvedValueOnce({ isOrganizer: false, attendees: [{}] })
    await change()
    await remove()
    expect(harness.delete).toHaveBeenCalledTimes(1)
    person.present.mockResolvedValue(true)
  })

  it('creates a TEST event without attendees with deterministic transaction identity', async () => {
    harness.post.mockResolvedValue(graphEvent())
    const key = 'server-session-run-step-owner-tool'
    await new MicrosoftCalendarService().createEvent('token', { title: 'TEST no invite' },
      { userId: 'owner-id' }, { idempotencyKey: key })
    expect(harness.post).toHaveBeenCalledWith(expect.objectContaining({ transactionId: microsoftCalendarTransactionIdForIdempotencyKey(key) }))
    expect(harness.post.mock.calls[0]![0]).not.toHaveProperty('attendees')
  })

  it('updates and deletes on the selected calendar and clears attendees when explicitly empty', async () => {
    const service = new MicrosoftCalendarService()
    harness.patch.mockResolvedValue(graphEvent())
    harness.delete.mockResolvedValue(undefined)
    const target = { userId: 'owner-id', calendarId: 'AAMk-calendar' }

    await service.updateEvent('tenant-token', 'provider-event', { attendees: [] }, target)
    await service.deleteEvent('tenant-token', 'provider-event', target)

    expect(harness.paths).toEqual([
      '/users/owner-id/calendars/AAMk-calendar/events/provider-event',
      '/users/owner-id/calendars/AAMk-calendar/events/provider-event',
    ])
    expect(harness.patch).toHaveBeenCalledWith({ attendees: [] })
    expect(harness.delete).toHaveBeenCalledTimes(1)
  })

  it('rejects an invalid Microsoft owner target before issuing a provider request', async () => {
    const service = new MicrosoftCalendarService()

    await expect(
      service.createEvent('tenant-token', { title: 'Planning' }, 'primary', {
        idempotencyKey: 'stable-step-key',
      })
    ).rejects.toThrow('connected Microsoft provider user id')
    expect(harness.init).not.toHaveBeenCalled()
    expect(harness.api).not.toHaveBeenCalled()
  })
  it('keeps legacy IDs before conversion and sends one combined preference on every converted calendar path', async () => {
    const service = new MicrosoftCalendarService()
    harness.post.mockResolvedValue(graphEvent())
    harness.patch.mockResolvedValue(graphEvent())
    harness.get.mockResolvedValueOnce({ value: [graphEvent()] }).mockResolvedValueOnce(graphEvent())
    const target = { userId: 'owner-id', calendarId: 'calendar-id', idType: 'restImmutableEntryId' as const }
    await service.createEvent('token', {}, target)
    await service.updateEvent('token', 'event-id', {}, target)
    await service.deleteEvent('token', 'event-id', target)
    await service.listEvents('token', new Date('2026-10-01'), new Date('2026-11-01'), 'owner-id', target.idType)
    await service.getEvent('token', 'event-id', 'owner-id', target.idType)
    expect(harness.header).toHaveBeenCalledTimes(5)
    expect(harness.header.mock.calls).toEqual(Array.from({ length: 5 }, () => ['Prefer', 'outlook.timezone="UTC", IdType="ImmutableId"']))
    harness.header.mockClear()
    await service.createEvent('token', {}, { userId: 'owner-id' })
    expect(harness.header).toHaveBeenCalledWith('Prefer', 'outlook.timezone="UTC"')
  })

})
