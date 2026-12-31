/**
 * A tiny in-memory database for service unit tests.
 *
 * This is a real `Kysely` instance. The service under test builds real query
 * nodes; the driver below interprets those nodes against in-memory tables
 * instead of sending them to Postgres. A test can therefore assert on the rows
 * a service left behind rather than on a spy over the call that was supposed to
 * write them.
 *
 * Deliberate limits, so that nothing is silently approximated:
 * - Only the node shapes the covered services actually build are interpreted.
 *   Anything else throws, so an unsupported query fails loudly instead of
 *   quietly matching no rows.
 * - Transactions are flat: `begin`/`commit`/`rollback` are no-ops and writes are
 *   visible immediately. Tests here exercise committing paths only.
 * - A table "exists" (for `information_schema` probes) only if it was declared.
 *   Optional-table branches are therefore skipped unless a test declares them.
 */
import { randomUUID } from 'crypto'
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'

/**
 * Importing a service reaches the env loader, which exits the process when
 * `DATABASE_URL` is missing. Nothing here opens a connection — this module *is*
 * the database — but the loader still insists on a value being present.
 */
process.env.DATABASE_URL ??= 'postgresql://unit:unit@127.0.0.1:5432/unit'

export type MemoryRow = Record<string, unknown>

type AnyNode = Record<string, any>

function unsupported(what: string, node: unknown): never {
  const kind = (node as AnyNode | undefined)?.kind
  throw new Error(`memory-database: unsupported ${what} node: ${String(kind ?? node)}`)
}

function tableNameOf(node: AnyNode): string {
  if (node?.kind === 'AliasNode') return tableNameOf(node.node)
  if (node?.kind === 'TableNode') return String(node.table.identifier.name)
  return unsupported('table', node)
}

function columnNameOf(node: AnyNode): string {
  if (node?.kind === 'ReferenceNode') return columnNameOf(node.column)
  if (node?.kind === 'ColumnNode') return String(node.column.name)
  return unsupported('column', node)
}

function literalOf(node: AnyNode): unknown {
  if (node?.kind === 'ValueNode') return node.value
  if (node?.kind === 'PrimitiveValueListNode') return node.values
  if (node?.kind === 'ValueListNode') return node.values.map(literalOf)
  return unsupported('value', node)
}

function sameValue(left: unknown, right: unknown): boolean {
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime()
  return left === right
}

function matchesWhere(node: AnyNode, row: MemoryRow): boolean {
  switch (node?.kind) {
    case 'WhereNode':
      return matchesWhere(node.where, row)
    case 'ParensNode':
      return matchesWhere(node.node, row)
    case 'AndNode':
      return matchesWhere(node.left, row) && matchesWhere(node.right, row)
    case 'OrNode':
      return matchesWhere(node.left, row) || matchesWhere(node.right, row)
    case 'BinaryOperationNode': {
      const operator = String(node.operator?.operator ?? '')
      const left = row[columnNameOf(node.leftOperand)]
      const right = literalOf(node.rightOperand)
      switch (operator) {
        case '=':
          return sameValue(left, right)
        case '!=':
        case '<>':
          return !sameValue(left, right)
        case 'is':
          return (left ?? null) === (right ?? null)
        case 'is not':
          return (left ?? null) !== (right ?? null)
        case 'in':
          return Array.isArray(right) && right.some((candidate) => sameValue(left, candidate))
        default:
          throw new Error(`memory-database: unsupported operator "${operator}"`)
      }
    }
    default:
      return unsupported('where', node)
  }
}

function clone(row: MemoryRow): MemoryRow {
  return { ...row }
}

export class MemoryDatabase {
  private readonly tables = new Map<string, MemoryRow[]>()
  private readonly declaredTables = new Set<string>()
  readonly db: Kysely<any>

  constructor() {
    this.db = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => this.createDriver(),
        createIntrospector: (db: Kysely<any>) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
  }

  reset(): void {
    this.tables.clear()
    this.declaredTables.clear()
  }

  /** Seed a table and mark it as existing for `information_schema` probes. */
  seed(table: string, rows: MemoryRow[]): void {
    this.declaredTables.add(table)
    this.tables.set(table, rows.map(clone))
  }

  /** Mark a table as existing without giving it rows. */
  declare(table: string): void {
    this.declaredTables.add(table)
    if (!this.tables.has(table)) this.tables.set(table, [])
  }

  /** A copy of the persisted rows of a table, in insertion order. */
  rows(table: string): MemoryRow[] {
    return this.mutableRows(table).map(clone)
  }

  private mutableRows(table: string): MemoryRow[] {
    let rows = this.tables.get(table)
    if (!rows) {
      rows = []
      this.tables.set(table, rows)
    }
    return rows
  }

