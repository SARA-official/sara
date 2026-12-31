import type { ChatAnswerDispatch } from '@sara/contracts'
import type { ResolvedRuntimeProfile } from '../profiles'
import type { AIWorkloadKey } from '../workloads/catalog'
import type { SaraAssistantMessage, SaraModelMessage, SaraToolCall } from '../messages'
import type { SaraToolDefinition, SaraToolExecutionResult, SaraToolRuntimeContext } from '../tools'
import type { ProviderFailoverInfo } from './ProviderClientDispatcher'

/** A user has already received part of this answer; another provider answer would duplicate it. */
export class ProviderVisiblePartialError extends Error {
  readonly code = 'PROVIDER_VISIBLE_PARTIAL'
  readonly visiblePartial = true
  constructor(readonly cause: unknown) {
    super('Provider response was interrupted after visible text was released.')
    this.name = 'ProviderVisiblePartialError'
  }
}


/** Transport ended before its completion marker; not a consumer/write/validation failure. */
export class ProviderStreamInterruptedError extends Error {
  readonly code = 'PROVIDER_RESPONSE_INVALID'
  constructor(readonly cause: unknown) {
    super('Provider event stream was interrupted before completion.')
    this.name = 'ProviderStreamInterruptedError'
  }
}

/** The canonical Chat writer may retain visible text or a safely completed reply. */
export class ProviderVisiblePartialRecoveryError extends ProviderVisiblePartialError {
  constructor(readonly partialText: string, cause: unknown, readonly complete = false) {
    super(cause)
    this.name = 'ProviderVisiblePartialRecoveryError'
  }
}

export interface ProviderVisibleReplyRecovery {
  prepare(): Promise<{ prefix: string; providerRequest: ProviderRequest }>
  beforeAttempt(): Promise<void>
  validate(response: unknown): Promise<void>
}


/** Server-only provider fragments. Raw protocol frames and refusals never enter this callback. */
export type ProviderStreamDelta =
  | { type: 'start'; attemptId: string }
  | { type: 'content'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; index: number; id?: string; name?: string; arguments?: string }

export type ProviderStreamDeltaHandler =
  (delta: ProviderStreamDelta) => Promise<boolean | void> | boolean | void

export interface BuildProviderRequestInput {
  profile: ResolvedRuntimeProfile
  messages: SaraModelMessage[]
  tools: SaraToolDefinition[]
  tool_mode: 'none' | 'auto' | 'required' | 'provider_default'
  response_format?: Record<string, unknown>
  /** Explicit server opt-in; default and false retain the existing buffered request. */
  stream?: boolean
  runtime_context: SaraToolRuntimeContext
}

export interface FrozenChatWireMessage {
  /** Exact JSON surrounding each inline image, without copying its base64 bytes. */
  segments: string[]
  images: Array<{ asset_id: string; asset_version_id: string; base64_sha256: string }>
}

/** Canonical Chat server state only; never supplied by model/tool/HTTP arguments. */
export interface FrozenChatWirePrefix {
  toolsJson?: string
  messagesJson?: FrozenChatWireMessage[]
  systemJson?: string
  model?: string
  protocol?: string
  /** Ephemeral, freshly authorized DAM carriers; never persisted in the tape. */
  images?: Array<{ assetId: string; assetVersionId: string; mediaType: string; base64: string }>
  freezeTools: (candidate: string) => Promise<string>
  persistPrefix: (prefix: { messagesJson: FrozenChatWireMessage[]; systemJson?: string; model: string; protocol: string }) => Promise<void>
}

export interface ProviderRequest {
  chatWire?: FrozenChatWirePrefix
  /** Server-only observer for the canonical serialized request, before provider egress. */
  onSerializedRequest?: (request: SerializedProviderRequest) => Promise<void>
  /** Server-derived picker identity when the provider wire model is a native alias. */
  selection_model?: string
  provider: string
  protocol: string
  request: Record<string, unknown>
  sanitized_request_summary: Record<string, unknown>
}

/** Exact provider body and canonical binding identity, without transport headers or credentials. */
export interface SerializedProviderRequest {
  requestBody: string
  model: string
  protocol: string
}

export interface ParseProviderResponseInput {
  profile: ResolvedRuntimeProfile
  raw_response: unknown
  previous_messages: SaraModelMessage[]
  runtime_context: SaraToolRuntimeContext
}

