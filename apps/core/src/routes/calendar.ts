import { Readable } from 'node:stream'
import { isValidTimeZone } from '@sara/contracts'
import { randomUUID } from 'node:crypto'
import { getDatabase } from '../config/database'
import { OperationError } from '../utils/errors'
import { calendarOwnerSettingsUpdateSchema, updateCalendarOwnerSettings } from '../services/CalendarOwnerSettings'
/**
 * Calendar API Routes
 *
 * Endpoints for calendar event management:
 * - GET /api/calendar/events - List events
 * - GET /api/calendar/events/:id - Get event
 * - POST /api/calendar/events - Create event
 * - PUT /api/calendar/events/:id - Update event
 * - DELETE /api/calendar/events/:id - Delete event
 * - GET /api/calendar/events/:id/attendees - List attendees
 * - POST /api/calendar/events/:id/attendees - Add attendee
 * - PUT /api/calendar/events/:id/attendees/:id - Update attendee
 * - DELETE /api/calendar/events/:id/attendees/:id - Remove attendee
 *
 * Created: 2025-02-10
 */

import { FastifyInstance, FastifyRequest } from 'fastify'
import { AuthError, requireAuth } from '../middleware/auth'
import { withOccurrences } from '../services/calendarOccurrenceStore'
import { calendarService } from '../services/CalendarService'
import { calendarExportService } from '../services/CalendarExportService'
import { calendarSettingsService } from '../services/CalendarSettingsService'
import { calendarPreparedSemanticsService } from '../services/CalendarPreparedSemanticsService'
import { z } from 'zod'

// ============================================================
// Validation Schemas
// ============================================================

const EventCreateSchema = z.object({
  title: z.string().min(1, 'Title is required'),
  description: z.string().optional(),
  start_time: z.coerce.date(),
  end_time: z.coerce.date(),
  all_day: z.boolean().optional().default(false),
  location: z.string().optional(),
  category: z.string().optional(),
  color: z.string().optional(),
  bg_color: z.string().optional(),
  border_color: z.string().optional(),
  state: z.enum(['busy', 'free', 'tentative']).optional(),
  visibility: z.enum(['default', 'public', 'private']).optional(),
  calendar_id: z.string().optional(),
  contact_id: z.string().uuid().optional(),
  project_id: z.string().uuid().optional(),
  recurrence_rule: z.string().optional(),
})

const EventUpdateSchema = EventCreateSchema.partial()

const EventFiltersSchema = z.object({
  view: z.enum(['calendar', 'today']).optional(),
  summary_timezone: z.string().refine(isValidTimeZone).optional(),
  start_date: z.coerce.date().optional(),
  end_date: z.coerce.date().optional(),
  series_event_id: z.string().uuid().optional(),
  page_size: z.coerce.number().int().positive().safe().optional(),
  cursor: z.string().optional(),
  category: z.string().optional(),
  calendar_id: z.string().optional(),
  state: z.enum(['busy', 'free', 'tentative']).optional(),
  include_hidden: z.enum(['true','false']).transform(value => value === 'true').optional(),
  search: z.string().optional(),
}).refine(f => (f.page_size || (!f.cursor && !f.series_event_id)) &&
  ((f.start_date && f.end_date) || (f.series_event_id && !f.start_date && !f.end_date)))

const CalendarSettingsPatchSchema = z.object({
  default_view: z.enum(['month', 'week', 'day']).optional(),
  week_start_day: z.number().int().min(0).max(6).optional(),
  start_hour: z.number().int().min(0).max(23).optional(),
  end_hour: z.number().int().min(1).max(24).optional(),
  time_format: z.enum(['auto', '12h', '24h']).optional(),
  show_week_numbers: z.boolean().optional(),
})

const CalendarSemanticVocabularyCreateSchema = z.object({
  term: z.string().trim().min(1).max(120),
  normalized_meaning: z.string().trim().min(1).max(500),
  semantic_type: z.string().trim().min(1).max(120),
  applies_to: z.array(z.string().trim().min(1)).optional(),
  confidence: z.number().min(0).max(1).optional(),
})

const CalendarSemanticVocabularyPatchSchema = z.object({
  is_active: z.boolean().optional(),
  confidence: z.number().min(0).max(1).optional(),
})

