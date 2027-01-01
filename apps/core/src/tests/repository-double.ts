/**
 * Fixture helpers for table-row database doubles.
 *
 * The repositories in `db/repositories` use a caller's connection only when it is a transaction
 * (`agentSessionScope`); otherwise they open their own tenant connection. A double therefore says
 * `isTransaction: true`, and it answers the two things a repository asks beyond a plain builder:
 * keyset paging over a subquery, and raw `sql` statements.
 */
import { createRecordingKysely, type RecordedQuery } from './recording-kysely'

const ROW = 'fixture-row-'

/** What `.as(alias)` on a double's query hands back to `selectFrom`. */
export const subqueryOf = (table: string) => ({ subqueryOf: table })

/** Rows as a keyset-paged repository reads them: each with its own stable identity. */
export function identified(rows: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map((row, index) => ({ ...row, id: ROW + index, __repo_id: ROW + index }))
}

/**
 * The candidates query of `keysetPage`: honours its limit and its continuation, so a repository
 * that reads page by page sees every row exactly once. Two-column keys only.
 */
export function keysetCandidates(rows: readonly Record<string, unknown>[]): any {
  const all = identified(rows)
  let from = 0
  let limit = all.length
  const query: any = new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === 'then') return undefined
        if (key === 'limit')
          return (size: number) => {
            limit = size
            return query
          }
        if (key === 'where')
          return (condition: any) => {
            // The continuation names the identity of the last row already read.
            const seen = [...JSON.stringify(condition.toOperationNode()).matchAll(/fixture-row-(\d+)/g)]
            if (seen.length) from = Number(seen.at(-1)![1]) + 1
            return query
          }
        if (key === 'execute')
          return async () =>
            all.slice(from, from + limit).map((row) => ({
              ...row,
              __sara_keyset_cursor: JSON.stringify([String(row.__repo_id), String(row.__repo_id)]),
            }))
        return () => query
      },
    }
  )
  return query
}

/**
 * What a double needs for raw `sql` statements (`.execute(db)` and `db.executeQuery`); a
 * statement without an answer fails and is listed in `unanswered`.
 */
export function rawStatements(
  answer: (query: RecordedQuery) => readonly unknown[] | null,
  unanswered: string[] = []
) {
  const recording = createRecordingKysely((index) => {
    const query = recording.queries[index]!
    const rows = answer(query)
    if (rows === null) {
      unanswered.push(query.sql)
      throw new Error('Fixture has no answer for: ' + query.sql)
    }
    return rows
  })
  return {
    getExecutor: () => recording.db.getExecutor(),
    executeQuery: (query: any) => recording.db.executeQuery(query),
  }
}
