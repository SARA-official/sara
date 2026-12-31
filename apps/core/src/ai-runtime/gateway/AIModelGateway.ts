import { withIndependentDatabaseConnectionScope } from '../../config/database-connection-scope'
import { getDatabase } from '../../config/database'
import { readJevOutageSetting } from '../../services/JevOutageSetting'
import { buildChatModelSelection, getCapabilityByModel, parseChatModelSelection, type ProviderKey, type ProviderProtocol } from '../capabilities'
import type { ResolvedRuntimeProfile } from '../profiles'
import type { NativeJudgmentRuntimeKey } from '../workloads/nativeJudgmentWorkloads'
import type { ChatAnswerDispatch } from '@sara/contracts'
import { captureChatAnswerDispatch } from '../traces/AICallTraceService'
import { TypeSafeSystemOneAdapter, type TypeSafeJudgmentInput, type TypeSafeJudgmentResult } from '../adapters/TypeSafeSystemOneAdapter'
import type { SaraToolRuntimeContext } from '../tools'
import { randomUUID } from 'crypto'
import { runtimeProfileResolver } from '../profiles'
import { getProviderAdapter } from '../adapters'
import {
  logProviderProtocolStateProjection,
  projectProviderProtocolStateForTarget,
} from '../messages'
import type { CanonicalToolExecutor } from '../tools'
import { aiCallTraceService } from '../traces'
import type { ProviderClientDispatcher, ProviderFailoverPlan } from './ProviderClientDispatcher'
import { PROVIDER_RESPONSE_STREAMING_PROTOCOLS } from './ProviderClientDispatcher'
import { createProviderClientDispatcher } from './capturingProviderClientDispatcher'
import { ToolLoopRunner } from './ToolLoopRunner'
import { assertProviderAdapterEnabled, rebindResolvedProfileToModel } from './adapterFeatureFlags'
import {
  createProfileFailoverPlan,
  logProviderFailover,
  resolveWorkspaceFallbackModel,
  type ProviderBinding,
  type WorkspaceFallbackModelReader,
} from './profileFailover'
import type { GenerateInput, GenerateResult, ProviderStreamDelta, ToolLoopInput, ToolLoopResult } from './types'
import { beginLogolyticsProviderCall, isLogolyticsProviderCallSuppressed } from '../../observability/logolytics'
import { getAIWorkloadDefinition, type AIWorkloadKey } from '../workloads/catalog'
import { markStepTiming, recordStepTiming, timeStepAwait } from '../../ai-employees/canonical/runtime/stepTimings'

async function readNativeJevFallback(tenantId: string): Promise<string | null> {
  try { return (await readJevOutageSetting(getDatabase(), tenantId)).fallback_model } catch { return null }
}

export class AIModelGateway {
  constructor(
    private readonly dispatcher: ProviderClientDispatcher = createProviderClientDispatcher(),
    private readonly executor?: CanonicalToolExecutor,
    private readonly readWorkspaceFallbackModel: WorkspaceFallbackModelReader = resolveWorkspaceFallbackModel,
    private readonly readJevFallbackModel: WorkspaceFallbackModelReader = readNativeJevFallback
  ) {}

