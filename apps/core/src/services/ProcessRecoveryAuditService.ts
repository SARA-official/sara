import { randomUUID } from 'node:crypto'
import type { FastifyRequest } from 'fastify'

import { getDatabase } from '../config/database'

/**
 * 24.5 -- every call of a recovery route that passes `allow_all_tenants` (dry run included) writes
 * exactly one row into the existing audit journal (`audit_activity`). Provenance of a cross-tenant
 * repair belongs there and never into titles, notes or other user data. The row carries only
 * structured, secret-free facts: who, which route, which parameters, which tenants, whether it was a
 * dry run, and how it ended. The confirmation phrase is a guard, not a secret, but is recorded only
 * as "matched or not".
 */
export const RECOVERY_AUDIT_ENTITY_TYPE = 'process_recovery'
export const RECOVERY_AUDIT_SOURCE = 'process_recovery_route'
const MAX_AFFECTED_TENANTS = 500
const MAX_WALK_DEPTH = 6
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type RecoveryAuditOutcome = 'success' | 'guard_blocked_dry_run' | 'error'

export interface RecoveryAuditInput {
  request: FastifyRequest
  route: string
  /** Parsed request parameters. The confirmation phrase is reduced to `confirmation_matched`. */
  params: Record<string, unknown>
  /** True when the route only read (dry-run route, or an apply route that fell back to a dry run). */
  dryRun: boolean
  force: boolean
  confirmationMatched: boolean
  outcome: RecoveryAuditOutcome
  /** The service result (or null on error); only tenant ids are read from it. */
  result: unknown
  errorCode?: string
}

export interface RecoveryAuditDetail {
  version: 1
  route: string
  method: string
  parameters: Record<string, unknown>
  affected_tenant_ids: string[]
  affected_tenant_count: number
  dry_run: boolean
  force: boolean
  confirmation_matched: boolean
  outcome: RecoveryAuditOutcome
  error_code: string | null
  actor_label: string | null
}

export function collectAffectedTenantIds(result: unknown): string[] {
  const found = new Set<string>()
  const walk = (value: unknown, depth: number) => {
    if (depth > MAX_WALK_DEPTH || value == null || typeof value !== 'object') return
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry, depth + 1)
      return
    }
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'tenant_id' && typeof entry === 'string' && UUID_PATTERN.test(entry)) {
        found.add(entry.toLowerCase())
      } else {
        walk(entry, depth + 1)
      }
    }
  }
  walk(result, 0)
  return [...found].sort()
}

export function buildRecoveryAuditDetail(input: RecoveryAuditInput): RecoveryAuditDetail {
  const tenants = collectAffectedTenantIds(input.result)
  const { confirmation: _confirmation, ...parameters } = input.params
  return {
    version: 1,
    route: input.route,
    method: input.request.method,
    parameters: Object.fromEntries(
      Object.entries(parameters).filter(([, value]) => value !== undefined)
    ),
    affected_tenant_ids: tenants.slice(0, MAX_AFFECTED_TENANTS),
    affected_tenant_count: tenants.length,
    dry_run: input.dryRun,
    force: input.force,
    confirmation_matched: input.confirmationMatched,
    outcome: input.outcome,
    error_code: input.errorCode ?? null,
    actor_label: input.request.user?.email ?? null,
  }
}

/**
 * Writes the single audit row for one all-tenant recovery call. Returns false (and logs) when the row
 * could not be written; the caller must not turn that into a different recovery answer.
 */
export async function recordAllTenantRecoveryCall(input: RecoveryAuditInput): Promise<boolean> {
  const user = input.request.user
  const tenantId = input.request.tenantId || user?.tenant_id
  if (!user?.id || !tenantId) {
    console.error(
      '[ProcessRecoveryAudit] No actor or tenant on the request; audit row not written',
      {
        route: input.route,
      }
    )
    return false
  }
  const traceId =
    input.request.traceId && UUID_PATTERN.test(input.request.traceId)
      ? input.request.traceId
      : randomUUID()
  try {
    await getDatabase()
      .insertInto('audit_activity')
      .values({
        id: randomUUID(),
        tenant_id: tenantId,
        trace_id: traceId,
        actor_type: 'user',
        actor_id: user.id,
        source: RECOVERY_AUDIT_SOURCE,
        action: 'update',
        status: input.outcome === 'error' ? 'failed' : 'success',
        entity_type: RECOVERY_AUDIT_ENTITY_TYPE,
        entity_id: input.route,
        parent_entity_type: null,
        parent_entity_id: null,
        ip: null,
        user_agent: null,
        created_at: new Date(),
        detail: buildRecoveryAuditDetail(input) as unknown as Record<string, unknown>,
      })
      .execute()
    return true
  } catch (error) {
    console.error('[ProcessRecoveryAudit] Failed to write all-tenant recovery audit row', {
      route: input.route,
      error,
    })
    return false
  }
}

export interface RecoveryAuditEntry {
  id: string
  created_at: string
  actor_id: string
  status: 'success' | 'conflict' | 'failed'
  route: string
  detail: Partial<RecoveryAuditDetail> | null
}

export async function listRecoveryAuditEntries(limit: number): Promise<RecoveryAuditEntry[]> {
  const rows = await getDatabase()
    .selectFrom('audit_activity')
    .select(['id', 'created_at', 'actor_id', 'status', 'entity_id', 'detail'])
    .where('entity_type', '=', RECOVERY_AUDIT_ENTITY_TYPE)
    .where('source', '=', RECOVERY_AUDIT_SOURCE)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'asc')
    .limit(limit)
    .execute()
  return rows.map((row) => ({
    id: row.id,
    created_at: new Date(row.created_at).toISOString(),
    actor_id: row.actor_id,
    status: row.status,
    route: row.entity_id,
    detail: (row.detail as Partial<RecoveryAuditDetail> | null) ?? null,
  }))
}
