import { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import {
  requireWorkspaceAiRuntimeManage,
  requireWorkspaceLabsAccess,
  workspaceCapabilityGranted,
} from '../middleware/settingsCapabilities'
import { getDatabase } from '../config/database'
import { agenticEngineService } from '../services/AgenticEngineService'
import { otherAgentRunDiagnostics } from '../services/agentRunDiagnostics'
import {
  capabilityDemandService,
  capabilityEngineService,
  capabilityExecutionService,
  CapabilityExecutionError,
  capabilityArtifactService,
  capabilityBuilderSettingsService,
  capabilityPromotionService,
  capabilityRegistryService,
  capabilitySandboxService,
  capabilitySideEffectService,
  CapabilitySideEffectError,
} from '../capabilities'
import { artifactRefBoundToRow } from '../capabilities/utils'
import { CHAT_PROCEDURE_SELECTION_MAX_SKILLS } from '../capabilities/CapabilityPromotionService'
import {
  CapabilityProcedureSkillError,
  procedureSkillContentHash,
} from '../capabilities/CapabilityProcedureSkillService'
import {
  PROCEDURE_SKILL_SEED_OWNER_TENANT_ID,
  THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE,
  THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE_VERSION,
} from '../capabilities/CapabilityProcedureSkillRegistry'
import { auditLogService } from '../services/logging/AuditLogService'
import { resolveMutationContext } from '../services/logging/types'
import { actionApprovalService } from '../services/ActionApprovalService'

const demandBodySchema = z.object({
  raw_request: z.string().trim().min(1),
  source_message_id: z.string().uuid().optional().nullable(),
  source_agent_run_id: z.string().uuid().optional().nullable(),
  start_run: z.boolean().optional(),
  route: z.string().optional().nullable(),
  selected_entity: z.record(z.string(), z.any()).optional().nullable(),
})

const listQuerySchema = z.object({
  status: z.string().optional(),
  type: z.string().optional(),
  owner_scope: z.string().optional(),
  search: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
})

const demandListQuerySchema = z.object({
  status: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
})

const idParamsSchema = z.object({
  id: z.string().uuid(),
})

const runParamsSchema = z.object({
  runId: z.string().uuid(),
})

const artifactContentParamsSchema = z.object({
  capabilityId: z.string().uuid(),
  artifactId: z.string().uuid(),
})

const testLogsParamsSchema = z.object({
  capabilityId: z.string().uuid(),
  testId: z.string().uuid(),
})

const promotionBodySchema = z.object({
  capability_version_id: z.string().uuid(),
  to_level: z.enum([
    'private_readonly',
    'tenant_private',
    'tenant_workflow',
    'core_tool_candidate',
    'core_tool_active',
    'system_global',
  ]),
  reason: z.string().trim().min(1),
  evidence: z.record(z.string(), z.any()).optional(),
})

const chatProcedureSelectionDeactivationBodySchema = z
  .object({
    reason: z.string().trim().min(1).max(1_000),
  })
  .strict()

const chatProcedureSelectionProvisionBodySchema = z
  .object({
    skills: z
      .array(
        z
          .object({
            skill_id: z.string().uuid(),
            version: z.number().int().positive(),
          })
          .strict()
      )
      .min(1)
      .max(CHAT_PROCEDURE_SELECTION_MAX_SKILLS),
  })
  .strict()
  .superRefine((value, context) => {
    const seen = new Set<string>()
    value.skills.forEach((skill, index) => {
      if (seen.has(skill.skill_id)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['skills', index, 'skill_id'],
          message: 'Each procedure skill may appear only once.',
        })
      }
      seen.add(skill.skill_id)
    })
  })

const procedureSkillProvisionBodySchema = z.object({}).strict()

const executionBodySchema = z.object({
  capability_version_id: z.string().uuid().optional(),
  input: z.record(z.string(), z.any()).optional().default({}),
})

