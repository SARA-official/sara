/**
 * Calendar Service Unit Tests
 *
 * Tests for calendar business logic:
 * - CRUD operations
 * - Tenant isolation
 * - Event filtering
 * - Attendee management
 *
 * Created: 2025-02-10
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import pg from 'pg'
import { calendarService, CreateEventData } from '../CalendarService'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'

describe('CalendarService', () => {
  const adminPool = new pg.Pool({
    connectionString:
      process.env.SARA_TEST_ADMIN_DATABASE_URL ||
      process.env.SARA_MIGRATION_DATABASE_URL ||
      process.env.ADMIN_DATABASE_URL,
    max: 1,
  })

  // Test data
  let testTenantId: string
  let testUserId: string

  beforeAll(async () => {
    // Create test tenant and user
    testTenantId = crypto.randomUUID()
    await adminPool.query(
      `INSERT INTO public.tenant (id, name, created_at) VALUES ($1, $2, now())`,
      [testTenantId, `Test Tenant ${crypto.randomUUID()}`]
    )

    // Note: In real scenario, user would be created via auth system
    testUserId = crypto.randomUUID()
  })

  async function clearCalendarFixtures(removeTenant = false) {
    const client = await adminPool.connect()
    try {
      await client.query('BEGIN')
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [testTenantId])
      await client.query('DELETE FROM public.calendar_event WHERE tenant_id = $1', [testTenantId])
      if (removeTenant) {
        // Admission invalidation updates the epoch while the tenant still exists.
        await client.query('DELETE FROM public.integration_account WHERE tenant_id = $1', [testTenantId])
        await client.query('DELETE FROM public.object_ref WHERE tenant_id = $1', [testTenantId])
        await client.query('DELETE FROM public.tenant WHERE id = $1', [testTenantId])
      }
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  afterAll(async () => {
    try {
      await clearCalendarFixtures(true)
    } finally {
      await adminPool.end()
    }
  })

  // The runner invokes each hook and test in its own asynchronous context. Bind the
  // application actor to the callback that actually queries the restricted database.
  const asOwner = (action: () => Promise<void>) => () => runWithDatabaseTenantContext({
    tenantId: testTenantId, userId: testUserId, tenantRole: 'admin', isPlatformAdmin: false,
    login: { userId: testUserId, guest: null },
  }, action)

  beforeEach(() => clearCalendarFixtures())

  describe('API mapping', () => {
    it('keeps imported event calendar IDs in the calendar-list namespace', () => {
      const internalCalendarId = crypto.randomUUID()
      const providerCalendarId = 'AAMk-provider-calendar-id'
      const mapped = (calendarService as any).toApiEvent(
        {
          id: crypto.randomUUID(),
          tenant_id: testTenantId,
          user_id: testUserId,
          source_provider: 'microsoft',
          source_object_id: 'provider-event-id',
          title: 'Untitled',
          series_master_title: 'Board Review',
          description: null,
          start_time: new Date('2026-05-05T09:30:00Z'),
          end_time: new Date('2026-05-05T12:00:00Z'),
          start_date: null,
          end_date: null,
          is_all_day: false,
          location: null,
          conference: null,
          status: 'confirmed',
          visibility: 'default',
          recurrence_rule: null,
          recurrence_raw: null,
          raw: {
            ui: {
              calendar_id: providerCalendarId,
              state: 'busy',
            },
          },
          calendar_container_id: internalCalendarId,
          calendar_source_container_id: providerCalendarId,
          created_at: new Date('2026-05-04T00:00:00Z'),
          updated_at: new Date('2026-05-04T00:00:00Z'),
        },
        []
      )

      expect(mapped.calendar_id).toBe(internalCalendarId)
      expect(mapped.calendar_id).not.toBe(providerCalendarId)
      expect(mapped.title).toBe('Board Review')
    })
  })

  describe('create', () => {
    it('should create a new event', asOwner(async () => {
      const eventData: CreateEventData = {
        title: 'Test Event',
        description: 'Test description',
        start_time: new Date('2025-02-10T10:00:00Z'),
        end_time: new Date('2025-02-10T11:00:00Z'),
        all_day: false,
        location: 'Test Location',
        category: 'work',
      }

      const event = await calendarService.create(testTenantId, testUserId, eventData)

      expect(event).toBeDefined()
      expect(event.id).toBeDefined()
      expect(event.title).toBe('Test Event')
      expect(event.tenant_id).toBe(testTenantId)
      expect(event.user_id).toBe(testUserId)
      expect(event.provider_id).toBe('sara')
    }))

    it('should create an all-day event', asOwner(async () => {
      const eventData: CreateEventData = {
        title: 'All Day Event',
        start_time: new Date('2025-02-10T00:00:00Z'),
        end_time: new Date('2025-02-11T00:00:00Z'),
        all_day: true,
        category: 'personal',
      }

      const event = await calendarService.create(testTenantId, testUserId, eventData)

      expect(event.all_day).toBe(true)
      expect(event.category).toBe('personal')
    }))

    it('should create event with default values', asOwner(async () => {
      const eventData: CreateEventData = {
        title: 'Minimal Event',
        start_time: new Date('2025-02-10T10:00:00Z'),
        end_time: new Date('2025-02-10T11:00:00Z'),
      }

      const event = await calendarService.create(testTenantId, testUserId, eventData)

      expect(event.category).toBe('default')
      expect(event.state).toBe('busy')
      expect(event.visibility).toBe('default')

      const calendars = await calendarService.listCalendars(testTenantId, testUserId)
      const defaultCalendar = calendars.find((calendar) => calendar.is_default)
      expect(defaultCalendar).toBeDefined()
      expect(event.calendar_id).toBe(defaultCalendar!.id)
    }))
  })

  describe('getById', () => {
    it('should get event by ID', asOwner(async () => {
      // Create test event
      const eventData: CreateEventData = {
        title: 'Get By ID Test',
        start_time: new Date('2025-02-10T10:00:00Z'),
        end_time: new Date('2025-02-10T11:00:00Z'),
      }

      const created = await calendarService.create(testTenantId, testUserId, eventData)

      // Get event
      const event = await calendarService.getById(testTenantId, testUserId, created.id)

      expect(event.id).toBe(created.id)
      expect(event.title).toBe('Get By ID Test')
    }))

    it('should throw error for non-existent event', asOwner(async () => {
      await expect(
        calendarService.getById(testTenantId, testUserId, crypto.randomUUID())
      ).rejects.toThrow('Event not found')
    }))

    it('should enforce tenant isolation', asOwner(async () => {
      const otherTenantId = crypto.randomUUID()

      const eventData: CreateEventData = {
        title: 'Tenant Isolation Test',
        start_time: new Date('2025-02-10T10:00:00Z'),
        end_time: new Date('2025-02-10T11:00:00Z'),
      }

      const created = await calendarService.create(testTenantId, testUserId, eventData)

      // Try to access with different tenant
      await expect(calendarService.getById(otherTenantId, testUserId, created.id)).rejects.toThrow(
        'Event not found'
      )
    }))
  })

  describe('list', () => {
    beforeEach(asOwner(async () => {
      // Create multiple test events
      const events: CreateEventData[] = [
        {
          title: 'Event 1',
          start_time: new Date('2025-02-10T10:00:00Z'),
          end_time: new Date('2025-02-10T11:00:00Z'),
          category: 'work',
        },
        {
          title: 'Event 2',
          start_time: new Date('2025-02-10T12:00:00Z'),
          end_time: new Date('2025-02-10T13:00:00Z'),
          category: 'personal',
        },
        {
          title: 'Event 3',
          start_time: new Date('2025-02-10T14:00:00Z'),
          end_time: new Date('2025-02-10T15:00:00Z'),
          category: 'work',
        },
      ]

      for (const eventData of events) {
        await calendarService.create(testTenantId, testUserId, eventData)
      }
    }))

    it('should list all events in date range', asOwner(async () => {
      const events = await calendarService.list(testTenantId, testUserId, {
        start_date: new Date('2025-02-10T00:00:00Z'),
        end_date: new Date('2025-02-10T23:59:59Z'),
      })

      expect(events).toHaveLength(3)
    }))

    it('should filter by category', asOwner(async () => {
      const events = await calendarService.list(testTenantId, testUserId, {
        start_date: new Date('2025-02-10T00:00:00Z'),
        end_date: new Date('2025-02-10T23:59:59Z'),
        category: 'work',
      })

      expect(events).toHaveLength(2)
      expect(events.every((e) => e.category === 'work')).toBe(true)
    }))

    it('should filter by state', asOwner(async () => {
      // Create event with 'free' state
      await calendarService.create(testTenantId, testUserId, {
        title: 'Free Event',
        start_time: new Date('2025-02-10T16:00:00Z'),
        end_time: new Date('2025-02-10T17:00:00Z'),
        state: 'free',
      })

      const events = await calendarService.list(testTenantId, testUserId, {
        start_date: new Date('2025-02-10T00:00:00Z'),
        end_date: new Date('2025-02-10T23:59:59Z'),
        state: 'free',
      })

      expect(events).toHaveLength(1)
      expect(events[0].state).toBe('free')
    }))

    it('should search by title', asOwner(async () => {
      const events = await calendarService.list(testTenantId, testUserId, {
        start_date: new Date('2025-02-10T00:00:00Z'),
        end_date: new Date('2025-02-10T23:59:59Z'),
        search: 'Event 1',
      })

      expect(events).toHaveLength(1)
      expect(events[0].title).toBe('Event 1')
    }))

    it('should return events ordered by start time', asOwner(async () => {
      const events = await calendarService.list(testTenantId, testUserId, {
        start_date: new Date('2025-02-10T00:00:00Z'),
        end_date: new Date('2025-02-10T23:59:59Z'),
      })

      expect(events[0].title).toBe('Event 1')
      expect(events[1].title).toBe('Event 2')
      expect(events[2].title).toBe('Event 3')
    }))
  })

  describe('update', () => {
    it('should update event', asOwner(async () => {
      const created = await calendarService.create(testTenantId, testUserId, {
        title: 'Original Title',
        start_time: new Date('2025-02-10T10:00:00Z'),
        end_time: new Date('2025-02-10T11:00:00Z'),
      })

      const updated = await calendarService.update(testTenantId, testUserId, created.id, {
        title: 'Updated Title',
        location: 'Updated Location',
      })

      expect(updated.title).toBe('Updated Title')
      expect(updated.location).toBe('Updated Location')
    }))

    it('should update event times', asOwner(async () => {
      const created = await calendarService.create(testTenantId, testUserId, {
        title: 'Time Update Test',
        start_time: new Date('2025-02-10T10:00:00Z'),
        end_time: new Date('2025-02-10T11:00:00Z'),
      })

      const updated = await calendarService.update(testTenantId, testUserId, created.id, {
        start_time: new Date('2025-02-10T14:00:00Z'),
        end_time: new Date('2025-02-10T15:00:00Z'),
      })

      expect(updated.start_time).toEqual(new Date('2025-02-10T14:00:00Z'))
      expect(updated.end_time).toEqual(new Date('2025-02-10T15:00:00Z'))
    }))
  })

  describe('delete', () => {
    it('should delete event', asOwner(async () => {
      const created = await calendarService.create(testTenantId, testUserId, {
        title: 'To Be Deleted',
        start_time: new Date('2025-02-10T10:00:00Z'),
        end_time: new Date('2025-02-10T11:00:00Z'),
      })

      await calendarService.delete(testTenantId, testUserId, created.id)

      // Verify deleted
      await expect(calendarService.getById(testTenantId, testUserId, created.id)).rejects.toThrow(
        'Event not found'
      )
    }))
  })

  describe('attendees', () => {
    let eventId: string

    beforeEach(asOwner(async () => {
      const event = await calendarService.create(testTenantId, testUserId, {
        title: 'Event with Attendees',
        start_time: new Date('2025-02-10T10:00:00Z'),
        end_time: new Date('2025-02-10T11:00:00Z'),
      })
      eventId = event.id
    }))

    it('should add attendee to event', asOwner(async () => {
      const attendee = await calendarService.addAttendee(testTenantId, testUserId, eventId, {
        email: 'attendee@example.com',
        name: 'Test Attendee',
        response_status: 'needs_action',
      })

      expect(attendee.email).toBe('attendee@example.com')
      expect(attendee.name).toBe('Test Attendee')
      expect(attendee.response_status).toBe('needs_action')
    }))

    it('should get attendees for event', asOwner(async () => {
      await calendarService.addAttendee(testTenantId, testUserId, eventId, {
        email: 'attendee1@example.com',
      })

      await calendarService.addAttendee(testTenantId, testUserId, eventId, {
        email: 'attendee2@example.com',
      })

      const attendees = await calendarService.getAttendees(eventId)

      expect(attendees).toHaveLength(2)
    }))

    it('should update attendee response', asOwner(async () => {
      const attendee = await calendarService.addAttendee(testTenantId, testUserId, eventId, {
        email: 'attendee@example.com',
        response_status: 'needs_action',
      })

      const updated = await calendarService.updateAttendee(
        testTenantId,
        testUserId,
        eventId,
        attendee.id,
        { response_status: 'accepted' }
      )

      expect(updated.response_status).toBe('accepted')
    }))

    it('should remove attendee from event', asOwner(async () => {
      const attendee = await calendarService.addAttendee(testTenantId, testUserId, eventId, {
        email: 'attendee@example.com',
      })

      await calendarService.removeAttendee(testTenantId, testUserId, eventId, attendee.id)

      const attendees = await calendarService.getAttendees(eventId)
      expect(attendees).toHaveLength(0)
    }))
  })
})
