import type { CanonicalAgentExecutorInput } from '../../ai-employees/canonical/tools/executor'
import { workspaceReadActivityParams } from '../ChatRuntimeToolDisplay'
import { publishChatPhaseRealtimeEvent } from './ChatPhaseRealtimeService'

let lastNumber = 0

/** Observe the admitted read only. Never pass its arguments or result to the stream. */
export async function liveRead<T>(input: CanonicalAgentExecutorInput, signal: AbortSignal, execute: () => Promise<T>): Promise<T> {
  const { runtime, tenantId, userId } = input
  if (!userId || runtime?.readSurface !== 'chat' || !runtime.chatThreadId || !runtime.chatTurnId ||
      !runtime.sourceMessageId || signal.aborted) return execute()
  const number = lastNumber = Math.max(lastNumber + 1, Date.now())
  const scope = { tenantId, threadId: runtime.chatThreadId, sessionId: runtime.sessionId,
    chatTurnId: runtime.chatTurnId, sourceMessageId: runtime.sourceMessageId }
  const toolName = input.toolName
  const key = workspaceReadActivityParams(toolName, input.payload).workspace_read_key
  const read = { number, userId, runId: runtime.runId, key }
  let ended = false
  function report(phase: 'started' | 'completed' | 'errored') {
    if (ended) return
    ended = phase !== 'started'
    try {
      publishChatPhaseRealtimeEvent({ ...scope, toolName, read, phase,
        eventId: `chat.read:${number}:${phase}`,
        status: phase === 'started' ? 'running' : phase === 'completed' ? 'complete' : 'error' })
    } catch { /* A closed stream must not change the read. */ }
  }
  const stop = () => report('errored')
  signal.addEventListener('abort', stop, { once: true })
  report('started')
  try {
    const value = await execute()
    report('completed')
    return value
  } catch (error) {
    stop()
    throw error
  } finally {
    signal.removeEventListener('abort', stop)
  }
}
