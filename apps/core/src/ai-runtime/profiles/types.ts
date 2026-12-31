import type { KnowledgeEmbeddingModelCapability } from '../capabilities/embeddingModelRegistry'
import type { ProviderModelCapability } from '../capabilities'

export type RuntimeProfileSource =
  | 'runtime_profile_binding'
  | 'legacy_agent_model_config'
  | 'built_in_default'
  /** No setting of its own: the workspace default model (`global.default`) from the database. */
  | 'workspace_default'
  /** Read by the key of the profile, without a binding (`setting_profile_key`). */
  | 'stored_profile'
  | 'chat_preset_override'

export type RuntimeProfileWarningCode =
  | 'MODEL_DEPRECATED'
  | 'UNSUPPORTED_THINKING'
  | 'UNSUPPORTED_REASONING'
  | 'SAMPLING_DISABLED_WHEN_THINKING'
  | 'TOOLS_REQUIRE_NATIVE_TRANSCRIPT_REPLAY'
  | 'TOOL_CHOICE_UNSUPPORTED'
  | 'JSON_RESPONSE_FORMAT_UNSUPPORTED'
  | 'LEGACY_AGENT_MODEL_CONFIG_FALLBACK'
  | 'NO_RUNTIME_BINDING_FOUND'
  | 'WORKSPACE_DEFAULT_USED'
  | 'RUNTIME_PROFILE_INVALID'

export type RuntimeToolMode = 'none' | 'auto' | 'required' | 'provider_default'

export interface RuntimeProfileWarning {
  code: RuntimeProfileWarningCode | string
  message: string
  field?: string
}

export interface RuntimeProfile {
  id: string
  tenant_id: string
  profile_key: string
  label: string
  description: string | null
  provider: string
  model: string
  protocol: string
  is_enabled: boolean
  is_system: boolean
  max_tokens: number | null
  temperature: number | null
  top_p: number | null
  presence_penalty: number | null
  frequency_penalty: number | null
  response_format: Record<string, unknown>
  reasoning_enabled: boolean
  reasoning_effort: string | null
  thinking_enabled: boolean
  thinking_config: Record<string, unknown>
  tool_mode: RuntimeToolMode
  runtime_flags: Record<string, unknown>
  created_at: Date
  updated_at: Date
}

export type RuntimeProfileLike = Omit<RuntimeProfile, 'created_at' | 'updated_at'> & {
  created_at?: Date | null
  updated_at?: Date | null
  source?: RuntimeProfileSource
  persisted_profile_id?: string | null
}

export type RuntimeProfileInput = Omit<
  RuntimeProfile,
  'id' | 'tenant_id' | 'created_at' | 'updated_at'
> & {
  id?: string
}

export type RuntimeProfilePatch = Partial<RuntimeProfileInput>

export interface RuntimeProfileBinding {
  id: string
  tenant_id: string
  runtime_key: string
  scope_type: RuntimeProfileBindingScope
  scope_id: string | null
  profile_id: string
  priority: number
  condition: Record<string, unknown>
  is_active: boolean
  created_at: Date
  updated_at: Date
}

export type RuntimeProfileBindingScope =
  | 'global'
  | 'user'
  | 'agent'
  | 'hat'
  | 'source'
  | 'recipe'
  | 'session'

export type RuntimeProfileBindingInput = Omit<
  RuntimeProfileBinding,
  'id' | 'tenant_id' | 'created_at' | 'updated_at'
> & {
  id?: string
}

export type RuntimeProfileBindingPatch = Partial<RuntimeProfileBindingInput>

export interface RuntimeProfileResolveInput {
  tenantId: string
  runtimeKey: string
  userId?: string
  agentId?: string
  hatId?: string
  sourceType?: string
  recipeKey?: string
  sessionId?: string
  state?: Record<string, unknown>
}

export interface ResolvedRuntimeProfile {
  profile: RuntimeProfileLike
  capability: ProviderModelCapability
  source: RuntimeProfileSource
  binding_id?: string
  profile_id?: string
  warnings: RuntimeProfileWarning[]
  disabled_parameters: string[]
  resolution_trace: Array<{
    step: string
    matched: boolean
    reason: string
  }>
}

/** An intentionally inactive optional-workload binding; never a model fallback. */
export interface DisabledRuntimeProfile {
  profile: null
  source: 'runtime_profile_binding' | 'no_binding'
  binding_id: string | null
  warnings: RuntimeProfileWarning[]
  resolution_trace: ResolvedRuntimeProfile['resolution_trace']
}

export type PreparedEmbeddingRuntimeKey = 'prepared.embedding.chunk' | 'prepared.embedding.query'

export type ResolvedEmbeddingRuntimeProfile = Omit<ResolvedRuntimeProfile, 'capability'> & {
  capability: KnowledgeEmbeddingModelCapability
}

export interface AIRequestRuntimeOptions {
  runtimeKey?: string
  runtimeProfileId?: string
  resolvedProfile?: ResolvedRuntimeProfile
  /**
   * The workspace's fallback model, tried exactly once if the primary model's call fails
   * terminally. `null`/omitted means no failover: a failed turn stays failed.
   */
  fallbackModel?: string | null
  /** Server-only post-final scheduling of already-durable provider settlement. Never serialized. */
  onRecoverableSettlementReady?: (startOnce: () => void) => boolean
  /**
   * Invoked when a failover is issued, before the fallback attempt. The turn uses this to show
   * the switch — a silent model swap is not acceptable. Typed structurally so this module does
   * not have to depend on the gateway.
   */
  onFailover?: (info: {
    primaryModel: string
    fallbackModel: string
    reason: string
    primaryErrorMessage: string
  }) => Promise<void> | void
}
