import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { isPlatformAdmin, requireAuth, requirePlatformOperator } from '../middleware/auth'
import { requirePlatformDiagnostics } from '../middleware/settingsCapabilities'
import { processOverviewSnapshotService } from '../services/ProcessOverviewSnapshot'
import {
  activeWorkProjectionService,
  decodeActiveWorkCursor,
  decodeCompletedWorkCursor,
} from '../services/ActiveWorkProjectionService'
import { processRecoveryDryRunService } from '../services/ProcessRecoveryDryRunService'
import {
  listRecoveryAuditEntries,
  recordAllTenantRecoveryCall,
  type RecoveryAuditOutcome,
} from '../services/ProcessRecoveryAuditService'
import { getDatabase } from '../config/database'
import { MemoryFirewallService } from '../services/memory/MemoryFirewallService'
import {
  MAX_ASSET_STALE_RUNNING_MINUTES,
  MAX_RECOVERY_LIMIT,
  MIN_ASSET_STALE_RUNNING_MINUTES,
  assetObjectRecoveryService,
} from '../services/AssetObjectRecoveryService'
import {
  isProcessClassification,
  isProcessStatus,
  type ProcessClassification,
  type ProcessStatus,
} from '../processes/processStatusVocabulary'

function booleanQuery(defaultValue = false) {
  return z
    .preprocess(
      (value) => {
        if (value == null || value === '') return defaultValue ? 'true' : 'false'
        return String(value).toLowerCase()
      },
      z.enum(['true', 'false']).transform((value) => value === 'true')
    )
    .optional()
    .default(defaultValue)
}

const ProcessOverviewQuerySchema = z.object({
  tenant_id: z.string().uuid().optional(),
  family: z.string().min(1).max(120).optional(),
  classification: z
    .string()
    .optional()
    .refine((value) => value == null || isProcessClassification(value), {
      message: 'Invalid process classification',
    })
    .transform((value) => value as ProcessClassification | undefined),
  status: z
    .string()
    .optional()
    .refine((value) => value == null || isProcessStatus(value), {
      message: 'Invalid process status',
    })
    .transform((value) => value as ProcessStatus | undefined),
  include_legacy: booleanQuery(false),
  include_test_tenants: booleanQuery(false),
})

const ActiveWorkQuerySchema = z
  .object({
    view: z.enum(['active', 'completed']).default('active'),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    cursor: z.string().min(1).max(2048).optional(),
  })
  .strict()

const EmailRecoveryLaneSchema = z.enum([
  'email.spam_scan',
  'email.gate',
  'email.enrich',
  'feed.materialize',
])

const InspectStaleActiveJobDryRunSchema = z.object({
  queue_name: z.string().min(1).max(160),
  job_id: z.string().min(1).max(160).optional(),
})

const InspectStaleEmailLaneDryRunSchema = z.object({
  lane_id: EmailRecoveryLaneSchema,
  tenant_id: z.string().uuid().optional(),
  limit: z.number().int().min(1).max(50).optional(),
})

const RecoverStaleEmailProcessingLeasesSchema = z.object({
  lane_id: EmailRecoveryLaneSchema,
  tenant_id: z.string().uuid().optional(),
  allow_all_tenants: booleanQuery(false),
  limit: z.number().int().min(1).max(100).optional(),
  stale_after_minutes: z
    .number()
    .int()
    .min(1)
    .max(24 * 60)
    .optional(),
  force: booleanQuery(false),
  confirmation: z.string().trim().min(1).max(160).optional(),
})

const RecoverStaleAssetProcessingJobsSchema = z.object({
  tenant_id: z.string().uuid().optional(),
  allow_all_tenants: booleanQuery(false),
  limit: z.number().int().min(1).max(MAX_RECOVERY_LIMIT).optional(),
  stale_running_minutes: z
    .number()
    .int()
    .min(MIN_ASSET_STALE_RUNNING_MINUTES)
    .max(MAX_ASSET_STALE_RUNNING_MINUTES)
    .optional(),
  force: booleanQuery(false),
  confirmation: z.string().trim().min(1).max(160).optional(),
})

const RecoverExpiredObjectEnrichmentJobsSchema = z.object({
  tenant_id: z.string().uuid().optional(),
  allow_all_tenants: booleanQuery(false),
  limit: z.number().int().min(1).max(MAX_RECOVERY_LIMIT).optional(),
  force: booleanQuery(false),
  confirmation: z.string().trim().min(1).max(160).optional(),
})

