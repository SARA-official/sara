import { describe, expect, it } from 'vitest'
import {
  DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../config/database'
import { calendarActiveSql, calendarEventActiveSql, calendarStoredEventActiveSql, calendarWeightSql, calendarEventWeightSql, calendarPriorityContext, calendarOwnerSettingsSchema, effectiveCalendarSettings, loadCalendarOwnerSettings } from './CalendarOwnerSettings'

function database(rows: Record<string, unknown>[] = []) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => { queries.push(query); return { rows } },
    streamQuery: async function* () { throw new Error('unused') },
  }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, queries }
}

describe('calendar owner settings', () => {
  it('defaults missing and empty settings to enabled, normal, provider name and no description', () => {
    for (const row of [{ name: 'Provider' }, { name: 'Provider', owner_settings: {} }]) {
      expect(effectiveCalendarSettings(row)).toEqual({ enabled: true, weight: 2, display_name: 'Provider', description: '' })
    }
  })

  const combinations = [true, false].flatMap(enabled => ([1, 2, 3] as const).flatMap(weight =>
    [false, true].flatMap(named => [false, true].map(described => ({ enabled, weight, named, described })))))
  it.each(combinations)('resolves owner settings %j without altering source values', ({ enabled, weight, named, described }) => {
    const row = { name: 'Provider', owner_settings: { enabled, weight,
      ...(named ? { display_name: 'Eigener Kalender' } : {}), ...(described ? { description: 'Nur zur Information' } : {}) } }
    const original = structuredClone(row)
    expect(effectiveCalendarSettings(row)).toEqual({ enabled, weight,
      display_name: named ? 'Eigener Kalender' : 'Provider', description: described ? 'Nur zur Information' : '' })
    expect(row).toEqual(original)
  })

  it('allows clearing owner text and preserves its original language', () => {
    expect(effectiveCalendarSettings({ name: 'Provider', owner_settings: { display_name: '', description: '' } }).display_name).toBe('Provider')
    expect(calendarOwnerSettingsSchema.parse({ display_name: 'Änderungen', description: '  Für Fabian.\nOriginaltext  ' })).toEqual({ display_name: 'Änderungen', description: '  Für Fabian.\nOriginaltext  ' })
    expect(calendarOwnerSettingsSchema.parse({ display_name: 'a'.repeat(120), description: 'x'.repeat(2000) }).display_name).toHaveLength(120)
  })

  it.each([null, [], { enabled: 'false' }, { enabled: null }, { weight: 0 }, { weight: 4 }, { weight: 1.5 },
    { weight: '2' }, { display_name: 'x'.repeat(121) }, { description: 'x'.repeat(2001) }, { unknown: true }])('rejects invalid stored or submitted values %j', value => {
    expect(calendarOwnerSettingsSchema.safeParse(value).success).toBe(false)
    expect(() => effectiveCalendarSettings({ name: 'Provider', owner_settings: value })).toThrow()
  })

  it('loads all active calendar containers scoped to BOTH tenant and user, including disabled calendars', async () => {
    const { db, queries } = database([{ id: 'one', name: 'Provider', owner_settings: {} },
      { id: 'two', name: 'Other', owner_settings: { enabled: false, weight: 1 } }])
    try {
      const result = await loadCalendarOwnerSettings(db, 'tenant-a', 'user-a')
      expect(result.size).toBe(2)
      expect(result.get('two')).toMatchObject({ enabled: false, weight: 1 })
      expect(queries).toHaveLength(1)
      expect(queries[0].parameters).toEqual(['tenant-a', 'user-a', 'calendar', 'calendar'])
      expect(queries[0].sql).toContain('"tenant_id" = $1 and "user_id" = $2')
      expect(queries[0].sql).toContain('"product" = $3 and "container_type" = $4 and "deleted_at" is null')
      expect(queries[0].sql).not.toMatch(/limit|offset/i)
    } finally { await db.destroy() }
  })

  it('filters event rows by their own container, tenant and user without changing joins, limits or event locks', async () => {
    const { db } = database()
    try {
      const query = db.selectFrom('calendar_event as ce').select('ce.id')
        .where(calendarEventActiveSql('ce')).forUpdate().compile()
      expect(query.sql).toContain('not exists (select 1 from public.external_container calendar_owner')
      expect(query.sql).toContain('calendar_owner.id="ce"."calendar_container_id"')
      expect(query.sql).toContain('calendar_owner.tenant_id="ce"."tenant_id"')
      expect(query.sql).toContain('calendar_owner.user_id="ce"."user_id"')
      expect(query.sql).toContain('and not coalesce(("calendar_owner"."owner_settings" ->> \'enabled\')::boolean, true)')
      expect(query.sql).not.toMatch(/\bjoin\b|\blimit\b|\boffset\b/i)
      expect(query.sql).toMatch(/for update$/)
      expect(query.parameters).toEqual([])
    } finally { await db.destroy() }
  })

  it('hides stored projections only through the same scoped event and nested calendar owner choice', async () => {
    const { db } = database()
    try {
      const query = db.selectFrom('prepared_schedule_brief as brief').select('brief.calendar_event_id')
        .where(calendarStoredEventActiveSql('brief', 'calendar_event_id')).compile()
      expect(query.sql).toContain('not exists (select 1 from public.calendar_event calendar_source')
      expect(query.sql).toContain('calendar_source.id="brief"."calendar_event_id"')
      expect(query.sql).toContain('calendar_source.tenant_id="brief"."tenant_id"')
      expect(query.sql).toContain('calendar_source.user_id="brief"."user_id"')
      expect(query.sql).toContain('and not not exists (select 1 from public.external_container calendar_owner')
      expect(query.sql).toContain('calendar_owner.id="calendar_source"."calendar_container_id"')
      expect(query.sql).toContain('calendar_owner.tenant_id="calendar_source"."tenant_id"')
      expect(query.sql).toContain('calendar_owner.user_id="calendar_source"."user_id"')
      expect(query.sql).toContain('"calendar_owner"."owner_settings"')
      expect(query.sql).not.toMatch(/\blimit\b|\boffset\b/i)
      expect(query.parameters).toEqual([])
    } finally { await db.destroy() }
  })

  it('uses normal as the SQL weight default and binds event weight to its own container, tenant and user', async () => {
    const { db } = database()
    try {
      const direct = calendarWeightSql('ec').compile(db)
      expect(direct.sql).toContain('"ec"."owner_settings"')
      expect(direct.sql).toContain("'weight'")
      expect(direct.sql).toMatch(/coalesce\([\s\S]*,\s*2\)/i)
      const query = db.selectFrom('calendar_event as ce')
        .select(calendarEventWeightSql('ce').as('calendar_weight')).compile()
      expect(query.sql).toContain('"ce"."calendar_container_id"')
      expect(query.sql).toMatch(/(?:\.tenant_id|\."tenant_id")\s*=\s*"ce"\."tenant_id"/)
      expect(query.sql).toMatch(/(?:\.user_id|\."user_id")\s*=\s*"ce"\."user_id"/)
      expect(query.sql).toMatch(/coalesce\([\s\S]*,\s*2\)/i)
      expect(query.sql).not.toMatch(/\bjoin\b|\blimit\b|\boffset\b/i)
      expect(query.parameters).toEqual([])
    } finally { await db.destroy() }
  })

  it.each([
    [1, 'low'], [2, 'normal'], [3, 'high'], [undefined, 'normal'],
  ] as const)('supplies the English owner-priority context for weight %s', (weight, label) => {
    expect(calendarPriorityContext(weight)).toBe('Calendar priority set by the owner: ' + label)
  })

  it('quotes the calendar alias as an identifier, never executable SQL', async () => {
    const { db } = database()
    try {
      const compiled = db.selectFrom('external_container as ec').select('ec.id').where(calendarActiveSql('ec')).compile()
      expect(compiled.sql).toContain('coalesce(("ec"."owner_settings" ->> \'enabled\')::boolean, true)')
      const untrusted = calendarActiveSql('ec"; DROP TABLE test; --').compile(db)
      expect(untrusted.sql).toContain('"ec""; DROP TABLE test; --"."owner_settings"')
      expect(untrusted.parameters).toEqual([])
    } finally { await db.destroy() }
  })
})
