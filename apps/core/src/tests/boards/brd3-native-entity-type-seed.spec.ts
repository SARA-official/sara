/**
 * The lazy native entity type seed for tenants created after the BRD3 migrations.
 *
 * The registry pin PARSES the two committed migration files -- it does not restate them -- and
 * compares their literal VALUES lists and description templates with the service's constants, so
 * the constants cannot drift from what the migrations gave every pre-existing tenant.
 *
 * Everything else runs the real service against a driver-level fake (see
 * `brd3-native-entity-type-seed-fake-db.ts`) through a real Kysely with the real PostgreSQL
 * compiler: short-circuit and cache transitions, the custom-key collision, fail-open behaviour,
 * idempotence, and two first reads racing on the same tenant.
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { BOARD_NATIVE_ENTITY_ADAPTERS_V1 } from '../../services/BoardNativeEntityAdapters'
import {
  BOARD_NATIVE_ENTITY_TYPE_SEED_V1,
  BOARD_NATIVE_FIELD_SEED_V1,
  BOARD_NATIVE_TASK_QUERY_FIELD_SEED_V1,
  BOARD_NATIVE_TITLE_SEED_V1,
  BoardNativeEntityTypeEnsurer,
  type BoardNativeEntityTypeEnsurerLike,
  nativeEntityTypeDescription,
  nativeFieldDescription,
} from '../../services/BoardNativeEntityTypeSeed'
import { BoardService } from '../../services/BoardService'
import { EntitySchemaService } from '../../services/EntitySchemaService'
import { FakeDb } from './brd3-entity-schema-fake-db'
import { FakeRegistryDatabase, type RegistryRow } from './brd3-native-entity-type-seed-fake-db'

const MIGRATIONS = resolve(
  __dirname,
  '../../../../../database/archive/schema-v1-folded-2026-10-05/migrations'
)
const REGISTRY_MIGRATION = readFileSync(
  resolve(MIGRATIONS, 'V20260921190000__brd3_01_entity_registry_v1.sql'),
  'utf8'
)
const FIELDS_MIGRATION = readFileSync(
  resolve(MIGRATIONS, 'V20260921190100__brd3_02_typed_fields_and_values_v1.sql'),
  'utf8'
)
const CONTACT_MIGRATION = readFileSync(
  resolve(MIGRATIONS, 'V20260927172648__board_native_contact_entity_type_v1.sql'),
  'utf8'
)
const SEED_SOURCE = readFileSync(
  resolve(__dirname, '../../services/BoardNativeEntityTypeSeed.ts'),
  'utf8'
)

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '22222222-2222-4222-8222-222222222222'

// ---------------------------------------------------------------------------------------------
// Migration literal reader
// ---------------------------------------------------------------------------------------------

function stripSqlComments(text: string): string {
  return text.replace(/--[^\n]*/g, '')
}

/** The tuples of `INSERT INTO <table> (...) VALUES (...), (...);`, as string/number cells. */
function valuesOf(migration: string, table: string): Array<Array<string | number>> {
  const text = stripSqlComments(migration)
  const start = text.search(new RegExp(`INSERT INTO ${table}\\b`))
  expect(start, `INSERT INTO ${table} not found`).toBeGreaterThanOrEqual(0)
  const valuesAt = text.indexOf('VALUES', start)
  const end = text.indexOf(';', valuesAt)
  const block = text.slice(valuesAt + 'VALUES'.length, end)
  const tuples = [...block.matchAll(/\(([^()]*)\)/g)].map((match) => match[1])
  return tuples.map((tuple) =>
    [...tuple.matchAll(/'((?:[^']|'')*)'|(-?\d+)/g)].map((cell) =>
      cell[1] !== undefined ? cell[1].replace(/''/g, "'") : Number(cell[2])
    )
  )
}

/** The literal template of a `format('<template>', ...)` call that starts with `prefix`. */
function formatTemplate(migration: string, prefix: string): string {
  const match = stripSqlComments(migration).match(new RegExp(`format\\('(${prefix}[^']*)'`))
  expect(match, `format('${prefix}...') not found`).not.toBeNull()
  return (match as RegExpMatchArray)[1]
}

function sprintf(template: string, ...args: string[]): string {
  let index = 0
  return template.replace(/%s/g, () => args[index++] ?? '')
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

/** A settable clock, so the 30 s failure backoff is exercised without timers. */
function testClock(start = 1_000_000) {
  let current = start
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms
    },
  }
}

