import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'

export const ACTIVITY_EVENT_FUTURE_PARTITION_MONTHS = 6

export async function ensureActivityEventPartitions(
  db: Kysely<Database> = getDatabase(),
  futureMonths = ACTIVITY_EVENT_FUTURE_PARTITION_MONTHS
): Promise<number> {
  const result = await sql<{ created_count: number }>`
    SELECT public.ensure_activity_event_partitions(${futureMonths}) AS created_count
  `.execute(db)

  return Number(result.rows[0]?.created_count ?? 0)
}
