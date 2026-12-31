import type { ProviderModelCapability, ThinkingLevelCapability, ThinkingLevelKey } from './types'

/**
 * The owner-facing thinking control, shared by the settings page (per profile) and the chat
 * composer (per conversation).
 *
 * One vocabulary for every provider — off, provider default, or one of the levels the model
 * declares — and one place that turns a choice into the profile fields the adapters already read
 * (`thinking_enabled`, `reasoning_enabled`, `reasoning_effort`, `thinking_config`). Nothing here
 * invents a value: a level exists only if `capability.thinkingLevels` declares it, and "provider
 * default" sends no depth parameter at all.
 *
 * `apps/web/src/lib/ai-thinking-level.ts` mirrors the read side of this file for the browser
 * (the web app cannot import core). Keep the two in step.
 */
export type ThinkingChoice = 'off' | 'provider_default' | ThinkingLevelKey

/** What a stored profile currently says, including a budget that matches no declared level. */
export type ThinkingState = ThinkingChoice | 'custom'

export interface ThinkingProfileFields {
  thinking_enabled: boolean
  reasoning_enabled: boolean
  reasoning_effort: string | null
  thinking_config: Record<string, unknown>
}

/** No thinking at all, as profile fields. */
export const THINKING_OFF: ThinkingProfileFields = Object.freeze({
  thinking_enabled: false, reasoning_enabled: false, reasoning_effort: null, thinking_config: {},
})

export const THINKING_BUDGET_CONFIG_KEY = 'thinking_budget'

const LEVEL_KEYS: readonly string[] = ['low', 'medium', 'high', 'max']

export function isThinkingChoice(value: unknown): value is ThinkingChoice {
  return (
    value === 'off' ||
    value === 'provider_default' ||
    (typeof value === 'string' && LEVEL_KEYS.includes(value))
  )
}

export function supportsThinkingControl(capability: ProviderModelCapability | null): boolean {
  return Boolean(capability && (capability.supportsThinking || capability.supportsReasoning))
}

/** A model that declares 'enabled' alone (a thinking-only route) cannot be switched off. */
export function thinkingCanBeSwitchedOff(capability: ProviderModelCapability): boolean {
  if (!capability.supportsThinking) return true
  return capability.supportedThinkingModes.includes('disabled')
}

/**
 * The choices this model really offers, in display order. Empty = render no control.
 */
export function thinkingChoices(capability: ProviderModelCapability | null): ThinkingChoice[] {
  if (!capability || !supportsThinkingControl(capability)) return []
  const choices: ThinkingChoice[] = []
  if (thinkingCanBeSwitchedOff(capability)) choices.push('off')
  choices.push('provider_default')
  for (const entry of capability.thinkingLevels ?? []) choices.push(entry.level)
  return choices
}

/**
 * The compact set for the chat composer. Where a model has levels, "on with the provider's
 * default" is left out: the composer already has "Standard" (the profile's setting) and a phone
 * row has no room for a sixth option. A model without levels keeps it, as its only way to say "on".
 */
type ChatThinkingOption = Readonly<{
  choice: ThinkingChoice
  param?: ThinkingLevelCapability['param']
  value?: ThinkingLevelCapability['value']
}>

// Capability records belong to the immutable process catalog. Tenant profiles and thread choices
// are deliberately absent: the route still resolves and authorizes those on every request.
const chatThinkingMenus = new Map<string, {
  choices: readonly ThinkingChoice[]
  options: readonly ChatThinkingOption[]
}>()
const EMPTY_CHAT_THINKING_MENU = { choices: Object.freeze([]), options: Object.freeze([]) }

function chatThinkingMenu(capability: ProviderModelCapability | null) {
  if (!capability) return EMPTY_CHAT_THINKING_MENU
  // Credential-qualified model selections clone the catalog record; identical capability facts
  // must reuse the same menu too. No tenant, credential ID, profile value or thread state is a key.
  const key = JSON.stringify([capability.supportsThinking, capability.supportsReasoning,
    capability.supportedThinkingModes, capability.thinkingLevels])
  const cached = chatThinkingMenus.get(key)
  if (cached) return cached
  const all = thinkingChoices(capability)
  const choices = Object.freeze(capability.thinkingLevels?.length
    ? all.filter(choice => choice !== 'provider_default')
    : all)
  const options = Object.freeze(choices.map(choice => {
    const entry = thinkingLevelEntry(capability, choice)
    return Object.freeze(entry ? { choice, param: entry.param, value: entry.value } : { choice })
  }))
  const menu = { choices, options }
  chatThinkingMenus.set(key, menu)
  return menu
}

export function chatThinkingChoices(capability: ProviderModelCapability | null): readonly ThinkingChoice[] {
  return chatThinkingMenu(capability).choices
}

export function chatThinkingOptions(capability: ProviderModelCapability | null): readonly ChatThinkingOption[] {
  return chatThinkingMenu(capability).options
}

export function thinkingLevelEntry(
  capability: ProviderModelCapability | null,
  level: ThinkingChoice
): ThinkingLevelCapability | null {
  return capability?.thinkingLevels?.find((entry) => entry.level === level) ?? null
}

/** The configured budget, or null when the profile sets none (= provider default). */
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

/**
 * Turn a choice into profile fields. Returns null when this model does not offer the choice, so
 * a caller can keep what it had instead of sending something the provider would reject.
 */
