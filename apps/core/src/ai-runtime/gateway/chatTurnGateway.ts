import type { ChatMessage, NativeToolCall, NativeToolDefinition, NativeToolTurnResult } from '../messages/chatTurnTypes'
import type { SaraModelMessage, SaraUserMessage } from '../messages'
import type { FrozenChatWirePrefix, ProviderRequest, ProviderStreamDelta, GenerateResult, SerializedProviderRequest } from './types'
import type { SaraToolRuntimeContext } from '../tools'
import type { AIRequestRuntimeOptions } from '../profiles'

export const compactNoteWorkload = 'chat.compact_note'

/** Server-only recovery seam; no provider fragment can authorize a new turn or business action. */
export interface ChatVisibleReplyRecovery {
  prepare(): Promise<{ prefix: string; message: ChatMessage }>
  beforeAttempt(): Promise<void>
  validate(calls: NativeToolCall[], outputLimit: boolean): Promise<void>
}

/** Server-only controls: neither a provider result nor a browser payload can enable replay. */
export interface NativeToolTurnInput {
  messages: ChatMessage[]
  imageInputs?: SaraUserMessage[]
  systemPrompt: string
  chatWire?: FrozenChatWirePrefix
  /** The primary adapter has assembled its input. No attempt has been opened yet. */
  inspectMainInput?: (request: Readonly<ProviderRequest>) => Promise<void>
  tools: NativeToolDefinition[]
  requiredToolName?: string
  onStreamDelta?: (delta: ProviderStreamDelta) => Promise<boolean | void> | boolean | void
  /** Awaited after ledger and budget, directly before each send. A rejection sends and charges nothing. */
  beforeSend?: () => Promise<void>
  /** Synchronous server notification after physical transport starts, including buffered calls. */
  onTransportStarted?: () => void
  visibleReplyRecovery?: ChatVisibleReplyRecovery
  runtimeContext?: SaraToolRuntimeContext
  recoverOutputLimit?: boolean
  beforeOutputLimitRetry?: () => Promise<void>
  /** Ends the provider call itself when the person stops the turn. */
  signal?: AbortSignal
}
export interface ChatTurnGateway {
  chatCompletionWithTools(input: NativeToolTurnInput): Promise<NativeToolTurnResult>
  modelReferenceBrokerEnabled?(): boolean
  generateWithRuntimeProfile(input: {
    runtimeKey: string
    runtimeContext: SaraToolRuntimeContext
    messages: SaraModelMessage[]
    responseFormat?: Record<string, unknown>
    runtimeOptions?: AIRequestRuntimeOptions
    signal?: AbortSignal
    onSerializedRequest?: (request: SerializedProviderRequest) => Promise<void>
  }): Promise<GenerateResult>
}