const sideEffectPreviewBodySchema = z.object({
  capability_version_id: z.string().uuid(),
  intent: z.object({
    intent: z.string().trim().min(1),
    payload: z.record(z.string(), z.any()).default({}),
  }),
  rollback_metadata: z.record(z.string(), z.any()).optional().nullable(),
  verification_metadata: z.record(z.string(), z.any()).optional().nullable(),
  require_approval: z.boolean().optional(),
  hat_id: z.string().uuid().optional().nullable(),
})

const sideEffectShadowBodySchema = z.object({
  capability_version_id: z.string().uuid(),
  input: z.record(z.string(), z.any()).default({}),
  actual_output: z.record(z.string(), z.any()).default({}),
  passed: z.boolean().optional(),
})

const sideEffectVerificationBodySchema = z.object({
  capability_version_id: z.string().uuid(),
  dry_run_test_id: z.string().uuid().optional().nullable(),
  verification_result: z.record(z.string(), z.any()).default({}),
  rollback_metadata: z.record(z.string(), z.any()).optional().nullable(),
  passed: z.boolean().optional(),
})

const startDemandRunSchema = z.object({
  max_steps: z.number().int().min(1).max(200).optional(),
  budget_limit_microcents: z.number().int().min(0).optional(),
  reuse_existing_capability: z.boolean().optional(),
})

const builderSettingBodySchema = z.object({
  name: z.string().trim().min(1).max(140),
  description: z.string().trim().max(500).optional().nullable(),
  config_json: z.unknown().optional(),
})

function builderSettingError(reply: FastifyReply, error: unknown) {
  const message = error instanceof Error ? error.message : 'Capability builder setting error'
  const status = message.toLowerCase().includes('not found') ? 404 : 400
  return reply.status(status).send({
    error: {
      code: status === 404 ? 'NOT_FOUND' : 'BUILDER_SETTING_INVALID',
      message,
    },
  })
}

