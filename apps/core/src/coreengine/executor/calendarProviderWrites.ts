import { calendarWritableSql } from '../../services/calendarWriteAccess'
import { microsoftCalendarIdType } from '../../services/microsoftCalendarIdentity'
import { auditLogService } from '../../services/logging/AuditLogService'
import { randomUUID } from 'node:crypto'
import { getDatabase } from '../../config/database'
import { calendarService, type UpdateEventData } from '../../services/CalendarService'
import {
  integrationAccountService,
  type IntegrationAccountRecord,
} from '../../services/IntegrationAccountService'
import {
  defaultIntegrationAccountService,
  type DefaultAccountResolution,
} from '../../services/DefaultIntegrationAccountService'
import {
  integrationSyncService,
  type ProviderSyncExecutionResult,
} from '../../services/IntegrationSyncService'
import {
  googleCalendarService,
  type CalendarEvent as GoogleCalendarEvent,
} from '../../services/GoogleCalendarService'
import {
  getMicrosoftCalendarService,
  type CalendarEvent as MicrosoftCalendarEvent,
  type MicrosoftCalendarTarget,
} from '../../services/MicrosoftCalendarService'
import {
  revalidateGoogleSeriesCleanup,
  verifyGoogleSeriesCleanup,
  type PreparedGoogleSeriesCleanup,
} from '../../services/googleCalendarCleanup'
export {
  prepareGoogleSeriesCleanup,
  executeGoogleSeriesCleanup,
  isGoogleSeriesCleanupCurrent,
  canReadGoogleSeriesReceipt,
  reconcileGoogleSeriesCleanup,
  type PreparedGoogleSeriesCleanup,
} from '../../services/googleCalendarCleanup'
import { OperationError } from '../../utils/errors'
import type { ResolvedCoreContext } from '../types'
import type { CoreActionPlan } from '../planner/actionSchemas'

type CalendarWriteAction = Extract<
  CoreActionPlan['actions'][number],
  { type: 'calendar.event.create' | 'calendar.event.update' | 'calendar.event.cancel' }
>

type CalendarProvider = 'google' | 'microsoft'
type CalendarAccount = IntegrationAccountRecord & { provider: CalendarProvider }

interface CalendarContainerRecord {
  id: string
  source_account_id: string
  source_provider: string
  source_container_id: string
  name: string
}

interface OwnedCalendarEventRecord {
  id: string
  source_provider: string
  source_account_id: string
  source_object_id: string
  calendar_container_id: string | null
  title: string | null
  description: string | null
  location: string | null
  is_all_day: boolean
  start_time: Date | null
  end_time: Date | null
  status: string
}

interface CalendarWriteAttendee {
  email: string
  name?: string
  required?: boolean
}

interface CalendarEventCreatePayload {
  calendar_id?: string
  recurrence_rule?: string
  time_zone?: string
  title: string
  description?: string | null
  location?: string | null
  start_time: string
  end_time: string
  all_day?: boolean
  attendees?: CalendarWriteAttendee[]
}

export interface CreatedCalendarEventProjection {
  title: string
  description: string | null
  location: string | null
  startTime: Date
  endTime: Date
  allDay: boolean
  status: 'confirmed' | 'tentative' | 'cancelled'
  conference: unknown
  reminderPolicy?: GoogleCalendarEvent['reminder_policy']
  attendees: Array<{
    email: string
    name: string | null
    role: string | null
    responseStatus: string | null
    isOrganizer: boolean
  }>
}

export interface ProjectCreatedCalendarEventInput {
  tenantId: string
  userId: string
  provider: CalendarProvider
  accountId: string
  providerEventId: string
  calendarContainerId: string | null
  event: CreatedCalendarEventProjection
}

interface CalendarEventUpdatePayload {
  event_id: string
  title?: string
  description?: string | null
  location?: string | null
  start_time?: string
  end_time?: string
  all_day?: boolean
  attendees?: CalendarWriteAttendee[]
}

export interface CalendarProviderWriteResult {
  type: `calendar.event.${'create' | 'update' | 'cancel'}.result`
  provider: CalendarProvider | 'caldav' | 'sara'
  decision_revision?: string
  series_verified?: boolean
  reminder_policy?: GoogleCalendarEvent['reminder_policy']
  provider_event_id: string
  status: 'confirmed' | 'cancelled'
  selection_source?: 'default_account_resolution' | 'explicit_calendar'
  projection_sync: {
    success: boolean
    synced_count: number
    errors: string[]
  }
}