const CalendarPreparedBackfillSchema = z.object({
  limit: z.number().int().min(1).max(500).optional(),
})

const CalendarPreparedRefreshSchema = z.object({
  scope: z
    .enum(['all_future', 'recurring_series', 'stale', 'subscription_noise'])
    .optional()
    .default('all_future'),
})

const AttendeeCreateSchema = z.object({
  contact_id: z.string().uuid().optional(),
  email: z.string().email('Valid email is required'),
  name: z.string().optional(),
  response_status: z.enum(['accepted', 'declined', 'tentative', 'needs_action']).optional(),
  is_organizer: z.boolean().optional().default(false),
  comment: z.string().optional(),
})

const AttendeeUpdateSchema = z.object({
  response_status: z.enum(['accepted', 'declined', 'tentative', 'needs_action']).optional(),
  comment: z.string().optional(),
})

function getCalendarRequestContext(request: FastifyRequest): {
  userId: string
  tenantId: string
} {
  const userId = request.user?.id
  if (!userId) {
    throw new AuthError('Unauthorized', 401)
  }

  const tenantId = request.tenantId
  if (!tenantId) {
    throw new AuthError('Active tenant is required', 400)
  }

  return { userId, tenantId }
}

// ============================================================
// Route Handler
// ============================================================

export async function calendarRoutes(fastify: FastifyInstance) {
  // ============================================================
  // Calendar Settings
  // ============================================================

  fastify.get(
    '/api/calendar/settings',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)

      const settings = await calendarSettingsService.getSettings(tenantId, userId)

      return reply.send(settings)
    }
  )

  fastify.patch(
    '/api/calendar/settings',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)
      const patch = CalendarSettingsPatchSchema.parse(request.body)

      if (
        patch.start_hour !== undefined &&
        patch.end_hour !== undefined &&
        patch.start_hour >= patch.end_hour
      ) {
        return reply.status(400).send({
          error: 'Validation Error',
          message: 'Visible start hour must be before visible end hour',
        })
      }

      const current = await calendarSettingsService.getSettings(tenantId, userId)
      const nextStartHour = patch.start_hour ?? current.start_hour
      const nextEndHour = patch.end_hour ?? current.end_hour
      if (nextStartHour >= nextEndHour) {
        return reply.status(400).send({
          error: 'Validation Error',
          message: 'Visible start hour must be before visible end hour',
        })
      }

      const settings = await calendarSettingsService.updateSettings(tenantId, userId, patch)

      return reply.send(settings)
    }
  )

  fastify.get(
    '/api/calendar/prepared-semantics/status',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)

      const status = await calendarPreparedSemanticsService.getStatus(tenantId, userId)

      return reply.send(status)
    }
  )

  fastify.get(
    '/api/calendar/prepared-semantics/triage-status',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)

      const status = await calendarPreparedSemanticsService.getTriageStatus(tenantId, userId)

      return reply.send(status)
    }
  )

  fastify.get(
    '/api/calendar/prepared-semantics/vocabulary',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)

      const vocabulary = await calendarPreparedSemanticsService.listVocabulary(tenantId, userId)

      return reply.send(vocabulary)
    }
  )

  fastify.post(
    '/api/calendar/prepared-semantics/vocabulary',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)
      const body = CalendarSemanticVocabularyCreateSchema.parse(request.body)

      const vocabulary = await calendarPreparedSemanticsService.createVocabulary(
        tenantId,
        userId,
        body
      )

      return reply.status(201).send(vocabulary)
    }
  )

  fastify.patch(
    '/api/calendar/prepared-semantics/vocabulary/:id',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)
      const { id } = request.params as { id: string }
      const body = CalendarSemanticVocabularyPatchSchema.parse(request.body)

      const vocabulary = await calendarPreparedSemanticsService.updateVocabulary(
        tenantId,
        userId,
        id,
        body
      )
      if (!vocabulary) {
        return reply.status(404).send({ error: 'Not Found', message: 'Vocabulary term not found' })
      }

      return reply.send(vocabulary)
    }
  )

  fastify.post(
    '/api/calendar/prepared-semantics/backfill',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)
      const body = CalendarPreparedBackfillSchema.parse(request.body ?? {})

      const result = await calendarPreparedSemanticsService.backfillUpcoming(
        tenantId,
        userId,
        body.limit ?? 200
      )

      return reply.send(result)
    }
  )

  fastify.post(
    '/api/calendar/prepared-semantics/refresh',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)
      const body = CalendarPreparedRefreshSchema.parse(request.body ?? {})

      const result = await calendarPreparedSemanticsService.refreshPreparedSemantics({
        tenantId,
        userId,
        scope: body.scope,
        requestedBy: 'manual',
      })

      return reply.send(result)
    }
  )

  // ============================================================
  // List Events
  // ============================================================

  fastify.get(
    '/api/calendar/calendars',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)

      const calendars = await calendarService.listCalendars(tenantId, userId)

      return reply.send(calendars)
    }
  )

  fastify.patch('/api/calendar/calendars/:id/settings', { preHandler: [requireAuth] }, async (request, reply) => {
    const scope = getCalendarRequestContext(request)
    try {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params)
      const body = calendarOwnerSettingsUpdateSchema.parse(request.body)
      return reply.send(await updateCalendarOwnerSettings(getDatabase(), scope, id, body, randomUUID()))
    } catch (error) {
      if (error instanceof z.ZodError)
        return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid calendar settings request' } })
      if (error instanceof OperationError)
        return reply.status(error.statusCode).send({ error: { code: error.code, message: error.message } })
      throw error
    }
  })

  // ============================================================
  // List Events
  // ============================================================

  fastify.get(
    '/api/calendar/events',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)

      // A paged series can use its complete admitted range. Missing bounds otherwise mean a
      // deterministic client error, not an unhandled Zod exception.
      const parsedFilters = EventFiltersSchema.safeParse(request.query)
      if (!parsedFilters.success) {
        return reply.status(400).send({
          error: {
            code: 'INVALID_CALENDAR_RANGE',
            message: 'start_date and end_date must be valid dates',
            details: parsedFilters.error.issues,
          },
        })
      }
      const {page_size, cursor, series_event_id, ...filters} = parsedFilters.data
      const inventory = !filters.start_date
      const range = filters.start_date && filters.end_date ? {start_date:filters.start_date,end_date:filters.end_date}
        : await calendarService.seriesBounds(tenantId,userId,series_event_id!)
      if (!range) return reply.send({events:[],next_cursor:null})
      if (!page_size) {
        const query = {...filters,...range}
        if (filters.view==='today' && filters.summary_timezone || !await calendarService.hasProjectedSeries(tenantId,userId))
          return reply.send(await calendarService.list(tenantId,userId,query))
        async function* array() {
          let started = false
          for await (const events of calendarService.eventPages(tenantId,userId,query)) {
            if (reply.raw.destroyed) return
            if (events.length) {
              yield (started ? ',' : '[') + JSON.stringify(events).slice(1,-1)
              started = true
            }
          }
          yield started ? ']' : '[]'
        }
        return reply.type('application/json; charset=utf-8').send(Readable.from(array(),{objectMode:false}))
      }

      const cursorSchema = z.object({at:z.string().datetime(),id:z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i)})
      let after: z.infer<typeof cursorSchema> | undefined
      if (cursor) {
        try { after = cursorSchema.parse(JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'))) }
        catch { return reply.status(400).send({error:{code:'INVALID_CALENDAR_CURSOR'}}) }
      }
      return reply.send(await calendarService.listPage(tenantId,userId,{...filters,...range},
        {size:page_size,after,seriesId:series_event_id,inventory}))
    }
  )

  // ============================================================
  // Get Event
  // ============================================================

  fastify.get(
    '/api/calendar/events/:id',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)
      const { id } = request.params as { id: string }

      const event = await calendarService.getById(tenantId, userId, id)
      const { projectPreparedSources } = await import('../services/chat/PreparedApproval')
      const approvals = (await projectPreparedSources(getDatabase(), { tenantId, userId }, { eventId:id })).get(id)
      return reply.send(approvals ? { ...event, approvals } : event)
    }
  )

  // ============================================================
  // Create Event
  // ============================================================

  fastify.post(
    '/api/calendar/events',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)

      // Parse and validate request body
      const data = EventCreateSchema.parse(request.body)

      // Validate date logic
      if (data.end_time <= data.start_time) {
        return reply.status(400).send({
          error: 'Validation Error',
          message: 'End time must be after start time',
        })
      }

      const event = await calendarService.create(tenantId, userId, data)

      return reply.status(201).send(event)
    }
  )

  // ============================================================
  // Update Event
  // ============================================================

  fastify.put(
    '/api/calendar/events/:id',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)
      const { id } = request.params as { id: string }

      // Parse and validate request body
      const changes = EventUpdateSchema.parse(request.body)

      // Validate date logic if both dates provided
      if (changes.start_time && changes.end_time && changes.end_time <= changes.start_time) {
        return reply.status(400).send({
          error: 'Validation Error',
          message: 'End time must be after start time',
        })
      }

      try {
        const event = await calendarService.update(tenantId, userId, id, changes)
        return reply.send(event)
      } catch (error: any) {
        if (error.message === 'Event not found') {
          return reply.status(404).send({
            error: 'Not Found',
            message: 'Event not found',
          })
        }
        throw error
      }
    }
  )

  // ============================================================
  // Delete Event
  // ============================================================

  fastify.delete(
    '/api/calendar/events/:id',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)
      const { id } = request.params as { id: string }

      try {
        await calendarService.delete(tenantId, userId, id)
        return reply.status(204).send()
      } catch (error: any) {
        if (error.message === 'Event not found') {
          return reply.status(404).send({
            error: 'Not Found',
            message: 'Event not found',
          })
        }
        throw error
      }
    }
  )

  // ============================================================
  // List Attendees
  // ============================================================

  fastify.get(
    '/api/calendar/events/:id/attendees',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)
      const { id } = request.params as { id: string }

      // Get event to verify access
      await calendarService.getById(tenantId, userId, id)

      const attendees = await calendarService.getAttendees(id)

      return reply.send(attendees)
    }
  )

  // ============================================================
  // Add Attendee
  // ============================================================

  fastify.post(
    '/api/calendar/events/:id/attendees',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)
      const { id } = request.params as { id: string }

      // Parse and validate request body
      const attendeeData = AttendeeCreateSchema.parse(request.body)

      try {
        const attendee = await calendarService.addAttendee(tenantId, userId, id, attendeeData)
        return reply.status(201).send(attendee)
      } catch (error: any) {
        if (error.message === 'Event not found') {
          return reply.status(404).send({
            error: 'Not Found',
            message: 'Event not found',
          })
        }
        throw error
      }
    }
  )

  // ============================================================
  // Update Attendee
  // ============================================================

  fastify.put(
    '/api/calendar/events/:eventId/attendees/:attendeeId',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)
      const { eventId, attendeeId } = request.params as { eventId: string; attendeeId: string }

      // Parse and validate request body
      const changes = AttendeeUpdateSchema.parse(request.body)

      try {
        const attendee = await calendarService.updateAttendee(
          tenantId,
          userId,
          eventId,
          attendeeId,
          changes
        )
        return reply.send(attendee)
      } catch (error: any) {
        if (error.message === 'Event not found' || error.message === 'Attendee not found') {
          return reply.status(404).send({
            error: 'Not Found',
            message: error.message,
          })
        }
        throw error
      }
    }
  )

  // ============================================================
  // Remove Attendee
  // ============================================================

  fastify.delete(
    '/api/calendar/events/:eventId/attendees/:attendeeId',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)
      const { eventId, attendeeId } = request.params as { eventId: string; attendeeId: string }

      try {
        await calendarService.removeAttendee(tenantId, userId, eventId, attendeeId)
        return reply.status(204).send()
      } catch (error: any) {
        if (error.message === 'Event not found') {
          return reply.status(404).send({
            error: 'Not Found',
            message: 'Event not found',
          })
        }
        throw error
      }
    }
  )

  // ============================================================
  // Health Check
  // ============================================================

  fastify.get('/api/calendar/health', async (request, reply) => {
    return reply.send({
      status: 'ok',
      timestamp: new Date().toISOString(),
    })
  })

  // ============================================================
  // Export Endpoints
  // ============================================================

  /**
   * GET /api/calendar/export
   *
   * Export calendar events in various formats
   */
  fastify.get(
    '/api/calendar/export',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'Export calendar events',
        description: 'Export calendar events to ICS, JSON, or CSV format',
        tags: ['Calendar'],
        querystring: {
          type: 'object',
          properties: {
            format: {
              type: 'string',
              enum: ['ics', 'json', 'csv'],
              default: 'ics',
            },
            series_event_id: { type: 'string', format: 'uuid' },
            start_date: { type: 'string', format: 'date-time' },
            end_date: { type: 'string', format: 'date-time' },
          },
        },
      },
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)
      try {
        const { format = 'ics', start_date, end_date, series_event_id } = request.query as any
        if (series_event_id) {
          if (format !== 'ics' || start_date || end_date) return reply.status(400).send({ error: 'ICS_SCOPE_CONFLICT' })
          const content = await calendarService.exportImportedSeries(tenantId, userId, series_event_id)
          reply.header('Cache-Control','no-store').header('Content-Type','text/calendar; charset=utf-8')
            .header('Content-Disposition', 'attachment; filename="calendar-series.ics"')
          return reply.send(content)
        }

        // Get events for export range (default: -6 months to +12 months).
        const now = new Date()
        const defaultStart = new Date(now)
        defaultStart.setMonth(defaultStart.getMonth() - 6)
        const defaultEnd = new Date(now)
        defaultEnd.setMonth(defaultEnd.getMonth() + 12)

        const events = await calendarService.list(tenantId, userId, {
          export_ics: format === 'ics',
          export_compact: true,
          start_date: start_date ? new Date(start_date) : defaultStart,
          end_date: end_date ? new Date(end_date) : defaultEnd,
        } as any)

        const mime = format==='ics' ? 'text/calendar' : format==='json' ? 'application/json' :
          format==='csv' ? 'text/csv' : null
        if (!mime) return reply.status(400).send({ error: 'Invalid format' })
        const filename = calendarExportService.generateFilename(format)
        reply.header('Content-Type', mime+'; charset=utf-8')
        reply.header('Content-Disposition', `attachment; filename="${filename}"`)
        return reply.send(Readable.from(calendarExportService.streamRange(events,format),{objectMode:false}))
      } catch (error) {
        if (error instanceof OperationError) return reply.status(error.statusCode).send({ error: error.code })
        fastify.log.error({ code: 'CALENDAR_EXPORT_FAILED' }, 'Failed to export calendar')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to export calendar',
        })
      }
    }
  )

  /**
   * POST /api/calendar/import
   *
   * Import calendar events from ICS file
   */
  fastify.post(
    '/api/calendar/import',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { userId, tenantId } = getCalendarRequestContext(request)
      try {
        // Parse multipart form data
        const data = await (request as any).file()
        if (!data) {
          return reply.status(400).send({ error: 'No file uploaded' })
        }

        const allowedTypes = new Set(['text/calendar', 'application/ics', 'text/plain'])
        const filename = (data.filename || '').toLowerCase()
        const hasIcsExtension = filename.endsWith('.ics')
        if (!allowedTypes.has(data.mimetype) && !hasIcsExtension) {
          return reply.status(400).send({ error: 'Invalid file type. Please upload an ICS file.' })
        }

        // Read file content
        const buffer = await data.toBuffer()
        const icsContent = buffer.toString('utf-8')

        const parsedEvents = calendarExportService.parseICal(icsContent)
        const results = {
          total: parsedEvents.length, imported: 0, unchanged: 0, retained: 0, removed: 0, failed: 0,
          errors: [] as string[], projected_through: [] as string[],
        }
        const controller = new AbortController()
        const abort = () => controller.abort()
        reply.raw.once('close', abort)
        if (reply.raw.destroyed) abort()
        try {
          await withOccurrences(async store => {
            for (const event of parsedEvents) {
              controller.signal.throwIfAborted()
              try {
                const result = await calendarService.importICal(tenantId, userId, event, store)
                if (result.changed || result.removed) results.imported++
                else results.unchanged++
                results.retained += result.retained
                results.removed += result.removed
                results.projected_through.push(result.through)
              } catch (error) {
                controller.signal.throwIfAborted()
                results.failed++
                results.errors.push(error instanceof Error && /^(ICS|CALDAV)_[A-Z_]+$/.test(error.message)
                  ? error.message : 'ICS_IMPORT_FAILED')
              }
            }
          }, controller.signal)
        } finally {
          reply.raw.off('close', abort)
        }
        return reply.send({ success: results.failed === 0, results })
      } catch {
        return reply.status(400).send({ error: 'ICS_INVALID_FILE' })
      }
    }
  )
}
