import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createCanonicalAgentToolReferenceStore } from '../../runtime/loopPromptCompaction'
import {
  executeCanonicalAgentCalendarWriteTool,
  calendarWriteIdempotencyKey,
} from './calendarWriteTools'
import { descriptionMap } from '../metadata'
import { canonicalAgentToolSchemas } from '../schemas'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput } from './shared'

const harness = vi.hoisted(() => ({
  execute: vi.fn(),
  createApproval: vi.fn(),
  defaultCalendarId: vi.fn(),
  defaultAccount: vi.fn(),
  proactive: vi.fn(async () => [] as unknown[]),
}))

vi.mock('../../../../services/chat/ChatUserApprovalService', () => ({
  ChatUserApprovalService: class { create = harness.createApproval },
}))

vi.mock('./calendarTools', () => ({ resolveDefaultCalendarId: harness.defaultCalendarId }))
vi.mock('../../../../services/DefaultIntegrationAccountService', () => ({
  defaultIntegrationAccountService: { resolveDefaultAccount: harness.defaultAccount },
}))

vi.mock('../../../../coreengine/coreEngine', () => ({
  coreEngine: { execute: harness.execute },
}))

vi.mock('../../../../services/ProactivePolicy', () => ({ readProactiveOperationBindings: harness.proactive }))

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const USER_ID = '20000000-0000-4000-8000-000000000001'
const AGENT_ID = '30000000-0000-4000-8000-000000000001'
const EVENT_ID = '40000000-0000-4000-8000-000000000001'
const CALENDAR_ID = '50000000-0000-4000-8000-000000000001'
const TURN_ID = '60000000-0000-4000-8000-000000000001'
const THREAD_ID = '70000000-0000-4000-8000-000000000001'
const MESSAGE_ID = '80000000-0000-4000-8000-000000000001'

function sourceDbContext(
  messageContent: string,
  calendar = {
    calendar_name: 'Work Calendar',
    source_provider: 'microsoft',
    account_label: 'Microsoft',
    account_email: 'owner@tenant.example',
  },
  options: { queryError?: Error; plannerQuestion?: boolean } = {}
) {
  const createQuery = (table: string) => {
    const joinBuilder: any = { onRef: vi.fn(), on: vi.fn() }
    joinBuilder.onRef.mockReturnValue(joinBuilder)
    joinBuilder.on.mockReturnValue(joinBuilder)
    const query: any = {
      innerJoin: vi.fn((_table: string, on: unknown) => {
        if (typeof on === 'function') on(joinBuilder)
        return query
      }),
      select: vi.fn(() => query),
      where: vi.fn(() => query),
      execute: vi.fn(async () => {
        if (options.queryError) throw options.queryError
        return [{ ...calendar, id: CALENDAR_ID, status: 'active', enabled_products: { calendar: true } }]
      }),
      executeTakeFirst: vi.fn(async () => {
        if (options.queryError) throw options.queryError
        if (table !== 'chat_turn as turn') return calendar
        const original = new Map([
          ['turn.id', TURN_ID],
          ['turn.requested_by_user_id', USER_ID],
          ['turn.user_message_id', MESSAGE_ID],
        ])
        for (const [column, operator, value] of query.where.mock.calls) {
          if (operator === '=' && original.has(column) && original.get(column) !== value) return undefined
        }
        return { content: messageContent }
      }),
    }
    return query
  }
  return {
    selectFrom: vi.fn((table: string) => {
      if (table === 'chat_turn') {
        const planner = {
          select: vi.fn().mockReturnThis(),
          where: vi.fn().mockReturnThis(),
          executeTakeFirst: async () => {
            expect(planner.select).toHaveBeenCalledWith('id')
            expect(planner.where.mock.calls).toEqual([
              ['tenant_id', '=', TENANT_ID],
              ['thread_id', '=', THREAD_ID],
              ['id', '=', TURN_ID],
              [expect.objectContaining({ toOperationNode: expect.any(Function) })],
            ])
            return options.plannerQuestion ? { id: TURN_ID } : undefined
          },
        }
        return planner
      }
      expect(['chat_turn as turn', 'external_container as calendar']).toContain(table)
      return createQuery(table)
    }),
  }
}

