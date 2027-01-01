import { randomUUID } from 'node:crypto'
import OpenAI from 'openai'
import { getDatabase } from '../../config/database'
import { getProviderModelCapability } from '../../ai-runtime/capabilities/modelRegistry'
import { resolveRequestOutputLimit } from '../../ai-runtime/capabilities/outputLimit'
import { directCallThinkingParams } from '../../ai-runtime/capabilities/thinkingControl'
import {
  applyThinkingChoice,
  isThinkingChoice,
  thinkingChoices,
  type ThinkingChoice,
} from '../../ai-runtime/capabilities/thinkingLevel'
import { rebindResolvedProfileToModel } from '../../ai-runtime/gateway/adapterFeatureFlags'
import { AIModelGateway } from '../../ai-runtime/gateway/AIModelGateway'
import { textBlock, type SaraModelMessage } from '../../ai-runtime/messages'
import { runtimeProfileResolver } from '../../ai-runtime/profiles/RuntimeProfileResolver'
import { runtimeProfileService } from '../../ai-runtime/profiles/RuntimeProfileService'
import type { ResolvedRuntimeProfile } from '../../ai-runtime/profiles/types'
import { DEFAULT_MODEL_WORKLOAD } from '../../processes/modelWork'
import {
  findAIBudgetExceededError,
  unwrapAIBudgetExceededError,
} from '../../ai-runtime/usage/budget/errors'
import { ProviderAttemptAccounting } from '../../ai-runtime/usage/ProviderAttemptAccounting'
import { aiModelRuntimeResolver } from '../AIModelRuntimeResolver'
import { TenantEffectiveAISettingsResolver } from '../TenantEffectiveAISettingsResolver'
import { createProtectedProviderFetch } from '../TenantProviderTransport'
import {
  AUDIO_PRESENTATION_LANE,
  AUDIO_PRESENTATION_OUTLINE_REQUEST_TIMEOUT_MS,
  AUDIO_PRESENTATION_OUTLINE_RUNTIME_KEY,
  AUDIO_PRESENTATION_OUTLINE_WORKLOAD,
} from './audioPresentationConstants'
import type { OutlineModelAnswer, OutlineModelPort } from './audioPresentationOutline'
import { ownServerThinkingOff } from '../ModelCapabilityService'

/**
 * The model behind the outline step of "Audio → Präsentation".
 *
 * WHICH MODEL. The default model of the workspace (`global.default`) unless the process setting
 * `outline_model_profile` names a runtime profile by its key. No provider and no model is named
 * here.
 *
 * THINKING. The process setting `outline_thinking` decides it for this request, independent of
 * what the profile says for chat: `off` (the default — the outline is a structured extraction,
 * and a thinking model spent 4–5 k reasoning tokens and 90–120 s on a 2.5-minute recording),
 * `provider_default`, or a level the model's capability record offers. A choice the model does
 * not offer falls back to `off`, or to the profile's own state when the model cannot switch it
 * off; `describe()` states what was applied.
 *
 * HOW IT IS SENT. Core has no incremental provider stream (the chat is not streamed either; the
 * egress reads a response completely under one deadline), so "streaming with an idle timeout" is
 * not available to this caller. What this caller owns instead is its deadline: a request of a
 * chat-completions model goes through the accounted provider transport with
 * `AUDIO_PRESENTATION_OUTLINE_REQUEST_TIMEOUT_MS` instead of the 120 s the gateway applies to
 * every call. A model of another protocol still goes through the gateway (`transport: 'gateway'`).
 *
 * WHEN IT FAILS. A timeout, a 5xx or a 429 is retried ONCE on the workspace's fallback model
 * (Settings → AI, "fallback model"; a runtime profile has no fallback field of its own). A budget
 * refusal and a rejected key are not retried. Output limits follow the profile and
 * `outputLimit.ts`, with the measured Token Plan whole-outline budget below when unset.
 *
 * Usage, cost and budget are the accounting boundary's; every attempt carries `job_id`.
 */
export {
  AUDIO_PRESENTATION_LANE,
  AUDIO_PRESENTATION_OUTLINE_REQUEST_TIMEOUT_MS,
  AUDIO_PRESENTATION_OUTLINE_RUNTIME_KEY,
  AUDIO_PRESENTATION_OUTLINE_WORKLOAD,
}
/** Largest provider answer the transport accepts for this request. */
export const AUDIO_PRESENTATION_OUTLINE_MAX_RESPONSE_BYTES = 16 * 1024 * 1024
/** Fallback requests after a timeout, a 5xx or a 429 of the selected model. */
export const AUDIO_PRESENTATION_OUTLINE_FALLBACK_ATTEMPTS = 1
export const AUDIO_PRESENTATION_DEFAULT_OUTLINE_THINKING: ThinkingChoice = 'off'

