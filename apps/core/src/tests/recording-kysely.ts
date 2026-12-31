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

import type { Database } from '../config/database'

export interface RecordedQuery {
  readonly sql: string
  readonly parameters: readonly unknown[]
}

/**
 * A Kysely instance that compiles the real statements and answers them from fixtures.
 *
 * Some defects live in the emitted SQL rather than in the code around it — a predicate that never
 * selects a row, a cursor compared at a precision the caller cannot store. Those are invisible to
 * a mocked repository and need a database to reproduce, which leaves the compiled statement as the
 * thing to assert on. `rowsFor` receives the zero-based index of the query being executed, so a
 * caller can walk a service to the statement it wants to inspect.
 */
export function createRecordingKysely(rowsFor: (index: number) => readonly unknown[]): {
  db: Kysely<Database>
  queries: RecordedQuery[]
} {
  const queries: RecordedQuery[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
      queries.push({ sql: compiled.sql, parameters: compiled.parameters })
      const rows = rowsFor(queries.length - 1) as R[]
      return { rows, numAffectedRows: BigInt(rows.length) }
    },
    // eslint-disable-next-line require-yield
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
      throw new Error('Streaming is not part of the paths these tests compile.')
    },
  }
  const driver: Driver = {
    init: async () => undefined,
    acquireConnection: async () => connection,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  }
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}
