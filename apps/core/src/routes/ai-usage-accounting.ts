import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  preHandlerHookHandler,
} from 'fastify'
import type { AIUsageAccountingService } from '../ai-runtime/usage/accounting/AIUsageAccountingService'
import {
  aiUsageTokenCountsService,
  type AIUsageTokenCountsService,
} from '../ai-runtime/usage/accounting/AIUsageTokenCountsService'
import {
  AIUsageAccountingContractError,
  parseAIUsageAccountingQuery,
  type AIUsageAccountingQuery,
  type AIUsageAccountingScope,
} from '../ai-runtime/usage/accounting/contracts'
import {
  aiUsageAccountingExportFilename,
  renderAIUsageAccountingCsv,
} from '../ai-runtime/usage/accounting/export'
import {
  AIBudgetPolicyEditError,
  aiBudgetPolicyEditService,
  type AIBudgetPolicyEditInput,
  type AIBudgetPolicyEditService,
} from '../ai-runtime/usage/budget/AIBudgetPolicyEditService'
import { requirePlatformAdmin, requireTenantAdmin } from '../middleware/auth'
import { readerSignal } from '../middleware/request-context'
import { isAICostBudgetKey } from '../ai-runtime/usage/budget/types'

const capturedPlatformTargets = new WeakMap<FastifyRequest, { present: boolean; value: unknown }>()

export interface AIUsageAccountingRouteOptions {
  service: Pick<AIUsageAccountingService, 'getReport'>
  /** Owner edit of the tenant AI cost budget; defaults to the database-backed service. */
  budgetPolicy?: Pick<AIBudgetPolicyEditService, 'read' | 'supersede'>
  /** Token counts per model and period; defaults to the database-backed service. */
  tokenCounts?: Pick<AIUsageTokenCountsService, 'read'>
  guards: {
    tenantRead: preHandlerHookHandler
    platformRead: preHandlerHookHandler
  }
}

function setPrivateAccountingHeaders(reply: FastifyReply, csv = false): void {
  reply.header('cache-control', 'private, no-store')
  if (csv) reply.header('x-content-type-options', 'nosniff')
}

async function capturePlatformTarget(request: FastifyRequest): Promise<void> {
  const raw = request.query
  const query =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  capturedPlatformTargets.set(request, {
    present: Boolean(query && Object.prototype.hasOwnProperty.call(query, 'tenant_id')),
    value: query?.tenant_id,
  })
}

function rawQuery(request: FastifyRequest, scope: AIUsageAccountingScope): unknown {
  if (scope !== 'platform') return request.query
  const captured = capturedPlatformTargets.get(request)
  const current =
    request.query && typeof request.query === 'object' && !Array.isArray(request.query)
      ? { ...(request.query as Record<string, unknown>) }
      : {}
  if (captured?.present) current.tenant_id = captured.value
  else delete current.tenant_id
  return current
}

function targetHeader(query: AIUsageAccountingQuery): string {
  if (query.scope === 'platform' && query.tenantId === null) return 'platform:all'
  return `tenant:${query.tenantId}`
}

function reportMatchesQuery(
  accountingReport: Awaited<ReturnType<AIUsageAccountingRouteOptions['service']['getReport']>>,
  query: AIUsageAccountingQuery
): boolean {
  return (
    accountingReport.scope === query.scope &&
    accountingReport.query.tenant_id === query.tenantId &&
    accountingReport.query.from === query.from.toISOString() &&
    accountingReport.query.to === query.to.toISOString() &&
    accountingReport.query.bucket === query.bucket &&
    accountingReport.query.provider === query.provider &&
    accountingReport.query.model === query.model &&
    accountingReport.query.workload === query.workload &&
    accountingReport.query.currency === query.currency &&
    accountingReport.query.timezone === 'UTC' &&
    reportRowsMatchTarget(accountingReport, query)
  )
}

