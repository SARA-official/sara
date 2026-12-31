import { sql } from 'kysely'
import { randomUUID } from 'node:crypto'
import { calendarWriteIdempotencyKey, type CalendarWriteToolName } from '../../../../coreengine/idempotency/calendarWriteIdempotencyKey'
import { calendarAccessibleSql, effectiveCalendarSettings } from '../../../../services/CalendarOwnerSettings'
import { coreEngine } from '../../../../coreengine/coreEngine'
import type { IntegrationProvider } from '../../../../services/IntegrationAccountService'
import { defaultIntegrationAccountService } from '../../../../services/DefaultIntegrationAccountService'
import {
  executionError,
  validationError,
  type CanonicalAgentExecutorContext,
  type CanonicalAgentExecutorInput,
} from './shared'
import { resolveCalendarEventId, resolveCalendarIds } from './references'
import { resolveDefaultCalendarId } from './calendarTools'
import { readProactiveOperationBindings } from '../../../../services/ProactivePolicy'
import { hasPlannerQuestionTurnSource } from '../../../../services/chat/PlannerQuestionCarrier'
import { OperationError } from '../../../../utils/errors'
import { formatStructuredError } from './errors'

function containsLiteralMention(source: string, value: string): boolean {
  const normalizedSource = source.normalize('NFKC').toLowerCase()
  const normalizedValue = value.normalize('NFKC').trim().toLowerCase()
  if (normalizedValue.length < 3) return false

  const escapedValue = normalizedValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^\\p{L}\\p{N}_])${escapedValue}(?=$|[^\\p{L}\\p{N}_])`, 'u').test(
    normalizedSource
  )
}

const genericCalendarProviderNames = [
  'caldav',
  'google',
  'google calendar',
  'google kalender',
  'microsoft',
  'microsoft calendar',
  'microsoft 365',
  'office 365',
  'outlook',
  'outlook calendar',
  'ms365',
  'ms 365',
]

type CurrentUserCalendarSelection = 'concrete_calendar' | 'named_mismatch' | 'provider_only' | 'none'

async function resolveCurrentUserCalendarSelection(
  ctx: CanonicalAgentExecutorContext,
  calendarId: string | undefined
): Promise<CurrentUserCalendarSelection> {
  const { input } = ctx
  const runtime = input.runtime
  if (!input.userId || !runtime?.chatTurnId || !runtime.chatThreadId || !runtime.sourceMessageId) {
    throw new Error('Current owner message identity is unavailable.')
  }

  const [message, calendars] = await Promise.all([
    ctx.db
      .selectFrom('chat_turn as turn')
      .innerJoin('chat_messages as message', 'message.id', 'turn.user_message_id')
      .select('message.content')
      .where('turn.id', '=', runtime.chatTurnId)
      .where('turn.tenant_id', '=', input.tenantId)
      .where('turn.requested_by_user_id', '=', input.userId)
      .where('turn.thread_id', '=', runtime.chatThreadId)
      .where('turn.user_message_id', '=', runtime.sourceMessageId)
      .where('message.thread_id', '=', runtime.chatThreadId)
      .where('message.role', '=', 'user')
      .executeTakeFirst(),
    ctx.db
      .selectFrom('external_container as calendar')
      .innerJoin('integration_account as account', (join) =>
        join
          .onRef('account.id', '=', 'calendar.source_account_id')
          .onRef('account.tenant_id', '=', 'calendar.tenant_id')
          .onRef('account.user_id', '=', 'calendar.user_id')
          .on(sql<boolean>`account.provider = calendar.source_provider::text`)
      )
      .select([
        'calendar.id', 'calendar.name as calendar_name', 'calendar.owner_settings', 'calendar.sync_state',
        'account.status', 'account.enabled_products', 'account.account_label', 'account.account_email',
      ])
      .where('calendar.tenant_id', '=', input.tenantId)
      .where('calendar.user_id', '=', input.userId)
      .where('calendar.product', '=', 'calendar')
      .where('calendar.container_type', '=', 'calendar')
      .where('calendar.deleted_at', 'is', null)
      .where('account.deleted_at', 'is', null)
      .where('calendar.source_provider', 'in', ['google', 'microsoft', 'caldav'])
      .where(calendarAccessibleSql('calendar'))
      .execute(),
  ])

  if (typeof message?.content !== 'string' || (calendarId && !calendars.some(c => c.id === calendarId))) {
    throw new Error('Current owner message or selected calendar could not be verified.')
  }
  // An event title, place or note can itself contain a calendar name. Only a
  // separate literal mention may authorize routing, never the model payload.
  let messageContent = message.content.normalize('NFKC').toLowerCase()
  const event = ctx.parsed.data as Record<string, unknown>
  for (const field of [event.title, event.location, event.description]) {
    if (typeof field === 'string' && field.trim())
      messageContent = messageContent.replace(field.normalize('NFKC').trim().toLowerCase(), ' ')
  }
  // A connected calendar can literally be named "Calendar". The provider
  // phrase "Google Calendar" and machine field calendar_ref are not its name.
  const destinationText = messageContent.replace(/\b(?:google|microsoft|outlook)\s+(?:calendar|kalender)\b/gu, ' ')
  const mentioned = (candidate: string | null) => !!candidate &&
    !genericCalendarProviderNames.includes(candidate.normalize('NFKC').trim().toLowerCase()) &&
    containsLiteralMention(/^(calendar|kalender)$/iu.test(candidate.trim()) ? destinationText : messageContent, candidate)
  const choices = calendars.map(calendar => {
    const settings = effectiveCalendarSettings({ name: calendar.calendar_name, owner_settings: calendar.owner_settings })
    return {
      id: calendar.id,
      enabled: settings.enabled && calendar.status === 'active' && calendar.enabled_products.calendar &&
        calendar.sync_state !== 'tombstoned',
      named: mentioned(settings.display_name) || mentioned(calendar.calendar_name),
      account: mentioned(calendar.account_label) || mentioned(calendar.account_email),
    }
  })
  // The concrete destination wins over an account shared by several calendars.
  // Never reinterpret a missing or conflicting ref as an implicit default.
  const named = choices.filter(c => c.named)
  const accounts = choices.filter(c => c.account)
  const selected = choices.find(c => c.id === calendarId)
  if (named.length) {
    const matches = accounts.length ? named.filter(c => c.account) : named
    return matches.length === 1 && matches[0] === selected && selected?.enabled
      ? 'concrete_calendar' : 'named_mismatch'
  }
  if (accounts.length) return selected?.account && selected.enabled ? 'concrete_calendar' : 'named_mismatch'
  if (selected && !selected.enabled) return 'named_mismatch'

  const mentionedProviders = new Set<IntegrationProvider>(genericCalendarProviderNames
    .filter((name) => containsLiteralMention(messageContent, name))
    .map((name) => name === 'caldav' ? 'caldav' : name.startsWith('google') ? 'google' : 'microsoft'))
  if (!mentionedProviders.size) return 'none'
  const savedDefault = await defaultIntegrationAccountService.resolveDefaultAccount(
    input.tenantId, input.userId, 'calendar'
  )
  if (savedDefault.state === 'available' && mentionedProviders.size === 1 &&
      mentionedProviders.has(savedDefault.account.provider)) return 'none'
  return 'provider_only'
}

const LOCAL_UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const WORKSPACE_READ_CALENDAR_REF = new RegExp(`^calendar:(${LOCAL_UUID})$`)

/**
 * calendar:<UUID> is the calendar ref workspace_read returns (chat has no calendar lookup tool).
 * The UUID is only a candidate: resolveCurrentUserCalendarSelection verifies it against the
 * requesting owner's own active connected calendars, and Core's provider write resolves it again
 * through the owner-scoped container listing.
 */
function resolveCalendarCreateCalendarId(
  input: CanonicalAgentExecutorInput,
  calendarRef: string
): string | undefined {
  return WORKSPACE_READ_CALENDAR_REF.exec(calendarRef)?.[1] ?? resolveCalendarIds(input, [calendarRef])[0]
}

export function resolveCalendarWriteEventId(
  input: CanonicalAgentExecutorInput,
  eventRef: string
): string | null {
  const localEventId =
    /^calendar_event:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(
      eventRef
    )?.[1]
  return localEventId ?? resolveCalendarEventId(input, eventRef)
}

function normalizeCalendarWritePayload(payload: Record<string, unknown>): Record<string, unknown> {
  const normalized = { ...payload }
  for (const field of ['start_time', 'end_time'] as const) {
    const value = normalized[field]
    if (typeof value === 'string') normalized[field] = new Date(value).toISOString()
  }
  return normalized
}

async function executeCalendarWrite(
  ctx: CanonicalAgentExecutorContext,
  input: {
    toolName: CalendarWriteToolName
    intent: 'calendar.event.create' | 'calendar.event.update' | 'calendar.event.cancel'
    payload: Record<string, unknown>
  }
): Promise<string> {
  const { input: executorInput } = ctx
  if (!executorInput.userId || await hasPlannerQuestionTurnSource(ctx.db, executorInput)) {
    return validationError('Connected calendar writes require the authenticated requesting owner.')
  }
  const idempotencyKey = calendarWriteIdempotencyKey(executorInput, input.toolName)
  if (!idempotencyKey) {
    return validationError(
      'Connected calendar writes require durable session, run, and step identity for idempotency.'
    )
  }

  const result = await coreEngine.execute(
    {
      source: 'chat',
      lane: 'execution',
      tenant_id: executorInput.tenantId,
      actor: { type: 'user', id: executorInput.userId },
      principal_type: 'human',
      principal_id: executorInput.userId,
      active_hat_id: executorInput.runtime?.activeHatId ?? null,
      idempotency_key: idempotencyKey,
      raw_intent: { intent: input.intent, payload: normalizeCalendarWritePayload(input.payload) },
    },
    {
      traceId: randomUUID(),
      authenticatedTenantId: executorInput.tenantId,
      actorContext: {
        traceId: randomUUID(),
        source: 'canonical-agent',
        requestId: null,
        actorType: 'ai_employee',
        actorId: executorInput.agentId,
        tenantId: executorInput.tenantId,
      } as any,
    }
  )

  const output = (Array.isArray(result.data) ? result.data : []).find(
    (item: any) => item && typeof item === 'object' && item.type === `${input.intent}.result`
  ) as Record<string, unknown> | undefined
  if (
    result.status !== 'success' ||
    result.execution?.status === 'error' ||
    !output ||
    typeof output.provider_event_id !== 'string'
  ) {
    const error = Array.isArray(result.errors) ? result.errors[0] : undefined
    if (error?.message === 'GOOGLE_GUEST_APPROVAL_REQUIRED' && input.intent !== 'calendar.event.create') {
      const { ChatUserApprovalService } = await import('../../../../services/chat/ChatUserApprovalService')
      const { event_id, ...changes } = normalizeCalendarWritePayload(input.payload)
      try {
        const approval = await new ChatUserApprovalService(ctx.db).create(executorInput, {
          kind: 'google_guest', eventId: String(event_id),
          changes: input.intent === 'calendar.event.cancel' ? null : changes,
        })
        return JSON.stringify({ status: 'queued_for_approval', ...approval, executed: false, provider_write_succeeded: false })
      } catch (failure) {
        if (!(failure instanceof OperationError) || failure.statusCode >= 500) throw failure
        return JSON.stringify({ status: 'rejected', error_code: failure.code, message: failure.message, executed: false })
      }
    }
    return executionError(
      typeof error?.message === 'string'
        ? error.message
        : 'Connected calendar provider write did not complete.'
    )
  }

  return JSON.stringify(
    {
      action_log_id: result.action_log_id,
      status: result.status,
      execution: result.execution,
      provider_write_succeeded: true,
      ...(typeof output.series_verified === 'boolean' ? {series_verified:output.series_verified} : {}),
      projection_sync: output.projection_sync,
      event: {
        provider: output.provider,
        ...(output.reminder_policy ? { reminder_policy: output.reminder_policy } : {}),
        provider_event_id: output.provider_event_id,
        status: output.status,
        ...(typeof output.selection_source === 'string'
          ? { selection_source: output.selection_source }
          : {}),
      },
    },
    null,
    2
  )
}

export async function executeCanonicalAgentCalendarWriteTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input, parsed } = ctx
  if (
    input.toolName !== 'calendar_event_create' &&
    input.toolName !== 'calendar_event_update' &&
    input.toolName !== 'calendar_event_cancel'
  ) {
    return null
  }

  const payload = parsed.data as Record<string, unknown>
  // An executor/model call is never evidence of an owner clicking an approval card.
  // No calendar invitation command is currently supported by the outbound approval path.
  const changesAttendees = input.toolName === 'calendar_event_update'
    ? payload.attendees !== undefined
    : input.toolName === 'calendar_event_create' && Array.isArray(payload.attendees) && payload.attendees.length > 0
  if (changesAttendees) {
    let proactive = true
    try {
      proactive = (await readProactiveOperationBindings(ctx.db, input)).length > 0
    } catch {
      // Unknown ancestry must never grant outbound authority.
    }
    return formatStructuredError({
      error_code: proactive ? 'POLICY_DENIED' : 'CONFIRMATION_REQUIRED',
      message: proactive
        ? 'System B darf keine Kalendereinladungen senden oder Teilnehmer ändern. Es wurde nichts ausgeführt.'
        : 'Teilnehmer benötigen deine ausdrückliche Freigabe über die Freigabekarte. Dieser Kalenderaufruf hat keine solche Freigabe; es wurde nichts ausgeführt.',
      detected: { reason: 'calendar_attendees_require_owner_approval' },
      runtime_retryable: false,
      planner_retryable: false,
    })
  }
  switch (input.toolName) {
    case 'calendar_event_create': {
      if (!input.userId) {
        return validationError(
          'Connected calendar writes require the authenticated requesting owner.'
        )
      }
      const calendarRef = typeof payload.calendar_ref === 'string' ? payload.calendar_ref : null
      const selectedCalendarId = calendarRef
        ? resolveCalendarCreateCalendarId(input, calendarRef)
        : undefined
      if (calendarRef && !selectedCalendarId) {
        return validationError(
          'Use the exact calendar ref from this turn: copy [number] or Calendar number exactly as shown by workspace_read (domain=calendar, read_mode=calendars). Never guess an index.'
        )
      }
      let currentUserSelection: CurrentUserCalendarSelection
      let selectedSavedDefault = false
      try {
        currentUserSelection = await resolveCurrentUserCalendarSelection(ctx, selectedCalendarId)
        if (selectedCalendarId && currentUserSelection === 'none') {
          selectedSavedDefault = selectedCalendarId === await resolveDefaultCalendarId(ctx)
        }
      } catch {
        return executionError(
          'I could not verify whether your current message selected this calendar, so no event was created. Please retry or explicitly name the connected calendar.'
        )
      }
      if (currentUserSelection === 'named_mismatch') {
        return validationError(
          'The destination name and calendar_ref do not identify the same active calendar. Use workspace_read calendars and retry with its exact calendar_ref. No event was created.'
        )
      }
      if (currentUserSelection === 'provider_only') {
        return validationError(
          'The saved default calendar does not match the provider you named, or no matching default is available. Select the exact connected calendar before creating the event; no event was created.'
        )
      }
      // A named calendar the current message does not select must never fall back silently to
      // the default account: that put an event the owner asked for in JaMila into Microsoft.
      // An exact saved-default ref is equivalent to omitting the ref entirely.
      if (selectedCalendarId && currentUserSelection !== 'concrete_calendar' && !selectedSavedDefault) {
        return validationError(
          'Your current message does not name this calendar, so no event was created. Ask the owner to confirm the exact connected calendar by name, then retry.'
        )
      }
      const calendarId =
        currentUserSelection === 'concrete_calendar' ? selectedCalendarId : undefined
      const {
        calendar_ref: _calendarRef,
        calendar_id: _untrustedCalendarId,
        calendar_account_id: _untrustedCalendarAccountId,
        ...event
      } = payload
      return executeCalendarWrite(ctx, {
        toolName: input.toolName,
        intent: 'calendar.event.create',
        payload: { ...event, ...(calendarId ? { calendar_id: calendarId } : {}) },
      })
    }
    case 'calendar_event_update': {
      const eventRef = typeof payload.event_ref === 'string' ? payload.event_ref : ''
      const eventId = resolveCalendarWriteEventId(input, eventRef)
      if (!eventId) {
        return validationError(
          'Use the exact event ref from this turn: copy [number] or Calendar event number exactly as shown by workspace_read, or its lookup event_ref. The broker binds calendar_event:<UUID>.'
        )
      }
      const { event_ref: _eventRef, ...changes } = payload
      return executeCalendarWrite(ctx, {
        toolName: input.toolName,
        intent: 'calendar.event.update',
        payload: { event_id: eventId, ...changes },
      })
    }
    case 'calendar_event_cancel': {
      const eventRef = typeof payload.event_ref === 'string' ? payload.event_ref : ''
      const eventId = resolveCalendarWriteEventId(input, eventRef)
      if (!eventId) {
        return validationError(
          'Use the exact event ref from this turn: copy [number] or Calendar event number exactly as shown by workspace_read, or its lookup event_ref. The broker binds calendar_event:<UUID>.'
        )
      }
      return executeCalendarWrite(ctx, {
        toolName: input.toolName,
        intent: 'calendar.event.cancel',
        payload: { event_id: eventId },
      })
    }
  }
}

export { calendarWriteIdempotencyKey }