  private createDriver(): Driver {
    const connection: DatabaseConnection = {
      executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> =>
        this.execute(compiled) as QueryResult<R>,
      // eslint-disable-next-line require-yield
      async *streamQuery() {
        throw new Error('memory-database: streaming is not supported')
      },
    }
    return {
      init: async () => {},
      acquireConnection: async () => connection,
      beginTransaction: async () => {},
      commitTransaction: async () => {},
      rollbackTransaction: async () => {},
      releaseConnection: async () => {},
      destroy: async () => {},
    }
  }

  private execute(compiled: CompiledQuery): QueryResult<MemoryRow> {
    const node = compiled.query as AnyNode
    switch (node.kind) {
      case 'SelectQueryNode':
        return this.executeSelect(node)
      case 'InsertQueryNode':
        return this.executeInsert(node)
      case 'UpdateQueryNode':
        return this.executeUpdate(node)
      case 'DeleteQueryNode':
        return this.executeDelete(node)
      case 'RawNode':
        return this.executeRaw(compiled)
      default:
        return unsupported('query', node)
    }
  }

  private executeSelect(node: AnyNode): QueryResult<MemoryRow> {
    const table = tableNameOf(node.from.froms[0])
    let rows = this.mutableRows(table)
    if (node.where) rows = rows.filter((row) => matchesWhere(node.where, row))
    if (node.joins?.length && rows.length > 0) {
      throw new Error(`memory-database: joins over non-empty "${table}" are not supported`)
    }
    if (node.joins?.length) rows = []
    const limit = node.limit ? Number(literalOf(node.limit.limit)) : undefined
    if (limit !== undefined) rows = rows.slice(0, limit)
    return { rows: rows.map(clone) }
  }

  private executeInsert(node: AnyNode): QueryResult<MemoryRow> {
    const table = tableNameOf(node.into)
    const columns: string[] = (node.columns ?? []).map((column: AnyNode) => columnNameOf(column))
    const valueLists: AnyNode[] = node.values?.values ?? []
    const inserted = valueLists.map((list) => {
      const values =
        list.kind === 'PrimitiveValueListNode' ? list.values : (literalOf(list) as unknown[])
      const row: MemoryRow = {}
      columns.forEach((column, index) => {
        row[column] = values[index]
      })
      // Stand in for a database-side default so `returning(['id'])` gets a value.
      if (row.id === undefined) row.id = randomUUID()
      return row
    })
    this.mutableRows(table).push(...inserted)
    return {
      rows: node.returning ? inserted.map(clone) : [],
      numAffectedRows: BigInt(inserted.length),
    }
  }

  private executeUpdate(node: AnyNode): QueryResult<MemoryRow> {
    const table = tableNameOf(node.table)
    const updates = (node.updates ?? []).map((update: AnyNode) => ({
      column: columnNameOf(update.column),
      value: literalOf(update.value),
    }))
    const affected: MemoryRow[] = []
    for (const row of this.mutableRows(table)) {
      if (node.where && !matchesWhere(node.where, row)) continue
      for (const update of updates) row[update.column] = update.value
      affected.push(row)
    }
    return {
      rows: node.returning ? affected.map(clone) : [],
      numAffectedRows: BigInt(affected.length),
    }
  }

  private executeDelete(node: AnyNode): QueryResult<MemoryRow> {
    const table = tableNameOf(node.from.froms[0])
    const rows = this.mutableRows(table)
    const kept: MemoryRow[] = []
    const removed: MemoryRow[] = []
    for (const row of rows) {
      if (node.where && !matchesWhere(node.where, row)) kept.push(row)
      else removed.push(row)
    }
    this.tables.set(table, kept)
    return {
      rows: node.returning ? removed.map(clone) : [],
      numAffectedRows: BigInt(removed.length),
    }
  }

  private executeRaw(compiled: CompiledQuery): QueryResult<MemoryRow> {
    const statement = compiled.sql.toLowerCase()
    if (statement.includes('information_schema.tables')) {
      const name = String(compiled.parameters[0] ?? '')
      return { rows: [{ exists: this.declaredTables.has(name) }] }
    }
    if (statement.includes('information_schema.columns')) {
      const name = String(compiled.parameters[0] ?? '')
      const column = String(compiled.parameters[1] ?? '')
      const known = this.declaredTables.has(name)
        ? this.mutableRows(name).some((row) => column in row)
        : false
      return { rows: [{ exists: known }] }
    }
    if (statement.includes('create_monthly_partition')) {
      return { rows: [] }
    }
    throw new Error(`memory-database: unsupported raw statement: ${compiled.sql}`)
  }
}

/**
 * The instance a `vi.mock('../../config/database')` factory hands back as the
 * database. It exists as a module singleton so a test file can import it with a
 * plain static import — the mock factory is hoisted above the imports and must
 * not reach for a binding that is still in its temporal dead zone.
 */
export const memoryDatabase = new MemoryDatabase()
