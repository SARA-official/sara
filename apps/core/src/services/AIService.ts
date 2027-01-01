import type { AIProvider, ChatMessage, AIUsage, NativeToolDefinition, NativeToolCall, NativeToolTurnResult } from '../ai-runtime/messages/chatTurnTypes'
export type { AIProvider, ChatMessage, AIUsage, NativeToolDefinition, NativeToolCall, NativeToolTurnResult } from '../ai-runtime/messages/chatTurnTypes'
import { recoverChatOutputLimit } from './ChatOutputLimitRecovery'
import type { ChatAnswerDispatch } from '@sara/contracts'
import { captureChatAnswerDispatch } from '../ai-runtime/traces/AICallTraceService'
import type { RunSettings } from '../ai-employees/canonical/sources/shared/runSettings'
import type { ProviderStreamDelta, SerializedProviderRequest } from '../ai-runtime/gateway/types'
import { compactNoteWorkload, type ChatTurnGateway, type NativeToolTurnInput } from '../ai-runtime/gateway/chatTurnGateway'
export type { NativeToolTurnInput, ChatVisibleReplyRecovery } from '../ai-runtime/gateway/chatTurnGateway'
import { toolSchemaCompiler } from '../ai-runtime/tools/ToolSchemaCompiler'
/**
 * AI Service
 *
 * Handles integration with multiple AI providers (Anthropic, OpenAI) for chat responses
 */

import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import { env } from '../config/env'
import { getProviderAdapter } from '../ai-runtime/adapters'
import { nativeJudgmentUnsupported } from '../ai-runtime/adapters/TypeSafeSystemOneAdapter'
import {
  requireRequestOutputLimit,
  resolveRequestOutputLimit,
} from '../ai-runtime/capabilities/outputLimit'
import {
  getCapabilityByModel,
  getProviderModelCapability,
  parseChatModelSelection,
} from '../ai-runtime/capabilities/modelRegistry'
import { normalizeProviderKey } from '../ai-runtime/capabilities/providerCapabilities'
import { storedThinkingParams } from '../ai-runtime/capabilities/thinkingControl'
import { THINKING_OFF, type ThinkingProfileFields } from '../ai-runtime/capabilities/thinkingLevel'
import {
  assertProviderAdapterEnabled,
  createProfileFailoverPlan,
  logProviderFailover,
  rebindResolvedProfileToModel,
  toolSafeResolvedProfile,
} from '../ai-runtime/gateway'
import { createProviderClientDispatcher } from '../ai-runtime/gateway/capturingProviderClientDispatcher'
import {
  fromLegacyChatMessages,
  fromNativeToolDefinitions,
  fromCanonicalAgentMessages,
  logProviderProtocolStateProjection,
  projectProviderProtocolStateForTarget,
  validateCanonicalMessages,
} from '../ai-runtime/messages'
import { AIModelGateway, type GenerateResult, type ToolLoopResult } from '../ai-runtime/gateway'
import type {
  SaraModelMessage,
} from '../ai-runtime/messages'
import type { SaraToolDefinition, SaraToolRuntimeContext } from '../ai-runtime/tools'
import { runtimeProfileResolver, type AIRequestRuntimeOptions } from '../ai-runtime/profiles'
import { getDatabase } from '../config/database'
import { TenantEffectiveAISettingsResolver } from './TenantEffectiveAISettingsResolver'
import {
  rethrowAIBudgetExceededError,
  unwrapAIBudgetExceededError,
} from '../ai-runtime/usage/budget'
import {
  providerThinkingRequestOptions,
  providerAllowsForcedToolChoice,
  type AIProviderThinkingMode,
} from './AIProviderThinkingPolicy'
import { createProtectedProviderFetch } from './TenantProviderTransport'
import { aiCallTraceService, aiToolCallTraceService, isBrokenToolCall } from '../ai-runtime/traces'
import { aiModelRuntimeResolver } from './AIModelRuntimeResolver'
import { beginLogolyticsProviderCall, withoutLogolyticsProviderCall } from '../observability/logolytics'
import { ownServerThinkingOff } from './ModelCapabilityService'

/** Inspect the serialized wire request, never retain an image URL or its bytes. */
function imageInputDiagnostics(request: Record<string, unknown>) {
  const images: Array<{ mime: string | null; byte_length: number | null }> = []
  const messages = Array.isArray(request.messages) ? request.messages : []
  for (const message of messages) {
    if (!message || typeof message !== 'object' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'image_url') {
        const url = block.image_url?.url
        const encoded =
          typeof url === 'string'
            ? /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(url)
            : null
        images.push({
          mime: encoded?.[1] ?? null,
          byte_length: encoded ? Buffer.byteLength(encoded[2], 'base64') : null,
        })
      } else if (block.type === 'image' && block.source?.type === 'base64') {
        const source = block.source
        images.push({
          mime:
            typeof source.media_type === 'string' &&
            /^image\/(png|jpeg|webp|gif)$/.test(source.media_type)
              ? source.media_type
              : null,
          byte_length:
            typeof source.data === 'string' ? Buffer.byteLength(source.data, 'base64') : null,
        })
      }
    }
  }
  return {
    provider_model_id: typeof request.model === 'string' ? request.model : null,
    image_inputs_attached: images.length,
    image_inputs: images,
  }
}

// ============================================================================
// Types
// ============================================================================

export type AIMode = 'standard' | 'general' | 'brainstorm' | 'research' | 'structure' | 'fact_check'

export interface AIServiceConfig {
  apiKey?: string
  /** Approved FOSS endpoints are admitted only through the canonical provider dispatcher. */
  approvedEndpointMode?: 'local' | 'custom'
  model?: string
  maxTokens?: number
  provider?: AIProvider
  baseURL?: string // For custom providers (e.g., DeepSeek)
  /** Workspace-configured fallback governs generation; caller fallback applies only when absent. */
  runtimeOptions?: AIRequestRuntimeOptions
  /** Accounted context for workload calls without an explicit per-call context. */
  runtimeContext?: SaraToolRuntimeContext
  tenantId: string
  actorUserId?: string | null
  servicePrincipal?: string
  workload?: string
  runtimeKey?: string
  /** Source settings supplied by the canonical loop, independent of accounting/model keys. */
  canonicalRunSettings?: RunSettings
  lane?: string
  credentialId?: string | null
  resolvedProvider?: string
  logicalRequestId?: string | null
  providerThinkingMode?: AIProviderThinkingMode
  /** Stored thinking choice of the workload's profile, for a caller without a resolved profile. */
  thinking?: ThinkingProfileFields
  /** Runs before a retry or a fallback model gets the text; throws when the source may no longer be read. */
  recheckSource?: () => Promise<void>
}

interface NativeToolAttemptInput extends NativeToolTurnInput {
  /** Ephemeral retry override, never written to the selected profile. */
  outputLimitTokens?: number
  outputLimitTarget?: ChatAnswerDispatch
}

