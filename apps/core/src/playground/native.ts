import { getProviderAdapter } from '../ai-runtime/adapters'
import {
  applyThinkingChoice,
  supportsThinkingControl,
} from '../ai-runtime/capabilities/thinkingLevel'
import { createProviderClientDispatcher } from '../ai-runtime/gateway/capturingProviderClientDispatcher'
import {
  assertProviderAdapterEnabled,
  toolSafeResolvedProfile,
} from '../ai-runtime/gateway/adapterFeatureFlags'
import { runtimeProfileResolver, type ResolvedRuntimeProfile } from '../ai-runtime/profiles'
import type { ParsedProviderResponse, ProviderRequest } from '../ai-runtime/gateway/types'
import {
  ToolExecutionBridge,
  toolResultBuilder,
  type CanonicalToolExecutor,
  type SaraToolDefinition,
  type SaraToolRuntimeContext,
  type SaraToolExecutionResult,
} from '../ai-runtime/tools'
import { validateToolResultPairing, type SaraModelMessage } from '../ai-runtime/messages'
import { aiCallTraceService, aiToolCallTraceService } from '../ai-runtime/traces'

export type PlaygroundThinkingMode = 'enabled' | 'disabled'
export type PlaygroundNativeBenchmark = {
  thinkingMode: PlaygroundThinkingMode
  maxModelCalls: number
}

export function benchmarkWireSettings(body: string) {
  const wire = JSON.parse(body)
  const number = (value: unknown) => (typeof value === 'number' ? value : null)
  const string = (value: unknown) => (typeof value === 'string' ? value : null)
  const thinking = wire?.thinking?.type ?? wire?.enable_thinking
  return {
    model: string(wire?.model),
    maxTokens: number(wire?.max_tokens ?? wire?.max_completion_tokens ?? wire?.max_output_tokens),
    temperature: number(wire?.temperature),
    topP: number(wire?.top_p),
    presencePenalty: number(wire?.presence_penalty),
    frequencyPenalty: number(wire?.frequency_penalty),
    seed: number(wire?.seed),
    reasoningEffort: string(wire?.reasoning_effort ?? wire?.reasoning?.effort),
    thinking:
      typeof thinking === 'boolean' ? (thinking ? 'enabled' : 'disabled') : string(thinking),
  }
}

/** Use identical provider-default Thinking parameters for a controlled benchmark. */
export function applyPlaygroundBenchmarkThinking(
  profile: ResolvedRuntimeProfile,
  mode: PlaygroundThinkingMode
): ResolvedRuntimeProfile {
  if (mode === 'disabled' && !supportsThinkingControl(profile.capability)) return profile
  const thinking = applyThinkingChoice(
    { ...profile.profile, thinking_config: {} },
    profile.capability,
    mode === 'enabled' ? 'provider_default' : 'off'
  )
  if (!thinking)
    throw new Error(
      `Benchmark Thinking mode "${mode}" is unavailable for ${profile.profile.model}.`
    )
  return { ...profile, profile: { ...profile.profile, ...thinking } }
}

function assertDeepSeekThinkingTranscript(request: ProviderRequest, messages: SaraModelMessage[]) {
  if (
    !Array.isArray(request.request.messages) ||
    request.request.messages.length !== messages.length
  )
    throw new Error('DeepSeek Thinking continuation changed the conversation shape.')
  for (const [index, canonical] of messages.entries()) {
    if (canonical.role !== 'assistant') continue
    const reasoning = canonical.protocol_state?.deepseek_reasoning_content
    const wire: unknown = request.request.messages[index]?.reasoning_content
    if (typeof reasoning !== 'string' || wire !== reasoning)
      throw new Error('DeepSeek Thinking continuation did not preserve private provider reasoning.')
  }
}

