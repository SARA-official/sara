import { createHash, randomUUID } from 'node:crypto'
import {
  ACTIVITY_ACTOR_TYPES,
  ACTIVITY_CLIENTS,
  ACTIVITY_DESTINATION_CLOSE_REASONS,
  ACTIVITY_DESTINATION_TYPES,
  ACTIVITY_RESULTS,
  activityDestinationEventType,
  isActivityDestinationType,
  type ActivityActorType,
  type ActivityClient,
  type ActivityDestinationLifecycleAction,
  type ActivityDestinationType,
  type ActivityResult,
} from '@sara/contracts'
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely'
import { z } from 'zod'
import { getDatabase, type Database } from '../config/database'
import { ActivityEngagementProjectionService } from './ActivityEngagementProjectionService'

type DbExecutor = Kysely<Database> | Transaction<Database>

export const activityActorTypes = ACTIVITY_ACTOR_TYPES
export const activityClients = ACTIVITY_CLIENTS
export const activityResults = ACTIVITY_RESULTS
export type { ActivityActorType, ActivityClient, ActivityResult } from '@sara/contracts'

const uuidSchema = z.string().uuid()

const activityContextSchema = z
  .object({
    route: z.string().trim().min(1).max(2048).optional().nullable(),
    surface: z.string().trim().min(1).max(120).optional().nullable(),
    entry_point: z.string().trim().min(1).max(120).optional().nullable(),
    referrer_surface: z.string().trim().min(1).max(120).optional().nullable(),
  })
  .optional()
  .default({})

const activityObjectSchema = z
  .object({
    object_type: z.string().trim().min(1).max(80).optional().nullable(),
    object_id: uuidSchema.optional().nullable(),
    object_title: z.string().trim().min(1).max(280).optional().nullable(),
    parent_object_type: z.string().trim().min(1).max(80).optional().nullable(),
    parent_object_id: uuidSchema.optional().nullable(),
  })
  .optional()
  .default({})

const activitySessionSchema = z
  .object({
    session_id: uuidSchema.optional().nullable(),
    device_id: z.string().trim().min(1).max(160).optional().nullable(),
    client: z.enum(activityClients).optional().nullable(),
    app_version: z.string().trim().min(1).max(80).optional().nullable(),
  })
  .optional()
  .default({})

export const activityEventPayloadSchema = z.object({
  client_event_id: uuidSchema.optional().nullable(),
  visit_id: uuidSchema.optional().nullable(),
  timezone: z.string().trim().min(1).max(100).optional().nullable(),
  destination_href: z.string().trim().min(1).max(2048).optional().nullable(),
  event_type: z.string().trim().min(3).max(120),
  event_version: z.number().int().min(1).max(100).optional().default(1),
  occurred_at: z.string().datetime(),
  actor_type: z.enum(activityActorTypes).optional(),
  hat_id: uuidSchema.optional().nullable(),
  action: z.string().trim().min(1).max(80),
  result: z.enum(activityResults).optional().nullable().default('unknown'),
  duration_ms: z.number().int().min(0).optional().nullable(),
  context: activityContextSchema,
  object: activityObjectSchema,
  session: activitySessionSchema,
  metadata: z.record(z.string(), z.unknown()).optional().default({}),
})

export type ActivityEventPayload = z.input<typeof activityEventPayloadSchema>

export interface NormalizedActivityEvent {
  clientEventId?: string | null
  visitId?: string | null
  timezone?: string | null
  destinationHref?: string | null
  eventType: string
  eventVersion: number
  occurredAt: Date
  tenantId: string
  workspaceId: string
  userId?: string | null
  hatId?: string | null
  actorType: ActivityActorType
  sessionId?: string | null
  deviceId?: string | null
  client?: ActivityClient | null
  appVersion?: string | null
  route?: string | null
  surface?: string | null
  entryPoint?: string | null
  referrerSurface?: string | null
  objectType?: string | null
  objectId?: string | null
  objectTitle?: string | null
  parentObjectType?: string | null
  parentObjectId?: string | null
  action: string
  result?: ActivityResult | null
  durationMs?: number | null
  metadata?: Record<string, unknown>
}

export interface ActivityEventQuery {
  tenantId: string
  /** The authenticated work context. It is explicit even where it currently equals tenantId. */
  workspaceId?: string
  userId?: string
  eventType?: string
  objectType?: string
  objectId?: string
  sessionId?: string
  surface?: string
  from?: Date
  to?: Date
  limit?: number
  cursor?: string
}

export interface ActivityEventPage {
  events: ActivityEventDiagnosticRow[]
  nextCursor: string | null
}

export type ActivityEventDiagnosticRow = Omit<
  Selectable<Database['activity_events']>,
  'metadata'
> & {
  metadata: Record<string, unknown>
}

export interface ActivityEventTimeRange {
  from?: Date
  to?: Date
  limit?: number
}

export interface ActivityEventQualityAttemptScope {
  tenantId: string
  workspaceId?: string | null
  userId?: string | null
  eventType?: string | null
  objectType?: string | null
  objectId?: string | null
  sessionId?: string | null
  surface?: string | null
}

const objectSpecificDomains = new Set([
  'initiative',
  'goal',
  'milestone',
  'task',
  'todo',
  'sprint',
  'habit',
  'email',
  'calendar',
  'calendar_event',
  'document',
  'blocker',
  'open_loop',
  'draft',
  'proposal',
])