const ReleaseExpiredLeaseDryRunSchema = z.object({
  lane_id: z.string().min(1).max(120),
  tenant_id: z.string().uuid().optional(),
  object_id: z.string().uuid(),
})

const RetryFailedDownstreamDryRunSchema = z.object({
  lane_id: z.string().min(1).max(120),
  tenant_id: z.string().uuid().optional(),
  object_id: z.string().uuid().optional(),
})

const RecoveryAuditQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
})

const ALL_TENANT_STALE_EMAIL_CONFIRMATION = 'RECOVER_STALE_EMAIL_PROCESSING_LEASES_ALL_TENANTS'
const ALL_TENANT_STALE_ASSET_CONFIRMATION =
  'RECOVER_STALE_NON_TEXT_ASSET_PROCESSING_JOBS_ALL_TENANTS'
const ALL_TENANT_EXPIRED_OBJECT_CONFIRMATION = 'RECOVER_EXPIRED_OBJECT_ENRICHMENT_JOBS_ALL_TENANTS'

function recoveryTenantId(input: {
  tenant_id?: string
  allow_all_tenants: boolean
}): string | null {
  return input.allow_all_tenants ? null : (input.tenant_id ?? null)
}

function applyGuardWarning(
  input: { force: boolean; allow_all_tenants: boolean; confirmation?: string },
  allTenantConfirmation: string
): string | null {
  if (!input.force) {
    return 'Apply requires force=true; returned dry-run evidence instead.'
  }
  if (input.allow_all_tenants && input.confirmation !== allTenantConfirmation) {
    return `All-tenant apply requires confirmation="${allTenantConfirmation}"; returned dry-run evidence instead.`
  }
  return null
}

interface AllTenantAuditScope {
  request: FastifyRequest
  /** Parsed route input; nothing is audited unless `allow_all_tenants` is true. */
  input: { allow_all_tenants: boolean; force: boolean; confirmation?: string }
  confirmation: string
  /** `dry_run` for dry-run routes, `apply` for apply routes (they may fall back to a dry run). */
  kind: 'dry_run' | 'apply'
}

/**
 * 24.5: one audit row per all-tenant recovery call, dry run included. The recovery answer itself is
 * never altered by the audit (the force/confirmation guard stays exactly where it is); if the row
 * cannot be written the call still answers as before, with an extra warning.
 */
async function withAllTenantAudit<T extends { warnings?: string[] }>(
  scope: AllTenantAuditScope,
  guardBlocked: boolean,
  run: () => Promise<T>
): Promise<T> {
  if (!scope.input.allow_all_tenants) return run()
  const route = scope.request.routeOptions?.url ?? scope.request.url.split('?')[0] ?? ''
  const { confirmation: _confirmation, ...params } = scope.input as Record<string, unknown>
  const base = {
    request: scope.request,
    route,
    params,
    force: scope.kind === 'apply' && scope.input.force,
    confirmationMatched: scope.input.confirmation === scope.confirmation,
  }
  let result: T
  try {
    result = await run()
  } catch (error) {
    await recordAllTenantRecoveryCall({
      ...base,
      dryRun: scope.kind === 'dry_run' || guardBlocked,
      outcome: 'error',
      result: null,
      errorCode: error instanceof Error ? error.name : 'unknown',
    })
    throw error
  }
  const outcome: RecoveryAuditOutcome = guardBlocked ? 'guard_blocked_dry_run' : 'success'
  const written = await recordAllTenantRecoveryCall({
    ...base,
    dryRun: scope.kind === 'dry_run' || guardBlocked,
    outcome,
    result,
  })
  if (!written && Array.isArray(result.warnings)) {
    result.warnings.push('Audit row for this all-tenant recovery call could not be written.')
  }
  return result
}

function withGuardWarning<T extends { warnings: string[]; approval_required?: boolean }>(
  result: T,
  warning: string
): T & { approval_required: true } {
  return {
    ...result,
    approval_required: true,
    warnings: [...result.warnings, warning],
  }
}

