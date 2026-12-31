import { getDatabase } from '../../config/database'
import { TenantEffectiveAISettingsResolver } from '../../services/TenantEffectiveAISettingsResolver'
import { getProviderAdapter } from '../adapters'
import type { ResolvedRuntimeProfile } from '../profiles'
import type { SaraToolRuntimeContext } from '../tools'
import type { AIProviderAdapter } from './AIProviderAdapter'
import type { ProviderFailoverInfo, ProviderFailoverPlan } from './ProviderClientDispatcher'
import { assertProviderAdapterEnabled, rebindResolvedProfileToModel } from './adapterFeatureFlags'
import type { ProviderRequest } from './types'

/** The primary and the fallback binding, so a caller knows which one actually answered. */
export interface ProviderBinding {
  profile: ResolvedRuntimeProfile
  adapter: AIProviderAdapter
}

/**
 * Builds the dispatcher's one alternate binding for a resolved runtime profile, or `null` when the
 * workspace has no usable fallback for this call.
 *
 * Failing over is a decision about *bindings*, not about transport, so it belongs here rather than
 * in each caller: three call sites carrying three copies of the "is this fallback real" question is
 * how one of them silently loses the guard. The plan is deliberately thin — the dispatcher still
 * owns attempt identity, the derived `.fallback.N` idempotency key, the attempt row and the
 * eligibility allow-list. Nothing above the dispatcher decides when to fail over.
 *
 * Returns `null` when:
 * - no fallback is configured,
 * - the fallback names the model this call is already bound to (a fallback equal to the primary is
 *   not a fallback; the runtime would announce "X did not answer, trying X"), or
 * - the fallback is not in the capability registry, which means there is no adapter to call it with.
 *
 * A returned plan is not a promise that the fallback will run: whether its adapter is enabled is
 * checked in `buildRequest`, deliberately, because that check must not be paid by a call that
 * succeeds. A fallback that cannot be built still reports the primary failure it was meant to
 * rescue — the dispatcher wraps both in `ProviderFailoverError`.
 */
export async function createProfileFailoverPlan(input: {
  requestedFallbackModel: string | null | undefined
  /** The binding this call is already using — the one the fallback would rescue. */
  profile: ResolvedRuntimeProfile
  hasTools: boolean
  /** Builds the fallback request. Invoked at most once, and only after the primary has failed. */
  buildRequest: (binding: ProviderBinding) => Promise<ProviderRequest> | ProviderRequest
  onFailover?: (info: ProviderFailoverInfo) => Promise<void> | void
}): Promise<ProviderFailoverPlan | null> {
  const requested = input.requestedFallbackModel?.trim() || null
  if (!requested) return null
  if (requested.toLowerCase() === input.profile.capability.model.toLowerCase()) return null

  const fallbackProfile = rebindResolvedProfileToModel({
    profile: input.profile,
    model: requested,
  })
  if (!fallbackProfile) return null

  return {
    fallbackModel: fallbackProfile.capability.model,
    buildRequest: () => {
      const adapter = getProviderAdapter({
        provider: fallbackProfile.capability.provider,
        protocol: fallbackProfile.capability.protocol,
      })
      assertProviderAdapterEnabled({ profile: fallbackProfile, hasTools: input.hasTools })
      return input.buildRequest({ profile: fallbackProfile, adapter })
    },
    onFailover: input.onFailover,
  }
}

/**
 * The operator surface for a failover with no chat surface to announce it on.
 *
 * The durable record is the `ai_provider_attempt` row the dispatcher writes for the fallback
 * attempt — it carries `workload`, `job_id`, `parent_attempt_id` and the model that answered. This
 * line exists so the switch is also visible without a query, in the one place a background workload
 * is watched at all. It carries the primary's error *code*, never the provider's message: the
 * private detail stays inside the attempt ledger.
 */
export function logProviderFailover(input: {
  runtime_context: SaraToolRuntimeContext
  workload: string
  info: ProviderFailoverInfo
}): void {
  const metadata = input.runtime_context.metadata ?? {}
  console.warn('[ai-failover] provider failover issued', {
    tenant_id: input.runtime_context.tenant_id,
    workload: input.workload,
    runtime_key: input.runtime_context.runtime_key,
    lane: input.runtime_context.lane,
    trace_id: input.runtime_context.trace_id,
    job_id: typeof metadata.job_id === 'string' ? metadata.job_id : null,
    primary_model: input.info.primaryModel,
    fallback_model: input.info.fallbackModel,
    reason: input.info.reason,
    http_status: input.info.httpStatus,
  })
}

/**
 * The global workspace fallback also governs auxiliary/background work.
 *
 * A read failure is not a call failure: without the setting the call simply has no failover, which
 * is exactly the state of a workspace that never configured one. Resolving it here rather than in
 * every caller is what gives all gateway workloads the failover at once.
 */
export async function resolveWorkspaceFallbackModel(
  tenantId: string
): Promise<string | null> {
  if (!tenantId?.trim()) return null
  try {
    const settings =
      await TenantEffectiveAISettingsResolver.forDatabase(getDatabase()).resolveAIRuntimeSettings(
        tenantId
      )
    return settings.fallbackModel ?? settings.auxiliaryFallbackModel
  } catch {
    return null
  }
}

/** Injection seam so a unit test can supply the workspace setting without a database. */
export type WorkspaceFallbackModelReader = (tenantId: string) => Promise<string | null>
