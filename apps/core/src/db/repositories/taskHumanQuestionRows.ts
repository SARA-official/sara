import { sql, type Expression, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import type { QuestionRow } from '../../services/TaskWaitRecipient'

export interface OpenTaskHumanQuestionFilters {
  taskId?: Expression<unknown>
  taskIds?: readonly string[]
  askIds?: readonly string[]
  userId?: string
}

export function selectOpenTaskHumanQuestionRows(
  db: Kysely<Database> | Transaction<Database>,
  tenantId: string,
  input: OpenTaskHumanQuestionFilters
) {
  const source = sql<QuestionRow & { __wait_id: string | null }>`(
    select wait.request_id::text as __wait_id, ask.id as ask_id,
      question_task.id as task_id, question_task.title as task_title,
      coalesce(nullif(ask.resume_payload->>'question', ''), comment.body) as question,
      nullif(ask.resume_payload->>'question', '') is not null as has_structured_question,
      ask.resume_payload->'reasons' as reasons,
      ask.resume_payload->>'recommended_next_step' as recommended_next_step,
      comment.id as comment_id,
      coalesce(nullif(agent.display_name, ''), nullif(agent.name, '')) as agent_name,
      recipient.id as recipient_profile_id, recipient.user_id as recipient_user_id,
      coalesce(nullif(recipient.display_name, ''), nullif(recipient.full_name, '')) as recipient_name,
      run.id as run_id,
      case when run.tool_scope_snapshot_json->>'origin' in ('acceptance', 'lane_test')
        then run.tool_scope_snapshot_json->>'origin' else null end as origin,
      (SELECT marker.reason FROM public.test_object_marker marker
        WHERE marker.tenant_id=question_task.tenant_id
          AND marker.object_ref='task:'||question_task.id::text) as test_marker_reason,
      ask.created_at, session.next_recheck_at
    from agent_session_ask as ask
    inner join agent_session as session
      on session.id = ask.session_id and session.tenant_id = ask.tenant_id
     and session.source_entity_type = 'task'
     and session.status not in ('cancelled', 'failed', 'completed', 'abandoned')
    inner join task as question_task
      on question_task.id = session.source_entity_id and question_task.tenant_id = session.tenant_id
     and question_task.deleted_at is null
    left join agent_session_wait as wait
      on wait.session_id = session.id and wait.tenant_id = session.tenant_id
     and wait.kind = 'human_question' and wait.status = 'open'
     and wait.payload_json->>'ask_id' = ask.id::text
    left join agent_session_run as run
      on run.id = wait.run_id and run.session_id = session.id and run.tenant_id = session.tenant_id
    inner join task_comment as comment
      on comment.id::text = ask.surface_ref->>'comment_id'
     and comment.task_id = question_task.id and comment.tenant_id = question_task.tenant_id
     and comment.deleted_at is null
    left join agent on agent.id = session.agent_id and agent.tenant_id = question_task.tenant_id
    left join task as parent_task
      on parent_task.id = question_task.parent_task_id and parent_task.tenant_id = question_task.tenant_id
     and parent_task.deleted_at is null
    left join user_profiles as recipient
      on recipient.tenant_id = question_task.tenant_id
     and recipient.id::text = coalesce(
       nullif(ask.resume_payload->>'recipient_user_profile_id', ''),
       question_task.created_by_user_profile_id::text, parent_task.created_by_user_profile_id::text,
       question_task.assignee_user_profile_id::text
     )
    where ask.tenant_id = ${tenantId}::uuid and ask.status = 'open'
      and ask.surface_type = 'task_comment'
      ${input.taskIds ? sql`and question_task.id = any(${input.taskIds}::uuid[])` : sql``}
      ${input.askIds ? sql`and ask.id = any(${input.askIds}::uuid[])` : sql``}
      ${input.userId ? sql`and recipient.user_id = ${input.userId}::uuid` : sql``}
    order by ask.created_at, ask.id
  )`
  const query = db.selectFrom(source.as('question')).selectAll()
  return input.taskId === undefined
    ? query
    : query.where(sql<boolean>`question.task_id = ${input.taskId}`)
}