function reportRowsMatchTarget(
  accountingReport: Awaited<ReturnType<AIUsageAccountingRouteOptions['service']['getReport']>>,
  query: AIUsageAccountingQuery
): boolean {
  if (query.scope === 'platform' && query.tenantId === null) {
    return (
      accountingReport.groups.every((group) => group.tenant_id === null) &&
      accountingReport.budget_observation.statuses.length === 0 &&
      accountingReport.reservation_observation.statuses.every(
        (reservation) => reservation.tenant_id === null
      ) &&
      accountingReport.unmatched_records.every((record) => record.tenant_id === null) &&
      accountingReport.platform_policy.pricing_versions.every(
        (price) => price.scope === 'platform' && price.tenant_id === null
      )
    )
  }

  const tenantId = query.tenantId
  if (!tenantId) return false
  return (
    accountingReport.groups.every((group) => group.tenant_id === tenantId) &&
    accountingReport.budget_observation.statuses.every((budget) => budget.tenant_id === tenantId) &&
    accountingReport.reservation_observation.statuses.every(
      (reservation) => reservation.tenant_id === tenantId
    ) &&
    accountingReport.unmatched_records.every((record) => record.tenant_id === tenantId) &&
    accountingReport.platform_policy.pricing_versions.every(
      (price) => price.tenant_id === null || price.tenant_id === tenantId
    )
  )
}

function sendTargetMismatch(reply: FastifyReply) {
  return reply.status(502).send({
    error: 'AI usage accounting target verification failed',
    code: 'AI_USAGE_TARGET_MISMATCH',
  })
}

function parseQuery(
  request: FastifyRequest,
  reply: FastifyReply,
  scope: AIUsageAccountingScope
): AIUsageAccountingQuery | null {
  try {
    return parseAIUsageAccountingQuery({
      raw: rawQuery(request, scope),
      scope,
      authenticatedTenantId: request.tenantId ?? request.user?.tenant_id ?? null,
    })
  } catch (error) {
    if (error instanceof AIUsageAccountingContractError) {
      reply.status(400).send({ error: error.message, code: error.code })
      return null
    }
    throw error
  }
}

async function report(
  request: FastifyRequest,
  reply: FastifyReply,
  scope: AIUsageAccountingScope,
  service: AIUsageAccountingRouteOptions['service']
) {
  setPrivateAccountingHeaders(reply)
  const query = parseQuery(request, reply, scope)
  if (!query) return
  try {
    const accountingReport = await service.getReport(query, readerSignal(request, reply))
    if (!reportMatchesQuery(accountingReport, query)) return sendTargetMismatch(reply)
    return reply.header('x-sara-ai-usage-target', targetHeader(query)).send(accountingReport)
  } catch (error) {
    if (reply.raw.destroyed) return reply
    request.log.error({ error, scope }, 'AI usage accounting query failed')
    return reply.status(500).send({
      error: 'AI usage accounting query failed',
      code: 'AI_USAGE_ACCOUNTING_FAILED',
    })
  }
}

async function exportReport(
  request: FastifyRequest,
  reply: FastifyReply,
  scope: AIUsageAccountingScope,
  service: AIUsageAccountingRouteOptions['service']
) {
  setPrivateAccountingHeaders(reply, true)
  const query = parseQuery(request, reply, scope)
  if (!query) return
  try {
    const accountingReport = await service.getReport(query, readerSignal(request, reply))
    if (!reportMatchesQuery(accountingReport, query)) return sendTargetMismatch(reply)
    return reply
      .type('text/csv; charset=utf-8')
      .header(
        'content-disposition',
        `attachment; filename="${aiUsageAccountingExportFilename(accountingReport)}"`
      )
      .header('x-sara-ai-usage-target', targetHeader(query))
      .send(renderAIUsageAccountingCsv(accountingReport))
  } catch (error) {
    if (reply.raw.destroyed) return reply
    request.log.error({ error, scope }, 'AI usage accounting export failed')
    return reply.status(500).send({
      error: 'AI usage accounting export failed',
      code: 'AI_USAGE_ACCOUNTING_EXPORT_FAILED',
    })
  }
}

const BUDGET_EDIT_FIELDS = new Set(['budget_key', 'period', 'limit_usd', 'warning_threshold_bps', 'mode'])

/**
 * Shape only. Ranges are decided by the database function, which names the allowed range in its
 * error; nothing here rounds, clamps or defaults a value the owner typed.
 */
