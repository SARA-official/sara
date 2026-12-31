/**
 * An in-memory stand-in for the Kysely executor `EntitySchemaService` writes through.
 *
 * The eight BRD3 tables do not exist in any database — no migration is written yet, and the lane's
 * migration path is an open owner decision — so the committed suite cannot reach Postgres. This
 * double is therefore deliberately *not* a builder of `vi.fn()`s that swallow their arguments: it
 * stores rows, evaluates the `where` triples it is given, and answers reads from what the writes
 * actually put there. A test that deletes a tenant filter, writes the wrong column, or skips a
 * transaction fails here.
 *
 * What it cannot answer is stated in the pull request rather than faked: composite foreign keys,
 * the per-`field_type` column checks, row-level security, the uniqueness constraint trigger and a
 * real transactional rollback are database behaviour and belong to the PostgreSQL rehearsal.
 */

export type FakeRow = Record<string, unknown>

export type FakeWhere = [string, string, unknown]

interface FakeQueryState {
  table: string
  wheres: FakeWhere[]
  orExpressions: FakeWhere[][]
  forUpdate: boolean
  forShare?: boolean
}

function matches(row: FakeRow, [column, operator, value]: FakeWhere): boolean {
  const actual = row[column]
  switch (operator) {
    case '=':
      return actual === value
    case '!=':
      return actual !== value
    case 'is':
      return value === null ? actual === null || actual === undefined : actual === value
    case 'is not':
      return value === null ? actual !== null && actual !== undefined : actual !== value
    case 'in':
      return Array.isArray(value) && value.includes(actual)
    case 'ilike': {
      if (typeof actual !== 'string' || typeof value !== 'string') return false
      const escaped = value
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replaceAll('%', '.*')
        .replaceAll('_', '.')
      return new RegExp(`^${escaped}$`, 'iu').test(actual)
    }
    default:
      throw new Error(`FakeDb does not implement the "${operator}" operator`)
  }
}

function rowMatches(row: FakeRow, state: FakeQueryState): boolean {
  if (!state.wheres.every((clause) => matches(row, clause))) return false
  return state.orExpressions.every((group) => group.some((clause) => matches(row, clause)))
}

/** The `eb` callback Kysely hands a `where(cb)` — only the two forms this service uses. */
function expressionBuilder(collected: FakeWhere[][]) {
  const eb = (column: string, operator: string, value: unknown): FakeWhere => [
    column,
    operator,
    value,
  ]
  eb.or = (clauses: FakeWhere[]) => {
    collected.push(clauses)
    return { __or: clauses }
  }
  return eb
}

export interface FakeDbOptions {
  /** Which of the eight BRD3 tables `to_regclass` reports as present. */
  readonly presentTables?: readonly string[]
  /** What `to_regclass(<backing_table>)` answers for the adapter census. */
  readonly adapterTablePresent?: boolean
  /** Seed rows, per table. */
  readonly rows?: Record<string, FakeRow[]>
  /** When set, `transaction().execute` rejects with this before running the callback. */
  readonly failTransaction?: Error
  /**
   * Row-level AFTER INSERT behaviour the double cannot otherwise express — the stand-in for a
   * database trigger such as the one that writes a custom record's `object_ref`. It runs inside the
   * same (snapshot-backed) transaction, so a later rollback removes what it wrote too.
   */
  readonly afterInsert?: (table: string, row: FakeRow, db: FakeDb) => void
  /** Test-only approximation of a row-lock serialization point for concurrent transaction specs. */
  readonly serializeTransactions?: boolean
}

/**
 * Tables outside the eight that the BRD3 services read or write: the Board row store, the identity
 * bridge, the membership table BRD2 landed, and the singular relation graph. They are seeded as
 * empty rather than being absent, so a test that forgets to seed one gets an empty result instead
 * of a `Cannot read properties of undefined`.
 */
export const BRD3_ADJACENT_TABLES = [
  'task_board',
  'board_membership',
  'object_ref',
  'object_relationship',
] as const

export const BRD3_TABLES = [
  'entity_type_definition',
  'custom_entity_record',
  'entity_field_definition',
  'entity_field_option',
  'entity_field_value',
  'entity_field_value_option',
  'board_membership_field_value',
  'board_membership_field_value_option',
] as const

