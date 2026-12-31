import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../../../config/database'
import { defaultIntegrationAccountService } from '../../../../services/DefaultIntegrationAccountService'
import { readCanonicalCalendars, resolveDefaultCalendarId } from './calendarTools'

vi.mock('../../../../services/DefaultIntegrationAccountService', () => ({
  defaultIntegrationAccountService: { resolveDefaultAccount: vi.fn() },
}))
beforeEach(() => {
  vi.mocked(defaultIntegrationAccountService.resolveDefaultAccount).mockReset().mockResolvedValue({ state: 'unset', account: null })
})

vi.mock('./shared', () => ({
  requireCalendarUserId: (input: { userId?: string }) => {
    if (!input.userId) throw new Error('Calendar owner required')
    return input.userId
  },
  calendarPreparedSemanticsService: {},
  notFoundError: vi.fn(), loadCalendarEventRows: vi.fn(), loadCalendarAttendeesByEventIds: vi.fn(),
  buildCalendarLookupManyResult: vi.fn(), loadCalendarEventById: vi.fn(), calendarEventResponse: vi.fn(),
}))
vi.mock('./references', () => ({
  calendarRef: (_input: unknown, id: string) => ({
    '00000000-0000-4000-8000-000000000001': 'calendar-1',
    '00000000-0000-4000-8000-000000000002': 'calendar-2',
    '00000000-0000-4000-8000-000000000003': 'calendar-3',
  } as Record<string, string>)[id],
  resolveCalendarEventId: vi.fn(),
}))

const input = { tenantId: 'owner-tenant', userId: 'owner-user', agentId: 'fixture', payload: {} } as never
const rows = [
  { id: '00000000-0000-4000-8000-000000000001', name: 'Default owner settings',
    attributes: { visible_by_default: false }, owner_settings: {} },
  { id: '00000000-0000-4000-8000-000000000002', name: 'Enabled by owner',
    attributes: { visible_by_default: false }, owner_settings: { enabled: true } },
  { id: '00000000-0000-4000-8000-000000000003', name: 'Disabled by owner',
    attributes: { visible_by_default: true }, owner_settings: { enabled: false } },
].map(row => ({ ...row, source_provider: 'google', account_label: 'Owner calendar account',
  account_status: 'active', is_primary: true, sync_state: 'active' }))

function directoryDatabase(sourceRows: Record<string, any>[] = rows) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      return { rows: query.sql.includes('coalesce(') ? sourceRows.filter(row => row.owner_settings.enabled !== false) : sourceRows }
    },
    streamQuery: async function* () { throw new Error('unused') },
  }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, queries }
}

describe('calendar directory owner visibility', () => {
  it('filters disabled calendars in the scoped SQL and keeps default/owner-enabled calendars despite legacy attributes', async () => {
    const { db, queries } = directoryDatabase()
    try {
      const result = await readCanonicalCalendars({ input, db }, {})
      expect(queries).toHaveLength(1)
      expect(queries[0].sql).toContain('"ec"."tenant_id" =')
      expect(queries[0].sql).toContain('"ec"."user_id" =')
      expect(queries[0].parameters).toEqual(expect.arrayContaining(['owner-tenant', 'owner-user']))
      expect(queries[0].sql).toContain('"ec"."owner_settings"')
      expect(queries[0].sql).toContain('coalesce(("ec"."owner_settings" ->> \'enabled\')::boolean, true)')
      expect(queries[0].sql).not.toMatch(/\blimit\b|\boffset\b/i)
      expect(result.count).toBe(2)
      expect(result.calendars).toEqual([
        expect.objectContaining({ ref: 'calendar-1', name: 'Default owner settings', enabled: true, visible_by_default: true }),
        expect.objectContaining({ ref: 'calendar-2', name: 'Enabled by owner', enabled: true, visible_by_default: true }),
      ])
      expect(JSON.stringify(result)).not.toContain('00000000-0000-4000-8000-')
    } finally { await db.destroy() }
  })

  it('returns the owner display name and full original-language description without altering provider data', async () => {
    const description = 'Fortbildung, nur zur Info.\nOriginalsprache beibehalten.'
    const providerRow = { ...rows[1], owner_settings: { enabled: true, display_name: 'Kurs (irrelevant)', description } }
    const before = structuredClone(providerRow)
    const { db } = directoryDatabase([providerRow])
    try {
      const result = await readCanonicalCalendars({ input, db }, {})
      expect(result.calendars).toEqual([expect.objectContaining({ ref: 'calendar-2', name: 'Kurs (irrelevant)', description })])
      expect(providerRow).toEqual(before)
      expect(providerRow.name).toBe('Enabled by owner')
    } finally { await db.destroy() }
  })

  it('includes disabled calendars only when requested and exposes the owner choice instead of the legacy attribute', async () => {
    const { db, queries } = directoryDatabase()
    try {
      const result = await readCanonicalCalendars({ input, db }, { include_hidden: true })
      expect(queries).toHaveLength(1)
      expect(queries[0].sql).not.toContain('coalesce(')
      expect(queries[0].parameters).toEqual(expect.arrayContaining(['owner-tenant', 'owner-user']))
      expect(result.count).toBe(3)
      expect(result.calendars[2]).toMatchObject({ ref: 'calendar-3', name: 'Disabled by owner', enabled: false, visible_by_default: false })
      expect(result.calendars[0]).toMatchObject({ enabled: true, visible_by_default: true })
      expect(result.calendars[1]).toMatchObject({ enabled: true, visible_by_default: true })
    } finally { await db.destroy() }
  })
})


