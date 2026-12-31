import { FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { requireAuth } from '../middleware/auth'
import { readsRunContent } from '../services/workflow/routineContentRight'
import { diagnosticError } from './run-diagnostics'

const logsQuerySchema = z.object({
  automation_limit: z.coerce.number().int().min(1).max(200).optional(),
  proposal_limit: z.coerce.number().int().min(1).max(200).optional(),
})

export async function settingsLogsRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/users/settings/logs',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['User Settings'],
        summary: 'Get settings logs for automation runs and AI proposal activity',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const query = logsQuerySchema.parse(request.query || {})
      const automationLimit = query.automation_limit ?? 50
      const proposalLimit = query.proposal_limit ?? 50
      const db = getDatabase()

      const [automationLogs, proposalLogs] = await Promise.all([
        db
          .selectFrom('automation_run as run')
          .innerJoin('automation as automation', join => join
            .onRef('automation.id', '=', 'run.automation_id')
            .onRef('automation.tenant_id', '=', 'run.tenant_id'))
          .select([
            'run.id',
            'run.user_id',
            'automation.created_by',
            'automation.signoff_user_id',
            'run.automation_id',
            'automation.name as automation_name',
            'run.trace_id',
            'run.status',
            'run.started_at',
            'run.finished_at',
            'run.input_count',
            'run.output_count',
            'run.error',
            'run.created_at',
          ])
          .where('run.tenant_id', '=', tenantId)
          .orderBy('run.started_at', 'desc')
          .limit(automationLimit + 1)
          .execute(),
        db
          .selectFrom('ai_proposal as proposal')
          .leftJoin('agent', 'agent.id', 'proposal.agent_id')
          .select([
            'proposal.id',
            'proposal.type',
            'proposal.status',
            'proposal.agent_id',
            'agent.name as agent_name',
            'proposal.created_at',
            'proposal.updated_at',
            sql<string | null>`proposal.performance_metrics->>'source_feature'`.as(
              'source_feature'
            ),
            sql<string | null>`proposal.performance_metrics->>'source_route'`.as('source_route'),
            sql<string | null>`proposal.performance_metrics->>'source_entity_type'`.as(
              'source_entity_type'
            ),
            sql<string | null>`proposal.performance_metrics->>'source_entity_id'`.as(
              'source_entity_id'
            ),
          ])
          .where('proposal.tenant_id', '=', tenantId)
          .orderBy('proposal.updated_at', 'desc')
          .limit(proposalLimit + 1)
          .execute(),
      ])

      const automationHasMore = automationLogs.length > automationLimit
      const proposalHasMore = proposalLogs.length > proposalLimit
      const boundedAutomationLogs = automationLogs.slice(0, automationLimit).map(
        ({ user_id, created_by, signoff_user_id, ...log }) => {
          if (log.error == null || request.isPlatformAdmin || request.user?.is_platform_admin ||
            readsRunContent({ created_by, signoff_user_id }, { user_id }, request.user?.id)) return log
          const cycle = log.error.cycle_status
          const error = cycle === 'verpasst' || cycle === 'übersprungen'
            ? { cycle_status: cycle } : diagnosticError(log.error)
          return { ...log, error, content_restricted: true }
        }
      )
      const boundedProposalLogs = proposalLogs.slice(0, proposalLimit)

      return reply.send({
        automation_logs: boundedAutomationLogs,
        proposal_logs: boundedProposalLogs,
        page_info: {
          automation: {
            limit: automationLimit,
            returned_count: boundedAutomationLogs.length,
            has_more: automationHasMore,
          },
          proposals: {
            limit: proposalLimit,
            returned_count: boundedProposalLogs.length,
            has_more: proposalHasMore,
          },
        },
      })
    }
  )
}