function ensurer(warn = vi.fn(), clock = testClock()) {
  return { service: new BoardNativeEntityTypeEnsurer({ warn, now: clock.now }), warn, clock }
}

function customTypeRow(key: string): RegistryRow {
  return {
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    tenant_id: tenantId,
    key,
    name_singular: 'My task',
    name_plural: 'My tasks',
    entity_kind: 'custom',
    backing_type: 'generic_record',
    backing_object_type: null,
    backing_table: null,
    title_field_id: null,
  }
}

function pgError(code: string): Error {
  return Object.assign(new Error('permission denied for table entity_type_definition'), { code })
}

const EXPECTED_FIELDS = [...BOARD_NATIVE_FIELD_SEED_V1, ...BOARD_NATIVE_TASK_QUERY_FIELD_SEED_V1]
const EXPECTED_FIELD_COUNT = EXPECTED_FIELDS.length

// ---------------------------------------------------------------------------------------------

describe('native entity type seed: registry pinned to the migrations', () => {
  it('matches every active adapter type, native field and title to the combined V1 seed', () => {
    expect(BOARD_NATIVE_ENTITY_ADAPTERS_V1).toHaveLength(12)
    expect(BOARD_NATIVE_ENTITY_TYPE_SEED_V1).toHaveLength(12)
    expect(BOARD_NATIVE_FIELD_SEED_V1).toHaveLength(62)
    expect(BOARD_NATIVE_TITLE_SEED_V1).toHaveLength(12)

    expect(
      BOARD_NATIVE_ENTITY_ADAPTERS_V1.map((adapter) => ({
        key: adapter.entity_type_key,
        name_singular: adapter.name_singular,
        name_plural: adapter.name_plural,
        backing_object_type: adapter.object_type,
        backing_table: adapter.backing_table,
      }))
    ).toEqual(BOARD_NATIVE_ENTITY_TYPE_SEED_V1)
    expect(
      BOARD_NATIVE_ENTITY_ADAPTERS_V1.flatMap((adapter) =>
        adapter.native_fields.map((field, sort_order) => ({
          entity_type_key: adapter.entity_type_key,
          native_column: field.native_column,
          name: field.name,
          field_type: field.field_type,
          sort_order,
        }))
      )
    ).toEqual(BOARD_NATIVE_FIELD_SEED_V1)
    expect(
      BOARD_NATIVE_ENTITY_ADAPTERS_V1.map((adapter) => ({
        entity_type_key: adapter.entity_type_key,
        title_column: adapter.title_column,
      }))
    ).toEqual(BOARD_NATIVE_TITLE_SEED_V1)
  })

  it('restates the immutable BRD3 registry and the additive Contact row', () => {
    const parsed = valuesOf(REGISTRY_MIGRATION, 'brd3_native_entity_registry').map(
      ([key, name_singular, name_plural, backing_object_type, backing_table]) => ({
        key,
        name_singular,
        name_plural,
        backing_object_type,
        backing_table,
      })
    )
    expect(parsed).toHaveLength(11)
    expect(BOARD_NATIVE_ENTITY_TYPE_SEED_V1.slice(0, 11).map((row) => ({ ...row }))).toEqual(parsed)
    expect(BOARD_NATIVE_ENTITY_TYPE_SEED_V1[11]).toEqual({
      key: 'contact',
      name_singular: 'Contact',
      name_plural: 'Contacts',
      backing_object_type: 'contact',
      backing_table: 'contact',
    })
    expect(CONTACT_MIGRATION).toContain("tenant_row.id, 'contact', 'Contact', 'Contacts'")
    expect(CONTACT_MIGRATION).toContain(
      "'system', 'native_table', 'contact', 'contact', 1, 'active'"
    )
  })

  it('restates the typed-fields migration field VALUES list exactly', () => {
    const parsed = valuesOf(FIELDS_MIGRATION, 'brd3_native_field_registry').map(
      ([entity_type_key, native_column, name, field_type, sort_order]) => ({
        entity_type_key,
        native_column,
        name,
        field_type,
        sort_order,
      })
    )
    expect(parsed).toHaveLength(58)
    expect(BOARD_NATIVE_FIELD_SEED_V1.slice(0, 58).map((row) => ({ ...row }))).toEqual(parsed)
    expect(BOARD_NATIVE_FIELD_SEED_V1.slice(58).map((row) => row.native_column)).toEqual([
      'title_before',
      'first_name',
      'last_name',
      'title_after',
    ])
    for (const field of BOARD_NATIVE_FIELD_SEED_V1.slice(58)) {
      expect(CONTACT_MIGRATION).toContain(
        `('${field.native_column}', '${field.name}', ${field.sort_order})`
      )
    }
  })

  it('restates the title registry exactly, and every title column is one of its type fields', () => {
    const parsed = valuesOf(FIELDS_MIGRATION, 'brd3_native_title_registry').map(
      ([entity_type_key, title_column]) => ({ entity_type_key, title_column })
    )
    expect(BOARD_NATIVE_TITLE_SEED_V1.slice(0, 11).map((row) => ({ ...row }))).toEqual(parsed)
    expect(BOARD_NATIVE_TITLE_SEED_V1[11]).toEqual({
      entity_type_key: 'contact',
      title_column: 'first_name',
    })
    expect(CONTACT_MIGRATION).toContain("title_field.key = 'first_name'")
    const typeKeys = BOARD_NATIVE_ENTITY_TYPE_SEED_V1.map((row) => row.key)
    expect(BOARD_NATIVE_TITLE_SEED_V1.map((row) => row.entity_type_key)).toEqual(typeKeys)
    for (const title of BOARD_NATIVE_TITLE_SEED_V1) {
      expect(
        BOARD_NATIVE_FIELD_SEED_V1.some(
          (field) =>
            field.entity_type_key === title.entity_type_key &&
            field.native_column === title.title_column
        )
      ).toBe(true)
    }
  })

  it('renders descriptions with the migrations own format templates', () => {
    const typeTemplate = formatTemplate(REGISTRY_MIGRATION, 'Native ')
    const fieldTemplate = formatTemplate(FIELDS_MIGRATION, 'Adapter-projected ')
    for (const row of BOARD_NATIVE_ENTITY_TYPE_SEED_V1) {
      expect(nativeEntityTypeDescription(row)).toBe(
        sprintf(typeTemplate, row.name_singular, row.backing_table)
      )
    }
    expect(nativeFieldDescription('task', 'title')).toBe(sprintf(fieldTemplate, 'task', 'title'))
  })

  it('never states a DO UPDATE conflict policy in code (comments may explain why)', () => {
    const code = SEED_SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(code).not.toMatch(/DO\s+UPDATE/i)
    expect(code.match(/ON CONFLICT DO NOTHING/g)).toHaveLength(2)
    expect(code.match(/ON CONFLICT/g)).toHaveLength(2)
  })
})

