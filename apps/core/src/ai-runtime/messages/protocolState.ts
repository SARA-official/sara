import type { ResolvedRuntimeProfile } from '../profiles'
import type { SaraAssistantMessage, SaraModelMessage, SaraToolCall } from './canonicalMessages'

export interface ProviderProtocolIdentity {
  provider: string
  protocol: string
}

export interface ProviderProtocolStateProjectionDiagnostic {
  code: 'INCOMPATIBLE_PROVIDER_PROTOCOL_STATE_DROPPED'
  source: Array<ProviderProtocolIdentity & { count: number }>
  target: ProviderProtocolIdentity
  count: number
}

export interface ProviderProtocolStateProjectionResult {
  messages: SaraModelMessage[]
  diagnostic: ProviderProtocolStateProjectionDiagnostic | null
}

export interface ProtocolStateValidationResult {
  ok: boolean
  errors: Array<{ code: string; message: string }>
  warnings: Array<{ code: string; message: string }>
}

/**
 * Projects canonical messages onto one provider binding without translating opaque state.
 *
 * The canonical transcript remains the source for every attempt. A fallback therefore gets a
 * fresh projection rather than inheriting what the previous attempt happened to remove. Matching
 * messages and their protocol-state objects keep their original references; only an assistant
 * message carrying state for another provider or protocol is copied, without `protocol_state`.
 */
export function projectProviderProtocolStateForTarget(input: {
  messages: SaraModelMessage[]
  target: ProviderProtocolIdentity
}): ProviderProtocolStateProjectionResult {
  let projectedMessages: SaraModelMessage[] | null = null
  const sourceCounts = new Map<string, ProviderProtocolIdentity & { count: number }>()
  let count = 0

  input.messages.forEach((message, index) => {
    if (message.role !== 'assistant' || !message.protocol_state) return

    const state = message.protocol_state
    if (state.provider === input.target.provider && state.protocol === input.target.protocol) return

    if (!projectedMessages) projectedMessages = [...input.messages]
    const visibleAssistantMessage = { ...message }
    delete visibleAssistantMessage.protocol_state
    projectedMessages[index] = visibleAssistantMessage
    count += 1

    const sourceKey = JSON.stringify([state.provider, state.protocol])
    const existing = sourceCounts.get(sourceKey)
    if (existing) {
      existing.count += 1
    } else {
      sourceCounts.set(sourceKey, {
        provider: state.provider,
        protocol: state.protocol,
        count: 1,
      })
    }
  })

  if (!projectedMessages) {
    return { messages: input.messages, diagnostic: null }
  }

  return {
    messages: projectedMessages,
    diagnostic: {
      code: 'INCOMPATIBLE_PROVIDER_PROTOCOL_STATE_DROPPED',
      source: [...sourceCounts.values()],
      target: { ...input.target },
      count,
    },
  }
}

/** Emits one payload-free operator diagnostic for one request projection. */
export function logProviderProtocolStateProjection(
  diagnostic: ProviderProtocolStateProjectionDiagnostic
): void {
  console.warn('[ai-protocol-state] incompatible provider protocol state dropped', diagnostic)
}

export function validateToolResultPairing(input: {
  tool_calls: SaraToolCall[]
  tool_result_ids: string[]
}): ProtocolStateValidationResult {
  const errors: Array<{ code: string; message: string }> = []
  const warnings: Array<{ code: string; message: string }> = []
  const callIds = input.tool_calls.map((call) => call.id)
  const callIdSet = new Set<string>()

  for (const id of callIds) {
    if (callIdSet.has(id)) {
      errors.push({ code: 'DUPLICATE_TOOL_CALL_ID', message: `Duplicate tool_call_id "${id}".` })
    }
    callIdSet.add(id)
  }

  const resultCounts = new Map<string, number>()
  for (const id of input.tool_result_ids) {
    resultCounts.set(id, (resultCounts.get(id) || 0) + 1)
    if (!callIdSet.has(id)) {
      errors.push({
        code: 'ORPHAN_TOOL_RESULT',
        message: `No tool call exists for result "${id}".`,
      })
    }
  }

  for (const id of callIds) {
    const count = resultCounts.get(id) || 0
    if (count === 0) {
      errors.push({ code: 'MISSING_TOOL_RESULT', message: `Missing tool result for "${id}".` })
    } else if (count > 1) {
      errors.push({
        code: 'DUPLICATE_TOOL_RESULT',
        message: `Tool call "${id}" has ${count} results.`,
      })
    }
  }

  return { ok: errors.length === 0, errors, warnings }
}

export function validateProviderProtocolState(input: {
  profile: ResolvedRuntimeProfile
  messages: SaraModelMessage[]
  assistant_message_with_tool_calls?: SaraAssistantMessage
  next_action: 'initial' | 'tool_continuation'
  allowExplicitEmptyDeepSeekReasoning?: boolean
}): ProtocolStateValidationResult {
  const errors: Array<{ code: string; message: string }> = []
  const warnings: Array<{ code: string; message: string }> = []
  const capability = input.profile.capability
  const profile = input.profile.profile

  if (input.next_action === 'initial') {
    return { ok: true, errors, warnings }
  }

  const assistant =
    input.assistant_message_with_tool_calls ||
    [...input.messages].reverse().find((message): message is SaraAssistantMessage => {
      return message.role === 'assistant' && Boolean(message.tool_calls?.length)
    })

  if (!assistant) {
    errors.push({
      code: 'UNSUPPORTED_TOOL_CONTINUATION',
      message: 'Tool continuation requires the assistant message that produced tool calls.',
    })
    return { ok: false, errors, warnings }
  }

  const deepseek = assistant.protocol_state?.deepseek_reasoning_content
  if (
    profile.thinking_enabled &&
    capability.provider === 'deepseek' &&
    capability.requiresReasoningReplayForToolCalls &&
    !deepseek &&
    !(input.allowExplicitEmptyDeepSeekReasoning && deepseek === '')
  ) {
    errors.push({
      code: 'MISSING_DEEPSEEK_REASONING_CONTENT',
      message:
        'DeepSeek thinking tool continuation requires replaying assistant reasoning_content.',
    })
  }

  if (
    profile.thinking_enabled &&
    (capability.provider === 'qwen' || (capability.provider === 'tokenplan' && capability.nativeModel?.startsWith('qwen'))) &&
    capability.requiresReasoningReplayForToolCalls &&
    typeof assistant.protocol_state?.qwen_reasoning_content !== 'string'
  ) {
    errors.push({
      code: 'MISSING_QWEN_REASONING_CONTENT',
      message: 'Qwen Thinking tool continuation requires replaying assistant reasoning_content.',
    })
  }

  if (
    profile.thinking_enabled &&
    capability.provider === 'anthropic' &&
    capability.requiresReasoningReplayForToolCalls &&
    !assistant.protocol_state?.anthropic_thinking_blocks?.length &&
    !assistant.protocol_state?.anthropic_redacted_thinking_blocks?.length
  ) {
    errors.push({
      code: 'MISSING_ANTHROPIC_THINKING_BLOCKS',
      message: 'Anthropic thinking tool continuation requires preserved thinking blocks.',
    })
  }

  if (
    capability.protocol === 'openai_responses' &&
    profile.reasoning_enabled &&
    !assistant.protocol_state?.openai_response_id
  ) {
    warnings.push({
      code: 'MISSING_OPENAI_RESPONSE_ID',
      message:
        'OpenAI Responses continuation has no previous response id; falling back to explicit input items if available.',
    })
  }

  return { ok: errors.length === 0, errors, warnings }
}
