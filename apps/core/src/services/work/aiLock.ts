import { sql, type Kysely, type RawBuilder } from 'kysely'

import type { Database } from '../../config/database'
import { findTasksClosedToAi, taskOpenToAi } from '../../db/repositories/objectRef'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import { WorkError } from './workErrors'

/**
 * A person can lock an object for AI (`object_ref.no_ai_usage`). An order or task with that lock is
 * read and changed by people only: SARA, the employees and guests who are one see its number and
 * state, never its title or words, and nobody of them is started on it. For a person nothing changes.
 * The project management asks here, in every read and before every write.
 */

/** What stands in place of a title or words. */
export const LOCKED_FOR_AI = 'für KI gesperrt'

/** Is the task locked? The one rule of `taskOpenToAi`, the other way round. `alias`: a relation with `tenant_id` and `id` of the task. */
export const isLockedForAi = (alias: string) => sql<boolean>`(NOT ${taskOpenToAi(alias)})`

/** Does an AI read here: SARA or an employee at work, a guest who is one, or somebody at the order door? */
export function readsAsAi(): boolean {
  const context = getDatabaseTenantContext()
  return Boolean(context?.canonicalAgentOperation || context?.aiReader || context?.login?.guest?.agentId)
}

/** The words of a task as the present reader may see them. */
export const wordsFor = <T>(alias: string, words: RawBuilder<T>, instead: string | null = LOCKED_FOR_AI): RawBuilder<T> =>
  (readsAsAi() ? sql<T>`CASE WHEN ${isLockedForAi(alias)} THEN ${instead}::text ELSE ${words} END` : words)

export async function assertReadableHere(db: Kysely<Database>, tenantId: string, orderId: string): Promise<void> {
  if (!readsAsAi()) return
  if ((await findTasksClosedToAi(db, tenantId, [orderId])).size) throw new WorkError('This order is locked for AI. Only people read and change it.', 'WORK_ORDER_AI_LOCKED', 403)
}
