import { createHash } from 'node:crypto'
import {
  ContactsV2CommunicationMetricsQuerySchema,
  ContactsV2CommunicationQuerySchema,
  ContactsV2IdSchema,
} from '@sara/contracts'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { env } from '../config/env'
import { getDatabase } from '../config/database'
import { requireAuth } from '../middleware/auth'
import { ContactCommunicationReadService } from '../services/contacts/communication/ContactCommunicationReadService'
import {
  mapCommunicationMetricsResponse,
  mapCommunicationResponse,
} from '../services/contacts/communication/mapCommunicationResponse'
import { CommunicationQueryError } from '../services/contacts/read/query/communicationQuery'
import { ContactScopeError } from '../services/contacts/read/scope/AuthorizedContactScope'

const paramsSchema = z.strictObject({ id: ContactsV2IdSchema })
type CommunicationReader = Pick<ContactCommunicationReadService, 'read' | 'metrics'>

function cursorSecret(): Buffer {
  const material =
    process.env.CONTACTS_CURSOR_SECRET ||
    env.JWT_SECRET ||
    env.SUPABASE_JWT_SECRET ||
    env.SUPABASE_SERVICE_ROLE_KEY
  if (!material) throw new Error('Communication cursor signing secret is required')
  return createHash('sha256').update(material).digest()
}

/** Convert a local calendar-day boundary to its UTC instant, including DST transitions. */
function dayStart(date: string, timeZone: string): string {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const target = Date.parse(`${date}T00:00:00.000Z`)
  let instant = target
  for (let attempt = 0; attempt < 4; attempt++) {
    const parts = Object.fromEntries(
      formatter
        .formatToParts(instant)
        .filter((part) => part.type !== 'literal')
        .map((part) => [part.type, Number(part.value)])
    )
    const local = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second
    )
    const difference = target - local
    if (difference === 0) return new Date(instant).toISOString()
    instant += difference
  }
  throw new RangeError('Local date has no midnight in this time zone')
}

function nextDay(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10)
}

function arrays(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const query = raw as Record<string, unknown>
  const array = (value: unknown) =>
    value === undefined ? undefined : Array.isArray(value) ? value : [value]
  return { ...query, account_ids: array(query.account_ids), address_ids: array(query.address_ids) }
}

function queryInput(raw: unknown) {
  const query = arrays(raw)
  return query ? ContactsV2CommunicationQuerySchema.safeParse(query) : null
}

/**
 * Local calendar dates with their IANA zone become the half-open UTC window `[from, to)`; Core,
 * not the browser, decides the day boundaries. `null` means the dates are invalid.
 */
function utcWindow(query: {
  from_date?: string
  to_date?: string
  time_zone?: string
}): { from?: string; to?: string } | null {
  if ((query.from_date || query.to_date) && !query.time_zone) return null
  if (query.from_date && query.to_date && query.from_date > query.to_date) return null
  try {
    if (!query.time_zone) return {}
    return {
      from: query.from_date ? dayStart(query.from_date, query.time_zone) : undefined,
      to: query.to_date ? dayStart(nextDay(query.to_date), query.time_zone) : undefined,
    }
  } catch (error) {
    if (error instanceof RangeError) return null
    throw error
  }
}

export interface ContactCommunicationRoutesOptions {
  readonly service?: CommunicationReader
}

export interface CompanyCommunicationRoutesOptions {
  readonly service?: Pick<ContactCommunicationReadService, 'readCompanyMessages'>
}