export interface ParsedProviderResponse {
  assistant_message: SaraAssistantMessage
  stop_reason: 'final' | 'tool_calls' | 'length' | 'content_filter' | 'error' | 'unknown'
  tool_calls: SaraToolCall[]
  final_text: string
  usage?: {
    input_tokens?: number
    output_tokens?: number
    reasoning_tokens?: number
    total_tokens?: number
  }
  protocol_state?: SaraAssistantMessage['protocol_state']
  raw_response_summary: Record<string, unknown>
}

export interface BuildToolResultContinuationInput {
  profile: ResolvedRuntimeProfile
  previous_messages: SaraModelMessage[]
  assistant_message_with_tool_calls: SaraAssistantMessage
  tool_results: SaraToolExecutionResult[]
  tools: SaraToolDefinition[]
  runtime_context: SaraToolRuntimeContext
}

export interface CompileToolsInput {
  tools: SaraToolDefinition[]
  profile: ResolvedRuntimeProfile
}

export interface ValidateProtocolStateInput {
  profile: ResolvedRuntimeProfile
  messages: SaraModelMessage[]
  next_action: 'initial' | 'tool_continuation'
}

export interface ProtocolStateValidationResult {
  ok: boolean
  errors: Array<{ code: string; message: string }>
  warnings: Array<{ code: string; message: string }>
}

export interface ToolLoopInput {
  runtime_key: string
  runtime_context: SaraToolRuntimeContext
  messages: SaraModelMessage[]
  tools: SaraToolDefinition[]
  max_tool_rounds?: number
  profile_override_id?: string
  resolved_profile?: ResolvedRuntimeProfile
  /**
   * Explicit fallback model for this call. Omitted means "use the workspace's auxiliary fallback",
   * which is what every current gateway caller is: background work, not a chat reply. `null` turns
   * the failover off for this call even when the workspace configured one.
   */
  fallback_model?: string | null
  /** Invoked when a failover is issued, in addition to the attempt row and the operator log line. */
  on_failover?: (info: ProviderFailoverInfo) => Promise<void> | void
}

export interface ToolLoopResult {
  final_text: string
  final_message: SaraAssistantMessage
  messages: SaraModelMessage[]
  tool_results: SaraToolExecutionResult[]
  trace_id: string
  provider: string
  model: string
  protocol: string
  stop_reason: string
  usage?: {
    input_tokens?: number
    output_tokens?: number
    reasoning_tokens?: number
    total_tokens?: number
  }
  warnings: string[]
}

export interface GenerateInput {
  /** Server-owned cancellation; never serialized into the provider body. */
  signal?: AbortSignal
  /** The caller's check of its source, run again before a retry or a fallback model gets the text. */
  recheckSource?: () => Promise<void>
  /** Enable provider streaming only with an actual server-owned delta consumer. */
  stream?: boolean
  /** Return true only after text has actually been released to the user. */
  on_stream_delta?: ProviderStreamDeltaHandler
  /** Server-only observer for the exact canonical provider request before egress. */
  onSerializedRequest?: (request: SerializedProviderRequest) => Promise<void>
  /** Server-owned canonical Chat tape; ordinary utilities retain their existing request path. */
  chatWire?: FrozenChatWirePrefix
  tools?: SaraToolDefinition[]

  /** Named catalog workload is canonical for production callers. */
  workload?: AIWorkloadKey
  /** Compatibility input for callers whose workload is resolved before entering the gateway. */
  runtime_key?: string
  runtime_context: SaraToolRuntimeContext
  messages: SaraModelMessage[]
  response_format?: Record<string, unknown>
  profile_override_id?: string
  resolved_profile?: ResolvedRuntimeProfile
  /**
   * Explicit fallback model for this call. Omitted means "use the workspace's auxiliary fallback",
   * which is what every current gateway caller is: background work, not a chat reply. `null` turns
   * the failover off for this call even when the workspace configured one.
   */
  fallback_model?: string | null
  /** Invoked when a failover is issued, in addition to the attempt row and the operator log line. */
  on_failover?: (info: ProviderFailoverInfo) => Promise<void> | void
  /** Server-only parsed output boundary before provider/trace bookkeeping. Never serialised. */
  on_response_ready?: (result: GenerateResult) => Promise<void>

}

export interface GenerateResult {
  servedRuntime?: ChatAnswerDispatch
  final_text: string
  final_message: SaraAssistantMessage
  messages: SaraModelMessage[]
  trace_id: string
  provider: string
  model: string
  protocol: string
  stop_reason: string
  usage?: ToolLoopResult['usage']
  warnings: string[]
}
