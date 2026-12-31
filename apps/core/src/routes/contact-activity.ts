import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { ContactCalendarReader } from '../services/contacts/activity/calendar-reader'
import { ContactClosedTasksReader } from '../services/contacts/activity/closed-tasks-reader'
import { ContactLinkedNotesReader } from '../services/contacts/activity/linked-notes-reader'
import { ContactLinkedRecordsReader } from '../services/contacts/activity/linked-records-reader'
import { ActivityCursorError } from '../services/contacts/activity/page'
import { ContactTimelineReader } from '../services/contacts/activity/timeline-reader'
import { ContactScopeError } from '../services/contacts/read/scope/AuthorizedContactScope'
import { ContactEmailDocumentsReader } from '../services/contacts/relations/ContactDocumentsReadService'

const paramsSchema = z.strictObject({ id: z.string().uuid() })
const page = {
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().min(1).max(512).optional(),
}
const pageSchema = z.strictObject(page)
const calendarSchema = z.strictObject({
  ...page,
  when: z.enum(['upcoming', 'past']).default('upcoming'),
  time_zone: z.string().min(1).max(64).optional(),
})
const emailDocumentsSchema = z.strictObject({
  ...page,
  inline: z.enum(['exclude', 'include']).default('exclude'),
})

export interface ContactActivityReaders {
  calendar?: Pick<ContactCalendarReader, 'read'>
  timeline?: Pick<ContactTimelineReader, 'read'>
  notes?: Pick<ContactLinkedNotesReader, 'read'>
  records?: Pick<ContactLinkedRecordsReader, 'read'>
  closedTasks?: Pick<ContactClosedTasksReader, 'read'>
  emailDocuments?: Pick<ContactEmailDocumentsReader, 'read'>
}

/**
 * The contact's activity and records beside the identity read: meetings, the typed timeline,
 * linked notes, linked records, closed tasks and documents from e-mail. GET only; each list is
 * paged with a cursor and carries its exact count and coverage (see `contacts/activity.ts`).
 */
export async function contactActivityRoutes(
  server: FastifyInstance,
  readers: ContactActivityReaders = {}
): Promise<void> {
  const calendar = readers.calendar ?? new ContactCalendarReader()
  const timeline = readers.timeline ?? new ContactTimelineReader()
  const notes = readers.notes ?? new ContactLinkedNotesReader()
  const records = readers.records ?? new ContactLinkedRecordsReader()
  const closedTasks = readers.closedTasks ?? new ContactClosedTasksReader()
  const emailDocuments = readers.emailDocuments ?? new ContactEmailDocumentsReader()

  function route<Q extends z.ZodType>(
    path: string,
    query: Q,
    read: (request: FastifyRequest, id: string, input: z.output<Q>) => Promise<unknown>
  ) {
    server.get(path, { preHandler: [requireAuth] }, async (request, reply: FastifyReply) => {
      const params = paramsSchema.safeParse(request.params)
      const parsed = query.safeParse(request.query)
      if (!params.success || !parsed.success)
        return reply.code(400).send({ error: 'invalid_query' })
      if (!request.tenantId || !request.user?.id)
        return reply.code(401).send({ error: 'unauthorized' })
      try {
        return await read(request, params.data.id, parsed.data)
      } catch (error) {
        if (error instanceof ContactScopeError)
          return reply
            .code(error.code === 'not_found' ? 404 : error.code === 'unauthorized' ? 401 : 403)
            .send({ error: error.code })
        if (error instanceof ActivityCursorError)
          return reply.code(400).send({ error: 'invalid_cursor' })
        request.log.error({ error, path }, 'Contact activity read failed')
        return reply.code(500).send({ error: 'activity_unavailable' })
      }
    })
  }

  route('/:id/calendar', calendarSchema, (request, id, input) =>
    calendar.read(request, id, {
      when: input.when,
      limit: input.limit,
      cursor: input.cursor,
      timeZone: input.time_zone,
    })
  )
  route('/:id/timeline', pageSchema, (request, id, input) => timeline.read(request, id, input))
  route('/:id/linked-notes', pageSchema, (request, id, input) => notes.read(request, id, input))
  route('/:id/linked-records', pageSchema, (request, id, input) => records.read(request, id, input))
  route('/:id/closed-tasks', pageSchema, (request, id, input) =>
    closedTasks.read(request, id, input)
  )
  route('/:id/email-documents', emailDocumentsSchema, (request, id, input) =>
    emailDocuments.read(request, id, input)
  )
}
