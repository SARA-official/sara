import { getCapabilityByModel } from '../capabilities/modelRegistry'
import { normalizeAIModelCandidate } from '../../services/AIModelRuntimeResolver'

/**
 * # The one model-resolution policy (SET-005)
 *
 * Every AI model used anywhere in this product is decided here and nowhere else. This module
 * exists because model selection was previously decided per service: each service invented its own
 * "which model do I use" plumbing, and on 2026-08-19 one of them (`ChatThreadTitleService`, PR
 * #519) shipped a literal `claude-haiku-4-5-20251001` constant, copied from a neighbouring
 * service's *shape* while dropping the settings lookup that made that shape legitimate. Fixing
 * that one service would only have taught the next session a slightly different
 * per-service convention to copy. So the tier decision moved in here, behind the resolver every
 * service already calls.
 *
 * ## Resolution order
 *
 * A model is chosen by the first of these that yields one:
 *
 * 1. **Caller override** — a per-call model supplied by the caller, permitted only for workloads
 *    the catalog marks `model_override: 'allowed'`. The value must itself come from outside the
 *    code: a request field, a config row, or a tenant setting. A literal model id in a source file
 *    is never a legitimate caller override (enforced by `modelResolutionContract.test.ts`).
 * 2. **The workload's own setting** — the runtime-profile binding for its `runtime_key`, edited on
 *    `/automations`.
 * 3. **The workspace default** — the `global.default` binding, "Standardmodell" on `/automations`.
 * 4. **Failure** — the profile resolver throws `AI_RUNTIME_MODEL_NOT_CONFIGURED`. A model is never
 *    silently substituted and never falls back to a literal baked into code.
 *
 * Steps 2 and 3 are the runtime profiles alone (decided 2026-12-29). The former auxiliary tier read a
 * second default (`tenant_settings.ai_runtime.default_model`) that contradicted `global.default`:
 * titles ran on one provider while the chat ran on another.
 *
 * ## How a service asks for a model
 *
 * ```ts
 * const { execution: runtime } = await persistentAIWorkloadResolver.resolve({
 *   workload: 'chat.title',      // a key from the closed AI_WORKLOAD_CATALOG
 *   userId,
 *   tenantId,
 * })
 * const ai = createAIService({ ..., model: runtime.model, apiKey: runtime.apiKey })
 * ```
 *
 * That is the whole interface. A service never reads a model setting itself, never keeps a model
 * id in a constant, and never passes anything but the resolver's own `runtime.model` to a provider
 * call. If a workload needs a different model than it gets today, the fix is its runtime-profile
 * binding — not a line of code in the service.
 */
export const AI_MODEL_RESOLUTION_POLICY_VERSION = '2026-12-29.v1' as const

/** Where a chosen model came from. Recorded for observability; there is no `code_literal`. */
export type AIModelPolicySource = 'caller_override' | 'workload_binding'

export interface AIModelPolicyDecision {
  /** `null` means "no caller model" — resolution continues at the workload's stored setting. */
  model: string | null
  source: AIModelPolicySource
}

/**
 * Pure and I/O-free. An override on a workload that forbids one is passed through unchanged so
 * `AIModelRuntimeResolver.resolveNamedWorkload` can reject it loudly.
 */
export function decideWorkloadModel(callerOverride: string | null | undefined): AIModelPolicyDecision {
  const model = normalizeAIModelCandidate(callerOverride)
  return model ? { model, source: 'caller_override' } : { model: null, source: 'workload_binding' }
}

/** The stored background fallback, or none when it is the model that just failed. No model comes from code. */
export function resolveChatUtilityFallbackModel(input: {
  primaryModel: string
  auxiliaryFallbackModel: string | null | undefined
}): string | null {
  const configured = input.auxiliaryFallbackModel?.trim() || null
  if (!configured) return null
  const identity = (model: string): string => {
    const capability = getCapabilityByModel(model)
    return (capability?.nativeModel ?? capability?.model ?? model).trim().toLowerCase()
  }
  return identity(configured) === identity(input.primaryModel) ? null : configured
}
