import { expressionBuilder, sql, type SelectQueryBuilder, type StringReference } from 'kysely'

export const DEFAULT_PAGE_SIZE = 100
export const MAX_PAGE_SIZE = 500
const CURSOR_COLUMN = '__sara_keyset_cursor'

type Column<Row> = Extract<keyof Row, string>
export type PageKey<Row> =
  | Column<Row>
  | {
      column: Column<Row>
      direction?: 'asc' | 'desc'
      nulls?: 'first' | 'last'
      /** The column never holds NULL in this query (e.g. a primary key). The
       * continuation then compares only, without `or column is null`, so an
       * index can start at the cursor. Order and cursor text are unchanged. */
      notNull?: true
    }

export interface KeysetPage<Row> {
  rows: Row[]
  /** null only when this query has no further page. */
  next: string | null
}

interface Cursor {
  v: 1
  // Default NULLS LAST retains the original two-element cursor tuple.
  key: [string, 'asc' | 'desc', 'first'?][]
  values: (string | null)[]
}

export function decodeKeysetCursor(after: string, key: Cursor['key']): Cursor {
  try {
    if (!/^[A-Za-z0-9_-]+$/u.test(after)) throw new Error()
    const buffer = Buffer.from(after, 'base64url')
    if (buffer.toString('base64url') !== after) throw new Error()
    const cursor: Cursor = JSON.parse(buffer.toString('utf8'))
    if (
      cursor.v !== 1 ||
      JSON.stringify(cursor.key) !== JSON.stringify(key) ||
      !Array.isArray(cursor.values) ||
      cursor.values.length !== key.length ||
      !cursor.values.every((value) => value === null || typeof value === 'string')
    )
      throw new Error()
    return cursor
  } catch {
    throw new Error('Invalid keyset continuation')
  }
}

/** The key tuple must uniquely order the result (include a stable unique ID as
 * the final key). Keys are selected output column names, unambiguous in SQL.
 * This helper owns ORDER BY/LIMIT/OFFSET; NULL keys default to last in both directions.
 * An explicit null order is bound into the cursor and must match the next page.
 * The query must not select the reserved __sara_keyset_cursor column.
 * Cursors carry exact PostgreSQL text values, preserving microseconds and int8
 * precision instead of round-tripping keys through JavaScript Date/number.
 */
export async function keysetPage<DB, Table extends keyof DB, Row>({
  query,
  marker,
  key,
  after,
  size = DEFAULT_PAGE_SIZE,
}: {
  query: SelectQueryBuilder<DB, Table, Row>
  /** Static repository marker for the outer SELECT. */
  marker?: string
  key: PageKey<Row> | readonly PageKey<Row>[]
  after?: string | null
  size?: number
}): Promise<KeysetPage<Row>> {
  if (!Number.isInteger(size) || size < 1 || size > MAX_PAGE_SIZE) {
    throw new Error(`Page size must be an integer between 1 and ${MAX_PAGE_SIZE}`)
  }
  const keys: readonly PageKey<Row>[] = Array.isArray(key) ? key : [key as PageKey<Row>]
  if (
    keys.some(
      (item) =>
        typeof item !== 'string' &&
        item.nulls !== undefined &&
        item.nulls !== 'first' &&
        item.nulls !== 'last'
    )
  ) {
    throw new Error('Invalid keyset NULL ordering')
  }
  const order: Cursor['key'] = keys.map<Cursor['key'][number]>((item) =>
    typeof item === 'string'
      ? [item, 'asc']
      : item.nulls === 'first'
        ? [item.column, item.direction ?? 'asc', 'first']
        : [item.column, item.direction ?? 'asc']
  )
  if (
    order.length === 0 ||
    new Set(order.map(([column]) => column)).size !== order.length ||
    order.some(([column, direction]) => !column || (direction !== 'asc' && direction !== 'desc'))
  ) {
    throw new Error('A non-empty, distinct key tuple is required')
  }
  const cursor = after == null ? null : decodeKeysetCursor(after, order)
  const notNull = new Set<string>(
    keys.flatMap((item) => (typeof item !== 'string' && item.notNull ? [item.column] : []))
  )
  const eb = expressionBuilder<DB, Table>()
  // Keys are selected output names. Cursor parameters are PostgreSQL text
  // values, and the column still determines their SQL type in comparisons.
  const ref = (column: string) => eb.ref(column as StringReference<DB, Table>).$castTo<string | null>()
  // Some callers spread page options. Only marker identifiers may enter the raw comment.
  if (typeof marker === 'string' && /^[a-z0-9_]+$/.test(marker)) {
    query = query.modifyFront(sql.raw('/* named_plan:' + marker + ' */'))
  }
  let pageQuery = query.clearOrderBy().clearLimit().clearOffset()
  if (cursor) {
    const alternatives = order.map(([column, direction, nulls = 'last'], index) => {
      const value = cursor.values[index]!
      const equalPrefix = order
        .slice(0, index)
        .map(([prefix], i) => eb(ref(prefix), 'is not distinct from', cursor.values[i]!))
      const columnRef = ref(column)
      if (value === null) {
        const greater = nulls === 'first' ? eb(columnRef, 'is not', null) : eb.lit(false)
        return eb.and([...equalPrefix, greater])
      }
      const comparison = eb(columnRef, direction === 'asc' ? '>' : '<', value)
      const greater =
        nulls === 'first' || notNull.has(column)
          ? comparison
          : eb.or([comparison, eb(columnRef, 'is', null)])
      return eb.and([...equalPrefix, greater])
    })
    pageQuery = pageQuery.where(eb.or(alternatives))
  }
  for (const [column, direction, nulls = 'last'] of order) {
    pageQuery = pageQuery.orderBy(ref(column), (ob) => {
      const ordered = direction === 'asc' ? ob.asc() : ob.desc()
      return nulls === 'first' ? ordered.nullsFirst() : ordered.nullsLast()
    })
  }
  // The server casts each key to text before JSON encoding: no loss of numeric
  // or timestamp precision, including when a public row value is a JS Date.
  const keyValues = order.map(([column]) => eb.cast<string | null>(ref(column), 'text'))
  const keyText = eb.cast<string>(eb.fn('json_build_array', keyValues), 'text')
  const result = await pageQuery
    .select(keyText.as(CURSOR_COLUMN))
    .limit(size + 1)
    .execute()
  const visible = result.slice(0, size)
  let next: string | null = null
  if (result.length > size) {
    const last = visible[visible.length - 1]!
    const values: Cursor['values'] = JSON.parse(last[CURSOR_COLUMN])
    next = Buffer.from(JSON.stringify({ v: 1, key: order, values } satisfies Cursor)).toString(
      'base64url'
    )
  }
  const rows = visible.map((row) => {
    const { [CURSOR_COLUMN]: _cursor, ...value } = row
    return value as Row
  })
  return { rows, next }
}
