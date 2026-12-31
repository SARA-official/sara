import { describe, expect, it, vi } from 'vitest'
import type { IntegrationAccountRecord } from '../../services/IntegrationAccountService'
import { DefaultIntegrationAccountService } from '../../services/DefaultIntegrationAccountService'
import {
  executeCalendarProviderWrite,
  projectCreatedCalendarEvent,
  type CalendarProviderWritePorts,
} from './calendarProviderWrites'

const TENANT_ID = 'tenant-1'
const OWNER_ID = 'owner-1'
const GOOGLE_ACCOUNT_ID = 'google-account-1'
const MICROSOFT_ACCOUNT_ID = 'microsoft-account-1'

function account(
  provider: 'google' | 'microsoft',
  id: string,
  providerAccountId: string
): IntegrationAccountRecord {
  return {
    id,
    tenant_id: TENANT_ID,
    user_id: OWNER_ID,
    provider,
    account_email: providerAccountId,
    account_label: provider,
    provider_account_id: providerAccountId,
    provider_tenant_id: null,
    oauth_client_config_id: null,
    is_primary: true,
    status: 'active',
    enabled_products: { calendar: true, contacts: false, email: false },
    capabilities: {},
    delta_cursor: {},
    last_full_sync_at: null,
    last_delta_sync_at: null,
    heartbeat_sync_enabled: false,
    next_sync_at: null,
    processing_lease_until: null,
    processing_lease_owner: null,
    processing_attempts: 0,
    next_retry_at: null,
    last_heartbeat_error: null,
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    updated_at: new Date('2026-01-01T00:00:00.000Z'),
  }
}

function ports(overrides: Partial<CalendarProviderWritePorts> = {}) {
  const defaults: CalendarProviderWritePorts = {
    listAccounts: vi.fn(async () => [account('google', GOOGLE_ACCOUNT_ID, 'owner@gmail.test')]),
    resolveDefaultCalendarAccount: vi.fn(async () => ({
      state: 'available',
      account: account('google', GOOGLE_ACCOUNT_ID, 'owner@gmail.test'),
    })),
    listContainers: vi.fn(async () => []),
    findOwnedEvent: vi.fn(async () => null),
    getAccessToken: vi.fn(async () => 'tenant-scoped-token'),
    createGoogle: vi.fn(async () => ({
      id: 'google-event-1',
      provider_event_id: 'google-event-1',
      reminder_policy: { mode: 'calendar_defaults' as const, effective: null },
      title: 'Planning',
      start_time: new Date('2026-10-03T09:00:00.000Z'),
      end_time: new Date('2026-10-03T10:00:00.000Z'),
      all_day: false,
      status: 'confirmed',
    })),
    directGoogleAudience: vi.fn(async () => ({ etag: 'checked-version', guests: false })),
    updateGoogle: vi.fn(async () => ({}) as any),
    deleteGoogle: vi.fn(async () => undefined),
    createMicrosoft: vi.fn(async () => ({
      id: 'ms-event-1',
      provider_event_id: 'ms-event-1',
      title: 'Planning',
      start_time: new Date('2026-10-03T09:00:00.000Z'),
      end_time: new Date('2026-10-03T10:00:00.000Z'),
      all_day: false,
      status: 'confirmed',
    })),
    updateMicrosoft: vi.fn(async () => ({}) as any),
    deleteMicrosoft: vi.fn(async () => undefined),
    projectUpdatedEvent: vi.fn(async () => undefined),
    projectCreatedEvent: vi.fn(async () => undefined),
    projectDeletedEvent: vi.fn(async () => undefined),
    syncCalendar: vi.fn(
      async () =>
        ({
          success: true,
          results: { calendar: { success: true, synced_count: 1, errors: [] } },
          errors: [],
        }) as any
    ),
  }
  return { ...defaults, ...overrides }
}