export class AudioPresentationProfileError extends Error {
  readonly code = 'OUTLINE_MODEL_PROFILE_NOT_USABLE'
  constructor(message: string) {
    super(message)
    this.name = 'AudioPresentationProfileError'
  }
}

/** The outline request did not get an answer in time or the provider could not serve it. */
export class AudioPresentationOutlineModelError extends Error {
  constructor(
    readonly code: 'OUTLINE_MODEL_TIMEOUT' | 'OUTLINE_MODEL_UNAVAILABLE',
    message: string,
    readonly details: Record<string, unknown>,
    cause: unknown
  ) {
    super(message)
    this.name = 'AudioPresentationOutlineModelError'
    this.cause = cause
  }
}

/** `null` when the profile can be used for the outline request, otherwise why it cannot. */
export async function outlineModelProfileProblem(
  tenantId: string,
  profileKey: string
): Promise<string | null> {
  const profile = await runtimeProfileService.getProfileByKey(tenantId, profileKey)
  if (!profile) {
    return `There is no runtime profile with the key "${profileKey}" in this workspace (Settings → AI lists the profiles).`
  }
  if (!profile.is_enabled) return `The runtime profile "${profileKey}" is switched off.`
  if (!getProviderModelCapability({ provider: profile.provider, model: profile.model })) {
    return `The model ${profile.provider}/${profile.model} of the runtime profile "${profileKey}" is not in the model registry.`
  }
  return null
}

async function resolveOutlineProfile(input: {
  tenantId: string
  userId?: string | null
  profileKey: string | null
}): Promise<ResolvedRuntimeProfile> {
  if (input.profileKey === null) {
    return runtimeProfileResolver.resolve({
      tenantId: input.tenantId,
      userId: input.userId ?? undefined,
      // "Default model of the workspace" on the settings page means exactly this binding.
      runtimeKey: DEFAULT_MODEL_WORKLOAD,
      sourceType: AUDIO_PRESENTATION_LANE,
    })
  }
  const problem = await outlineModelProfileProblem(input.tenantId, input.profileKey)
  if (problem) throw new AudioPresentationProfileError(problem)
  const profile = (await runtimeProfileService.getProfileByKey(input.tenantId, input.profileKey))!
  return {
    profile,
    capability: getProviderModelCapability({ provider: profile.provider, model: profile.model })!,
    // The one existing source for "a named profile instead of the binding".
    source: 'chat_preset_override',
    profile_id: profile.id,
    warnings: [],
    disabled_parameters: [],
    resolution_trace: [
      {
        step: 'audio_presentation.outline_model_profile',
        matched: true,
        reason: `Process setting names the runtime profile "${input.profileKey}"`,
      },
    ],
  }
}

/**
 * The process's thinking choice applied to a resolved profile. `applied` is what the request
 * will carry: the choice itself, `off` when the model does not offer the choice, or
 * `profile` when the model offers neither (its own state is kept).
 */
export function applyOutlineThinking(
  resolved: ResolvedRuntimeProfile,
  choice: ThinkingChoice
): { profile: ResolvedRuntimeProfile; applied: ThinkingChoice | 'profile' | 'not_supported' } {
  const offered = thinkingChoices(resolved.capability)
  if (offered.length === 0) return { profile: resolved, applied: 'not_supported' }
  const fields = {
    thinking_enabled: Boolean(resolved.profile.thinking_enabled),
    reasoning_enabled: Boolean(resolved.profile.reasoning_enabled),
    reasoning_effort: resolved.profile.reasoning_effort ?? null,
    thinking_config: (resolved.profile.thinking_config ?? {}) as Record<string, unknown>,
  }
  for (const candidate of [choice, 'off'] as ThinkingChoice[]) {
    const next = applyThinkingChoice(fields, resolved.capability, candidate)
    if (next) {
      return {
        profile: { ...resolved, profile: { ...resolved.profile, ...next } },
        applied: candidate,
      }
    }
  }
  return { profile: resolved, applied: 'profile' }
}

/** The thinking choices the outline model of this workspace offers, for the Settings select. */
export async function outlineThinkingOptions(input: {
  tenantId: string
  userId?: string | null
  profileKey: string | null
}): Promise<{ provider: string; model: string; options: ThinkingChoice[] }> {
  const resolved = await resolveOutlineProfile({
    tenantId: input.tenantId,
    userId: input.userId,
    profileKey: input.profileKey,
  })
  return {
    provider: String(resolved.profile.provider),
    model: String(resolved.profile.model),
    options: thinkingChoices(resolved.capability),
  }
}

