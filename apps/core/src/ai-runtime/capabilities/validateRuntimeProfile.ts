import { getCapabilityByModel, getProviderModelCapability } from './modelRegistry'
import { normalizeProviderKey } from './providerCapabilities'
import { THINKING_BUDGET_CONFIG_KEY } from './thinkingLevel'
import type { ProviderModelCapability } from './types'

export type RuntimeProfileValidationSeverity = 'warning' | 'error'

export interface RuntimeProfileValidationIssue {
  code: string
  severity: RuntimeProfileValidationSeverity
  message: string
  field?: string
}

export interface RuntimeProfileValidationInput {
  provider: string
  model: string
  protocol?: string | null
  max_tokens?: number | null
  temperature?: number | null
  top_p?: number | null
  presence_penalty?: number | null
  frequency_penalty?: number | null
  response_format?: Record<string, unknown> | null
  reasoning_enabled?: boolean | null
  reasoning_effort?: string | null
  thinking_enabled?: boolean | null
  thinking_config?: Record<string, unknown> | null
  tool_mode?: 'none' | 'auto' | 'required' | 'provider_default' | string | null
}

export interface RuntimeProfileValidationResult {
  capability: ProviderModelCapability | null
  normalized: RuntimeProfileValidationInput & {
    provider: string
    protocol: string | null
    tool_mode: 'none' | 'auto' | 'required' | 'provider_default'
  }
  issues: RuntimeProfileValidationIssue[]
  warnings: RuntimeProfileValidationIssue[]
  errors: RuntimeProfileValidationIssue[]
  disabled_parameters: string[]
  valid: boolean
}

function hasJsonResponseFormat(value: Record<string, unknown> | null | undefined): boolean {
  if (!value || Object.keys(value).length === 0) return false
  const type = typeof value.type === 'string' ? value.type : ''
  return type.includes('json') || JSON.stringify(value).toLowerCase().includes('json')
}

