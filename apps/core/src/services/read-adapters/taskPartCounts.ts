import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'

export async function countTaskParts(db: Kysely<Database>, tenantId: string, taskId: string) {
  const result = await sql<{ subtasks: string; comments: string; result_bodies: string }>`
    SELECT
      (SELECT count(*) FROM task_subtask WHERE tenant_id = ${tenantId}::uuid AND task_id = ${taskId}::uuid) AS subtasks,
      (SELECT count(*) FROM task_comment WHERE tenant_id = ${tenantId}::uuid AND task_id = ${taskId}::uuid AND deleted_at IS NULL) AS comments,
      (SELECT count(*) FROM task_result WHERE tenant_id = ${tenantId}::uuid AND task_id = ${taskId}::uuid AND deleted_at IS NULL) AS result_bodies
  `.execute(db)
  const counts = result.rows[0]!
  return { subtasks: Number(counts.subtasks), comments: Number(counts.comments), result_bodies: Number(counts.result_bodies) }
}