const allowedRouteQueryKeys = new Set(['task', 'conversation', 'note', 'board', 'view', 'approval'])
const forbiddenMetadataKeys = new Set([
  'body',
  'content',
  'raw_text',
  'message',
  'email_body',
  'html',
  'transcript',
  'prompt',
])
const diagnosticForbiddenMetadataKeys = new Set([
  ...forbiddenMetadataKeys,
  'text',
  'provider_content',
  'provider_payload',
  'provider_response',
  'request_body',
  'response_body',
  'raw',
])

export const MAX_BROWSER_EVENT_FUTURE_SKEW_MS = 5 * 60 * 1000
const ACTIVITY_EVENT_CURSOR_SORT = 'occurred_at_desc_id_desc'
const cursorTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/
const cursorIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface ActivityEventCursorPayload {
  v: 1
  sort: typeof ACTIVITY_EVENT_CURSOR_SORT
  filters: string
  at: string
  id: string
}

export class ActivityEventCursorError extends Error {
  constructor() {
    super('invalid_cursor')
    this.name = 'ActivityEventCursorError'
  }
}

export function sanitizeActivityRoute(route: string | null | undefined): string | null {
  if (!route) return null

  try {
    const parsed = new URL(route, 'https://activity.invalid')
    const sanitized = new URLSearchParams()
    for (const key of allowedRouteQueryKeys) {
      const value = parsed.searchParams.get(key)
      if (value) sanitized.set(key, value.slice(0, 280))
    }
    const query = sanitized.toString()
    return `${parsed.pathname}${query ? `?${query}` : ''}`.slice(0, 2048)
  } catch {
    return route.split('?')[0]?.slice(0, 2048) || null
  }
}

function sanitizeDestinationHref(href: string | null | undefined): string | null {
  if (!href?.startsWith('/')) return null
  return sanitizeActivityRoute(href)
}

function findForbiddenMetadataKey(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findForbiddenMetadataKey(item)
      if (found) return found
    }
    return null
  }
  if (!isPlainObject(value)) return null

  for (const [key, child] of Object.entries(value)) {
    if (forbiddenMetadataKeys.has(key.toLowerCase())) return key
    const found = findForbiddenMetadataKey(child)
    if (found) return found
  }
  return null
}

function jsonb(value: unknown) {
  return sql`CAST(${JSON.stringify(value ?? {})} AS jsonb)`
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readQualityAttemptString(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized.length >= 1 && normalized.length <= maxLength ? normalized : null
}

function readQualityAttemptUuid(value: unknown): string | null {
  const parsed = uuidSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export function deriveActivityEventQualityAttemptScope(input: {
  tenantId: string
  workspaceId: string
  userId: string
  payload: unknown
}): ActivityEventQualityAttemptScope {
  const payload = isPlainObject(input.payload) ? input.payload : {}
  const context = isPlainObject(payload.context) ? payload.context : {}
  const object = isPlainObject(payload.object) ? payload.object : {}
  const session = isPlainObject(payload.session) ? payload.session : {}

  return {
    tenantId: input.tenantId,
    workspaceId: input.workspaceId,
    userId: input.userId,
    eventType: readQualityAttemptString(payload.event_type, 120),
    objectType: readQualityAttemptString(object.object_type, 80),
    objectId: readQualityAttemptUuid(object.object_id),
    sessionId: readQualityAttemptUuid(session.session_id),
    surface: readQualityAttemptString(context.surface, 120),
  }
}

function qualityAttemptScopeFromNormalized(
  input: NormalizedActivityEvent
): ActivityEventQualityAttemptScope {
  return {
    tenantId: input.tenantId,
    workspaceId: input.workspaceId,
    userId: input.userId,
    eventType: input.eventType,
    objectType: input.objectType,
    objectId: input.objectId,
    sessionId: input.sessionId,
    surface: input.surface,
  }
}

function sanitizeDiagnosticMetadataValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeDiagnosticMetadataValue)
  if (!isPlainObject(value)) return value

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !diagnosticForbiddenMetadataKeys.has(key.toLowerCase()))
      .map(([key, child]) => [key, sanitizeDiagnosticMetadataValue(child)])
  )
}

export function sanitizeActivityMetadataForDiagnostics(value: unknown): Record<string, unknown> {
  const sanitized = sanitizeDiagnosticMetadataValue(value)
  return isPlainObject(sanitized) ? sanitized : {}
}

function activityEventFilterFingerprint(query: ActivityEventQuery): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        tenant_id: query.tenantId,
        workspace_id: query.workspaceId ?? query.tenantId,
        user_id: query.userId ?? null,
        event_type: query.eventType ?? null,
        object_type: query.objectType ?? null,
        object_id: query.objectId ?? null,
        session_id: query.sessionId ?? null,
        surface: query.surface ?? null,
        from: query.from?.toISOString() ?? null,
        to: query.to?.toISOString() ?? null,
      })
    )
    .digest('hex')
}

