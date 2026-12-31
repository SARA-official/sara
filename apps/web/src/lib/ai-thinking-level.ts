import type { ProviderModelCapability } from '@/lib/api/ai-runtime'

/**
 * Browser mirror of `apps/core/src/ai-runtime/capabilities/thinkingLevel.ts` (the web app cannot
 * import core). One vocabulary for the settings page and the chat composer: off, the provider's
 * default, or one of the levels the model's capability record declares. Nothing here invents a
 * value — every level and every number comes from the capability record. Keep the two files in
 * step.
 */
export type ThinkingLevelKey = 'low' | 'medium' | 'high' | 'max'
export type ThinkingChoice = 'off' | 'provider_default' | ThinkingLevelKey
export type ThinkingState = ThinkingChoice | 'custom'

export interface ThinkingProfileFields {
  thinking_enabled: boolean
  reasoning_enabled: boolean
  reasoning_effort: string | null
  thinking_config: Record<string, unknown>
}

type Capability = ProviderModelCapability | null | undefined

export const THINKING_BUDGET_CONFIG_KEY = 'thinking_budget'

export function supportsThinkingControl(capability: Capability): boolean {
  return Boolean(capability && (capability.supportsThinking || capability.supportsReasoning))
}

export function thinkingCanBeSwitchedOff(capability: ProviderModelCapability): boolean {
  if (!capability.supportsThinking) return true
  return capability.supportedThinkingModes.includes('disabled')
}

export function thinkingChoices(capability: Capability): ThinkingChoice[] {
  if (!capability || !supportsThinkingControl(capability)) return []
  const choices: ThinkingChoice[] = []
  if (thinkingCanBeSwitchedOff(capability)) choices.push('off')
  choices.push('provider_default')
  for (const entry of capability.thinkingLevels ?? []) choices.push(entry.level)
  return choices
}

export function thinkingLevelEntry(capability: Capability, choice: string) {
  return capability?.thinkingLevels?.find((entry) => entry.level === choice) ?? null
}

/** Native efforts offered by the model, excluding stored-profile compatibility aliases. */
export function reasoningEffortChoices(
  capability: Capability
): Array<{ level: ThinkingLevelKey; value: string }> {
  return thinkingChoices(capability).flatMap((choice) => {
    const entry = thinkingLevelEntry(capability, choice)
    return entry?.param === 'reasoning_effort'
      ? [{ level: entry.level, value: String(entry.value) }]
      : []
  })
}

export function configuredThinkingBudget(
  config: Record<string, unknown> | null | undefined
): number | null {
  const value = config?.[THINKING_BUDGET_CONFIG_KEY]
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

function withoutBudget(config: Record<string, unknown> | null | undefined) {
  const next = { ...(config ?? {}) }
  delete next[THINKING_BUDGET_CONFIG_KEY]
  return next
}

export function applyThinkingChoice<T extends ThinkingProfileFields>(
  fields: T,
  capability: Capability,
  choice: ThinkingChoice
): T {
  if (!capability || !thinkingChoices(capability).includes(choice)) return fields
  const config = withoutBudget(fields.thinking_config)
  if (choice === 'off') {
    return {
      ...fields,
      thinking_enabled: false,
      reasoning_enabled: false,
      reasoning_effort: null,
      thinking_config: config,
    }
  }
  const on = {
    ...fields,
    thinking_enabled: capability.supportsThinking,
    reasoning_enabled: capability.supportsReasoning,
    reasoning_effort: null,
    thinking_config: config,
  }
  if (choice === 'provider_default') return on
  const entry = thinkingLevelEntry(capability, choice)
  if (!entry) return fields
  if (entry.param === 'reasoning_effort') {
    return { ...on, reasoning_enabled: true, reasoning_effort: String(entry.value) }
  }
  return {
    ...on,
    thinking_config: { ...config, [THINKING_BUDGET_CONFIG_KEY]: Number(entry.value) },
  }
}

/** A typed budget: empty (null) goes back to the provider's default. */
export function applyThinkingBudget<T extends ThinkingProfileFields>(
  fields: T,
  capability: Capability,
  budget: number | null
): T {
  if (!capability?.thinkingBudget) return fields
  const config = withoutBudget(fields.thinking_config)
  return {
    ...fields,
    thinking_enabled: true,
    reasoning_effort: null,
    thinking_config: budget === null ? config : { ...config, [THINKING_BUDGET_CONFIG_KEY]: budget },
  }
}

export function currentThinkingState(
  fields: ThinkingProfileFields | null | undefined,
  capability: Capability
): ThinkingState | null {
  if (!fields || !capability || !supportsThinkingControl(capability)) return null
  const on = capability.supportsThinking ? fields.thinking_enabled : fields.reasoning_enabled
  if (!on) return thinkingCanBeSwitchedOff(capability) ? 'off' : 'provider_default'
  const budget = capability.thinkingBudget ? configuredThinkingBudget(fields.thinking_config) : null
  if (budget !== null) {
    const byBudget = capability.thinkingLevels?.find(
      (entry) => entry.param === 'thinking_budget' && entry.value === budget
    )
    return byBudget ? byBudget.level : 'custom'
  }
  if (fields.reasoning_enabled && fields.reasoning_effort) {
    const byEffort = capability.thinkingLevels?.find(
      (entry) => entry.param === 'reasoning_effort' && entry.value === fields.reasoning_effort
    )
    return byEffort ? byEffort.level : 'custom'
  }
  return 'provider_default'
}
