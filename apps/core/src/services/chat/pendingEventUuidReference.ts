import { sql } from 'kysely'

/** Preserve UUID::text equality, including rejection of noncanonical/invalid JSON references.
 * Cast the small event-side value so the referenced table keeps its UUID primary-key lookup.
 */
export function pendingEventUuidReference(alias: string, key: 'job_id' | 'chat_turn_id') {
  const text = sql<string | null>`${sql.ref(`${alias}.event_payload`)} ->> ${sql.lit(key)}`
  return sql<string | null>`CASE WHEN length(${text}) = 36
    AND ${text} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN (${text})::uuid ELSE NULL END`
}