function encodeActivityEventCursor(
  query: ActivityEventQuery,
  row: { at: string; id: string }
): string {
  const payload: ActivityEventCursorPayload = {
    v: 1,
    sort: ACTIVITY_EVENT_CURSOR_SORT,
    filters: activityEventFilterFingerprint(query),
    at: row.at,
    id: row.id,
  }
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

function decodeActivityEventCursor(query: ActivityEventQuery): { at: string; id: string } | null {
  if (!query.cursor) return null
  if (query.cursor.length > 2_000) throw new ActivityEventCursorError()

  try {
    const parsed: unknown = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'))
    if (!isPlainObject(parsed)) throw new Error('invalid')
    if (
      parsed.v !== 1 ||
      parsed.sort !== ACTIVITY_EVENT_CURSOR_SORT ||
      parsed.filters !== activityEventFilterFingerprint(query) ||
      typeof parsed.at !== 'string' ||
      !cursorTimestampPattern.test(parsed.at) ||
      Number.isNaN(Date.parse(parsed.at)) ||
      typeof parsed.id !== 'string' ||
      !cursorIdPattern.test(parsed.id)
    ) {
      throw new Error('invalid')
    }
    return { at: parsed.at, id: parsed.id }
  } catch {
    throw new ActivityEventCursorError()
  }
}

function validateEventType(eventType: string): void {
  if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$/.test(eventType)) {
    throw new ActivityEventValidationError('event_type must use dot-separated snake_case names', {
      field: 'event_type',
      event_type: eventType,
    })
  }
}

function requiresObject(eventType: string): boolean {
  if (eventType === 'todo.captured') {
    return false
  }

  const domain = eventType.split('.')[0]
  return objectSpecificDomains.has(domain)
}

function destinationLifecycleForEvent(eventType: string): {
  destinationType: ActivityDestinationType
  action: ActivityDestinationLifecycleAction
} | null {
  for (const destinationType of ACTIVITY_DESTINATION_TYPES) {
    if (eventType === activityDestinationEventType(destinationType, 'opened')) {
      return { destinationType, action: 'opened' }
    }
    if (eventType === activityDestinationEventType(destinationType, 'closed')) {
      return { destinationType, action: 'closed' }
    }
  }
  return null
}

function readNonNegativeMetadataDuration(
  metadata: Record<string, unknown> | undefined,
  key: 'active_duration_ms' | 'idle_duration_ms'
): number | null {
  const value = metadata?.[key]
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

function isValidTimeZone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format()
    return true
  } catch {
    return false
  }
}

function lastEventSegment(eventType: string): string {
  const segments = eventType.split('.')
  return segments[segments.length - 1] || 'unknown'
}

function assertPayloadSize(value: unknown): void {
  const size = Buffer.byteLength(JSON.stringify(value ?? {}), 'utf8')
  if (size > 16_384) {
    throw new ActivityEventValidationError('activity event payload exceeds 16KB limit', {
      field: 'metadata',
      max_bytes: 16_384,
      actual_bytes: size,
    })
  }
}

export class ActivityEventValidationError extends Error {
  constructor(
    message: string,
    public readonly details: Record<string, unknown> = {}
  ) {
    super(message)
    this.name = 'ActivityEventValidationError'
  }
}

export class ActivityEventService {
  private readonly engagementProjection: ActivityEngagementProjectionService

  constructor(private readonly db: Kysely<Database> = getDatabase()) {
    this.engagementProjection = new ActivityEngagementProjectionService(db)
  }

  normalizeApiPayload(input: {
    payload: ActivityEventPayload
    tenantId: string
    userId: string
    workspaceId?: string
    now?: Date
  }): NormalizedActivityEvent {
    const parsed = activityEventPayloadSchema.parse(input.payload)
    validateEventType(parsed.event_type)
    assertPayloadSize(parsed)

    if (requiresObject(parsed.event_type)) {
      if (!parsed.object?.object_type || !parsed.object?.object_id) {
        throw new ActivityEventValidationError(
          'object_type and object_id are required for object-specific activity events',
          {
            field: 'object',
            event_type: parsed.event_type,
          }
        )
      }
    }

    if (!isPlainObject(parsed.metadata)) {
      throw new ActivityEventValidationError('metadata must be an object', {
        field: 'metadata',
      })
    }

    const forbiddenMetadataKey = findForbiddenMetadataKey(parsed.metadata)
    if (forbiddenMetadataKey) {
      throw new ActivityEventValidationError('metadata contains a forbidden content field', {
        field: `metadata.${forbiddenMetadataKey}`,
      })
    }

    const occurredAt = new Date(parsed.occurred_at)
    const now = input.now ?? new Date()
    if (occurredAt.getTime() > now.getTime() + MAX_BROWSER_EVENT_FUTURE_SKEW_MS) {
      throw new ActivityEventValidationError('occurred_at exceeds the allowed browser clock skew', {
        field: 'occurred_at',
        max_future_skew_ms: MAX_BROWSER_EVENT_FUTURE_SKEW_MS,
      })
    }

    const normalized: NormalizedActivityEvent = {
      clientEventId: parsed.client_event_id ?? null,
      visitId: parsed.visit_id ?? null,
      timezone: parsed.timezone ?? null,
      destinationHref: sanitizeDestinationHref(parsed.destination_href),
      eventType: parsed.event_type,
      eventVersion: parsed.event_version,
      occurredAt,
      tenantId: input.tenantId,
      workspaceId: input.workspaceId ?? input.tenantId,
      userId: input.userId,
      hatId: parsed.hat_id ?? null,
      actorType: 'human_user',
      sessionId: parsed.session?.session_id ?? null,
      deviceId: parsed.session?.device_id ?? null,
      client: parsed.session?.client ?? null,
      appVersion: parsed.session?.app_version ?? null,
      route: sanitizeActivityRoute(parsed.context?.route),
      surface: parsed.context?.surface ?? null,
      entryPoint: parsed.context?.entry_point ?? null,
      referrerSurface: parsed.context?.referrer_surface ?? null,
      objectType: parsed.object?.object_type ?? null,
      objectId: parsed.object?.object_id ?? null,
      objectTitle: parsed.object?.object_title ?? null,
      parentObjectType: parsed.object?.parent_object_type ?? null,
      parentObjectId: parsed.object?.parent_object_id ?? null,
      action: parsed.action,
      result: parsed.result ?? 'unknown',
      durationMs: parsed.duration_ms ?? null,
      metadata: parsed.metadata,
    }
    this.validateNormalized(normalized)
    return normalized
  }

