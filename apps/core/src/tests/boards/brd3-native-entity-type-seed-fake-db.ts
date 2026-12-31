/**
 * A stateful PostgreSQL stand-in for `BoardNativeEntityTypeEnsurer`, at the driver level.
 *
 * The seed writes through raw SQL, so a builder-level fake would have nothing to intercept. This
 * one plugs a fake `Driver` into a real `Kysely` with the real PostgreSQL compiler: the service's
 * statements are compiled exactly as they would be for the pool, and the fake answers the seed
 * statement shapes from rows it actually holds.
 *
 * What it models, because the tests depend on it:
 *   * transactions -- writes are staged per connection and become visible on commit only;
 *     a rollback discards them;
 *   * `ON CONFLICT DO NOTHING` -- a row whose unique key is already held, committed OR staged by
 *     another open transaction, is skipped and not returned. PostgreSQL would make the second
 *     writer wait and then skip; the end state is the same;
 *   * the Board query epoch -- one advance per committed transaction that wrote a row, which is
 *     what the deferred once-per-transaction trigger does.
 *
 * What it does not model is stated rather than faked: row-level security, foreign keys and the
 * CHECK constraints belong to the PostgreSQL integration spec.
 */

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
import type { Database } from '../../config/database'
import type { BoardNativeEntityTypeEnsurerLike } from '../../services/BoardNativeEntityTypeSeed'

export type RegistryRow = Record<string, unknown>

export type RegistryStatement =
  | 'settings'
  | 'probe'
  | 'insert_types'
  | 'active_task_type'
  | 'insert_fields'
  | 'title'

export interface RecordedQuery {
  readonly statement: RegistryStatement
  readonly sql: string
  readonly inTransaction: boolean
}

export interface FakeRegistryOptions {
  /** Backing tables `to_regclass` resolves. Defaults to every native backing table. */
  readonly presentTables?: readonly string[]
  /** Committed rows present before the test starts. */
  readonly types?: RegistryRow[]
  readonly fields?: RegistryRow[]
}

interface ConnectionState {
  inTransaction: boolean
  stagedTypes: RegistryRow[]
  stagedFields: RegistryRow[]
  stagedTitles: Map<string, string>
  wrote: boolean
}

let idCounter = 0
function nextId(): string {
  idCounter += 1
  return `00000000-0000-4000-8000-${idCounter.toString(16).padStart(12, '0')}`
}

function isActiveTaskType(type: RegistryRow): boolean {
  return (
    type.key === 'task' &&
    type.entity_kind === 'system' &&
    type.backing_type === 'native_table' &&
    type.backing_object_type === 'task' &&
    type.backing_table === 'task' &&
    type.status === 'active' &&
    type.archived_at === null
  )
}

export class FakeRegistryDatabase {
  readonly types: RegistryRow[]
  readonly fields: RegistryRow[]
  readonly queries: RecordedQuery[] = []
  readonly presentTables: Set<string> | null
  epoch = 1
  commits = 0
  rollbacks = 0
  /** Throw this error (once, or always) when the named statement runs. */
  failures = new Map<RegistryStatement, { error: Error; once: boolean }>()
  /** When > 0, probes wait until this many probes have arrived, forcing an interleaving. */
  probeBarrier = 0
  private waitingProbes: Array<() => void> = []
  /** @internal driver hook */
  readonly openStates = new Set<ConnectionState>()

  constructor(options: FakeRegistryOptions = {}) {
    this.types = [...(options.types ?? [])]
    this.fields = [...(options.fields ?? [])]
    this.presentTables = options.presentTables ? new Set(options.presentTables) : null
  }

  failOn(statement: RegistryStatement, error: Error, once = false): void {
    this.failures.set(statement, { error, once })
  }

  typesFor(tenantId: string): RegistryRow[] {
    return this.types.filter((row) => row.tenant_id === tenantId)
  }

  fieldsFor(tenantId: string): RegistryRow[] {
    return this.fields.filter((row) => row.tenant_id === tenantId)
  }

  statements(): RegistryStatement[] {
    return this.queries.map((query) => query.statement)
  }

  kysely(): Kysely<Database> {
    const driver = registryDriver(this)
    return new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
  }

  /** @internal driver hook */
  reset(state: ConnectionState): void {
    state.inTransaction = false
    state.stagedTypes = []
    state.stagedFields = []
    state.stagedTitles = new Map()
    state.wrote = false
    this.openStates.delete(state)
  }

