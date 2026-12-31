import { parseBooleanishEnv, parseTenantAllowlist } from '../heartbeat/rollout'

/**
 * Rollout gate `task_sessions_canonical_loop` (P03).
 *
 * Task sessions historically had two decision loops: the canonical AI-Employee runtime
 * (`ai-employees/canonical`), which every heartbeat-dispatched run already used, and the native
 * decision loop inside `AgentSessionService.processSession`, which two direct entry points still
 * reached — the task-comment ask resumption in `routes/tasks.ts` and the operator endpoint
 * `POST /api/system/agent-runtime/process/:sessionId`.
 *
 * This gate decides, per tenant, whether those two entry points hand the session to the canonical
 * re-entry path or to the legacy native loop. It is default-denied: with no allowlist and no
 * allow-all flag, no tenant is migrated.
 *
 * Storage and validation live in `PlatformRuntimeSettingsService`
 * (`TASK_SESSIONS_CANONICAL_LOOP_TENANT_ALLOWLIST` / `TASK_SESSIONS_CANONICAL_LOOP_ALLOW_ALL_TENANTS`),
 * which materializes overrides into `process.env` at Core and worker startup. Evaluation follows
 * the Heartbeat lane-gate shape in `heartbeat/rollout.ts` and reuses its parsers rather than
 * introducing a second flag vocabulary.
 *
 * REMOVAL CONDITION: remove after gate G3 passes on all dev-preview tenants + 1 week quiet.
 * Once removed, both entry points route to the canonical loop unconditionally.
 */
export const TASK_SESSIONS_CANONICAL_LOOP_GATE = 'task_sessions_canonical_loop' as const

export interface TaskSessionsCanonicalLoopRolloutGate {
  tenantAllowlist: Set<string>
  allowAllTenants: boolean
  defaultDenied: boolean
}

export function readTaskSessionsCanonicalLoopRolloutGate(
  envSource: NodeJS.ProcessEnv = process.env
): TaskSessionsCanonicalLoopRolloutGate {
  const tenantAllowlist = parseTenantAllowlist(
    envSource.TASK_SESSIONS_CANONICAL_LOOP_TENANT_ALLOWLIST
  )
  const allowAllTenants = parseBooleanishEnv(
    envSource.TASK_SESSIONS_CANONICAL_LOOP_ALLOW_ALL_TENANTS
  )
  return {
    tenantAllowlist,
    allowAllTenants,
    defaultDenied: tenantAllowlist.size === 0 && !allowAllTenants,
  }
}

/**
 * True when this tenant's task sessions run on the canonical loop.
 *
 * Unlike `isTenantAllowedByCanary`, an empty allowlist means "nobody", not "everybody": a
 * runtime cutover must never widen itself by omission.
 */
export function isTaskSessionsCanonicalLoopEnabledForTenant(
  tenantId: string,
  envSource: NodeJS.ProcessEnv = process.env
): boolean {
  const gate = readTaskSessionsCanonicalLoopRolloutGate(envSource)
  if (gate.allowAllTenants) return true
  if (!tenantId) return false
  return gate.tenantAllowlist.has(tenantId)
}
