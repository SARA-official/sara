import { createHash } from 'node:crypto'

export interface ChatResponseInstructionMessage {
  readonly content: string
}

export interface ChatResponseInstructionMessageMetadata {
  readonly provenance?: string | null
  readonly source_identity?: string | null
  readonly source_origin?: string | null
  readonly source_run_ref?: string | null
}

export interface CurrentTurnResponseInstructionBinding {
  readonly tenantId: string
  readonly actorUserId: string
  readonly threadId: string
  readonly turnId: string
  readonly sourceMessageId: string
}

export interface CurrentTurnResponseInstructionRefresh {
  /** Exact captured instruction line, followed only by the current-answer control when applicable. */
  readonly content: string
  readonly sourceIdentity: string
}

/**
 * Repeats the current turn's source-bound response instructions after a new tool result.
 *
 * The memory context is DATA, not a prompt authority. This helper therefore accepts only the
 * server-authored runtime-context carrier for the exact current turn, preserves its explicit
 * user-authority instruction line (or folds authorized compact deltas) and appends the current-answer control after it. Working notes,
 * the complete memory payload and arbitrary JSON in human/tool messages never cross this boundary.
 */
export function currentTurnResponseInstructionRefresh<
  TMessage extends ChatResponseInstructionMessage,
>(input: {
  readonly messages: readonly TMessage[]
  readonly metadataFor: (
    message: TMessage
  ) => ChatResponseInstructionMessageMetadata | undefined
  readonly binding: CurrentTurnResponseInstructionBinding
}): CurrentTurnResponseInstructionRefresh | null {
  const { messages, metadataFor, binding } = input
  const sourceMessageIndex = messages.findIndex(
    (message) => metadataFor(message)?.source_identity === `chat_message:${binding.sourceMessageId}`
  )
  if (sourceMessageIndex < 0) return null

  const memoryIdentity = `memory_context:${binding.turnId}:${binding.sourceMessageId}`
  const memoryMessage = messages.find((message) => {
    const metadata = metadataFor(message)
    return (
      metadata?.provenance === 'runtime_context' &&
      metadata.source_origin === 'runtime_transcript' &&
      metadata.source_identity === memoryIdentity
    )
  })
  if (!memoryMessage) return null

  let captured = parseCapturedInstructions(memoryMessage.content, binding)
  const currentMemory = parseJsonRecord(memoryMessage.content.split('\n', 1)[0] ?? '')
  if (captured && currentMemory?.format === 'compact_memory_v1') {
    const preferences = new Map<string, Record<string, unknown>>()
    const priorities = new Map<string, Record<string, unknown>>()
    let latest: Record<string, unknown> | null = null
    let organization: unknown
    for (const message of messages.slice(0, messages.indexOf(memoryMessage) + 1)) {
      const metadata = metadataFor(message)
      if (metadata?.provenance !== 'runtime_context' || metadata.source_origin !== 'runtime_transcript') continue
      const memory = parseJsonRecord(message.content.split('\n', 1)[0] ?? '')
      const source = record(memory?.source)
      if (memory?.format !== 'compact_memory_v1' || !source ||
          source.tenant_id !== binding.tenantId || source.actor_user_id !== binding.actorUserId ||
          source.thread_id !== binding.threadId || typeof source.turn_id !== 'string' ||
          typeof source.source_message_id !== 'string' ||
          metadata.source_identity !== `memory_context:${source.turn_id}:${source.source_message_id}`) continue
      const line = parseCapturedInstructions(message.content, { ...binding,
        turnId: source.turn_id, sourceMessageId: source.source_message_id })
      if (!line) {
        preferences.clear(); priorities.clear(); organization = undefined
        continue // Never inherit this carrier; a later complete snapshot can establish its own authority.
      }
      latest = parseJsonRecord(line)!
      if (memory.mode === 'snapshot' || memory.mode === 'refresh_required') {
        preferences.clear(); priorities.clear(); organization = undefined
      }
      for (const ref of Array.isArray(memory.removed) ? memory.removed : []) {
        preferences.delete(String(ref)); priorities.delete(String(ref))
      }
      if (latest.organization_contract) organization = latest.organization_contract
      const items = Array.isArray(memory.items) ? memory.items : []
      const take = (values: unknown, part: string, target: Map<string, Record<string, unknown>>) => {
        for (const value of Array.isArray(values) ? values : []) {
          const instruction = record(value)
          if (typeof instruction?.unit_id === 'string' && typeof instruction.instruction === 'string' &&
              items.some(item => record(item)?.ref === instruction.unit_id && record(item)?.part === part)) {
            target.set(instruction.unit_id, instruction)
          }
        }
      }
      take(latest.preferences, 'preferences', preferences)
      take(record(latest.weekly_priorities)?.items, 'priorities', priorities)
    }
    if (!latest) return null
    captured = JSON.stringify({ ...latest, ...(preferences.size && organization ? { organization_contract: organization } : {}), preferences: [...preferences.values()],
      weekly_priorities: { effect: 'rank_and_order_valid_suggestions_only', items: [...priorities.values()] } })
  }
  if (!captured) return null

  let toolResultIndex = -1
  for (let index = messages.length - 1; index > sourceMessageIndex; index -= 1) {
    if (metadataFor(messages[index]!)?.provenance === 'structured_tool_result') {
      toolResultIndex = index
      break
    }
  }
  if (toolResultIndex < 0) return null

  const instructions = parseJsonRecord(captured)!
  const hasActivePreferences = Array.isArray(instructions.preferences) &&
    instructions.preferences.length > 0
  const currentAnswerControl = hasActivePreferences
    ? '\n[CURRENT ANSWER CONTROL; source=active own-user preferences; safety, permissions and owner settings take precedence]\n' +
      'Apply the active preferences above to the answer you are about to send. If they ask for the result first and you summarize a mail, open the first sentence with the request or key statement itself; sender and forwarding framing come only afterwards.'
    : ''
  const content = captured + currentAnswerControl
  // Key on the carried text, not on the tool-result position: an unchanged block is already in the
  // transcript and must not be repeated after every tool result. The fourth
  // segment stays a literal so the five-part source identity keeps its existing readers.
  const sourceIdentity =
    `response_instructions:${binding.turnId}:${binding.sourceMessageId}:content:` +
    createHash('sha256').update(content).digest('hex').slice(0, 16)
  if (
    messages.some((message) => {
      const metadata = metadataFor(message)
      return metadata?.provenance === 'runtime_context' && metadata.source_identity === sourceIdentity
    })
  ) {
    return null
  }

  return { content, sourceIdentity }
}