describe('native entity type seed: first read for a tenant created after the migrations', () => {
  it('writes exactly the migration row shapes, fields and title fields, in one transaction', async () => {
    const fake = new FakeRegistryDatabase()
    const { service, warn } = ensurer()

    const result = await service.ensure(fake.kysely(), tenantId)

    expect(result).toEqual({
      status: 'seeded',
      inserted_types: 12,
      inserted_fields: EXPECTED_FIELD_COUNT,
      titled_types: 12,
      shadowed_keys: [],
    })
    expect(warn).not.toHaveBeenCalled()
    expect(fake.commits).toBe(1)
    expect(fake.epoch).toBe(2)

    const types = fake.typesFor(tenantId)
    expect(
      types
        .map(({ id: _id, title_field_id: _title, ...rest }) => rest)
        .sort((a, b) => String(a.key).localeCompare(String(b.key)))
    ).toEqual(
      BOARD_NATIVE_ENTITY_TYPE_SEED_V1.map((row) => ({
        tenant_id: tenantId,
        key: row.key,
        name_singular: row.name_singular,
        name_plural: row.name_plural,
        description: nativeEntityTypeDescription(row),
        icon: null,
        color: null,
        entity_kind: 'system',
        backing_type: 'native_table',
        backing_object_type: row.backing_object_type,
        backing_table: row.backing_table,
        schema_version: 1,
        status: 'active',
        archived_at: null,
      })).sort((a, b) => a.key.localeCompare(b.key))
    )

    const fields = fake.fieldsFor(tenantId)
    expect(fields).toHaveLength(EXPECTED_FIELD_COUNT)
    for (const seed of EXPECTED_FIELDS) {
      const type = types.find((row) => row.key === seed.entity_type_key) as RegistryRow
      const field = fields.find(
        (row) => row.entity_type_id === type.id && row.key === seed.native_column
      )
      expect(field).toEqual({
        id: expect.any(String),
        tenant_id: tenantId,
        entity_type_id: type.id,
        board_id: null,
        key: seed.native_column,
        name: seed.name,
        description: nativeFieldDescription(String(type.backing_table), seed.native_column),
        field_type: seed.field_type,
        scope: 'object',
        is_system: true,
        native_column: seed.native_column,
        sort_order: seed.sort_order,
        introduced_in_schema_version: 1,
      })
    }
    for (const title of BOARD_NATIVE_TITLE_SEED_V1) {
      const type = types.find((row) => row.key === title.entity_type_key) as RegistryRow
      const titleField = fields.find((row) => row.id === type.title_field_id)
      expect(titleField?.key).toBe(title.title_column)
    }

    expect(fake.statements()).toEqual([
      'probe',
      'settings',
      'insert_types',
      'insert_fields',
      'title',
    ])
    expect(
      fake.queries.filter((query) => query.statement !== 'probe').every((q) => q.inTransaction)
    ).toBe(true)
    for (const query of fake.queries) expect(query.sql).not.toMatch(/DO\s+UPDATE/i)
  })

  it('completes Task query fields for a tenant registered by old Core without replacing fields', async () => {
    const current = new FakeRegistryDatabase()
    await ensurer().service.ensure(current.kysely(), tenantId)
    const types = current.typesFor(tenantId)
    const task = types.find((type) => type.key === 'task')!
    const addedKeys = new Set(BOARD_NATIVE_TASK_QUERY_FIELD_SEED_V1.map((field) => field.native_column))
    const fields = current.fieldsFor(tenantId).filter(
      (field) => field.entity_type_id !== task.id || !addedKeys.has(String(field.key))
    )
    const custom = {
      id: otherTenantId,
      tenant_id: tenantId,
      entity_type_id: task.id,
      board_id: null,
      key: 'tag_ids',
      is_system: false,
      field_type: 'text',
    }
    const fake = new FakeRegistryDatabase({ types, fields: [...fields, custom] })
    const { service } = ensurer()

    await expect(service.ensure(fake.kysely(), tenantId)).resolves.toMatchObject({
      status: 'seeded',
      inserted_types: 0,
      inserted_fields: 19,
      titled_types: 0,
    })
    expect(fake.fieldsFor(tenantId)).toHaveLength(EXPECTED_FIELD_COUNT)
    expect(fake.fieldsFor(tenantId).find((field) => field === custom)).toEqual(custom)
    expect(fake.typesFor(tenantId)).toEqual(types)
  })

  it('does not touch another tenant', async () => {
    const fake = new FakeRegistryDatabase()
    await ensurer().service.ensure(fake.kysely(), tenantId)
    expect(fake.typesFor(otherTenantId)).toEqual([])
    expect(fake.fieldsFor(otherTenantId)).toEqual([])
  })

  it('skips a native type whose backing table is absent, as the registry migration did', async () => {
    const present = BOARD_NATIVE_ENTITY_TYPE_SEED_V1.map((row) => row.backing_table).filter(
      (table) => table !== 'assets'
    )
    const fake = new FakeRegistryDatabase({ presentTables: present })
    const result = await ensurer().service.ensure(fake.kysely(), tenantId)
    expect(result.inserted_types).toBe(11)
    expect(fake.typesFor(tenantId).some((row) => row.key === 'asset')).toBe(false)
  })
})

