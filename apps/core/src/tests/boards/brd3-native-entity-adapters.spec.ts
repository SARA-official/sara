import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import {
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type QueryResult,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../config/database', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../config/env', async (importOriginal) => {
  const originalDatabaseUrl = process.env.DATABASE_URL
  process.env.DATABASE_URL = 'postgresql://unit:unit@127.0.0.1:1/unused'
  let actual: typeof import('../../config/env')
  try {
    actual = await importOriginal<typeof import('../../config/env')>()
  } finally {
    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl
    }
  }
  return {
    ...actual,
    env: { ...actual.env, SARA_BOARD_MEMBERSHIP_MODE: 'legacy' },
  }
})
vi.mock('../../coreengine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('../../middleware/auth', () => ({ requireAuth: vi.fn() }))
vi.mock('../../middleware/request-context', () => ({
  getRequestActorContext: vi.fn(() => ({ traceId: 'brd3-native-adapters' })),
}))

import {
  BOARD_ENTITY_FIELD_STORAGE_V1,
  BOARD_ENTITY_FIELD_TYPES_V1,
  BoardStableKeySchema,
  evaluateBoardFieldDefinitionRules,
} from '@sara/contracts'
import {
  BOARD_NATIVE_CONTACT_ADAPTER_V1,
  BOARD_NATIVE_ENTITY_ADAPTERS_DEFERRED_V1,
  BOARD_NATIVE_ENTITY_ADAPTERS_V1,
  boardNativeEntityAdapter,
  boardNativeEntityAdapterObjectTypes,
  censusBoardNativeEntityAdapters,
  resolveBoardNativeContactDisplayTitle,
  type BoardNativeAdapterCensus,
} from '../../services/BoardNativeEntityAdapters'
import { boardRoutesWithDependencies } from '../../routes/boards'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'

describe('BRD3 native entity adapter registry', () => {
  it('maps every object type to exactly one table and one title column', () => {
    expect(BOARD_NATIVE_ENTITY_ADAPTERS_V1.length).toBeGreaterThan(0)
    const objectTypes = BOARD_NATIVE_ENTITY_ADAPTERS_V1.map((adapter) => adapter.object_type)
    expect(new Set(objectTypes).size).toBe(objectTypes.length)

    const tables = BOARD_NATIVE_ENTITY_ADAPTERS_V1.map((adapter) => adapter.backing_table)
    expect(new Set(tables).size).toBe(tables.length)

    for (const adapter of BOARD_NATIVE_ENTITY_ADAPTERS_V1) {
      expect(adapter.backing_table).toMatch(/^[a-z_][a-z0-9_]*$/)
      expect(adapter.title_column).toMatch(/^[a-z_][a-z0-9_]*$/)
      expect(BoardStableKeySchema.safeParse(adapter.entity_type_key).success).toBe(true)
    }
  })

  it('names its title column among its own native fields', () => {
    for (const adapter of BOARD_NATIVE_ENTITY_ADAPTERS_V1) {
      const columns = adapter.native_fields.map((f) => f.native_column)
      expect(columns).toContain(adapter.title_column)
    }
  })

  /**
   * `object_type` and `backing_table` are different strings for two adapted entries and one
   * deferred one. That divergence is the whole reason the contract carries both
   * `backing_object_type` and `backing_table`; the assertion is here so a future "simplification"
   * that collapses them fails loudly instead of silently addressing a relation that does not exist.
   */
  it('does not assume object_type equals the physical table name', () => {
    const divergent = BOARD_NATIVE_ENTITY_ADAPTERS_V1.filter(
      (adapter) => adapter.object_type !== adapter.backing_table
    ).map((adapter) => `${adapter.object_type}->${adapter.backing_table}`)
    expect(divergent.sort()).toEqual(['asset->assets', 'note->notes'])

    const deferredDivergent = BOARD_NATIVE_ENTITY_ADAPTERS_DEFERRED_V1.filter(
      (deferral) => deferral.object_type !== deferral.intended_table
    ).map((deferral) => `${deferral.object_type}->${deferral.intended_table}`)
    expect(deferredDivergent).toEqual(['agent_todo->agent_todos'])
  })

  /**
   * A title fallback is declared only where shipped code already needs one, and it must itself be a
   * column of the same adapter.
   */
  it('declares a title fallback only for the nullable-title entries that already have one', () => {
    const withFallback = BOARD_NATIVE_ENTITY_ADAPTERS_V1.filter(
      (adapter) => adapter.title_fallback_column !== undefined
    ).map((adapter) => adapter.object_type)
    expect(withFallback.sort()).toEqual(['asset', 'email_thread'])

    for (const adapter of BOARD_NATIVE_ENTITY_ADAPTERS_V1) {
      if (adapter.title_fallback_column === undefined) continue
      expect(adapter.native_fields.map((f) => f.native_column)).toContain(
        adapter.title_fallback_column
      )
      expect(adapter.title_fallback_column).not.toBe(adapter.title_column)
    }
  })

  /**
   * `non_goals[0]`: no second object-reference framework, and "no native object is copied into
   * `custom_entity_record`". An adapter that named the generic store as its backing table would be
   * exactly the copy the milestone forbids.
   */
  it('never backs a native entity with the generic record store', () => {
    for (const adapter of BOARD_NATIVE_ENTITY_ADAPTERS_V1) {
      expect(adapter.backing_table).not.toBe('custom_entity_record')
      expect(adapter.backing_table).not.toBe('entity_field_value')
      expect(adapter.backing_table).not.toBe('board_membership_field_value')
    }
  })

  it('uses only field types from the closed v1 enum, and only single-column storage', () => {
    for (const adapter of BOARD_NATIVE_ENTITY_ADAPTERS_V1) {
      for (const nativeField of adapter.native_fields) {
        expect(BOARD_ENTITY_FIELD_TYPES_V1).toContain(nativeField.field_type)
        // A native field is one physical column. `select`/`status` need an option catalogue an
        // adapter cannot supply, `multi_select` needs a child mapping, `relation` lives in
        // object_relationship, and `formula`/`rollup` are not stored at all.
        expect(BOARD_ENTITY_FIELD_STORAGE_V1[nativeField.field_type].kind).toBe('typed_column')
        expect(BOARD_ENTITY_FIELD_STORAGE_V1[nativeField.field_type].columns.length).toBe(1)
      }
    }
  })

  /**
   * Every descriptor must be a legal `entity_field_definition` under slice 1's own evaluator. This
   * is the link that stops the registry and the frozen rule set from drifting apart: if the
   * contract's rules change, this goes red rather than the registry quietly becoming illegal.
   */
  it('produces field definitions that satisfy the frozen rule set', () => {
    for (const adapter of BOARD_NATIVE_ENTITY_ADAPTERS_V1) {
      for (const nativeField of adapter.native_fields) {
        expect(BoardStableKeySchema.safeParse(nativeField.key).success).toBe(true)
        expect(
          evaluateBoardFieldDefinitionRules({
            field_type: nativeField.field_type,
            scope: 'object',
            board_id: null,
            is_system: true,
            native_column: nativeField.native_column,
            is_required: false,
            is_unique: false,
            introduced_in_schema_version: 1,
            retired_in_schema_version: null,
          })
        ).toEqual([])
      }
    }
  })

  it('keys are unique within an adapter', () => {
    for (const adapter of BOARD_NATIVE_ENTITY_ADAPTERS_V1) {
      const keys = adapter.native_fields.map((f) => f.key)
      expect(new Set(keys).size).toBe(keys.length)
    }
  })

  it('resolves an adapter by object type and reports an unknown one as undefined', () => {
    expect(boardNativeEntityAdapter('task')?.backing_table).toBe('task')
    expect(boardNativeEntityAdapter('definitely_not_an_object_type')).toBeUndefined()
    expect(boardNativeEntityAdapterObjectTypes()).toEqual(
      BOARD_NATIVE_ENTITY_ADAPTERS_V1.map((adapter) => adapter.object_type)
    )
  })

  it('records the remaining deferred object type with a reason instead of omitting it', () => {
    const agentTodo = BOARD_NATIVE_ENTITY_ADAPTERS_DEFERRED_V1.find(
      (deferral) => deferral.object_type === 'agent_todo'
    )
    expect(agentTodo?.intended_table).toBe('agent_todos')
    expect(agentTodo?.reason).toMatch(/no title or name column/i)
    expect(boardNativeEntityAdapter('agent_todo')).toBeUndefined()
  })

  it('registers Contact from the security-invoker view and its seeded native fields', () => {
    const contact = BOARD_NATIVE_CONTACT_ADAPTER_V1
    expect(contact).toMatchObject({
      object_type: 'contact',
      entity_type_key: 'contact',
      backing_table: 'contact',
      title_column: 'first_name',
      display_resolver: 'contact_name',
    })
    expect(contact.native_fields.map((field) => [field.native_column, field.field_type])).toEqual([
      ['title_before', 'text'],
      ['first_name', 'text'],
      ['last_name', 'text'],
      ['title_after', 'text'],
    ])
    expect(contact.native_fields.some((field) => field.native_column === 'full_name')).toBe(false)
    expect(BOARD_NATIVE_ENTITY_ADAPTERS_V1).toContain(contact)
    expect(boardNativeEntityAdapter('contact')).toBe(contact)
    expect(
      BOARD_NATIVE_ENTITY_ADAPTERS_DEFERRED_V1.some((entry) => entry.object_type === 'contact')
    ).toBe(false)
  })

  it('resolves Contact names and canonical fallbacks without disclosing missing reads', () => {
    expect(
      resolveBoardNativeContactDisplayTitle({ first_name: '  Ada ', last_name: ' Lovelace  ' })
    ).toBe('Ada Lovelace')
    expect(
      resolveBoardNativeContactDisplayTitle({
        title_before: 'Dr.',
        first_name: 'Ada',
        last_name: 'Lovelace',
        title_after: 'PhD',
      })
    ).toBe('Dr. Ada Lovelace PhD')
    expect(resolveBoardNativeContactDisplayTitle({ first_name: '李', last_name: '小龙' })).toBe(
      '李 小龙'
    )
    expect(resolveBoardNativeContactDisplayTitle({ first_name: '', last_name: 'Lovelace' })).toBe(
      'Lovelace'
    )
    expect(resolveBoardNativeContactDisplayTitle({ nickname: 'The Countess' })).toBe('The Countess')
    expect(
      resolveBoardNativeContactDisplayTitle({
        contacts: { emails: [{ value: 'ada@example.test' }] },
      })
    ).toBe('ada@example.test')
    expect(resolveBoardNativeContactDisplayTitle({ contacts: { phone: '+43 1 234' } })).toBe(
      '+43 1 234'
    )
    expect(resolveBoardNativeContactDisplayTitle({})).toBeNull()
    expect(resolveBoardNativeContactDisplayTitle(null)).toBeNull()
  })
})

/**
 * A real `Kysely` over a scripted driver.
 *
 * The census is exercised through the actual `sql` template, the real PostgreSQL compiler and the
 * real parameter binding, so what these tests drive is the query the product sends. A hand-rolled
 * fake `executeQuery` would have asserted the shape of my own stub instead.
 */
class ScriptedDriver implements Driver {
  readonly statements: string[] = []

  constructor(
    private readonly respond: (compiled: CompiledQuery) => QueryResult<Record<string, unknown>>
  ) {}

  async init(): Promise<void> {}

  async acquireConnection(): Promise<DatabaseConnection> {
    const statements = this.statements
    const respond = this.respond
    return {
      async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
        statements.push(compiled.sql)
        return respond(compiled) as unknown as QueryResult<R>
      },
      async *streamQuery() {},
    }
  }

  async beginTransaction(): Promise<void> {}
  async commitTransaction(): Promise<void> {}
  async rollbackTransaction(): Promise<void> {}
  async releaseConnection(): Promise<void> {}
  async destroy(): Promise<void> {}
}

