import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import type { CanonicalAgentToolGatedReason } from '../tools/contracts'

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

export type CanonicalAgentSourceType = 'task' | 'chat' | 'chore' | 'research' | 'routine' | 'mail_routine'
export type CanonicalAgentSourceEntityType =
  | 'task'
  | 'chat_thread'
  | 'ai_chore'
  | 'agent_subprocess_dispatch'
  | 'automation_run'
  | 'email_message'
export type CanonicalAgentSessionType = 'task' | 'chat' | 'chore' | 'research' | 'routine' | 'mail_routine'

export type LoopStopDecision =
  | { kind: 'continue' }
  | { kind: 'end_turn'; reason?: string }
  | { kind: 'yield'; reason?: string }
  | { kind: 'escalate'; reason?: string }

export interface CanonicalAgentSourceContext {
  source: {
    session_type: CanonicalAgentSessionType
    source_entity_type: CanonicalAgentSourceEntityType
    source_entity_id: string
  }
  [key: string]: unknown
}

/** Read-only source instructions; implementations return only changed projections. */
export interface RuntimeInstructionProjectionInput {
  tenantId: string
  sessionId: string
  sourceEntityId: string
  requestedByUserId: string | null
  phase: 'revalidate' | 'append'
  entries: ReadonlyArray<{ sourceIdentity: string; content: string }>
  /** The run's own object (its loop state); reads keyed by it never outlive the run. */
  runScope?: object
}

export interface CanonicalAgentSourceAdapter<TContext = CanonicalAgentSourceContext> {
  sourceType: CanonicalAgentSourceType
  getRuntimeInstructionProjector?(context: TContext): ((input: RuntimeInstructionProjectionInput, db: Kysely<Database>) => Promise<ReadonlyMap<string, string>>) | undefined
  loadContext(input: unknown, db?: unknown): Promise<TContext>
  renderPrompt(input: { context: TContext; requestedByUserId?: string | null; maxPromptBytes?: number }): string
  getToolDefinitions(input: TContext): NativeToolDefinition[]
  /**
   * The other half of the tool-scope decision: which tools this source *removed* from the surface
   * and why.
   *
   * `resolveCanonicalAgentToolSurface` has always computed this, and every caller threw it away, so
   * a capability could vanish from a turn with nothing anywhere saying it had. Adapters return it
   * here so the run's durable scope snapshot records the withheld half beside the offered half.
   */
  getWithheldTools?(input: TContext): CanonicalAgentToolGatedReason[]
  executeTool(input: unknown): Promise<string>
  buildInitialTranscript(
    context: TContext,
    reason: string,
    previousSnapshotAt: Date | null
  ): ChatMessage[]
  /** Who and what this run is for, kept on the run's durable scope snapshot. */
  getRunSnapshotFields?(input: TContext): Record<string, unknown>
  injectHiddenFields(input: TContext): Promise<Record<string, unknown>>
  finalizeNoToolTurn(input: TContext): Promise<LoopStopDecision>
}