function parseBudgetEdit(
  body: unknown
): { ok: true; value: AIBudgetPolicyEditInput } | { ok: false; error: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, error: 'The budget change must be a JSON object.' }
  }
  const record = body as Record<string, unknown>
  if (record.budget_key !== undefined &&
      (typeof record.budget_key !== 'string' || !isAICostBudgetKey(record.budget_key))) {
    return { ok: false, error: 'Unknown AI budget.' }
  }
  const unknownField = Object.keys(record).find((key) => !BUDGET_EDIT_FIELDS.has(key))
  if (unknownField) return { ok: false, error: `Unknown field: ${unknownField.slice(0, 60)}` }
  if (record.period !== 'day' && record.period !== 'month') {
    return { ok: false, error: 'period must be day or month.' }
  }
  if (
    typeof record.limit_usd !== 'string' ||
    !/^\d{1,16}(?:\.\d{1,12})?$/u.test(record.limit_usd)
  ) {
    return { ok: false, error: 'limit_usd must be a plain decimal USD amount such as 5 or 7.50.' }
  }
  if (
    typeof record.warning_threshold_bps !== 'number' ||
    !Number.isSafeInteger(record.warning_threshold_bps)
  ) {
    return { ok: false, error: 'warning_threshold_bps must be a whole number of basis points.' }
  }
  if (record.mode !== 'observe' && record.mode !== 'warn' && record.mode !== 'enforce') {
    return { ok: false, error: 'mode must be observe, warn or enforce.' }
  }
  return {
    ok: true,
    value: {
      budgetKey: record.budget_key === 'ai-cost-test' ? 'ai-cost-test' : 'ai-cost-total',
      period: record.period,
      limitUsd: record.limit_usd,
      warningThresholdBps: record.warning_threshold_bps,
      mode: record.mode,
    },
  }
}