export function validateRuntimeProfile(
  input: RuntimeProfileValidationInput
): RuntimeProfileValidationResult {
  const issues: RuntimeProfileValidationIssue[] = []
  const provider = normalizeProviderKey(input.provider)
  const toolMode =
    input.tool_mode === 'none' ||
    input.tool_mode === 'auto' ||
    input.tool_mode === 'required' ||
    input.tool_mode === 'provider_default'
      ? input.tool_mode
      : 'auto'

  if (!provider) {
    issues.push({
      code: 'PROVIDER_UNKNOWN',
      severity: 'error',
      field: 'provider',
      message: `Unknown AI provider "${input.provider}".`,
    })
  }

  const capability = provider && input.model
    ? getProviderModelCapability({ provider, model: input.model }) ?? getCapabilityByModel(input.model)
    : null

  if (capability && provider && capability.provider !== provider) {
    issues.push({
      code: 'PROVIDER_MISMATCH',
      severity: 'error',
      field: 'provider',
      message: `Model "${input.model}" belongs to provider "${capability.provider}", not "${provider}".`,
    })
  }

  if (provider && !capability) {
    issues.push({
      code: 'MODEL_UNKNOWN',
      severity: 'error',
      field: 'model',
      message: `Model "${input.model}" is not in the capability registry for provider "${provider}".`,
    })
  }

  const normalized = {
    ...input,
    provider: provider ?? input.provider,
    protocol: capability?.protocol ?? input.protocol ?? null,
    tool_mode: toolMode,
  }

  const disabledParameters: string[] = []

  if (capability) {
    if (capability.nativeModel && input.model !== capability.model) {
      issues.push({ code: 'MODEL_SELECTION_ID_REQUIRED', severity: 'error', field: 'model',
        message: `Use the exact selectable model id "${capability.model}"; "${input.model}" is a wire id, not a provider binding.` })
    }
    if (!capability.capabilitiesUnknown && capability.supportsThinking && capability.supportedThinkingModes.length === 1 &&
      capability.supportedThinkingModes[0] === 'enabled' && input.thinking_enabled === false) {
      issues.push({ code: 'THINKING_CANNOT_BE_DISABLED', severity: 'error', field: 'thinking_enabled',
        message: `Model "${capability.model}" is thinking-only; Off is not supported.` })
    }
    if (input.protocol && input.protocol !== capability.protocol) {
      issues.push({
        code: 'PROTOCOL_MISMATCH',
        severity: 'error',
        field: 'protocol',
        message: `Protocol "${input.protocol}" does not match ${capability.model}, which uses "${capability.protocol}".`,
      })
    }

    if (capability.deprecated) {
      issues.push({
        code: 'MODEL_DEPRECATED',
        severity: 'warning',
        field: 'model',
        message: capability.deprecatedReason || `Model "${capability.model}" is deprecated.`,
      })
    }

    if (!capability.capabilitiesUnknown && input.thinking_enabled && !capability.supportsThinking) {
      issues.push({
        code: 'UNSUPPORTED_THINKING',
        severity: 'error',
        field: 'thinking_enabled',
        message: `Model "${capability.model}" does not support thinking in SARA's current runtime registry.`,
      })
    }

    if (!capability.capabilitiesUnknown && input.reasoning_enabled && !capability.supportsReasoning) {
      issues.push({
        code: 'UNSUPPORTED_REASONING',
        severity: 'error',
        field: 'reasoning_enabled',
        message: `Model "${capability.model}" does not support reasoning in SARA's current runtime registry.`,
      })
    }

    if (
      !capability.capabilitiesUnknown &&
      input.reasoning_enabled &&
      input.reasoning_effort &&
      capability.supportedReasoningEfforts.length > 0 &&
      !capability.supportedReasoningEfforts.includes(input.reasoning_effort)
    ) {
      issues.push({
        code: 'UNSUPPORTED_REASONING_EFFORT',
        severity: 'error',
        field: 'reasoning_effort',
        message: `Reasoning effort "${input.reasoning_effort}" is not supported by "${capability.model}".`,
      })
    }

    const rawBudget = input.thinking_config?.[THINKING_BUDGET_CONFIG_KEY]
    if (rawBudget !== undefined && rawBudget !== null) {
      const declared = capability.thinkingBudget
      if (!declared) {
        if (!capability.capabilitiesUnknown) {
          issues.push({
            code: 'UNSUPPORTED_THINKING_BUDGET',
            severity: 'warning',
            field: 'thinking_config',
            message: `Model "${capability.model}" has no documented thinking budget; the value is not sent.`,
          })
        }
      } else if (
        typeof rawBudget !== 'number' ||
        !Number.isInteger(rawBudget) ||
        rawBudget < (declared.min ?? 0) ||
        (declared.max !== undefined && rawBudget > declared.max)
      ) {
        issues.push({
          code: 'THINKING_BUDGET_OUT_OF_RANGE',
          severity: 'error',
          field: 'thinking_config',
          message:
            declared.max !== undefined
              ? `Thinking budget for "${capability.model}" must be a whole number from ${declared.min ?? 0} to ${declared.max} tokens (the provider's documented range).`
              : `Thinking budget for "${capability.model}" must be a whole number of tokens, at least ${declared.min ?? 0}.`,
        })
      }
    }

    if (input.thinking_enabled) {
      for (const param of capability.disabledParamsWhenThinking) {
        const value = input[param]
        if (value !== null && value !== undefined) {
          disabledParameters.push(param)
          issues.push({
            code: 'SAMPLING_DISABLED_WHEN_THINKING',
            severity: 'warning',
            field: param,
            message: `${param} is ignored/disabled when thinking is enabled for "${capability.model}".`,
          })
        }
      }
    }

    if (!capability.capabilitiesUnknown && toolMode !== 'none' && !capability.supportsTools) {
      issues.push({
        code: 'UNSUPPORTED_TOOLS',
        severity: 'error',
        field: 'tool_mode',
        message: `Model "${capability.model}" does not support tools in the current registry.`,
      })
    }

    if (!capability.capabilitiesUnknown && toolMode === 'required' && !capability.supportsToolChoice) {
      issues.push({
        code: 'TOOL_CHOICE_UNSUPPORTED',
        severity: 'error',
        field: 'tool_mode',
        message: `Tool mode "required" needs tool_choice support, which "${capability.model}" does not provide in the current runtime.`,
      })
    }

    if (
      (input.thinking_enabled || input.reasoning_enabled) &&
      toolMode !== 'none' &&
      capability.requiresReasoningReplayForToolCalls &&
      !capability.preservesNativeToolTranscript
    ) {
      issues.push({
        code: 'TOOLS_REQUIRE_NATIVE_TRANSCRIPT_REPLAY',
        severity: 'warning',
        field: input.thinking_enabled ? 'thinking_enabled' : 'reasoning_enabled',
        message:
          'Thinking or reasoning cannot be safely continued across tool calls for this provider. SARA will disable thinking/reasoning for tool turns and keep it available for non-tool turns.',
      })
    }

    if (
      !capability.capabilitiesUnknown &&
      hasJsonResponseFormat(input.response_format) &&
      !capability.supportsResponseFormatJson &&
      !capability.supportsStructuredOutput
    ) {
      issues.push({
        code: 'JSON_RESPONSE_FORMAT_UNSUPPORTED',
        severity: 'error',
        field: 'response_format',
        message: `Model "${capability.model}" does not support JSON response formatting in the current registry.`,
      })
    }
  }

  const warnings = issues.filter((issue) => issue.severity === 'warning')
  const errors = issues.filter((issue) => issue.severity === 'error')

  return {
    capability,
    normalized,
    issues,
    warnings,
    errors,
    disabled_parameters: disabledParameters,
    valid: errors.length === 0,
  }
}
