import { toolCallNormalizer, toolResultBuilder, toolSchemaCompiler } from '../tools'
import { validateProviderProtocolState } from '../messages'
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
  buildSamplingParams,
  openAIStyleMessages,
  parsedAssistant,
  resolveStopReason,
  stopReasonFromOpenAI,
  truncationSummary,
  toolChoiceParam,
  usageFromOpenAIStyle,
} from './shared'

const OPENROUTER_PROVIDER_ROUTING = {
  only: ['novita'],
  quantizations: ['fp8'],
  allow_fallbacks: false,
  require_parameters: true,
}

function openRouterReasoning(input: BuildProviderRequestInput | BuildToolResultContinuationInput) {
  const profile = input.profile.profile
  if (!profile.reasoning_enabled) return null
  return {
    enabled: true,
    ...(profile.reasoning_effort ? { effort: profile.reasoning_effort } : {}),
    exclude: true,
  }
}

export class OpenRouterChatCompletionsAdapter implements AIProviderAdapter {
  readonly provider = 'openrouter'
  readonly protocol = 'openrouter_chat_completions'

  compileTools(input: CompileToolsInput): unknown[] {
    return toolSchemaCompiler.compileForOpenAIChat(input.tools)
  }

  buildInitialRequest(input: BuildProviderRequestInput): ProviderRequest {
    const reasoning = openRouterReasoning(input)
    const request: Record<string, unknown> = {
      model: input.profile.profile.model,
      messages: openAIStyleMessages(input.messages),
      provider: OPENROUTER_PROVIDER_ROUTING,
      ...buildSamplingParams(input.profile),
      ...(reasoning ? { reasoning } : {}),
      ...(input.response_format && Object.keys(input.response_format).length > 0
        ? { response_format: input.response_format }
        : {}),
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
    const toolCalls = toolCallNormalizer.fromOpenAIChat(message, { outputTruncated })
    const stopReason = resolveStopReason(providerStopReason, toolCalls.length)
    const assistant = parsedAssistant({
      provider: this.provider,
      protocol: this.protocol,
      finalText,
      toolCalls,
      protocolState: { provider: this.provider, protocol: this.protocol },
    })
    return {
      assistant_message: assistant,
      stop_reason: stopReason,
      tool_calls: toolCalls,
      final_text: finalText,
      usage: usageFromOpenAIStyle(raw),
      protocol_state: assistant.protocol_state,
      raw_response_summary: {
        id: raw.id,
        model: raw.model,
        choice_count: asArray(raw.choices).length,
        finish_reason: choice.finish_reason,
        tool_call_count: toolCalls.length,
        ...truncationSummary(outputTruncated, toolCalls.length),
      },
    }
  }

  buildToolResultContinuation(input: BuildToolResultContinuationInput): ProviderRequest {
    const messages = [
      ...input.previous_messages,
      input.assistant_message_with_tool_calls,
      ...toolResultBuilder.toCanonicalToolMessages(input.tool_results),
    ]
    const reasoning = openRouterReasoning(input)
    const request: Record<string, unknown> = {
      model: input.profile.profile.model,
      messages: openAIStyleMessages(messages),
      provider: OPENROUTER_PROVIDER_ROUTING,
      ...buildSamplingParams(input.profile),
      ...(reasoning ? { reasoning } : {}),
    }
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
        response_format: request.response_format,
        provider: request.provider,
        has_reasoning: Boolean(request.reasoning),
      },
    }
  }
}
