import { createHash } from 'node:crypto'
import type { Kysely, Transaction } from 'kysely'

const SENSITIVE_KEY = /api.?key|secret|password|token|authorization|credential/i
const MAX_AUDIT_STRING = 512
const MAX_AUDIT_ARRAY = 50
const MAX_AUDIT_DEPTH = 6

export function fingerprintSecret(value: string): string {
  return `sha256:${createHash('sha256').update(value).digest('hex').slice(0, 16)}`
}

export function redactSettingsAuditValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_AUDIT_DEPTH) return '[depth-limited]'
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value
  if (typeof value === 'string') {
    return value.length > MAX_AUDIT_STRING ? `${value.slice(0, MAX_AUDIT_STRING)}…` : value
  }
  if (Array.isArray(value)) {
    return value.slice(0, MAX_AUDIT_ARRAY).map((item) => redactSettingsAuditValue(item, depth + 1))
  }
  if (typeof value === 'object') {
    const redacted: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
      redacted[key] = SENSITIVE_KEY.test(key)
        ? '[redacted]'
        : redactSettingsAuditValue(item, depth + 1)
    }
    return redacted
  }
  return String(value)
}

export interface SettingsMutationAuditInput {
  tenantId?: string | null
  scope?: 'platform' | 'tenant' | 'user'
  actorUserId?: string | null
  actorKind?: 'user' | 'service' | 'platform_admin'
  capability: string
  settingKey: string
  operation: 'create' | 'update' | 'delete' | 'rotate' | 'publish'
  beforeValue?: unknown
  afterValue?: unknown
  secretFingerprint?: string | null
  reason: string
  requestId?: string | null
  correlationId?: string | null
  idempotencyKey?: string | null
  revision?: number | null
}

/** Writes through the caller's transaction so state and audit cannot diverge. */
export async function writeSettingsMutationAudit(
  db: Kysely<any> | Transaction<any>,
  input: SettingsMutationAuditInput
): Promise<void> {
  await db
    .insertInto('settings_mutation_event')
    .values({
      tenant_id: input.tenantId,
      actor_user_id: input.actorUserId ?? null,
      actor_kind: input.actorKind ?? (input.actorUserId ? 'user' : 'service'),
      scope: input.scope ?? 'tenant',
      capability: input.capability,
      setting_key: input.settingKey,
      operation: input.operation,
      before_value:
        input.beforeValue === undefined ? null : redactSettingsAuditValue(input.beforeValue),
      after_value:
        input.afterValue === undefined ? null : redactSettingsAuditValue(input.afterValue),
      secret_fingerprint: input.secretFingerprint ?? null,
      reason: input.reason,
      request_id: input.requestId ?? null,
      correlation_id: input.correlationId ?? null,
      idempotency_key: input.idempotencyKey ?? null,
      revision: input.revision ?? null,
    })
    .onConflict((conflict) => conflict.columns(['tenant_id', 'idempotency_key']).doNothing())
    .execute()
}