  /** SDK compatibility boundary: dispatch the original completion through the canonical attempt owner.
   * The server-selected credential is pinned; SDK headers never become credential authority.
   */
  async generateSdkCompletion(input: {
    request: Record<string, unknown>
    provider: string
    protocol: string
    credentialId: string
    runtimeContext: SaraToolRuntimeContext
    signal?: AbortSignal
    recheckSource?: () => Promise<void>
  }): Promise<unknown> {
    input.signal?.throwIfAborted()
    const selected = parseChatModelSelection(String(input.request.model))
    const model = selected?.nativeModel ?? String(input.request.model)
    const selection = selected?.selectionModel ?? buildChatModelSelection({ credentialId: input.credentialId,
      provider: input.provider as ProviderKey, protocol: input.protocol as ProviderProtocol,
      nativeModel: model }).selectionModel
    const capability = getCapabilityByModel(selection)
    if (!capability) throw new Error('SDK_PROVIDER_MODEL_BINDING_UNSUPPORTED')
    const number = (value: unknown) => typeof value === 'number' ? value : null
    // This profile describes the already resolved SDK request; resolving another primary here
    // would replace the workload's own model, sampling and output ceiling.
    const profile: ResolvedRuntimeProfile = {
      profile: { id: 'sdk-completion', tenant_id: input.runtimeContext.tenant_id,
        profile_key: input.runtimeContext.runtime_key, label: 'SDK completion', description: null,
        provider: input.provider, protocol: input.protocol, model: selection, is_enabled: true,
        is_system: false, max_tokens: number(input.request.max_completion_tokens)
          ?? number(input.request.max_tokens), temperature: number(input.request.temperature),
        top_p: number(input.request.top_p), presence_penalty: number(input.request.presence_penalty),
        frequency_penalty: number(input.request.frequency_penalty),
        response_format: (input.request.response_format ?? {}) as Record<string, unknown>,
        reasoning_enabled: false, reasoning_effort: null, thinking_enabled: false,
        thinking_config: {}, tool_mode: 'none', runtime_flags: {} },
      capability, source: 'built_in_default', warnings: [], disabled_parameters: [], resolution_trace: [],
    }
    const messages = (input.request.messages as Array<{role: 'system' | 'user' | 'assistant'; content: string}>)
      .map(message => ({ role: message.role, content: [{ type: 'text' as const, text: message.content }] }))
    const failover = await createProfileFailoverPlan({
      profile, hasTools: false,
      requestedFallbackModel: await this.readWorkspaceFallbackModel(input.runtimeContext.tenant_id),
      buildRequest: binding => {
        if (!['openai_chat_completions', 'openrouter_chat_completions',
          'deepseek_chat_completions', 'zai_chat_completions'].includes(binding.profile.capability.protocol))
          throw new Error('SDK_FALLBACK_PROTOCOL_UNSUPPORTED')
        const request = binding.adapter.buildInitialRequest({ profile: binding.profile, messages,
          tools: [], tool_mode: 'none', response_format: profile.profile.response_format,
          runtime_context: input.runtimeContext })
        // A bare name says nothing about the server. Without this, a local fallback model was looked up at OpenAI,
        // and the text went there. The hosted product keeps its lookup by name.
        const chosen = process.env.SARA_DEPLOYMENT_MODE === 'foss' && parseChatModelSelection(binding.profile.profile.model)
        if (chosen) request.selection_model = chosen.selectionModel
        // All source messages and SDK sampling/format controls survive without normalization.
        request.request.messages = input.request.messages
        for (const key of ['temperature', 'top_p', 'presence_penalty', 'frequency_penalty',
          'response_format', 'stop', 'seed', 'n', 'logprobs', 'top_logprobs', 'user']) {
          if (Object.prototype.hasOwnProperty.call(input.request, key)) request.request[key] = input.request[key]
        }
        return request
      },
      onFailover: info => logProviderFailover({ runtime_context: input.runtimeContext,
        workload: String(input.runtimeContext.metadata?.workload ?? input.runtimeContext.runtime_key), info }),
    })
    return this.dispatcher.call({ providerRequest: { provider: input.provider, protocol: input.protocol,
      // The SDK primary was admitted by its existing native-model resolver. Its synthetic
      // capability above is for fallback planning only, never catalog activation/pricing.
      request: input.request,
      sanitized_request_summary: { model, sdk_compatibility: true } },
      runtime_context: input.runtimeContext, signal: input.signal, failover: failover ?? undefined,
      recheckSource: input.recheckSource })
  }

  async generate(input: GenerateInput): Promise<GenerateResult> {
    return this.withComposerDatabaseScope(input.runtime_context, () => this.generateInCurrentScope(input))
  }

