import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'

/**
 * Every contact a task is linked to, in one statement: its own person (`task.person_id`) and the
 * contacts related to it from either side in both link stores. A task has no contact column.
 * Each branch starts at the task and uses an index; deleted contacts and links are not linked.
 */
export async function readTaskContactIds(
  db: Kysely<Database>,
  tenantId: string,
  taskId: string
): Promise<string[]> {
  const { rows } = await sql<{ id: string }>`
    WITH this_task AS (
      SELECT id FROM object_ref
      WHERE tenant_id = ${tenantId}::uuid AND object_type = 'task' AND object_id = ${taskId}::uuid
        AND deleted_at IS NULL
    ), linked AS (
      SELECT person_id AS id FROM task WHERE tenant_id = ${tenantId}::uuid AND id = ${taskId}::uuid
      UNION
      SELECT other.object_id FROM this_task
      JOIN object_relationship r ON r.tenant_id = ${tenantId}::uuid AND r.source_object_ref_id = this_task.id AND r.is_active = true
      JOIN object_ref other ON other.tenant_id = r.tenant_id AND other.id = r.target_object_ref_id
        AND other.object_type IN ('contact', 'person') AND other.deleted_at IS NULL
      UNION
      SELECT other.object_id FROM this_task
      JOIN object_relationship r ON r.tenant_id = ${tenantId}::uuid AND r.target_object_ref_id = this_task.id AND r.is_active = true
      JOIN object_ref other ON other.tenant_id = r.tenant_id AND other.id = r.source_object_ref_id
        AND other.object_type IN ('contact', 'person') AND other.deleted_at IS NULL
      UNION
      SELECT target_object_id FROM object_relationships
      WHERE tenant_id = ${tenantId}::uuid AND workspace_id = ${tenantId}::uuid AND deleted_at IS NULL
        AND source_object_type = 'task' AND source_object_id = ${taskId}::uuid AND target_object_type = 'contact'
      UNION
      SELECT source_object_id FROM object_relationships
      WHERE tenant_id = ${tenantId}::uuid AND workspace_id = ${tenantId}::uuid AND deleted_at IS NULL
        AND target_object_type = 'task' AND target_object_id = ${taskId}::uuid AND source_object_type = 'contact'
    )
    SELECT contact.id FROM linked
    JOIN contact ON contact.tenant_id = ${tenantId}::uuid AND contact.id = linked.id AND contact.deleted_at IS NULL
    ORDER BY contact.id
  `.execute(db)
  return rows.map((row) => row.id)
}