function projectionDatabase() {
  const selectedTables: string[] = []
  const conditions: Record<string, unknown[][]> = {}
  const inserts: Array<{ table: string; values: Record<string, unknown> }> = []
  const conflictColumns: string[][] = []

  const trx: any = {
    selectFrom: vi.fn((table: string) => {
      expect(['integration_account', 'external_container']).toContain(table)
      selectedTables.push(table)
      conditions[table] = []
      const query: any = {
        select: vi.fn(() => query),
        where: vi.fn((...condition: unknown[]) => {
          conditions[table]!.push(condition)
          return query
        }),
        executeTakeFirst: vi.fn(async () => ({
          id: table === 'integration_account' ? MICROSOFT_ACCOUNT_ID : 'container-ms',
        })),
      }
      return query
    }),
    insertInto: vi.fn((table: string) => {
      expect(['calendar_event', 'calendar_attendee']).toContain(table)
      const query: any = {
        values: vi.fn((values: Record<string, unknown>) => {
          if (table === 'calendar_attendee') {
            expect(Object.keys(values).sort()).toEqual(
              [
                'calendar_event_id',
                'email',
                'is_organizer',
                'is_self',
                'name',
                'response_status',
                'role',
              ].sort()
            )
          }
          inserts.push({ table, values })
          return query
        }),
        onConflict: vi.fn((callback: (builder: any) => void) => {
          callback({
            columns: vi.fn((columns: string[]) => {
              conflictColumns.push(columns)
              return { doUpdateSet: vi.fn() }
            }),
          })
          return query
        }),
        returning: vi.fn(() => query),
        executeTakeFirstOrThrow: vi.fn(async () => ({ id: 'local-event-1' })),
        execute: vi.fn(async () => undefined),
      }
      return query
    }),
    deleteFrom: vi.fn((table: string) => {
      expect(table).toBe('calendar_attendee')
      return { where: vi.fn(() => ({ execute: vi.fn(async () => undefined) })) }
    }),
  }
  const database: any = {
    transaction: vi.fn(() => ({
      execute: vi.fn(async (run: (trx: unknown) => unknown) => run(trx)),
    })),
  }
  return { database, selectedTables, conditions, inserts, conflictColumns }
}

const ownerContext = (principalId = OWNER_ID, actorId = OWNER_ID) =>
  ({
    tenant_id: TENANT_ID,
    principal: { type: 'human', id: principalId },
    actor: { type: 'user', id: actorId },
  }) as any

const createAction = (payload: Record<string, unknown> = {}) =>
  ({
    type: 'calendar.event.create',
    payload: {
      title: 'Planning',
      start_time: '2026-10-03T09:00:00.000Z',
      end_time: '2026-10-03T10:00:00.000Z',
      ...payload,
    },
  }) as any