export class FakeDb {
  readonly tables: Record<string, FakeRow[]>
  readonly present: Set<string>
  readonly adapterTablePresent: boolean
  /** Every write, in order, tagged with whether it ran inside a transaction. */
  readonly writes: Array<{ op: string; table: string; inTransaction: boolean; values?: FakeRow }> =
    []
  readonly reads: Array<{
    table: string
    wheres: FakeWhere[]
    forUpdate: boolean
    forShare?: boolean
  }> = []
  transactionDepth = 0
  transactionCount = 0
  rolledBack = 0
  private readonly failTransaction: Error | undefined
  private readonly afterInsert: FakeDbOptions['afterInsert']
  private readonly serializeTransactions: boolean
  private transactionTail: Promise<void> = Promise.resolve()

  constructor(options: FakeDbOptions = {}) {
    this.tables = {
      ...Object.fromEntries(BRD3_ADJACENT_TABLES.map((table) => [table, [] as FakeRow[]])),
      ...Object.fromEntries(BRD3_TABLES.map((table) => [table, [] as FakeRow[]])),
    }
    for (const [table, rows] of Object.entries(options.rows ?? {})) {
      this.tables[table] = rows.map((row) => ({
        ...(table === 'custom_entity_record' ? { record_version: '1' } : {}),
        ...row,
      }))
    }
    this.present = new Set(options.presentTables ?? BRD3_TABLES)
    this.adapterTablePresent = options.adapterTablePresent ?? true
    this.failTransaction = options.failTransaction
    this.afterInsert = options.afterInsert
    this.serializeTransactions = options.serializeTransactions ?? false
  }

  private get inTransaction(): boolean {
    return this.transactionDepth > 0
  }

  selectNoFrom(_selections: unknown) {
    // `hasSchemaStorage` aliases each census column to its table name and `adapterTablePresent`
    // aliases its one column to `adapter_table`; the shape below is what Postgres returns for both.
    const census: FakeRow = {
      adapter_table: this.adapterTablePresent ? 'public.some_native_table' : null,
    }
    for (const table of BRD3_TABLES) {
      census[table] = this.present.has(table) ? `public.${table}` : null
    }
    return {
      executeTakeFirst: async () => census,
    }
  }

  selectFrom(table: string) {
    const state: FakeQueryState = { table, wheres: [], orExpressions: [], forUpdate: false }
    let projection: string[] | null = null
    let rowLimit = Number.POSITIVE_INFINITY
    const orderings: Array<[string, 'asc' | 'desc']> = []

    const node = {
      selectAll: () => {
        projection = null
        return node
      },
      select: (columns: string | string[]) => {
        projection = Array.isArray(columns) ? [...columns] : [columns]
        return node
      },
      distinctOn: (_columns: string[]) => node,
      limit: (count: number) => {
        rowLimit = count
        return node
      },
      where: (...args: unknown[]) => {
        if (typeof args[0] === 'function') {
          const callback = args[0] as (eb: ReturnType<typeof expressionBuilder>) => unknown
          callback(expressionBuilder(state.orExpressions))
          return node
        }
        state.wheres.push([args[0] as string, args[1] as string, args[2]])
        return node
      },
      orderBy: (column: string, direction: 'asc' | 'desc' = 'asc') => {
        orderings.push([column, direction])
        return node
      },
      forUpdate: () => {
        state.forUpdate = true
        return node
      },
      forShare: () => {
        state.forShare = true
        return node
      },
      execute: async () => (await this.resolve(state, projection, orderings)).slice(0, rowLimit),
      executeTakeFirst: async () =>
        (await this.resolve(state, projection, orderings)).slice(0, rowLimit)[0],
    }
    return node as any
  }

  private async resolve(
    state: FakeQueryState,
    projection: string[] | null,
    orderings: Array<[string, 'asc' | 'desc']>
  ): Promise<FakeRow[]> {
    this.reads.push({
      table: state.table,
      wheres: [...state.wheres],
      forUpdate: state.forUpdate,
      ...(state.forShare ? { forShare: true } : {}),
    })
    const source = this.tables[state.table] ?? []
    let rows = source.filter((row) => rowMatches(row, state))
    for (const [column, direction] of [...orderings].reverse()) {
      rows = [...rows].sort((left, right) => {
        const a = left[column] as never
        const b = right[column] as never
        const order = a === b ? 0 : a < b ? -1 : 1
        return direction === 'desc' ? -order : order
      })
    }
    return rows.map((row) =>
      projection === null
        ? { ...row }
        : Object.fromEntries(projection.map((column) => [column, row[column]]))
    )
  }

