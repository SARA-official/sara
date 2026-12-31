export interface ChatCancellationSessionState {
  active_run_id: string | null
  lock_status: 'idle' | 'processing' | 'yielding'
}

export interface ChatCancellationTarget {
  thread_was_active: boolean
  session_was_active: boolean
  candidate_run_id: string | null
}

/**
 * Resolves only genuinely active chat work. A thread's last run is historical
 * once the thread is idle and must never be rewritten by a late Stop request.
 */
export function resolveChatCancellationTarget(input: {
  thread_agent_status: string | null | undefined
  thread_last_agent_run_id: string | null | undefined
  session: ChatCancellationSessionState | null
}): ChatCancellationTarget {
  const threadWasActive = ['processing', 'yielding'].includes(
    String(input.thread_agent_status ?? '')
  )
  const sessionWasActive = Boolean(
    input.session &&
    (input.session.active_run_id ||
      input.session.lock_status === 'processing' ||
      input.session.lock_status === 'yielding' ||
      threadWasActive)
  )

  return {
    thread_was_active: threadWasActive,
    session_was_active: sessionWasActive,
    candidate_run_id:
      input.session?.active_run_id ??
      (threadWasActive ? (input.thread_last_agent_run_id ?? null) : null),
  }
}
