import { THINKING_BUDGET_CONFIG_KEY } from '../capabilities/thinkingLevel'
import { OpenAIChatCompletionsAdapter } from './OpenAIChatCompletionsAdapter'
import { toolCallNormalizer } from '../tools'
import { validateProviderProtocolState } from '../messages'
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
import { toolResultBuilder, toolSchemaCompiler } from '../tools'
import type { ResolvedRuntimeProfile } from '../profiles'

export class DeepSeekChatCompletionsAdapter extends OpenAIChatCompletionsAdapter {
  readonly provider = 'deepseek'
  readonly protocol = 'deepseek_chat_completions'

  constructor(private readonly allowExplicitEmptyDeepSeekReasoning = false) {
    super()
  }

  private reasoningSerialization() {
    return {
      includeDeepSeekReasoning: true,
      allowExplicitEmptyDeepSeekReasoning: this.allowExplicitEmptyDeepSeekReasoning,
    }
  }

  compileTools(input: CompileToolsInput): unknown[] {
    return toolSchemaCompiler.compileForDeepSeekChat(input.tools)
  }

  /**
   * DeepSeek's thinking switch, in the shape the endpoint actually receives.
   *
   * The Thinking Mode guide writes it as `extra_body={"thinking": {"type":
   * "enabled"}}` because the Python OpenAI SDK has no keyword for it. That
   * wrapper is client-side: the SDK merges `extra_body` into the top level of
   * the JSON body, so DeepSeek is sent a top-level `thinking`. SARA posts this
   * object straight to /chat/completions, so copying the wrapper across would
   * put an unknown `extra_body` field on the wire and no thinking parameter at
   * all — the switch would move nothing.
   *
   * The parameter is sent whichever way the switch is set. V4 thinks by default
   * (default effort `high`), so omitting it does not mean "off", it means "on";
   * only an explicit `{"type": "disabled"}` turns it off, and only on a model
   * that declares the disabled mode. `deepseek-reasoner` declares 'enabled'
   * alone because that alias *is* the thinking route and cannot be talked out
   * of it.
   */
  private thinkingParam(profile: ResolvedRuntimeProfile): Record<string, unknown> {
    const runtime = profile.profile
    const capability = profile.capability
    if (capability.thinkingParamLocation !== 'thinking') return {}
    if (runtime.thinking_enabled) {
      return { thinking: this.configuredThinking(runtime.thinking_config) ?? { type: 'enabled' } }
    }
    if (!capability.supportedThinkingModes.includes('disabled')) return {}
    return { thinking: { type: 'disabled' } }
  }

  /**
   * `thinking_config` is the raw-JSON escape hatch on the settings panel, and it
   * carries the thinking object itself — the same contract z.ai's adapter uses,
   * both providers naming the parameter `thinking`. A profile still holding the
   * `{ thinking: … }` nesting from the `extra_body` era is unwrapped rather than
   * sent one level too deep.
   */
  private configuredThinking(config: Record<string, unknown>): Record<string, unknown> | undefined {
    const nested = asRecord(config.thinking)
    const source = Object.keys(nested).length > 0 ? nested : asRecord(config)
    // `thinking_budget` is the settings key of providers that document a token budget (Qwen). It
    // is not part of DeepSeek's thinking object, and a profile rebound from such a model to this
    // one must not carry it onto the wire inside `thinking`.
    const object = { ...source }
    delete object[THINKING_BUDGET_CONFIG_KEY]
    return Object.keys(object).length > 0 ? object : undefined
  }

  buildInitialRequest(input: BuildProviderRequestInput): ProviderRequest {
    const profile = input.profile.profile
    const messages = openAIStyleMessages(input.messages, this.reasoningSerialization())
    const request: Record<string, unknown> = {
      // A discovered chat-model selection token is an identity, never a wire id.
      model: input.profile.capability.nativeModel ?? profile.model,
      ...(input.stream === true ? { stream: true, stream_options: { include_usage: true } } : {}),
      messages,
      ...buildSamplingParams(input.profile),
      ...this.thinkingParam(input.profile),
    }
    if (profile.reasoning_enabled && profile.reasoning_effort) {
      request.reasoning_effort = profile.reasoning_effort
    }
    if (input.response_format && Object.keys(input.response_format).length > 0) {
      if (input.response_format.type === 'json_schema') {
        request.response_format = { type: 'json_object' }
        const schema = asRecord(input.response_format.json_schema).schema
        const instruction = `Respond with one JSON object that matches this JSON schema: ${JSON.stringify(schema)}`
        const systemMessage = messages.find((message) => asRecord(message).role === 'system')
        if (systemMessage) {
          const system = asRecord(systemMessage)
          system.content = `${system.content}\n\n${instruction}`
        } else {
          messages.unshift({ role: 'system', content: instruction })
        }
      } else {
        request.response_format = input.response_format
      }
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
    const reasoningContent =
      typeof message.reasoning_content === 'string' ? message.reasoning_content : undefined
    const providerStopReason = stopReasonFromOpenAI(choice.finish_reason)
    const outputTruncated = providerStopReason === 'length'
    const toolCalls = toolCallNormalizer.fromDeepSeekChat(message, { outputTruncated })
    const stopReason = resolveStopReason(providerStopReason, toolCalls.length)
    const protocolState = {
      provider: this.provider,
      protocol: this.protocol,
      deepseek_reasoning_content: reasoningContent,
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
      stop_reason: stopReason,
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
        has_reasoning_content: Boolean(reasoningContent),
      },
    }
  }

  buildToolResultContinuation(input: BuildToolResultContinuationInput): ProviderRequest {
    const validation = validateProviderProtocolState({
      profile: input.profile,
      messages: input.previous_messages,
      assistant_message_with_tool_calls: input.assistant_message_with_tool_calls,
      next_action: 'tool_continuation',
      allowExplicitEmptyDeepSeekReasoning: this.allowExplicitEmptyDeepSeekReasoning,
    })
    if (!validation.ok) {
      throw new Error(validation.errors.map((error) => error.message).join('; '))
    }
    const messages = [
      ...input.previous_messages,
      input.assistant_message_with_tool_calls,
      ...toolResultBuilder.toCanonicalToolMessages(input.tool_results),
    ]
    const request: Record<string, unknown> = {
      model: input.profile.capability.nativeModel ?? input.profile.profile.model,
      messages: openAIStyleMessages(messages, this.reasoningSerialization()),
      ...buildSamplingParams(input.profile),
      ...this.thinkingParam(input.profile),
    }
    if (input.profile.profile.reasoning_enabled && input.profile.profile.reasoning_effort) {
      request.reasoning_effort = input.profile.profile.reasoning_effort
    }
    if (input.profile.profile.tool_mode !== 'none' && input.tools.length > 0) {
      request.tools = this.compileTools({ tools: input.tools, profile: input.profile })
      Object.assign(request, toolChoiceParam(input.profile, input.profile.profile.tool_mode))
    }
    return this.providerRequest(request)
  }

  validateProtocolState(input: ValidateProtocolStateInput) {
    return validateProviderProtocolState({
      ...input,
      allowExplicitEmptyDeepSeekReasoning: this.allowExplicitEmptyDeepSeekReasoning,
    })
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
        has_reasoning_effort: Boolean(request.reasoning_effort),
        has_thinking: asRecord(request.thinking).type === 'enabled',
        includes_sampling_temperature: 'temperature' in request,
      },
    }
  }
}
