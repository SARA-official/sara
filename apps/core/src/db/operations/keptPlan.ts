import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'

/** For a named statement whose plan is the same for every set of keys and costs more than its reading: the connection keeps
 * the plan instead of making it again. Only inside a transaction, where both settings end with it, also after an error. */
export async function withKeptPlan<T>(db: Kysely<Database>, read: () => Promise<T>): Promise<T> {
  if (!db.isTransaction) return read()
  await sql`SELECT set_config('plan_cache_mode','force_generic_plan',true)`.execute(db)
  const result = await read()
  await sql`SELECT set_config('plan_cache_mode','auto',true)`.execute(db)
  return result
}
