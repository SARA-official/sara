import type { ProviderModelCapability } from './types'

/**
 * Decided 2026-10-08): SARA sets
 * no output-token limit of its own. A model call carries a limit only when
 *
 *  - the owner (profile field "Max. Tokens", a per-process setting) or a purpose-bound feature
 *    (a title generator, a designed extraction bound) asked for one — `explicit`; or
 *  - the provider would otherwise cap the answer lower than the model allows, or rejects a request
 *    without the field — then the provider's own documented maximum is sent, which is the
 *    opposite of a cap.
 *
 * In every other case the field is omitted and the provider's maximum applies.
 */
export type RequestOutputLimitSource = 'explicit' | 'model_maximum' | 'none'

export interface RequestOutputLimit {
  /** The value to put on the wire, or null to omit the field. */
  maxTokens: number | null
  source: RequestOutputLimitSource
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.trunc(value)
    : null
}

/**
 * MAIN only. Use the count of this exact model input, including tools and images.
 * No prior usage, character estimate or planned threshold may shorten an answer.
 * A protocol that omits its output field keeps it omitted. If even the input no
 * longer fits, leave capacity handling to the provider instead of sending zero.
 */
export function fitRequestOutputToWindow(request: Record<string, unknown>, windowTokens: number, inputTokens: number) {
  if (!Number.isSafeInteger(inputTokens) || inputTokens < 0 || !Number.isSafeInteger(windowTokens) || inputTokens >= windowTokens) return
  const room = windowTokens - inputTokens
  for (const key of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
    const sent = request[key]
    if (typeof sent === 'number' && sent > room) request[key] = room
  }
}

export function resolveRequestOutputLimit(input: {
  explicit: number | null | undefined
  capability:
    | Pick<ProviderModelCapability, 'maxOutputTokens' | 'omittedMaxTokens' | 'outputCeilingTokens'>
    | null
    | undefined
}): RequestOutputLimit {
  const explicit = positiveInteger(input.explicit)
  const ceiling = positiveInteger(input.capability?.outputCeilingTokens)
  if (explicit !== null) return { maxTokens: Math.min(explicit, ceiling ?? explicit), source: 'explicit' }

  const maximum = positiveInteger(input.capability?.maxOutputTokens)
  const omitted = input.capability?.omittedMaxTokens
  if (
    maximum !== null &&
    (omitted === 'lower_default' || omitted === 'required' || omitted === 'unverified')
  ) {
    return { maxTokens: maximum, source: 'model_maximum' }
  }
  return { maxTokens: null, source: 'none' }
}

/**
 * A protocol that rejects a request without an output limit (Anthropic Messages) cannot fall back
 * to omission. Without an owner limit and without a documented model maximum there is no honest
 * value to send, so the call stops with a message the owner can act on instead of inventing a cap.
 */
export class ProviderOutputLimitRequiredError extends Error {
  readonly code = 'PROVIDER_OUTPUT_LIMIT_REQUIRED'

  constructor(model: string) {
    super(
      `The provider requires an output-token limit for model "${model}", and no documented maximum is registered for it. Set "Max. Tokens" on the runtime profile in Settings → AI.`
    )
    this.name = 'ProviderOutputLimitRequiredError'
  }
}

export function requireRequestOutputLimit(input: {
  explicit: number | null | undefined
  capability: Pick<ProviderModelCapability, 'maxOutputTokens'> | null | undefined
  model: string
}): number {
  const value = positiveInteger(input.explicit) ?? positiveInteger(input.capability?.maxOutputTokens)
  if (value === null) throw new ProviderOutputLimitRequiredError(input.model)
  return value
}