describe('native entity type seed: short-circuit and cache', () => {
  it('a second call writes nothing, runs no query, and leaves the epoch unchanged', async () => {
    const fake = new FakeRegistryDatabase()
    const db = fake.kysely()
    const { service } = ensurer()
    await service.ensure(db, tenantId)
    const epoch = fake.epoch
    const queries = fake.queries.length

    expect(service.isCachedComplete(tenantId)).toBe(true)
    await expect(service.ensure(db, tenantId)).resolves.toMatchObject({ status: 'cached' })
    expect(fake.queries).toHaveLength(queries)
    expect(fake.epoch).toBe(epoch)
  })

  it('a fresh process on a complete tenant probes once, writes nothing, then caches', async () => {
    const fake = new FakeRegistryDatabase()
    await ensurer().service.ensure(fake.kysely(), tenantId)
    const epoch = fake.epoch
    fake.queries.length = 0

    const { service } = ensurer()
    expect(service.isCachedComplete(tenantId)).toBe(false)
    await expect(service.ensure(fake.kysely(), tenantId)).resolves.toMatchObject({
      status: 'complete',
      inserted_types: 0,
    })
    expect(fake.statements()).toEqual(['probe'])
    expect(fake.commits).toBe(1)
    expect(fake.epoch).toBe(epoch)
    expect(service.isCachedComplete(tenantId)).toBe(true)
  })

  it('never caches a negative answer: a failed seed is retried after the backoff', async () => {
    const fake = new FakeRegistryDatabase()
    fake.failOn('insert_types', pgError('42501'), true)
    const { service, clock } = ensurer()

    await expect(service.ensure(fake.kysely(), tenantId)).resolves.toMatchObject({
      status: 'failed',
    })
    expect(service.isCachedComplete(tenantId)).toBe(false)
    expect(fake.rollbacks).toBe(1)
    expect(fake.typesFor(tenantId)).toEqual([])

    clock.advance(30_000)
    await expect(service.ensure(fake.kysely(), tenantId)).resolves.toMatchObject({
      status: 'seeded',
      inserted_types: 12,
    })
    expect(service.isCachedComplete(tenantId)).toBe(true)
    expect(service.isBackingOff(tenantId)).toBe(false)
  })

  it('bounds the positive cache and evicts the oldest tenant first', async () => {
    const fake = new FakeRegistryDatabase()
    const service = new BoardNativeEntityTypeEnsurer({ maxCachedTenants: 2, warn: vi.fn() })
    const tenants = [
      'aaaaaaaa-0000-4000-8000-000000000001',
      'aaaaaaaa-0000-4000-8000-000000000002',
      'aaaaaaaa-0000-4000-8000-000000000003',
    ]
    for (const tenant of tenants) await service.ensure(fake.kysely(), tenant)
    expect(service.cachedTenantCount).toBe(2)
    expect(service.isCachedComplete(tenants[0])).toBe(false)
    expect(service.isCachedComplete(tenants[2])).toBe(true)
    // The evicted tenant costs one probe and no write.
    const commits = fake.commits
    await expect(service.ensure(fake.kysely(), tenants[0])).resolves.toMatchObject({
      status: 'complete',
    })
    expect(fake.commits).toBe(commits)
  })
})