describe('calendar directory default, write capability and owner order', () => {
  function defaultAccount(provider = 'microsoft', id = 'selected-account') {
    vi.mocked(defaultIntegrationAccountService.resolveDefaultAccount).mockResolvedValue({
      state: 'available', account: { id, provider },
    } as never)
  }

  it.each(['google', 'microsoft'])('resolves only the %s primary calendar of the resolved owner account', async provider => {
    defaultAccount(provider)
    const candidates = [
      { ...rows[0], source_account_id: 'other-account', source_provider: provider, attributes: { primary: true, isDefaultCalendar: true } },
      { ...rows[1], source_account_id: 'selected-account', source_provider: provider, attributes: { primary: false, isDefaultCalendar: false } },
      { ...rows[2], source_account_id: 'selected-account', source_provider: provider, attributes: { primary: true, isDefaultCalendar: true } },
    ]
    const { db, queries } = directoryDatabase(candidates)
    try {
      expect(await resolveDefaultCalendarId({ input, db })).toBe(rows[2].id)
      expect(defaultIntegrationAccountService.resolveDefaultAccount).toHaveBeenCalledWith('owner-tenant', 'owner-user', 'calendar')
      expect(queries[0].parameters).toEqual(expect.arrayContaining(['owner-tenant', 'owner-user', 'selected-account']))
      expect(queries[0].sql).toContain('"deleted_at" is null')
      expect(await resolveDefaultCalendarId({ input, db }, [candidates[0], candidates[1]])).toBeNull()
    } finally { await db.destroy() }
  })

  it.each(['unset', 'unavailable'] as const)('does not invent a default when the account is %s', async state => {
    vi.mocked(defaultIntegrationAccountService.resolveDefaultAccount).mockResolvedValue({ state, account: null })
    const { db, queries } = directoryDatabase()
    try {
      expect(await resolveDefaultCalendarId({ input, db })).toBeNull()
      expect(queries).toHaveLength(0)
    } finally { await db.destroy() }
  })

  it.each([
    ['google', 'active', { accessRole: 'owner' }, true],
    ['google', 'active', { accessRole: 'writer' }, true],
    ['google', 'active', { accessRole: 'reader' }, false],
    ['google', 'active', {}, false],
    ['google', 'paused', { accessRole: 'owner' }, false],
    ['microsoft', 'active', { canEdit: true }, true],
    ['microsoft', 'active', {}, true],
    ['microsoft', 'active', { canEdit: false }, false],
    ['microsoft', 'paused', { canEdit: true }, false],
    ['sara', 'active', { canEdit: true }, false],
  ])('reports capability without removing %s/%s calendars (%j)', async (source_provider, account_status, attributes, writable) => {
    const { db } = directoryDatabase([{ ...rows[0], source_provider, account_status, attributes }])
    try {
      const result = await readCanonicalCalendars({ input, db }, { include_paused_accounts: true })
      expect(result.count).toBe(1)
      expect(result.calendars[0]).toMatchObject({ writable, is_default: false })
    } finally { await db.destroy() }
  })

  it('sorts weight before default, preserving primary-account/name ties and every calendar', async () => {
    defaultAccount()
    const candidates = [
      { ...rows[0], name: 'A', source_account_id: 'other-account', source_provider: 'google', owner_settings: { weight: 2 } },
      { ...rows[1], name: 'B', source_account_id: 'selected-account', source_provider: 'microsoft', attributes: { isDefaultCalendar: true }, owner_settings: { weight: 2 } },
      { ...rows[2], name: 'C', source_account_id: 'other-account', source_provider: 'sara', owner_settings: { weight: 3 } },
    ]
    const { db } = directoryDatabase(candidates)
    try {
      const result = await readCanonicalCalendars({ input, db }, {})
      expect(result.count).toBe(3)
      expect(result.calendars.map((c: any) => c.ref)).toEqual(['calendar-3', 'calendar-2', 'calendar-1'])
      expect(result.calendars.filter((c: any) => c.is_default)).toEqual([expect.objectContaining({ ref: 'calendar-2' })])
      candidates[1].attributes = { isDefaultCalendar: false }
      candidates[2].owner_settings.weight = 2
      const ties = await readCanonicalCalendars({ input, db }, {})
      expect(ties.calendars.map((c: any) => c.ref)).toEqual(['calendar-1', 'calendar-2', 'calendar-3'])
      expect(JSON.stringify(result)).not.toContain('selected-account')
      expect(JSON.stringify(result)).not.toContain('00000000-0000-4000-8000-')
    } finally { await db.destroy() }
  })
})
