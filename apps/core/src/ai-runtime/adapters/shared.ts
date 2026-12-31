import { resolveRequestOutputLimit } from '../capabilities/outputLimit'
import type { ResolvedRuntimeProfile } from '../profiles'
import {
  textBlock,
  textContent,
  type SaraAssistantMessage,
  type SaraContentBlock,
  type SaraImageBlock,
  type SaraModelMessage,
  type SaraReasoningProtocolState,
  type SaraToolCall,
} from '../messages'
import type { SaraToolExecutionResult } from '../tools'

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

export function usageFromOpenAIStyle(raw: unknown) {
  const usage = asRecord(asRecord(raw).usage)
  const prompt = usage.prompt_tokens
  const completion = usage.completion_tokens
  const total = usage.total_tokens
  const completionDetails = asRecord(usage.completion_tokens_details)
  const reasoning = completionDetails.reasoning_tokens
  return {
    input_tokens: typeof prompt === 'number' ? prompt : undefined,
    output_tokens: typeof completion === 'number' ? completion : undefined,
    reasoning_tokens: typeof reasoning === 'number' ? reasoning : undefined,
    total_tokens: typeof total === 'number' ? total : undefined,
  }
}

export function stopReasonFromOpenAI(
  value: unknown
): 'final' | 'tool_calls' | 'length' | 'content_filter' | 'error' | 'unknown' {
  switch (value) {
    case 'stop':
      return 'final'
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls'
    case 'length':
      return 'length'
    case 'content_filter':
      return 'content_filter'
    default:
      return 'unknown'
  }
}

export type SaraProviderStopReason = ReturnType<typeof stopReasonFromOpenAI>

/**
 * Issue 2078. A response that hit the output limit reports `length` even when it carries tool
 * calls. The adapters used to answer `tool_calls` whenever any call was present, which hid the
 * cut from every reader and let a half-written call be dispatched as if it were complete.
 * `length` is the only reason that outranks the presence of tool calls.
 */
export function resolveStopReason(
  providerStopReason: SaraProviderStopReason,
  toolCallCount: number
): SaraProviderStopReason {
  if (providerStopReason === 'length') return 'length'
  return toolCallCount > 0 ? 'tool_calls' : providerStopReason
}

/**
 * The two fields a trace reader needs to see the cut without re-deriving it: whether the
 * provider stopped at the output limit, and how many tool calls that left refused.
 */
export function truncationSummary(
  outputTruncated: boolean,
  toolCallCount: number
): { output_truncated: boolean; truncated_tool_call_count: number } {
  return {
    output_truncated: outputTruncated,
    truncated_tool_call_count: outputTruncated ? toolCallCount : 0,
  }
}

export function imageDataUrl(image: SaraImageBlock): string {
  return `data:${image.media_type};base64,${image.data}`
}

function openAIUserContent(content: SaraContentBlock[]): string | unknown[] {
  if (!content.some((block) => block.type === 'image')) return textContent(content)

  return content.flatMap<unknown>((block) => {
    if (block.type === 'text') return [{ type: 'text', text: block.text }]
    if (block.type === 'image') {
      return [{ type: 'image_url', image_url: { url: imageDataUrl(block) } }]
    }
    return []
  })
}

export function openAIStyleMessages(
  messages: SaraModelMessage[],
  options: {
    includeDeepSeekReasoning?: boolean
    includeQwenReasoning?: boolean
    allowExplicitEmptyDeepSeekReasoning?: boolean
  } = {}
): unknown[] {
  return messages.map((message) => {
    switch (message.role) {
      case 'system':
        return { role: message.role, content: textContent(message.content) }
      case 'user':
        return { role: message.role, content: openAIUserContent(message.content) }
      case 'tool':
        return {
          role: 'tool',
          tool_call_id: message.tool_call_id,
          content: message.content,
        }
      case 'assistant': {
        const output: Record<string, unknown> = {
          role: 'assistant',
          content: textContent(message.content) || null,
        }
        if (message.tool_calls?.length) {
          output.tool_calls = message.tool_calls.map((call) => ({
            id: call.provider_call_id || call.id,
            type: 'function',
            function: {
              name: call.name,
              arguments: call.raw_arguments_text || JSON.stringify(call.arguments_json || {}),
            },
          }))
        }
        const deepseek = message.protocol_state?.deepseek_reasoning_content
        if (
          options.includeDeepSeekReasoning &&
          (deepseek || (options.allowExplicitEmptyDeepSeekReasoning && deepseek === ''))
        ) {
          output.reasoning_content = deepseek
        }
        if (
          options.includeQwenReasoning &&
          typeof message.protocol_state?.qwen_reasoning_content === 'string'
        ) {
          output.reasoning_content = message.protocol_state.qwen_reasoning_content
        }
        return output
      }
      default:
        return message
    }
  })
}

export function buildSamplingParams(profile: ResolvedRuntimeProfile): Record<string, unknown> {
  const runtime = profile.profile
  const disabled = new Set(
    runtime.thinking_enabled ? profile.capability.disabledParamsWhenThinking : []
  )
  const params: Record<string, unknown> = {}
  // No SARA default: the owner's limit, or the model's documented maximum where the provider would
  // otherwise apply a lower one, or nothing at all (see capabilities/outputLimit.ts).
  const outputLimit = resolveRequestOutputLimit({
    explicit: runtime.max_tokens,
    capability: profile.capability,
  })
  if (outputLimit.maxTokens !== null) params.max_tokens = outputLimit.maxTokens
  if (
    !disabled.has('temperature') &&
    runtime.temperature !== null &&
    runtime.temperature !== undefined
  ) {
    params.temperature = runtime.temperature
  }
  if (!disabled.has('top_p') && runtime.top_p !== null && runtime.top_p !== undefined) {
    params.top_p = runtime.top_p
  }
  if (
    !disabled.has('presence_penalty') &&
    runtime.presence_penalty !== null &&
    runtime.presence_penalty !== undefined
  ) {
    params.presence_penalty = runtime.presence_penalty
  }
  if (
    !disabled.has('frequency_penalty') &&
    runtime.frequency_penalty !== null &&
    runtime.frequency_penalty !== undefined
  ) {
    params.frequency_penalty = runtime.frequency_penalty
  }
  return params
}

export function toolChoiceParam(
  profile: ResolvedRuntimeProfile,
  toolMode: string
): Record<string, unknown> {
  if (toolMode === 'provider_default' || toolMode === 'none') return {}
  if (toolMode === 'required' && profile.capability.supportsToolChoice) {
    return { tool_choice: 'required' }
  }
  if (toolMode === 'auto' && profile.capability.supportsToolChoice) {
    return { tool_choice: 'auto' }
  }
  return {}
}

export function parsedAssistant(input: {
  provider: string
  protocol: string
  finalText: string
  toolCalls: SaraToolCall[]
  protocolState?: SaraReasoningProtocolState
}): SaraAssistantMessage {
  return {
    role: 'assistant',
    content: input.finalText ? [textBlock(input.finalText)] : [],
    tool_calls: input.toolCalls.length > 0 ? input.toolCalls : undefined,
    protocol_state: input.protocolState,
  }
}

export function summarizeToolResults(results: SaraToolExecutionResult[]): Record<string, unknown> {
  return {
    count: results.length,
    statuses: results.map((result) => ({
      tool_call_id: result.tool_call_id,
      tool_name: result.tool_name,
      status: result.status,
      error_code: result.error?.code,
    })),
  }
}