  validateNormalized(input: NormalizedActivityEvent): void {
    validateEventType(input.eventType)
    assertPayloadSize(input)

    if (!activityActorTypes.includes(input.actorType)) {
      throw new ActivityEventValidationError('invalid actor_type', { field: 'actor_type' })
    }

    if (input.client && !activityClients.includes(input.client)) {
      throw new ActivityEventValidationError('invalid client', { field: 'client' })
    }

    if (input.result && !activityResults.includes(input.result)) {
      throw new ActivityEventValidationError('invalid result', { field: 'result' })
    }

    if (input.timezone && !isValidTimeZone(input.timezone)) {
      throw new ActivityEventValidationError('invalid IANA timezone', { field: 'timezone' })
    }

    if (requiresObject(input.eventType) && (!input.objectType || !input.objectId)) {
      throw new ActivityEventValidationError(
        'object_type and object_id are required for object-specific activity events',
        { field: 'object', event_type: input.eventType }
      )
    }

    const destinationLifecycle = destinationLifecycleForEvent(input.eventType)
    if (destinationLifecycle) {
      const { destinationType, action } = destinationLifecycle
      if (!isActivityDestinationType(input.objectType) || input.objectType !== destinationType) {
        throw new ActivityEventValidationError(
          'destination object_type must match the lifecycle event type',
          { field: 'object.object_type', event_type: input.eventType }
        )
      }
      if (!input.objectId || !input.clientEventId || !input.visitId) {
        throw new ActivityEventValidationError(
          'destination lifecycle events require object_id, client_event_id, and visit_id',
          { field: 'destination', event_type: input.eventType }
        )
      }
      if (!input.surface || !input.timezone || !input.destinationHref) {
        throw new ActivityEventValidationError(
          'destination lifecycle events require surface, timezone, and destination_href',
          { field: 'destination', event_type: input.eventType }
        )
      }
      if (input.action !== action) {
        throw new ActivityEventValidationError('destination action must match event_type', {
          field: 'action',
          event_type: input.eventType,
        })
      }
      if (input.result !== 'success') {
        throw new ActivityEventValidationError(
          'destination lifecycle events require result=success',
          { field: 'result', event_type: input.eventType }
        )
      }
      if (action === 'opened' && !input.objectTitle) {
        throw new ActivityEventValidationError('destination opened events require object_title', {
          field: 'object.object_title',
          event_type: input.eventType,
        })
      }
      if (action === 'closed') {
        const activeDurationMs = readNonNegativeMetadataDuration(
          input.metadata,
          'active_duration_ms'
        )
        const idleDurationMs = readNonNegativeMetadataDuration(input.metadata, 'idle_duration_ms')
        const closeReason = input.metadata?.close_reason
        if (
          input.durationMs === null ||
          input.durationMs === undefined ||
          activeDurationMs === null ||
          idleDurationMs === null ||
          input.durationMs !== activeDurationMs + idleDurationMs
        ) {
          throw new ActivityEventValidationError(
            'destination closed duration must equal active_duration_ms plus idle_duration_ms',
            { field: 'duration_ms', event_type: input.eventType }
          )
        }
        if (
          typeof closeReason !== 'string' ||
          !ACTIVITY_DESTINATION_CLOSE_REASONS.some((reason) => reason === closeReason)
        ) {
          throw new ActivityEventValidationError(
            'destination closed events require a valid close_reason',
            { field: 'metadata.close_reason', event_type: input.eventType }
          )
        }
      }
    }

    if (input.durationMs !== null && input.durationMs !== undefined && input.durationMs < 0) {
      throw new ActivityEventValidationError('duration_ms must be >= 0', {
        field: 'duration_ms',
      })
    }

    if (input.metadata !== undefined && !isPlainObject(input.metadata)) {
      throw new ActivityEventValidationError('metadata must be an object', {
        field: 'metadata',
      })
    }
  }

  async emitActivityEvent(input: NormalizedActivityEvent, executor: DbExecutor = this.db) {
    try {
      this.validateNormalized(input)
    } catch (error) {
      if (error instanceof ActivityEventValidationError) {
        await this.recordQualityAttempt({
          ...qualityAttemptScopeFromNormalized(input),
          attemptKind: 'invalid',
          clientEventId: input.clientEventId,
        })
      }
      throw error
    }

    if (executor === this.db) {
      const ids = await this.db.transaction().execute((trx) => this.persistBatch([input], trx))
      return ids[0]
    }

    const ids = await this.persistBatch([input], executor)
    return ids[0]
  }
  async emitActivityEventBatch(
    inputs: NormalizedActivityEvent[],
    executor: DbExecutor = this.db
  ): Promise<string[]> {
    for (const input of inputs) {
      try {
        this.validateNormalized(input)
      } catch (error) {
        if (error instanceof ActivityEventValidationError) {
          await this.recordQualityAttempt({
            ...qualityAttemptScopeFromNormalized(input),
            attemptKind: 'invalid',
            clientEventId: input.clientEventId,
          })
        }
        throw error
      }
    }
    if (executor === this.db) {
      return this.db.transaction().execute((trx) => this.persistBatch(inputs, trx))
    }
    return this.persistBatch(inputs, executor)
  }

