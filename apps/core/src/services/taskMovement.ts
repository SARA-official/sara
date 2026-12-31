import { DEFAULT_TASK_INACTIVITY_DAYS } from '@sara/contracts'
import { sql, type Expression } from 'kysely'

export const taskMovementAuditFields = [
  'status',
  'completed_at',
  'assignee_user_profile_id',
  'assigned_agent_id',
  'control_state',
  'waiting_since',
  'waiting_for_object_type',
  'waiting_for_object_id',
]

export function taskInactivityDaysSql(boardDays: Expression<unknown>) {
  return sql<string>`coalesce(${boardDays}, ${DEFAULT_TASK_INACTIVITY_DAYS}::bigint)`
}

type TaskMovementInput = {
  createdAt: Expression<unknown>
  asOf: Expression<unknown>
} & (
  | { inactivityDays: Expression<unknown>; lastMovementAt: Expression<unknown> }
  | { taskId: Expression<unknown>; tenantId: Expression<unknown>; boardId: Expression<unknown> }
)

/** Read models can pass movement already aggregated for the page. */
export function taskNotMovingSql(input: TaskMovementInput) {
  const { createdAt, asOf } = input
  const { inactivityDays, lastMovementAt } = 'taskId' in input
    ? {
        inactivityDays: taskInactivityDaysSql(sql`(
          select board.inactivity_days
          from public.task_board as board
          where board.tenant_id = ${input.tenantId} and board.id = ${input.boardId}
        )`),
        lastMovementAt: sql`(
          select max(revision.created_at)
          from public.audit_revisions as revision
          where revision.tenant_id = ${input.tenantId}
            and revision.table_name = 'task'
            and revision.record_pk = ${input.taskId}::text
            and revision.op = 'U'
            and revision.changed_fields && ${taskMovementAuditFields}::text[]
            and revision.created_at < ${asOf}
        )`,
      }
    : input
  const inactivitySeconds = sql`(${inactivityDays}::numeric * 86400)`
  return sql<boolean | null>`
    case when ${createdAt} is null or extract(epoch from (${asOf} - ${createdAt})) < ${inactivitySeconds}
      then null
      else coalesce(extract(epoch from (${asOf} - ${lastMovementAt})) > ${inactivitySeconds}, true)
    end
  `
}
