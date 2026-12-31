export type SaraMessageRole = 'system' | 'user' | 'assistant' | 'tool'

export type SaraContentBlock = SaraTextBlock | SaraToolResultBlock | SaraImageBlock

export interface SaraTextBlock {
  type: 'text'
  text: string
}

export interface SaraToolResultBlock {
  type: 'tool_result'
  tool_call_id: string
  tool_name: string
  content: string
  is_error?: boolean
  metadata?: Record<string, unknown>
}

/** Ephemeral image input carried only on a user message to the provider runtime. */
export interface SaraImageBlock {
  type: 'image'
  media_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
  /** Base64 image bytes without a data-URL prefix. */
  data: string
}

export interface SaraSystemMessage {
  role: 'system'
  content: SaraTextBlock[]
}

export interface SaraUserMessage {
  role: 'user'
  content: SaraContentBlock[]
}

export interface SaraAssistantMessage {
  role: 'assistant'
  content: SaraTextBlock[]
  tool_calls?: SaraToolCall[]
  protocol_state?: SaraReasoningProtocolState
}

export interface SaraToolMessage {
  role: 'tool'
  tool_call_id: string
  tool_name: string
  content: string
  is_error?: boolean
  metadata?: Record<string, unknown>
}

export type SaraModelMessage =
  | SaraSystemMessage
  | SaraUserMessage
  | SaraAssistantMessage
  | SaraToolMessage

export interface SaraToolCall {
  id: string
  name: string
  arguments_json: Record<string, unknown>
  raw_arguments_text?: string
  provider_name?: string
  provider_call_id?: string
  index?: number
  /** Another call was delivered inside this one and is lost. What remains here is complete. */
  lost_call?: true
  /** Private diagnostic, not enumerable: the tool pieces of the stream as they came, only on a broken call. */
  raw_tool_deltas?: readonly unknown[]
  validation_error?: {
    code: string
    message: string
  }
}

export interface SaraReasoningProtocolState {
  provider: string
  protocol: string

  openai_response_id?: string
  openai_reasoning_items?: unknown[]

  deepseek_reasoning_content?: string

  /** Qwen's OpenAI-compatible thinking transcript, replayed only to Qwen bindings. */
  qwen_reasoning_content?: string

  anthropic_thinking_blocks?: unknown[]
  anthropic_redacted_thinking_blocks?: unknown[]

  zai_reasoning_state?: unknown

  raw_provider_state?: Record<string, unknown>
}

export function textBlock(text: string): SaraTextBlock {
  return { type: 'text', text }
}

export function textContent(blocks: Array<SaraTextBlock | SaraContentBlock> | undefined): string {
  return (blocks || [])
    .filter((block): block is SaraTextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

export function summarizeProtocolState(
  state: SaraReasoningProtocolState | undefined
): Record<string, unknown> {
  if (!state) return {}
  return {
    provider: state.provider,
    protocol: state.protocol,
    has_openai_response_id: Boolean(state.openai_response_id),
    openai_reasoning_item_count: state.openai_reasoning_items?.length ?? 0,
    has_deepseek_reasoning_content: Boolean(state.deepseek_reasoning_content),
    has_qwen_reasoning_content: Boolean(state.qwen_reasoning_content),
    anthropic_thinking_block_count: state.anthropic_thinking_blocks?.length ?? 0,
    anthropic_redacted_thinking_block_count: state.anthropic_redacted_thinking_blocks?.length ?? 0,
    has_zai_reasoning_state: state.zai_reasoning_state !== undefined,
  }
}
