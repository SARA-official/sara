import { requireRequestOutputLimit } from '../capabilities/outputLimit'
import { toolCallNormalizer, toolResultBuilder, toolSchemaCompiler } from '../tools'
import { textContent, validateProviderProtocolState, type SaraModelMessage } from '../messages'
import type { AIProviderAdapter } from '../gateway/AIProviderAdapter'
import type {
  BuildProviderRequestInput,
  BuildToolResultContinuationInput,
  CompileToolsInput,
  ParsedProviderResponse,
  ParseProviderResponseInput,
  ProviderRequest,
  ValidateProtocolStateInput,
} from '../gateway/types'
import {
  asArray,
  asRecord,
  parsedAssistant,
  resolveStopReason,
  truncationSummary,
} from './shared'

function anthropicSystem(messages: SaraModelMessage[]): string | undefined {
  return (
    messages
      .filter((message) => message.role === 'system')
      .map((message) => textContent(message.content))
      .filter(Boolean)
      .join('\n\n') || undefined
  )
}

function anthropicMessages(messages: SaraModelMessage[]): unknown[] {
  const output: unknown[] = []
  for (const message of messages) {
    if (message.role === 'system') continue
    if (message.role === 'assistant') {
      const protocolState = message.protocol_state
      const content = [
        ...asArray(protocolState?.anthropic_thinking_blocks),
        ...asArray(protocolState?.anthropic_redacted_thinking_blocks),
        ...message.content.map((block) => ({ type: 'text', text: block.text })),
        ...(message.tool_calls || []).map((call) => ({
          type: 'tool_use',
          id: call.provider_call_id || call.id,
          name: call.name,
          input: call.arguments_json,
        })),
      ]
      output.push({
        role: 'assistant',
        content,
      })
      continue
    }
    if (message.role === 'tool') {
      output.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: message.tool_call_id,
            content: message.content,
            is_error: message.is_error === true || undefined,
          },
        ],
      })
      continue
    }
    output.push({
      role: message.role,
      content: message.content.map((block) => {
        if (block.type === 'text') return { type: 'text', text: block.text }
        if (block.type === 'image') {
          return {
            type: 'image',
            source: {
              type: 'base64',
              media_type: block.media_type,
              data: block.data,
            },
          }
        }
        return {
          type: 'tool_result',
          tool_use_id: block.tool_call_id,
          content: block.content,
          is_error: block.is_error === true || undefined,
        }
      }),
    })
  }
  return output
}

/** Claude 4.7+ reject budget_tokens (400) and take {type:'adaptive'} (Anthropic extended-thinking docs). */
function anthropicDefaultThinking(capability: { anthropicThinkingType?: 'adaptive' | 'enabled' }): Record<string, unknown> {
  return capability.anthropicThinkingType === 'adaptive' ? { type: 'adaptive' } : { type: 'enabled', budget_tokens: 1024 }
}

/** Effort sits at output_config.effort (https://platform.claude.com/docs/en/build-with-claude/effort). */
function anthropicEffortParams(
  capability: { reasoningParamLocation: string; supportedReasoningEfforts: string[] },
  runtime: { reasoning_enabled?: boolean | null; reasoning_effort?: string | null }
): Record<string, unknown> {
  if (capability.reasoningParamLocation !== 'reasoning_effort' || !runtime.reasoning_enabled || !runtime.reasoning_effort) return {}
  if (!capability.supportedReasoningEfforts.includes(runtime.reasoning_effort)) return {}
  return { output_config: { effort: runtime.reasoning_effort } }
}

export class AnthropicMessagesAdapter implements AIProviderAdapter {
  readonly provider = 'anthropic'
  readonly protocol = 'anthropic_messages'

  compileTools(input: CompileToolsInput): unknown[] {
    return toolSchemaCompiler.compileForAnthropicMessages(input.tools)
  }

  buildInitialRequest(input: BuildProviderRequestInput): ProviderRequest {
    const profile = input.profile.profile
    const wireModel = input.profile.capability.nativeModel ?? profile.model
    const request: Record<string, unknown> = {
      model: wireModel,
      // The Messages API rejects a request without max_tokens. The owner's limit wins; otherwise the
      // model's documented maximum is sent. There is no built-in fallback number any more.
      max_tokens: requireRequestOutputLimit({
        explicit: profile.max_tokens,
        capability: input.profile.capability,
        model: wireModel,
      }),
      messages: anthropicMessages(input.messages),
    }
    const system = anthropicSystem(input.messages)
    if (system) request.system = system
    if (profile.thinking_enabled) {
      request.thinking =
        profile.thinking_config && Object.keys(profile.thinking_config).length > 0
          ? profile.thinking_config
          : anthropicDefaultThinking(input.profile.capability)
    }
    Object.assign(request, anthropicEffortParams(input.profile.capability, profile))
    if (input.tool_mode !== 'none' && input.tools.length > 0) {
      request.tools = this.compileTools({ tools: input.tools, profile: input.profile })
    }
    return this.providerRequest(request)
  }