  async recordInvalidEventAttempt(
    input: ActivityEventQualityAttemptScope & {
      clientEventId?: string | null
    }
  ): Promise<void> {
    await this.recordQualityAttempt({
      ...input,
      attemptKind: 'invalid',
    })
  }

  private async recordQualityAttempt(
    input: {
      tenantId: string
      workspaceId?: string | null
      userId?: string | null
      attemptKind: 'invalid' | 'duplicate'
      clientEventId?: string | null
      eventType?: string | null
      objectType?: string | null
      objectId?: string | null
      sessionId?: string | null
      surface?: string | null
    },
    executor: DbExecutor = this.db
  ): Promise<void> {
    await executor
      .insertInto('activity_event_quality_attempt')
      .values({
        tenant_id: input.tenantId,
        workspace_id: input.workspaceId ?? null,
        user_id: input.userId ?? null,
        attempt_kind: input.attemptKind,
        client_event_id: input.clientEventId ?? null,
        event_type: input.eventType ?? null,
        object_type: input.objectType ?? null,
        object_id: input.objectId ?? null,
        session_id: input.sessionId ?? null,
        surface: input.surface ?? null,
      })
      .execute()
  }

  private async persistBatch(inputs: NormalizedActivityEvent[], executor: DbExecutor) {
    const persistedIds = new Array<string>(inputs.length)
    const pending: Array<{
      index: number
      eventId: string
      receivedAt: Date
      input: NormalizedActivityEvent
    }> = []

    // Reserve all stable client identities before writing any ledger row. The
    // encompassing transaction makes reservations and ledger inserts atomic.
    for (const [index, input] of inputs.entries()) {
      const eventId = randomUUID()
      const receivedAt = new Date()
      if (!input.clientEventId) {
        persistedIds[index] = eventId
        pending.push({ index, eventId, receivedAt, input })
        continue
      }

      const reservation = await sql<{ event_id: string }>`
        INSERT INTO activity_event_ingest_key (
          tenant_id,
          client_event_id,
          event_id,
          event_received_at,
          created_at
        ) VALUES (
          ${input.tenantId},
          ${input.clientEventId},
          ${eventId},
          ${receivedAt},
          now()
        )
        ON CONFLICT (tenant_id, client_event_id) DO NOTHING
        RETURNING event_id
      `.execute(executor)

      if (reservation.rows[0]) {
        persistedIds[index] = eventId
        pending.push({ index, eventId, receivedAt, input })
        continue
      }

      const existing = await sql<{ event_id: string }>`
        SELECT event_id
        FROM activity_event_ingest_key
        WHERE tenant_id = ${input.tenantId}
          AND client_event_id = ${input.clientEventId}
      `.execute(executor)
      if (!existing.rows[0]) {
        throw new Error('Activity ingest-key reservation disappeared inside transaction')
      }
      persistedIds[index] = existing.rows[0].event_id
      await this.recordQualityAttempt(
        {
          ...qualityAttemptScopeFromNormalized(input),
          attemptKind: 'duplicate',
          clientEventId: input.clientEventId,
        },
        executor
      )
    }

    if (pending.length > 0) {
      await executor
        .insertInto('activity_events')
        .values(
          pending.map(
            ({ eventId, receivedAt, input }) =>
              ({
                id: eventId,
                client_event_id: input.clientEventId ?? null,
                visit_id: input.visitId ?? null,
                timezone: input.timezone ?? null,
                destination_href: input.destinationHref ?? null,
                event_type: input.eventType,
                event_version: input.eventVersion,
                occurred_at: input.occurredAt,
                received_at: receivedAt,
                workspace_id: input.workspaceId,
                tenant_id: input.tenantId,
                user_id: input.userId ?? null,
                hat_id: input.hatId ?? null,
                actor_type: input.actorType,
                session_id: input.sessionId ?? null,
                device_id: input.deviceId ?? null,
                client: input.client ?? null,
                app_version: input.appVersion ?? null,
                route: sanitizeActivityRoute(input.route),
                surface: input.surface ?? null,
                entry_point: input.entryPoint ?? null,
                referrer_surface: input.referrerSurface ?? null,
                object_type: input.objectType ?? null,
                object_id: input.objectId ?? null,
                object_title: input.objectTitle ?? null,
                parent_object_type: input.parentObjectType ?? null,
                parent_object_id: input.parentObjectId ?? null,
                action: input.action,
                result: input.result ?? 'unknown',
                duration_ms: input.durationMs ?? null,
                metadata: jsonb(input.metadata ?? {}) as any,
                created_at: receivedAt,
              }) as any
          )
        )
        .execute()

      const affected = new Map<
        string,
        Parameters<ActivityEngagementProjectionService['recalculateUserObjectEngagement']>[0]
      >()
      for (const { input } of pending) {
        if (
          !input.userId ||
          !input.objectType ||
          !input.objectId ||
          (input.eventType !== `${input.objectType}.opened` &&
            input.eventType !== `${input.objectType}.closed`)
        ) {
          continue
        }
        const key = [
          input.tenantId,
          input.workspaceId,
          input.userId,
          input.objectType,
          input.objectId,
        ].join(':')
        affected.set(key, {
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          userId: input.userId,
          objectType: input.objectType,
          objectId: input.objectId,
        })
      }

      for (const projection of affected.values()) {
        await this.engagementProjection.recalculateUserObjectEngagement(projection, executor)
      }
    }

    return persistedIds
  }