  private async generateInCurrentScope(input: GenerateInput): Promise<GenerateResult> {
    input.signal?.throwIfAborted()
    const timing = input.workload === 'chat.utility' ? 'turn.gateway.utility' : 'turn.gateway.generate'
    markStepTiming(`${timing}.entry_offset_ms`)
    const workload = input.workload ? getAIWorkloadDefinition(input.workload) : null
    const compatibilityRuntimeKey = input.runtime_key?.trim() || null
    if (workload && compatibilityRuntimeKey && compatibilityRuntimeKey !== workload.runtime_key) {
      const error = new Error('Named workload and runtime key do not agree.')
      Object.assign(error, { code: 'AI_WORKLOAD_RUNTIME_KEY_MISMATCH' })
      throw error
    }
    const runtimeKey = workload?.runtime_key || compatibilityRuntimeKey
    if (!runtimeKey) {
      const error = new Error('A named workload or compatibility runtime key is required.')
      Object.assign(error, { code: 'AI_WORKLOAD_REQUIRED' })
      throw error
    }
    const traceId = input.runtime_context.trace_id || randomUUID()
    const runtimeContext = {
      ...input.runtime_context,
      runtime_key: runtimeKey,
      trace_id: traceId,
      metadata: {
        ...input.runtime_context.metadata,
        ...(input.workload ? { workload: input.workload } : {}),
      },
    }
    const profile =
      input.resolved_profile ||
      (await timeStepAwait(`${timing}.profile_resolve_ms`, () => runtimeProfileResolver.resolve({
        tenantId: runtimeContext.tenant_id,
        runtimeKey,
        userId: runtimeContext.user_id,
        agentId: runtimeContext.agent_id,
        hatId: runtimeContext.hat_id,
        sourceType: runtimeContext.lane,
      })))
    assertProviderAdapterEnabled({ profile, hasTools: false })
    const adapter = getProviderAdapter({
      provider: profile.capability.provider,
      protocol: profile.capability.protocol,
    })
    // Which binding actually answered. It is the primary until a failover replaces it, and
    // everything downstream — parsing, the call trace, the returned provider/model — reads it
    // rather than the primary, because reporting the model that failed as the one that answered
    // is the silent swap the owner ruled out.
    let answeredWith: ProviderBinding = { profile, adapter }
    const buildProviderRequest = (binding: ProviderBinding) => {
      if (input.chatWire?.messagesJson?.length &&
          ((input.chatWire.model && input.chatWire.model !== (binding.profile.capability.nativeModel ?? binding.profile.profile.model)) ||
           (input.chatWire.protocol && input.chatWire.protocol !== binding.profile.capability.protocol))) {
        throw new Error('CHAT_UTILITY_FROZEN_BINDING_CHANGED')
      }

      const projection = projectProviderProtocolStateForTarget({
        messages: input.messages,
        target: {
          // Provider identity belongs to the selected binding. Qwen intentionally shares the
          // OpenAI-compatible adapter class, so adapter.provider would collapse two providers.
          provider: binding.profile.capability.provider,
          protocol: binding.profile.capability.protocol,
        },
      })
      if (projection.diagnostic) {
        logProviderProtocolStateProjection(projection.diagnostic)
      }
      const request = binding.adapter.buildInitialRequest({
        profile: binding.profile,
        messages: projection.messages,
        tools: input.tools ?? [],
        tool_mode: 'none',
        response_format: input.response_format,
        ...(input.stream === true && input.on_stream_delta &&
          PROVIDER_RESPONSE_STREAMING_PROTOCOLS.has(binding.profile.capability.protocol) ? { stream: true } : {}),
        runtime_context: runtimeContext,
      })
      const selectedModel = parseChatModelSelection(binding.profile.profile.model)
      if (selectedModel) request.selection_model = selectedModel.selectionModel
      if (input.onSerializedRequest) request.onSerializedRequest = input.onSerializedRequest
      if (input.chatWire) {
        // Keep the chat catalogue even though this structured utility cannot execute tools.
        // Adapters omit tools for mode=none, so restore the SAME compiled/frozen catalogue.
        request.request.tools = input.chatWire.toolsJson !== undefined
          ? JSON.parse(input.chatWire.toolsJson)
          : binding.adapter.compileTools({ tools: input.tools ?? [], profile: binding.profile })
        // Match MAIN's native choice, including omission, using its existing selected profile.
        // Copy only this field: structured output and utility limits remain utility-owned.
        const mainRequest = binding.adapter.buildInitialRequest({
          profile: binding.profile,
          messages: projection.messages,
          tools: input.tools ?? [],
          tool_mode: binding.profile.profile.tool_mode,
          runtime_context: runtimeContext,
        })
        if (Object.prototype.hasOwnProperty.call(mainRequest.request, 'tool_choice')) {
          request.request.tool_choice = mainRequest.request.tool_choice
        } else {
          delete request.request.tool_choice
        }
        request.chatWire = input.chatWire
      }
      if (runtimeKey === 'mail.compose') {
        // The existing trace writer owns this diagnostic. Keep only known purpose/ID fields;
        // never copy arbitrary runtime metadata (which may contain user or credential data).
        const meta = runtimeContext.metadata
        const summary: Record<string, string> = {}
        if (['writing', 'mechanical_repair', 'intent_check', 'intent_rewrite'].includes(String(meta.call_purpose)))
          summary.call_purpose = String(meta.call_purpose)
        if (typeof meta.prompt_id === 'string' && /^mail\.compose\.[a-z0-9.-]+$/iu.test(meta.prompt_id)) summary.prompt_id = meta.prompt_id
        for (const key of ['compose_trace_id', 'content_check_of', 'content_repair_of']) {
          const value = meta[key]
          if (typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) summary[key] = value
        }
        request.sanitized_request_summary = { ...request.sanitized_request_summary, ...summary }
      }
      return request
    }
    const providerRequest = buildProviderRequest(answeredWith)
    let answeringRequest = providerRequest
    let answeredFailover: ChatAnswerDispatch['failedOverFrom'] = null
    markStepTiming(`${timing}.protocol_ready_offset_ms`)
    const failoverPlan = await createProfileFailoverPlan({
      // The global setting overrides per-call choices, including legacy explicit nulls.
      requestedFallbackModel:
        await timeStepAwait(`${timing}.fallback_resolve_ms`, () => this.readWorkspaceFallbackModel(runtimeContext.tenant_id))
          ?? input.fallback_model,
      profile,
      hasTools: false,
      buildRequest: (binding) => {
        answeredWith = binding
        answeringRequest = buildProviderRequest(binding)
        return answeringRequest
      },
      onFailover: async (info) => {
        answeredFailover = { model: info.primaryModel, model_id: profile.profile.model,
          reason: info.reason, http_status: info.httpStatus }
        logProviderFailover({ runtime_context: runtimeContext, workload: runtimeKey, info })
        await input.on_failover?.(info)
      },
    })
    const parseResponse = (rawResponse: unknown) => answeredWith.adapter.parseResponse({
      profile: answeredWith.profile,
      raw_response: rawResponse,
      previous_messages: input.messages,
      runtime_context: runtimeContext,
    })
    const generateResult = (parsed: ReturnType<typeof parseResponse>): GenerateResult => ({
      servedRuntime: captureChatAnswerDispatch(answeringRequest, answeredWith.profile, answeredFailover),
      final_text: parsed.final_text, final_message: parsed.assistant_message,
      messages: [...input.messages, parsed.assistant_message], trace_id: traceId,
      provider: answeredWith.profile.capability.provider, model: answeredWith.profile.profile.model,
      protocol: answeredWith.profile.capability.protocol, stop_reason: parsed.stop_reason,
      usage: parsed.usage, warnings: answeredWith.profile.warnings.map(warning => warning.message),
    })
    const recordCanonicalFailure = async (error: unknown): Promise<void> => {
      const utilityFailure = input.workload === 'chat.utility'
      if (!runtimeContext.metadata?.canonical_loop_source && !utilityFailure) return
      const safeCode = (value: unknown) => {
        const code = (value as { code?: unknown } | null)?.code
        return typeof code === 'string' && /^[A-Z0-9_]{1,100}$/u.test(code) ? code : null
      }
      try { await aiCallTraceService.record({
        tenant_id: runtimeContext.tenant_id, trace_id: traceId, runtime_key: runtimeKey,
        provider: answeredWith.profile.capability.provider, model: answeredWith.profile.profile.model,
        protocol: answeredWith.profile.capability.protocol, status: 'error', stop_reason: 'error',
        request_summary: { ...aiCallTraceService.requestSummary(answeringRequest),
          ...(answeredWith.profile.warnings.some(warning => warning.code === 'THINKING_LEVEL_ADJUSTED') ? {
            thinking_adjustments: answeredWith.profile.warnings.filter(warning => warning.code === 'THINKING_LEVEL_ADJUSTED'),
          } : {}),
          canonical_loop_source: runtimeContext.metadata?.canonical_loop_source },
        error: { code: typeof (error as { code?: unknown })?.code === 'string'
          ? (error as { code: string }).code : 'AI_CALL_FAILED',
          ...(utilityFailure ? { fallback_planned: Boolean(failoverPlan),
            fallback_model: failoverPlan?.fallbackModel ?? null, signal_aborted: input.signal?.aborted ?? false,
            primary_error_code: safeCode((error as { primaryError?: unknown })?.primaryError),
            fallback_error_code: safeCode((error as { fallbackError?: unknown })?.fallbackError) } : {}),
        },
      }) } catch {
        // Diagnostics must never replace the original dispatcher or parse failure.
      }
    }
    let readyResponse: ReturnType<typeof parseResponse> | undefined
    let deliveryFailure: { error: unknown } | undefined
    const providerCall = isLogolyticsProviderCallSuppressed() ? undefined : beginLogolyticsProviderCall({
      workload: typeof runtimeContext.metadata?.workload === 'string'
        ? runtimeContext.metadata.workload : runtimeKey,
      provider: answeredWith.profile.capability.provider,
      model: answeredWith.profile.profile.model,
    })
    // Mark first provider chunk/content without touching the caller's delta handler or return.
    const streamDelta = input.stream === true && input.on_stream_delta
      ? (delta: ProviderStreamDelta) => {
          try {
            if (delta.type !== 'start') providerCall?.firstChunk()
            if (delta.type === 'content') providerCall?.firstContent()
          } catch { /* Diagnostics never own the stream. */ }
          return input.on_stream_delta!(delta)
        }
      : input.on_stream_delta
    // The optional canonical delivery callback cannot turn an HTTP success into a provider
    // retry. The dispatcher still settles it; its trace is recorded before rethrowing delivery.
    let rawResponse: unknown
    try {
      rawResponse = await timeStepAwait(`${timing}.dispatch_total_ms`, () => this.dispatcher.call({
        providerRequest,
        signal: input.signal,
        onStreamDelta: streamDelta,
        runtime_context: runtimeContext,
        failover: failoverPlan ?? undefined,
        recheckSource: input.recheckSource,
        ...(input.on_response_ready ? { onResponseReady: async (raw: unknown) => {
          try {
            readyResponse = parseResponse(raw)
            await input.on_response_ready!(generateResult(readyResponse))
          } catch (error) { deliveryFailure = { error } }
        } } : {}),
      })).catch(async (error: unknown) => { await recordCanonicalFailure(error); throw error })
    } catch (error) {
      providerCall?.finish({ status: 'failed',
        errorCode: (error as { code?: unknown } | null)?.code,
        provider: answeredWith.profile.capability.provider, model: answeredWith.profile.profile.model })
      throw error
    }
    let parsed: ReturnType<typeof parseResponse>
    try { parsed = readyResponse ?? parseResponse(rawResponse) }
    catch (error) {
      await recordCanonicalFailure(error)
      providerCall?.finish({ status: 'failed',
        errorCode: (error as { code?: unknown } | null)?.code,
        provider: answeredWith.profile.capability.provider, model: answeredWith.profile.profile.model })
      throw error
    }
    providerCall?.finish({
      status: 'succeeded',
      provider: answeredWith.profile.capability.provider,
      model: answeredWith.profile.profile.model,
      usage: {
        inputTokens: parsed.usage?.input_tokens,
        outputTokens: parsed.usage?.output_tokens,
        reasoningTokens: parsed.usage?.reasoning_tokens,
      },
    })

    await timeStepAwait(`${timing}.trace_record_ms`, () => aiCallTraceService.record({
      tenant_id: runtimeContext.tenant_id,
      trace_id: traceId,
      runtime_key: runtimeKey,
      provider: answeredWith.profile.capability.provider,
      model: answeredWith.profile.profile.model,
      protocol: answeredWith.profile.capability.protocol,
      profile_id: profile.profile_id,
      binding_id: profile.binding_id,
      status: parsed.stop_reason === 'final' ? 'success' : 'incomplete',
      stop_reason: parsed.stop_reason,
      request_summary: {
        ...aiCallTraceService.requestSummary(answeringRequest),
        ...(answeredWith.profile.warnings.some(warning => warning.code === 'THINKING_LEVEL_ADJUSTED') ? {
          thinking_adjustments: answeredWith.profile.warnings.filter(warning => warning.code === 'THINKING_LEVEL_ADJUSTED'),
        } : {}),
      },
      response_summary: parsed.raw_response_summary,
      protocol_state: parsed.protocol_state,
      input_tokens: parsed.usage?.input_tokens,
      output_tokens: parsed.usage?.output_tokens,
      reasoning_tokens: parsed.usage?.reasoning_tokens,
      total_tokens: parsed.usage?.total_tokens,
    }))

    if (deliveryFailure) throw deliveryFailure.error

    return generateResult(parsed)
  }