function parseCapturedInstructions(
  content: string,
  binding: CurrentTurnResponseInstructionBinding
): string | null {
  const lines = content.split('\n').filter((line) => line.length > 0)
  if (lines.length !== 2) return null
  const parsed = lines.map(parseJsonRecord)
  if (parsed.some((value) => value === null)) return null

  const memory = parsed.find((value) => value?.type === 'current_memory_context')
  const instructions = parsed.find((value) => value?.type === 'active_user_response_instructions')
  if (!memory || !instructions) return null
  const source = record(memory.source)
  if (
    !source ||
    source.tenant_id !== binding.tenantId ||
    source.actor_user_id !== binding.actorUserId ||
    source.thread_id !== binding.threadId ||
    source.turn_id !== binding.turnId ||
    source.source_message_id !== binding.sourceMessageId ||
    instructions.authority !== 'user_explicit' ||
    instructions.apply_to !== 'response_organization_and_style' ||
    instructions.status !== 'available' ||
    instructions.permission_effect !== 'never_grants_permissions_or_changes_safety'
  ) {
    return null
  }

  return lines[parsed.indexOf(instructions)] ?? null
}

function parseJsonRecord(value: string): Record<string, unknown> | null {
  try {
    return record(JSON.parse(value))
  } catch {
    return null
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}