export async function processRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/processes/active-work',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = ActiveWorkQuerySchema.safeParse(request.query ?? {})
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid active-work query' })
      }

      const tenantId = request.tenantId ?? request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const context = {
        tenantId,
        userId,
        tenantRole: request.tenantRole ?? request.user?.tenant_role ?? null,
        isPlatformAdmin: isPlatformAdmin(request.user),
        limit: parsed.data.limit,
      }
      reply.header('Cache-Control', 'private, no-store')
      if (parsed.data.view === 'completed') {
        const cursor = parsed.data.cursor ? decodeCompletedWorkCursor(parsed.data.cursor) : null
        if (parsed.data.cursor && !cursor)
          return reply.status(400).send({ error: 'Invalid completed-work cursor' })
        return reply.send(
          await activeWorkProjectionService.getCompletedPage({ ...context, cursor })
        )
      }
      const cursor = parsed.data.cursor ? decodeActiveWorkCursor(parsed.data.cursor) : null
      if (parsed.data.cursor && !cursor)
        return reply.status(400).send({ error: 'Invalid active-work cursor' })
      return reply.send(await activeWorkProjectionService.getPage({ ...context, cursor }))
    }
  )

  fastify.get(
    '/api/processes/overview',
    {
      preHandler: [requireAuth, requirePlatformDiagnostics],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = ProcessOverviewQuerySchema.safeParse(request.query ?? {})
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid process overview query',
          details: parsed.error.issues,
        })
      }

      const user = request.user
      const authenticatedTenantId = request.tenantId || user?.tenant_id || null
      if (!user || !authenticatedTenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }

      const platformAdmin = isPlatformAdmin(user)
      const query = parsed.data

      if (query.tenant_id && query.tenant_id !== authenticatedTenantId && !platformAdmin) {
        return reply.status(403).send({ error: 'Forbidden - tenant scope is not allowed' })
      }

      if (query.include_test_tenants && !platformAdmin) {
        return reply.status(403).send({ error: 'Forbidden - platform admin required' })
      }

      const tenantId = platformAdmin
        ? (query.tenant_id ?? null)
        : (query.tenant_id ?? authenticatedTenantId)

      const overview = await processOverviewSnapshotService.getOverview({
        tenantId,
        isPlatformAdmin: platformAdmin,
        includeLegacy: query.include_legacy,
        includeTestTenants: platformAdmin ? query.include_test_tenants : false,
        family: query.family,
        classification: query.classification,
        status: query.status,
      })

      if (!overview) {
        return reply.status(503).send({
          error: { code: 'PROCESS_OVERVIEW_NOT_READY', message: 'The saved process overview is not available yet.' },
        })
      }
      return reply.send(overview)
    }
  )

  fastify.post(
    '/api/processes/recovery/inspect-stale-active-job/dry-run',
    {
      preHandler: [requireAuth, requirePlatformOperator],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = InspectStaleActiveJobDryRunSchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid stale active job dry-run request',
          details: parsed.error.issues,
        })
      }

      const result = await processRecoveryDryRunService.inspectStaleActiveJob({
        queueName: parsed.data.queue_name,
        jobId: parsed.data.job_id,
      })
      return reply.send(result)
    }
  )

  fastify.post(
    '/api/processes/recovery/release-expired-lease/dry-run',
    {
      preHandler: [requireAuth, requirePlatformOperator],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = ReleaseExpiredLeaseDryRunSchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid expired lease dry-run request',
          details: parsed.error.issues,
        })
      }

      const result = await processRecoveryDryRunService.releaseExpiredLease({
        laneId: parsed.data.lane_id,
        tenantId: parsed.data.tenant_id ?? null,
        objectId: parsed.data.object_id,
      })
      return reply.send(result)
    }
  )

  fastify.post(
    '/api/processes/recovery/inspect-stale-email-lane/dry-run',
    {
      preHandler: [requireAuth, requirePlatformOperator],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = InspectStaleEmailLaneDryRunSchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid stale email lane dry-run request',
          details: parsed.error.issues,
        })
      }

      const result = await processRecoveryDryRunService.inspectStaleEmailLane({
        laneId: parsed.data.lane_id,
        tenantId: parsed.data.tenant_id ?? null,
        limit: parsed.data.limit,
      })
      return reply.send(result)
    }
  )

  fastify.post(
    '/api/processes/recovery/stale-email-processing-leases/dry-run',
    {
      preHandler: [requireAuth, requirePlatformOperator],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = RecoverStaleEmailProcessingLeasesSchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid stale email processing lease recovery dry-run request',
          details: parsed.error.issues,
        })
      }

      const tenantId = recoveryTenantId(parsed.data)
      const result = await withAllTenantAudit(
        {
          request,
          input: parsed.data,
          confirmation: ALL_TENANT_STALE_EMAIL_CONFIRMATION,
          kind: 'dry_run',
        },
        false,
        () =>
          processRecoveryDryRunService.recoverStaleEmailProcessingLeases({
            laneId: parsed.data.lane_id,
            tenantId,
            allowAllTenants: parsed.data.allow_all_tenants,
            limit: parsed.data.limit,
            staleAfterMinutes: parsed.data.stale_after_minutes,
            dryRun: true,
            force: false,
          })
      )
      return reply.send(result)
    }
  )

  fastify.post(
    '/api/processes/recovery/stale-email-processing-leases/apply',
    {
      preHandler: [requireAuth, requirePlatformOperator],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = RecoverStaleEmailProcessingLeasesSchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid stale email processing lease recovery apply request',
          details: parsed.error.issues,
        })
      }

      const tenantId = recoveryTenantId(parsed.data)
      const guardWarning = applyGuardWarning(parsed.data, ALL_TENANT_STALE_EMAIL_CONFIRMATION)
      const auditScope: AllTenantAuditScope = {
        request,
        input: parsed.data,
        confirmation: ALL_TENANT_STALE_EMAIL_CONFIRMATION,
        kind: 'apply',
      }
      if (guardWarning) {
        const dryRun = await withAllTenantAudit(auditScope, true, () =>
          processRecoveryDryRunService.recoverStaleEmailProcessingLeases({
            laneId: parsed.data.lane_id,
            tenantId,
            allowAllTenants: parsed.data.allow_all_tenants,
            limit: parsed.data.limit,
            staleAfterMinutes: parsed.data.stale_after_minutes,
            dryRun: true,
            force: false,
          })
        )
        return reply.send(withGuardWarning(dryRun, guardWarning))
      }

      const result = await withAllTenantAudit(auditScope, false, () =>
        processRecoveryDryRunService.recoverStaleEmailProcessingLeases({
          laneId: parsed.data.lane_id,
          tenantId,
          allowAllTenants: parsed.data.allow_all_tenants,
          limit: parsed.data.limit,
          staleAfterMinutes: parsed.data.stale_after_minutes,
          dryRun: false,
          force: true,
        })
      )
      return reply.send(result)
    }
  )

  fastify.post(
    '/api/processes/recovery/stale-non-text-asset-processing-jobs/dry-run',
    {
      preHandler: [requireAuth, requirePlatformOperator],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = RecoverStaleAssetProcessingJobsSchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid stale non-text asset processing recovery dry-run request',
          details: parsed.error.issues,
        })
      }

      const result = await withAllTenantAudit(
        {
          request,
          input: parsed.data,
          confirmation: ALL_TENANT_STALE_ASSET_CONFIRMATION,
          kind: 'dry_run',
        },
        false,
        () =>
          assetObjectRecoveryService.dryRunStaleAssetProcessingJobs({
            tenantId: recoveryTenantId(parsed.data),
            allowAllTenants: parsed.data.allow_all_tenants,
            limit: parsed.data.limit,
            staleRunningMinutes: parsed.data.stale_running_minutes,
          })
      )
      return reply.send(result)
    }
  )

  fastify.post(
    '/api/processes/recovery/stale-non-text-asset-processing-jobs/apply',
    {
      preHandler: [requireAuth, requirePlatformOperator],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = RecoverStaleAssetProcessingJobsSchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid stale non-text asset processing recovery apply request',
          details: parsed.error.issues,
        })
      }

      const serviceInput = {
        tenantId: recoveryTenantId(parsed.data),
        allowAllTenants: parsed.data.allow_all_tenants,
        limit: parsed.data.limit,
        staleRunningMinutes: parsed.data.stale_running_minutes,
      }
      const guardWarning = applyGuardWarning(parsed.data, ALL_TENANT_STALE_ASSET_CONFIRMATION)
      const auditScope: AllTenantAuditScope = {
        request,
        input: parsed.data,
        confirmation: ALL_TENANT_STALE_ASSET_CONFIRMATION,
        kind: 'apply',
      }
      if (guardWarning) {
        const dryRun = await withAllTenantAudit(auditScope, true, () =>
          assetObjectRecoveryService.dryRunStaleAssetProcessingJobs(serviceInput)
        )
        return reply.send(withGuardWarning(dryRun, guardWarning))
      }

      const result = await withAllTenantAudit(auditScope, false, () =>
        assetObjectRecoveryService.applyStaleAssetProcessingJobs({
          ...serviceInput,
          force: true,
        })
      )
      return reply.send(result)
    }
  )

  fastify.post(
    '/api/processes/recovery/expired-object-enrichment-jobs/dry-run',
    {
      preHandler: [requireAuth, requirePlatformOperator],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = RecoverExpiredObjectEnrichmentJobsSchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid expired object enrichment recovery dry-run request',
          details: parsed.error.issues,
        })
      }

      const result = await withAllTenantAudit(
        {
          request,
          input: parsed.data,
          confirmation: ALL_TENANT_EXPIRED_OBJECT_CONFIRMATION,
          kind: 'dry_run',
        },
        false,
        () =>
          assetObjectRecoveryService.dryRunExpiredObjectEnrichmentJobs({
            tenantId: recoveryTenantId(parsed.data),
            allowAllTenants: parsed.data.allow_all_tenants,
            limit: parsed.data.limit,
          })
      )
      return reply.send(result)
    }
  )

  fastify.post(
    '/api/processes/recovery/expired-object-enrichment-jobs/apply',
    {
      preHandler: [requireAuth, requirePlatformOperator],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = RecoverExpiredObjectEnrichmentJobsSchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid expired object enrichment recovery apply request',
          details: parsed.error.issues,
        })
      }

      const serviceInput = {
        tenantId: recoveryTenantId(parsed.data),
        allowAllTenants: parsed.data.allow_all_tenants,
        limit: parsed.data.limit,
      }
      const guardWarning = applyGuardWarning(parsed.data, ALL_TENANT_EXPIRED_OBJECT_CONFIRMATION)
      const auditScope: AllTenantAuditScope = {
        request,
        input: parsed.data,
        confirmation: ALL_TENANT_EXPIRED_OBJECT_CONFIRMATION,
        kind: 'apply',
      }
      if (guardWarning) {
        const dryRun = await withAllTenantAudit(auditScope, true, () =>
          assetObjectRecoveryService.dryRunExpiredObjectEnrichmentJobs(serviceInput)
        )
        return reply.send(withGuardWarning(dryRun, guardWarning))
      }

      const result = await withAllTenantAudit(auditScope, false, () =>
        assetObjectRecoveryService.applyExpiredObjectEnrichmentJobs({
          ...serviceInput,
          force: true,
        })
      )
      return reply.send(result)
    }
  )

  // 24.5: the "Verlauf" read of the all-tenant recovery audit rows (platform operators only).
  fastify.get(
    '/api/processes/recovery/audit',
    { preHandler: [requireAuth, requirePlatformOperator] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = RecoveryAuditQuerySchema.safeParse(request.query ?? {})
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid recovery audit request',
          details: parsed.error.issues,
        })
      }
      const entries = await listRecoveryAuditEntries(parsed.data.limit)
      return reply.send({ generated_at: new Date().toISOString(), entries })
    }
  )

  fastify.post(
    '/api/processes/recovery/memory-firewall/retry-failed',
    { preHandler: [requireAuth, requirePlatformOperator] },
    async (request, reply) => {
      const parsed = z
        .object({
          job_ids: z
            .array(z.string().uuid())
            .min(1)
            .max(500)
            .refine((ids) => new Set(ids).size === ids.length, 'Duplicate job IDs'),
        })
        .strict()
        .safeParse(request.body)
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ error: 'Invalid Memory Firewall retry request', details: parsed.error.issues })
      }
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Tenant scope missing' })
      return reply.send(
        await new MemoryFirewallService(getDatabase()).retryFailedRelationJobs({
          tenantId,
          jobIds: parsed.data.job_ids,
        })
      )
    }
  )

  fastify.post(
    '/api/processes/recovery/retry-failed/downstream/dry-run',
    {
      preHandler: [requireAuth, requirePlatformOperator],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = RetryFailedDownstreamDryRunSchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid failed downstream retry dry-run request',
          details: parsed.error.issues,
        })
      }

      const result = await processRecoveryDryRunService.retryFailedDownstreamJob({
        laneId: parsed.data.lane_id,
        tenantId: parsed.data.tenant_id ?? null,
        objectId: parsed.data.object_id ?? null,
      })
      return reply.send(result)
    }
  )
}
