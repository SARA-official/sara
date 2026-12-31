import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../config/database'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { updateCalendarOwnerSettings, type CalendarOwnerSettings } from './CalendarOwnerSettings'

const effects = vi.hoisted(() => ({ audit: vi.fn(), rebuild: vi.fn() }))
vi.mock('../settings/SettingsAuditService', () => ({ writeSettingsMutationAudit: effects.audit }))
vi.mock('./lagebild/BriefingInspectionService', () => ({
  BriefingInspectionService: class { rebuild = effects.rebuild },
}))

const scope = { tenantId: '00000000-0000-4000-8000-00000000000a', userId: '00000000-0000-4000-8000-00000000000b' }
const calendarId = '00000000-0000-4000-8000-00000000000c'
const requestId = '00000000-0000-4000-8000-00000000000d'
const version = '2026-11-10T08:00:00.123456Z'
const nextVersion = '2026-11-10T08:00:01.654321Z'
interface CalendarRow {
  id: string
  name: string
  owner_settings: CalendarOwnerSettings
  settings_version: string
}

function settingsParameter(query: CompiledQuery): CalendarOwnerSettings {
  for (const value of query.parameters) {
    if (value && typeof value === 'object' && !(value instanceof Date)) return value as CalendarOwnerSettings
    if (typeof value === 'string' && value.startsWith('{')) return JSON.parse(value) as CalendarOwnerSettings
  }
  throw new Error('Expected persisted owner settings in compiled update parameters')
}

function scriptedDatabase(initial: CalendarOwnerSettings = {}, found = true) {
  const queries: CompiledQuery[] = []
  let row: CalendarRow = { id: calendarId, name: 'Provider name', owner_settings: initial, settings_version: version }
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      if (query.sql.includes('from "external_container"')) return { rows: found ? [row] : [] }
      if (query.sql.startsWith('update "external_container"')) {
        row = { ...row, owner_settings: settingsParameter(query), settings_version: nextVersion }
        return { rows: [row], numAffectedRows: 1n }
      }
      throw new Error(`Unexpected SQL in calendar settings mutation test: ${query.sql}`)
    },
    streamQuery: async function* () { throw new Error('unused') },
  }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, queries, stored: () => row.owner_settings }
}

const inScope = <T>(action: () => T): T => runWithDatabaseTenantContext(scope, action)
const mutations = (queries: CompiledQuery[]) => queries.filter(query => query.sql.startsWith('update '))

beforeEach(() => {
  effects.audit.mockReset().mockResolvedValue(undefined)
  effects.rebuild.mockReset().mockResolvedValue({ request_id: requestId, progress: { state: 'queued' } })
})