export function isOutlineThinkingChoice(value: unknown): value is ThinkingChoice {
  return isThinkingChoice(value)
}

function causeChain(error: unknown): Array<Record<string, unknown>> {
  const chain: Array<Record<string, unknown>> = []
  const seen = new Set<unknown>()
  let current: unknown = error
  for (let depth = 0; current && depth < 8 && !seen.has(current); depth += 1) {
    seen.add(current)
    if (typeof current !== 'object') break
    chain.push(current as Record<string, unknown>)
    current = (current as { cause?: unknown }).cause
  }
  return chain
}

/** What a failed outline request was: decides whether the fallback model is asked. */
export function outlineFailureKind(error: unknown): 'budget' | 'timeout' | 'busy' | 'other' {
  if (findAIBudgetExceededError(error)) return 'budget'
  const chain = causeChain(error)
  const text = (value: unknown) => (typeof value === 'string' ? value : '')
  if (
    chain.some(
      (entry) =>
        // The SDK timeout class inherits name="Error" and omits the original fetch cause.
        (typeof OpenAI.APIConnectionTimeoutError === 'function' &&
          entry instanceof OpenAI.APIConnectionTimeoutError) ||
        [
          'PROVIDER_TIMEOUT',
          'PROVIDER_EGRESS_TIMEOUT',
          'ETIMEDOUT',
          'UND_ERR_HEADERS_TIMEOUT',
          'UND_ERR_BODY_TIMEOUT',
          'UND_ERR_CONNECT_TIMEOUT',
        ].includes(text(entry.code)) ||
        /timeout/i.test(text(entry.name)) ||
        text(entry.name) === 'AbortError'
    )
  )
    return 'timeout'
  const status = chain
    .flatMap((entry) => [entry.status, entry.statusCode, entry.httpStatus])
    .find((value): value is number => typeof value === 'number')
  if (status !== undefined && (status === 408 || status === 429 || status >= 500)) return 'busy'
  if (
    chain.some((entry) =>
      ['PROVIDER_CAPACITY_TIMEOUT', 'ECONNRESET', 'UND_ERR_SOCKET'].includes(text(entry.code))
    )
  )
    return 'busy'
  return 'other'
}

export interface OutlineCompletionRequest {
  tenantId: string
  userId: string
  jobId: string
  purpose: string
  profile: ResolvedRuntimeProfile
  system: string
  user: string
  json: boolean
}

export type OutlineCompletion = (request: OutlineCompletionRequest) => Promise<OutlineModelAnswer>

function isChatCompletionsProtocol(profile: ResolvedRuntimeProfile): boolean {
  return String(profile.capability.protocol).endsWith('_chat_completions')
}