  async emitActivityEventBestEffort(
    input: NormalizedActivityEvent,
    executor: DbExecutor = this.db
  ): Promise<string | null> {
    try {
      return await this.emitActivityEvent(input, executor)
    } catch (error) {
      console.error('[ActivityEventService] Failed to emit activity event', {
        eventType: input.eventType,
        objectType: input.objectType,
        objectId: input.objectId,
        error,
      })
      return null
    }
  }

  async emitObjectLifecycleEvent(
    input: Omit<NormalizedActivityEvent, 'eventVersion' | 'occurredAt' | 'client'> & {
      client?: ActivityClient | null
      eventVersion?: number
      occurredAt?: Date
    },
    executor: DbExecutor = this.db
  ) {
    return this.emitActivityEvent(
      {
        ...input,
        eventVersion: input.eventVersion ?? 1,
        occurredAt: input.occurredAt ?? new Date(),
        client: input.client ?? 'backend',
      },
      executor
    )
  }

  async emitObjectLifecycleEventBestEffort(
    input: Omit<NormalizedActivityEvent, 'eventVersion' | 'occurredAt' | 'client'> & {
      client?: ActivityClient | null
      eventVersion?: number
      occurredAt?: Date
    },
    executor: DbExecutor = this.db
  ) {
    try {
      return await this.emitObjectLifecycleEvent(input, executor)
    } catch (error) {
      console.error('[ActivityEventService] Failed to emit lifecycle event', {
        eventType: input.eventType,
        objectType: input.objectType,
        objectId: input.objectId,
        error,
      })
      return null
    }
  }

  async emitToolExecutionEvent(
    input: Omit<NormalizedActivityEvent, 'eventVersion' | 'occurredAt' | 'actorType' | 'client'> & {
      eventType:
        | 'tool.execution.started'
        | 'tool.execution.completed'
        | 'tool.execution.failed'
        | 'tool.execution.cancelled'
      actorType?: ActivityActorType
      client?: ActivityClient | null
      eventVersion?: number
      occurredAt?: Date
    },
    executor: DbExecutor = this.db
  ) {
    return this.emitActivityEvent(
      {
        ...input,
        eventVersion: input.eventVersion ?? 1,
        occurredAt: input.occurredAt ?? new Date(),
        actorType: input.actorType ?? 'sara_ai',
        client: input.client ?? 'backend',
      },
      executor
    )
  }

  async emitPermissionEvent(
    input: Omit<
      NormalizedActivityEvent,
      'eventVersion' | 'occurredAt' | 'objectType' | 'action'
    > & {
      eventType:
        | 'sara.permission.requested'
        | 'sara.permission.approved'
        | 'sara.permission.denied'
        | 'sara.permission.expired'
        | 'sara.permission.cancelled'
      action?: 'requested' | 'approved' | 'denied' | 'expired' | 'cancelled'
      eventVersion?: number
      occurredAt?: Date
    },
    executor: DbExecutor = this.db
  ) {
    return this.emitActivityEvent(
      {
        ...input,
        eventVersion: input.eventVersion ?? 1,
        occurredAt: input.occurredAt ?? new Date(),
        objectType: 'permission_request',
        action: input.action ?? lastEventSegment(input.eventType),
      },
      executor
    )
  }

  async emitSaraSuggestionEvent(
    input: Omit<
      NormalizedActivityEvent,
      'eventVersion' | 'occurredAt' | 'objectType' | 'action'
    > & {
      eventType:
        | 'sara.suggestion.generated'
        | 'sara.suggestion.shown'
        | 'sara.suggestion.accepted'
        | 'sara.suggestion.rejected'
        | 'sara.suggestion.ignored'
        | 'sara.suggestion.edited'
      action?: 'generated' | 'shown' | 'accepted' | 'rejected' | 'ignored' | 'edited'
      eventVersion?: number
      occurredAt?: Date
    },
    executor: DbExecutor = this.db
  ) {
    return this.emitActivityEvent(
      {
        ...input,
        eventVersion: input.eventVersion ?? 1,
        occurredAt: input.occurredAt ?? new Date(),
        objectType: 'sara_suggestion',
        action: input.action ?? lastEventSegment(input.eventType),
      },
      executor
    )
  }

