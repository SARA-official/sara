import type { SaraModelMessage, SaraToolCall, SaraToolMessage } from './canonicalMessages'

export interface MessageValidationIssue {
  code: string
  message: string
}

export interface MessageValidationResult {
  ok: boolean
  errors: MessageValidationIssue[]
  warnings: MessageValidationIssue[]
}

function collectAssistantToolCalls(messages: SaraModelMessage[]): SaraToolCall[] {
  return messages.flatMap((message) =>
    message.role === 'assistant' && Array.isArray(message.tool_calls) ? message.tool_calls : []
  )
}

function collectToolMessages(messages: SaraModelMessage[]): SaraToolMessage[] {
  return messages.filter((message): message is SaraToolMessage => message.role === 'tool')
}

function providerToolCallId(call: SaraToolCall): string {
  return call.provider_call_id || call.id
}

export function validateCanonicalMessages(messages: SaraModelMessage[]): MessageValidationResult {
  const errors: MessageValidationIssue[] = []
  const warnings: MessageValidationIssue[] = []
  const consumedToolMessageIndexes = new Set<number>()

  for (const [index, message] of messages.entries()) {
    if (!message.role) {
      errors.push({ code: 'MISSING_ROLE', message: `Message ${index} is missing role.` })
      continue
    }
    if (message.role === 'tool') {
      if (!message.tool_call_id) {
        errors.push({
          code: 'MISSING_TOOL_CALL_ID',
          message: `Tool message ${index} is missing tool_call_id.`,
        })
      }
      if (!message.tool_name) {
        warnings.push({
          code: 'MISSING_TOOL_NAME',
          message: `Tool message ${index} is missing tool_name.`,
        })
      }
    }
  }

  const calls = collectAssistantToolCalls(messages)
  const toolMessages = collectToolMessages(messages)
  const callIds = new Set<string>()

  for (const call of calls) {
    const effectiveCallId = providerToolCallId(call)
    if (callIds.has(effectiveCallId)) {
      errors.push({
        code: 'DUPLICATE_TOOL_CALL_ID',
        message: `Duplicate provider tool_call_id "${effectiveCallId}".`,
      })
    }
    callIds.add(effectiveCallId)
  }

  for (const toolMessage of toolMessages) {
    if (!callIds.has(toolMessage.tool_call_id)) {
      errors.push({
        code: 'ORPHAN_TOOL_RESULT',
        message: `Tool result "${toolMessage.tool_call_id}" has no matching assistant tool call.`,
      })
    }
  }

  for (const [index, message] of messages.entries()) {
    if (message.role !== 'assistant' || !message.tool_calls?.length) continue

    const expected = new Set(message.tool_calls.map(providerToolCallId))
    const seen = new Set<string>()
    let cursor = index + 1

    while (cursor < messages.length && messages[cursor]?.role === 'tool') {
      const toolMessage = messages[cursor] as SaraToolMessage
      consumedToolMessageIndexes.add(cursor)

      if (!expected.has(toolMessage.tool_call_id)) {
        errors.push({
          code: 'TOOL_RESULT_NOT_FOR_PRECEDING_ASSISTANT',
          message: `Tool result "${toolMessage.tool_call_id}" at message ${cursor} does not match the immediately preceding assistant tool call set.`,
        })
      } else if (seen.has(toolMessage.tool_call_id)) {
        errors.push({
          code: 'DUPLICATE_TOOL_RESULT',
          message: `Tool call "${toolMessage.tool_call_id}" has duplicate adjacent results.`,
        })
      } else {
        seen.add(toolMessage.tool_call_id)
      }

      cursor += 1
    }

    for (const callId of expected) {
      if (!seen.has(callId)) {
        errors.push({
          code: 'MISSING_ADJACENT_TOOL_RESULT',
          message: `Assistant tool call "${callId}" at message ${index} is not immediately followed by exactly one matching tool result.`,
        })
      }
    }

    if (cursor < messages.length && seen.size > 0 && seen.size < expected.size) {
      errors.push({
        code: 'INCOMPLETE_TOOL_RESULT_BLOCK',
        message: `Assistant tool call block at message ${index} was interrupted before all tool results were supplied.`,
      })
    }
  }

  for (const [index, message] of messages.entries()) {
    if (message.role === 'tool' && !consumedToolMessageIndexes.has(index)) {
      errors.push({
        code: 'NON_ADJACENT_TOOL_RESULT',
        message: `Tool result "${message.tool_call_id}" at message ${index} is not directly adjacent to its assistant tool call.`,
      })
    }
  }

  const resultCounts = new Map<string, number>()
  for (const toolMessage of toolMessages) {
    resultCounts.set(
      toolMessage.tool_call_id,
      (resultCounts.get(toolMessage.tool_call_id) || 0) + 1
    )
  }

  for (const call of calls) {
    const count = resultCounts.get(providerToolCallId(call)) || 0
    if (count > 1) {
      errors.push({
        code: 'DUPLICATE_TOOL_RESULT',
        message: `Tool call "${providerToolCallId(call)}" has ${count} results.`,
      })
    }
  }

  return { ok: errors.length === 0, errors, warnings }
}
