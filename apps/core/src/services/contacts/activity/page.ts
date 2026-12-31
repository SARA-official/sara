import { sql, type RawBuilder } from 'kysely'
import type { AuthorizedContactScope } from '../read/scope/AuthorizedContactScope'

/**
 * Shared paging for the contact activity reads. Every read orders by one timestamp and the row
 * id (both descending, or both ascending for upcoming meetings) and continues after the last row
 * it returned: a keyset cursor, so rows arriving meanwhile never shift a page. The cursor carries
 * only the sort key and the read it belongs to; every predicate is applied again on each page.
 */

export class ActivityCursorError extends Error {
  constructor() {
    super('invalid_cursor')
  }
}

export interface ActivityCursor {
  /** The last row's sort instant to the microsecond (`sortKey`), so no row is skipped. */
  at: string
  id: string
}

const RECORD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SORT_KEY = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/

/**
 * A timestamp as UTC text with microseconds. JavaScript dates stop at milliseconds; a cursor
 * built from one would skip rows that differ from the last row only below the millisecond.
 */
export function sortKey(expression: RawBuilder<unknown>): RawBuilder<string> {
  return sql<string>`to_char((${expression}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
}

export function encodeActivityCursor(read: string, row: ActivityCursor): string {
  return Buffer.from(JSON.stringify({ v: 1, read, at: row.at, id: row.id })).toString('base64url')
}

/** `null` for the first page; a cursor of another read, or a malformed one, is refused. */
export function decodeActivityCursor(
  read: string,
  value: string | undefined
): ActivityCursor | null {
  if (!value) return null
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (!parsed || typeof parsed !== 'object') throw new Error('invalid')
    const cursor = parsed as Record<string, unknown>
    if (
      cursor.v !== 1 ||
      cursor.read !== read ||
      typeof cursor.at !== 'string' ||
      !SORT_KEY.test(cursor.at) ||
      Number.isNaN(Date.parse(cursor.at)) ||
      typeof cursor.id !== 'string' ||
      !RECORD_ID.test(cursor.id)
    )
      throw new Error('invalid')
    return { at: cursor.at, id: cursor.id }
  } catch {
    throw new ActivityCursorError()
  }
}

export function boundedLimit(value: number | undefined, fallback = 25, max = 100): number {
  return Math.max(1, Math.min(max, Math.trunc(value ?? fallback)))
}

export type ActivityQuality = 'complete' | 'partial' | 'unknown'

export type ActivityCount =
  | { value: number; relation: 'exact' | 'lower_bound' }
  | { value: null; relation: 'unknown' }

/** The exact number held, stated as the whole truth only when the source is complete. */
export function activityCount(value: number, quality: ActivityQuality): ActivityCount {
  if (quality === 'unknown') return { value: null, relation: 'unknown' }
  return { value, relation: quality === 'complete' ? 'exact' : 'lower_bound' }
}

export function activityScope(scope: AuthorizedContactScope) {
  return {
    tenant_id: scope.tenantId,
    principal_id: scope.principalId,
    permission_revision: scope.permissionRevision,
  }
}

/** A source relation or column this database does not have (an older schema): unknown, not empty. */
export function isMissingSchema(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === '42P01' || code === '42703'
}

export function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}