describe('native entity type seed: failure backoff', () => {
  it('leaves a failed tenant alone for 30 s: no query, no log, not success', async () => {
    const fake = new FakeRegistryDatabase()
    fake.failOn('insert_types', pgError('42501'))
    const { service, warn, clock } = ensurer()

    await expect(service.ensure(fake.kysely(), tenantId)).resolves.toMatchObject({
      status: 'failed',
    })
    expect(warn).toHaveBeenCalledTimes(1)
    const queries = fake.queries.length

    clock.advance(29_999)
    expect(service.isBackingOff(tenantId)).toBe(true)
    await expect(service.ensure(fake.kysely(), tenantId)).resolves.toMatchObject({
      status: 'backing_off',
      inserted_types: 0,
    })
    expect(fake.queries).toHaveLength(queries)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(service.isCachedComplete(tenantId)).toBe(false)

    // Another tenant is not held back by this one's failure.
    fake.failures.clear()
    await expect(service.ensure(fake.kysely(), otherTenantId)).resolves.toMatchObject({
      status: 'seeded',
    })

    // At the edge of the window the tenant is retried, and it still fails and logs again.
    fake.failOn('insert_types', pgError('42501'))
    clock.advance(1)
    await expect(service.ensure(fake.kysely(), tenantId)).resolves.toMatchObject({
      status: 'failed',
    })
    expect(warn).toHaveBeenCalledTimes(2)

    // A later success clears the backoff and caches the tenant as complete.
    fake.failures.clear()
    clock.advance(30_000)
    await expect(service.ensure(fake.kysely(), tenantId)).resolves.toMatchObject({
      status: 'seeded',
    })
    expect(service.isBackingOff(tenantId)).toBe(false)
    expect(service.backingOffTenantCount).toBe(0)
    expect(service.isCachedComplete(tenantId)).toBe(true)
  })

  it('backs off absent storage too, quietly', async () => {
    const fake = new FakeRegistryDatabase()
    fake.failOn('probe', pgError('42P01'))
    const { service, warn } = ensurer()
    await expect(service.ensure(fake.kysely(), tenantId)).resolves.toMatchObject({
      status: 'storage_absent',
    })
    await expect(service.ensure(fake.kysely(), tenantId)).resolves.toMatchObject({
      status: 'backing_off',
    })
    expect(fake.statements()).toEqual(['probe'])
    expect(warn).not.toHaveBeenCalled()
  })

  it('bounds the backoff map like the positive cache', async () => {
    const fake = new FakeRegistryDatabase()
    fake.failOn('probe', pgError('42501'))
    const clock = testClock()
    const service = new BoardNativeEntityTypeEnsurer({
      maxCachedTenants: 2,
      warn: vi.fn(),
      now: clock.now,
    })
    const tenants = [
      'bbbbbbbb-0000-4000-8000-000000000001',
      'bbbbbbbb-0000-4000-8000-000000000002',
      'bbbbbbbb-0000-4000-8000-000000000003',
    ]
    for (const tenant of tenants) await service.ensure(fake.kysely(), tenant)
    expect(service.backingOffTenantCount).toBe(2)
    expect(service.isBackingOff(tenants[0])).toBe(false)
    expect(service.isBackingOff(tenants[2])).toBe(true)
  })
})

