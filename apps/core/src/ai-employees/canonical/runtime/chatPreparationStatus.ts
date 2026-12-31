import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

/**
 * (decided 18.12.2026 09:25, "Weg 1"): before the first main model call the chat shows
 * what the turn is really doing. No model is asked; a line exists only because a measured phase
 * of this turn started (`timeStepAwait`), and it names the phase that is running now.
 *
 * Phases overlap (history, memory and knowledge reads start in parallel), so the visible line is
 * the most recently started phase that is still running. When it ends and an earlier one is still
 * running, that one is shown again; when nothing mapped is running the last line stays. Once the
 * first main model call is dispatched the line says so and nothing further is reported: from
 * there the existing tool frames and the streamed answer own the surface.
 */
export type ChatPreparationStage =
  | 'chat_context_sources'
  | 'chat_context_history'
  | 'chat_context_memory'
  | 'chat_context_knowledge'
  | 'chat_model_waiting'

export interface ChatPreparationScope {
  tenantId: string
  sessionId: string
  threadId: string
  chatTurnId: string
  sourceMessageId: string
}

export interface ChatPreparationStageFrame extends ChatPreparationScope {
  id: string
  stage: ChatPreparationStage
  createdAt: string
}

export type ChatPreparationStageWriter = (frame: ChatPreparationStageFrame) => Promise<void>

/** Maps a measured phase key to the stage it really is; everything else reports nothing. */
export function chatPreparationStageForKey(key: string): ChatPreparationStage | null {
  if (key === 'turn.gateway.main.http_dispatch_ms') return 'chat_model_waiting'
  // The measured run-start preparation starts before the turn has a transcript or memory.
  // It already reports the existing localized sources stage instead of leaving the user without
  // any status until loadFullContext reaches context.memory.read.
  if (key === 'turn.start.model_selection_ms' || key === 'turn.start.runtime_config_ms' ||
      key === 'turn.start.runtime_resolve_ms' || key === 'turn.start.context_ms' ||
      key.startsWith('context.scope.') || key.startsWith('context.session.') ||
      key === 'context.user_package' || key === 'context.chat_approvals' ||
      key.startsWith('context.discovery.')) return 'chat_context_sources'
  if (key.startsWith('context.memory.') || key.startsWith('context.transcript.replay_memory.')) return 'chat_context_memory'
  if (key.startsWith('context.transcript.')) return 'chat_context_history'
  if (key.startsWith('knowledge.atomic.') || key === 'read_source.knowledge.atomic_read') return 'chat_context_knowledge'
  return null
}

class ChatPreparationStatus {
  private readonly running: ChatPreparationStage[] = []
  private shown: ChatPreparationStage | null = null
  private closed = false
  private chain: Promise<void> = Promise.resolve()

  constructor(
    private readonly scope: ChatPreparationScope,
    private readonly write: ChatPreparationStageWriter,
    private readonly onFailure: (error: unknown) => void,
  ) {}

  begin(stage: ChatPreparationStage): (() => void) | undefined {
    if (this.closed) return undefined
    this.running.push(stage)
    this.publish()
    // The main call ends preparation; tool frames and the answer take over from here.
    if (stage === 'chat_model_waiting') this.close()
    return () => {
      const index = this.running.lastIndexOf(stage)
      if (index >= 0) this.running.splice(index, 1)
      this.publish()
    }
  }

  close(): void {
    this.closed = true
  }

  /** Resolves once every frame queued so far was written or failed. */
  settled(): Promise<void> {
    return this.chain
  }

  private publish(): void {
    const current = this.running.at(-1)
    if (!current || current === this.shown || (this.closed && current !== 'chat_model_waiting')) return
    this.shown = current
    const frame: ChatPreparationStageFrame = { ...this.scope, id: randomUUID(), stage: current,
      createdAt: new Date().toISOString() }
    // One write at a time keeps commit order equal to phase order; useful work never waits on it.
    this.chain = this.chain.then(() => this.write(frame)).catch(this.onFailure)
  }
}

const current = new AsyncLocalStorage<ChatPreparationStatus>()

/** Opens the status of one chat turn for `work`; without a complete turn scope it reports nothing. */
export async function withChatPreparationStatus<T>(
  scope: Partial<ChatPreparationScope>,
  write: ChatPreparationStageWriter,
  onFailure: (error: unknown) => void,
  work: () => Promise<T>,
): Promise<T> {
  const { tenantId, sessionId, threadId, chatTurnId, sourceMessageId } = scope
  if (!tenantId || !sessionId || !threadId || !chatTurnId || !sourceMessageId) return work()
  const status = new ChatPreparationStatus({ tenantId, sessionId, threadId, chatTurnId, sourceMessageId },
    write, onFailure)
  try {
    return await current.run(status, work)
  } finally {
    status.close()
  }
}

/** Called where a measured phase starts; returns its end callback when it is a reported stage. */
export function beginChatPreparationStage(key: string): (() => void) | undefined {
  const status = current.getStore()
  if (!status) return undefined
  const stage = chatPreparationStageForKey(key)
  return stage ? status.begin(stage) : undefined
}

/** Test seam: the frames of the status that `work` runs in are settled. */
export function settleChatPreparationStatus(): Promise<void> {
  return current.getStore()?.settled() ?? Promise.resolve()
}
