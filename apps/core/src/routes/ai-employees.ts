import * as agentSessionRepository from '../db/repositories/agentSession'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { requireAuth, requirePlatformAdmin } from '../middleware/auth'
import { getDatabase } from '../config/database'
import { taskService } from '../services/TaskService'
import { findStartRefusal } from '../services/work/orderStart'
import { RUNS_NOT_AVAILABLE_CODE, runsNotAvailable } from '../services/work/runsNotAvailable'
import { loadMailRoutineInput } from '../services/MailRoutineService'
import { enqueueAiEmployeeRun } from '../ai-employees/agentTrigger'
import { getAiEmployeeRunQueue, type AiEmployeeRunJobData } from '../queues'
import {
  listRunnableAgentLoopVersions,
  resolveRunnableAgentLoopVersionId,
} from '../ai-employees/registry'

const taskParamsSchema = z.object({
  taskId: z.string().uuid(),
})

const runBodySchema = z.object({
  agent_loop_version: z.string().trim().min(1).optional(),
})

const routineRunBodySchema = z.object({
  automation_run_id: z.string().uuid(),
  source: z.enum(['routine', 'mail_routine']).default('routine'),
  email_message_id: z.string().uuid().optional(),
  agent_id: z.string().uuid(),
  text: z.string().trim().min(1).max(20_000),
}).refine((body) => body.source !== 'mail_routine' || Boolean(body.email_message_id), {
  message: 'email_message_id is required for mail_routine',
  path: ['email_message_id'],
})

const traceQuerySchema = z.object({
  agent_loop_version: z.string().trim().min(1).optional(),
  manual_job_id: z.string().trim().min(1).max(300).optional(),
})

const taskSessionFields = ['id', 'tenant_id', 'session_type', 'source_entity_type', 'source_entity_id', 'agent_id', 'agent_loop_version', 'status', 'decision_state',
  'awaiting_input', 'next_recheck_at', 'lock_status', 'active_run_id', 'focus_subtask_id', 'updated_at',
  'focus_subtask_title', 'agent_display_name', 'agent_name', 'agent_role_name', 'agent_role', 'model_id'] as const
const taskRunFields = ['id', 'session_id', 'tenant_id', 'run_type', 'execution_mode', 'decision_state_before', 'decision_state_after',
  'stop_reason', 'model_id', 'action_log_id', 'cumulative_prompt_tokens', 'cumulative_completion_tokens', 'executed_action_count',
  'started_at', 'finished_at', 'created_at', 'updated_at'] as const
const pick = (row: object, fields: readonly string[]) =>
  Object.fromEntries(fields.flatMap(field => field in row ? [[field, (row as Record<string, unknown>)[field]]] : []))