describe('native entity type seed: custom type under a native key', () => {
  it('keeps the custom type, seeds the other ten, and logs the collision once', async () => {
    const custom = customTypeRow('task')
    const fake = new FakeRegistryDatabase({ types: [custom] })
    fake.failOn('insert_types', pgError('40001'), true)
    const { service, warn, clock } = ensurer()

    // First call: collision observed, then the write fails (not cached, so the next call probes).
    await expect(service.ensure(fake.kysely(), tenantId)).resolves.toMatchObject({
      status: 'failed',
      shadowed_keys: [],
    })
    clock.advance(30_000)
    const second = await service.ensure(fake.kysely(), tenantId)

    expect(second).toMatchObject({ status: 'seeded', inserted_types: 11, shadowed_keys: ['task'] })
    const task = fake.typesFor(tenantId).filter((row) => row.key === 'task')
    expect(task).toEqual([custom])
    expect(task[0].title_field_id).toBeNull()
    expect(fake.fieldsFor(tenantId).some((row) => row.entity_type_id === custom.id)).toBe(false)

    const collisionWarnings = warn.mock.calls.filter(([message]) =>
      String(message).includes('custom entity type')
    )
    expect(collisionWarnings).toEqual([
      [expect.any(String), { tenant_id: tenantId, entity_type_key: 'task' }],
    ])
  })

  it('treats a tenant whose only gap is a custom-held key as complete', async () => {
    const fake = new FakeRegistryDatabase()
    await ensurer().service.ensure(fake.kysely(), otherTenantId)
    const seededOther = fake.typesFor(otherTenantId)
    const shadowed = new FakeRegistryDatabase({
      types: [
        customTypeRow('task'),
        ...seededOther
          .filter((row) => row.key !== 'task')
          .map((row) => ({ ...row, tenant_id: tenantId })),
      ],
    })
    const { service } = ensurer()
    await expect(service.ensure(shadowed.kysely(), tenantId)).resolves.toMatchObject({
      status: 'complete',
      shadowed_keys: ['task'],
    })
    expect(shadowed.commits).toBe(0)
  })
})

describe('native entity type seed: fail-open', () => {
  it('a failure is logged with identifiers only and never thrown', async () => {
    const fake = new FakeRegistryDatabase()
    fake.failOn('insert_fields', pgError('42501'))
    const { service, warn } = ensurer()

    await expect(service.ensure(fake.kysely(), tenantId)).resolves.toMatchObject({
      status: 'failed',
    })
    expect(fake.typesFor(tenantId)).toEqual([])
    expect(fake.epoch).toBe(1)
    expect(warn).toHaveBeenCalledTimes(1)
    const [, fields] = warn.mock.calls[0]
    expect(fields).toEqual({ tenant_id: tenantId, error_code: '42501', error_name: 'Error' })
    expect(JSON.stringify(warn.mock.calls)).not.toContain('permission denied')
  })

  it('reports absent BRD3 storage quietly', async () => {
    const fake = new FakeRegistryDatabase()
    fake.failOn('probe', pgError('42P01'))
    const { service, warn } = ensurer()
    await expect(service.ensure(fake.kysely(), tenantId)).resolves.toMatchObject({
      status: 'storage_absent',
    })
    expect(warn).not.toHaveBeenCalled()
    expect(service.isCachedComplete(tenantId)).toBe(false)
  })

  it('refuses to run inside a caller transaction instead of joining it', async () => {
    const fake = new FakeRegistryDatabase()
    const { service } = ensurer()
    const result = await fake
      .kysely()
      .transaction()
      .execute((trx) => service.ensure(trx, tenantId))
    expect(result.status).toBe('failed')
    expect(fake.statements()).toEqual([])
  })
})