  /** Native noul evaluation only; never chat prose, tools or a protocol-changing fallback. */
  async evaluateNativeIntent(input: TypeSafeJudgmentInput & { workload?: 'chat.tool_intent_normalizer' | 'chat.memory_write_judgment' | 'lagebild.hint_judgment' | 'email.index_classification'; resolved_profile?: GenerateInput['resolved_profile']; runtime_context: SaraToolRuntimeContext; signal?: AbortSignal; before_send?: () => Promise<void>; before_transport?: () => void; on_transport_started?: () => void; on_judgment_ready?: (result: TypeSafeJudgmentResult) => Promise<void>; before_settlement?: () => Promise<void> }): Promise<
    | (TypeSafeJudgmentResult & { status: 'completed'; trace_id: string; provider: 'typesafe' })
    | { status: 'unavailable'; reason: 'disabled' | 'unsupported'; trace_id: string }
  > {
    return this.withComposerDatabaseScope(input.runtime_context, () => this.evaluateNativeIntentInCurrentScope(input))
  }

  private async evaluateNativeIntentInCurrentScope(input: TypeSafeJudgmentInput & { workload?: 'chat.tool_intent_normalizer' | 'chat.memory_write_judgment' | 'lagebild.hint_judgment' | 'email.index_classification'; resolved_profile?: GenerateInput['resolved_profile']; runtime_context: SaraToolRuntimeContext; signal?: AbortSignal; before_send?: () => Promise<void>; before_transport?: () => void; on_transport_started?: () => void; on_judgment_ready?: (result: TypeSafeJudgmentResult) => Promise<void>; before_settlement?: () => Promise<void> }): Promise<
    | (TypeSafeJudgmentResult & { status: 'completed'; trace_id: string; provider: 'typesafe' })
    | { status: 'unavailable'; reason: 'disabled' | 'unsupported'; trace_id: string }
  > {
    input.signal?.throwIfAborted()
    const workload = getAIWorkloadDefinition(input.workload ?? 'chat.tool_intent_normalizer')
    if (input.runtime_context.runtime_key && input.runtime_context.runtime_key !== workload.runtime_key) {
      throw Object.assign(new Error('Native intent evaluation requires the declared normalizer workload.'), { code: 'AI_WORKLOAD_RUNTIME_KEY_MISMATCH' })
    }
    const traceId = input.runtime_context.trace_id || randomUUID()
    const runtimeContext = { ...input.runtime_context, trace_id: traceId, runtime_key: workload.runtime_key,
      metadata: { ...input.runtime_context.metadata, workload: workload.key, native_intent_evaluation: true } }
    const matchingMetadata = input.runtime_context.metadata ?? {}
    const profile = input.resolved_profile ?? await timeStepAwait('turn.lean.decision.jev_profile_ms', () => runtimeProfileResolver.resolveOptional({ tenantId: runtimeContext.tenant_id,
      runtimeKey: workload.runtime_key as NativeJudgmentRuntimeKey, userId: runtimeContext.user_id,
      agentId: runtimeContext.agent_id, hatId: runtimeContext.hat_id, sourceType: runtimeContext.lane,
      // Only server-created runtime metadata participates in binding selection, never judgment state.
      sessionId: typeof matchingMetadata.session_id === 'string' ? matchingMetadata.session_id : undefined,
      state: {
        source_entity_type: matchingMetadata.source_entity_type,
        source_entity_id: matchingMetadata.source_entity_id,
      },
    }))
    input.signal?.throwIfAborted()
    if (profile.profile === null) {
      // An inactive binding is somebody's choice. No binding at all, or a model that cannot judge, is a gap.
      if (profile.source === 'no_binding') await this.reportMissingJudgmentModel(runtimeContext, workload.key)
      return { status: 'unavailable', reason: 'disabled', trace_id: traceId }
    }
    if (profile.capability.protocol !== 'typesafe_systemone') {
      await this.reportMissingJudgmentModel(runtimeContext, workload.key)
      return { status: 'unavailable', reason: 'unsupported', trace_id: traceId }
    }
    const adapter = new TypeSafeSystemOneAdapter()
    const configured=profile.profile.runtime_flags?.judgment_instructions
    const questions=workload.key==='lagebild.hint_judgment' && configured && typeof configured==='object'
      ? Object.fromEntries(Object.entries(input.questions).map(([key,question])=>[key,{...question,
        instructions:typeof (configured as Record<string,unknown>)[key]==='string' && String((configured as Record<string,unknown>)[key]).trim()
          ? String((configured as Record<string,unknown>)[key]) : question.instructions}]))
      : input.questions
    const providerRequest = adapter.buildRequest(profile, {...input,questions})
    // Explicit replacement stays native. Never borrow the chat/background fallback setting.
    const requestedFallback = await this.readJevFallbackModel(runtimeContext.tenant_id)
    input.signal?.throwIfAborted()
    const fallbackCapability = requestedFallback ? getCapabilityByModel(requestedFallback) : null
    let answeredRequest = providerRequest
    let replacement: TypeSafeJudgmentResult['replacement']
    const fallbackProfile = fallbackCapability?.provider === 'typesafe' &&
      fallbackCapability.protocol === 'typesafe_systemone' &&
      fallbackCapability.model.toLowerCase() !== profile.capability.model.toLowerCase()
      ? rebindResolvedProfileToModel({profile, model: fallbackCapability.model}) : null
    // Native judgments use their own adapter; the chat factory must keep refusing this protocol.
    const failover: ProviderFailoverPlan | null = fallbackProfile ? {
      fallbackModel: fallbackProfile.capability.model,
      buildRequest: () => {
        assertProviderAdapterEnabled({profile: fallbackProfile, hasTools: false})
        answeredRequest = adapter.buildRequest(fallbackProfile, {...input, questions})
        return answeredRequest
      },
      onFailover: info => {
        replacement = {primary_model: info.primaryModel, selected_model: info.fallbackModel, reason: info.reason, http_status: info.httpStatus ?? null}
        logProviderFailover({runtime_context: runtimeContext, workload: workload.key, info})
      },
    } : null
    const parseJudgment = (payload: unknown): TypeSafeJudgmentResult => ({
      ...adapter.parseResponse(payload, questions), ...(replacement ? {replacement} : {}),
    })
    let readyJudgment: TypeSafeJudgmentResult | undefined
    const providerCall = beginLogolyticsProviderCall({
      workload: workload.key,
      provider: 'typesafe',
      model: profile.capability.model,
    })
    let raw: unknown
    try {
      raw = await timeStepAwait('turn.lean.decision.jev_dispatch_total_ms', () => this.dispatcher.call({
        providerRequest, runtime_context: runtimeContext, signal: input.signal, beforeSend: input.before_send, beforeTransport: input.before_transport, onTransportStarted: input.on_transport_started,
        ...(failover ? {failover} : {}),
        ...(input.before_settlement ? { beforeSettlement: input.before_settlement } : {}),
        ...(input.on_judgment_ready ? { onResponseReady: async (payload: unknown) => {
          input.signal?.throwIfAborted()
          readyJudgment = parseJudgment(payload)
          recordStepTiming('turn.lean.decision.jev_judgment_ready_unix_ms', Date.now())
          await input.on_judgment_ready!(readyJudgment)
        } } : {}),
      }))
    } catch (error) {
      providerCall.finish({ status: 'failed', errorCode: (error as { code?: unknown } | null)?.code })
      throw error
    }
    let parsed: TypeSafeJudgmentResult
    try {
      input.signal?.throwIfAborted()
      parsed = readyJudgment ?? parseJudgment(raw)
    } catch (error) {
      providerCall.finish({ status: 'failed', errorCode: (error as { code?: unknown } | null)?.code })
      throw error
    }
    providerCall.finish({
      status: 'succeeded',
      model: parsed.model,
      usage: {
        inputTokens: parsed.usage?.input_tokens,
        outputTokens: parsed.usage?.output_tokens,
      },
    })
    await aiCallTraceService.record({ tenant_id: runtimeContext.tenant_id, trace_id: traceId,
      runtime_key: workload.runtime_key, provider: 'typesafe', model: parsed.model, protocol: 'typesafe_systemone',
      profile_id: profile.profile_id, binding_id: profile.binding_id, status: 'success', stop_reason: 'final',
      request_summary: aiCallTraceService.requestSummary(answeredRequest),
      response_summary: { native_judgment: true, model: parsed.model, answer_count: Object.keys(parsed.answers).length, ...(replacement ? {replacement} : {}) },
      input_tokens: parsed.usage?.input_tokens, output_tokens: parsed.usage?.output_tokens,
    })
    return { ...parsed, status: 'completed', trace_id: traceId, provider: 'typesafe' }
  }