describe('CoreEngine connected calendar writes', () => {
  it.each([
    { type: 'calendar.event.create', payload: { attendees: [{ email: 'test@example.test' }], approved: true } },
    { type: 'calendar.event.update', payload: { attendees: [], approved: true } },
  ])('blocks unapproved attendees at the common provider boundary: $type', async action => {
    const providerPorts = ports()
    await expect(executeCalendarProviderWrite({ context: ownerContext(), action: action as any,
      idempotencyKey: 'durable-server-step', ports: providerPorts })).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' })
    expect(providerPorts.getAccessToken).not.toHaveBeenCalled()
    expect(providerPorts.createMicrosoft).not.toHaveBeenCalled()
    expect(providerPorts.createGoogle).not.toHaveBeenCalled()
    expect(providerPorts.updateMicrosoft).not.toHaveBeenCalled()
  })

  it('projects the provider-created event and attendees through schema-valid scoped rows', async () => {
    const projection = projectionDatabase()

    await projectCreatedCalendarEvent(
      {
        tenantId: TENANT_ID,
        userId: OWNER_ID,
        provider: 'microsoft',
        accountId: MICROSOFT_ACCOUNT_ID,
        providerEventId: 'provider-event-created-1',
        calendarContainerId: 'container-ms',
        event: {
          title: 'Planning',
          description: 'Agenda',
          location: 'Room 3',
          startTime: new Date('2026-10-03T09:00:00.000Z'),
          endTime: new Date('2026-10-03T10:00:00.000Z'),
          allDay: false,
          status: 'confirmed',
          conference: null,
          attendees: [
            {
              email: 'invitee@example.test',
              name: 'Invitee',
              role: 'required',
              responseStatus: 'needs_action',
              isOrganizer: false,
            },
          ],
        },
      },
      projection.database
    )

    expect(projection.selectedTables).toEqual(['integration_account', 'external_container'])
    expect(projection.conditions.integration_account).toEqual(
      expect.arrayContaining([
        ['id', '=', MICROSOFT_ACCOUNT_ID],
        ['tenant_id', '=', TENANT_ID],
        ['user_id', '=', OWNER_ID],
        ['provider', '=', 'microsoft'],
        ['status', '=', 'active'],
      ])
    )
    expect(projection.conditions.external_container).toEqual(
      expect.arrayContaining([
        ['id', '=', 'container-ms'],
        ['tenant_id', '=', TENANT_ID],
        ['user_id', '=', OWNER_ID],
        ['source_account_id', '=', MICROSOFT_ACCOUNT_ID],
        ['source_provider', '=', 'microsoft'],
        ['product', '=', 'calendar'],
        ['deleted_at', 'is', null],
      ])
    )
    expect(projection.inserts).toHaveLength(2)
    expect(projection.inserts[0]).toMatchObject({
      table: 'calendar_event',
      values: {
        tenant_id: TENANT_ID,
        user_id: OWNER_ID,
        source_provider: 'microsoft',
        source_account_id: MICROSOFT_ACCOUNT_ID,
        source_object_id: 'provider-event-created-1',
        calendar_container_id: 'container-ms',
        title: 'Planning',
      },
    })
    expect(projection.inserts[1]).toEqual({
      table: 'calendar_attendee',
      values: {
        calendar_event_id: 'local-event-1',
        name: 'Invitee',
        email: 'invitee@example.test',
        role: 'required',
        response_status: 'needs_action',
        is_organizer: false,
        is_self: false,
      },
    })
    expect(projection.inserts[1]!.values).not.toHaveProperty('id')
    expect(projection.conflictColumns).toEqual([
      ['tenant_id', 'user_id', 'source_provider', 'source_account_id', 'source_object_id'],
      ['calendar_event_id', 'email'],
    ])
  })

  it('requires the authenticated human owner before account or provider access', async () => {
    const providerPorts = ports()

    await expect(
      executeCalendarProviderWrite({
        context: ownerContext('different-principal', OWNER_ID),
        action: createAction(),
        idempotencyKey: 'durable-server-step-1',
        ports: providerPorts,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })

    expect(providerPorts.listAccounts).not.toHaveBeenCalled()
    expect(providerPorts.createGoogle).not.toHaveBeenCalled()
  })

  it('uses the configured Google default account primary calendar without invitations', async () => {
    const providerPorts = ports()

    const result = await executeCalendarProviderWrite({
      context: ownerContext(),
      action: createAction(),
      idempotencyKey: 'durable-server-step-1',
      ports: providerPorts,
    })

    expect(providerPorts.listAccounts).toHaveBeenCalledWith(TENANT_ID, OWNER_ID)
    expect(providerPorts.resolveDefaultCalendarAccount).toHaveBeenCalledWith(TENANT_ID, OWNER_ID)
    expect(providerPorts.getAccessToken).toHaveBeenCalledWith(
      expect.objectContaining({ id: GOOGLE_ACCOUNT_ID })
    )
    expect(providerPorts.createGoogle).toHaveBeenCalledWith(
      'tenant-scoped-token',
      expect.objectContaining({ title: 'Planning' }),
      'primary',
      'durable-server-step-1'
    )
    expect(providerPorts.projectCreatedEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        userId: OWNER_ID,
        provider: 'google',
        accountId: GOOGLE_ACCOUNT_ID,
        providerEventId: 'google-event-1',
        calendarContainerId: null,
      })
    )
    expect(providerPorts.syncCalendar).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      provider: 'google',
      provider_event_id: 'google-event-1',
      selection_source: 'default_account_resolution',
      reminder_policy: { mode: 'calendar_defaults', effective: null },
      projection_sync: { success: true, synced_count: 1 },
    })
  })

  it('uses the sole eligible calendar account when no preference is saved', async () => {
    const soleAccount = account('google', GOOGLE_ACCOUNT_ID, 'owner@gmail.test')
    const defaultAccounts = new DefaultIntegrationAccountService({
      store: {
        read: vi.fn(async () => null),
        patch: vi.fn(async () => undefined),
      },
      listActiveAccounts: vi.fn(async () => [soleAccount]),
    })
    const providerPorts = ports({
      listAccounts: vi.fn(async () => [soleAccount]),
      resolveDefaultCalendarAccount: vi.fn((tenantId, userId) =>
        defaultAccounts.resolveDefaultAccount(tenantId, userId, 'calendar')
      ),
    })

    const result = await executeCalendarProviderWrite({
      context: ownerContext(),
      action: createAction(),
      idempotencyKey: 'durable-server-step-1',
      ports: providerPorts,
    })

    expect(providerPorts.resolveDefaultCalendarAccount).toHaveBeenCalledWith(TENANT_ID, OWNER_ID)
    expect(providerPorts.createGoogle).toHaveBeenCalledOnce()
    expect(result).toMatchObject({ provider: 'google', provider_event_id: 'google-event-1' })
  })

  it.each(['unset', 'unavailable'] as const)(
    'asks which calendar to use and offers to save it when the default is %s',
    async (state) => {
      const accounts =
        state === 'unset'
          ? [
              account('google', GOOGLE_ACCOUNT_ID, 'owner@gmail.test'),
              account('microsoft', MICROSOFT_ACCOUNT_ID, 'owner@tenant.example'),
            ]
          : [account('google', GOOGLE_ACCOUNT_ID, 'owner@gmail.test')]
      const providerPorts = ports({
        listAccounts: vi.fn(async () => accounts),
        resolveDefaultCalendarAccount: vi.fn(async () => ({ state, account: null })),
      })

      await expect(
        executeCalendarProviderWrite({
          context: ownerContext(),
          action: createAction(),
          idempotencyKey: 'durable-server-step-1',
          ports: providerPorts,
        })
      ).rejects.toMatchObject({
        code: 'CALENDAR_SELECTION_REQUIRED',
        message: expect.stringContaining('/account/connections#default-accounts'),
      })
      expect(providerPorts.resolveDefaultCalendarAccount).toHaveBeenCalledWith(TENANT_ID, OWNER_ID)
      expect(providerPorts.getAccessToken).not.toHaveBeenCalled()
      expect(providerPorts.createGoogle).not.toHaveBeenCalled()
    }
  )

  it('uses the saved default account primary calendar without model-selected calendar ids', async () => {
    const googleAccount = account('google', GOOGLE_ACCOUNT_ID, 'owner@gmail.test')
    const msAccount = account('microsoft', MICROSOFT_ACCOUNT_ID, 'owner@tenant.example')
    const providerPorts = ports({
      listAccounts: vi.fn(async () => [googleAccount, msAccount]),
      resolveDefaultCalendarAccount: vi.fn(async () => ({
        state: 'available',
        account: msAccount,
      })),
      listContainers: vi.fn(async () => []),
    })

    const result = await executeCalendarProviderWrite({
      context: ownerContext(),
      action: createAction(),
      idempotencyKey: 'durable-server-step-2',
      ports: providerPorts,
    })

    expect(providerPorts.createMicrosoft).toHaveBeenCalledWith(
      'tenant-scoped-token',
      expect.any(Object),
      { userId: 'owner@tenant.example', calendarId: null },
      'durable-server-step-2'
    )
    expect(providerPorts.listContainers).not.toHaveBeenCalled()
    expect(providerPorts.createGoogle).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      provider: 'microsoft',
      provider_event_id: 'ms-event-1',
      selection_source: 'default_account_resolution',
    })
  })

  it('uses the provider primary calendar rather than asking when the default account has multiple calendars', async () => {
    const providerPorts = ports({
      listContainers: vi.fn(async () => [
        {
          id: 'container-1',
          source_account_id: GOOGLE_ACCOUNT_ID,
          source_provider: 'google',
          source_container_id: 'calendar-one',
          name: 'One',
        },
        {
          id: 'container-2',
          source_account_id: GOOGLE_ACCOUNT_ID,
          source_provider: 'google',
          source_container_id: 'calendar-two',
          name: 'Two',
        },
      ]),
    })

    const result = await executeCalendarProviderWrite({
      context: ownerContext(),
      action: createAction(),
      idempotencyKey: 'durable-server-step-1',
      ports: providerPorts,
    })
    expect(providerPorts.createGoogle).toHaveBeenCalledWith(
      'tenant-scoped-token',
      expect.any(Object),
      'primary',
      'durable-server-step-1'
    )
    expect(providerPorts.listContainers).not.toHaveBeenCalled()
    expect(result).toMatchObject({ provider: 'google', projection_sync: { success: true } })
  })

  it('uses the connected Microsoft account identity and selected provider calendar id', async () => {
    const msAccount = account('microsoft', MICROSOFT_ACCOUNT_ID, 'owner@tenant.example')
    const providerPorts = ports({
      listAccounts: vi.fn(async () => [msAccount]),
      listContainers: vi.fn(async () => [
        {
          id: 'container-ms',
          source_account_id: MICROSOFT_ACCOUNT_ID,
          source_provider: 'microsoft',
          source_container_id: 'AAMk-calendar',
          name: 'Owner Calendar',
        },
      ]),
    })

    const result = await executeCalendarProviderWrite({
      context: ownerContext(),
      action: createAction({ calendar_id: 'container-ms' }),
      idempotencyKey: 'durable-server-step-2',
      ports: providerPorts,
    })

    expect(providerPorts.createMicrosoft).toHaveBeenCalledWith(
      'tenant-scoped-token',
      expect.any(Object),
      { userId: 'owner@tenant.example', calendarId: 'AAMk-calendar' },
      'durable-server-step-2'
    )
    expect(providerPorts.projectCreatedEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        userId: OWNER_ID,
        provider: 'microsoft',
        accountId: MICROSOFT_ACCOUNT_ID,
        providerEventId: 'ms-event-1',
        calendarContainerId: 'container-ms',
      })
    )
    expect(providerPorts.resolveDefaultCalendarAccount).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      provider: 'microsoft',
      provider_event_id: 'ms-event-1',
      selection_source: 'explicit_calendar',
    })
  })

  it('updates and cancels only owner-scoped projected events and reports projection lag separately', async () => {
    const ownedEvent = {
      id: 'internal-event-1',
      source_provider: 'google',
      source_account_id: GOOGLE_ACCOUNT_ID,
      source_object_id: 'provider-event-1',
      calendar_container_id: 'container-1',
      title: 'Planning',
      description: null,
      location: null,
      is_all_day: false,
      start_time: new Date('2026-10-03T09:00:00.000Z'),
      end_time: new Date('2026-10-03T10:00:00.000Z'),
      status: 'confirmed',
    }
    const providerPorts = ports({
      findOwnedEvent: vi.fn(async (input) => {
        expect(input).toEqual({
          tenantId: TENANT_ID,
          userId: OWNER_ID,
          eventId: 'internal-event-1',
        })
        return ownedEvent
      }),
      listContainers: vi.fn(async () => [
        {
          id: 'container-1',
          source_account_id: GOOGLE_ACCOUNT_ID,
          source_provider: 'google',
          source_container_id: 'calendar-provider-1',
          name: 'Owner Calendar',
        },
      ]),
      syncCalendar: vi.fn(
        async () =>
          ({
            success: false,
            results: { calendar: { success: false, synced_count: 0, errors: ['sync pending'] } },
            errors: [],
          }) as any
      ),
    })

    vi.mocked(providerPorts.projectUpdatedEvent).mockRejectedValue(new Error('projection pending'))

    for (const type of ['calendar.event.update', 'calendar.event.cancel']) {
      vi.mocked(providerPorts.directGoogleAudience).mockResolvedValueOnce({ etag: 'with-guests', guests: true })
      await expect(executeCalendarProviderWrite({
        context: ownerContext(), action: { type, payload: { event_id: 'internal-event-1' } } as any,
        idempotencyKey: 'durable-guest-' + type, ports: providerPorts,
      })).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED', message: 'GOOGLE_GUEST_APPROVAL_REQUIRED' })
    }
    expect(providerPorts.updateGoogle).not.toHaveBeenCalled()
    expect(providerPorts.deleteGoogle).not.toHaveBeenCalled()

    const updated = await executeCalendarProviderWrite({
      context: ownerContext(),
      action: {
        type: 'calendar.event.update',
        payload: { event_id: 'internal-event-1', title: 'TEST moved' },
      } as any,
      idempotencyKey: 'durable-server-step-3',
      ports: providerPorts,
    })
    const cancelled = await executeCalendarProviderWrite({
      context: ownerContext(),
      action: { type: 'calendar.event.cancel', payload: { event_id: 'internal-event-1' } } as any,
      idempotencyKey: 'durable-server-step-4',
      ports: providerPorts,
    })

    expect(providerPorts.updateGoogle).toHaveBeenCalledWith(
      'tenant-scoped-token',
      'provider-event-1',
      expect.objectContaining({ title: 'TEST moved' }),
      'calendar-provider-1', 'checked-version'
    )
    expect(providerPorts.deleteGoogle).toHaveBeenCalledWith(
      'tenant-scoped-token',
      'provider-event-1',
      'calendar-provider-1', 'checked-version'
    )
    expect(updated.projection_sync).toMatchObject({ success: false, errors: ['sync pending'] })
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.projection_sync).toMatchObject({ success: true, synced_count: 1 })
    expect(providerPorts.projectDeletedEvent).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      userId: OWNER_ID,
      eventId: 'internal-event-1',
    })
  })

  it('projects a confirmed provider time change immediately even when full account sync would exhaust its budget', async () => {
    const providerPorts = ports({
      findOwnedEvent: vi.fn(async () => ({
        id: 'internal-event-1',
        source_provider: 'google',
        source_account_id: GOOGLE_ACCOUNT_ID,
        source_object_id: 'provider-event-1',
        calendar_container_id: null,
        title: 'Planning',
        description: null,
        location: null,
        is_all_day: false,
        start_time: new Date('2026-10-03T09:00:00.000Z'),
        end_time: new Date('2026-10-03T09:15:00.000Z'),
        status: 'confirmed',
      })),
      syncCalendar: vi.fn(async () => {
        throw new Error('account sync budget exhausted')
      }),
    })

    const result = await executeCalendarProviderWrite({
      context: ownerContext(),
      action: {
        type: 'calendar.event.update',
        payload: {
          event_id: 'internal-event-1',
          start_time: '2026-10-03T09:30:00.000Z',
          end_time: '2026-10-03T09:45:00.000Z',
        },
      } as any,
      idempotencyKey: 'durable-server-step-5',
      ports: providerPorts,
    })

    expect(providerPorts.updateGoogle).toHaveBeenCalledOnce()
    expect(providerPorts.projectUpdatedEvent).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      userId: OWNER_ID,
      eventId: 'internal-event-1',
      changes: {
        start_time: new Date('2026-10-03T09:30:00.000Z'),
        end_time: new Date('2026-10-03T09:45:00.000Z'),
      },
    })
    expect(providerPorts.syncCalendar).not.toHaveBeenCalled()
    expect(result.projection_sync).toEqual({ success: true, synced_count: 1, errors: [] })
  })

  it('does not treat a successful full sync count as confirmation of the created event', async () => {
    const providerPorts = ports({
      projectCreatedEvent: vi.fn(async () => {
        throw new Error('local projection unavailable')
      }),
      syncCalendar: vi.fn(
        async () =>
          ({
            success: true,
            results: {
              calendar: { success: true, synced_count: 66, errors: [] },
            },
            errors: [],
          }) as any
      ),
    })

    const result = await executeCalendarProviderWrite({
      context: ownerContext(),
      action: createAction(),
      idempotencyKey: 'durable-server-step-7',
      ports: providerPorts,
    })

    expect(providerPorts.projectCreatedEvent).toHaveBeenCalledOnce()
    expect(providerPorts.syncCalendar).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      userId: OWNER_ID,
      provider: 'google',
      accountId: GOOGLE_ACCOUNT_ID,
    })
    expect(result).toMatchObject({
      provider_event_id: 'google-event-1',
      selection_source: 'default_account_resolution',
      projection_sync: {
        success: false,
        synced_count: 66,
        errors: [
          'Provider event was created, but the exact event projection could not be confirmed; sync counts do not identify the created event.',
        ],
      },
    })
  })

  it('keeps provider success distinct from a failed immediate projection', async () => {
    const providerPorts = ports({
      findOwnedEvent: vi.fn(async () => ({
        id: 'internal-event-1',
        source_provider: 'google',
        source_account_id: GOOGLE_ACCOUNT_ID,
        source_object_id: 'provider-event-1',
        calendar_container_id: null,
        title: 'Planning',
        description: null,
        location: null,
        is_all_day: false,
        start_time: new Date('2026-10-03T09:00:00.000Z'),
        end_time: new Date('2026-10-03T09:15:00.000Z'),
        status: 'confirmed',
      })),
      projectUpdatedEvent: vi.fn(async () => {
        throw new Error('local projection unavailable')
      }),
      syncCalendar: vi.fn(
        async () =>
          ({
            success: false,
            results: {
              calendar: { success: false, synced_count: 0, errors: ['budget exhausted'] },
            },
            errors: [],
          }) as any
      ),
    })

    const result = await executeCalendarProviderWrite({
      context: ownerContext(),
      action: {
        type: 'calendar.event.update',
        payload: { event_id: 'internal-event-1', title: 'New title' },
      } as any,
      idempotencyKey: 'durable-server-step-6',
      ports: providerPorts,
    })

    expect(providerPorts.updateGoogle).toHaveBeenCalledOnce()
    expect(providerPorts.syncCalendar).toHaveBeenCalledOnce()
    expect(result.projection_sync).toEqual({
      success: false,
      synced_count: 0,
      errors: ['budget exhausted'],
    })
  })
  it('derives Microsoft write identity format from the selected account committed marker', async () => {
    const msAccount = account('microsoft', MICROSOFT_ACCOUNT_ID, 'owner@tenant.example')
    msAccount.delta_cursor = { calendar: { _sara_microsoft_id_type: 'restImmutableEntryId' } }
    const providerPorts = ports({ listAccounts: vi.fn(async () => [msAccount]),
      resolveDefaultCalendarAccount: vi.fn(async () => ({ state: 'available', account: msAccount })) })
    await executeCalendarProviderWrite({ context: ownerContext(), action: createAction(), idempotencyKey: 'durable-immutable-step', ports: providerPorts })
    expect(providerPorts.createMicrosoft).toHaveBeenCalledWith('tenant-scoped-token', expect.any(Object),
      { userId: 'owner@tenant.example', calendarId: null, idType: 'restImmutableEntryId' }, 'durable-immutable-step')
  })

})