/** Fixture-only caller supplies its executor. Preserve every tool response across rounds. */
export async function runPlaygroundNative(input: {
  runtimeContext: SaraToolRuntimeContext
  tools: SaraToolDefinition[]
  messages: SaraModelMessage[]
  executor: CanonicalToolExecutor
  resolvedProfile?: ResolvedRuntimeProfile
  benchmark?: PlaygroundNativeBenchmark
  retryDelivery?: () => boolean
}) {
  const maxModelCalls = input.benchmark?.maxModelCalls ?? 9
  if (!Number.isSafeInteger(maxModelCalls) || maxModelCalls < 1)
    throw new Error('The native loop requires a positive remaining model call budget.')
  const selected =
    input.resolvedProfile ??
    (await runtimeProfileResolver.resolve({
      tenantId: input.runtimeContext.tenant_id,
      runtimeKey: input.runtimeContext.runtime_key,
      userId: input.runtimeContext.user_id,
      sourceType: input.runtimeContext.lane,
    }))
  const hasTools = input.tools.length > 0
  const forceReasoningOff =
    !input.benchmark &&
    hasTools &&
    selected.capability.provider === 'deepseek' &&
    selected.capability.supportedThinkingModes.includes('disabled') &&
    (selected.profile.thinking_enabled || selected.profile.reasoning_enabled)
  const configured = input.benchmark
    ? applyPlaygroundBenchmarkThinking(selected, input.benchmark.thinkingMode)
    : selected
  const profile = toolSafeResolvedProfile({ profile: configured, hasTools, forceReasoningOff })
  const thinkingMode =
    profile.profile.thinking_enabled || profile.profile.reasoning_enabled ? 'enabled' : 'disabled'
  if (input.benchmark && thinkingMode !== input.benchmark.thinkingMode)
    throw new Error('The native tool adapter could not honor the benchmark Thinking mode.')
  const checkDeepSeekTranscript = Boolean(
    input.benchmark &&
    hasTools &&
    thinkingMode === 'enabled' &&
    profile.capability.provider === 'deepseek' &&
    profile.capability.requiresReasoningReplayForToolCalls
  )
  let thinkingAdjustment = forceReasoningOff
    ? 'Native tool calling uses the same DeepSeek model with thinking disabled because its previous continuation omitted the required reasoning field.'
    : undefined
  assertProviderAdapterEnabled({ profile, hasTools: input.tools.length > 0 })
  const adapter = getProviderAdapter({
    provider: profile.capability.provider,
    protocol: profile.capability.protocol,
    allowExplicitEmptyDeepSeekReasoning: checkDeepSeekTranscript,
  })
  const dispatcher = createProviderClientDispatcher()
  const bridge = new ToolExecutionBridge(input.executor)
  const messages = [...input.messages]
  const toolResults: SaraToolExecutionResult[] = []
  let providerRounds = 0
  let retriedMissingThinkingState = false
  let wireSettings: ReturnType<typeof benchmarkWireSettings> | undefined
  const finish = (
    stopReason: ParsedProviderResponse['stop_reason'] | 'max_tool_rounds',
    finalText = '',
    failure?: string,
    failureCode?: string
  ) => ({
    final_text: finalText,
    messages,
    tool_results: toolResults,
    trace_id: input.runtimeContext.trace_id,
    provider: profile.capability.provider,
    model: profile.profile.model,
    stop_reason: stopReason,
    thinkingMode,
    thinkingAdjustment,
    providerRounds,
    wireSettings,
    failure,
    failureCode,
  })
  let request = adapter.buildInitialRequest({
    profile,
    messages,
    tools: input.tools,
    tool_mode: profile.profile.tool_mode,
    runtime_context: input.runtimeContext,
  })
  const dispatch = async () => {
    if (checkDeepSeekTranscript) assertDeepSeekThinkingTranscript(request, messages)
    if (
      (input.benchmark || providerRounds > 0) &&
      profile.capability.nativeModel &&
      profile.profile.model !== profile.capability.nativeModel
    )
      request.selection_model = profile.profile.model
    if (input.benchmark) {
      request.onSerializedRequest = async ({ requestBody }) => {
        const observed = benchmarkWireSettings(requestBody)
        if (observed.thinking !== input.benchmark?.thinkingMode)
          throw new Error(
            'The native provider request did not match the benchmark Thinking setting.'
          )
        if (wireSettings && JSON.stringify(wireSettings) !== JSON.stringify(observed))
          throw new Error('The native continuation changed the controlled model parameters.')
        wireSettings = observed
      }
    }
    providerRounds++
    return dispatcher.call({
      providerRequest: request,
      runtime_context: input.runtimeContext,
    })
  }
  try {
    while (providerRounds < maxModelCalls) {
      const raw = await dispatch().catch((error: unknown) => {
        if (
          error instanceof Error &&
          'code' in error &&
          error.code === 'PROVIDER_DELIVERY_UNKNOWN' &&
          providerRounds < maxModelCalls &&
          input.retryDelivery?.()
        )
          return dispatch()
        throw error
      })
      const parsed = adapter.parseResponse({
        profile,
        raw_response: raw,
        previous_messages: messages,
        runtime_context: input.runtimeContext,
      })
      const requestsTools = parsed.stop_reason === 'tool_calls' && parsed.tool_calls.length > 0
      const reasoning = parsed.assistant_message.protocol_state?.deepseek_reasoning_content
      const reasoningReplay =
        checkDeepSeekTranscript && requestsTools
          ? reasoning === ''
            ? 'explicit_empty'
            : typeof reasoning === 'string'
              ? 'present'
              : 'missing'
          : undefined
      const callTraceId = await aiCallTraceService.record({
        tenant_id: input.runtimeContext.tenant_id,
        trace_id: input.runtimeContext.trace_id,
        runtime_key: input.runtimeContext.runtime_key,
        provider: profile.capability.provider,
        model: profile.profile.model,
        protocol: profile.capability.protocol,
        profile_id: profile.profile_id,
        binding_id: profile.binding_id,
        status:
          reasoningReplay === 'missing'
            ? 'error'
            : parsed.tool_calls.length
              ? 'tool_calls'
              : 'success',
        stop_reason: parsed.stop_reason,
        request_summary: aiCallTraceService.requestSummary(request),
        response_summary: {
          ...parsed.raw_response_summary,
          ...(reasoningReplay && { deepseek_reasoning_replay: reasoningReplay }),
        },
        input_tokens: parsed.usage?.input_tokens,
        output_tokens: parsed.usage?.output_tokens,
      })
      if (reasoningReplay === 'missing') {
        if (retriedMissingThinkingState || providerRounds === maxModelCalls)
          return finish(
            'error',
            '',
            'DeepSeek Thinking returned a tool call without the required reasoning_content string.'
          )
        // Replay the same admitted request once before executing any read from this turn.
        retriedMissingThinkingState = true
        thinkingAdjustment =
          'DeepSeek omitted required continuation state. One replay used the same Thinking settings and model-call budget before any reads from the rejected turn.'
        continue
      }
      if (!requestsTools || providerRounds === maxModelCalls) {
        messages.push(parsed.assistant_message)
        return finish(requestsTools ? 'max_tool_rounds' : parsed.stop_reason, parsed.final_text)
      }
      const results = await bridge.executeToolCalls({
        tool_calls: parsed.tool_calls,
        tools: input.tools,
        runtime_context: input.runtimeContext,
      })
      const pairing = validateToolResultPairing({
        tool_calls: parsed.tool_calls,
        tool_result_ids: results.map((result) => result.tool_call_id),
      })
      if (!pairing.ok) throw new Error(pairing.errors.map((error) => error.message).join('; '))
      await aiToolCallTraceService.recordMany({
        tenant_id: input.runtimeContext.tenant_id,
        trace_id: input.runtimeContext.trace_id,
        ai_call_trace_id: callTraceId,
        tool_calls: parsed.tool_calls,
        results,
      })
      toolResults.push(...results)
      request = adapter.buildToolResultContinuation({
        profile,
        previous_messages: messages,
        assistant_message_with_tool_calls: parsed.assistant_message,
        tool_results: results,
        tools: input.tools,
        runtime_context: input.runtimeContext,
      })
      messages.push(parsed.assistant_message, ...toolResultBuilder.toCanonicalToolMessages(results))
    }
  } catch (error) {
    if (!input.benchmark) throw error
    return finish(
      'error',
      '',
      error instanceof Error ? error.message : 'Native provider call failed.',
      error instanceof Error && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined
    )
  }
  throw new Error('Playground tool loop exited unexpectedly.')
}
