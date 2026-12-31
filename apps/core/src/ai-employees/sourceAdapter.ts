export interface ChatMessage {
  role: 'user' | 'assistant' | 'system'
  content: string
}

export interface NativeToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  metadata?: Record<string, unknown>
}

export type AiEmployeeSourceType = 'task' | 'chat' | 'chore' | 'research' | 'routine' | 'mail_routine'
export type AiEmployeeSourceEntityType =
  | 'task'
  | 'chat_thread'
  | 'ai_chore'
  | 'agent_subprocess_dispatch'
  | 'automation_run'
  | 'email_message'
export type AiEmployeeSessionType = 'task' | 'chat' | 'chore' | 'research' | 'routine' | 'mail_routine'

export interface CanonicalAiEmployeeSourceTuple {
  sourceType: AiEmployeeSourceType
  sessionType: AiEmployeeSessionType
  sourceEntityType: AiEmployeeSourceEntityType
}

const SOURCE_ENTITY_TYPE_BY_SOURCE = {
  task: 'task',
  chat: 'chat_thread',
  chore: 'ai_chore',
  research: 'agent_subprocess_dispatch',
  routine: 'automation_run',
  mail_routine: 'email_message',
} as const satisfies Record<AiEmployeeSourceType, AiEmployeeSourceEntityType>

const SOURCE_TYPE_BY_ENTITY = {
  task: 'task',
  chat_thread: 'chat',
  ai_chore: 'chore',
  agent_subprocess_dispatch: 'research',
  automation_run: 'routine',
  email_message: 'mail_routine',
} as const satisfies Record<AiEmployeeSourceEntityType, AiEmployeeSourceType>

function hasOwnKey(object: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(object, key)
}

/**
 * Resolves the three persisted source discriminators as one fail-closed tuple. Missing fields use
 * the surviving discriminator (or the legacy task default), while contradictory or unknown fields
 * are rejected instead of being silently normalized by individual runtime layers.
 */
export function resolveCanonicalAiEmployeeSourceTuple(input: {
  sourceType?: string | null
  sessionType?: string | null
  sourceEntityType?: string | null
}): CanonicalAiEmployeeSourceTuple | null {
  const candidates: AiEmployeeSourceType[] = []

  if (input.sourceType != null) {
    if (!hasOwnKey(SOURCE_ENTITY_TYPE_BY_SOURCE, input.sourceType)) return null
    candidates.push(input.sourceType as AiEmployeeSourceType)
  }
  if (input.sessionType != null) {
    if (!hasOwnKey(SOURCE_ENTITY_TYPE_BY_SOURCE, input.sessionType)) return null
    candidates.push(input.sessionType as AiEmployeeSessionType)
  }
  if (input.sourceEntityType != null) {
    if (!hasOwnKey(SOURCE_TYPE_BY_ENTITY, input.sourceEntityType)) return null
  }

  // Infer the source from its entity only when no source/session discriminator was supplied.
  const sourceType = candidates[0] ?? (input.sourceEntityType != null
    ? SOURCE_TYPE_BY_ENTITY[input.sourceEntityType as AiEmployeeSourceEntityType]
    : 'task')
  if (candidates.some((candidate) => candidate !== sourceType)) return null
  if (input.sourceEntityType != null &&
      SOURCE_ENTITY_TYPE_BY_SOURCE[sourceType] !== input.sourceEntityType) return null

  return {
    sourceType,
    sessionType: sourceType,
    sourceEntityType: SOURCE_ENTITY_TYPE_BY_SOURCE[sourceType],
  }
}

export type LoopStopDecision =
  | { kind: 'continue' }
  | { kind: 'end_turn'; reason?: string }
  | { kind: 'yield'; reason?: string }
  | { kind: 'escalate'; reason?: string }

export interface AiEmployeeSourceContext {
  source: {
    session_type: AiEmployeeSessionType
    source_entity_type: AiEmployeeSourceEntityType
    source_entity_id: string
  }
  [key: string]: unknown
}

export interface AiEmployeeSourceAdapter<TContext = AiEmployeeSourceContext> {
  sourceType: AiEmployeeSourceType
  loadContext(input: unknown, db?: unknown): Promise<TContext>
  renderPrompt(input: { context: TContext; requestedByUserId?: string | null }): string
  getToolDefinitions(input: TContext): NativeToolDefinition[]
  executeTool(input: unknown): Promise<string>
  buildInitialTranscript(
    context: TContext,
    reason: string,
    previousSnapshotAt: Date | null
  ): ChatMessage[]
  injectHiddenFields(input: TContext): Promise<Record<string, unknown>>
  finalizeNoToolTurn(input: TContext): Promise<LoopStopDecision>
}
