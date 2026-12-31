import { z } from 'zod'
import type { ProviderModelCapability, ThinkingLevelCapability } from '../capabilities/types'
import { listProviderCapabilityGroups, resolveWireModelAlias } from '../capabilities/modelRegistry'
import {
  thinkingCanBeSwitchedOff,
  supportsThinkingControl,
  type ThinkingProfileFields,
} from '../capabilities/thinkingLevel'
import { OperationError } from '../../utils/errors'

export const chatOverridesSchema = z
  .object({
    model: z.string().trim().min(1).optional(),
    thinking: z.enum(['on', 'off']).optional(),
    effort: z.string().min(1).nullable().optional(),
  })
  .strict()
export type ChatOverrides = z.infer<typeof chatOverridesSchema>
export const CHAT_OVERRIDES_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    model: { type: 'string', minLength: 1 },
    thinking: { type: 'string', enum: ['on', 'off'] },
    effort: { type: ['string', 'null'], minLength: 1 },
  },
} as const

export interface ChatResolvedSettings {
  model: string
  model_label: string
  provider: string
  provider_label: string
  route: string
  route_label: string
  thinking: 'on' | 'off'
  effort: string | null
  effort_label: string
}
export interface ChatResolvedEvent {
  phase: 'resolved'
  resolved: ChatResolvedSettings
}
export const chatResolvedEventSchema = z.object({
  phase: z.literal('resolved'),
  resolved: z.object({
    model: z.string(),
    model_label: z.string(),
    provider: z.string(),
    provider_label: z.string(),
    route: z.string(),
    route_label: z.string(),
    thinking: z.enum(['on', 'off']),
    effort: z.string().nullable(),
    effort_label: z.string(),
  }),
})
export interface ChatSettingsDto {
  workspace_profile_id: string
  selection: ChatOverrides | null
  effective_selection: { model: string; thinking: 'on' | 'off'; effort: string | null }
  resolved: ChatResolvedSettings
  controls: {
    thinking: { enabled: boolean; values: Array<'on' | 'off'>; disabled_reason: string | null }
    effort: {
      enabled: boolean
      options: Array<{ value: string; label: string; profile_patch: ThinkingProfileFields }>
      disabled_reason: string | null
    }
  }
}
export const CHAT_RESOLVED_EVENT_JSON_SCHEMA = {
  type: 'object',
  required: ['phase', 'resolved'],
  additionalProperties: false,
  properties: {
    phase: { type: 'string', enum: ['resolved'] },
    resolved: { type: 'object', additionalProperties: true },
  },
} as const
export const CHAT_SETTINGS_JSON_SCHEMA = { type: 'object', additionalProperties: true } as const

const effortLabels: Record<string, string> = {
  minimal: 'Minimal',
  low: 'Niedrig',
  medium: 'Mittel',
  high: 'Hoch',
  xhigh: 'Sehr hoch',
  max: 'Maximal',
}

/** Native declarations come from KM-2, independently of accepted compatibility aliases.
 * A missing declaration is unknown, never a menu manufactured from saved aliases. */
export function nativeEffortEntries(capability: ProviderModelCapability): Array<{
  level: string
  param: ThinkingLevelCapability['param']
  value: string | number
}> {
  const native = (capability as ProviderModelCapability & { providerEffortLevels?: string[] })
    .providerEffortLevels
  return (native ?? []).flatMap((level) => {
    const direct = capability.thinkingLevels?.find(
      (entry) => entry.param === 'reasoning_effort' && entry.value === level
    )
    if (direct) return [{ level, param: direct.param, value: direct.value }]
    // Qwen 3.8's documented native levels bind to the already-declared budgets, never both parameters.
    const budget = ({ low: 4096, medium: 16384, xhigh: 262144 } as Record<string, number>)[level]
    const entry = capability.thinkingLevels?.find(
      (entry) => entry.param === 'thinking_budget' && entry.value === budget
    )
    return entry ? [{ level, param: entry.param, value: entry.value }] : []
  })
}