export async function capabilityRoutes(fastify: FastifyInstance) {
  fastify.post(
    '/api/capabilities/demands',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['capabilities'],
        description: 'Capture and classify a raw capability demand',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const body = demandBodySchema.parse(request.body || {})
      // Recording a demand is plain metadata and stays open to members. Starting a build run is
      // not: the run's real-data tests read mailbox rows into the sandbox and test records, so it
      // takes the same Labs gate as execution, checked before anything is written.
      if (body.start_run && !workspaceCapabilityGranted(request, 'workspace.labs.access')) {
        return reply.status(403).send({
          error: 'Workspace capability required',
          code: 'WORKSPACE_CAPABILITY_REQUIRED',
          capability: 'workspace.labs.access',
        })
      }
      const evaluation = capabilityEngineService.assessDemand({
        tenant_id: tenantId,
        user_id: userId,
        user_message: body.raw_request,
        mode: 'talk',
        route: body.route,
        selected_entity: body.selected_entity ?? null,
        active_tools: [],
        tool_router_result: { candidates: [], accepted: [] },
      })
      const demand = await capabilityDemandService.createDemand({
        tenant_id: tenantId,
        user_id: userId,
        source_message_id: body.source_message_id ?? null,
        source_agent_run_id: body.source_agent_run_id ?? null,
        raw_request: body.raw_request,
        evaluation,
      })

      let runId: string | null = null
      if (body.start_run && evaluation.should_start_capability_run) {
        const created = await agenticEngineService.createRun({
          tenantId,
          createdBy: userId,
          goal: `Build capability for: ${body.raw_request}`,
          source: 'user',
          runType: 'capability_build',
          contextRefs: [{ type: 'capability_demand', id: demand.id }],
          createdFromMessageId: body.source_message_id ?? undefined,
          mode: 'plan_only',
          maxSteps: 20,
          budgetLimitMicrocents: 0,
          enqueue: false,
          initialTodos: [
            {
              description: `Build safe capability spec and read-only artifact for: ${body.raw_request}`,
            },
          ],
        })
        runId = created.run.id
        await capabilityDemandService.markRunCreated({
          tenantId,
          demandId: demand.id,
          sourceAgentRunId: runId,
        })
      }

      return reply.status(201).send({
        demand_id: demand.id,
        status: demand.status,
        should_start_capability_run: evaluation.should_start_capability_run,
        evaluation,
        run_id: runId,
      })
    }
  )

  fastify.get(
    '/api/capabilities/demands',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['capabilities'],
        description: 'List capability demands for the active tenant',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const query = demandListQuerySchema.parse(request.query || {})
      const demands = await capabilityDemandService.listDemands({
        tenantId,
        status: query.status,
        limit: query.limit,
      })
      return reply.send({ demands })
    }
  )

  fastify.post(
    '/api/capabilities/demands/:id/runs',
    {
      preHandler: [requireAuth, requireWorkspaceLabsAccess],
      schema: {
        tags: ['capabilities'],
        description: 'Start a capability build run for an existing demand',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = idParamsSchema.parse(request.params)
      const body = startDemandRunSchema.parse(request.body || {})
      const demand = await capabilityDemandService.getDemand(tenantId, id)
      if (!demand) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Demand not found' } })
      }
      // createdBy is the run starter: the only mailbox this build's real-data tests may read,
      // whoever recorded the demand (advanceRun re-checks it on every pass).
      const created = await agenticEngineService.createRun({
        tenantId,
        createdBy: userId,
        goal: `Build capability for: ${demand.raw_request}`,
        source: 'user',
        runType: 'capability_build',
        contextRefs: [
          { type: 'capability_demand', id: demand.id },
          ...(body.reuse_existing_capability && demand.linked_capability_id
            ? [{ type: 'capability_rebuild', id: demand.linked_capability_id }]
            : []),
        ],
        createdFromMessageId: demand.source_message_id ?? undefined,
        mode: 'plan_only',
        maxSteps: body.max_steps ?? 20,
        budgetLimitMicrocents: body.budget_limit_microcents ?? 0,
        enqueue: false,
        initialTodos: [
          {
            description: `Build safe capability spec and read-only artifact for: ${demand.raw_request}`,
          },
        ],
      })
      await capabilityDemandService.markRunCreated({
        tenantId,
        demandId: demand.id,
        sourceAgentRunId: created.run.id,
      })
      return reply.status(201).send({
        run_id: created.run.id,
        status: created.run.status,
        run: created.run,
      })
    }
  )

  fastify.get(
    '/api/capabilities/builder-settings',
    {
      preHandler: [requireAuth, requireWorkspaceLabsAccess],
      schema: {
        tags: ['capabilities'],
        description: 'List tenant Capability Builder settings and explicit loadable defaults',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id ?? null
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const state = await capabilityBuilderSettingsService.getState(tenantId, userId)
      return reply.send(state)
    }
  )

  fastify.post(
    '/api/capabilities/builder-settings/seed-default',
    {
      preHandler: [requireAuth, requireWorkspaceLabsAccess],
      schema: {
        tags: ['capabilities'],
        description: 'Ensure the built-in Capability Builder default exists for explicit loading',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id ?? null
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const setting = await capabilityBuilderSettingsService.ensureDefaultSetting(tenantId, userId)
      const state = await capabilityBuilderSettingsService.getState(tenantId, userId)
      return reply.status(201).send({ setting, state })
    }
  )

  fastify.get(
    '/api/capabilities/builder-settings/:id',
    {
      preHandler: [requireAuth, requireWorkspaceLabsAccess],
      schema: {
        tags: ['capabilities'],
        description: 'Load one Capability Builder setting into the editor',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = idParamsSchema.parse(request.params)
      const setting = await capabilityBuilderSettingsService.getSetting(tenantId, id)
      if (!setting) {
        return reply
          .status(404)
          .send({ error: { code: 'NOT_FOUND', message: 'Builder setting not found' } })
      }
      return reply.send({ setting })
    }
  )

  fastify.post(
    '/api/capabilities/builder-settings',
    {
      preHandler: [requireAuth, requireWorkspaceLabsAccess],
      schema: {
        tags: ['capabilities'],
        description: 'Create a draft Capability Builder setting',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id ?? null
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const body = builderSettingBodySchema.parse(request.body || {})
      try {
        const setting = await capabilityBuilderSettingsService.createDraft({
          tenantId,
          userId,
          name: body.name,
          description: body.description ?? null,
          config: body.config_json ?? capabilityBuilderSettingsService.emptyConfig(),
        })
        return reply.status(201).send({ setting })
      } catch (error) {
        return builderSettingError(reply, error)
      }
    }
  )

  fastify.put(
    '/api/capabilities/builder-settings/:id',
    {
      preHandler: [requireAuth, requireWorkspaceLabsAccess],
      schema: {
        tags: ['capabilities'],
        description: 'Update a draft Capability Builder setting',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = idParamsSchema.parse(request.params)
      const body = builderSettingBodySchema.parse(request.body || {})
      try {
        const setting = await capabilityBuilderSettingsService.updateDraft({
          tenantId,
          settingId: id,
          name: body.name,
          description: body.description ?? null,
          config: body.config_json ?? capabilityBuilderSettingsService.emptyConfig(),
        })
        return reply.send({ setting })
      } catch (error) {
        return builderSettingError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/capabilities/builder-settings/:id/activate',
    {
      preHandler: [requireAuth, requireWorkspaceLabsAccess],
      schema: {
        tags: ['capabilities'],
        description: 'Activate one tenant-wide Capability Builder setting for future builds',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id ?? null
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = idParamsSchema.parse(request.params)
      try {
        const setting = await capabilityBuilderSettingsService.activate({
          tenantId,
          userId,
          settingId: id,
        })
        return reply.send({ setting })
      } catch (error) {
        return builderSettingError(reply, error)
      }
    }
  )

  fastify.get(
    '/api/capabilities/runs/:runId/summary',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['capabilities'],
        description: 'Return normalized Capability Engine run summary',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { runId } = runParamsSchema.parse(request.params)
      if (request.tenantRole === 'admin') {
        const run = await otherAgentRunDiagnostics(tenantId, runId, userId)
        if (run) {
          const { id, status, ...diagnostics } = run
          return reply.send({ summary: { run_id: id, run_status: status, ...diagnostics } })
        }
      }
      await capabilityEngineService.repairStaleBuildRun({ tenantId, runId })
      const summary = await capabilityEngineService.getRunSummary({ tenantId, runId, userId })
      if (!summary) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Capability run summary not found' },
        })
      }
      return reply.send({ summary })
    }
  )

  fastify.get(
    '/api/capabilities',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['capabilities'],
        description: 'List tenant capabilities',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const query = listQuerySchema.parse(request.query || {})
      const capabilities = await capabilityRegistryService.listCapabilities({
        tenantId,
        status: query.status,
        type: query.type,
        ownerScope: query.owner_scope,
        search: query.search,
        limit: query.limit,
      })
      return reply.send({ capabilities })
    }
  )

  fastify.get(
    '/api/capabilities/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['capabilities'],
        description: 'Get one capability with current version and summaries',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = idParamsSchema.parse(request.params)
      const detail = await capabilityRegistryService.getCapabilityDetail(tenantId, id)
      if (!detail) {
        return reply
          .status(404)
          .send({ error: { code: 'NOT_FOUND', message: 'Capability not found' } })
      }
      return reply.send(detail)
    }
  )

  fastify.get(
    '/api/capabilities/:id/versions',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = idParamsSchema.parse(request.params)
      const versions = await getDatabase()
        .selectFrom('capability_versions')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('capability_id', '=', id)
        .orderBy('version', 'desc')
        .execute()
      return reply.send({ versions })
    }
  )

  fastify.get(
    '/api/capabilities/:id/tests',
    // Test rows carry real-data test input and output, i.e. hydrated mailbox rows.
    { preHandler: [requireAuth, requireWorkspaceLabsAccess] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = idParamsSchema.parse(request.params)
      const tests = await getDatabase()
        .selectFrom('capability_tests')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('capability_id', '=', id)
        .orderBy('created_at', 'desc')
        .limit(100)
        .execute()
      return reply.send({ tests })
    }
  )

  fastify.get(
    '/api/capabilities/:capabilityId/tests/:testId/logs',
    {
      preHandler: [requireAuth, requireWorkspaceLabsAccess],
      schema: {
        tags: ['capabilities'],
        description: 'Return persisted isolated-process logs for a tenant-scoped capability test',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { capabilityId, testId } = testLogsParamsSchema.parse(request.params)
      const test = await getDatabase()
        .selectFrom('capability_tests')
        .select([
          'id',
          'tenant_id',
          'capability_id',
          'capability_version_id',
          'attempt_id',
          'test_type',
          'logs_ref',
          'created_at',
        ])
        .where('tenant_id', '=', tenantId)
        .where('capability_id', '=', capabilityId)
        .where('id', '=', testId)
        .executeTakeFirst()

      if (!test) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Capability test not found' },
        })
      }
      if (!test.logs_ref) {
        return reply.status(409).send({
          error: { code: 'TEST_LOGS_UNAVAILABLE', message: 'Capability test logs are unavailable' },
        })
      }

      const logs = await capabilitySandboxService.readSandboxLogs(test.logs_ref)
      if (!logs) {
        return reply.status(409).send({
          error: { code: 'TEST_LOGS_UNAVAILABLE', message: 'Capability test logs are unavailable' },
        })
      }

      return reply.send({
        logs: {
          test_id: test.id,
          capability_id: test.capability_id,
          capability_version_id: test.capability_version_id,
          attempt_id: test.attempt_id,
          test_type: test.test_type,
          created_at: logs.created_at || test.created_at,
          stdout: logs.stdout,
          stderr: logs.stderr,
          stdout_bytes: logs.stdout_bytes,
          stderr_bytes: logs.stderr_bytes,
          stdout_truncated: logs.stdout_truncated,
          stderr_truncated: logs.stderr_truncated,
          max_stream_bytes: logs.max_stream_bytes,
        },
      })
    }
  )

  fastify.get(
    '/api/capabilities/:id/evaluations',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = idParamsSchema.parse(request.params)
      const evaluations = await getDatabase()
        .selectFrom('capability_evaluations')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('capability_id', '=', id)
        .orderBy('created_at', 'desc')
        .limit(100)
        .execute()
      return reply.send({ evaluations })
    }
  )

  fastify.get(
    '/api/capabilities/:id/usages',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = idParamsSchema.parse(request.params)
      const usages = await getDatabase()
        .selectFrom('capability_usages')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('capability_id', '=', id)
        .orderBy('created_at', 'desc')
        .limit(100)
        .execute()
      return reply.send({ usages })
    }
  )

  // Execution runs generated code in the sandbox against real tenant data, so it takes the same
  // tenant-admin (or platform-admin) Labs gate as the builder settings, not bare authentication.
  fastify.post(
    '/api/capabilities/:id/executions',
    {
      preHandler: [requireAuth, requireWorkspaceLabsAccess],
      schema: {
        tags: ['capabilities'],
        description: 'Execute a promoted private read-only capability canary',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = idParamsSchema.parse(request.params)
      const body = executionBodySchema.parse(request.body || {})
      try {
        const execution = await capabilityExecutionService.executePrivateReadonly({
          tenantId,
          userId,
          capabilityId: id,
          capabilityVersionId: body.capability_version_id,
          inputPayload: body.input,
        })
        return reply.status(201).send(execution)
      } catch (error) {
        if (error instanceof CapabilityExecutionError) {
          return reply.status(error.statusCode).send({
            error: {
              code: error.code,
              message: error.message,
            },
          })
        }
        throw error
      }
    }
  )

  fastify.post(
    '/api/capabilities/:id/side-effects/preview',
    {
      preHandler: [requireAuth, requireWorkspaceLabsAccess],
      schema: {
        tags: ['capabilities'],
        description: 'Create a CoreEngine dry-run preview for a side-effecting capability',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = idParamsSchema.parse(request.params)
      const body = sideEffectPreviewBodySchema.parse(request.body || {})
      try {
        const result = await capabilitySideEffectService.createDryRunPreview({
          tenantId,
          userId,
          capabilityId: id,
          capabilityVersionId: body.capability_version_id,
          intent: body.intent,
          rollbackMetadata: body.rollback_metadata ?? null,
          verificationMetadata: body.verification_metadata ?? null,
          requireApproval: body.require_approval,
          hatId: body.hat_id ?? null,
        })
        const actionLogId = result.core_result.action_log_id
        let approval_choice_snapshot: {
          approval_revision_token: string
          approval_source_hash: string
        } | null = null
        if (typeof actionLogId === 'string') {
          const [approval] = await actionApprovalService.listApprovals({
            tenantId,
            userId,
            actionLogId,
            status: 'pending',
            limit: 1,
          })
          if (
            typeof approval?.approval_revision_token === 'string' &&
            typeof approval?.approval_source_hash === 'string'
          ) {
            approval_choice_snapshot = {
              approval_revision_token: approval.approval_revision_token,
              approval_source_hash: approval.approval_source_hash,
            }
          }
        }
        return reply.status(201).send({ ...result, approval_choice_snapshot })
      } catch (error) {
        if (error instanceof CapabilitySideEffectError) {
          return reply.status(error.statusCode).send({
            error: {
              code: error.code,
              message: error.message,
            },
          })
        }
        throw error
      }
    }
  )

  fastify.post(
    '/api/capabilities/:id/side-effects/shadow',
    {
      preHandler: [requireAuth, requireWorkspaceLabsAccess],
      schema: {
        tags: ['capabilities'],
        description: 'Record shadow-mode side-effect evidence for a capability',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = idParamsSchema.parse(request.params)
      const body = sideEffectShadowBodySchema.parse(request.body || {})
      try {
        const result = await capabilitySideEffectService.recordShadowExecution({
          tenantId,
          capabilityId: id,
          capabilityVersionId: body.capability_version_id,
          inputPayload: body.input,
          actualOutput: body.actual_output,
          passed: body.passed,
        })
        return reply.status(201).send(result)
      } catch (error) {
        if (error instanceof CapabilitySideEffectError) {
          return reply.status(error.statusCode).send({
            error: {
              code: error.code,
              message: error.message,
            },
          })
        }
        throw error
      }
    }
  )

  fastify.post(
    '/api/capabilities/:id/side-effects/verification',
    {
      preHandler: [requireAuth, requireWorkspaceLabsAccess],
      schema: {
        tags: ['capabilities'],
        description: 'Record verification or rollback evidence for a side-effecting capability',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = idParamsSchema.parse(request.params)
      const body = sideEffectVerificationBodySchema.parse(request.body || {})
      try {
        const result = await capabilitySideEffectService.recordVerification({
          tenantId,
          capabilityId: id,
          capabilityVersionId: body.capability_version_id,
          dryRunTestId: body.dry_run_test_id ?? null,
          verificationResult: body.verification_result,
          rollbackMetadata: body.rollback_metadata ?? null,
          passed: body.passed,
        })
        return reply.status(201).send(result)
      } catch (error) {
        if (error instanceof CapabilitySideEffectError) {
          return reply.status(error.statusCode).send({
            error: {
              code: error.code,
              message: error.message,
            },
          })
        }
        throw error
      }
    }
  )

  fastify.get(
    '/api/capabilities/:id/artifacts',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = idParamsSchema.parse(request.params)
      const artifacts = await getDatabase()
        .selectFrom('capability_artifacts')
        .select([
          'id',
          'tenant_id',
          'capability_id',
          'capability_version_id',
          'attempt_id',
          'artifact_type',
          'language',
          'runtime',
          'content_hash',
          'entrypoint',
          'dependencies',
          'input_schema',
          'output_schema',
          'permissions_requested',
          'static_analysis_result',
          'created_at',
        ])
        .where('tenant_id', '=', tenantId)
        .where('capability_id', '=', id)
        .orderBy('created_at', 'desc')
        .limit(100)
        .execute()
      return reply.send({ artifacts })
    }
  )

  fastify.get(
    '/api/capabilities/:capabilityId/artifacts/:artifactId/content',
    {
      preHandler: [requireAuth, requireWorkspaceLabsAccess],
      schema: {
        tags: ['capabilities'],
        description: 'Return source content for one tenant-scoped generated capability artifact',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { capabilityId, artifactId } = artifactContentParamsSchema.parse(request.params)
      const artifact = await getDatabase()
        .selectFrom('capability_artifacts')
        .select([
          'id',
          'tenant_id',
          'capability_id',
          'capability_version_id',
          'attempt_id',
          'artifact_type',
          'language',
          'runtime',
          'content_ref',
          'content_hash',
          'entrypoint',
          'dependencies',
          'input_schema',
          'output_schema',
          'permissions_requested',
          'static_analysis_result',
          'created_at',
        ])
        .where('tenant_id', '=', tenantId)
        .where('capability_id', '=', capabilityId)
        .where('id', '=', artifactId)
        .executeTakeFirst()

      if (!artifact) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Capability artifact not found' },
        })
      }

      // Bind the stored ref to this row before reading through it, independent of the ref parser.
      if (!(await artifactRefBoundToRow(getDatabase(), artifact))) {
        return reply.status(409).send({
          error: {
            code: 'ARTIFACT_REF_MISMATCH',
            message: 'Artifact reference does not belong to this capability version',
          },
        })
      }

      const content = await capabilityArtifactService.readArtifactContent(artifact.content_ref)
      if (content == null) {
        return reply.status(409).send({
          error: {
            code: 'ARTIFACT_CONTENT_UNAVAILABLE',
            message: 'Artifact source content is unavailable',
          },
        })
      }

      return reply.send({
        artifact: {
          id: artifact.id,
          tenant_id: artifact.tenant_id,
          capability_id: artifact.capability_id,
          capability_version_id: artifact.capability_version_id,
          attempt_id: artifact.attempt_id,
          artifact_type: artifact.artifact_type,
          language: artifact.language,
          runtime: artifact.runtime,
          content_hash: artifact.content_hash,
          entrypoint: artifact.entrypoint,
          dependencies: artifact.dependencies,
          input_schema: artifact.input_schema,
          output_schema: artifact.output_schema,
          permissions_requested: artifact.permissions_requested,
          static_analysis_result: artifact.static_analysis_result,
          created_at: artifact.created_at,
          content,
        },
      })
    }
  )

  fastify.post(
    '/api/capabilities/procedure-skills/thread-summary-reply-draft/provision',
    {
      preHandler: [requireAuth, requireWorkspaceLabsAccess, requireWorkspaceAiRuntimeManage],
      schema: {
        tags: ['capabilities'],
        description:
          'Repair the exact approved v1 owner procedure skill content from its registry definition',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })

      const tenantRole = request.tenantRole ?? request.user?.tenant_role
      if (tenantRole !== 'admin') {
        return reply.status(403).send({
          error: { code: 'TENANT_ADMIN_REQUIRED', message: 'Owner tenant administrator required.' },
        })
      }
      if (tenantId !== PROCEDURE_SKILL_SEED_OWNER_TENANT_ID) {
        return reply.status(403).send({
          error: {
            code: 'OWNER_TENANT_REQUIRED',
            message: 'This procedure is provisioned only for the owner tenant.',
          },
        })
      }

      const parsed = procedureSkillProvisionBodySchema.safeParse(
        request.body === undefined ? {} : request.body
      )
      if (!parsed.success) {
        return reply.status(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Only an empty body is accepted; skill content and identity are server-owned.',
          },
        })
      }

      const definition = THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE
      let skill: Awaited<
        ReturnType<typeof capabilityEngineService.procedureSkills.provisionProcedureSkill>
      >
      try {
        skill = await capabilityEngineService.procedureSkills.provisionProcedureSkill({
          tenantId,
          definition,
          expectedIdentity: {
            version: THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE_VERSION,
            contentHash: procedureSkillContentHash(definition.instructions),
          },
        })
      } catch (error) {
        if (error instanceof CapabilityProcedureSkillError) {
          return reply.status(409).send({
            error: { code: error.code, message: error.message },
          })
        }
        throw error
      }

      const userAgent = request.headers['user-agent']
      await getDatabase()
        .transaction()
        .execute((trx) =>
          auditLogService.logMutation(
            trx,
            resolveMutationContext(tenantId, {
              traceId: request.id,
              actorType: 'user',
              actorId: userId,
              source: 'api:capability-procedure-skill-provision',
              ip: request.ip,
              userAgent: typeof userAgent === 'string' ? userAgent : null,
            }),
            {
              action: 'update',
              entityType: 'capability_procedure_skill_content',
              entityId: `${skill.skill_id}:v${skill.version}`,
              parentEntityType: 'capability',
              parentEntityId: skill.skill_id,
              revisions: [
                {
                  tableName: 'capability_procedure_skill_content',
                  recordPk: `${skill.skill_id}:v${skill.version}`,
                  op: 'U',
                  before: {
                    content_state: skill.content_repaired
                      ? 'missing_or_hash_mismatched'
                      : 'already_verified',
                  },
                  after: {
                    content_state: 'verified',
                    version: skill.version,
                    content_hash: skill.content_hash,
                  },
                },
              ],
            }
          )
        )

      return reply.send({
        skill: {
          skill_id: skill.skill_id,
          slug: skill.slug,
          version: skill.version,
          content_hash: skill.content_hash,
        },
        content_available: true,
        content_repaired: skill.content_repaired ?? false,
      })
    }
  )

  fastify.get(
    '/api/capabilities/:id/promotions',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = idParamsSchema.parse(request.params)
      const promotions = await getDatabase()
        .selectFrom('capability_promotions')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('capability_id', '=', id)
        .orderBy('created_at', 'desc')
        .limit(100)
        .execute()
      return reply.send({ promotions })
    }
  )

  fastify.post(
    '/api/capabilities/chat-procedure-selection',
    {
      preHandler: [requireAuth, requireWorkspaceLabsAccess],
      schema: {
        tags: ['capabilities'],
        description: 'Provision an immutable tenant Chat procedure selection candidate',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })

      const parsed = chatProcedureSelectionProvisionBodySchema.safeParse(request.body || {})
      if (!parsed.success) {
        return reply.status(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'A bounded list of unique exact procedure skill refs is required.',
          },
        })
      }

      const selection = await capabilityPromotionService.provisionChatProcedureSelection({
        tenantId,
        skillRefs: parsed.data.skills,
        createdByPrincipalType: 'human',
        createdByPrincipalId: userId,
      })
      return reply.status(selection.action === 'created' ? 201 : 200).send({ selection })
    }
  )

  fastify.post(
    '/api/capabilities/chat-procedure-selection/deactivate',
    {
      preHandler: [requireAuth, requireWorkspaceLabsAccess],
      schema: {
        tags: ['capabilities'],
        description: 'Deactivate the tenant Chat procedure selection through an audited promotion',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })

      const parsed = chatProcedureSelectionDeactivationBodySchema.safeParse(request.body || {})
      if (!parsed.success) {
        return reply.status(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Only a non-empty deactivation reason may be supplied.',
          },
        })
      }

      const promotion = await capabilityPromotionService.deactivateActiveChatProcedureSelection({
        tenantId,
        reason: parsed.data.reason,
        approvedByPrincipalType: 'human',
        approvedByPrincipalId: userId,
      })
      return reply.send({ deactivated: promotion !== null, promotion })
    }
  )

  fastify.post(
    '/api/capabilities/:id/promotions',
    {
      preHandler: [requireAuth, requireWorkspaceLabsAccess],
      schema: {
        tags: ['capabilities'],
        description: 'Request/apply a capability promotion',
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = idParamsSchema.parse(request.params)
      const body = promotionBodySchema.parse(request.body || {})
      const promotion = await capabilityPromotionService.requestPromotion({
        tenantId,
        capabilityId: id,
        capabilityVersionId: body.capability_version_id,
        toLevel: body.to_level,
        reason: body.reason,
        evidence: body.evidence,
        approvedByPrincipalType: 'human',
        approvedByPrincipalId: userId,
      })
      return reply.status(201).send({ promotion })
    }
  )
}