export interface CalendarProviderWritePorts {
  listAccounts(tenantId: string, userId: string): Promise<IntegrationAccountRecord[]>
  resolveDefaultCalendarAccount(tenantId: string, userId: string): Promise<DefaultAccountResolution>
  listContainers(input: {
    tenantId: string
    userId: string
    accountId?: string
    containerId?: string
  }): Promise<CalendarContainerRecord[]>
  findOwnedEvent(input: {
    tenantId: string
    userId: string
    eventId: string
  }): Promise<OwnedCalendarEventRecord | null>
  getAccessToken(account: IntegrationAccountRecord): Promise<string>
  createGoogle(
    token: string,
    event: Partial<GoogleCalendarEvent>,
    calendarId: string,
    idempotencyKey: string
  ): Promise<GoogleCalendarEvent>
  directGoogleAudience(token: string, calendarId: string, eventId: string): Promise<{ etag: string; guests: boolean }>
  updateGoogle(
    token: string,
    eventId: string,
    event: Partial<GoogleCalendarEvent>,
    calendarId: string,
    ifMatch: string
  ): Promise<GoogleCalendarEvent>
  deleteGoogle(token: string, eventId: string, calendarId: string, ifMatch?: string): Promise<void>
  createMicrosoft(
    token: string,
    event: Partial<MicrosoftCalendarEvent>,
    target: MicrosoftCalendarTarget,
    idempotencyKey: string,
    seriesOwner?: { tenantId: string; userId: string; accountId: string }
  ): Promise<MicrosoftCalendarEvent>
  updateMicrosoft(
    token: string,
    eventId: string,
    event: Partial<MicrosoftCalendarEvent>,
    target: MicrosoftCalendarTarget
  ): Promise<MicrosoftCalendarEvent>
  deleteMicrosoft(token: string, eventId: string, target: MicrosoftCalendarTarget): Promise<void>
  projectUpdatedEvent(input: {
    tenantId: string
    userId: string
    eventId: string
    changes: UpdateEventData
  }): Promise<void>
  projectCreatedEvent(input: ProjectCreatedCalendarEventInput): Promise<void>
  microsoftSeriesProjected?(tenantId: string, userId: string, accountId: string, calendarId: string, masterId: string): Promise<boolean>
  projectDeletedEvent(input: { tenantId: string; userId: string; eventId: string }): Promise<void>
  syncCalendar(input: {
    tenantId: string
    userId: string
    provider: CalendarProvider
    accountId: string
  }): Promise<ProviderSyncExecutionResult>
}

