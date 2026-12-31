import { randomUUID } from 'crypto'
import { runtimeProfileResolver } from '../profiles'
import { getProviderAdapter } from '../adapters'
import {
  logProviderProtocolStateProjection,
  projectProviderProtocolStateForTarget,
  validateToolResultPairing,
  type SaraAssistantMessage,
  type SaraModelMessage,
} from '../messages'
import {
  ToolExecutionBridge,
  type CanonicalToolExecutor,
  type SaraToolExecutionResult,
} from '../tools'
import { aiCallTraceService, aiToolCallTraceService } from '../traces'
import type { ProviderClientDispatcher } from './ProviderClientDispatcher'
import { createProviderClientDispatcher } from './capturingProviderClientDispatcher'
import { assertProviderAdapterEnabled, toolSafeResolvedProfile } from './adapterFeatureFlags'
import {
  createProfileFailoverPlan,
  logProviderFailover,
  resolveWorkspaceFallbackModel,
  type ProviderBinding,
  type WorkspaceFallbackModelReader,
} from './profileFailover'
import type { ToolLoopInput, ToolLoopResult } from './types'

function projectMessagesForBinding(input: {
  messages: SaraModelMessage[]
  binding: ProviderBinding
}): SaraModelMessage[] {
  const projection = projectProviderProtocolStateForTarget({
    messages: input.messages,
    target: {
      // The shared OpenAI-compatible adapter also serves Qwen. The selected binding, not the
      // adapter class, therefore owns provider identity at the request boundary.
      provider: input.binding.profile.capability.provider,
      protocol: input.binding.profile.capability.protocol,
    },
  })
  if (projection.diagnostic) {
    logProviderProtocolStateProjection(projection.diagnostic)
  }
  return projection.messages
}

export class ToolLoopRunner {
  constructor(
    private readonly dispatcher: Pick<
      ProviderClientDispatcher,
      'call'
    > = createProviderClientDispatcher(),
    private readonly executor?: CanonicalToolExecutor,
    private readonly options: { traceEnabled?: boolean } = {},
    private readonly readWorkspaceFallbackModel: WorkspaceFallbackModelReader = resolveWorkspaceFallbackModel
  ) {}