function scriptedDb(respond: (compiled: CompiledQuery) => QueryResult<Record<string, unknown>>) {
  const driver = new ScriptedDriver(respond)
  const db = new Kysely<never>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db: db as never, driver }
}

function executorReturning(rows: Array<Record<string, unknown>>) {
  return scriptedDb(() => ({ rows })).db
}

function executorThrowing(error: unknown) {
  return scriptedDb(() => {
    throw error
  }).db
}

describe('BRD3 native adapter census', () => {
  const allTables = BOARD_NATIVE_ENTITY_ADAPTERS_V1.map((adapter) => adapter.backing_table)

  it('asks postgres with to_regclass, once, for exactly the registry tables', async () => {
    const { db, driver } = scriptedDb((compiled) => {
      expect(compiled.parameters).toEqual([allTables])
      return { rows: allTables.map((relname) => ({ relname, present: true })) }
    })
    await censusBoardNativeEntityAdapters(db as never)
    expect(driver.statements).toHaveLength(1)
    expect(driver.statements[0]).toContain('to_regclass')
    expect(driver.statements[0]).toContain('unnest')
  })

  it('reports present and absent separately when every table answered', async () => {
    const census = await censusBoardNativeEntityAdapters(
      executorReturning(allTables.map((relname, index) => ({ relname, present: index !== 1 })))
    )
    expect(census.status).toBe('complete')
    expect(census.counts.unknown).toBe(0)
    expect(census.counts.absent).toBe(1)
    expect(census.counts.present).toBe(allTables.length - 1)
    const absent = census.adapters.filter((item) => item.table_presence === 'absent')
    expect(absent).toHaveLength(1)
    expect(absent[0]?.unmeasured_reason).toBeNull()
  })

  /**
   * The distinction the census exists for. A table the query did not answer for must NOT read as a
   * table that is missing.
   */
  it('reports a table the query did not answer for as unknown, never as absent', async () => {
    const partial = allTables
      .filter((relname) => relname !== 'notes')
      .map((relname) => ({ relname, present: true }))
    const census = await censusBoardNativeEntityAdapters(executorReturning(partial))

    expect(census.status).toBe('partial')
    expect(census.counts.absent).toBe(0)
    expect(census.counts.unknown).toBe(1)
    const note = census.adapters.find((item) => item.backing_table === 'notes')
    expect(note?.table_presence).toBe('unknown')
    expect(note?.unmeasured_reason).toContain('census_query_returned_no_row_for_this_table')
  })

  it('reports a non-boolean answer as unknown', async () => {
    const census = await censusBoardNativeEntityAdapters(
      executorReturning(allTables.map((relname) => ({ relname, present: null })))
    )
    expect(census.counts.absent).toBe(0)
    expect(census.counts.unknown).toBe(allTables.length)
    expect(census.adapters[0]?.unmeasured_reason).toContain('census_query_returned_non_boolean')
  })

  it('turns a failed census into unmeasured rather than throwing or reporting absent', async () => {
    const census = await censusBoardNativeEntityAdapters(
      executorThrowing(new Error('permission denied for schema public'))
    )
    expect(census.status).toBe('unmeasured')
    expect(census.counts.present).toBe(0)
    expect(census.counts.absent).toBe(0)
    expect(census.counts.unknown).toBe(allTables.length)
    for (const item of census.adapters) {
      expect(item.table_presence).toBe('unknown')
      expect(item.unmeasured_reason).toContain('permission denied for schema public')
    }
  })

  it('carries the deferred object types through every outcome', async () => {
    const ok = await censusBoardNativeEntityAdapters(
      executorReturning(allTables.map((relname) => ({ relname, present: true })))
    )
    const failed = await censusBoardNativeEntityAdapters(executorThrowing(new Error('boom')))
    for (const census of [ok, failed]) {
      expect(census.deferred).toEqual(BOARD_NATIVE_ENTITY_ADAPTERS_DEFERRED_V1)
      expect(census.counts.deferred).toBe(BOARD_NATIVE_ENTITY_ADAPTERS_DEFERRED_V1.length)
    }
  })
})