export async function projectCreatedCalendarEvent(
  input: ProjectCreatedCalendarEventInput,
  database: ReturnType<typeof getDatabase>
): Promise<void> {
  const { tenantId, userId, provider, accountId, providerEventId, calendarContainerId, event } =
    input
  if (!providerEventId.trim()) throw new Error('Provider event id is required for projection.')

  await database.transaction().execute(async (trx) => {
    const account = await trx
      .selectFrom('integration_account')
      .select('id')
      .where('id', '=', accountId)
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('provider', '=', provider)
      .where('status', '=', 'active')
      .executeTakeFirst()
    if (!account) throw new Error('Calendar account is no longer available for projection.')

    if (calendarContainerId) {
      const container = await trx
        .selectFrom('external_container')
        .select('id')
        .where('id', '=', calendarContainerId)
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('source_account_id', '=', accountId)
        .where('source_provider', '=', provider)
        .where('product', '=', 'calendar')
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      if (!container) throw new Error('Calendar container is no longer available for projection.')
    }

    const timestamp = new Date()
    const eventValues = {
      id: randomUUID(),
      tenant_id: tenantId,
      user_id: userId,
      source_provider: provider,
      source_account_id: accountId,
      source_object_id: providerEventId,
      ical_uid: null,
      calendar_container_id: calendarContainerId,
      title: event.title.trim() || 'Untitled',
      description: event.description,
      location: event.location,
      is_all_day: event.allDay,
      start_time: event.startTime,
      end_time: event.endTime,
      start_date: null,
      end_date: null,
      status: event.status,
      visibility: 'default' as const,
      recurrence_rule: null,
      recurrence_raw: null,
      series_master_source_object_id: null,
      recurrence_id: null,
      original_start_time: null,
      exdates: null,
      is_cancelled_instance: false,
      conference: event.conference,
      source_etag: null,
      source_last_modified_at: null,
      ingested_at: timestamp,
      updated_at: timestamp,
      deleted_at: null,
      sync_state: 'active',
      raw: provider === 'google' && event.reminderPolicy && event.reminderPolicy.mode !== 'unknown'
        ? { reminders: event.reminderPolicy.mode === 'calendar_defaults'
          ? { useDefault: true } : { useDefault: false, overrides: event.reminderPolicy.effective } }
        : null,
      created_at: timestamp,
    }
    const row = await trx
      .insertInto('calendar_event')
      .values(eventValues as any)
      .onConflict((oc) =>
        oc
          .columns([
            'tenant_id',
            'user_id',
            'source_provider',
            'source_account_id',
            'source_object_id',
          ])
          .doUpdateSet({
            calendar_container_id: eventValues.calendar_container_id,
            title: eventValues.title,
            description: eventValues.description,
            location: eventValues.location,
            is_all_day: eventValues.is_all_day,
            start_time: eventValues.start_time,
            end_time: eventValues.end_time,
            status: eventValues.status,
            visibility: eventValues.visibility,
            conference: eventValues.conference,
            ingested_at: timestamp,
            updated_at: timestamp,
            deleted_at: null,
            sync_state: 'active',
          })
      )
      .returning('id')
      .executeTakeFirstOrThrow()

    await auditLogService.logPrincipalMailProvenance(trx, {
      tenantId, tableName: 'calendar_event', recordPk: row.id,
    })

    await trx.deleteFrom('calendar_attendee').where('calendar_event_id', '=', row.id).execute()
    for (const attendee of event.attendees) {
      if (!attendee.email.trim()) continue
      await trx
        .insertInto('calendar_attendee')
        .values({
          calendar_event_id: row.id,
          name: attendee.name,
          email: attendee.email,
          role: attendee.role,
          response_status: attendee.responseStatus,
          is_organizer: attendee.isOrganizer,
          is_self: false,
        })
        .onConflict((oc) =>
          oc.columns(['calendar_event_id', 'email']).doUpdateSet({
            name: attendee.name,
            role: attendee.role,
            response_status: attendee.responseStatus,
            is_organizer: attendee.isOrganizer,
            is_self: false,
          })
        )
        .execute()
    }
  })
}