describe('native entity type seed: concurrent first reads', () => {
  it('two first reads at once both succeed and produce no duplicates', async () => {
    const fake = new FakeRegistryDatabase()
    fake.probeBarrier = 2
    const first = ensurer()
    const second = ensurer()

    const results = await Promise.all([
      first.service.ensure(fake.kysely(), tenantId),
      second.service.ensure(fake.kysely(), tenantId),
    ])

    expect(results.map((result) => result.status)).toEqual(['seeded', 'seeded'])
    expect(results.map((result) => result.inserted_types).sort()).toEqual([0, 12])
    expect(fake.statements().filter((statement) => statement === 'probe')).toHaveLength(2)
    const types = fake.typesFor(tenantId)
    expect(types).toHaveLength(12)
    expect(new Set(types.map((row) => row.key)).size).toBe(12)
    expect(fake.fieldsFor(tenantId)).toHaveLength(EXPECTED_FIELD_COUNT)
    expect(types.every((row) => row.title_field_id !== null)).toBe(true)
    // Only the transaction that wrote advanced the epoch.
    expect(fake.epoch).toBe(2)
    expect(first.warn).not.toHaveBeenCalled()
    expect(second.warn).not.toHaveBeenCalled()
  })
})

describe('native entity type seed: call sites', () => {
  function recordingEnsurer(order: string[]): BoardNativeEntityTypeEnsurerLike & {
    calls: Array<[unknown, string]>
  } {
    const calls: Array<[unknown, string]> = []
    return {
      calls,
      async ensure(db, tenant) {
        order.push('ensure')
        calls.push([db, tenant])
        return {
          status: 'failed',
          inserted_types: 0,
          inserted_fields: 0,
          titled_types: 0,
          shadowed_keys: [],
        }
      },
    }
  }

  it('readSchema seeds before its reads and still answers when the seed fails', async () => {
    const order: string[] = []
    const db = new FakeDb()
    const seed = recordingEnsurer(order)
    const service = new EntitySchemaService(db as never, 'read_only', seed)

    const response = await service.readSchema({ tenantId })

    expect(seed.calls).toEqual([[db, tenantId]])
    expect(response).toMatchObject({ storage_present: true, entity_types: [] })
  })

  it('readSchema does not seed when the storage is absent or reads are disabled', async () => {
    const order: string[] = []
    const seed = recordingEnsurer(order)
    await new EntitySchemaService(
      new FakeDb({ presentTables: [] }) as never,
      'read_only',
      seed
    ).readSchema({
      tenantId,
    })
    await expect(
      new EntitySchemaService(new FakeDb() as never, 'legacy', seed).readSchema({ tenantId })
    ).rejects.toThrow()
    expect(seed.calls).toEqual([])
  })

  function boardDb(order: string[], sentinel: Error) {
    return {
      transaction: () => ({
        execute: async () => {
          order.push('transaction')
          throw sentinel
        },
      }),
    }
  }

  for (const mode of ['read_only', 'schema'] as const) {
    it(`BoardService.create seeds before the Board insert transaction in ${mode}`, async () => {
      const order: string[] = []
      const seed = recordingEnsurer(order)
      const sentinel = new Error('transaction reached')
      const db = boardDb(order, sentinel)
      const service = new BoardService(db as never, seed, mode)

      await expect(service.create({ tenantId, name: 'Delivery' })).rejects.toBe(sentinel)
      expect(order).toEqual(['ensure', 'transaction'])
      expect(seed.calls).toEqual([[db, tenantId]])
    })
  }

  it('BoardService.create never seeds in legacy', async () => {
    const order: string[] = []
    const seed = recordingEnsurer(order)
    const sentinel = new Error('transaction reached')
    const service = new BoardService(boardDb(order, sentinel) as never, seed, 'legacy')

    await expect(service.create({ tenantId, name: 'Delivery' })).rejects.toBe(sentinel)
    expect(order).toEqual(['transaction'])
    expect(seed.calls).toEqual([])
  })
})