function context(
  toolName: string,
  payload: Record<string, unknown>,
  options: { userId?: string | null; stepId?: string } = {}
): CanonicalAgentExecutorContext {
  const referenceStore = createCanonicalAgentToolReferenceStore()
  referenceStore.calendarEventIdsByRef.set('event_1', EVENT_ID)
  referenceStore.calendarIdsByRef.set('calendar_1', CALENDAR_ID)
  const input: CanonicalAgentExecutorInput = {
    tenantId: TENANT_ID,
    agentId: AGENT_ID,
    userId: options.userId === undefined ? USER_ID : options.userId,
    toolName: toolName as any,
    payload,
    referenceStore,
    runtime: {
      sessionId: 'session-1',
      runId: 'run-1',
      stepId: options.stepId ?? 'step-1',
      toolCallId: 'tool-call-1',
      activeHatId: null,
      chatTurnId: TURN_ID,
      chatThreadId: THREAD_ID,
      sourceMessageId: MESSAGE_ID,
    } as any,
  }
  return { input, db: sourceDbContext('') as any, parsed: { data: payload } }
}

function successfulCoreEngineResult(intent: string, outputOverrides: Record<string, unknown> = {}) {
  const operation = intent.slice('calendar.event.'.length)
  return {
    status: 'success',
    action_log_id: 'action-log-1',
    execution: { status: 'executed', mutation_count: 1 },
    data: [
      {
        type: `calendar.event.${operation}.result`,
        provider: 'google',
        provider_event_id: 'provider-event-1',
        status: operation === 'cancel' ? 'cancelled' : 'confirmed',
        ...(operation === 'create' ? { selection_source: 'default_account_resolution' } : {}),
        projection_sync: { success: true, synced_count: 1, errors: [] },
        ...outputOverrides,
      },
    ],
  }
}

beforeEach(() => {
  harness.defaultCalendarId.mockReset().mockResolvedValue(null)
  harness.defaultAccount.mockReset().mockResolvedValue({ state: 'unavailable' })
  harness.proactive.mockReset().mockResolvedValue([])
  harness.execute.mockReset()
  harness.execute.mockImplementation(async (command: any) =>
    successfulCoreEngineResult(command.raw_intent.intent)
  )
})