/** One request through the accounted provider transport, with this process's own deadline. */
export const directOutlineCompletion: OutlineCompletion = async (request) => {
  const { profile } = request.profile
  const capability = request.profile.capability
  const runtime = await aiModelRuntimeResolver.resolveCredentialForModel({
    userId: request.userId,
    tenantId: request.tenantId,
    model: String(profile.model),
    maxTokens: profile.max_tokens ?? undefined,
  })
  // As in the chat adapter: selection IDs choose credentials; native IDs go to the provider.
  const model = capability.nativeModel ?? runtime.model
  const client = new OpenAI({
    apiKey: runtime.apiKey,
    baseURL: runtime.baseURL ?? undefined,
    timeout: AUDIO_PRESENTATION_OUTLINE_REQUEST_TIMEOUT_MS,
    maxRetries: 0,
    fetch: createProtectedProviderFetch({
      tenantId: request.tenantId,
      timeoutMs: AUDIO_PRESENTATION_OUTLINE_REQUEST_TIMEOUT_MS,
      maxBytes: AUDIO_PRESENTATION_OUTLINE_MAX_RESPONSE_BYTES,
      accounting: {
        actorUserId: request.userId,
        servicePrincipal: 'audio-presentation',
        workload: AUDIO_PRESENTATION_OUTLINE_WORKLOAD,
        runtimeKey: AUDIO_PRESENTATION_OUTLINE_RUNTIME_KEY,
        lane: AUDIO_PRESENTATION_LANE,
        provider: runtime.provider_name,
        model,
        credentialId: runtime.credentialId,
        protocol: String(capability.protocol),
        jobId: request.jobId,
      },
      accountingBoundary: new ProviderAttemptAccounting(getDatabase()),
    }),
  })
  // Demo 2026-10-19, attempt 59bb3566-9094-4ddf-a29a-91d7fb69da51: the unchanged
  // Hitzeschutz outline completed at 10,601 output tokens (finish_reason=stop) with max_tokens
  // 24,576; omission had cut both outline and repair off at the provider default of 8,192.
  // Apply it only to this model's whole outline/repair; an explicit profile limit takes priority.
  const measuredOutlineBudget =
    capability.provider === 'tokenplan' && model === 'deepseek-v4.1-flash' &&
    (request.purpose === 'outline' || request.purpose === 'repair') ? 24_576 : undefined
  const outputLimit = resolveRequestOutputLimit({
    explicit: profile.max_tokens ?? measuredOutlineBudget,
    capability,
  })
  const thinking = Boolean(profile.thinking_enabled)
  const ownServer = thinking || profile.reasoning_enabled ? {}
    : await ownServerThinkingOff(request.tenantId, runtime.credentialId, model)
  const startedAt = Date.now()
  const response = await unwrapAIBudgetExceededError(
    client.chat.completions.create({
      model,
      messages: [
        { role: 'system', content: request.system },
        { role: 'user', content: request.user },
      ],
      ...(outputLimit.maxTokens !== null ? { max_tokens: outputLimit.maxTokens } : {}),
      ...(request.json && capability.supportsResponseFormatJson
        ? { response_format: { type: 'json_object' as const } }
        : {}),
      ...(typeof profile.temperature === 'number' && !thinking
        ? { temperature: profile.temperature }
        : {}),
      // This call bypasses the adapter layer, so the thinking switch is put on the wire here.
      ...directCallThinkingParams({
        provider: runtime.provider_name,
        model,
        thinkingEnabled: thinking,
        thinkingConfig: (profile.thinking_config ?? null) as Record<string, unknown> | null,
      }),
      ...ownServer,
      ...(capability.reasoningParamLocation === 'reasoning_effort' &&
      profile.reasoning_enabled &&
      profile.reasoning_effort
        ? { reasoning_effort: profile.reasoning_effort as never }
        : {}),
    })
  )
  const choice = response.choices[0]
  const details = (response.usage as { completion_tokens_details?: { reasoning_tokens?: number } } | undefined)
    ?.completion_tokens_details
  return {
    text: choice?.message?.content ?? '',
    stop_reason:
      choice?.finish_reason === 'stop' ? 'final' : (choice?.finish_reason ?? 'unknown'),
    usage: {
      input_tokens: response.usage?.prompt_tokens,
      output_tokens: response.usage?.completion_tokens,
      reasoning_tokens: details?.reasoning_tokens,
      total_tokens: response.usage?.total_tokens,
    },
    model,
    duration_ms: Date.now() - startedAt,
  }
}

/** A model of a protocol the direct transport does not speak: the gateway, with its own limits. */
function gatewayCompletion(gateway: Pick<AIModelGateway, 'generate'>): OutlineCompletion {
  return async (request) => {
    const messages: SaraModelMessage[] = [
      { role: 'system', content: [textBlock(request.system)] },
      { role: 'user', content: [textBlock(request.user)] },
    ]
    const startedAt = Date.now()
    const response = await gateway.generate({
      workload: AUDIO_PRESENTATION_OUTLINE_WORKLOAD,
      resolved_profile: request.profile,
      runtime_context: {
        tenant_id: request.tenantId,
        user_id: request.userId,
        runtime_key: AUDIO_PRESENTATION_OUTLINE_RUNTIME_KEY,
        lane: AUDIO_PRESENTATION_LANE,
        trace_id: randomUUID(),
        metadata: { job_id: request.jobId, audio_presentation_step: request.purpose },
      },
      messages,
      // The fallback is this module's, once, for every transport.
      fallback_model: null,
      ...(request.json ? { response_format: { type: 'json_object' } } : {}),
    })
    return {
      text: response.final_text,
      stop_reason: response.stop_reason,
      usage: response.usage,
      model: response.model,
      duration_ms: Date.now() - startedAt,
    }
  }
}

export interface OutlineModelDeps {
  resolveProfile: typeof resolveOutlineProfile
  /** The workspace's fallback model (Settings → AI); `null` when none is set. */
  fallbackModel(tenantId: string): Promise<string | null>
  direct: OutlineCompletion
  gateway: OutlineCompletion
}

function defaultDeps(): OutlineModelDeps {
  return {
    resolveProfile: resolveOutlineProfile,
    fallbackModel: async (tenantId) =>
      (
        await TenantEffectiveAISettingsResolver.forDatabase(getDatabase()).resolveAIRuntimeSettings(
          tenantId
        )
      ).fallbackModel,
    direct: directOutlineCompletion,
    gateway: gatewayCompletion(new AIModelGateway()),
  }
}

