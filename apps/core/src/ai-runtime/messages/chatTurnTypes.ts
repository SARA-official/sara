import type { ChatAnswerDispatch } from '@sara/contracts'
import type { SaraUserMessage, SaraReasoningProtocolState } from './canonicalMessages'

export type AIProvider = 'anthropic' | 'openai'

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system'
  content: string
  /** Persist only the immutable selector; bytes are reauthorized and attached per request. */
  image_ref?: { asset_id: string; asset_version_id: string }
  /** Server-only ephemeral carrier. Never persisted in canonical conversation checkpoints. */
  imageInput?: SaraUserMessage
  /** Supported provider reasoning state is replayed with plain assistant output too. */
  protocolState?: SaraReasoningProtocolState
}

export interface AIUsage {
  prompt_tokens?: number
  completion_tokens?: number
  reasoning_tokens?: number
  total_tokens?: number
}

export interface NativeToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  metadata?: Record<string, unknown>
}

export interface NativeToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
  validationError?: { code: string; message: string }
  /** Server-only malformed-provider diagnostics; never serialize into model or user messages. */
  rawArgumentsText?: string
  argumentSyntaxRepairs?: Array<{ kind: string; detail: string }>
  /** Another call was delivered inside this one and is lost. The result says so. */
  lostCall?: true
  protocolState?: SaraReasoningProtocolState
}

export interface NativeToolTurnResult {
  /** Successful gateway binding and the delivered system/tool contract; never model arguments. */
  servedRuntime?: ChatAnswerDispatch
  content: string
  toolCalls: NativeToolCall[]
  protocolState?: SaraReasoningProtocolState
  conversionWarnings?: string[]
  usage?: AIUsage
  stopReason?: string
  /**
   * Set when the provider stopped because the output limit was reached — the answer or its tool
   * calls are cut. `limitTokens` is the limit that was on the request (an owner/feature limit or
   * the model maximum SARA sent), or null when the request carried none and the provider's own
   * maximum ended it. Callers must not present such a result as complete.
   */
  outputLimitReached?: { limitTokens: number | null }
  /** Successful same-input retry; the first cut response was withheld. */
  outputLimitRetry?: { limitTokens: number }
  provider: AIProvider
}