  async run(input: ToolLoopInput): Promise<ToolLoopResult> {
    const traceId = input.runtime_context.trace_id || randomUUID()
    const runtimeContext = { ...input.runtime_context, trace_id: traceId }
    const profile =
      input.resolved_profile ||
      (await runtimeProfileResolver.resolve({
        tenantId: runtimeContext.tenant_id,
        runtimeKey: input.runtime_key,
        userId: runtimeContext.user_id,
        agentId: runtimeContext.agent_id,
        hatId: runtimeContext.hat_id,
        sourceType: runtimeContext.lane,
      }))
    const effectiveProfile = toolSafeResolvedProfile({ profile, hasTools: input.tools.length > 0 })
    assertProviderAdapterEnabled({ profile: effectiveProfile, hasTools: input.tools.length > 0 })
    const adapter = getProviderAdapter({
      provider: effectiveProfile.capability.provider,
      protocol: effectiveProfile.capability.protocol,
    })
    const maxRounds = input.max_tool_rounds ?? 8
    const allMessages = [...input.messages]
    const allToolResults: SaraToolExecutionResult[] = []
    const warnings = effectiveProfile.warnings.map((warning) => warning.message)

    // Which binding is actually running the loop. It is the primary until a failover replaces it,
    // and every later round continues on the model that answered — parsing, tracing, the tool-result
    // continuation and the returned provider/model all read this rather than the primary.
    let active: ProviderBinding = { profile: effectiveProfile, adapter }
    // The request for the round about to be dispatched, expressed against whichever binding runs
    // it. A fallback may speak a different protocol, so its request is rebuilt rather than reused.
    let buildRoundRequest = (binding: ProviderBinding) => {
      const projectedMessages = projectMessagesForBinding({ messages: allMessages, binding })
      return binding.adapter.buildInitialRequest({
        profile: binding.profile,
        messages: projectedMessages,
        tools: input.tools,
        tool_mode: binding.profile.profile.tool_mode,
        runtime_context: runtimeContext,
      })
    }
    let providerRequest = buildRoundRequest(active)
    const requestedFallbackModel =
      await this.readWorkspaceFallbackModel(runtimeContext.tenant_id) ?? input.fallback_model

    for (let round = 0; round <= maxRounds; round += 1) {
      // Rebuilt per round against the binding that is currently running: once the loop is on the
      // fallback, the plan resolves to null because the fallback equals the active model, so there
      // is never a second failover and never a "X did not answer, trying X".
      const failoverPlan = await createProfileFailoverPlan({
        requestedFallbackModel,
        profile: active.profile,
        hasTools: input.tools.length > 0,
        buildRequest: (binding) => {
          active = binding
          for (const warning of binding.profile.warnings) {
            if (!warnings.includes(warning.message)) warnings.push(warning.message)
          }
          return buildRoundRequest(binding)
        },
        onFailover: async (info) => {
          logProviderFailover({
            runtime_context: runtimeContext,
            workload: input.runtime_key,
            info,
          })
          await input.on_failover?.(info)
        },
      })
      const rawResponse = await this.dispatcher.call({
        providerRequest,
        runtime_context: runtimeContext,
        failover: failoverPlan ?? undefined,
      })
      const parsed = active.adapter.parseResponse({
        profile: active.profile,
        raw_response: rawResponse,
        previous_messages: allMessages,
        runtime_context: runtimeContext,
      })
      allMessages.push(parsed.assistant_message)

      const callTraceId =
        this.options.traceEnabled === false
          ? null
          : await aiCallTraceService.record({
              tenant_id: runtimeContext.tenant_id,
              trace_id: traceId,
              runtime_key: input.runtime_key,
              provider: active.profile.capability.provider,
              model: active.profile.profile.model,
              protocol: active.profile.capability.protocol,
              profile_id: effectiveProfile.profile_id,
              binding_id: effectiveProfile.binding_id,
              status: parsed.tool_calls.length > 0 ? 'tool_calls' : 'success',
              stop_reason: parsed.stop_reason,
              request_summary: {
                ...aiCallTraceService.requestSummary(providerRequest),
                ...(active.profile.warnings.some(warning => warning.code === 'THINKING_LEVEL_ADJUSTED') ? {
                  thinking_adjustments: active.profile.warnings.filter(warning => warning.code === 'THINKING_LEVEL_ADJUSTED'),
                } : {}),
              },
              response_summary: parsed.raw_response_summary,
              protocol_state: parsed.protocol_state,
              input_tokens: parsed.usage?.input_tokens,
              output_tokens: parsed.usage?.output_tokens,
              reasoning_tokens: parsed.usage?.reasoning_tokens,
              total_tokens: parsed.usage?.total_tokens,
            })

      if (parsed.tool_calls.length === 0 || parsed.stop_reason !== 'tool_calls') {
        return {
          final_text: parsed.final_text,
          final_message: parsed.assistant_message,
          messages: allMessages,
          tool_results: allToolResults,
          trace_id: traceId,
          provider: active.profile.capability.provider,
          model: active.profile.profile.model,
          protocol: active.profile.capability.protocol,
          stop_reason: parsed.stop_reason,
          usage: parsed.usage,
          warnings,
        }
      }

      if (round >= maxRounds) {
        warnings.push(`Maximum tool rounds (${maxRounds}) reached.`)
        return {
          final_text: '',
          final_message: parsed.assistant_message,
          messages: allMessages,
          tool_results: allToolResults,
          trace_id: traceId,
          provider: active.profile.capability.provider,
          model: active.profile.profile.model,
          protocol: active.profile.capability.protocol,
          stop_reason: 'max_tool_rounds',
          usage: parsed.usage,
          warnings,
        }
      }

      const bridge = new ToolExecutionBridge(this.executor)
      const toolResults = await bridge.executeToolCalls({
        tool_calls: parsed.tool_calls,
        tools: input.tools,
        runtime_context: runtimeContext,
      })
      const pairing = validateToolResultPairing({
        tool_calls: parsed.tool_calls,
        tool_result_ids: toolResults.map((result) => result.tool_call_id),
      })
      if (!pairing.ok) {
        throw new Error(pairing.errors.map((error) => error.message).join('; '))
      }

      if (this.options.traceEnabled !== false) {
        await aiToolCallTraceService.recordMany({
          tenant_id: runtimeContext.tenant_id,
          trace_id: traceId,
          ai_call_trace_id: callTraceId,
          tool_calls: parsed.tool_calls,
          results: toolResults,
        })
      }
      allToolResults.push(...toolResults)

      buildRoundRequest = (binding: ProviderBinding) => {
        const projectedMessages = projectMessagesForBinding({ messages: allMessages, binding })
        const projectedAssistant = projectedMessages[
          projectedMessages.length - 1
        ] as SaraAssistantMessage
        const request = binding.adapter.buildToolResultContinuation({
          profile: binding.profile,
          previous_messages: projectedMessages.slice(0, -1),
          assistant_message_with_tool_calls: projectedAssistant,
          tool_results: toolResults,
          tools: input.tools,
          runtime_context: runtimeContext,
        })
        if (
          binding.profile.capability.nativeModel &&
          binding.profile.profile.model !== binding.profile.capability.nativeModel
        ) {
          request.selection_model = binding.profile.profile.model
        }
        return request
      }
      providerRequest = buildRoundRequest(active)
    }

    throw new Error('Tool loop exited unexpectedly.')
  }
}