function requestLimitTokens(request: unknown): number | null {
  const record = request && typeof request === 'object' ? (request as Record<string, unknown>) : {}
  const value = record.max_tokens ?? record.max_completion_tokens ?? record.max_output_tokens
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * One place that turns a provider "stopped at the output limit" into the typed signal and a
 * content-free log line, for every workload and both the adapter and the SDK path. Before this,
 * only truncated tool calls were refused (issue 2078); a cut plain answer or a cut JSON object
 * looked like an ordinary result to every caller.
 */
function outputLimitSignal(input: {
  stopReason: string | null | undefined
  limitTokens: number | null
  workload: string | undefined
  provider: string
  model: string
}): { outputLimitReached?: { limitTokens: number | null } } {
  if (input.stopReason !== 'length' && input.stopReason !== 'max_tokens') return {}
  console.warn('[ai-output-limit] provider stopped at the output limit', {
    code: 'PROVIDER_OUTPUT_LIMIT_REACHED',
    workload: input.workload ?? 'unknown',
    provider: input.provider,
    model: input.model,
    limit_tokens: input.limitTokens,
  })
  return { outputLimitReached: { limitTokens: input.limitTokens } }
}

export interface ContextData {
  type: 'none' | 'inbox' | 'task' | 'contact' | 'project' | 'company'
  id?: string
  name?: string
  data?: Record<string, any>
}

/**
 * Detect provider from model ID
 * For OpenAI-compatible models, check if model name starts with known prefixes
 */
function detectProvider(model: string): AIProvider {
  // Check model name prefixes
  if (model.startsWith('claude-')) return 'anthropic'
  if (model.startsWith('gpt-')) return 'openai'
  if (model.startsWith('deepseek-')) return 'openai'
  if (model.startsWith('glm-')) return 'openai'
  if (model.startsWith('command-')) return 'openai'

  // Default to OpenAI-compatible for integrations-backed custom models
  return 'openai'
}

/**
 * How much of an unparseable tool-arguments string reaches the log.
 *
 * The cut exists so the untruncated value never travels: these strings are model output that
 * echoes user content, so they are sliced at the point of capture -- inside the catch, before
 * anything is handed to the logger -- rather than trimmed by whoever writes them out. A
 * downstream cut would still mean the whole payload sat in a log buffer on its way there.
 * 200 characters is enough to see the opening keys and to tell a payload that was cut off
 * mid-flight from one that was never JSON at all, and short enough that one bad turn cannot
 * push an unbounded amount of content into the operator log.
 */
const MALFORMED_TOOL_ARGUMENTS_LOG_PREFIX_CHARS = 200

/**
 * Emits one bounded operator diagnostic for a tool-arguments string the provider sent and the
 * parser could not read. Purely diagnostic: the caller still proceeds with an empty object, so
 * that a model that genuinely sent nothing and a payload this parser discarded stop looking
 * identical in the record.
 */
function logMalformedNativeToolArguments(input: {
  toolName: string
  rawLength: number
  rawPrefix: string
  error: unknown
}): void {
  console.warn('[ai-tool-arguments] provider tool arguments could not be parsed', {
    code: 'MALFORMED_NATIVE_TOOL_ARGUMENTS',
    tool: input.toolName || null,
    parse_error: input.error instanceof Error ? input.error.message : String(input.error),
    raw_length: input.rawLength,
    raw_prefix_chars: MALFORMED_TOOL_ARGUMENTS_LOG_PREFIX_CHARS,
    raw_prefix_truncated: input.rawLength > MALFORMED_TOOL_ARGUMENTS_LOG_PREFIX_CHARS,
    raw_prefix: input.rawPrefix,
  })
}

// ============================================================================
// AI Service
// ============================================================================

export class AIService implements ChatTurnGateway {
  private anthropicClient: Anthropic | null = null
  private openaiClient: OpenAI | null = null
  private provider: AIProvider
  private resolvedProvider: string
  private answeredFailover: ChatAnswerDispatch['failedOverFrom'] = null
  private model: string
  /** The caller's explicit output limit, or null. There is no built-in default (2026-10-08). */
  private maxTokens: number | null
  private workload: string | undefined
  private runtimeOptions?: AIRequestRuntimeOptions
  private runtimeContext?: SaraToolRuntimeContext
  private readonly canonicalRunSettings?: RunSettings
  private providerThinkingMode: AIProviderThinkingMode
  private readonly thinking?: ThinkingProfileFields
  private readonly tenantId: string
  private readonly actorUserId?: string | null
  private readonly requestedFallbackModel: string | null | undefined
  private readonly primaryCredentialId?: string | null
  private readonly primaryBaseURL?: string
  private usesPlainModelBinding = false
  private readonly recheckSource?: () => Promise<void>

  /** Model-text egress runs on every chat call; the profile flag is no longer read. */
  modelReferenceBrokerEnabled(): boolean {
    return true
  }

  /**
   * SDK-path output limit for OpenAI-compatible providers: the caller's explicit limit, else the
   * model's documented maximum where the provider would apply a lower default, else nothing.
   * The former `|| 4096` here was the hidden cap behind issue 2078.
   */
  private openAIOutputLimitParam(override?: number): { max_tokens?: number } {
    const limit = resolveRequestOutputLimit({
      explicit: override ?? this.maxTokens,
      capability: getProviderModelCapability({
        provider: this.resolvedProvider,
        model: this.model,
      }),
    })
    return limit.maxTokens === null ? {} : { max_tokens: limit.maxTokens }
  }

  /** A workload that says thinking off says it to a model on the operator's own server too. */
  private ownServerThinking(): Promise<Record<string, unknown>> {
    return this.providerThinkingMode === 'disabled'
      ? ownServerThinkingOff(this.tenantId, this.primaryCredentialId, this.model) : Promise.resolve({})
  }

  /** Anthropic's Messages API rejects a request without max_tokens; never invent one. */
  private requiredOutputLimit(override?: number): number {
    return requireRequestOutputLimit({
      explicit: override ?? this.maxTokens,
      capability: getProviderModelCapability({
        provider: this.resolvedProvider,
        model: this.model,
      }),
      model: this.model,
    })
  }

  constructor(config: AIServiceConfig) {
    // Detect provider from model if not specified
    const normalizeModel = (value?: string | null): string | null => {
      const trimmed = value?.trim() || ''
      if (!trimmed) return null
      return trimmed
    }
    const model = normalizeModel(config.model) || ''
    if (!model) {
      throw new Error('No AI model configured. Set the model in Settings > Integrations.')
    }
    this.primaryCredentialId = config.credentialId
    this.primaryBaseURL = config.baseURL
    this.tenantId = config.tenantId
    this.canonicalRunSettings = config.canonicalRunSettings
    this.actorUserId = config.actorUserId
    this.provider = config.provider || detectProvider(model)
    this.resolvedProvider = (
      config.resolvedProvider ||
      getCapabilityByModel(model)?.provider ||
      this.provider
    )
      .trim()
      .toLowerCase()
    // For a released server the selection id stands in for the key and names the exact server.
    // A bare model name could match a hosted model, so the service keeps the selection id instead.
    const local = parseChatModelSelection(config.apiKey ?? '')
    this.model = local?.selectionModel ?? model
    this.maxTokens =
      typeof config.maxTokens === 'number' &&
      Number.isFinite(config.maxTokens) &&
      config.maxTokens >= 1
        ? Math.trunc(config.maxTokens)
        : null
    this.workload = config.workload ?? config.runtimeKey
    this.runtimeOptions = config.runtimeOptions
    const profile = config.runtimeOptions?.resolvedProfile
    if (local && profile && profile.profile.model !== local.selectionModel) {
      const rebound = rebindResolvedProfileToModel({ profile, model: local.selectionModel })
      if (!rebound) throw new Error('The selected local model has no supported runtime profile.')
      this.runtimeOptions = { ...config.runtimeOptions, resolvedProfile: rebound }
    }
    this.requestedFallbackModel = config.runtimeOptions?.fallbackModel
    if (
      config.runtimeContext &&
      (config.runtimeContext.tenant_id !== config.tenantId ||
        (config.runtimeContext.user_id ?? null) !== (config.actorUserId ?? null))
    ) {
      throw new Error('AI workload context must match the configured tenant and actor.')
    }
    // The workload already resolved this authenticated actor. A producer's legacy SDK
    // servicePrincipal is an accounting label, not headless authority in the dispatcher.
    this.runtimeContext =
      config.runtimeContext ??
      (config.tenantId && config.actorUserId
        ? {
            tenant_id: config.tenantId,
            user_id: config.actorUserId,
            runtime_key:
              config.runtimeKey || config.runtimeOptions?.runtimeKey || 'legacy.ai-service',
            lane: config.lane || 'chat',
            trace_id: crypto.randomUUID(),
            metadata: {
              workload: config.workload || config.runtimeKey || 'legacy.ai-service',
              ...(config.logicalRequestId ? { logical_request_id: config.logicalRequestId } : {}),
            },
          }
        : undefined)
    this.thinking = config.thinking
    this.recheckSource = config.recheckSource
    this.providerThinkingMode = config.providerThinkingMode ??
      (config.thinking && !config.thinking.thinking_enabled ? 'disabled' : 'provider_default')

    console.log(
      '[AIService] Constructor called with config.model:',
      config.model,
      '- using model:',
      this.model,
      'for provider:',
      this.provider
    )

    const apiKey = config.apiKey || ''
    if (config.approvedEndpointMode && process.env.SARA_DEPLOYMENT_MODE === 'foss' &&
        config.runtimeOptions?.resolvedProfile && config.canonicalRunSettings) {
      // The canonical adapter does not use either legacy SDK client for this model.
      return
    }

    if (!apiKey) {
      throw new Error(
        'No AI API key configured. Resolve credentials through Settings > Integrations before creating AIService.'
      )
    }

    const protectedFetch = createProtectedProviderFetch({
      tenantId: config.tenantId,
      timeoutMs: 120_000,
      accounting: {
        actorUserId: config.actorUserId,
        servicePrincipal: config.servicePrincipal || 'ai-service',
        workload: config.workload || 'legacy.ai-service',
        runtimeKey: config.runtimeKey || 'legacy.ai-service',
        lane: config.lane || 'chat',
        provider: config.resolvedProvider || config.provider || this.provider,
        model: this.model,
        credentialId: config.credentialId,
        logicalRequestId: config.logicalRequestId,
      },
    })

    // SDK retries are disabled so each application call has one physical
    // protected egress attempt. Retry policy belongs at the accounted boundary.
    if (this.provider === 'openai') {
      const openaiConfig: ConstructorParameters<typeof OpenAI>[0] = {
        apiKey,
        maxRetries: 0,
        fetch: protectedFetch,
      }
      if (config.baseURL) {
        openaiConfig.baseURL = config.baseURL
      }
      this.openaiClient = new OpenAI(openaiConfig)
    } else {
      this.anthropicClient = new Anthropic({ apiKey, maxRetries: 0, fetch: protectedFetch })
    }
  }

  private assertWorkspaceRuntimeContext(runtimeContext: SaraToolRuntimeContext): void {
    if (
      !runtimeContext.tenant_id ||
      runtimeContext.tenant_id !== this.tenantId ||
      (this.actorUserId && runtimeContext.user_id !== this.actorUserId) ||
      (this.runtimeContext &&
        (runtimeContext.user_id !== this.runtimeContext.user_id ||
          (!this.runtimeContext.user_id &&
            runtimeContext.agent_id !== this.runtimeContext.agent_id)))
    )
      throw new Error('AI workload context override must retain its tenant and actor.')
  }

  private async resolveWorkspaceFallbackModel(
    runtimeContext: SaraToolRuntimeContext,
    callerFallback: string | null | undefined
  ): Promise<string | null | undefined> {
    this.assertWorkspaceRuntimeContext(runtimeContext)
    const workspaceFallbackModel = (
      await TenantEffectiveAISettingsResolver.forDatabase(getDatabase()).resolveAIRuntimeSettings(
        runtimeContext.tenant_id
      )
    ).fallbackModel
    // The configured workspace failover governs every generation entry point, including
    // an old caller that passes null or another model. No second failover layer is added.
    return workspaceFallbackModel ?? callerFallback
  }

  /** Adapt the caller's already selected model; never select a second primary profile. */
  private async prepareWorkspaceRuntime(runtimeContext: SaraToolRuntimeContext): Promise<void> {
    this.assertWorkspaceRuntimeContext(runtimeContext)
    let resolvedProfile = this.runtimeOptions?.resolvedProfile
    if (!resolvedProfile && this.resolvedProvider === 'typesafe') throw nativeJudgmentUnsupported()
    if (!resolvedProfile) {
      const registered = getProviderModelCapability({
        provider: this.resolvedProvider,
        model: this.model,
      })
      const compatibleProtocol =
        this.provider === 'anthropic'
          ? ('anthropic_messages' as const)
          : this.resolvedProvider === 'openrouter'
            ? ('openrouter_chat_completions' as const)
            : this.resolvedProvider === 'deepseek'
              ? ('deepseek_chat_completions' as const)
              : this.resolvedProvider === 'zai'
                ? ('zai_chat_completions' as const)
                : ('openai_chat_completions' as const)
      // Unknown model details stay unknown: these conservative adapter placeholders never
      // filter the primary's SDK-shaped request and are never persisted as model facts.
      const ownServerOff = !registered && Object.keys(await this.ownServerThinking()).length > 0
      const capability = registered
        ? {
            ...registered,
            protocol:
              registered.protocol === 'openai_responses'
                ? ('openai_chat_completions' as const)
                : registered.protocol,
          }
        : {
            provider: normalizeProviderKey(this.resolvedProvider) ?? this.provider,
            model: this.model,
            label: this.model,
            protocol: compatibleProtocol,
            supportsTools: false,
            supportsParallelTools: false,
            supportsToolChoice: false,
            supportsReasoning: false,
            reasoningParamLocation: 'none' as const,
            supportedReasoningEfforts: [],
            supportsThinking: false,
            thinkingParamLocation: ownServerOff ? 'reasoning_effort_off' as const : 'none' as const,
            supportedThinkingModes: [],
            requiresReasoningReplayForToolCalls: false,
            preservesNativeToolTranscript: false,
            supportsResponseFormatJson: false,
            supportsStructuredOutput: false,
            supportsStreaming: false,
            disabledParamsWhenThinking: [],
          }
      resolvedProfile = {
        profile: {
          id: 'ephemeral:workload-model',
          tenant_id: runtimeContext.tenant_id,
          profile_key: 'ephemeral.workload-model',
          label: 'Selected workload model',
          description: null,
          provider: this.resolvedProvider,
          model: this.model,
          protocol: capability.protocol,
          is_enabled: true,
          is_system: false,
          max_tokens: this.maxTokens,
          temperature: null,
          top_p: null,
          presence_penalty: null,
          frequency_penalty: null,
          response_format: {},
          ...(this.thinking ?? THINKING_OFF),
          tool_mode: 'auto',
          runtime_flags: {},
        },
        capability,
        source: 'legacy_agent_model_config',
        warnings: [],
        disabled_parameters: [],
        resolution_trace: [
          {
            step: 'configured_workload_model',
            matched: true,
            reason: 'Adapter binding preserves the model already selected by the workload.',
          },
        ],
      }
      this.usesPlainModelBinding = true
    }
    const fallbackModel = await this.resolveWorkspaceFallbackModel(
      runtimeContext,
      this.requestedFallbackModel
    )
    this.runtimeOptions = { ...this.runtimeOptions, resolvedProfile, fallbackModel }
  }

  /** Return the process-local product default. Legacy global DB prompt reads
   * are intentionally disabled until tenant-aware prompt governance exists. */
  private async getSystemPromptFromDB(): Promise<string> {
    return this.getDefaultSystemPrompt()
  }

  /**
   * Get mode prompt from database (with fallback to hardcoded)
   */
  private async getModePromptFromDB(modeKey: string): Promise<string> {
    return this.getDefaultModePrompt(modeKey)
  }

  /**
   * Get default system prompt (fallback)
   */
  private getDefaultSystemPrompt(): string {
    return `You are SARA, an AI assistant for a CRM system. Your role is to help users manage their relationships, tasks, and business data.

Key capabilities:
- Draft emails and messages to contacts
- Analyze relationships between people and companies
- Suggest next actions based on context
- Query and interpret CRM data
- Create structured outputs (tasks, proposals, notes)

Communication style:
- Be concise and actionable
- Use bullet points for clarity
- Ask clarifying questions when needed
- Provide specific suggestions rather than general advice
- Format responses in markdown when helpful`
  }

  /**
   * Get default mode prompt (fallback)
   */
  private getDefaultModePrompt(modeKey: string): string {
    const defaults: Record<string, string> = {
      standard: `Balance creativity with practicality
Provide actionable advice
Be direct and efficient
Focus on what matters most`,

      brainstorm: `Generate multiple creative ideas and alternatives
Think outside the box and explore unconventional approaches
Use "What if..." and "Have you considered..." prompts
Present ideas in structured lists
Encourage exploration of possibilities`,

      research: `Provide thorough, well-researched information
Cite sources and data when available
Present multiple perspectives on issues
Identify knowledge gaps and uncertainties
Suggest areas for further investigation
Use analytical and evidence-based reasoning`,

      structure: `Organize information in clear hierarchies and frameworks
Use structured formats (tables, outlines, diagrams in text)
Break down complex ideas into components
Identify relationships and dependencies
Create actionable plans with clear steps`,

      fact_check: `Verify claims and statements critically
Identify assumptions and potential biases
Distinguish between facts, opinions, and probabilities
Flag uncertain or contradictory information
Request evidence for significant claims
Be precise and accurate in your responses`,
    }

    return defaults[modeKey] || ''
  }

  /**
   * Generate system prompt based on context and mode
   */
  private async generateSystemPrompt(context?: ContextData, mode?: AIMode): Promise<string> {
    // Get base system prompt from database
    let prompt = await this.getSystemPromptFromDB()

    // Add mode-specific instructions
    if (mode) {
      const modePrompt = await this.getModePromptFromDB(mode)
      if (modePrompt) {
        prompt += `\n\n## Current Mode: ${mode.toUpperCase()}\n\n${modePrompt}`
      }
    }

    // Add context-specific instructions
    const hasContextPayload =
      !!context?.data && typeof context.data === 'object' && Object.keys(context.data).length > 0
    if (context && (context.type !== 'none' || hasContextPayload)) {
      prompt += `\n\n# Context\n\n<context>\n`
      prompt += `<type>${context.type === 'none' ? 'workspace' : context.type}</type>\n`

      if (context.id) {
        prompt += `<id>${context.id}</id>\n`
      }

      if (context.data) {
        const contextData = context.data
        prompt += `<data>\n`

        // NEW: Handle claims from ChatContextResolver v2
        if (context.data.claims && Array.isArray(context.data.claims)) {
          prompt += `  <context_claims>\n`
          prompt += `    <intent>${context.data.intent || 'basic'}</intent>\n`
          prompt += `    <tier>${context.data.tier || 1}</tier>\n`
          prompt += `    <total_tokens>${context.data.tokens || 0}</total_tokens>\n\n`

          // Group claims by tier for better organization
          const tier1Claims = context.data.claims.filter((c: any) => c.tier === 1)
          const tier2Claims = context.data.claims.filter((c: any) => c.tier === 2)
          const tier3Claims = context.data.claims.filter((c: any) => c.tier === 3)

          if (tier1Claims.length > 0) {
            prompt += `    <!-- Tier 1: Entity Details -->\n`
            tier1Claims.forEach((claim: any) => {
              prompt += `    [${claim.relevance.toFixed(2)}] ${claim.text}\n`
            })
            prompt += `\n`
          }

          if (tier2Claims.length > 0) {
            prompt += `    <!-- Tier 2: Relations & History -->\n`
            tier2Claims.forEach((claim: any) => {
              prompt += `    [${claim.relevance.toFixed(2)}] ${claim.text}\n`
            })
            prompt += `\n`
          }

          if (tier3Claims.length > 0) {
            prompt += `    <!-- Tier 3: Knowledge Base -->\n`
            tier3Claims.forEach((claim: any) => {
              prompt += `    [${claim.relevance.toFixed(2)}] ${claim.text}\n`
              if (claim.metadata?.source) {
                prompt += `    (Source: ${claim.metadata.source})\n`
              }
            })
            prompt += `\n`
          }

          prompt += `  </context_claims>\n\n`
          prompt += `  **IMPORTANT:** Use the context claims above to provide accurate, specific information.\n`
          prompt += `  The claims are ranked by relevance (0-1 score). Higher scored items are more important.\n`
          prompt += `  Reference specific details from these claims in your responses.\n\n`
        }

        // Include web search results if present
        if (context.data.webSearch) {
          prompt += `  <web_search>\n`
          prompt += `    ${context.data.webSearch}\n`
          prompt += `  </web_search>\n\n`
          prompt += `  **IMPORTANT:** The user asked a question that required current information from the web.\n`
          prompt += `  Use the search results above to provide accurate, up-to-date information.\n`
          prompt += `  Cite your sources by mentioning the title and URL of the sources you use.\n\n`
        }

        // Include all data from the selected entity.
        if (context.type === 'contact' && context.data.contact) {
          const contact = context.data.contact
          if (contact.first_name || contact.last_name) {
            prompt += `  <name>${contact.first_name || ''} ${contact.last_name || ''}</name>\n`
          }
          if (contact.email) prompt += `  <email>${contact.email}</email>\n`
          if (contact.company) prompt += `  <company>${contact.company}</company>\n`
          if (contact.notes) prompt += `  <notes>${contact.notes}</notes>\n`
          if (contact.phone) prompt += `  <phone>${contact.phone}</phone>\n`
        } else if (context.type === 'company' && context.data.company) {
          const company = context.data.company
          if (company.name) prompt += `  <name>${company.name}</name>\n`
          if (company.website) prompt += `  <website>${company.website}</website>\n`
          if (company.notes) prompt += `  <notes>${company.notes}</notes>\n`
        } else if (context.type === 'project' && context.data.project) {
          const project = context.data.project
          if (project.name) prompt += `  <name>${project.name}</name>\n`
          if (project.description) prompt += `  <description>${project.description}</description>\n`
          if (project.status) prompt += `  <status>${project.status}</status>\n`
        } else if (context.type === 'task' && context.data.task) {
          const task = context.data.task
          if (task.title) prompt += `  <title>${task.title}</title>\n`
          if (task.description) prompt += `  <description>${task.description}</description>\n`
          if (task.status) prompt += `  <status>${task.status}</status>\n`
        }

        // Include any other data fields
        Object.keys(contextData).forEach((key) => {
          if (
            ![
              'contact',
              'company',
              'project',
              'task',
              'claims',
              'intent',
              'tier',
              'tokens',
              'resolved_at',
            ].includes(key)
          ) {
            prompt += `  <${key}>${JSON.stringify(contextData[key])}</${key}>\n`
          }
        })

        prompt += `</data>\n`
      }

      prompt += `</context>\n`

      if (
        context.data &&
        typeof context.data.active_capabilities_manual === 'string' &&
        context.data.active_capabilities_manual.trim()
      ) {
        prompt += `\n# Active Capabilities\n\n`
        prompt += `<active_capabilities>\n${context.data.active_capabilities_manual}\n</active_capabilities>\n`
      }

      if (context.type !== 'none') {
        prompt += `\nYou are discussing the ${context.type}${context.name ? ` "${context.name}"` : ''}. Reference specific details from the context above in your responses.\n`
      } else {
        prompt += `\nUse the workspace context above as live tenant data. Do not claim you lack database access when context data is present.\n`
      }
    }

    prompt += `\n\n# Guardrails\n\n`
    prompt += `- For casual requests (for example greetings, jokes, or general chat), respond directly and naturally.\n`
    prompt += `- Do NOT suggest creating tasks, reminders, proposals, or CRM records unless the user explicitly asks to create/execute something.\n`
    prompt += `- Do not invent unavailable real-time capabilities.\n`

    return prompt
  }

  /**
   * Non-streaming chat completion using Anthropic
   */
  private async chatCompletionAnthropic(
    messages: ChatMessage[],
    systemPrompt: string
  ): Promise<{ content: string; reasoning?: string; usage?: AIUsage }> {
    if (!this.anthropicClient) {
      throw new Error('Anthropic client not initialized')
    }

    const anthropicMessages = messages
      .filter((msg) => msg.role !== 'system')
      .map((msg) => ({
        role: msg.role as 'user' | 'assistant',
        content: msg.content,
      }))

    const response = await unwrapAIBudgetExceededError(
      this.anthropicClient.messages.create({
        model: this.model,
        max_tokens: this.requiredOutputLimit(),
        system: systemPrompt,
        messages: anthropicMessages,
      })
    )

    const content = response.content
      .filter((block) => block.type === 'text')
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n')

    const inputTokens =
      typeof response.usage?.input_tokens === 'number' ? response.usage.input_tokens : undefined
    const outputTokens =
      typeof response.usage?.output_tokens === 'number' ? response.usage.output_tokens : undefined
    const totalTokens =
      typeof inputTokens === 'number' || typeof outputTokens === 'number'
        ? (inputTokens ?? 0) + (outputTokens ?? 0)
        : undefined

    return {
      content,
      usage: {
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: totalTokens,
      },
    }
  }

  /**
   * Non-streaming chat completion using OpenAI
   */
  private async chatCompletionOpenAI(
    messages: ChatMessage[],
    systemPrompt: string
  ): Promise<{ content: string; reasoning?: string; usage?: AIUsage }> {
    if (!this.openaiClient) {
      throw new Error('OpenAI client not initialized')
    }

    const openaiMessages: Array<{ role: string; content: string }> = messages.map((msg) => ({
      role: msg.role === 'system' ? 'system' : msg.role,
      content: msg.content,
    }))

    // Add system prompt at the beginning if not already present
    if (systemPrompt && !messages.some((m) => m.role === 'system')) {
      openaiMessages.unshift({ role: 'system', content: systemPrompt })
    }

    const ownServer = await this.ownServerThinking()
    const response = await unwrapAIBudgetExceededError(
      this.openaiClient.chat.completions.create({
        model: this.model,
        messages: openaiMessages as any,
        ...this.openAIOutputLimitParam(),
        ...ownServer,
      })
    )

    return {
      content: response.choices[0]?.message?.content || '',
      usage: {
        prompt_tokens:
          typeof response.usage?.prompt_tokens === 'number'
            ? response.usage.prompt_tokens
            : undefined,
        completion_tokens:
          typeof response.usage?.completion_tokens === 'number'
            ? response.usage.completion_tokens
            : undefined,
        total_tokens:
          typeof response.usage?.total_tokens === 'number'
            ? response.usage.total_tokens
            : undefined,
      },
    }
  }

  /**
   * Non-streaming chat completion (for fallback)
   */
  async chatCompletion(
    messages: ChatMessage[],
    context?: ContextData,
    mode?: AIMode
  ): Promise<{ content: string; reasoning?: string; usage?: AIUsage }> {
    const systemPrompt = await this.generateSystemPrompt(context, mode)

    if (this.runtimeContext) {
      // Preserve the plain SDK's system-message semantics while adapting its selected model.
      const plain = !this.runtimeOptions?.resolvedProfile || this.usesPlainModelBinding
      return this.chatCompletionWithTools({
        messages:
          plain && this.provider === 'anthropic'
            ? messages.filter((message) => message.role !== 'system')
            : messages,
        systemPrompt:
          plain &&
          this.provider === 'openai' &&
          messages.some((message) => message.role === 'system')
            ? ''
            : systemPrompt,
        tools: [],
      })
    }
    if (this.provider === 'openai') {
      return this.chatCompletionOpenAI(messages, systemPrompt)
    } else {
      return this.chatCompletionAnthropic(messages, systemPrompt)
    }
  }

  private normalizeNativeToolArguments(value: unknown, toolName: string): Record<string, unknown> {
    if (!value || value === null) {
      return {}
    }

    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (!trimmed) return {}
      try {
        const parsed = JSON.parse(trimmed)
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {}
      } catch (error) {
        // Sliced here, at the point of capture, so `trimmed` itself is never handed to the
        // logger; see MALFORMED_TOOL_ARGUMENTS_LOG_PREFIX_CHARS for why the cut is at this end.
        logMalformedNativeToolArguments({
          toolName,
          rawLength: trimmed.length,
          rawPrefix: trimmed.slice(0, MALFORMED_TOOL_ARGUMENTS_LOG_PREFIX_CHARS),
          error,
        })
        return {}
      }
    }

    if (typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>
    }

    return {}
  }

  async chatCompletionWithTools(input: NativeToolTurnInput): Promise<NativeToolTurnResult> {
    if (!input.recoverOutputLimit || input.runtimeContext?.metadata?.workload === compactNoteWorkload)
      return this.chatCompletionWithToolsOnce(input)
    let target: ChatAnswerDispatch | undefined
    let releasedDeltas: ProviderStreamDelta[] = []
    let retryMaximum: number | undefined
    const result = await recoverChatOutputLimit({
      dispatch: async maximum => {
        retryMaximum = maximum
        const deltas: ProviderStreamDelta[] = []
        const response = await this.chatCompletionWithToolsOnce({ ...input,
          ...(maximum === undefined ? {} : { outputLimitTokens: maximum, outputLimitTarget: target }),
          ...(input.onStreamDelta ? { onStreamDelta: delta => { deltas.push(structuredClone(delta)); return false } } : {}),
        })
        target = response.servedRuntime
        releasedDeltas = deltas
        return response
      },
      maximumFor: response => {
        const model = response.servedRuntime?.model ?? this.runtimeOptions?.resolvedProfile?.profile.model ?? this.model
        const provider = response.servedRuntime?.provider ?? this.runtimeOptions?.resolvedProfile?.capability.provider ?? this.resolvedProvider
        const bound = this.runtimeOptions?.resolvedProfile
        const capability = getProviderModelCapability({ provider, model }) ?? getCapabilityByModel(model) ??
          (bound && [bound.profile.model, bound.capability.nativeModel].includes(model) ? bound.capability : undefined)
        return capability?.maxOutputTokens
      },
      beforeRetry: async () => {
        await input.beforeOutputLimitRetry?.()
        await input.visibleReplyRecovery?.beforeAttempt()
      },
    })
    // Only one complete attempt reaches the visible stream. A cut prefix stays private.
    for (const delta of releasedDeltas) await input.onStreamDelta?.(delta)
    return retryMaximum === undefined ? result : { ...result, outputLimitRetry: { limitTokens: retryMaximum } }
  }

  private async chatCompletionWithToolsOnce(input: NativeToolAttemptInput): Promise<NativeToolTurnResult> {
    if (
      input.requiredToolName &&
      !input.tools.some((tool) => tool.name === input.requiredToolName)
    ) {
      throw new Error(`Required native tool is not defined: ${input.requiredToolName}`)
    }
    input = { ...input, runtimeContext: input.runtimeContext ?? this.runtimeContext }
    if (input.runtimeContext) this.assertWorkspaceRuntimeContext(input.runtimeContext)
    if (input.imageInputs?.length && !this.runtimeOptions?.resolvedProfile) {
      throw new Error('Image inputs require the canonical AI model gateway path.')
    }
    if (
      input.runtimeContext?.runtime_key.startsWith('canonical_agent.') &&
      !this.runtimeOptions?.resolvedProfile
    ) {
      throw new Error(
        'Canonical agent provider calls require a resolved runtime profile and accounted runtime context.'
      )
    }
    if (input.runtimeContext) await this.prepareWorkspaceRuntime(input.runtimeContext)
    const resolvedProfile = this.runtimeOptions?.resolvedProfile
    const needsDeepSeekThinkingAdapter = Boolean(
      resolvedProfile?.capability.provider === 'deepseek' &&
      resolvedProfile.profile.thinking_enabled &&
      input.runtimeContext
    )
    const configuredGatewayEnabled =
      env.AI_MODEL_GATEWAY_ENABLED &&
      env.AI_TOOL_ADAPTERS_ENABLED &&
      (input.runtimeContext?.runtime_key.startsWith('canonical_agent.')
        ? env.AI_TOOL_ADAPTER_CANONICAL_AGENT_ENABLED
        : true)
    const canonicalGatewayRequired = Boolean(
      input.runtimeContext?.runtime_key.startsWith('canonical_agent.')
    )

    if (canonicalGatewayRequired && (!resolvedProfile || !input.runtimeContext)) {
      throw new Error(
        'Canonical agent provider calls require a resolved runtime profile and accounted runtime context.'
      )
    }

    if (
      (canonicalGatewayRequired ||
        input.runtimeContext ||
        configuredGatewayEnabled ||
        needsDeepSeekThinkingAdapter) &&
      resolvedProfile &&
      input.runtimeContext
    ) {
      return this.chatCompletionWithToolsGateway({
        ...input,
        runtimeContext: input.runtimeContext,
      })
    }
    if (input.imageInputs?.length) {
      throw new Error('Image inputs require the canonical AI model gateway path.')
    }
    if (this.provider === 'openai') {
      return this.chatCompletionWithToolsOpenAI(input)
    }
    return this.chatCompletionWithToolsAnthropic(input)
  }

  private async chatCompletionWithToolsGateway(input: NativeToolAttemptInput & {
    runtimeContext: SaraToolRuntimeContext
  }): Promise<NativeToolTurnResult> {
    const resolvedProfile = this.runtimeOptions?.resolvedProfile
    if (!resolvedProfile) {
      throw new Error('Gateway tool call path requires a resolved runtime profile.')
    }
    const effectiveTools = input.requiredToolName
      ? input.tools.filter((tool) => tool.name === input.requiredToolName)
      : input.tools
    const retryProfile = input.outputLimitTarget && input.outputLimitTarget.model !== resolvedProfile.profile.model &&
      input.outputLimitTarget.model !== resolvedProfile.capability.nativeModel
      ? rebindResolvedProfileToModel({ profile: resolvedProfile, model: input.outputLimitTarget.model }) : resolvedProfile
    if (!retryProfile || input.outputLimitTarget && retryProfile.capability.provider !== input.outputLimitTarget.provider) {
      throw new Error('CHAT_OUTPUT_LIMIT_BINDING_UNAVAILABLE')
    }
    const effectiveProfile = toolSafeResolvedProfile({
      profile: input.outputLimitTokens === undefined ? retryProfile : { ...retryProfile,
        profile: { ...retryProfile.profile, max_tokens: input.outputLimitTokens } },
      hasTools: effectiveTools.length > 0,
      forceReasoningOff: this.providerThinkingMode === 'disabled',
    })
    // A plain primary already used this SDK protocol before gateway opt-in. Preserve that
    // admission; explicit profiles and every rebound fallback keep their adapter gates.
    if (!(this.usesPlainModelBinding && effectiveProfile.profile.model === this.model)) {
      assertProviderAdapterEnabled({
        profile: effectiveProfile,
        hasTools: effectiveTools.length > 0,
      })
    }

    const adapter = getProviderAdapter({
      provider: effectiveProfile.capability.provider,
      protocol: effectiveProfile.capability.protocol,
    })
    const legacyMessages: ChatMessage[] = [
      ...(input.systemPrompt ? [{ role: 'system' as const, content: input.systemPrompt }] : []),
      ...input.messages,
    ]
    const conversion = (this.canonicalRunSettings?.historyConversion ??
      (input.runtimeContext.runtime_key.startsWith('canonical_agent.') ? 'canonical' : 'legacy')) === 'canonical'
      ? fromCanonicalAgentMessages(legacyMessages, { toolReplayMode: 'strict_text_fallback' })
      : fromLegacyChatMessages(legacyMessages)
    const canonicalMessages = [...conversion.value, ...(input.imageInputs ?? [])]
    const messageValidation = validateCanonicalMessages(canonicalMessages)
    if (!messageValidation.ok) {
      throw new Error(
        `AI gateway message validation failed before provider call: ${messageValidation.errors
          .map((error) => `${error.code}: ${error.message}`)
          .join('; ')}`
      )
    }
    const canonicalTools = fromNativeToolDefinitions(effectiveTools, 'canonical_agent')
    if (input.chatWire?.toolsJson && !input.requiredToolName) toolSchemaCompiler.bindFrozenTools(canonicalTools, input.chatWire.toolsJson)
    const buildProviderRequest = (
      profile: typeof effectiveProfile,
      targetAdapter: typeof adapter
    ) => {
      const target = {
        // The selected binding owns provider identity. Qwen shares the OpenAI-compatible
        // adapter, so the adapter class alone cannot distinguish those providers.
        provider: profile.capability.provider,
        protocol: profile.capability.protocol,
      }
      const projection = projectProviderProtocolStateForTarget({
        messages: canonicalMessages,
        target,
      })
      if (projection.diagnostic) {
        logProviderProtocolStateProjection(projection.diagnostic)
      }
      const request = targetAdapter.buildInitialRequest({
        profile,
        messages: projection.messages,
        tools: canonicalTools,
        tool_mode: input.requiredToolName ? 'required' : profile.profile.tool_mode,
        runtime_context: input.runtimeContext,
        ...(input.onStreamDelta && ['openai_chat_completions', 'deepseek_chat_completions'].includes(profile.capability.protocol)
          ? { stream: true } : {}),
      })
      if (
        profile.capability.nativeModel &&
        profile.profile.model !== profile.capability.nativeModel
      ) {
        request.selection_model = profile.profile.model
      }
      // For a plain caller, the selected primary retains its exact SDK protocol request.
      // Only the fallback uses the rebound model's registered adapter parameters.
      if (this.usesPlainModelBinding && profile.profile.model === this.model) {
        request.provider = this.resolvedProvider
        request.protocol = profile.capability.protocol
        const sdkRequest =
          this.provider === 'anthropic'
            ? this.anthropicChatRequest(input)
            : this.openAIChatRequest(input)
        // Non-chat canonical tapes must survive the plain-model SDK compatibility branch too.
        // Keep that branch's selected model, parameters and tools; replace only its history.
        if (this.canonicalRunSettings?.historyConversion === 'canonical' &&
            this.canonicalRunSettings.writer !== 'chat_writer') sdkRequest.messages = request.request.messages
        request.request = sdkRequest
      }
      // A required-tool turn offers that singleton even when the conversation froze a wider catalog.
      // Retain its message tape and callbacks without replacing the conversation's stored tool block.
      request.chatWire = input.chatWire && input.requiredToolName
        ? { ...input.chatWire, toolsJson: JSON.stringify(request.request.tools ?? []) } : input.chatWire
      if (input.requiredToolName && !(this.usesPlainModelBinding && profile.profile.model === this.model) &&
          (profile.profile.thinking_enabled || profile.profile.reasoning_enabled) &&
          (request.request.tool_choice === undefined || request.request.tool_choice === 'auto')) {
        console.info('[ai-tool-choice] forced choice omitted; thinking preserved', {
          provider: profile.capability.provider, model: profile.capability.nativeModel ?? profile.profile.model,
          required_tool: input.requiredToolName,
        })
      }
      // Plain-model compatibility can replace the request: keep streaming opt-in on that path too.
      if (input.onStreamDelta && ['openai_chat_completions', 'deepseek_chat_completions'].includes(request.protocol)) {
        request.request.stream = true
        request.request.stream_options = { include_usage: true }
      }
      if (input.runtimeContext.runtime_key === 'canonical_agent.chat') {
        console.info('[ai-provider-image-inputs]', {
          trace_id: input.runtimeContext.trace_id ?? null,
          provider: profile.capability.provider,
          ...imageInputDiagnostics(request.request),
        })
      }
      return {
        request,
        protocolStateProjectionSummary: {
          target,
          replayed_state_count: canonicalMessages.filter(
            (message) =>
              message.role === 'assistant' &&
              message.protocol_state?.provider === target.provider &&
              message.protocol_state.protocol === target.protocol
          ).length,
          dropped_state_count: projection.diagnostic?.count || 0,
          dropped_sources: projection.diagnostic?.source || [],
        },
      }
    }
    const primaryAttempt = buildProviderRequest(effectiveProfile, adapter)
    const providerRequest = primaryAttempt.request
    if (input.inspectMainInput && !input.outputLimitTarget) await input.inspectMainInput(providerRequest)
    let answeringRequest = primaryAttempt.request
    let answeringProtocolStateProjectionSummary = primaryAttempt.protocolStateProjectionSummary
    // The fallback binding is prepared but not built: `buildRequest` runs only if the primary
    // actually fails, and `answeredWith` decides which adapter parses the response, because the
    // fallback may speak a different protocol than the primary.
    let answeredWith = { profile: effectiveProfile, adapter, reboundFallback: false }
    const failoverPlan = await createProfileFailoverPlan({
      // A missed working note must leave the main answer's model and failover identity intact.
      requestedFallbackModel: input.runtimeContext.metadata?.workload === compactNoteWorkload
        ? null : this.runtimeOptions?.fallbackModel,
      profile: effectiveProfile,
      hasTools: effectiveTools.length > 0,
      buildRequest: (binding) => {
        answeredWith = { ...binding, reboundFallback: true }
        const fallbackAttempt = buildProviderRequest(binding.profile, binding.adapter)
        answeringRequest = fallbackAttempt.request
        answeringProtocolStateProjectionSummary = fallbackAttempt.protocolStateProjectionSummary
        return answeringRequest
      },
      onFailover: async (info) => {
        this.answeredFailover = { model: info.primaryModel, model_id: effectiveProfile.profile.model,
          reason: info.reason, http_status: info.httpStatus }
        logProviderFailover({ runtime_context: input.runtimeContext,
          workload: this.workload ?? input.runtimeContext.runtime_key, info })
        await this.runtimeOptions?.onFailover?.(info)
      },
    })
    const plainBinding = this.usesPlainModelBinding
    const traceCanonicalMain = input.runtimeContext.runtime_key === 'canonical_agent.chat' ||
      Boolean(input.runtimeContext.metadata?.canonical_loop_source)
    let providerAttemptId: string | null = null
    const dispatcher = createProviderClientDispatcher(
      plainBinding
        ? {
            credentialResolver: {
              resolveCredentialForModel: async (context) => {
                const runtime = await aiModelRuntimeResolver.resolveCredentialForModel(context)
                if (
                  context.model === this.model &&
                  (runtime.provider_name !== this.resolvedProvider ||
                    (this.primaryCredentialId &&
                      runtime.credentialId !== this.primaryCredentialId) ||
                    (this.primaryBaseURL &&
                      runtime.baseURL?.replace(/\/+$/, '') !==
                        this.primaryBaseURL.replace(/\/+$/, '')))
                ) {
                  // A conflicting selected credential/destination is not a provider outage and
                  // must never be rescued by another provider. The message contains no secret.
                  throw Object.assign(
                    new Error('Selected AI workload credential binding changed before dispatch.'),
                    { code: 'AI_WORKLOAD_CREDENTIAL_BINDING_MISMATCH' }
                  )
                }
                return runtime
              },
            },
          }
        : {},
      traceCanonicalMain && env.AI_PROVIDER_TRACE_ENABLED ? async capture => {
        // Existing request observer follows physical retries/failover in this exact call.
        providerAttemptId = capture.identity.attemptId ?? null
      } : undefined
    )
    const recordCanonicalFailure = async (error: unknown): Promise<void> => {
      if (!traceCanonicalMain) return
      try { await aiCallTraceService.record({
        tenant_id: input.runtimeContext.tenant_id,
        trace_id: input.runtimeContext.trace_id || crypto.randomUUID(),
        runtime_key: input.runtimeContext.runtime_key,
        provider: answeredWith.profile.capability.provider, model: answeredWith.profile.profile.model,
        protocol: answeredWith.profile.capability.protocol, status: 'error', stop_reason: 'error',
        request_summary: { ...aiCallTraceService.requestSummary(answeringRequest),
          canonical_loop_source: input.runtimeContext.metadata?.canonical_loop_source ?? 'chat' },
        error: { code: typeof (error as { code?: unknown })?.code === 'string'
          ? (error as { code: string }).code : 'AI_CALL_FAILED' },
      }) } catch {
        // Diagnostics must never replace the original dispatcher or parse failure.
      }
    }
    const providerCall = beginLogolyticsProviderCall({
      workload: typeof input.runtimeContext.metadata?.workload === 'string'
        ? input.runtimeContext.metadata.workload : input.runtimeContext.runtime_key,
      provider: effectiveProfile.capability.provider,
      model: effectiveProfile.profile.model,
    })
    // Mark first provider chunk/content without touching the caller's delta handler or return.
    const streamDelta = providerRequest.request.stream === true && input.onStreamDelta
      ? (delta: ProviderStreamDelta) => {
          try {
            if (delta.type !== 'start') providerCall.firstChunk()
            if (delta.type === 'content') providerCall.firstContent()
          } catch { /* Diagnostics never own the stream. */ }
          return input.onStreamDelta!(delta)
        }
      : undefined
    let raw: unknown
    try {
      raw = await withoutLogolyticsProviderCall(() => dispatcher.call({
        providerRequest,
        runtime_context: input.runtimeContext,
        ...(input.signal ? { signal: input.signal } : {}),
        onTransportStarted: input.onTransportStarted,
        ...(input.beforeSend ? { beforeSend: input.beforeSend } : {}),
        ...(this.recheckSource ? { recheckSource: this.recheckSource } : {}),
        ...(this.runtimeOptions?.onRecoverableSettlementReady
          ? { onRecoverableSettlementReady: this.runtimeOptions.onRecoverableSettlementReady } : {}),
        ...(streamDelta ? { onStreamDelta: streamDelta } : {}),
        failover: failoverPlan ?? undefined,
        ...(input.visibleReplyRecovery ? { visibleReplyRecovery: {
          prepare: async () => {
            const prepared = await input.visibleReplyRecovery!.prepare()
            // The loop journals this same server message. Append on the existing frozen wire,
            // never replace its original prefix or start a parallel conversation.
            const appended = fromCanonicalAgentMessages([prepared.message], { toolReplayMode: 'strict_text_fallback' })
            canonicalMessages.push(...appended.value)
            const recovery = buildProviderRequest(answeredWith.profile, answeredWith.adapter)
            answeringRequest = recovery.request
            answeringProtocolStateProjectionSummary = recovery.protocolStateProjectionSummary
            return { prefix: prepared.prefix, providerRequest: recovery.request }
          },
          beforeAttempt: input.visibleReplyRecovery.beforeAttempt,
          validate: async (response: unknown) => {
            const recovered = answeredWith.adapter.parseResponse({ profile: answeredWith.profile,
              raw_response: response, previous_messages: canonicalMessages, runtime_context: input.runtimeContext })
            await input.visibleReplyRecovery!.validate(recovered.tool_calls.map(call => ({
              id: call.id, name: call.name, arguments: call.arguments_json,
              ...(call.validation_error ? { validationError: { code: call.validation_error.code,
                message: call.validation_error.message } } : {}),
            })), recovered.stop_reason === 'length')
          },
        } } : {}),
      }).catch(async (error: unknown) => { await recordCanonicalFailure(error); throw error }))
    } catch (error) {
      providerCall.finish({ status: 'failed',
        errorCode: (error as { code?: unknown } | null)?.code,
        provider: answeredWith.profile.capability.provider, model: answeredWith.profile.profile.model })
      throw error
    }
    let parsed: ReturnType<typeof answeredWith.adapter.parseResponse>
    try {
      parsed = answeredWith.adapter.parseResponse({
        profile: answeredWith.profile, raw_response: raw,
        previous_messages: canonicalMessages, runtime_context: input.runtimeContext,
      })
    } catch (error) {
      await recordCanonicalFailure(error)
      providerCall.finish({ status: 'failed',
        errorCode: (error as { code?: unknown } | null)?.code,
        provider: answeredWith.profile.capability.provider, model: answeredWith.profile.profile.model })
      throw error
    }
    providerCall.finish({
      status: 'succeeded',
      provider: answeredWith.profile.capability.provider,
      model: answeredWith.profile.profile.model,
      usage: {
        inputTokens: parsed.usage?.input_tokens,
        outputTokens: parsed.usage?.output_tokens,
        reasoningTokens: parsed.usage?.reasoning_tokens,
      },
    })
    // A delivered fallback answer may need contract repair. Keep that successful binding for
    // this workload instance so repair does not ask the dead primary again.
    if (answeredWith.reboundFallback && this.runtimeContext && this.runtimeOptions) {
      this.runtimeOptions = { ...this.runtimeOptions, resolvedProfile: answeredWith.profile }
    }

    if (traceCanonicalMain) {
      const traceId = input.runtimeContext.trace_id || crypto.randomUUID()
      const aiCallTraceId = await aiCallTraceService.record({
        tenant_id: input.runtimeContext.tenant_id,
        trace_id: traceId,
        runtime_key: input.runtimeContext.runtime_key,
        provider: answeredWith.profile.capability.provider,
        model: answeredWith.profile.profile.model,
        protocol: answeredWith.profile.capability.protocol,
        profile_id: answeredWith.reboundFallback ? null : answeredWith.profile.profile_id,
        binding_id: answeredWith.reboundFallback ? null : answeredWith.profile.binding_id,
        status:
          parsed.tool_calls.length > 0
            ? 'tool_calls'
            : parsed.stop_reason === 'final'
              ? 'success'
              : 'incomplete',
        stop_reason: parsed.stop_reason,
        request_summary: {
          ...aiCallTraceService.requestSummary(answeringRequest),
          canonical_loop_source: input.runtimeContext.metadata?.canonical_loop_source ?? 'chat',
          ...imageInputDiagnostics(answeringRequest.request),
          binding_source: answeredWith.reboundFallback
            ? 'ephemeral_model_rebind'
            : 'resolved_runtime_binding',
          protocol_state_projection: answeringProtocolStateProjectionSummary,
          message_conversion: {
            source_message_count: legacyMessages.length,
            canonical_message_count: canonicalMessages.length,
            canonical_tool_call_count: canonicalMessages.reduce(
              (count, message) =>
                count +
                (message.role === 'assistant' && message.tool_calls
                  ? message.tool_calls.length
                  : 0),
              0
            ),
            canonical_tool_result_count: canonicalMessages.filter(
              (message) => message.role === 'tool'
            ).length,
            warning_count: conversion.warnings.length,
            warning_summaries: conversion.warningSummaries,
          },
        },
        response_summary: parsed.raw_response_summary,
        protocol_state: parsed.assistant_message.protocol_state,
        input_tokens: parsed.usage?.input_tokens,
        output_tokens: parsed.usage?.output_tokens,
        reasoning_tokens: parsed.usage?.reasoning_tokens,
        total_tokens: parsed.usage?.total_tokens,
      })
      if (input.runtimeContext.run_id && parsed.tool_calls.some(isBrokenToolCall)) {
        await aiToolCallTraceService.recordMalformedArguments({
          tenant_id: input.runtimeContext.tenant_id, trace_id: traceId,
          ai_call_trace_id: aiCallTraceId, run_id: input.runtimeContext.run_id,
          provider_attempt_id: providerAttemptId, tool_calls: parsed.tool_calls,
        })
      }
    }

    return {
      provider: this.provider,
      servedRuntime: captureChatAnswerDispatch(answeringRequest, answeredWith.profile, this.answeredFailover),
      content: parsed.final_text,
      protocolState: parsed.assistant_message.protocol_state,
      conversionWarnings: conversion.warnings,
      toolCalls: parsed.tool_calls.map((call): NativeToolCall => {
        const native: NativeToolCall = {
        id: call.id,
        name: call.name,
        arguments: call.arguments_json,
        ...(call.validation_error
          ? {
              validationError: {
                code: call.validation_error.code,
                message: call.validation_error.message,
              },
            }
          : {}),
        ...(call.lost_call ? { lostCall: true as const } : {}),
        protocolState: parsed.assistant_message.protocol_state,
        }
        if (call.validation_error?.code === 'TOOL_ARGUMENTS_INVALID_JSON' && typeof call.raw_arguments_text === 'string') {
          Object.defineProperty(native, 'rawArgumentsText', { value: call.raw_arguments_text, enumerable: false })
        }
        return native
      }),
      stopReason: parsed.stop_reason,
      ...outputLimitSignal({
        stopReason: parsed.stop_reason,
        limitTokens: requestLimitTokens(answeringRequest.request),
        workload: input.runtimeContext.runtime_key,
        provider: answeredWith.profile.capability.provider,
        model: answeredWith.profile.profile.model,
      }),
      usage: {
        prompt_tokens: parsed.usage?.input_tokens,
        completion_tokens: parsed.usage?.output_tokens,
        reasoning_tokens: parsed.usage?.reasoning_tokens,
        total_tokens: parsed.usage?.total_tokens,
      },
    }
  }

  async generateWithRuntimeProfile(input: {
    runtimeKey: string
    runtimeContext: SaraToolRuntimeContext
    messages: SaraModelMessage[]
    responseFormat?: Record<string, unknown>
    runtimeOptions?: AIRequestRuntimeOptions
    signal?: AbortSignal
    onSerializedRequest?: (request: SerializedProviderRequest) => Promise<void>
  }): Promise<GenerateResult> {
    input.signal?.throwIfAborted()
    const fallbackModel = await this.resolveWorkspaceFallbackModel(
      input.runtimeContext,
      input.runtimeOptions?.fallbackModel
    )
    const gateway = new AIModelGateway()
    return gateway.generate({
      runtime_key: input.runtimeKey,
      runtime_context: input.runtimeContext,
      messages: input.messages,
      response_format: input.responseFormat,
      resolved_profile: input.runtimeOptions?.resolvedProfile,
      profile_override_id: input.runtimeOptions?.runtimeProfileId,
      fallback_model: fallbackModel ?? null,
      on_failover: input.runtimeOptions?.onFailover,
      onSerializedRequest: input.onSerializedRequest,
      ...(input.signal ? { signal: input.signal } : {}),
    })
  }

  async toolLoopWithRuntimeProfile(input: {
    runtimeKey: string
    runtimeContext: SaraToolRuntimeContext
    messages: SaraModelMessage[]
    tools: SaraToolDefinition[]
    maxToolRounds?: number
    runtimeOptions?: AIRequestRuntimeOptions
  }): Promise<ToolLoopResult> {
    const fallbackModel = await this.resolveWorkspaceFallbackModel(
      input.runtimeContext,
      input.runtimeOptions?.fallbackModel
    )
    const gateway = new AIModelGateway()
    return gateway.runToolLoop({
      runtime_key: input.runtimeKey,
      runtime_context: input.runtimeContext,
      messages: input.messages,
      tools: input.tools,
      max_tool_rounds: input.maxToolRounds,
      resolved_profile: input.runtimeOptions?.resolvedProfile,
      profile_override_id: input.runtimeOptions?.runtimeProfileId,
      fallback_model: fallbackModel ?? null,
      on_failover: input.runtimeOptions?.onFailover,
    })
  }

  private openAIChatRequest(input: NativeToolAttemptInput): Record<string, unknown> {
    const tools = input.requiredToolName ? input.tools.filter(tool => tool.name === input.requiredToolName) : input.tools
    const forceTool = input.requiredToolName && providerAllowsForcedToolChoice({
      resolvedProvider: this.resolvedProvider, model: this.model,
      thinkingEnabled: this.providerThinkingMode !== 'disabled',
    })
    if (input.requiredToolName && !forceTool) {
      console.info('[ai-tool-choice] forced choice omitted; thinking preserved', {
        provider: this.resolvedProvider, model: this.model, required_tool: input.requiredToolName,
      })
    }

    const messages = input.messages.map((message) => ({
      role: message.role,
      content: message.content,
    }))
    if (input.systemPrompt && !input.messages.some((message) => message.role === 'system')) {
      messages.unshift({ role: 'system', content: input.systemPrompt })
    }
    return {
      model: this.model,
      messages,
      ...this.openAIOutputLimitParam(input.outputLimitTokens),
      ...(this.thinking?.thinking_enabled && this.providerThinkingMode !== 'disabled'
        ? storedThinkingParams({
            provider: this.resolvedProvider, model: this.model, thinking: this.thinking,
          })
        : providerThinkingRequestOptions({
            resolvedProvider: this.resolvedProvider,
            model: this.model,
            thinkingMode: this.providerThinkingMode,
            requiredToolName: input.requiredToolName,
          })),
      ...(tools.length
        ? {
            tools: input.chatWire?.toolsJson && !input.requiredToolName ? JSON.parse(input.chatWire.toolsJson) : tools.map((tool) => ({
              type: 'function',
              function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.inputSchema,
              },
            })),
            ...(input.requiredToolName
              ? forceTool ? { tool_choice: { type: 'function', function: { name: input.requiredToolName } } } : {}
              : { tool_choice: 'auto' }),
          }
        : {}),
    }
  }

  private anthropicChatRequest(input: NativeToolAttemptInput): Record<string, unknown> {
    return {
      model: this.model,
      max_tokens: this.requiredOutputLimit(input.outputLimitTokens),
      system: input.systemPrompt,
      messages: input.messages
        .filter((message) => message.role !== 'system')
        .map((message) => ({ role: message.role, content: message.content })),
      tools: input.chatWire?.toolsJson ? JSON.parse(input.chatWire.toolsJson) : input.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema,
      })),
      ...(input.requiredToolName
        ? { tool_choice: { type: 'tool', name: input.requiredToolName } }
        : {}),
    }
  }

  private async chatCompletionWithToolsAnthropic(input: NativeToolAttemptInput): Promise<NativeToolTurnResult> {
    if (!this.anthropicClient) {
      throw new Error('Anthropic client not initialized')
    }

    const providerCall = beginLogolyticsProviderCall({
      workload: this.workload ?? this.runtimeContext?.runtime_key,
      provider: this.resolvedProvider ?? this.provider,
      model: this.model,
    })
    let response
    try {
      response = await unwrapAIBudgetExceededError(
        this.anthropicClient.messages.create(this.anthropicChatRequest(input) as any)
      )
    } catch (error) {
      providerCall.finish({ status: 'failed', errorCode: (error as { code?: unknown } | null)?.code })
      throw error
    }

    const blocks = Array.isArray(response.content) ? response.content : []
    const text = blocks
      .filter((block) => block.type === 'text')
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n')
      .trim()

    const toolCalls = blocks
      .filter((block) => block.type === 'tool_use')
      .map((block) => {
        if (block.type !== 'tool_use') return null
        return {
          id: block.id,
          name: block.name,
          arguments: this.normalizeNativeToolArguments(block.input, block.name),
        }
      })
      .filter((item): item is NativeToolCall => Boolean(item))

    const inputTokens =
      typeof response.usage?.input_tokens === 'number' ? response.usage.input_tokens : undefined
    const outputTokens =
      typeof response.usage?.output_tokens === 'number' ? response.usage.output_tokens : undefined
    const totalTokens =
      typeof inputTokens === 'number' || typeof outputTokens === 'number'
        ? (inputTokens ?? 0) + (outputTokens ?? 0)
        : undefined

    providerCall.finish({
      status: 'succeeded',
      usage: { inputTokens, outputTokens },
    })

    return {
      provider: 'anthropic',
      content: text,
      toolCalls,
      stopReason: (response as any).stop_reason || undefined,
      ...outputLimitSignal({
        stopReason: (response as any).stop_reason,
        limitTokens: input.outputLimitTokens ?? this.maxTokens,
        workload: this.workload,
        provider: this.resolvedProvider,
        model: this.model,
      }),
      usage: {
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: totalTokens,
      },
    }
  }

  private async chatCompletionWithToolsOpenAI(input: NativeToolAttemptInput): Promise<NativeToolTurnResult> {
    if (!this.openaiClient) {
      throw new Error('OpenAI client not initialized')
    }

    const providerCall = beginLogolyticsProviderCall({
      workload: this.workload ?? this.runtimeContext?.runtime_key,
      provider: this.resolvedProvider ?? this.provider,
      model: this.model,
    })
    let response
    try {
      const ownServer = await this.ownServerThinking()
      response = await unwrapAIBudgetExceededError(
        this.openaiClient.chat.completions.create({ ...this.openAIChatRequest(input), ...ownServer } as any)
      )
    } catch (error) {
      providerCall.finish({ status: 'failed', errorCode: (error as { code?: unknown } | null)?.code })
      throw error
    }

    const message = response.choices[0]?.message
    const toolCalls = (message?.tool_calls || [])
      .map((toolCall: any) => ({
        id: String(toolCall.id || crypto.randomUUID()),
        name: String(toolCall.function?.name || ''),
        arguments: this.normalizeNativeToolArguments(
          toolCall.function?.arguments,
          String(toolCall.function?.name || '')
        ),
      }))
      .filter((item: NativeToolCall) => Boolean(item.name))

    const inputTokens = typeof response.usage?.prompt_tokens === 'number' ? response.usage.prompt_tokens : undefined
    const outputTokens = typeof response.usage?.completion_tokens === 'number'
      ? response.usage.completion_tokens : undefined
    const reasoningTokens = typeof (response.usage as any)?.completion_tokens_details?.reasoning_tokens === 'number'
      ? (response.usage as any).completion_tokens_details.reasoning_tokens : undefined
    providerCall.finish({ status: 'succeeded', usage: { inputTokens, outputTokens, reasoningTokens } })

    return {
      provider: 'openai',
      content: message?.content || '',
      toolCalls,
      stopReason: response.choices[0]?.finish_reason || undefined,
      ...outputLimitSignal({
        stopReason: response.choices[0]?.finish_reason,
        limitTokens: this.openAIOutputLimitParam(input.outputLimitTokens).max_tokens ?? null,
        workload: this.workload,
        provider: this.resolvedProvider,
        model: this.model,
      }),
      usage: {
        prompt_tokens:
          typeof response.usage?.prompt_tokens === 'number'
            ? response.usage.prompt_tokens
            : undefined,
        completion_tokens:
          typeof response.usage?.completion_tokens === 'number'
            ? response.usage.completion_tokens
            : undefined,
        reasoning_tokens:
          typeof (response.usage as any)?.completion_tokens_details?.reasoning_tokens === 'number'
            ? (response.usage as any).completion_tokens_details.reasoning_tokens
            : undefined,
        total_tokens:
          typeof response.usage?.total_tokens === 'number'
            ? response.usage.total_tokens
            : undefined,
      },
    }
  }

  /**
   * Test the API connection
   */
  async testConnection(): Promise<boolean> {
    try {
      if (this.provider === 'openai' && this.openaiClient) {
        const response = await unwrapAIBudgetExceededError(
          this.openaiClient.chat.completions.create({
            model: this.model,
            max_tokens: 10,
            messages: [{ role: 'user', content: 'Test' }],
          })
        )
        return response.choices.length > 0
      } else if (this.anthropicClient) {
        const response = await unwrapAIBudgetExceededError(
          this.anthropicClient.messages.create({
            model: this.model,
            max_tokens: 10,
            messages: [{ role: 'user', content: 'Test' }],
          })
        )
        return response.content.length > 0
      }
      return false
    } catch (error) {
      rethrowAIBudgetExceededError(error)
      return false
    }
  }
}

