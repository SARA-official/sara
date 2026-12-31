import { auditLogService } from '../../../../services/logging/AuditLogService'
import { getAiEmployeeRunQueue } from '../../../../queues'
import {
  crypto,
  upstreamUnavailableError,
  type CanonicalAgentExecutorContext,
} from './shared'
import { failedJobRetention } from '../../../../queues/failedRetention'

async function isAiChoreTableAvailable(db: CanonicalAgentExecutorContext['db']): Promise<boolean> {
  const result = await db.executeQuery({
    sql: `SELECT to_regclass('public.ai_chore') IS NOT NULL AS available`,
    parameters: [],
  })
  return Boolean((result.rows[0] as { available?: unknown } | undefined)?.available)
}

function aiChoreUnavailableError(): string {
  return upstreamUnavailableError(
    '`employee_hidden_work_create` is unavailable because the ai_chore table is missing in this runtime.',
    {
      missing_relation: 'public.ai_chore',
      migration: '20260420_ai_chore_v1',
    },
    {
      strategy: 'answer_in_chat_or_create_visible_task',
      tool_name: 'chat_message_create',
      example: {
        instruction:
          'Tell the human that hidden background chores are unavailable right now, or create a visible task if the work should be tracked.',
      },
    }
  )
}

export async function executeCanonicalAgentChoreTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input, db, parsed } = ctx

  switch (input.toolName) {
    case 'employee_hidden_work_create': {
      const payload = parsed.data as {
        title: string
        description: string
      }

      if (!(await isAiChoreTableAvailable(db))) {
        return aiChoreUnavailableError()
      }

      const chore = await db.transaction().execute(async (trx) => {
        const written = await trx
        .insertInto('ai_chore')
        .values({
          id: crypto.randomUUID(),
          tenant_id: input.tenantId,
          agent_id: input.agentId,
          agent_loop_version: 'canonical',
          origin_source_type: input.runtime?.chatThreadId ? 'chat_thread' : null,
          origin_source_id: input.runtime?.chatThreadId ?? null,
          origin_message_id: input.runtime?.sourceMessageId ?? null,
          origin_session_id: input.runtime?.sessionId ?? null,
          origin_run_id: input.runtime?.runId ?? null,
          title: payload.title,
          description: payload.description,
          status: 'pending',
          result_json: null,
          error_json: null,
          expected_updated_at: null,
          created_at: new Date(),
          updated_at: new Date(),
          completed_at: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
        await auditLogService.logPrincipalMailProvenance(trx, {
          tenantId: input.tenantId, tableName: 'ai_chore', recordPk: written.id,
        })
        return written
      })

      const queue = getAiEmployeeRunQueue()
      const queueJobId = `ai_employee_chore_${chore.id}_${chore.updated_at.getTime()}`
      await queue.add(
        'process-run',
        {
          tenant_id: input.tenantId,
          chore_id: chore.id,
          source_type: 'chore',
          session_type: 'chore',
          source_entity_type: 'ai_chore',
          source_entity_id: chore.id,
          agent_id: input.agentId,
          version_id: 'canonical',
          source: 'system',
          requested_by_user_id: null,
          trigger_id: null,
          reason: 'employee_hidden_work_create',
          override_version_id: null,
          queue_job_id: queueJobId,
        },
        {
          jobId: queueJobId,
          removeOnComplete: true,
          removeOnFail: failedJobRetention(),
        }
      )

      return JSON.stringify(
        {
          chore_id: chore.id,
          title: chore.title,
          status: chore.status,
        },
        null,
        2
      )
    }

    default:
      return null
  }
}