  parseResponse(input: ParseProviderResponseInput): ParsedProviderResponse {
    const raw = asRecord(input.raw_response)
    const content = asArray(raw.content)
    const finalText = content
      .filter((block) => asRecord(block).type === 'text')
      .map((block) => String(asRecord(block).text || ''))
      .join('\n')
      .trim()
    // Claude 4.5+ can accept a combined budget above the window, then stop at its edge.
    // https://platform.claude.com/docs/en/build-with-claude/context-windows
    const outputTruncated = raw.stop_reason === 'max_tokens' || raw.stop_reason === 'model_context_window_exceeded'
    const toolCalls = toolCallNormalizer.fromAnthropicMessages(content, { outputTruncated })
    const thinkingBlocks = content.filter((block) => asRecord(block).type === 'thinking')
    const redactedThinkingBlocks = content.filter(
      (block) => asRecord(block).type === 'redacted_thinking'
    )
    const protocolState = {
      provider: this.provider,
      protocol: this.protocol,
      anthropic_thinking_blocks: thinkingBlocks.length > 0 ? thinkingBlocks : undefined,
      anthropic_redacted_thinking_blocks:
        redactedThinkingBlocks.length > 0 ? redactedThinkingBlocks : undefined,
    }
    const assistant = parsedAssistant({
      provider: this.provider,
      protocol: this.protocol,
      finalText,
      toolCalls,
      protocolState,
    })
    const usage = asRecord(raw.usage)
    return {
      assistant_message: assistant,
      stop_reason: resolveStopReason(outputTruncated ? 'length' : 'final', toolCalls.length),
      tool_calls: toolCalls,
      final_text: finalText,
      usage: {
        input_tokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined,
        output_tokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined,
        total_tokens:
          typeof usage.input_tokens === 'number' || typeof usage.output_tokens === 'number'
            ? Number(usage.input_tokens || 0) + Number(usage.output_tokens || 0)
            : undefined,
      },
      protocol_state: protocolState,
      raw_response_summary: {
        id: raw.id,
        model: raw.model,
        stop_reason: raw.stop_reason,
        content_block_count: content.length,
        tool_call_count: toolCalls.length,
        ...truncationSummary(outputTruncated, toolCalls.length),
        thinking_block_count: thinkingBlocks.length + redactedThinkingBlocks.length,
      },
    }
  }

  buildToolResultContinuation(input: BuildToolResultContinuationInput): ProviderRequest {
    const validation = validateProviderProtocolState({
      profile: input.profile,
      messages: input.previous_messages,
      assistant_message_with_tool_calls: input.assistant_message_with_tool_calls,
      next_action: 'tool_continuation',
    })
    if (!validation.ok) {
      throw new Error(validation.errors.map((error) => error.message).join('; '))
    }
    const wireModel = input.profile.capability.nativeModel ?? input.profile.profile.model
    const request: Record<string, unknown> = {
      model: wireModel,
      max_tokens: requireRequestOutputLimit({
        explicit: input.profile.profile.max_tokens,
        capability: input.profile.capability,
        model: wireModel,
      }),
      messages: [
        ...anthropicMessages([...input.previous_messages, input.assistant_message_with_tool_calls]),
        {
          role: 'user',
          content: toolResultBuilder.toAnthropicToolResultBlocks(input.tool_results),
        },
      ],
    }
    const system = anthropicSystem(input.previous_messages)
    if (system) request.system = system
    if (input.profile.profile.thinking_enabled) {
      request.thinking =
        input.profile.profile.thinking_config &&
        Object.keys(input.profile.profile.thinking_config).length > 0
          ? input.profile.profile.thinking_config
          : anthropicDefaultThinking(input.profile.capability)
    }
    Object.assign(request, anthropicEffortParams(input.profile.capability, input.profile.profile))
    if (input.profile.profile.tool_mode !== 'none' && input.tools.length > 0) {
      request.tools = this.compileTools({ tools: input.tools, profile: input.profile })
    }
    return this.providerRequest(request)
  }

  validateProtocolState(input: ValidateProtocolStateInput) {
    return validateProviderProtocolState({ ...input })
  }

  private providerRequest(request: Record<string, unknown>): ProviderRequest {
    return {
      provider: this.provider,
      protocol: this.protocol,
      request,
      sanitized_request_summary: {
        model: request.model,
        message_count: Array.isArray(request.messages) ? request.messages.length : 0,
        tool_count: Array.isArray(request.tools) ? request.tools.length : 0,
        has_system: Boolean(request.system),
        has_thinking: Boolean(request.thinking),
      },
    }
  }
}