  async listEventsPage(query: ActivityEventQuery): Promise<ActivityEventPage> {
    const limit = Math.max(1, Math.min(200, query.limit ?? 100))
    const cursor = decodeActivityEventCursor(query)
    let dbQuery = this.db
      .selectFrom('activity_events')
      .selectAll()
      .select(
        sql<string>`to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
          '__cursor_occurred_at'
        )
      )
      .where('tenant_id', '=', query.tenantId)
      .where('workspace_id', '=', query.workspaceId ?? query.tenantId)
      .orderBy('occurred_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit + 1)

    if (query.userId) dbQuery = dbQuery.where('user_id', '=', query.userId)
    if (query.eventType) dbQuery = dbQuery.where('event_type', '=', query.eventType)
    if (query.objectType) dbQuery = dbQuery.where('object_type', '=', query.objectType)
    if (query.objectId) dbQuery = dbQuery.where('object_id', '=', query.objectId)
    if (query.sessionId) dbQuery = dbQuery.where('session_id', '=', query.sessionId)
    if (query.surface) dbQuery = dbQuery.where('surface', '=', query.surface)
    if (query.from) dbQuery = dbQuery.where('occurred_at', '>=', query.from)
    if (query.to) dbQuery = dbQuery.where('occurred_at', '<=', query.to)
    if (cursor) {
      dbQuery = dbQuery.where(
        sql<boolean>`(occurred_at, id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
      )
    }

    const rows = await dbQuery.execute()
    const pageRows = rows.slice(0, limit)
    const last = pageRows.at(-1)
    return {
      events: pageRows.map(({ __cursor_occurred_at: _cursorAt, ...event }) => ({
        ...event,
        metadata: sanitizeActivityMetadataForDiagnostics(event.metadata),
      })),
      nextCursor:
        rows.length > limit && last
          ? encodeActivityEventCursor(query, {
              at: last.__cursor_occurred_at,
              id: last.id,
            })
          : null,
    }
  }

  async listEvents(query: ActivityEventQuery) {
    const page = await this.listEventsPage(query)
    return page.events
  }

  async getEventsByUser(userId: string, timeRange: ActivityEventTimeRange & { tenantId: string }) {
    return this.listEvents({
      tenantId: timeRange.tenantId,
      userId,
      from: timeRange.from,
      to: timeRange.to,
      limit: timeRange.limit,
    })
  }

  async getEventsByObject(
    tenantId: string,
    objectType: string,
    objectId: string,
    timeRange: ActivityEventTimeRange = {}
  ) {
    return this.listEvents({
      tenantId,
      objectType,
      objectId,
      from: timeRange.from,
      to: timeRange.to,
      limit: timeRange.limit,
    })
  }

  async getEventsBySession(tenantId: string, sessionId: string, limit = 100) {
    return this.listEvents({ tenantId, sessionId, limit })
  }

  async getRecentEvents(workspaceId: string, limit = 100) {
    return this.listEvents({ tenantId: workspaceId, limit })
  }

  async getEventsByType(
    workspaceId: string,
    eventType: string,
    timeRange: ActivityEventTimeRange = {}
  ) {
    return this.listEvents({
      tenantId: workspaceId,
      eventType,
      from: timeRange.from,
      to: timeRange.to,
      limit: timeRange.limit,
    })
  }