// ============================================================================
// Singleton Instance
// ============================================================================

export function getAIService(): AIService {
  throw new Error(
    'getAIService() is deprecated. Resolve model and credentials through AIModelRuntimeResolver, then call createAIService(config).'
  )
}

export function createAIService(config: AIServiceConfig): AIService {
  return new AIService(config)
}

/** Compose an already resolved workload with the existing accounted profile dispatcher. */
export async function createProfiledAIService(
  config: AIServiceConfig,
  input: { profileRuntimeKey: string; runtimeContext: SaraToolRuntimeContext }
): Promise<AIService> {
  const resolved =
    config.runtimeOptions?.resolvedProfile ??
    (await runtimeProfileResolver.resolve({
      tenantId: config.tenantId,
      userId: input.runtimeContext.user_id,
      agentId: input.runtimeContext.agent_id,
      runtimeKey: input.profileRuntimeKey,
    }))
  // Explicit profiles already carry the caller's session/source choices. A generic profile
  // resolved here follows the workload's selected model; that binding is not a failover.
  // A provider-qualified selection that names the same native model is that same model.
  const selectionNativeModel = parseChatModelSelection(resolved.profile.model)?.nativeModel
  // A released local model names its exact server where others carry a key.
  const local = parseChatModelSelection(config.apiKey ?? '')?.selectionModel
  const profile =
    config.runtimeOptions?.resolvedProfile ||
    resolved.profile.model === (local ?? config.model) ||
    (!local && selectionNativeModel !== undefined && selectionNativeModel === config.model)
      ? resolved
      : rebindResolvedProfileToModel({ profile: resolved, model: local ?? config.model ?? '' })
  if (!profile) throw new Error('Resolved workload model has no supported runtime profile.')
  const effectiveProfile = {
    ...profile,
    ...(profile !== resolved ? { profile_id: undefined, binding_id: undefined } : {}),
    profile: { ...profile.profile, max_tokens: config.maxTokens ?? profile.profile.max_tokens },
    warnings:
      profile !== resolved
        ? [
            ...resolved.warnings,
            {
              code: 'WORKLOAD_MODEL_BINDING',
              field: 'model',
              message: 'Profile bound to the model selected by the workload policy.',
            },
          ]
        : profile.warnings,
  }
  const fallbackModel =
    config.runtimeOptions?.fallbackModel === undefined
      ? (
          await TenantEffectiveAISettingsResolver.forDatabase(
            getDatabase()
          ).resolveAIRuntimeSettings(config.tenantId)
        ).fallbackModel
      : config.runtimeOptions.fallbackModel
  const runtimeContext = {
    ...input.runtimeContext,
    metadata: { ...input.runtimeContext.metadata, workload: config.workload ?? config.runtimeKey },
  }
  return createAIService({
    ...config,
    runtimeContext,
    runtimeOptions: {
      ...config.runtimeOptions,
      resolvedProfile: effectiveProfile,
      fallbackModel,
    },
  })
}