  private classify(sqlText: string): RegistryStatement {
    if (/set_config\('lock_timeout'/.test(sqlText)) return 'settings'
    if (/^\s*SELECT registry\.key, existing\.entity_kind/.test(sqlText)) return 'probe'
    if (/^\s*INSERT INTO public\.entity_type_definition/.test(sqlText)) return 'insert_types'
    if (/^select "id" from "entity_type_definition".* for share$/.test(sqlText)) {
      return 'active_task_type'
    }
    if (/^\s*INSERT INTO public\.entity_field_definition/.test(sqlText)) return 'insert_fields'
    if (/^\s*UPDATE public\.entity_type_definition/.test(sqlText)) return 'title'
    throw new Error(`FakeRegistryDatabase does not model this statement: ${sqlText.slice(0, 80)}`)
  }

  private tablePresent(table: string): boolean {
    return this.presentTables === null || this.presentTables.has(table)
  }

  /** Rows visible to `state` plus rows staged by every other open transaction (conflict view). */
  private conflictTypes(state: ConnectionState): RegistryRow[] {
    const others = [...this.openStates].filter((open) => open !== state)
    return [...this.types, ...state.stagedTypes, ...others.flatMap((open) => open.stagedTypes)]
  }

  private conflictFields(state: ConnectionState): RegistryRow[] {
    const others = [...this.openStates].filter((open) => open !== state)
    return [...this.fields, ...state.stagedFields, ...others.flatMap((open) => open.stagedFields)]
  }

  /** @internal driver hook */
  async execute<R>(state: ConnectionState, query: CompiledQuery): Promise<QueryResult<R>> {
    await Promise.resolve()
    const statement = this.classify(query.sql)
    this.queries.push({ statement, sql: query.sql, inTransaction: state.inTransaction })
    const failure = this.failures.get(statement)
    if (failure) {
      if (failure.once) this.failures.delete(statement)
      throw failure.error
    }
    const p = query.parameters as unknown[]
    switch (statement) {
      case 'settings':
        return { rows: [] }
      case 'probe': {
        if (this.probeBarrier > 0) {
          await new Promise<void>((resolve) => {
            this.waitingProbes.push(resolve)
            if (this.waitingProbes.length >= this.probeBarrier) {
              for (const release of this.waitingProbes.splice(0)) release()
            }
          })
        }
        const [expectedTaskKeys, keys, tables, tenantId] = p as [
          string[],
          string[],
          string[],
          string,
        ]
        const visibleTypes = [...this.types, ...state.stagedTypes]
        const visibleFields = [...this.fields, ...state.stagedFields]
        const rows = keys
          .map((key, index) => ({ key, table: tables[index] }))
          .filter(({ table }) => this.tablePresent(table))
          .map(({ key }) => {
            const type = visibleTypes.find((row) => row.tenant_id === tenantId && row.key === key)
            return {
              key,
              entity_kind: type?.entity_kind ?? null,
              task_query_fields_missing:
                type !== undefined && isActiveTaskType(type) && expectedTaskKeys.some(
                  (expected) => !visibleFields.some(
                    (field) =>
                      field.tenant_id === tenantId &&
                      field.entity_type_id === type.id &&
                      field.board_id === null &&
                      field.key === expected
                  )
                ),
            }
          })
          .sort((a, b) => a.key.localeCompare(b.key))
        return { rows: rows as R[] }
      }
      case 'active_task_type': {
        const [tenantId] = p
        const task = [...this.types, ...state.stagedTypes].find(
          (type) => type.tenant_id === tenantId && isActiveTaskType(type)
        )
        return { rows: task ? [{ id: task.id } as R] : [] }
      }
      case 'insert_types': {
        const [tenantId, keys, singulars, plurals, descriptions, objectTypes, tables] = p as [
          string,
          string[],
          string[],
          string[],
          string[],
          string[],
          string[],
        ]
        const inserted: RegistryRow[] = []
        keys.forEach((key, index) => {
          if (!this.tablePresent(tables[index])) return
          const held = this.conflictTypes(state).some(
            (row) =>
              row.tenant_id === tenantId &&
              (row.key === key || row.backing_object_type === objectTypes[index])
          )
          if (held) return
          const row: RegistryRow = {
            id: nextId(),
            tenant_id: tenantId,
            key,
            name_singular: singulars[index],
            name_plural: plurals[index],
            description: descriptions[index],
            icon: null,
            color: null,
            entity_kind: 'system',
            backing_type: 'native_table',
            backing_object_type: objectTypes[index],
            backing_table: tables[index],
            title_field_id: null,
            schema_version: 1,
            status: 'active',
            archived_at: null,
          }
          state.stagedTypes.push(row)
          inserted.push(row)
        })
        if (inserted.length > 0) state.wrote = true
        return {
          rows: inserted.map((row) => ({
            id: row.id,
            key: row.key,
            backing_table: row.backing_table,
          })) as R[],
        }
      }
      case 'insert_fields': {
        const [tenantId, typeIds, columns, names, descriptions, fieldTypes, sortOrders] = p as [
          string,
          string[],
          string[],
          string[],
          string[],
          string[],
          number[],
        ]
        const inserted: RegistryRow[] = []
        typeIds.forEach((typeId, index) => {
          const held = this.conflictFields(state).some(
            (row) =>
              row.tenant_id === tenantId &&
              row.entity_type_id === typeId &&
              row.board_id === null &&
              row.key === columns[index]
          )
          if (held) return
          const row: RegistryRow = {
            id: nextId(),
            tenant_id: tenantId,
            entity_type_id: typeId,
            board_id: null,
            key: columns[index],
            name: names[index],
            description: descriptions[index],
            field_type: fieldTypes[index],
            scope: 'object',
            is_system: true,
            native_column: columns[index],
            sort_order: sortOrders[index],
            introduced_in_schema_version: 1,
          }
          state.stagedFields.push(row)
          inserted.push(row)
        })
        if (inserted.length > 0) state.wrote = true
        return {
          rows: inserted.map((row) => ({
            id: row.id,
            entity_type_id: row.entity_type_id,
            key: row.key,
          })) as R[],
        }
      }
      case 'title': {
        const [typeIds, fieldIds, tenantId] = p as [string[], string[], string]
        let affected = 0
        typeIds.forEach((typeId, index) => {
          const row = [...this.types, ...state.stagedTypes].find(
            (type) => type.id === typeId && type.tenant_id === tenantId
          )
          if (!row || row.entity_kind !== 'system' || row.title_field_id !== null) return
          if (state.stagedTitles.has(typeId)) return
          state.stagedTitles.set(typeId, fieldIds[index])
          affected += 1
        })
        if (affected > 0) state.wrote = true
        return { rows: [], numAffectedRows: BigInt(affected) }
      }
    }
  }
}

function registryDriver(fake: FakeRegistryDatabase): Driver {
  return {
    async init() {},
    async acquireConnection() {
      const state: ConnectionState = {
        inTransaction: false,
        stagedTypes: [],
        stagedFields: [],
        stagedTitles: new Map(),
        wrote: false,
      }
      const connection: DatabaseConnection & { state: ConnectionState } = {
        state,
        executeQuery: <R>(query: CompiledQuery) => fake.execute<R>(state, query),
        streamQuery: () => {
          throw new Error('streamQuery is not modelled')
        },
      }
      return connection
    },
    async beginTransaction(connection) {
      const state = (connection as unknown as { state: ConnectionState }).state
      state.inTransaction = true
      fake.openStates.add(state)
    },
    async commitTransaction(connection) {
      const state = (connection as unknown as { state: ConnectionState }).state
      fake.types.push(...state.stagedTypes)
      fake.fields.push(...state.stagedFields)
      for (const [typeId, fieldId] of state.stagedTitles) {
        const row = fake.types.find((type) => type.id === typeId)
        if (row) row.title_field_id = fieldId
      }
      if (state.wrote) fake.epoch += 1
      fake.commits += 1
      fake.reset(state)
    },
    async rollbackTransaction(connection) {
      const state = (connection as unknown as { state: ConnectionState }).state
      fake.rollbacks += 1
      fake.reset(state)
    },
    async releaseConnection() {},
    async destroy() {},
  }
}

/**
 * An ensurer that does nothing, for specs whose database double cannot answer the seed's raw SQL.
 *
 * Without it those specs reach the process-wide default seed, which fails open against the
 * double and logs a warning per read. The fail-open path itself is proved once, deliberately, in
 * `brd3-entity-schema-service.spec.ts`; everywhere else it is noise.
 */
export const NOOP_NATIVE_ENTITY_TYPE_ENSURER: BoardNativeEntityTypeEnsurerLike = Object.freeze({
  async ensure() {
    return {
      status: 'complete',
      inserted_types: 0,
      inserted_fields: 0,
      titled_types: 0,
      shadowed_keys: [],
    } as const
  },
})