/** Mounted once at /api/companies; the reader derives tenant and mailbox authority from Core auth. */
export async function companyCommunicationRoutes(
  server: FastifyInstance,
  options: CompanyCommunicationRoutesOptions = {}
): Promise<void> {
  server.get('/:id/communication', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params)
    const parsed = queryInput(request.query)
    if (
      !params.success ||
      !parsed?.success ||
      parsed.data.section !== 'messages' ||
      parsed.data.address_ids !== undefined
    ) {
      return reply.code(400).send({ error: 'invalid_query' })
    }
    if (!request.tenantId || !request.user?.id) {
      return reply.code(401).send({ error: 'unauthorized' })
    }
    const window = utcWindow(parsed.data)
    if (!window) return reply.code(400).send({ error: 'invalid_query' })
    try {
      const service =
        options.service ?? new ContactCommunicationReadService(getDatabase(), cursorSecret())
      const result = await service.readCompanyMessages(request, params.data.id, {
        section: 'messages',
        limit: parsed.data.limit,
        cursor: parsed.data.cursor,
        direction: parsed.data.direction,
        accountIds: parsed.data.account_ids,
        from: window.from,
        to: window.to,
      })
      return mapCommunicationResponse(result, request.id)
    } catch (error) {
      if (error instanceof ContactScopeError) {
        return reply
          .code(error.code === 'not_found' ? 404 : error.code === 'unauthorized' ? 401 : 403)
          .send({ error: error.code })
      }
      if (error instanceof CommunicationQueryError) {
        return reply.code(error.code === 'stale_cursor' ? 409 : 400).send({ error: error.code })
      }
      request.log.error({ error }, 'Company communication read failed')
      return reply.code(500).send({ error: 'communication_unavailable' })
    }
  })
}

/** Mounted once at /api/contacts; the read service derives tenant and actor from Core auth. */
export async function contactCommunicationRoutes(
  server: FastifyInstance,
  options: ContactCommunicationRoutesOptions = {}
): Promise<void> {
  server.get('/:id/communication', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params)
    const parsed = queryInput(request.query)
    if (!params.success || !parsed?.success) return reply.code(400).send({ error: 'invalid_query' })
    if (!request.tenantId || !request.user?.id)
      return reply.code(401).send({ error: 'unauthorized' })
    const query = parsed.data
    const window = utcWindow(query)
    if (!window) return reply.code(400).send({ error: 'invalid_query' })
    const { from, to } = window
    try {
      const service =
        options.service ?? new ContactCommunicationReadService(getDatabase(), cursorSecret())
      const result = await service.read(request, params.data.id, {
        section: query.section,
        limit: query.limit,
        cursor: query.cursor,
        direction: query.direction,
        accountIds: query.account_ids,
        addressIds: query.address_ids,
        from,
        to,
      })
      return mapCommunicationResponse(result, request.id)
    } catch (error) {
      if (error instanceof ContactScopeError)
        return reply
          .code(error.code === 'not_found' ? 404 : error.code === 'unauthorized' ? 401 : 403)
          .send({ error: error.code })
      if (error instanceof CommunicationQueryError)
        return reply.code(error.code === 'stale_cursor' ? 409 : 400).send({ error: error.code })
      request.log.error({ error }, 'Contact communication read failed')
      return reply.code(500).send({ error: 'communication_unavailable' })
    }
  })

  // The traffic card's figures (direct mail each way, its split, reply latency) under exactly
  // the collections' filters.
  server.get(
    '/:id/communication/metrics',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const params = paramsSchema.safeParse(request.params)
      const input = arrays(request.query)
      const parsed = input ? ContactsV2CommunicationMetricsQuerySchema.safeParse(input) : null
      if (!params.success || !parsed?.success)
        return reply.code(400).send({ error: 'invalid_query' })
      if (!request.tenantId || !request.user?.id)
        return reply.code(401).send({ error: 'unauthorized' })
      const window = utcWindow(parsed.data)
      if (!window) return reply.code(400).send({ error: 'invalid_query' })
      try {
        const service =
          options.service ?? new ContactCommunicationReadService(getDatabase(), cursorSecret())
        const result = await service.metrics(request, params.data.id, {
          accountIds: parsed.data.account_ids,
          addressIds: parsed.data.address_ids,
          from: window.from,
          to: window.to,
        })
        return mapCommunicationMetricsResponse(result, request.id)
      } catch (error) {
        if (error instanceof ContactScopeError)
          return reply
            .code(error.code === 'not_found' ? 404 : error.code === 'unauthorized' ? 401 : 403)
            .send({ error: error.code })
        if (error instanceof CommunicationQueryError)
          return reply.code(400).send({ error: error.code })
        request.log.error({ error }, 'Contact communication metrics read failed')
        return reply.code(500).send({ error: 'communication_metrics_unavailable' })
      }
    }
  )
}
