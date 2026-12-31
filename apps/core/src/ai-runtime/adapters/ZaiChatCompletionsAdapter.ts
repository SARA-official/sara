import { toolCallNormalizer, toolSchemaCompiler } from '../tools'
import { validateProviderProtocolState } from '../messages'
import type { AIProviderAdapter } from '../gateway/AIProviderAdapter'
import type { ResolvedRuntimeProfile } from '../profiles'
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
  buildSamplingParams,
  openAIStyleMessages,
  parsedAssistant,
  resolveStopReason,
  stopReasonFromOpenAI,
  truncationSummary,
  toolChoiceParam,
  usageFromOpenAIStyle,
} from './shared'
import { toolResultBuilder } from '../tools'

export class ZaiChatCompletionsAdapter implements AIProviderAdapter {
  readonly provider = 'zai'
  readonly protocol = 'zai_chat_completions'

  compileTools(input: CompileToolsInput): unknown[] {
    return toolSchemaCompiler.compileForZaiChat(input.tools)
  }

  /**
   * The thinking parameters this profile's model declares — and nothing else.
   *
   * This adapter used to read only the profile row: `thinking_enabled` put `thinking` on the
   * wire and `reasoning_enabled` put `reasoning_effort` there, whatever the registry said about
   * the model. The registry declares `glm-4.5` with thinkingParamLocation and
   * reasoningParamLocation 'none', so the only thing between a stored flag and an undeclared
   * wire parameter was the settings page disabling its switch — a profile row edited any other
   * way went straight through (finding F57). The capability entry is the gate now, the same way
   * the OpenAI and DeepSeek adapters gate theirs.
   */
  private reasoningParams(profile: ResolvedRuntimeProfile): Record<string, unknown> {
    const runtime = profile.profile
    const capability = profile.capability
    const params: Record<string, unknown> = {}
    if (capability.thinkingParamLocation === 'thinking' && runtime.thinking_enabled) {
      params.thinking =
        runtime.thinking_config && Object.keys(runtime.thinking_config).length > 0
          ? runtime.thinking_config
          : { type: 'enabled' }
    }
    if (
      capability.reasoningParamLocation === 'reasoning_effort' &&
      runtime.reasoning_enabled &&
      runtime.reasoning_effort
    ) {
      params.reasoning_effort = runtime.reasoning_effort
    }
    return params
  }

  buildInitialRequest(input: BuildProviderRequestInput): ProviderRequest {
    const profile = input.profile.profile
    const request: Record<string, unknown> = {
      model: profile.model,
      messages: openAIStyleMessages(input.messages),
      ...buildSamplingParams(input.profile),
    }
    Object.assign(request, this.reasoningParams(input.profile))
    if (input.response_format && Object.keys(input.response_format).length > 0) {
      request.response_format = input.response_format
    }
    if (input.tool_mode !== 'none' && input.tools.length > 0) {
      request.tools = this.compileTools({ tools: input.tools, profile: input.profile })
      Object.assign(request, toolChoiceParam(input.profile, input.tool_mode))
    }
    return this.providerRequest(request)
  }

  parseResponse(input: ParseProviderResponseInput): ParsedProviderResponse {
    const raw = asRecord(input.raw_response)
    const choice = asRecord(asArray(raw.choices)[0])
    const message = asRecord(choice.message)
    const finalText = typeof message.content === 'string' ? message.content : ''
    const providerStopReason = stopReasonFromOpenAI(choice.finish_reason)
    const outputTruncated = providerStopReason === 'length'
    const toolCalls = toolCallNormalizer.fromZaiChat(message, { outputTruncated })
    const protocolState = {
      provider: this.provider,
      protocol: this.protocol,
      zai_reasoning_state: message.reasoning_content || message.reasoning || undefined,
    }
    const assistant = parsedAssistant({
      provider: this.provider,
      protocol: this.protocol,
      finalText,
      toolCalls,
      protocolState,
    })
    return {
      assistant_message: assistant,
      stop_reason: resolveStopReason(providerStopReason, toolCalls.length),
      tool_calls: toolCalls,
      final_text: finalText,
      usage: usageFromOpenAIStyle(raw),
      protocol_state: protocolState,
      raw_response_summary: {
        id: raw.id,
        model: raw.model,
        choice_count: asArray(raw.choices).length,
        finish_reason: choice.finish_reason,
        tool_call_count: toolCalls.length,
        ...truncationSummary(outputTruncated, toolCalls.length),
        has_reasoning_state: protocolState.zai_reasoning_state !== undefined,
      },
    }
  }

  buildToolResultContinuation(input: BuildToolResultContinuationInput): ProviderRequest {
    const messages = [
      ...input.previous_messages,
      input.assistant_message_with_tool_calls,
      ...toolResultBuilder.toCanonicalToolMessages(input.tool_results),
    ]
    const request: Record<string, unknown> = {
      model: input.profile.profile.model,
      messages: openAIStyleMessages(messages),
      ...buildSamplingParams(input.profile),
    }
    Object.assign(request, this.reasoningParams(input.profile))
    if (input.profile.profile.tool_mode !== 'none' && input.tools.length > 0) {
      request.tools = this.compileTools({ tools: input.tools, profile: input.profile })
      Object.assign(request, toolChoiceParam(input.profile, input.profile.profile.tool_mode))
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
        has_thinking: Boolean(request.thinking),
      },
    }
  }
}