export const aiUsageAccountingRoutes: FastifyPluginAsync<AIUsageAccountingRouteOptions> = async (
  fastify: FastifyInstance,
  options
): Promise<void> => {
  const tenantRead = options.guards.tenantRead ?? requireTenantAdmin
  const platformRead = options.guards.platformRead ?? requirePlatformAdmin

  fastify.get(
    '/api/usage/ai',
    {
      preHandler: [tenantRead],
      schema: { tags: ['Usage', 'AI'], summary: 'Get tenant AI usage accounting' },
    },
    (request, reply) => report(request, reply, 'tenant', options.service)
  )

  fastify.get(
    '/api/usage/ai/export',
    {
      preHandler: [tenantRead],
      schema: { tags: ['Usage', 'AI'], summary: 'Export tenant AI usage accounting' },
    },
    (request, reply) => exportReport(request, reply, 'tenant', options.service)
  )

  const budgetPolicy = options.budgetPolicy ?? aiBudgetPolicyEditService

  const tokenCounts = options.tokenCounts ?? aiUsageTokenCountsService

  fastify.get(
    '/api/usage/ai/token-counts',
    {
      preHandler: [requireTenantAdmin],
      schema: {
        tags: ['Usage', 'AI'],
        summary: 'Get token counts per model for today, 7 days and 30 days',
      },
    },
    async (request, reply) => {
      setPrivateAccountingHeaders(reply)
      const tenantId = request.tenantId ?? request.user?.tenant_id ?? null
      if (!tenantId) {
        return reply
          .status(400)
          .send({ error: 'No active workspace.', code: 'AI_USAGE_TENANT_REQUIRED' })
      }
      try {
        return reply.send(await tokenCounts.read(tenantId, readerSignal(request, reply)))
      } catch (error) {
        if (reply.raw.destroyed) return reply
        request.log.error({ error }, 'AI usage token counts read failed')
        return reply.status(500).send({
          error: 'The token counts could not be read.',
          code: 'AI_USAGE_TOKEN_COUNTS_FAILED',
        })
      }
    }
  )

  fastify.get(
    '/api/usage/ai/budget-policy',
    {
      preHandler: [requireTenantAdmin],
      schema: { tags: ['Usage', 'AI'], summary: 'Get the tenant AI cost budget and its versions' },
    },
    async (request, reply) => {
      setPrivateAccountingHeaders(reply)
      const tenantId = request.tenantId ?? request.user?.tenant_id ?? null
      if (!tenantId) {
        return reply
          .status(400)
          .send({ error: 'No active workspace.', code: 'AI_BUDGET_TENANT_REQUIRED' })
      }
      try {
        const budgetKey = (request.query as { budget_key?: unknown }).budget_key ?? 'ai-cost-total'
        if (typeof budgetKey !== 'string' || !isAICostBudgetKey(budgetKey)) {
          return reply.status(400).send({ error: 'Unknown AI budget.', code: 'AI_BUDGET_EDIT_INVALID' })
        }
        return reply.send(await budgetPolicy.read(tenantId, budgetKey))
      } catch (error) {
        request.log.error({ error }, 'AI budget policy read failed')
        return reply.status(500).send({
          error: 'The AI cost budget could not be read.',
          code: 'AI_BUDGET_READ_FAILED',
        })
      }
    }
  )

  fastify.put(
    '/api/usage/ai/budget-policy',
    {
      preHandler: [requireTenantAdmin],
      schema: { tags: ['Usage', 'AI'], summary: 'Change the tenant AI cost budget from now on' },
    },
    async (request, reply) => {
      setPrivateAccountingHeaders(reply)
      const tenantId = request.tenantId ?? request.user?.tenant_id ?? null
      if (!tenantId) {
        return reply
          .status(400)
          .send({ error: 'No active workspace.', code: 'AI_BUDGET_TENANT_REQUIRED' })
      }
      const parsed = parseBudgetEdit(request.body)
      if (!parsed.ok) {
        return reply.status(400).send({ error: parsed.error, code: 'AI_BUDGET_EDIT_INVALID' })
      }
      let changed: boolean
      try {
        changed = (await budgetPolicy.supersede(parsed.value)).changed
      } catch (error) {
        if (error instanceof AIBudgetPolicyEditError) {
          return reply.status(error.statusCode).send({ error: error.message, code: error.code })
        }
        request.log.error({ error }, 'AI budget policy change failed')
        return reply.status(500).send({
          error: 'The AI cost budget could not be changed. Nothing was saved.',
          code: 'AI_BUDGET_EDIT_FAILED',
        })
      }
      try {
        return reply.send({ changed, policy: await budgetPolicy.read(tenantId, parsed.value.budgetKey) })
      } catch (error) {
        // The change itself is committed; only the read-back failed. Say exactly that.
        request.log.error({ error }, 'AI budget policy read after change failed')
        return reply.send({ changed, policy: null })
      }
    }
  )

  fastify.get(
    '/api/admin/usage/ai',
    {
      onRequest: capturePlatformTarget,
      preHandler: [platformRead],
      schema: { tags: ['Admin', 'Usage', 'AI'], summary: 'Get platform AI usage accounting' },
    },
    (request, reply) => report(request, reply, 'platform', options.service)
  )

  fastify.get(
    '/api/admin/usage/ai/export',
    {
      onRequest: capturePlatformTarget,
      preHandler: [platformRead],
      schema: { tags: ['Admin', 'Usage', 'AI'], summary: 'Export platform AI usage accounting' },
    },
    (request, reply) => exportReport(request, reply, 'platform', options.service)
  )

  fastify.get(
    '/api/admin/usage/ai/unmatched',
    {
      onRequest: capturePlatformTarget,
      preHandler: [platformRead],
      schema: {
        tags: ['Admin', 'Usage', 'AI'],
        summary: 'Get unmatched provider accounting evidence',
      },
    },
    async (request, reply) => {
      setPrivateAccountingHeaders(reply)
      const query = parseQuery(request, reply, 'platform')
      if (!query) return
      try {
        const accountingReport = await options.service.getReport(query, readerSignal(request, reply))
        if (!reportMatchesQuery(accountingReport, query)) return sendTargetMismatch(reply)
        return reply.header('x-sara-ai-usage-target', targetHeader(query)).send({
          schema: accountingReport.schema,
          generated_at: accountingReport.generated_at,
          query: accountingReport.query,
          reconciliation: accountingReport.reconciliation,
          unmatched_records: accountingReport.unmatched_records,
        })
      } catch (error) {
        if (reply.raw.destroyed) return reply
        request.log.error({ error }, 'AI usage unmatched projection failed')
        return reply.status(500).send({
          error: 'AI usage unmatched projection failed',
          code: 'AI_USAGE_UNMATCHED_FAILED',
        })
      }
    }
  )
}
