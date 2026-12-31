/**
 * Step B (AI triage) fallback-reason vocabulary shared between EmailTriageService
 * and the enrich executor. Kept dependency-free so the executor (and its tests)
 * can import it without pulling the full service module graph.
 *
 * Deterministic reasons describe a CONFIGURATION state, not a runtime failure:
 * the message must complete via the deterministic path (ai_processing_state
 * 'completed'), never land in 'failed' where the claim function starves it.
 *
 * (email-inbound): an ENABLED AI step with NO model configured
 * previously failed with "No AI model configured..." instead of falling back
 * deterministically like ai_step_disabled; 441 rows starved on dev-preview in
 * the 2026-08-14 post-deploy drain burst.
 */

export const EMAIL_TRIAGE_FALLBACK_REASON_AI_STEP_DISABLED = 'ai_step_disabled'
export const EMAIL_TRIAGE_FALLBACK_REASON_NO_MODEL_CONFIGURED = 'no_model_configured'

/**
 * Fallback reasons for which the deterministic result is the final, successful
 * outcome. Any reason outside this set is a genuine runtime failure and keeps
 * the existing 'failed' + retry semantics.
 */
export const EMAIL_TRIAGE_DETERMINISTIC_STEP_B_FALLBACK_REASONS: ReadonlySet<string> = new Set([
  EMAIL_TRIAGE_FALLBACK_REASON_AI_STEP_DISABLED,
  EMAIL_TRIAGE_FALLBACK_REASON_NO_MODEL_CONFIGURED,
])

/**
 * Matches the two config-absence throw sites verbatim:
 * - AIService constructor: "No AI model configured. Set the model in Settings > Integrations."
 * - AIModelRuntimeResolver: "No AI model configured. Set the standard model in Settings > Integrations."
 * Uses includes() so a wrapping layer prefixing the message still classifies.
 */
export function isNoAIModelConfiguredError(message: string): boolean {
  return message.includes('No AI model configured')
}