describe('calendar owner settings mutation', () => {
  it('merges a partial update and audits/rebuilds only the calendar section once', async () => {
    const original: CalendarOwnerSettings = { enabled: true, display_name: 'Eigener Name', description: 'Originalbeschreibung', weight: 3 }
    const { db, queries, stored } = scriptedDatabase(original)
    try {
      const result = await inScope(() => updateCalendarOwnerSettings(db, scope, calendarId,
        { expected_version: version, patch: { enabled: false } }, requestId))
      expect(stored()).toEqual({ ...original, enabled: false })
      expect(original.enabled).toBe(true)
      expect(result).toMatchObject({ changed: true, settings_version: nextVersion,
        settings: { enabled: false, display_name: 'Eigener Name', description: 'Originalbeschreibung', weight: 3 } })
      const read = queries.find(query => query.sql.includes('from "external_container"'))!
      expect(read.sql).toContain('for update')
      expect(read.sql).toContain('"tenant_id" =')
      expect(read.sql).toContain('"user_id" =')
      expect(read.sql).toContain('"id" =')
      expect(read.sql).toContain('"product" =')
      expect(read.sql).toContain('"container_type" =')
      expect(read.sql).toContain('"deleted_at" is null')
      expect(read.parameters).toEqual(expect.arrayContaining([scope.tenantId, scope.userId, calendarId, 'calendar']))
      expect(mutations(queries)).toHaveLength(1)
      expect(mutations(queries)[0].sql).toContain('clock_timestamp()')
      expect(mutations(queries)[0].parameters).toEqual(expect.arrayContaining([scope.tenantId, scope.userId, calendarId]))
      expect(effects.audit).toHaveBeenCalledOnce()
      expect(effects.audit.mock.calls[0]?.[1]).toMatchObject({ tenantId: scope.tenantId, actorUserId: scope.userId, requestId, operation: 'update' })
      expect(effects.rebuild).toHaveBeenCalledOnce()
      expect(effects.rebuild).toHaveBeenCalledWith(scope, { sections: ['calendar'], request_id: requestId, trigger: 'settings' })
    } finally { await db.destroy() }
  })

  it('persists all four choices and returns their effective values', async () => {
    const { db, stored } = scriptedDatabase()
    const patch: CalendarOwnerSettings = { enabled: false, display_name: 'Kurs (irrelevant)', description: 'Fortbildung, nur zur Info', weight: 1 }
    try {
      const result = await inScope(() => updateCalendarOwnerSettings(db, scope, calendarId, { expected_version: version, patch }, requestId))
      expect(stored()).toEqual(patch)
      expect(result.settings).toEqual(patch)
      expect(result.changed).toBe(true)
      expect(effects.audit).toHaveBeenCalledOnce()
      expect(effects.rebuild).toHaveBeenCalledOnce()
    } finally { await db.destroy() }
  })

  it('does not mutate, audit or rebuild an unchanged patch', async () => {
    const { db, queries } = scriptedDatabase({ enabled: false, weight: 1 })
    try {
      await expect(inScope(() => updateCalendarOwnerSettings(db, scope, calendarId,
        { expected_version: version, patch: { enabled: false } }, requestId))).resolves.toMatchObject({ changed: false, settings_version: version })
      expect(mutations(queries)).toHaveLength(0)
      expect(effects.audit).not.toHaveBeenCalled()
      expect(effects.rebuild).not.toHaveBeenCalled()
    } finally { await db.destroy() }
  })

  it.each([
    { tenantId: '00000000-0000-4000-8000-00000000000e', userId: scope.userId },
    { tenantId: scope.tenantId, userId: '00000000-0000-4000-8000-00000000000f' },
    {},
  ])('denies an unmatched authenticated actor before any SQL: %j', async actor => {
    const { db, queries } = scriptedDatabase()
    try {
      await expect(runWithDatabaseTenantContext(actor, () => updateCalendarOwnerSettings(db, scope, calendarId,
        { expected_version: version, patch: { enabled: false } }, requestId))).rejects.toMatchObject({ statusCode: 403 })
      expect(queries).toHaveLength(0)
      expect(effects.audit).not.toHaveBeenCalled()
      expect(effects.rebuild).not.toHaveBeenCalled()
    } finally { await db.destroy() }
  })

  it('returns 404 for a calendar unavailable in the authenticated tenant/user scope', async () => {
    const { db, queries } = scriptedDatabase({}, false)
    try {
      await expect(inScope(() => updateCalendarOwnerSettings(db, scope, calendarId,
        { expected_version: version, patch: { enabled: false } }, requestId))).rejects.toMatchObject({ statusCode: 404 })
      expect(mutations(queries)).toHaveLength(0)
      expect(effects.audit).not.toHaveBeenCalled()
      expect(effects.rebuild).not.toHaveBeenCalled()
    } finally { await db.destroy() }
  })

  it('rejects a stale microsecond version before mutation', async () => {
    const { db, queries } = scriptedDatabase()
    try {
      await expect(inScope(() => updateCalendarOwnerSettings(db, scope, calendarId,
        { expected_version: '2026-11-10T08:00:00.123455Z', patch: { enabled: false } }, requestId))).rejects.toMatchObject({ statusCode: 409 })
      expect(mutations(queries)).toHaveLength(0)
      expect(effects.audit).not.toHaveBeenCalled()
      expect(effects.rebuild).not.toHaveBeenCalled()
    } finally { await db.destroy() }
  })

  it.each([
    { expected_version: 'not-a-version', patch: { enabled: false } },
    { expected_version: version, patch: {} },
    { expected_version: version, patch: { enabled: false }, tenant_id: 'untrusted' },
  ])('rejects malformed concurrency/update envelopes before SQL: %j', async input => {
    const { db, queries } = scriptedDatabase()
    try {
      await expect(inScope(() => updateCalendarOwnerSettings(db, scope, calendarId, input, requestId))).rejects.toBeDefined()
      expect(queries).toHaveLength(0)
      expect(effects.audit).not.toHaveBeenCalled()
      expect(effects.rebuild).not.toHaveBeenCalled()
    } finally { await db.destroy() }
  })

  it.each([{ weight: 4 }, { enabled: 'false' }, { display_name: 'x'.repeat(121) }, { description: 'x'.repeat(2001) }])('rejects invalid settings before mutation: %j', async patch => {
    const { db, queries } = scriptedDatabase()
    try {
      await expect(inScope(() => updateCalendarOwnerSettings(db, scope, calendarId,
        { expected_version: version, patch: patch as CalendarOwnerSettings }, requestId))).rejects.toBeDefined()
      expect(mutations(queries)).toHaveLength(0)
      expect(effects.audit).not.toHaveBeenCalled()
      expect(effects.rebuild).not.toHaveBeenCalled()
    } finally { await db.destroy() }
  })
})
