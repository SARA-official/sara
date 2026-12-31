/**
 * Compact sync-run health read model — the latest `sync_run` per integration account per product.
 *
 * (residual): #133 made sync-run statuses honest (`success` / `partial` / `error`
 * with an `error` payload), but nothing in the product reads them back, so a mail import can fail
 * on every single run and no surface says a word. Measured on the shared dev database on
 * 2026-08-14: 10,221 `error` and 6,495 `partial` mail runs, and every recent mail run carried
 * `error.message = 'could not determine data type of parameter $1'` while the UI showed nothing.
 *
 * This route deliberately reports one row per (account, product) rather than a run history: the
 * question a surface needs answered is "is this mailbox healthy right now, and if not, what did it
 * say". Run history already has an owner in `/api/integrations/imports/overview`.
 *
 * Display concerns — progress percent vs. raw counts, tone, wording — belong to
 * the client. This route returns measured counters and lets the client decide how to render them.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { readIntegrationProductSyncHealth, type SyncHealthRow } from '../services/IntegrationProductSyncHealth'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { requireAuth } from '../middleware/auth'

export const SYNC_HEALTH_SCHEMA = 'sara.integration-sync-health.v1'

const SYNC_PRODUCTS = ['mail', 'contacts', 'calendar'] as const
type SyncProduct = (typeof SYNC_PRODUCTS)[number]

const syncHealthQuerySchema = z.object({
  product: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .transform((value) =>
      value
        ? value
            .split(',')
            .map((entry) => entry.trim())
            .filter((entry): entry is SyncProduct =>
              (SYNC_PRODUCTS as readonly string[]).includes(entry)
            )
        : undefined
    ),
  include_disconnected: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .optional()
    .transform((value) => value === true || value === 'true'),
})


/**
 * The run state a surface should react to. `sync_run.status` is null while the run is in flight,
 * which is not the same thing as "unknown" and must never render as a failure.
 */
export type SyncRunState = 'running' | 'success' | 'partial' | 'error' | 'never_run'

export function resolveRunState(row: {
  run_id: string | null
  status: string | null
  finished_at: Date | string | null
}): SyncRunState {
  if (!row.run_id) return 'never_run'
  if (row.status === 'success' || row.status === 'partial' || row.status === 'error') {
    return row.status
  }
  return row.finished_at ? 'error' : 'running'
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asCount(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value)
  }
  return null
}

function asText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function toIso(value: Date | string | null): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/**
 * Counters are a free-form jsonb bag whose keys differ per provider. Pull out only the ones every
 * surface needs, and keep `null` distinct from `0` — "not reported" and "zero" are different
 * claims, and collapsing them is exactly how `expected_total: 0` came to render as 99%.
 */
export function summarizeCounters(counters: unknown): {
  expected_total: number | null
  discovered_total: number | null
  fetched: number | null
  upserted: number | null
  deleted: number | null
  skipped_existing: number | null
  errors: number | null
  progress_percent: number | null
  phase: string | null
  resumable: boolean
  stopped_by_operator: boolean
} {
  const record = asRecord(counters)
  return {
    expected_total: asCount(record.expected_total),
    discovered_total: asCount(record.discovered_total),
    fetched: asCount(record.fetched),
    upserted: asCount(record.upserted),
    deleted: asCount(record.deleted),
    skipped_existing: asCount(record.skipped_existing),
    errors: asCount(record.errors),
    progress_percent: asCount(record.progress_percent),
    phase: asText(record.phase),
    resumable: record.resumable === true,
    stopped_by_operator: record.stopped_by_operator === true,
  }
}

/**
 * `sync_run.error` shapes measured in the wild: `{message}`, `{errors: [...]}`, `{code, message}`,
 * `{stopped_by_operator}`, `{provider, account_id}`. Never lose the payload — if nothing readable
 * is in there, say so rather than rendering an empty error block.
 */
export function summarizeRunError(error: unknown): {
  message: string | null
  code: string | null
  samples: string[]
  stopped_by_operator: boolean
} | null {
  const record = asRecord(error)
  if (Object.keys(record).length === 0) return null

  const samples = Array.isArray(record.errors)
    ? record.errors
        .map((entry) =>
          typeof entry === 'string'
            ? entry
            : asText(asRecord(entry).message) || JSON.stringify(entry)
        )
        .filter((entry): entry is string => Boolean(entry))
        .slice(0, 5)
    : []

  const stoppedByOperator = record.stopped_by_operator === true
  const message =
    asText(record.message) ||
    samples[0] ||
    (stoppedByOperator ? 'Stopped by operator' : null) ||
    'Run recorded an error payload with no message'

  return {
    message,
    code: asText(record.code),
    samples,
    stopped_by_operator: stoppedByOperator,
  }
}

export function buildSyncHealthPayload(rows: readonly SyncHealthRow[]): Record<string, unknown> {
  const accounts = new Map<string, Record<string, unknown>>()
  const totals = {
    accounts: 0,
    products: 0,
    running: 0,
    success: 0,
    partial: 0,
    error: 0,
    never_run: 0,
    with_error_payload: 0,
  }

  for (const row of rows) {
    let account = accounts.get(row.integration_account_id)
    if (!account) {
      account = {
        integration_account_id: row.integration_account_id,
        provider: row.provider,
        account_label: row.account_label,
        account_email: row.account_email,
        account_status: row.account_status,
        heartbeat_sync_enabled: row.heartbeat_sync_enabled,
        products: [] as Array<Record<string, unknown>>,
      }
      accounts.set(row.integration_account_id, account)
      totals.accounts += 1
    }

    const state = resolveRunState(row)
    const runError = summarizeRunError(row.error)
    totals[state] += 1
    totals.products += 1
    if (runError) totals.with_error_payload += 1

    const startedAt = toIso(row.started_at)
    const finishedAt = toIso(row.finished_at)
    const durationMs =
      startedAt && finishedAt
        ? new Date(finishedAt).getTime() - new Date(startedAt).getTime()
        : null

    ;(account.products as Array<Record<string, unknown>>).push({
      product: row.product,
      run_id: row.run_id,
      state,
      status: row.status,
      mode: row.mode,
      run_trigger: row.run_trigger,
      started_at: startedAt,
      finished_at: finishedAt,
      duration_ms: durationMs,
      counters: summarizeCounters(row.counters),
      error: runError,
      health: row.health,
    })
  }

  return {
    schema: SYNC_HEALTH_SCHEMA,
    generated_at: new Date().toISOString(),
    totals,
    accounts: [...accounts.values()],
  }
}

export async function integrationsSyncHealthRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/integrations/sync-health',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Integrations'],
        summary: 'Latest sync run per integration account and product, with failures spelled out',
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.user?.tenant_id || request.tenantId
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const parsed = syncHealthQuerySchema.safeParse(request.query ?? {})
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid query', details: parsed.error.issues })
      }

      const products =
        parsed.data.product && parsed.data.product.length > 0
          ? parsed.data.product
          : [...SYNC_PRODUCTS]
      const includeDisconnected = parsed.data.include_disconnected === true

      const db = getDatabase()

      const rows = await readIntegrationProductSyncHealth(db, {
        tenantId,userId,products,includeDisconnected,
      })

      return reply.send(buildSyncHealthPayload(rows))
    }
  )
}