  insertInto(table: string) {
    return {
      values: (values: FakeRow | FakeRow[]) => {
        const list = Array.isArray(values) ? values : [values]
        return {
          execute: async () => {
            for (const value of list) {
              this.writes.push({
                op: 'insert',
                table,
                inTransaction: this.inTransaction,
                values: { ...value },
              })
              ;(this.tables[table] ??= []).push({
                ...(table === 'custom_entity_record' ? { record_version: '1' } : {}),
                ...value,
              })
              this.afterInsert?.(table, { ...value }, this)
            }
            return []
          },
        }
      },
    } as any
  }

  deleteFrom(table: string) {
    const state: FakeQueryState = { table, wheres: [], orExpressions: [], forUpdate: false }
    const node = {
      where: (...args: unknown[]) => {
        state.wheres.push([args[0] as string, args[1] as string, args[2]])
        return node
      },
      execute: async () => {
        const source = this.tables[table] ?? []
        const kept = source.filter((row) => !rowMatches(row, state))
        const deleted = source.length - kept.length
        this.tables[table] = kept
        this.writes.push({ op: 'delete', table, inTransaction: this.inTransaction })
        return [{ numDeletedRows: BigInt(deleted) }]
      },
    }
    return node as any
  }

  updateTable(table: string) {
    const state: FakeQueryState = { table, wheres: [], orExpressions: [], forUpdate: false }
    let patch: FakeRow = {}
    let returning: string | null = null
    const node = {
      set: (values: FakeRow) => {
        patch = values
        return node
      },
      where: (...args: unknown[]) => {
        state.wheres.push([args[0] as string, args[1] as string, args[2]])
        return node
      },
      returning: (column: string) => {
        returning = column
        return node
      },
      execute: async () => {
        const rows = this.applyUpdate(state, patch)
        return returning === null
          ? [{ numUpdatedRows: BigInt(rows.length) }]
          : rows.map((row) => ({ [returning!]: row[returning!] }))
      },
      executeTakeFirst: async () => {
        const rows = this.applyUpdate(state, patch)
        return returning === null
          ? { numUpdatedRows: BigInt(rows.length) }
          : rows[0] && { [returning]: rows[0][returning] }
      },
    }
    return node as any
  }

  private applyUpdate(state: FakeQueryState, patch: FakeRow): FakeRow[] {
    const rows = (this.tables[state.table] ?? []).filter((row) => rowMatches(row, state))
    for (const row of rows) {
      const next = { ...patch }
      if (state.table === 'custom_entity_record' && next.record_version !== undefined) {
        // The only SQL expression this fake models: the migration-backed record CAS increment.
        next.record_version = String(BigInt(String(row.record_version)) + 1n)
      }
      Object.assign(row, next)
      if (state.table === 'custom_entity_record' && 'archived_at' in next) {
        // Schema V1's existing custom-record trigger mirrors lifecycle onto the one object_ref.
        const ref = (this.tables.object_ref ?? []).find(
          (candidate) =>
            candidate.tenant_id === row.tenant_id &&
            candidate.object_type === 'custom_entity_record' &&
            candidate.object_id === row.id
        )
        if (ref) ref.deleted_at = row.archived_at
      }
    }
    this.writes.push({
      op: 'update',
      table: state.table,
      inTransaction: this.inTransaction,
      values: { ...patch },
    })
    return rows
  }

  transaction() {
    const builder = {
      setIsolationLevel: (_level: string) => builder,
      setAccessMode: (_mode: string) => builder,
      execute: async <T>(callback: (trx: FakeDb) => Promise<T>): Promise<T> => {
        let release: (() => void) | undefined
        if (this.serializeTransactions) {
          const previous = this.transactionTail
          this.transactionTail = new Promise<void>((resolve) => {
            release = resolve
          })
          await previous
        }
        if (this.failTransaction) {
          release?.()
          throw this.failTransaction
        }
        this.transactionCount += 1
        this.transactionDepth += 1
        // `structuredClone`, not `JSON.parse(JSON.stringify(...))`: the rows carry `Date` values
        // and a JSON round trip would silently turn them into strings, so a test asserting on a
        // timestamp after a rollback would be reading an artefact of the double.
        const snapshot = structuredClone(this.tables)
        try {
          return await callback(this)
        } catch (error) {
          // A real transaction rolls back; restoring the snapshot is what lets a test assert that a
          // rejected schema write left no partial row behind, which is the contract's
          // "lands whole or not at all".
          for (const key of Object.keys(this.tables)) delete this.tables[key]
          Object.assign(this.tables, structuredClone(snapshot))
          this.rolledBack += 1
          throw error
        } finally {
          this.transactionDepth -= 1
          release?.()
        }
      },
    }
    return builder
  }
}