export function chatThinkingFields(input: {
  fields: ThinkingProfileFields
  capability: ProviderModelCapability
  thinking: 'on' | 'off'
  effort: string | null
}): ThinkingProfileFields {
  const { fields, capability, thinking, effort } = input
  const config = { ...fields.thinking_config }
  delete config.thinking_budget
  const on = thinking === 'on'
  if (
    (on && !supportsThinkingControl(capability)) ||
    (!on && !thinkingCanBeSwitchedOff(capability))
  ) {
    throw new OperationError(
      `Diese Denk-Einstellung wird von ${capability.label} nicht unterstützt.`,
      'CHAT_THINKING_UNAVAILABLE',
      400
    )
  }
  const entry =
    effort === null ? null : nativeEffortEntries(capability).find((entry) => entry.level === effort)
  if (effort !== null && !entry) {
    throw new OperationError(
      `Diese Aufwandstufe wird von ${capability.label} nicht unterstützt.`,
      'CHAT_EFFORT_UNAVAILABLE',
      400
    )
  }
  return {
    thinking_enabled: on && capability.supportsThinking,
    reasoning_enabled: on && capability.supportsReasoning,
    reasoning_effort: on && entry?.param === 'reasoning_effort' ? String(entry.value) : null,
    thinking_config:
      on && entry?.param === 'thinking_budget'
        ? { ...config, thinking_budget: Number(entry.value) }
        : config,
  }
}

export function storedChatEffort(
  fields: ThinkingProfileFields,
  capability: ProviderModelCapability
): string | null {
  const entry = nativeEffortEntries(capability).find((entry) =>
    entry.param === 'reasoning_effort'
      ? entry.value === fields.reasoning_effort
      : entry.value === fields.thinking_config.thinking_budget
  )
  return entry?.level ?? null
}

/** The same profile fields are frozen for execution and displayed as resolved, never as sent. */
export function buildChatSettings(input: {
  workspaceProfileId: string
  selection: ChatOverrides | null
  model: string
  capability: ProviderModelCapability
  fields: ThinkingProfileFields
  thinking: 'on' | 'off'
  effort: string | null
}): { chat_settings: ChatSettingsDto; thinking: ThinkingProfileFields; model: string } {
  const { capability, thinking, effort } = input
  const fields = chatThinkingFields({ ...input, fields: input.fields })
  const supported = supportsThinkingControl(capability)
  const switchable = thinkingCanBeSwitchedOff(capability)
  const entries = nativeEffortEntries(capability)
  const providerLabel =
    listProviderCapabilityGroups().find((group) => group.provider === capability.provider)?.label ??
    capability.provider
  const route =
    capability.provider === 'tokenplan'
      ? 'tokenplan'
      : capability.provider === 'openrouter'
        ? 'openrouter'
        : 'direct'
  const model = resolveWireModelAlias(
    capability.provider,
    capability.nativeModel ?? capability.model
  )
  return {
    model: input.model,
    thinking: fields,
    chat_settings: {
      workspace_profile_id: input.workspaceProfileId,
      selection: input.selection,
      effective_selection: { model: input.model, thinking, effort },
      resolved: {
        model,
        model_label: capability.label,
        provider: capability.provider,
        provider_label: providerLabel,
        route,
        route_label:
          route === 'tokenplan' ? 'Token-Plan' : route === 'openrouter' ? 'OpenRouter' : 'Direkt',
        thinking,
        effort: thinking === 'on' ? effort : null,
        effort_label:
          thinking === 'on' && effort ? (effortLabels[effort] ?? effort) : 'Anbieter-Standard',
      },
      controls: {
        thinking: {
          enabled: supported && switchable,
          values: supported ? (switchable ? ['on', 'off'] : ['on']) : ['off'],
          disabled_reason: !supported
            ? `Denken wird von ${capability.label} nicht unterstützt.`
            : !switchable
              ? `${capability.label} kann Denken nicht ausschalten.`
              : null,
        },
        effort: {
          enabled: thinking === 'on' && entries.length > 0,
          options: entries.map((entry) => ({
            value: entry.level,
            label: effortLabels[entry.level] ?? entry.level,
            profile_patch: chatThinkingFields({
              fields: input.fields,
              capability,
              thinking: 'on',
              effort: entry.level,
            }),
          })),
          disabled_reason:
            thinking === 'off'
              ? 'Aufwand ist nur bei eingeschaltetem Denken verfügbar.'
              : entries.length === 0
                ? `Eine native Aufwandstufe ist für ${capability.label} nicht belegt.`
                : null,
        },
      },
    },
  }
}
