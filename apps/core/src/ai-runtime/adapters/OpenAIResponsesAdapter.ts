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
import { asArray, asRecord, imageDataUrl, parsedAssistant, truncationSummary } from './shared'
import { textContent, type SaraModelMessage } from '../messages'

function toResponsesInput(messages: SaraModelMessage[]): unknown[] {
  const items: unknown[] = []
  for (const message of messages) {
    if (message.role === 'tool') {
      items.push({
        type: 'function_call_output',
        call_id: message.tool_call_id,
        output: message.content,
      })
      continue
    }
    if (message.role === 'user' && message.content.some((block) => block.type === 'image')) {
      const content = message.content.flatMap<unknown>((block) => {
        if (block.type === 'text') return [{ type: 'input_text', text: block.text }]
        if (block.type === 'image') {
          return [{ type: 'input_image', image_url: imageDataUrl(block) }]
        }
        return []
      })
      items.push({ role: message.role, content })
      continue
    }
    const content = textContent(message.content)
    if (content) {
      items.push({ role: message.role, content })
    }
    if (message.role === 'assistant' && message.tool_calls?.length) {
      for (const call of message.tool_calls) {
        items.push({
          type: 'function_call',
          call_id: call.provider_call_id || call.id,
          name: call.name,
          arguments: call.raw_arguments_text || JSON.stringify(call.arguments_json || {}),
        })
      }
    }
  }
  return items
}

function outputText(raw: Record<string, unknown>): string {
  if (typeof raw.output_text === 'string') return raw.output_text
  return asArray(raw.output)
    .flatMap((item) => asArray(asRecord(item).content))
    .filter((block) => asRecord(block).type === 'output_text')
    .map((block) => String(asRecord(block).text || ''))
    .join('\n')
    .trim()
}

export class OpenAIResponsesAdapter implements AIProviderAdapter {
  readonly provider = 'openai'
  readonly protocol = 'openai_responses'

  compileTools(input: CompileToolsInput): unknown[] {
    return toolSchemaCompiler.compileForOpenAIResponses(input.tools)
  }

  buildInitialRequest(input: BuildProviderRequestInput): ProviderRequest {
    const profile = input.profile.profile
    const request: Record<string, unknown> = {
      model: profile.model,
      input: toResponsesInput(input.messages),
    }
    if (profile.max_tokens) request.max_output_tokens = profile.max_tokens
    if (profile.reasoning_enabled) {
      request.reasoning = {
        effort: profile.reasoning_effort || 'medium',
      }
    }
    if (input.response_format && Object.keys(input.response_format).length > 0) {
      request.text = { format: input.response_format }
    }
    if (input.tool_mode !== 'none' && input.tools.length > 0) {
      request.tools = this.compileTools({ tools: input.tools, profile: input.profile })
    }
    return this.providerRequest(request)
  }

  parseResponse(input: ParseProviderResponseInput): ParsedProviderResponse {
    const raw = asRecord(input.raw_response)
    const incompleteDetails = asRecord(raw.incomplete_details)
    const outputTruncated =
      raw.status === 'incomplete' && incompleteDetails.reason === 'max_output_tokens'
    const toolCalls = toolCallNormalizer.fromOpenAIResponses(raw, { outputTruncated })
    const finalText = outputText(raw)
    const reasoningItems = asArray(raw.output).filter((item) => asRecord(item).type === 'reasoning')
    const protocolState = {
      provider: this.provider,
      protocol: this.protocol,
      openai_response_id: typeof raw.id === 'string' ? raw.id : undefined,
      openai_reasoning_items: reasoningItems.length > 0 ? reasoningItems : undefined,
    }
    const assistant = parsedAssistant({
      provider: this.provider,
      protocol: this.protocol,
      finalText,
      toolCalls,
      protocolState,
    })
    const usage = asRecord(raw.usage)
    const stopReason = outputTruncated
      ? 'length'
      : toolCalls.length > 0
        ? 'tool_calls'
        : raw.status === 'completed'
          ? 'final'
          : raw.status === 'failed'
            ? 'error'
            : 'unknown'
    return {
      assistant_message: assistant,
      stop_reason: stopReason,
      tool_calls: toolCalls,
      final_text: finalText,
      usage: {
        input_tokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined,
        output_tokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined,
        reasoning_tokens:
          typeof asRecord(usage.output_tokens_details).reasoning_tokens === 'number'
            ? (asRecord(usage.output_tokens_details).reasoning_tokens as number)
            : undefined,
        total_tokens: typeof usage.total_tokens === 'number' ? usage.total_tokens : undefined,
      },
      protocol_state: protocolState,
      raw_response_summary: {
        id: raw.id,
        model: raw.model,
        output_count: asArray(raw.output).length,
        tool_call_count: toolCalls.length,
        ...truncationSummary(outputTruncated, toolCalls.length),
        reasoning_item_count: reasoningItems.length,
      },
    }
  }

  buildToolResultContinuation(input: BuildToolResultContinuationInput): ProviderRequest {
    const outputs = toolResultBuilder.toOpenAIResponsesFunctionOutputs(input.tool_results)
    const request: Record<string, unknown> = {
      model: input.profile.profile.model,
      input: outputs,
    }
    const responseId = input.assistant_message_with_tool_calls.protocol_state?.openai_response_id
    if (responseId) request.previous_response_id = responseId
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
        input_count: Array.isArray(request.input) ? request.input.length : 0,
        tool_count: Array.isArray(request.tools) ? request.tools.length : 0,
        has_previous_response_id: Boolean(request.previous_response_id),
        has_reasoning: Boolean(request.reasoning),
      },
    }
  }
}