export async function aiEmployeeRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/ai-employees/versions',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['agents'],
        description: 'List available AI employee loop versions',
      },
    },
    async (_request, reply) => {
      return reply.send({
        versions: listRunnableAgentLoopVersions(),
      })
    }
  )

  fastify.post(
    '/api/ai-employees/tasks/:taskId/run',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['agents'],
        description: 'Manually run one AI employee loop for a task',
      },
    },
    async (request, reply) => {
      try {
        const { taskId } = taskParamsSchema.parse(request.params)
        const body = runBodySchema.parse(request.body || {})
        const tenantId = request.tenantId || request.user?.tenant_id
        const requestedByUserId = request.user?.id || null

        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const task = await taskService.getTaskForTenant(taskId, tenantId)
        if (!task) {
          return reply.status(404).send({ error: 'Task not found' })
        }

        const selectedVersion = resolveRunnableAgentLoopVersionId(
          body.agent_loop_version || task.agent_loop_version
        )

        if (!task.assigned_agent_id) {
          return reply.status(400).send({ error: 'Task must have an assigned AI employee' })
        }

        if (runsNotAvailable() && await findStartRefusal(getDatabase(), {
          tenantId, agentId: task.assigned_agent_id, taskId,
        }) === 'runs_not_available') {
          return reply.status(409).send({ error: RUNS_NOT_AVAILABLE_CODE, code: RUNS_NOT_AVAILABLE_CODE })
        }

        // One outstanding manual request per task/version. The worker still owns runtime
        // admission and execution; 202 acknowledges queue durability, never a started run.
        const queueJobId = `ai_employee_manual_${tenantId}_${taskId}_${selectedVersion}`
        const payload: AiEmployeeRunJobData = {
          tenant_id: tenantId,
          task_id: taskId,
          session_type: 'task',
          source_type: 'task',
          source_entity_type: 'task',
          source_entity_id: taskId,
          agent_id: task.assigned_agent_id,
          version_id: selectedVersion,
          source: 'manual',
          requested_by_user_id: requestedByUserId,
          trigger_id: null,
          reason: 'manual_run',
          override_version_id: selectedVersion,
          queue_job_id: queueJobId,
        }
        try {
          const queue = getAiEmployeeRunQueue()
          const existingJob = await queue.getJob(queueJobId)
          if (existingJob) {
            const state = await existingJob.getState()
            if (state === 'completed' || state === 'failed') await existingJob.remove()
          }
          const job = await queue.add('process-run', payload, {
            jobId: queueJobId,
            removeOnComplete: { age: 3600 },
            removeOnFail: { age: 3600 },
          })
          return reply.status(202).send({
            version: selectedVersion,
            result: null,
            accepted: true,
            queue_job_id: job.id || queueJobId,
          })
        } catch {
          return reply.status(503).send({ error: 'Failed to queue AI employee run' })
        }
      } catch (error) {
        return reply.status(400).send({
          error: error instanceof Error ? error.message : 'Failed to run AI employee',
        })
      }
    }
  )

  // Operator proof of the `routine` run source until routines start runs themselves (9.1 Stufe B).
  // The creator must match the stored run and the caller, including for mail reads.
  fastify.post(
    '/api/ai-employees/routine-runs',
    {
      preHandler: [requirePlatformAdmin],
      schema: {
        tags: ['agents'],
        description: 'Start one AI employee run with source routine for a test routine',
      },
    },
    async (request, reply) => {
      const parsed = routineRunBodySchema.safeParse(request.body)
      if (!parsed.success) return reply.status(400).send({ error: parsed.error.message })
      const body = parsed.data
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const db = getDatabase()
      const routineRun = await db
        .selectFrom('automation_run as run')
        .innerJoin('automation', (join) =>
          join.onRef('automation.id', '=', 'run.automation_id').onRef('automation.tenant_id', '=', 'run.tenant_id')
        )
        .select(['automation.name as name', 'automation.created_by', 'run.user_id', 'automation.origin as origin'])
        .where('run.tenant_id', '=', tenantId)
        .where('run.id', '=', body.automation_run_id)
        .executeTakeFirst()
      if (!routineRun) return reply.status(404).send({ error: 'Diesen Routinen-Lauf gibt es nicht.' })
      if (
        !routineRun.name.startsWith('Test –') ||
        (routineRun.origin !== 'acceptance' && routineRun.origin !== 'lane_test')
      ) {
        return reply.status(403).send({ error: 'Diese Route startet nur Läufe von Testroutinen.' })
      }
      const principal = routineRun.created_by
      if (principal !== routineRun.user_id || principal !== request.user?.id) {
        return reply.status(404).send({ error: 'Diesen Routinen-Lauf gibt es nicht.' })
      }
      const member = principal
        ? await db
            .selectFrom('user_roles')
            .select('user_id')
            .where('tenant_id', '=', tenantId)
            .where('user_id', '=', principal)
            .where('role', 'in', ['admin', 'user'])
            .executeTakeFirst()
        : null
      if (!principal || !member) {
        return reply.status(409).send({ error: 'Diese Routine hat keinen Auftraggeber in diesem Mandanten.' })
      }
      const agent = await db
        .selectFrom('agent')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', body.agent_id)
        .executeTakeFirst()
      if (!agent) return reply.status(404).send({ error: 'Diesen Mitarbeiter gibt es nicht.' })

      const mail = body.source === 'mail_routine' && body.email_message_id
        ? await loadMailRoutineInput(db, { tenantId, messageId: body.email_message_id, userId: principal })
        : null
      if (body.source === 'mail_routine' && (!mail || mail.agentId !== body.agent_id)) {
        return reply.status(404).send({ error: 'Eligible incoming message not found for this principal and agent' })
      }

      try {
        const queueJobId = `ai_employee_routine_${tenantId}_${body.automation_run_id}_${randomUUID()}`
        await enqueueAiEmployeeRun({
          tenantId,
          sessionType: body.source,
          sourceType: body.source,
          sourceEntityType: mail ? 'email_message' : 'automation_run',
          sourceEntityId: mail ? body.email_message_id! : body.automation_run_id,
          agentId: body.agent_id,
          versionId: resolveRunnableAgentLoopVersionId(),
          triggerId: mail ? body.email_message_id! : body.automation_run_id,
          reason: 'routine_operator_run',
          queueJobId,
          routineText: mail ? mail.text : body.text,
          source: 'system',
          requestedByUserId: principal,
          ...(mail ? { singleAttempt: true } : {}),
        })
        return reply.status(202).send({ accepted: true, queue_job_id: queueJobId })
      } catch {
        return reply.status(503).send({ error: 'Failed to queue AI employee run' })
      }
    }
  )

  fastify.get(
    '/api/ai-employees/tasks/:taskId/trace',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['agents'],
        description: 'Get AI employee trace data for a task',
      },
    },
    async (request, reply) => {
      const { taskId } = taskParamsSchema.parse(request.params)
      const query = traceQuerySchema.parse(request.query || {})
      const tenantId = request.tenantId || request.user?.tenant_id

      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const task = await taskService.getTaskForTenant(taskId, tenantId)
      if (!task) {
        return reply.status(404).send({ error: 'Task not found' })
      }

      if (query.manual_job_id) {
        try {
          const job = await getAiEmployeeRunQueue().getJob(query.manual_job_id)
          const data = job?.data
          // The client supplies only a lookup reference, never tenant/requester authority.
          // Authorize the scoped task first, then the job, before observing its state.
          if (!job || !data || !request.user?.id ||
              data.tenant_id !== tenantId || data.task_id !== taskId ||
              data.source !== 'manual' || data.requested_by_user_id !== request.user.id ||
              data.source_type !== 'task' || data.source_entity_type !== 'task' ||
              data.source_entity_id !== taskId) {
            return reply.status(404).send({ error: 'Manual run not found' })
          }
          const state = await job.getState()
          const status = job.returnvalue?.status
          const runId = z.string().uuid().safeParse(job.returnvalue?.runId)
          return reply.send({
            manual_run: {
              job_id: job.id,
              state,
              result_status: ['completed', 'failed', 'yielded', 'escalated'].includes(status)
                ? status : null,
              run_id: runId.success ? runId.data : null,
            },
          })
        } catch {
          return reply.status(503).send({ error: 'Manual run status is unavailable' })
        }
      }

      const db = getDatabase()
      const scope = agentSessionRepository.agentSessionScope(tenantId, db)
      const firstSessions = await agentSessionRepository.listTaskRuntimeSessionsPage(scope, taskId, query.agent_loop_version)
      const sessions = [...firstSessions.rows]
      let sessionAfter = firstSessions.next
      while (sessionAfter) {
        const page = await agentSessionRepository.listTaskRuntimeSessionsPage(scope, taskId, query.agent_loop_version, { after: sessionAfter })
        sessions.push(...page.rows)
        sessionAfter = page.next
      }
      const sessionIds = sessions.map(session => session.id)
      const firstRuns = await agentSessionRepository.listTaskRuntimeRunsPage(scope, sessionIds)
      const runs = [...firstRuns.rows]
      let runAfter = firstRuns.next
      while (runAfter) {
        const page = await agentSessionRepository.listTaskRuntimeRunsPage(scope, sessionIds, { after: runAfter })
        runs.push(...page.rows)
        runAfter = page.next
      }
      // A task belongs to the workspace, what SARA read for one person does not. The steps of a run and the
      // inputs of its triggers hold texts from that person's mail, chats and calendar, so they are not sent.
      return reply.send({
        task,
        sessions: sessions.map(session => pick(session, taskSessionFields)),
        runs: runs.map(run => pick(run, taskRunFields)),
        versions: listRunnableAgentLoopVersions(),
      })
    }
  )
}