  /** The caller goes on without the judgment; the workspace is told once why. Never fails the caller. */
  private async reportMissingJudgmentModel(context: SaraToolRuntimeContext, workload: AIWorkloadKey): Promise<void> {
    try {
      const { notifyMissingJudgmentModel } = await import('../../services/ProviderKeyIssueNotifier')
      await notifyMissingJudgmentModel({ tenantId: context.tenant_id, actorUserId: context.user_id ?? null, workload,
        runtimeKey: getAIWorkloadDefinition(workload).runtime_key,
        entryId: workload === 'chat.memory_write_judgment' ? 'chat.tool_intent_normalizer' : workload })
    } catch {
      console.warn('[ai-runtime] missing judgment model notice failed', { tenant_id: context.tenant_id, workload })
    }
  }

  private withComposerDatabaseScope<T>(context: SaraToolRuntimeContext, work: () => Promise<T>): Promise<T> {
    const metadata = context.metadata ?? {}
    // These are server-created Composer markers, not a model parameter or a new permission.
    // Other Chat/B/native workloads retain their current operation scope.
    const composer = context.lane === 'mail-composer' ||
      metadata.utility === 'mail_compose_semantics' && typeof metadata.check_scope === 'string'
    return composer ? withIndependentDatabaseConnectionScope(work) : work()
  }

  async runToolLoop(input: ToolLoopInput): Promise<ToolLoopResult> {
    // The dispatcher attempt-entry offset closes this setup interval for MAIN without
    // mistaking the ToolLoopRunner's full provider/tool lifecycle for pre-provider work.
    markStepTiming(input.runtime_key === 'canonical_agent.chat'
      ? 'turn.gateway.main.entry_offset_ms' : 'turn.gateway.tool_loop.entry_offset_ms')
    return new ToolLoopRunner(
      this.dispatcher,
      this.executor,
      {},
      this.readWorkspaceFallbackModel
    ).run(input)
  }
}