export function applyThinkingChoice(
  fields: ThinkingProfileFields,
  capability: ProviderModelCapability | null,
  choice: ThinkingChoice
): ThinkingProfileFields | null {
  if (!capability || !thinkingChoices(capability).includes(choice)) return null
  const config = withoutBudget(fields.thinking_config)
  if (choice === 'off') {
    return {
      thinking_enabled: false,
      reasoning_enabled: false,
      reasoning_effort: null,
      thinking_config: config,
    }
  }
  const on = {
    thinking_enabled: capability.supportsThinking,
    reasoning_enabled: capability.supportsReasoning,
    reasoning_effort: null as string | null,
    thinking_config: config,
  }
  if (choice === 'provider_default') return on
  const entry = thinkingLevelEntry(capability, choice)
  if (!entry) return null
  if (entry.param === 'reasoning_effort') {
    return { ...on, reasoning_enabled: true, reasoning_effort: String(entry.value) }
  }
  return {
    ...on,
    thinking_config: { ...config, [THINKING_BUDGET_CONFIG_KEY]: Number(entry.value) },
  }
}

/**
 * Resolve a saved thinking choice for execution only. Model changes can leave an old choice in a
 * profile; use the nearest declared level rather than rejecting the binding. Equal distances
 * choose the lower level. Valid aliases and custom budgets are left intact; persistence stays
 * strict and the caller's fields are never mutated.
 */
export function resolveRuntimeThinking(
  fields: ThinkingProfileFields,
  capability: ProviderModelCapability | null
): { fields: ThinkingProfileFields; warnings: Array<{ code: string; severity: 'warning'; field: 'reasoning_effort' | 'thinking_enabled'; message: string }> } {
  if (!capability || capability.capabilitiesUnknown) return { fields, warnings: [] }
  const unsupportedOn = (fields.thinking_enabled || fields.reasoning_enabled) && !supportsThinkingControl(capability)
  const unsupportedOff = !fields.thinking_enabled && !thinkingCanBeSwitchedOff(capability)
  if (unsupportedOn || unsupportedOff) {
    const choice: ThinkingChoice = unsupportedOn ? 'off' : 'provider_default'
    return {
      fields: applyThinkingChoice(fields, capability, choice) ?? {
        thinking_enabled: false, reasoning_enabled: false, reasoning_effort: null,
        thinking_config: withoutBudget(fields.thinking_config),
      },
      warnings: [{
        code: 'THINKING_LEVEL_ADJUSTED', severity: 'warning', field: 'thinking_enabled',
        message: `Stored thinking choice "${unsupportedOn ? 'on' : 'off'}" is unavailable for "${capability.model}"; this run uses "${choice}". The stored choice is unchanged.`,
      }],
    }
  }
  const effort = fields.reasoning_effort
  if (!fields.reasoning_enabled || !effort ||
      (capability.supportsReasoning && capability.supportedReasoningEfforts.includes(effort))) {
    return { fields, warnings: [] }
  }
  const order = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  const requested = order.indexOf(effort)
  const candidates = (capability.thinkingLevels ?? []).map(entry => ({
    entry,
    rank: order.indexOf(entry.param === 'reasoning_effort' ? String(entry.value) : entry.level),
  })).filter(candidate => candidate.rank >= 0)
  candidates.sort((a, b) => Math.abs(a.rank - requested) - Math.abs(b.rank - requested) || a.rank - b.rank)
  const choice: ThinkingChoice = requested >= 0 && candidates.length
    ? candidates[0]!.entry.level : 'provider_default'
  const budget = configuredThinkingBudget(fields.thinking_config)
  const declaredBudget = capability.thinkingBudget
  const keepBudget = capability.supportsThinking && !capability.supportsReasoning && budget !== null &&
    declaredBudget && (declaredBudget.min === undefined || budget >= declaredBudget.min) &&
    (declaredBudget.max === undefined || budget <= declaredBudget.max)
  const effective = keepBudget ? {
    ...fields, reasoning_enabled: false, reasoning_effort: null,
  } : applyThinkingChoice(fields, capability, choice) ?? {
    thinking_enabled: false, reasoning_enabled: false, reasoning_effort: null,
    thinking_config: withoutBudget(fields.thinking_config),
  }
  const label = keepBudget ? `custom budget ${budget}` : supportsThinkingControl(capability) ? choice : 'off'
  return {
    fields: effective,
    warnings: [{
      code: 'THINKING_LEVEL_ADJUSTED', severity: 'warning', field: 'reasoning_effort',
      message: `Stored thinking effort "${effort}" is unavailable for "${capability.model}"; this run uses "${label}". The stored choice is unchanged.`,
    }],
  }
}

/** Read the choice back from stored profile fields. */
export function currentThinkingState(
  fields: ThinkingProfileFields,
  capability: ProviderModelCapability | null
): ThinkingState | null {
  if (!capability || !supportsThinkingControl(capability)) return null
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

/**
 * The budget parameter for the wire, or nothing. Sent only when thinking is on, the model
 * declares a budget parameter and the profile sets a number — an empty field means the
 * provider's own default, never a SARA default.
 */
export function thinkingBudgetWireParams(input: {
  capability: ProviderModelCapability | null | undefined
  thinkingEnabled: boolean
  thinkingConfig: Record<string, unknown> | null | undefined
}): Record<string, number> {
  const declared = input.capability?.thinkingBudget
  if (!declared || !input.thinkingEnabled) return {}
  const budget = configuredThinkingBudget(input.thinkingConfig)
  return budget === null ? {} : { [declared.param]: budget }
}
