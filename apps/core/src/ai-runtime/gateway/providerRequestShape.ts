/**
 * Structural self-check of the serialized provider payload, reported as invariant CODES only.
 *
 * `ProviderClientDispatcher` deliberately retains neither a provider's `error.message` nor any
 * response content -- pinned by the test "records provider failure without retaining the provider
 * message or response content", because an error body can echo an arbitrary slice of the request,
 * and the request carries the user's data. That guard stands and must stay standing.
 *
 * The cost of it is that an `invalid_request_error` reaches `agent_session_run.error_json` as a bare
 * code. Measured 2026-09-01 against the dev database: eight `canonical_agent.chat` HTTP 400s since
 * 2026-07-27, six of them on the third provider call of a turn, and not one diagnosable afterwards,
 * because the sentence naming the offending field is exactly what the guard withholds.
 *
 * This closes the gap from our side of the wire rather than the provider's. It inspects the payload
 * WE built and names only the invariants that payload broke. It never reads message text, tool
 * arguments, tool results, ids, or any provider string into its output -- the return value is drawn
 * from the fixed vocabulary below, so it is safe to put in the same error the guard constrains.
 *
 * `validateCanonicalMessages` already checks the canonical transcript before serialization. Nothing
 * checked the OpenAI-style payload the adapter actually sends, which is precisely where a
 * serialization defect would land and where the canonical check cannot see it.
 */
export type ProviderRequestShapeViolation =
  | 'EMPTY_MESSAGES'
  | 'MESSAGE_MISSING_ROLE'
  | 'TOOL_MESSAGE_MISSING_TOOL_CALL_ID'
  | 'TOOL_MESSAGE_CONTENT_NOT_STRING'
  | 'TOOL_MESSAGE_WITHOUT_ASSISTANT_TOOL_CALLS'
  | 'TOOL_MESSAGE_ID_NOT_IN_PRECEDING_ASSISTANT'
  | 'ASSISTANT_TOOL_CALL_WITHOUT_RESULT'
  | 'ASSISTANT_EMPTY_WITHOUT_TOOL_CALLS'
  | 'DUPLICATE_TOOL_CALL_ID'
  | 'TOOL_CALL_MISSING_ID'
  | 'EMPTY_TOOLS_ARRAY'
  | 'TOOL_CALLS_PRESENT_WITHOUT_TOOLS'

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function toolCallIds(message: Record<string, unknown>): string[] {
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  return calls.map((call) => {
    const record = asRecord(call)
    return typeof record?.id === 'string' ? record.id : ''
  })
}

/**
 * Chat-completions payloads only (OpenAI, DeepSeek, Z.ai, OpenRouter). Anthropic Messages and the
 * OpenAI Responses protocol carry tool state in content blocks rather than `tool` messages, so they
 * are out of scope here and return no violations rather than false ones.
 */
export function describeProviderRequestShape(request: unknown): ProviderRequestShapeViolation[] {
  const found = new Set<ProviderRequestShapeViolation>()
  const root = asRecord(request)
  if (!root) return []
  const messages = Array.isArray(root.messages) ? root.messages : null
  if (!messages) return []
  if (messages.length === 0) found.add('EMPTY_MESSAGES')

  const tools = Array.isArray(root.tools) ? root.tools : null
  if (tools && tools.length === 0) found.add('EMPTY_TOOLS_ARRAY')

  const seenCallIds = new Set<string>()
  let anyToolCalls = false

  for (const [index, entry] of messages.entries()) {
    const message = asRecord(entry)
    if (!message) {
      found.add('MESSAGE_MISSING_ROLE')
      continue
    }
    const role = typeof message.role === 'string' ? message.role : null
    if (!role) {
      found.add('MESSAGE_MISSING_ROLE')
      continue
    }

    if (role === 'tool') {
      if (typeof message.tool_call_id !== 'string' || !message.tool_call_id) {
        found.add('TOOL_MESSAGE_MISSING_TOOL_CALL_ID')
      }
      if (typeof message.content !== 'string') found.add('TOOL_MESSAGE_CONTENT_NOT_STRING')

      // Walk back over the run of tool messages this one belongs to; the block's anchor is the
      // assistant message that opened it.
      let cursor = index - 1
      while (cursor >= 0 && asRecord(messages[cursor])?.role === 'tool') cursor -= 1
      const anchor = asRecord(messages[cursor])
      const anchorIds = anchor?.role === 'assistant' ? toolCallIds(anchor) : []
      if (!anchorIds.length) {
        found.add('TOOL_MESSAGE_WITHOUT_ASSISTANT_TOOL_CALLS')
      } else if (
        typeof message.tool_call_id === 'string' &&
        !anchorIds.includes(message.tool_call_id)
      ) {
        found.add('TOOL_MESSAGE_ID_NOT_IN_PRECEDING_ASSISTANT')
      }
      continue
    }

    if (role !== 'assistant') continue

    const ids = toolCallIds(message)
    if (ids.length) {
      anyToolCalls = true
      for (const id of ids) {
        if (!id) {
          found.add('TOOL_CALL_MISSING_ID')
          continue
        }
        if (seenCallIds.has(id)) found.add('DUPLICATE_TOOL_CALL_ID')
        seenCallIds.add(id)
      }
      // Every call must be answered by a tool message in the block that immediately follows.
      const answered = new Set<string>()
      let cursor = index + 1
      while (cursor < messages.length && asRecord(messages[cursor])?.role === 'tool') {
        const id = asRecord(messages[cursor])?.tool_call_id
        if (typeof id === 'string') answered.add(id)
        cursor += 1
      }
      if (ids.some((id) => id && !answered.has(id))) {
        found.add('ASSISTANT_TOOL_CALL_WITHOUT_RESULT')
      }
      continue
    }

    const content = message.content
    const empty =
      content === null || content === undefined || (typeof content === 'string' && !content.trim())
    if (empty) found.add('ASSISTANT_EMPTY_WITHOUT_TOOL_CALLS')
  }

  // A transcript that still shows tool calls while the request declares no tools is rejected by
  // most OpenAI-compatible servers; the tool surface is re-resolved every iteration, so it can go
  // empty mid-turn while the history it produced stays in the messages array.
  if (anyToolCalls && (!tools || tools.length === 0)) {
    found.add('TOOL_CALLS_PRESENT_WITHOUT_TOOLS')
  }

  return [...found].sort()
}