describe('canonical calendar event writes', () => {
  it('requires an approval card in the tool text without promising invitations', () => {
    for (const tool of ['calendar_event_create', 'calendar_event_update'] as const) {
      expect(descriptionMap[tool]).toContain("user's explicit approval card")
      expect(descriptionMap[tool]).toContain('System B must never send invitations')
      expect(descriptionMap[tool]).not.toMatch(/get invitations|sends provider updates/)
    }
  })

  it.each(['calendar_event_create', 'calendar_event_update'])('refuses chat attendee writes for %s before any provider call', async tool => {
    const ctx = context(tool, { attendees: [{ email: 'test@example.test' }] })
    expect(JSON.parse((await executeCanonicalAgentCalendarWriteTool(ctx))!)).toMatchObject({ error_code: 'CONFIRMATION_REQUIRED' })
    expect(harness.execute).not.toHaveBeenCalled()
  })

  it('refuses removal of attendees and forged approval-card flags', async () => {
    const ctx = context('calendar_event_update', { event_ref: 'event_1', attendees: [], approved: true, approval_card_id: 'invented' })
    expect(JSON.parse((await executeCanonicalAgentCalendarWriteTool(ctx))!)).toMatchObject({ error_code: 'CONFIRMATION_REQUIRED' })
    expect(harness.execute).not.toHaveBeenCalled()
  })

  it.each(['calendar_event_create', 'calendar_event_update'])('always refuses System B attendee writes for %s, including alleged approval', async tool => {
    harness.proactive.mockResolvedValue([{}])
    const ctx = context(tool, { attendees: [{ email: 'test@example.test' }], approved: true })
    expect(JSON.parse((await executeCanonicalAgentCalendarWriteTool(ctx))!)).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(harness.execute).not.toHaveBeenCalled()
  })

  it('fails closed when System B ancestry cannot be verified', async () => {
    harness.proactive.mockRejectedValue(new Error('unavailable'))
    const result = await executeCanonicalAgentCalendarWriteTool(context('calendar_event_create', { attendees: [{ email: 'test@example.test' }] }))
    expect(JSON.parse(result!)).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(harness.execute).not.toHaveBeenCalled()
  })

  it('allows a model calendar ref only when the current owner names the concrete calendar', async () => {
    harness.execute.mockImplementation(async (command: any) =>
      successfulCoreEngineResult(command.raw_intent.intent, {
        selection_source: 'explicit_calendar',
        reminder_policy: { mode: 'calendar_defaults', effective: null },
      })
    )
    const ctx = context('calendar_event_create', {
      calendar_ref: 'calendar_1',
      calendar_id: 'model-controlled-id',
      calendar_account_id: 'model-controlled-account',
      title: 'Planning',
      start_time: '2026-10-03T09:00:00.000Z',
      end_time: '2026-10-03T10:00:00.000Z',
    })
    ctx.db = sourceDbContext('Erstelle das in meinem Work Calendar.') as any

    const result = await executeCanonicalAgentCalendarWriteTool(ctx)
    const command = harness.execute.mock.calls[0]![0]
    expect(ctx.db.selectFrom).toHaveBeenCalledWith('chat_turn as turn')
    expect(ctx.db.selectFrom).toHaveBeenCalledWith('external_container as calendar')
    expect(command).toMatchObject({
      source: 'chat',
      lane: 'execution',
      tenant_id: TENANT_ID,
      actor: { type: 'user', id: USER_ID },
      principal_type: 'human',
      principal_id: USER_ID,
      raw_intent: {
        intent: 'calendar.event.create',
        payload: {
          calendar_id: CALENDAR_ID,
        },
      },
    })
    expect(command.raw_intent.payload).not.toHaveProperty('calendar_account_id')
    expect(command.idempotency_key).toBe(
      calendarWriteIdempotencyKey(ctx.input, 'calendar_event_create')
    )
    expect(JSON.parse(result!)).toMatchObject({
      provider_write_succeeded: true,
      projection_sync: { success: true },
      event: {
        provider_event_id: 'provider-event-1',
        selection_source: 'explicit_calendar',
        reminder_policy: { mode: 'calendar_defaults', effective: null },
      },
    })
  })

  it('never sends an explicitly named calendar to the default when the ref is missing', async () => {
    const ctx = context('calendar_event_create', { title: 'Planning' })
    ctx.db = sourceDbContext('Create Planning in Work Calendar.') as any
    expect(await executeCanonicalAgentCalendarWriteTool(ctx)).toContain('exact calendar_ref')
    expect(harness.execute).not.toHaveBeenCalled()
  })

  it('does not treat the event title as the destination', async () => {
    const ctx = context('calendar_event_create', { title: 'Work Calendar review' })
    ctx.db = sourceDbContext('Create Work Calendar review tomorrow.') as any
    await executeCanonicalAgentCalendarWriteTool(ctx)
    expect(harness.execute.mock.calls[0]![0].raw_intent.payload).not.toHaveProperty('calendar_id')
  })

  it('does not treat a generic provider name as an explicit calendar choice', async () => {
    const ctx = context('calendar_event_create', {
      calendar_ref: 'calendar_1',
      title: 'Planning',
      start_time: '2026-10-03T09:00:00.000Z',
      end_time: '2026-10-03T10:00:00.000Z',
    })
    ctx.db = sourceDbContext('Create it in Outlook.') as any

    const result = await executeCanonicalAgentCalendarWriteTool(ctx)
    const noRefCtx = context('calendar_event_create', {
      title: 'Planning',
      start_time: '2026-10-03T09:00:00.000Z',
      end_time: '2026-10-03T10:00:00.000Z',
    })
    noRefCtx.db = sourceDbContext('Create it in Outlook.') as any
    const noRefResult = await executeCanonicalAgentCalendarWriteTool(noRefCtx)

    expect(result).toContain('saved default calendar does not match the provider')
    expect(noRefResult).toContain('saved default calendar does not match the provider')
    expect(harness.execute).not.toHaveBeenCalled()
  })

  it('describes default-calendar and selection-source behavior to the model', () => {
    expect(descriptionMap.calendar_event_create).toContain('Omit calendar ref unless a concrete account/calendar was named')
    expect(descriptionMap.calendar_event_create).toContain('generic provider')
    expect(descriptionMap.calendar_event_create).toContain('generic provider requires disambiguation')
    expect(descriptionMap.calendar_event_create).toContain('Report only returned selection_source')
    expect(descriptionMap.calendar_event_create).toContain('date-correct numeric offset')
    expect(descriptionMap.calendar_event_create).toContain(
      'Z=UTC, unknown timezone requires asking'
    )
    expect(descriptionMap.calendar_event_update).toContain('date’s numeric timezone offset')
    expect(descriptionMap.calendar_event_update).toContain('Z is UTC and unknown timezone requires asking')
  })

  it('normalizes explicit local offsets to UTC before submitting a create intent', async () => {
    const parsed = canonicalAgentToolSchemas.calendar_event_create.parse({
      title: 'Planning',
      start_time: '2026-10-05T10:00:00+02:00',
      end_time: '2026-10-05T10:15:00+02:00',
    })
    const ctx = context('calendar_event_create', parsed as Record<string, unknown>)
    ctx.parsed = { data: parsed } as any

    await executeCanonicalAgentCalendarWriteTool(ctx)

    expect(harness.execute.mock.calls[0]![0].raw_intent).toEqual({
      intent: 'calendar.event.create',
      payload: {
        title: 'Planning',
        start_time: '2026-10-05T08:00:00.000Z',
        end_time: '2026-10-05T08:15:00.000Z',
      },
    })
  })

  it('keeps UTC instants intact and rejects invalid-offset retries before any write', async () => {
    const invalid = canonicalAgentToolSchemas.calendar_event_create.safeParse({
      title: 'Planning',
      start_time: '2026-10-05T10:00:00+99:00',
      end_time: '2026-10-05T10:15:00+02:00',
    })
    expect(invalid.success).toBe(false)
    expect(harness.execute).not.toHaveBeenCalled()

    const parsed = canonicalAgentToolSchemas.calendar_event_create.parse({
      title: 'Planning',
      start_time: '2026-10-05T08:00:00Z',
      end_time: '2026-10-05T08:15:00Z',
    })
    const ctx = context('calendar_event_create', parsed as Record<string, unknown>)
    ctx.parsed = { data: parsed } as any

    await executeCanonicalAgentCalendarWriteTool(ctx)

    expect(harness.execute).toHaveBeenCalledTimes(1)
    expect(harness.execute.mock.calls[0]![0].raw_intent.payload).toMatchObject({
      start_time: '2026-10-05T08:00:00.000Z',
      end_time: '2026-10-05T08:15:00.000Z',
    })
  })

  it('normalizes local offsets for updates before submitting the update intent', async () => {
    const parsed = canonicalAgentToolSchemas.calendar_event_update.parse({
      event_ref: 'event_1',
      start_time: '2026-10-05T10:00:00+02:00',
      end_time: '2026-10-05T10:15:00+02:00',
    })
    const ctx = context('calendar_event_update', parsed as Record<string, unknown>)
    ctx.parsed = { data: parsed } as any

    await executeCanonicalAgentCalendarWriteTool(ctx)

    expect(harness.execute.mock.calls[0]![0].raw_intent).toEqual({
      intent: 'calendar.event.update',
      payload: {
        event_id: EVENT_ID,
        start_time: '2026-10-05T08:00:00.000Z',
        end_time: '2026-10-05T08:15:00.000Z',
      },
    })
  })

  it.each(['calendar_1', `calendar:${CALENDAR_ID}`])('uses the default path for an exact saved-default ref %s without a calendar mention', async calendarRef => {
    harness.defaultCalendarId.mockResolvedValue(CALENDAR_ID)
    const ctx = context('calendar_event_create', {
      calendar_ref: calendarRef,
      calendar_id: 'model-controlled-id',
      calendar_account_id: 'model-controlled-account',
      title: 'Planning',
      start_time: '2026-10-03T09:00:00.000Z',
      end_time: '2026-10-03T10:00:00.000Z',
    })
    ctx.db = sourceDbContext('Trage morgen um 9 Uhr einen Termin ein.') as any

    const result = await executeCanonicalAgentCalendarWriteTool(ctx)

    expect(harness.defaultCalendarId).toHaveBeenCalledWith(ctx)
    expect(JSON.parse(result!)).toMatchObject({
      provider_write_succeeded: true,
      event: { selection_source: 'default_account_resolution' },
    })
    expect(harness.execute).toHaveBeenCalledTimes(1)
    expect(harness.execute.mock.calls[0]![0].raw_intent.payload).toEqual({
      title: 'Planning',
      start_time: '2026-10-03T09:00:00.000Z',
      end_time: '2026-10-03T10:00:00.000Z',
    })
  })

  it('refuses an unmentioned JaMila ref even when a different saved default exists', async () => {
    harness.defaultCalendarId.mockResolvedValue('50000000-0000-4000-8000-000000000002')
    const ctx = context('calendar_event_create', { calendar_ref: `calendar:${CALENDAR_ID}` })
    ctx.db = sourceDbContext('Trage morgen um 9 Uhr einen Termin ein.', {
      calendar_name: 'JaMila', source_provider: 'google',
      account_label: 'Google', account_email: 'owner@tenant.example',
    }) as any

    expect(await executeCanonicalAgentCalendarWriteTool(ctx)).toContain('does not name this calendar')
    expect(harness.execute).not.toHaveBeenCalled()
  })

  it('refuses an unmentioned ref if no saved default can be resolved', async () => {
    const ctx = context('calendar_event_create', { calendar_ref: 'calendar_1' })
    expect(await executeCanonicalAgentCalendarWriteTool(ctx)).toContain('does not name this calendar')
    expect(harness.execute).not.toHaveBeenCalled()
  })

  it('fails closed if saved-default resolution fails', async () => {
    harness.defaultCalendarId.mockRejectedValue(new Error('default lookup unavailable'))
    const ctx = context('calendar_event_create', { calendar_ref: 'calendar_1' })
    expect(await executeCanonicalAgentCalendarWriteTool(ctx)).toContain('could not verify')
    expect(harness.execute).not.toHaveBeenCalled()
  })

  it('rejects a selected calendar when the instruction belongs to another turn', async () => {
    const ctx = context('calendar_event_create', { calendar_ref: 'calendar_1', title: 'Planning' })
    ctx.db = sourceDbContext('Create Planning in Work Calendar.') as any
    ctx.input.runtime!.chatTurnId = '60000000-0000-4000-8000-000000000002'
    expect(await executeCanonicalAgentCalendarWriteTool(ctx))
      .toContain('could not verify whether your current message selected this calendar')
    expect(harness.execute).not.toHaveBeenCalled()
  })

  it('refuses a selected calendar when current-owner verification fails', async () => {
    const ctx = context('calendar_event_create', {
      calendar_ref: 'calendar_1',
      title: 'Planning',
      start_time: '2026-10-03T09:00:00.000Z',
      end_time: '2026-10-03T10:00:00.000Z',
    })
    ctx.db = sourceDbContext('Create the event in Outlook.', undefined, {
      queryError: new Error('schema lookup failed'),
    }) as any

    const result = await executeCanonicalAgentCalendarWriteTool(ctx)

    expect(result).toContain('could not verify whether your current message selected this calendar')
    expect(harness.execute).not.toHaveBeenCalled()
  })

  it('keeps a stable server step key and reports projection lag separately from provider success', async () => {
    harness.execute.mockImplementation(async (command: any) =>
      successfulCoreEngineResult(command.raw_intent.intent, {
        projection_sync: {
          success: false,
          synced_count: 0,
          errors: ['Provider write succeeded; calendar projection sync is pending.'],
        },
      })
    )
    const ctx = context('calendar_event_create', {
      title: 'Planning',
      start_time: '2026-10-03T09:00:00.000Z',
      end_time: '2026-10-03T10:00:00.000Z',
    })

    await executeCanonicalAgentCalendarWriteTool(ctx)
    const firstKey = harness.execute.mock.calls[0]![0].idempotency_key
    await executeCanonicalAgentCalendarWriteTool(ctx)
    const secondKey = harness.execute.mock.calls[1]![0].idempotency_key

    expect(firstKey).toBe(secondKey)
    expect(JSON.parse(await executeCanonicalAgentCalendarWriteTool(ctx)!)).toMatchObject({
      provider_write_succeeded: true,
      projection_sync: { success: false },
    })
  })

  it.each(['calendar_event_update', 'calendar_event_cancel'])('routes %s for guests to one owner decision', async tool => {
    harness.execute.mockResolvedValueOnce({ status: 'failed', execution: { status: 'error' }, data: [],
      errors: [{ code: 'EXECUTION_ERROR', message: 'GOOGLE_GUEST_APPROVAL_REQUIRED' }] })
    harness.createApproval.mockResolvedValueOnce({ approval_id: 'one', count: 1, state: 'pending' })
    const changes = tool === 'calendar_event_update' ? { title: 'Planning', location: null } : null
    const ctx = context(tool, { event_ref: 'event_1', ...changes })
    expect(JSON.parse((await executeCanonicalAgentCalendarWriteTool(ctx))!)).toMatchObject({
      status: 'queued_for_approval', approval_id: 'one', executed: false, provider_write_succeeded: false,
    })
    expect(harness.createApproval).toHaveBeenCalledWith(ctx.input, { kind: 'google_guest', eventId: EVENT_ID, changes })
    expect(harness.execute).toHaveBeenCalledTimes(1)
  })

  it('resolves only event refs for update and cancel', async () => {
    await executeCanonicalAgentCalendarWriteTool(
      context('calendar_event_update', {
        event_ref: 'event_1',
        title: 'Moved meeting',
      })
    )
    await executeCanonicalAgentCalendarWriteTool(
      context('calendar_event_cancel', { event_ref: 'event_1' })
    )

    expect(harness.execute.mock.calls[0]![0].raw_intent).toEqual({
      intent: 'calendar.event.update',
      payload: { event_id: EVENT_ID, title: 'Moved meeting' },
    })
    expect(harness.execute.mock.calls[1]![0].raw_intent).toEqual({
      intent: 'calendar.event.cancel',
      payload: { event_id: EVENT_ID },
    })
  })

  it('resolves a local workspace event ref to its UUID for owner-scoped cancellation', async () => {
    await executeCanonicalAgentCalendarWriteTool(
      context('calendar_event_cancel', { event_ref: `calendar_event:${EVENT_ID}` })
    )

    expect(harness.execute.mock.calls[0]![0]).toMatchObject({
      tenant_id: TENANT_ID,
      actor: { type: 'user', id: USER_ID },
      principal_type: 'human',
      principal_id: USER_ID,
      raw_intent: {
        intent: 'calendar.event.cancel',
        payload: { event_id: EVENT_ID },
      },
    })
  })

  it('rejects a planner question even when the turn has an owner and an event reference', async () => {
    const ctx = context('calendar_event_cancel', { event_ref: 'event_1' })
    ctx.db = sourceDbContext('', undefined, { plannerQuestion: true }) as any
    expect(await executeCanonicalAgentCalendarWriteTool(ctx)).toContain('authenticated requesting owner')
    expect(ctx.db.selectFrom).toHaveBeenCalledWith('chat_turn')
    expect(harness.execute).not.toHaveBeenCalled()
  })

  it('fails closed without an authenticated owner or durable step identity', async () => {
    const payload = {
      title: 'Planning',
      start_time: '2026-10-03T09:00:00.000Z',
      end_time: '2026-10-03T10:00:00.000Z',
    }
    const noOwner = await executeCanonicalAgentCalendarWriteTool(
      context('calendar_event_create', payload, { userId: null })
    )
    const noStep = await executeCanonicalAgentCalendarWriteTool(
      context('calendar_event_create', payload, { stepId: '' })
    )

    expect(noOwner).toContain('authenticated requesting owner')
    expect(noStep).toContain('durable session, run, and step identity')
    expect(harness.execute).not.toHaveBeenCalled()
  })

  it('denies an unknown calendar/event reference before entering CoreEngine', async () => {
    const wrongCalendar = await executeCanonicalAgentCalendarWriteTool(
      context('calendar_event_create', {
        calendar_ref: 'calendar_99',
        title: 'Planning',
        start_time: '2026-10-03T09:00:00.000Z',
        end_time: '2026-10-03T10:00:00.000Z',
      })
    )
    const wrongEvent = await executeCanonicalAgentCalendarWriteTool(
      context('calendar_event_cancel', { event_ref: 'event_99' })
    )

    expect(wrongCalendar).toContain('exact calendar ref')
    expect(wrongEvent).toContain('exact event ref')
    expect(wrongEvent).toContain('calendar_event:<UUID>')
    expect(harness.execute).not.toHaveBeenCalled()
  })
})
