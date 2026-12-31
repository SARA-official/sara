import { getDatabase } from '../../config/database'
import type { CoreIntent } from '../intents/schemas'
import { DEFAULT_BULK_THRESHOLD_N, DEFAULT_POLICY_MATRIX, type PolicyGate } from './policyMatrix'

export interface TenantPolicyConfig {
  bulk_threshold_n?: number
  intents?: Record<string, PolicyGate>
  intent_overrides?: Record<string, PolicyGate>
}

export interface PolicyDecision {
  gate: PolicyGate
  reason: string
}

function isPolicyGate(value: unknown): value is PolicyGate {
  return value === 'instant' || value === 'confirm' || value === 'proposal_required'
}

function getIntentOverride(
  config: TenantPolicyConfig | null,
  intent: CoreIntent['intent']
): PolicyGate | null {
  const fromIntents = config?.intents?.[intent]
  if (isPolicyGate(fromIntents)) {
    return fromIntents
  }

  const fromLegacy = config?.intent_overrides?.[intent]
  if (isPolicyGate(fromLegacy)) {
    return fromLegacy
  }

  return null
}

export function computePolicyDecision(
  intent: CoreIntent,
  config?: TenantPolicyConfig | null
): PolicyDecision {
  const override = getIntentOverride(config ?? null, intent.intent)
  if (override) {
    return {
      gate: override,
      reason: `tenant_override:${intent.intent}`,
    }
  }

  const defaultRule = DEFAULT_POLICY_MATRIX[intent.intent]
  if (isPolicyGate(defaultRule)) {
    return {
      gate: defaultRule,
      reason: `default:${intent.intent}`,
    }
  }

  if (defaultRule === 'dynamic' && intent.intent === 'tasks.move_status') {
    const threshold =
      typeof config?.bulk_threshold_n === 'number' && Number.isFinite(config.bulk_threshold_n)
        ? Math.max(1, Math.floor(config.bulk_threshold_n))
        : DEFAULT_BULK_THRESHOLD_N

    const count = intent.payload.task_ids.length
    if (count > threshold) {
      return {
        gate: 'proposal_required',
        reason: `bulk_threshold_exceeded:${count}>${threshold}`,
      }
    }

    return {
      gate: 'instant',
      reason: `bulk_within_threshold:${count}<=${threshold}`,
    }
  }

  return {
    gate: 'confirm',
    reason: `fallback_missing_matrix:${intent.intent}`,
  }
}

export async function resolvePolicyDecision(
  tenantId: string,
  intent: CoreIntent
): Promise<PolicyDecision> {
  // Backward-compatible tenant settings lookup:
  // some deployed DBs may not have a dedicated tenant.settings column yet.
  const result = await getDatabase().executeQuery({
    sql: 'SELECT to_jsonb(t) AS tenant_row FROM tenant t WHERE t.id = $1 LIMIT 1',
    parameters: [tenantId],
  })

  const tenantRow = (result.rows[0] as { tenant_row?: Record<string, any> } | undefined)?.tenant_row
  const settings = ((tenantRow && typeof tenantRow === 'object' ? tenantRow.settings : {}) ??
    {}) as Record<string, any>
  const tenantPolicy = (settings.core_engine?.policy ?? null) as TenantPolicyConfig | null

  return computePolicyDecision(intent, tenantPolicy)
}
