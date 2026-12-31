import type {
  AIModelRuntimeSource,
  AIModelCredentialMode,
  ResolvedAIModelRuntime,
  ResolvedAIProvider,
} from '../../services/AIModelRuntimeResolver'

export const AI_WORKLOAD_CONTRACT_VERSION = 1 as const

export type AIWorkloadContractVersion = typeof AI_WORKLOAD_CONTRACT_VERSION

export type AIWorkloadFamily =
  | 'agent'
  | 'chat'
  | 'email'
  | 'knowledge'
  | 'prepared_work'
  | 'toolbroker'
  | 'uconnector'

export type AIWorkloadModelOverridePolicy = 'allowed' | 'forbidden'

export type AIWorkloadDefinition<TKey extends string = string> = Readonly<{
  key: TKey
  contract_version: AIWorkloadContractVersion
  runtime_key: string
  family: AIWorkloadFamily
  description: string
  model_override: AIWorkloadModelOverridePolicy
  default_max_tokens: number | null
  /** Generation only: null is heartbeat-governed; omitted retains the existing default. */
  completion_timeout_ms?: number | null
  /** Streaming liveness only; omitted leaves the completion policy unchanged. */
  stream_silence_ms?: number
  /**
   * Thinking of a workload that has no setting of its own and runs on the workspace default model.
   * Omitted: the default's thinking applies too. 'off': short structured or labelling work that
   * always ran without it; its own setting can switch it on.
   */
  inherited_thinking?: 'off'
  /**
   * Model and thinking come from the stored profile with this key, not from a binding of
   * `runtime_key`. The settings control edits that profile.
   */
  setting_profile_key?: string
  /** The caller always switches thinking off, whatever is stored. Shown as fixed in the settings. */
  thinking_locked?: 'off'
}>

export type AIWorkloadRolloutMode = 'legacy' | 'shadow' | 'canonical'

export type AIWorkloadSelectedPath = Exclude<AIWorkloadRolloutMode, 'shadow'>

/**
 * Secret-free resolution data suitable for audit and shadow-parity persistence.
 * Do not add raw credentials, prompts, messages, provider payloads, or base URLs.
 */
export type AIWorkloadResolutionMetadata<TKey extends string = string> = Readonly<{
  contract_version: AIWorkloadContractVersion
  catalog_version: string
  workload: TKey
  runtime_key: string
  tenant_id: string
  user_id: string | null
  provider: ResolvedAIProvider
  provider_name: string
  model: string
  credential_alias: string
  source: AIModelRuntimeSource
  max_tokens: number | null
  ignored_models: ReadonlyArray<Readonly<{ source: string; model: string; reason: string }>>
}>

/** Internal runtime. Plaintext mode contains credentials; only `metadata` is serializable. */
export type ResolvedAIWorkloadRuntime<
  TKey extends string = string,
  TMode extends AIModelCredentialMode = 'plaintext',
> = Readonly<{
  execution: ResolvedAIModelRuntime<TMode>
  metadata: AIWorkloadResolutionMetadata<TKey>
}>

export type AIWorkloadResolutionCandidate<
  TKey extends string = string,
  TMode extends AIModelCredentialMode = 'plaintext',
> = ResolvedAIWorkloadRuntime<TKey, TMode>

export type AIWorkloadResolutionMismatchField =
  | 'runtime_key'
  | 'provider'
  | 'provider_name'
  | 'model'
  | 'credential_alias'
  | 'source'
  | 'max_tokens'

export type AIWorkloadShadowOutcome = 'match' | 'mismatch' | 'canonical_error'

export type AIWorkloadShadowComparison<TKey extends string = string> = Readonly<{
  contract_version: AIWorkloadContractVersion
  catalog_version: string
  workload: TKey
  tenant_id: string
  user_id: string | null
  selected_path: 'legacy'
  outcome: AIWorkloadShadowOutcome
  mismatch_fields: ReadonlyArray<AIWorkloadResolutionMismatchField>
  legacy: AIWorkloadResolutionMetadata<TKey>
  canonical: AIWorkloadResolutionMetadata<TKey> | null
  canonical_error_code: string | null
}>

export interface AIWorkloadCandidateResolver<
  TKey extends string = string,
  TMode extends AIModelCredentialMode = 'plaintext',
> {
  resolve(): Promise<AIWorkloadResolutionCandidate<TKey, TMode>>
}

export interface AIWorkloadShadowRecorder<TKey extends string = string> {
  record(comparison: AIWorkloadShadowComparison<TKey>): Promise<void>
}

export type AIWorkloadRolloutDecision<
  TKey extends string = string,
  TMode extends AIModelCredentialMode = 'plaintext',
> = Readonly<{
  mode: AIWorkloadRolloutMode
  selected_path: AIWorkloadSelectedPath
  runtime: ResolvedAIWorkloadRuntime<TKey, TMode>
}>
