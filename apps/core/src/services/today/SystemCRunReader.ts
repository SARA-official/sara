import type { TodayEditorialRun } from '@sara/contracts'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type { LagebildScope } from '../lagebild/types'

// Claim receipts remain in history without participating in editorial status or cadence.
export const systemCEditorialAttempt = sql`split_part(coalesce(run->'limitations'->>0,''),':',1) NOT IN ('RUN_IN_PROGRESS','CLAIM_RELEASED')`

export async function readLatestSystemCEditorialRun(db: Kysely<Database>, scope: LagebildScope): Promise<TodayEditorialRun | null> {
  const { rows } = await sql<{ run: TodayEditorialRun }>`
    SELECT run FROM public.today_system_c_run
    WHERE tenant_id = ${scope.tenantId}::uuid AND user_id = ${scope.userId}::uuid
      AND ${systemCEditorialAttempt}
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `.execute(db)
  return rows[0]?.run ?? null
}