function defaultPorts(): CalendarProviderWritePorts {
  return {
    listAccounts: (tenantId, userId) =>
      integrationAccountService.getActiveAccounts(tenantId, userId),
    resolveDefaultCalendarAccount: (tenantId, userId) =>
      defaultIntegrationAccountService.resolveDefaultAccount(tenantId, userId, 'calendar'),
    listContainers: async ({ tenantId, userId, accountId, containerId }) => {
      let query = getDatabase()
        .selectFrom('external_container')
        .select(['id', 'source_account_id', 'source_provider', 'source_container_id', 'name'])
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('product', '=', 'calendar')
        .where('deleted_at', 'is', null)
      if (accountId) query = query.where('source_account_id', '=', accountId)
      if (containerId) query = query.where('id', '=', containerId)
      return query.execute()
    },
    findOwnedEvent: ({ tenantId, userId, eventId }) =>
      getDatabase()
        .selectFrom('calendar_event')
        .select([
          'id',
          'source_provider',
          'source_account_id',
          'source_object_id',
          'calendar_container_id',
          'title',
          'description',
          'location',
          'is_all_day',
          'start_time',
          'end_time',
          'status',
        ])
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('id', '=', eventId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
        .then((row) => row ?? null),
    getAccessToken: (account) => integrationAccountService.getValidAccessToken(account),
    createGoogle: (token, event, calendarId, idempotencyKey) =>
      googleCalendarService.createEvent(token, event, calendarId, { idempotencyKey }),
    directGoogleAudience: (token, calendarId, eventId) =>
      googleCalendarService.directWriteAudience(token, calendarId, eventId),
    updateGoogle: (token, eventId, event, calendarId, ifMatch) =>
      googleCalendarService.updateEvent(token, eventId, event, calendarId, ifMatch),
    deleteGoogle: (token, eventId, calendarId, ifMatch) =>
      googleCalendarService.deleteEvent(token, eventId, calendarId, ifMatch),
    createMicrosoft: (token, event, target, idempotencyKey, owner) =>
      getMicrosoftCalendarService().createEvent(token, event, target, {
        idempotencyKey,
        authorizeSeriesCalendar: async calendarId => !!owner && !!await getDatabase()
          .selectFrom('external_container as ec').innerJoin('integration_account as ia','ia.id','ec.source_account_id')
          .select('ec.id').where('ec.tenant_id','=',owner.tenantId).where('ec.user_id','=',owner.userId)
          .where('ec.source_provider','=','microsoft').where('ec.source_account_id','=',owner.accountId)
          .where('ec.product','=','calendar').where('ec.container_type','=','calendar')
          .where('ec.source_container_id','=',calendarId).where(calendarWritableSql()).executeTakeFirst(),
      }),
    microsoftSeriesProjected: async (tenantId,userId,accountId,calendarId,masterId) => !!await getDatabase()
      .selectFrom('calendar_event as e').innerJoin('external_container as c','c.id','e.calendar_container_id')
      .select('e.id').where('e.tenant_id','=',tenantId).where('e.user_id','=',userId)
      .where('c.tenant_id','=',tenantId).where('c.user_id','=',userId).where('c.source_account_id','=',accountId)
      .where('c.source_container_id','=',calendarId).where('e.source_provider','=','microsoft')
      .where('e.source_account_id','=',accountId).where('e.series_master_source_object_id','=',masterId)
      .where('e.deleted_at','is',null).where('e.status','!=','cancelled').where('e.sync_state','!=','tombstoned')
      .executeTakeFirst(),
    updateMicrosoft: (token, eventId, event, target) =>
      getMicrosoftCalendarService().updateEvent(token, eventId, event, target),
    deleteMicrosoft: (token, eventId, target) =>
      getMicrosoftCalendarService().deleteEvent(token, eventId, target),
    projectUpdatedEvent: async ({ tenantId, userId, eventId, changes }) => {
      await calendarService.update(tenantId, userId, eventId, changes)
    },
    projectCreatedEvent: (input) => projectCreatedCalendarEvent(input, getDatabase()),
    projectDeletedEvent: ({ tenantId, userId, eventId }) =>
      calendarService.delete(tenantId, userId, eventId),
    syncCalendar: async ({ tenantId, userId, provider, accountId }) => {
      const request = await integrationSyncService.getProfileBackedRequest(
        tenantId,
        userId,
        provider,
        {
          account_scope: 'connected_account',
          selected_account_id: accountId,
          products: ['calendar'],
          dry_run: false,
        }
      )
      return integrationSyncService.runProviderSync({
        tenantId,
        userId,
        provider,
        request,
        trigger: 'manual',
        connectedAccountId: accountId,
      })
    },
  }
}

function isCalendarProvider(value: string): value is CalendarProvider {
  return value === 'google' || value === 'microsoft'
}

function activeCalendarAccounts(accounts: IntegrationAccountRecord[]): CalendarAccount[] {
  return accounts.filter(
    (account): account is CalendarAccount =>
      isCalendarProvider(account.provider) &&
      account.status === 'active' &&
      account.enabled_products.calendar === true
  )
}

function eventAttendees(attendees: CalendarWriteAttendee[] | undefined) {
  return attendees?.map((attendee) => ({
    email: attendee.email,
    name: attendee.name,
    is_required: attendee.required !== false,
    response_status: 'needs_action' as const,
    is_organizer: false,
  }))
}

function providerCreateEvent(payload: CalendarEventCreatePayload) {
  return {
    title: payload.title,
    ...(payload.recurrence_rule ? { recurrence_rule: payload.recurrence_rule, time_zone: payload.time_zone } : {}),
    description: payload.description ?? undefined,
    location: payload.location ?? undefined,
    start_time: new Date(payload.start_time),
    end_time: new Date(payload.end_time),
    all_day: payload.all_day ?? false,
    status: 'confirmed' as const,
    ...(payload.attendees ? { attendees: eventAttendees(payload.attendees) } : {}),
  }
}

function providerUpdateEvent(
  payload: CalendarEventUpdatePayload,
  existing: OwnedCalendarEventRecord
) {
  const event: Record<string, unknown> = {}
  if (payload.title !== undefined) event.title = payload.title
  if (payload.description !== undefined) event.description = payload.description ?? undefined
  if (payload.location !== undefined) event.location = payload.location ?? undefined
  if (payload.start_time !== undefined) event.start_time = new Date(payload.start_time)
  if (payload.end_time !== undefined) event.end_time = new Date(payload.end_time)
  if (payload.all_day !== undefined) event.all_day = payload.all_day
  else if (payload.start_time !== undefined || payload.end_time !== undefined) {
    event.all_day = existing.is_all_day
  }
  if (payload.attendees !== undefined) event.attendees = eventAttendees(payload.attendees)
  return event
}

function rejectNotFound(): never {
  // Do not disclose whether another tenant or user owns the requested object.
  throw new OperationError('Calendar event or calendar was not found.', 'NOT_FOUND', 404)
}

async function resolveCreateTarget(
  ports: CalendarProviderWritePorts,
  input: { tenantId: string; userId: string; calendarId?: string }
): Promise<{
  account: CalendarAccount
  calendarId: string | null
  calendarContainerId: string | null
  selectionSource: 'default_account_resolution' | 'explicit_calendar'
} | { davContainerId: string }> {
  const accounts = activeCalendarAccounts(await ports.listAccounts(input.tenantId, input.userId))
  if (input.calendarId) {
    const rows = await ports.listContainers({
      tenantId: input.tenantId,
      userId: input.userId,
      containerId: input.calendarId,
    })
    const container = rows[0]
    if (rows.length === 1 && container?.source_provider === 'caldav' && container.id === input.calendarId)
      return { davContainerId: container.id }
    if (!container || rows.length !== 1 || !isCalendarProvider(container.source_provider)) {
      return rejectNotFound()
    }
    const account = accounts.find(
      (candidate) =>
        candidate.id === container.source_account_id &&
        candidate.provider === container.source_provider
    )
    if (!account) return rejectNotFound()
    return {
      account,
      calendarId: container.source_container_id,
      calendarContainerId: container.id,
      selectionSource: 'explicit_calendar',
    }
  }

  if (accounts.length === 0) {
    throw new OperationError(
      'Connect a Google or Microsoft calendar before creating an event.',
      'INTEGRATION_NOT_CONNECTED',
      409
    )
  }

  const defaultAccount = await ports.resolveDefaultCalendarAccount(input.tenantId, input.userId)
  const account =
    defaultAccount.state === 'available'
      ? accounts.find((candidate) => candidate.id === defaultAccount.account.id)
      : undefined
  if (!account) {
    throw new OperationError(
      'No default calendar account is set or available. Ask which connected calendar to use, then offer to save that choice in Personal Connections: /account/connections#default-accounts.',
      'CALENDAR_SELECTION_REQUIRED',
      409
    )
  }

  // With no calendar explicitly selected by the owner, use the connected
  // account's provider primary calendar. A model-proposed calendar ref is not
  // authority to select a different calendar.
  return {
    account,
    calendarId: null,
    calendarContainerId: null,
    selectionSource: 'default_account_resolution',
  }
}

async function resolveExistingTarget(
  ports: CalendarProviderWritePorts,
  input: { tenantId: string; userId: string; eventId: string }
): Promise<{
  account: CalendarAccount
  event: OwnedCalendarEventRecord
  calendarId: string | null
}> {
  const event = await ports.findOwnedEvent(input)
  if (!event || !isCalendarProvider(event.source_provider) || !event.source_object_id.trim()) {
    return rejectNotFound()
  }
  const accounts = activeCalendarAccounts(await ports.listAccounts(input.tenantId, input.userId))
  const account = accounts.find(
    (candidate) =>
      candidate.id === event.source_account_id && candidate.provider === event.source_provider
  )
  if (!account) return rejectNotFound()

  let calendarId: string | null = null
  if (event.calendar_container_id) {
    const containers = await ports.listContainers({
      tenantId: input.tenantId,
      userId: input.userId,
      accountId: account.id,
      containerId: event.calendar_container_id,
    })
    if (containers.length !== 1 || containers[0]!.source_provider !== account.provider) {
      return rejectNotFound()
    }
    calendarId = containers[0]!.source_container_id
  }
  return { account, event, calendarId }
}

function projectionSyncSummary(result: ProviderSyncExecutionResult) {
  return {
    success: result.success && result.results.calendar?.success === true,
    synced_count: result.results.calendar?.synced_count ?? 0,
    errors: result.results.calendar?.errors ?? result.errors ?? [],
  }
}

export async function executeCalendarProviderWrite(input: {
  context: ResolvedCoreContext
  action: CalendarWriteAction
  approvedCalendarDecision?: import('../../services/calendarDecision').CalendarDecision
  approvedCalendarCleanup?: PreparedGoogleSeriesCleanup
  idempotencyKey: string
  ports?: CalendarProviderWritePorts
}): Promise<CalendarProviderWriteResult> {
  const { context, action } = input
  if (
    context.principal.type !== 'human' ||
    context.actor.type !== 'user' ||
    context.principal.id !== context.actor.id
  ) {
    throw new OperationError(
      'Calendar event changes require the authenticated owner as the CoreEngine principal.',
      'FORBIDDEN',
      403
    )
  }
  if (!input.idempotencyKey || input.idempotencyKey.trim().length < 8) {
    throw new OperationError(
      'Calendar event changes require a durable CoreEngine step idempotency key.',
      'VALIDATION_ERROR',
      400
    )
  }

  // This is the sole production calendar provider writer. Approval for outbound mail
  // does not authorize calendar invitations; never trust flags in action payloads.
  if ((action.type === 'calendar.event.create' &&
      Array.isArray(action.payload.attendees) && action.payload.attendees.length > 0) ||
      (action.type === 'calendar.event.update' && action.payload.attendees !== undefined)) {
    throw new OperationError(
      'Kalenderteilnehmer benötigen eine ausdrückliche Freigabe über die Freigabekarte.',
      'CONFIRMATION_REQUIRED',
      403
    )
  }

  const ports = input.ports ?? defaultPorts()
  const tenantId = context.tenant_id
  const userId = context.principal.id
  let account: CalendarAccount
  let providerEventId: string
  let status: 'confirmed' | 'cancelled' = 'confirmed'
  let reminderPolicy: GoogleCalendarEvent['reminder_policy']
  let exactProjectionApplied = false
  let createCalendarContainerId: string | null = null
  let selectionSource: CalendarProviderWriteResult['selection_source']

  if (action.type === 'calendar.event.update' && action.payload.prepared_effect) {
    const grant = input.approvedCalendarDecision
    const effect = action.payload.prepared_effect
    if (!grant || grant.tenantId !== tenantId || grant.userId !== userId ||
        grant.target.request.eventId !== action.payload.event_id || grant.revision !== effect.revision ||
        grant.target.request.action !== effect.action || grant.target.request.scope !== effect.scope ||
        Object.keys(action.payload).length !== 2)
      throw new OperationError('CALENDAR_APPROVAL_REQUIRED', 'FORBIDDEN', 403)
    const { dispatchCalendarDecision } = await import('../../services/calendarDecision')
    const verified = await dispatchCalendarDecision({ db: getDatabase(), tenantId, userId }, grant, input.idempotencyKey)
    const { evidence } = grant.target
    return { type: 'calendar.event.update.result', provider: evidence.provider,
      provider_event_id: effect.scope === 'occurrence' ? evidence.eventId : evidence.masterId,
      decision_revision: grant.revision, status: ['remove_copy', 'cancel'].includes(effect.action) || grant.target.request.edit === null ? 'cancelled' : 'confirmed',
      projection_sync: { success: verified, synced_count: verified ? 1 : 0, errors: verified ? [] : ['CALENDAR_UNCERTAIN'] } }
  }

  if (action.type === 'calendar.event.cancel' && action.payload.whole_series) {
    const prepared = input.approvedCalendarCleanup
    const { master_id, revision } = action.payload.whole_series
    if (!prepared || prepared.target.eventId !== action.payload.event_id ||
        prepared.target.seriesId !== master_id || prepared.target.revision !== revision) {
      throw new OperationError('CALENDAR_APPROVAL_REQUIRED', 'FORBIDDEN', 403)
    }
    const scope = { tenantId, userId, db: getDatabase(), prepared }
    const { token, value } = await revalidateGoogleSeriesCleanup(scope).catch(error => {
      if (error instanceof OperationError) throw error
      throw new OperationError('CALENDAR_SOURCE_UNAVAILABLE', 'STALE_SOURCE', 409)
    })
    try {
      await ports.deleteGoogle(token, value.seriesId, value.calendarId, value.masterEtag)
    } catch (error) {
      const http = (error as { status?: number })?.status
      if (http === 412) throw new OperationError('CALENDAR_CHANGED', 'STALE_SOURCE', 409)
      if (http && http >= 400 && http < 500 && ![404, 408, 410].includes(http))
        throw new OperationError('CALENDAR_REJECTED', 'PROVIDER_REJECTED', 409)
      // A transport failure can follow a committed delete. Reconcile, never dispatch twice.
      if (!await verifyGoogleSeriesCleanup(scope, token, true).catch(() => false))
        throw new OperationError('CALENDAR_UNCERTAIN', 'WRITE_OUTCOME_UNCERTAIN', 502)
    }
    let verified = false
    let synced = 0
    try {
      const sync = projectionSyncSummary(await ports.syncCalendar({
        tenantId, userId, provider: 'google', accountId: value.accountId,
      }))
      synced = sync.synced_count
      verified = await verifyGoogleSeriesCleanup(scope, token)
    } catch {
      // The master is gone or its deletion was accepted. Report incomplete verification, never replay.
    }
    return {
      type: 'calendar.event.cancel.result', provider: 'google', provider_event_id: value.seriesId,
      status: 'cancelled', projection_sync: { success: verified, synced_count: synced,
        errors: verified ? [] : ['Google series and local calendar could not both be verified.'] },
    }
  }

  if (action.type === 'calendar.event.create') {
    const payload = action.payload as CalendarEventCreatePayload
    const target = await resolveCreateTarget(ports, {
      tenantId,
      userId,
      calendarId: payload.calendar_id,
    })
    if ('davContainerId' in target) {
      const { createDavEvent } = await import('../../services/calendarDavDecision')
      return createDavEvent({ db: getDatabase(), tenantId, userId, containerId: target.davContainerId,
        idempotencyKey: input.idempotencyKey }, payload)
    }
    account = target.account
    if (payload.recurrence_rule || payload.time_zone) {
      if (!payload.recurrence_rule || (!payload.all_day && !payload.time_zone))
        throw new OperationError('Calendar series require a recurrence rule and a time zone for timed events.', 'VALIDATION_ERROR', 400)
      if (payload.time_zone) new Intl.DateTimeFormat('en', { timeZone: payload.time_zone })
    }
    createCalendarContainerId = target.calendarContainerId
    selectionSource = target.selectionSource
    const token = await ports.getAccessToken(account)
    const event = providerCreateEvent(payload)
    const created =
      account.provider === 'google'
        ? await ports.createGoogle(
            token,
            event,
            target.calendarId ?? 'primary',
            input.idempotencyKey
          )
        : await ports.createMicrosoft(
            token,
            event,
            {
              userId: account.provider_account_id,
              ...(microsoftCalendarIdType(account) === 'restImmutableEntryId' ? { idType: 'restImmutableEntryId' as const } : {}),
              calendarId: target.calendarId,
            },
            input.idempotencyKey,
            ...(payload.recurrence_rule ? [{ tenantId, userId, accountId:account.id }] as const : [])
          )
    providerEventId = created.provider_event_id || created.id
    if (account.provider === 'google') reminderPolicy = (created as GoogleCalendarEvent).reminder_policy
    // Series heads are not occurrences. Only the canonical sync expands and projects them.
    if (payload.recurrence_rule) {
      const projection = await ports.syncCalendar({ tenantId, userId, provider: account.provider, accountId: account.id })
        .then(projectionSyncSummary).catch(() => ({
          success: false, synced_count: 0, errors: ['Series was created. Sync pending.'],
        }))
      if (account.provider === 'microsoft') {
        const series = created as MicrosoftCalendarEvent
        const local = projection.success && series.series_calendar_id && await ports.microsoftSeriesProjected?.(
          tenantId,userId,account.id,series.series_calendar_id,providerEventId).catch(() => false)
        if (!series.series_verified || !local) {
          projection.success = false
          projection.errors = [...projection.errors,
            ...(!series.series_verified ? ['Outlook acknowledged creation. The exact master and schedule are not verified.'] : []),
            ...(!local ? ['The new series is not confirmed in the local calendar projection.'] : [])]
        }
        return { type:'calendar.event.create.result',provider:'microsoft',provider_event_id:providerEventId,
          status:'confirmed',selection_source:selectionSource,series_verified:series.series_verified === true,projection_sync:projection }
      }
      return { type: 'calendar.event.create.result', provider: 'google', provider_event_id: providerEventId,
        status: 'confirmed', selection_source: selectionSource, reminder_policy: reminderPolicy, projection_sync: projection }
    }
    try {
      await ports.projectCreatedEvent({
        tenantId,
        userId,
        provider: account.provider,
        accountId: account.id,
        providerEventId,
        calendarContainerId: createCalendarContainerId,
        event: {
          title: created.title,
          description: created.description ?? null,
          location: created.location ?? null,
          startTime: created.start_time,
          endTime: created.end_time,
          allDay: created.all_day,
          status: created.status,
          conference: created.conference_data ?? null,
          ...(reminderPolicy ? { reminderPolicy } : {}),
          attendees: (created.attendees ?? []).map((attendee) => ({
            email: attendee.email,
            name: attendee.name ?? null,
            role: attendee.is_required === false ? 'optional' : 'required',
            responseStatus: attendee.response_status,
            isOrganizer: attendee.is_organizer,
          })),
        },
      })
      exactProjectionApplied = true
    } catch {
      // The provider write has committed; full sync remains the fallback repair path.
    }
  } else {
    const payload = action.payload as CalendarEventUpdatePayload
    const target = await resolveExistingTarget(ports, {
      tenantId,
      userId,
      eventId: payload.event_id,
    })
    account = target.account
    const token = await ports.getAccessToken(account)
    providerEventId = target.event.source_object_id
    const audience = account.provider === 'google'
      ? await ports.directGoogleAudience(token, target.calendarId ?? 'primary', providerEventId) : null
    if (audience?.guests)
      throw new OperationError('GOOGLE_GUEST_APPROVAL_REQUIRED', 'CONFIRMATION_REQUIRED', 403)

    if (action.type === 'calendar.event.update') {
      const patch = providerUpdateEvent(payload, target.event)
      if (account.provider === 'google') {
        reminderPolicy = (await ports.updateGoogle(token, providerEventId, patch, target.calendarId ?? 'primary', audience!.etag)).reminder_policy
      } else {
        await ports.updateMicrosoft(token, providerEventId, patch, {
          userId: account.provider_account_id,
          ...(microsoftCalendarIdType(account) === 'restImmutableEntryId' ? { idType: 'restImmutableEntryId' as const } : {}),
          calendarId: target.calendarId,
        })
      }
      // A full account sync may stop at its page/time budget before it reaches this
      // calendar. For an update without attendee changes, mirror the confirmed
      // provider write through the existing owner-scoped CalendarService now.
      if (payload.attendees === undefined) {
        const changes: UpdateEventData = {
          ...(payload.title !== undefined ? { title: payload.title } : {}),
          ...(payload.description !== undefined ? { description: payload.description } : {}),
          ...(payload.location !== undefined ? { location: payload.location } : {}),
          ...(payload.start_time !== undefined ? { start_time: new Date(payload.start_time) } : {}),
          ...(payload.end_time !== undefined ? { end_time: new Date(payload.end_time) } : {}),
          ...(payload.all_day !== undefined ? { all_day: payload.all_day } : {}),
        }
        try {
          await ports.projectUpdatedEvent({ tenantId, userId, eventId: target.event.id, changes })
          exactProjectionApplied = true
        } catch {
          // The provider write has committed; a later sync can repair the local view.
        }
      }
    } else {
      if (account.provider === 'google') {
        await ports.deleteGoogle(token, providerEventId, target.calendarId ?? 'primary', audience!.etag)
      } else {
        await ports.deleteMicrosoft(token, providerEventId, {
          userId: account.provider_account_id,
          ...(microsoftCalendarIdType(account) === 'restImmutableEntryId' ? { idType: 'restImmutableEntryId' as const } : {}),
          calendarId: target.calendarId,
        })
      }
      status = 'cancelled'
      try {
        await ports.projectDeletedEvent({ tenantId, userId, eventId: target.event.id })
        exactProjectionApplied = true
      } catch {
        // The provider delete has committed; a later sync can repair the local view.
      }
    }
  }

  let projectionSync: CalendarProviderWriteResult['projection_sync'] = {
    success: false,
    synced_count: 0,
    errors: ['Provider write succeeded; calendar projection sync has not completed.'],
  }
  if (exactProjectionApplied) {
    projectionSync = { success: true, synced_count: 1, errors: [] }
  } else {
    try {
      projectionSync = projectionSyncSummary(
        await ports.syncCalendar({
          tenantId,
          userId,
          provider: account.provider,
          accountId: account.id,
        })
      )
      if (action.type === 'calendar.event.create' && projectionSync.success) {
        projectionSync = {
          ...projectionSync,
          success: false,
          errors: [
            'Provider event was created, but the exact event projection could not be confirmed; sync counts do not identify the created event.',
          ],
        }
      }
    } catch {
      // Do not report a successful provider mutation as failed: retrying a create could invite twice.
      projectionSync = {
        success: false,
        synced_count: 0,
        errors: ['Provider write succeeded; calendar projection sync is pending.'],
      }
    }
  }

  return {
    type: `${action.type}.result`,
    provider: account.provider,
    provider_event_id: providerEventId,
    status,
    ...(selectionSource ? { selection_source: selectionSource } : {}),
    ...(reminderPolicy ? { reminder_policy: reminderPolicy } : {}),
    projection_sync: projectionSync,
  }
}