export function createOutlineModel(
  input: {
    tenantId: string
    userId: string
    jobId: string
    /** Runtime profile key from the job's effective settings; `null` = workspace default. */
    profileKey: string | null
    /** The job's effective `outline_thinking`. */
    thinking: ThinkingChoice
  },
  overrides: Partial<OutlineModelDeps> = {}
): OutlineModelPort {
  const deps = { ...defaultDeps(), ...overrides }
  let prepared: Promise<{
    profile: ResolvedRuntimeProfile
    applied: string
    fallback: ResolvedRuntimeProfile | null
  }> | null = null
  const prepare = () =>
    (prepared ??= (async () => {
      const resolved = await deps.resolveProfile(input)
      const primary = applyOutlineThinking(resolved, input.thinking)
      const fallbackModel = await deps.fallbackModel(input.tenantId).catch(() => null)
      const rebound =
        fallbackModel && fallbackModel !== String(resolved.profile.model)
          ? rebindResolvedProfileToModel({ profile: resolved, model: fallbackModel })
          : null
      return {
        profile: primary.profile,
        applied: primary.applied,
        // The same thinking choice, as far as the fallback model offers it.
        fallback: rebound ? applyOutlineThinking(rebound, input.thinking).profile : null,
      }
    })())
  const transportOf = (profile: ResolvedRuntimeProfile) =>
    isChatCompletionsProtocol(profile) ? ('direct' as const) : ('gateway' as const)
  const send = (profile: ResolvedRuntimeProfile, request: Parameters<OutlineModelPort['complete']>[0]) =>
    (transportOf(profile) === 'direct' ? deps.direct : deps.gateway)({
      tenantId: input.tenantId,
      userId: input.userId,
      jobId: input.jobId,
      purpose: request.purpose,
      profile,
      system: request.system,
      user: request.user,
      json: request.json,
    })
  return {
    async describe() {
      const current = await prepare()
      const transport = transportOf(current.profile)
      return {
        provider: String(current.profile.profile.provider),
        model: String(current.profile.profile.model),
        context_window:
          typeof current.profile.capability.contextWindow === 'number'
            ? current.profile.capability.contextWindow
            : null,
        profile_source:
          input.profileKey === null ? current.profile.source : `profile:${input.profileKey}`,
        thinking: current.applied,
        transport,
        request_timeout_ms:
          transport === 'direct' ? AUDIO_PRESENTATION_OUTLINE_REQUEST_TIMEOUT_MS : null,
        fallback_model: current.fallback ? String(current.fallback.profile.model) : null,
      }
    },
    async complete(request) {
      const current = await prepare()
      const primaryModel = String(current.profile.profile.model)
      const startedAt = Date.now()
      try {
        return await send(current.profile, request)
      } catch (error) {
        const kind = outlineFailureKind(error)
        // A closed budget and a rejected key are the same on any model of this workspace's keys.
        if (kind === 'budget' || kind === 'other') throw error
        const what =
          kind === 'timeout'
            ? 'did not answer before the request timed out'
            : 'could not serve the request (overloaded or rate-limited)'
        const fail = (cause: unknown, tried: string) =>
          new AudioPresentationOutlineModelError(
            kind === 'timeout' ? 'OUTLINE_MODEL_TIMEOUT' : 'OUTLINE_MODEL_UNAVAILABLE',
            `The model ${primaryModel} ${what} while writing the slides${tried}. The source text is kept; retry this presentation later, or choose another model or a lower thinking level in the presentation process settings.`,
            {
              model: primaryModel,
              fallback_model: current.fallback ? String(current.fallback.profile.model) : null,
              request_timeout_ms: AUDIO_PRESENTATION_OUTLINE_REQUEST_TIMEOUT_MS,
              duration_ms: Date.now() - startedAt,
              thinking: current.applied,
              step: request.purpose,
            },
            cause
          )
        if (!current.fallback || AUDIO_PRESENTATION_OUTLINE_FALLBACK_ATTEMPTS < 1) {
          throw fail(error, ' (no fallback model is set under Settings → AI)')
        }
        const fallbackModel = String(current.fallback.profile.model)
        try {
          const answer = await send(current.fallback, request)
          return { ...answer, model: answer.model ?? fallbackModel, fallback_used: true }
        } catch (fallbackError) {
          if (outlineFailureKind(fallbackError) === 'budget') throw fallbackError
          throw fail(fallbackError, `, and the fallback model ${fallbackModel} failed as well`)
        }
      }
    },
  }
}