  async getQualitySummary(queryOrTenantId: ActivityEventQuery | string, from?: Date, to?: Date) {
    const query: ActivityEventQuery =
      typeof queryOrTenantId === 'string'
        ? { tenantId: queryOrTenantId, from, to }
        : queryOrTenantId
    const hasEventFilters = Boolean(
      query.userId ||
      query.eventType ||
      query.objectType ||
      query.objectId ||
      query.sessionId ||
      query.surface
    )
    const result = await sql<Record<string, number | string>>`
      WITH scoped AS (
        SELECT *
        FROM activity_events
        WHERE tenant_id = ${query.tenantId}
          AND workspace_id = ${query.workspaceId ?? query.tenantId}
          AND (${query.userId ?? null}::uuid IS NULL OR user_id = ${query.userId ?? null}::uuid)
          AND (${query.eventType ?? null}::text IS NULL OR event_type = ${query.eventType ?? null})
          AND (${query.objectType ?? null}::text IS NULL OR object_type = ${query.objectType ?? null})
          AND (${query.objectId ?? null}::uuid IS NULL OR object_id = ${query.objectId ?? null}::uuid)
          AND (${query.sessionId ?? null}::uuid IS NULL OR session_id = ${query.sessionId ?? null}::uuid)
          AND (${query.surface ?? null}::text IS NULL OR surface = ${query.surface ?? null})
          AND (${query.from ?? null}::timestamptz IS NULL OR occurred_at >= ${query.from ?? null})
          AND (${query.to ?? null}::timestamptz IS NULL OR occurred_at <= ${query.to ?? null})
      ),
      destination AS (
        SELECT *
        FROM scoped
        WHERE object_type IS NOT NULL
          AND event_type IN (object_type || '.opened', object_type || '.closed')
      ),
      quality_attempts AS (
        SELECT attempt_kind
        FROM activity_event_quality_attempt attempt
        WHERE attempt.tenant_id = ${query.tenantId}
          AND (${query.from ?? null}::timestamptz IS NULL OR attempt.attempted_at >= ${query.from ?? null})
          AND (${query.to ?? null}::timestamptz IS NULL OR attempt.attempted_at <= ${query.to ?? null})
          AND (
            (
              ${hasEventFilters} = false
              AND ${query.workspaceId ?? query.tenantId}::uuid = ${query.tenantId}::uuid
            )
            OR (
              attempt.attempt_kind = 'invalid'
              AND attempt.workspace_id = ${query.workspaceId ?? query.tenantId}::uuid
              AND (${query.userId ?? null}::uuid IS NULL OR attempt.user_id = ${query.userId ?? null}::uuid)
              AND (${query.eventType ?? null}::text IS NULL OR attempt.event_type = ${query.eventType ?? null})
              AND (${query.objectType ?? null}::text IS NULL OR attempt.object_type = ${query.objectType ?? null})
              AND (${query.objectId ?? null}::uuid IS NULL OR attempt.object_id = ${query.objectId ?? null}::uuid)
              AND (${query.sessionId ?? null}::uuid IS NULL OR attempt.session_id = ${query.sessionId ?? null}::uuid)
              AND (${query.surface ?? null}::text IS NULL OR attempt.surface = ${query.surface ?? null})
            )
            OR (
              attempt.attempt_kind = 'duplicate'
              AND EXISTS (
                SELECT 1
                FROM activity_event_ingest_key ingest
                JOIN activity_events event
                  ON event.tenant_id = ingest.tenant_id
                 AND event.id = ingest.event_id
                WHERE ingest.tenant_id = attempt.tenant_id
                  AND ingest.client_event_id = attempt.client_event_id
                  AND event.workspace_id = ${query.workspaceId ?? query.tenantId}
                  AND (${query.userId ?? null}::uuid IS NULL OR event.user_id = ${query.userId ?? null}::uuid)
                  AND (${query.eventType ?? null}::text IS NULL OR event.event_type = ${query.eventType ?? null})
                  AND (${query.objectType ?? null}::text IS NULL OR event.object_type = ${query.objectType ?? null})
                  AND (${query.objectId ?? null}::uuid IS NULL OR event.object_id = ${query.objectId ?? null}::uuid)
                  AND (${query.sessionId ?? null}::uuid IS NULL OR event.session_id = ${query.sessionId ?? null}::uuid)
                  AND (${query.surface ?? null}::text IS NULL OR event.surface = ${query.surface ?? null})
                  AND (${query.from ?? null}::timestamptz IS NULL OR event.occurred_at >= ${query.from ?? null})
                  AND (${query.to ?? null}::timestamptz IS NULL OR event.occurred_at <= ${query.to ?? null})
              )
            )
          )
      )
      SELECT
        count(*)::bigint AS total,
        count(*) FILTER (WHERE object_type IS NOT NULL AND object_id IS NULL)::bigint AS missing_object_id,
        count(*) FILTER (WHERE surface IS NULL)::bigint AS missing_surface,
        count(DISTINCT event_type)::bigint AS event_type_count,
        count(*) FILTER (
          WHERE object_type IS NOT NULL AND event_type = object_type || '.opened'
        )::bigint AS destination_open_count,
        count(*) FILTER (
          WHERE object_type IS NOT NULL AND event_type = object_type || '.closed'
        )::bigint AS destination_close_count,
        count(*) FILTER (
          WHERE object_type IS NOT NULL
            AND event_type IN (object_type || '.opened', object_type || '.closed')
            AND visit_id IS NULL
        )::bigint AS missing_visit_id,
        count(*) FILTER (
          WHERE object_type IS NOT NULL
            AND event_type IN (object_type || '.opened', object_type || '.closed')
            AND destination_href IS NULL
        )::bigint AS missing_destination_href,
        count(*) FILTER (
          WHERE object_type IS NOT NULL
            AND event_type = object_type || '.opened'
            AND object_title IS NULL
        )::bigint AS missing_object_title,
        (
          SELECT count(*)
          FROM destination closed
          WHERE closed.event_type = closed.object_type || '.closed'
            AND closed.visit_id IS NOT NULL
            AND NOT EXISTS (
              SELECT 1
              FROM scoped opened
              WHERE opened.visit_id = closed.visit_id
                AND opened.object_type = closed.object_type
                AND opened.object_id = closed.object_id
                AND opened.event_type = opened.object_type || '.opened'
                AND opened.occurred_at <= closed.occurred_at
            )
        )::bigint AS orphan_close_count,
        (
          SELECT count(*)
          FROM destination opened
          WHERE opened.event_type = opened.object_type || '.opened'
            AND opened.visit_id IS NOT NULL
            AND opened.occurred_at < now() - interval '24 hours'
            AND NOT EXISTS (
              SELECT 1
              FROM scoped closed
              WHERE closed.visit_id = opened.visit_id
                AND closed.object_type = opened.object_type
                AND closed.object_id = opened.object_id
                AND closed.event_type = closed.object_type || '.closed'
                AND closed.occurred_at >= opened.occurred_at
            )
        )::bigint AS stale_open_visit_count,
        (SELECT count(*) FROM quality_attempts WHERE attempt_kind = 'duplicate')::bigint
          AS duplicate_client_event_attempt_count,
        (SELECT count(*) FROM quality_attempts WHERE attempt_kind = 'invalid')::bigint
          AS invalid_event_count,
        coalesce(sum(
          CASE
            WHEN object_type IS NOT NULL
              AND event_type = object_type || '.closed'
              AND metadata->>'active_duration_ms' ~ '^[0-9]+$'
            THEN (metadata->>'active_duration_ms')::bigint
            ELSE 0
          END
        ), 0)::bigint AS active_duration_ms,
        coalesce(sum(
          CASE
            WHEN object_type IS NOT NULL
              AND event_type = object_type || '.closed'
              AND metadata->>'idle_duration_ms' ~ '^[0-9]+$'
            THEN (metadata->>'idle_duration_ms')::bigint
            ELSE 0
          END
        ), 0)::bigint AS idle_duration_ms,
        coalesce(sum(
          CASE
            WHEN object_type IS NOT NULL AND event_type = object_type || '.closed'
            THEN duration_ms
            ELSE 0
          END
        ), 0)::bigint AS visible_duration_ms
      FROM scoped
    `.execute(this.db)

    return result.rows[0]
  }
}

export const activityEventService = new ActivityEventService()