async function buildServer(census: BoardNativeAdapterCensus) {
  const app = Fastify()
  await app.register(
    boardRoutesWithDependencies({
      boardService: {
        list: vi.fn(),
        get: vi.fn(),
        listScopes: vi.fn(),
        getOwnerOptions: vi.fn(),
      } as never,
      coreEngine: { execute: vi.fn() } as never,
      nativeEntityAdapterCensus: async () => census,
      authenticate: (async (request: FastifyRequest, _reply: FastifyReply) => {
        ;(request as { tenantId?: string }).tenantId = tenantId
        ;(request as { user?: { id: string } }).user = { id: userId }
      }) as never,
    }),
    { prefix: '/api/boards' }
  )
  return app
}

/**
 * The census is only worth producing if something renders it. These assert the response body a
 * caller actually receives, not the shape of an internal object.
 */
describe('GET /api/boards/native-adapters', () => {
  it('renders present, absent and unknown as three distinguishable states', async () => {
    const base = await censusBoardNativeEntityAdapters(
      executorReturning([
        { relname: 'task', present: true },
        { relname: 'assets', present: false },
      ])
    )
    const app = await buildServer(base)
    const response = await app.inject({ method: 'GET', url: '/api/boards/native-adapters' })
    expect(response.statusCode).toBe(200)

    const body = response.json() as {
      registry_version: string
      registry_size: number
      census: BoardNativeAdapterCensus
    }
    expect(body.registry_version).toBe('v1')
    expect(body.registry_size).toBe(BOARD_NATIVE_ENTITY_ADAPTERS_V1.length)
    expect(body.census.status).toBe('partial')

    const rendered = new Map(
      body.census.adapters.map((item) => [item.backing_table, item.table_presence])
    )
    expect(rendered.get('task')).toBe('present')
    expect(rendered.get('assets')).toBe('absent')
    expect(rendered.get('notes')).toBe('unknown')

    const unknown = body.census.adapters.find((item) => item.backing_table === 'notes')
    expect(unknown?.unmeasured_reason).toBeTruthy()
    const absent = body.census.adapters.find((item) => item.backing_table === 'assets')
    expect(absent?.unmeasured_reason).toBeNull()

    await app.close()
  })

  it('renders a failed census as unmeasured, with a body rather than null or a 500', async () => {
    const census = await censusBoardNativeEntityAdapters(
      executorThrowing(new Error('connection terminated unexpectedly'))
    )
    const app = await buildServer(census)
    const response = await app.inject({ method: 'GET', url: '/api/boards/native-adapters' })

    expect(response.statusCode).toBe(200)
    const body = response.json() as { census: BoardNativeAdapterCensus }
    expect(body.census).not.toBeNull()
    expect(body.census.status).toBe('unmeasured')
    expect(body.census.counts.absent).toBe(0)
    expect(body.census.counts.unknown).toBe(BOARD_NATIVE_ENTITY_ADAPTERS_V1.length)
    expect(body.census.adapters.every((item) => item.table_presence === 'unknown')).toBe(true)
    expect(body.census.adapters[0]?.unmeasured_reason).toContain('connection terminated')

    await app.close()
  })

  it('renders Contact as adapted and the remaining deferral explicitly', async () => {
    const census = await censusBoardNativeEntityAdapters(
      executorReturning(
        BOARD_NATIVE_ENTITY_ADAPTERS_V1.map((adapter) => ({
          relname: adapter.backing_table,
          present: true,
        }))
      )
    )
    const app = await buildServer(census)
    const response = await app.inject({ method: 'GET', url: '/api/boards/native-adapters' })
    const body = response.json() as { census: BoardNativeAdapterCensus }

    expect(body.census.status).toBe('complete')
    expect(body.census.deferred.map((item) => item.object_type)).toEqual(['agent_todo'])
    expect(body.census.adapters.map((item) => item.object_type)).toContain('contact')
    expect(body.census.deferred[0]?.reason).toMatch(/no title or name column/i)

    await app.close()
  })

  it('refuses without a tenant', async () => {
    const app = Fastify()
    await app.register(
      boardRoutesWithDependencies({
        boardService: {
          list: vi.fn(),
          get: vi.fn(),
          listScopes: vi.fn(),
          getOwnerOptions: vi.fn(),
        } as never,
        coreEngine: { execute: vi.fn() } as never,
        nativeEntityAdapterCensus: async () => {
          throw new Error('census must not run without a tenant')
        },
        authenticate: (async () => {}) as never,
      }),
      { prefix: '/api/boards' }
    )
    const response = await app.inject({ method: 'GET', url: '/api/boards/native-adapters' })
    expect(response.statusCode).toBe(401)
    await app.close()
  })
})
