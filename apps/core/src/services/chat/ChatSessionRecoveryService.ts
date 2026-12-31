import { agentSessionScope, getChatSourceRun, resetTerminalChatSession } from '../../db/repositories/agentSession'
import type { Kysely } from 'kysely'

export const TERMINAL_CHAT_SESSION_DECISIONS = new Set([
  'runtime_timeout',
  'stale_progress_timeout',
  'queue_wait_timeout',
  'worker_failed',
  'cancelled_by_user',
])

export interface ChatSessionRecoveryState {
  id: string
  status: string | null
  decision_state: string | null
  last_task_snapshot_at?: Date | null
  active_run_id?: string | null
}

export function isTerminalChatSessionState(
  session: Pick<ChatSessionRecoveryState, 'status' | 'decision_state'>
): boolean {
  return (
    session.status === 'failed' ||
    session.status === 'cancelled' ||
    session.status === 'escalated' ||
    (typeof session.decision_state === 'string' &&
      TERMINAL_CHAT_SESSION_DECISIONS.has(session.decision_state))
  )
}

export function terminalChatSessionResetPatch(now: Date): Record<string, unknown> {
  return {
    status: 'active',
    decision_state: null,
    awaiting_input: false,
    lock_status: 'idle',
    active_run_id: null,
    lock_acquired_at: null,
    lock_expires_at: null,
    next_recheck_at: null,
    failure_fingerprint: null,
    consecutive_failures: 0,
    last_forced_yield_reason: null,
    last_action_log_id: null,
    last_prompt_hash: null,
    updated_at: now,
  }
}

export async function resetTerminalChatSessionForNextRun<
  T extends ChatSessionRecoveryState,
>(input: { db: Kysely<any>; tenantId: string; session: T; now?: Date }): Promise<T> {
  if (!isTerminalChatSessionState(input.session)) return input.session

  if (input.session.active_run_id) {
    const run = await getChatSourceRun(agentSessionScope(input.tenantId, input.db), input.session.active_run_id, input.session.id)
    if (!run) throw new Error('CHAT_SESSION_RESET_ACTIVE_RUN_MISSING')
    if (!run.finished_at) return input.session
    // A finished run can still own a turn awaiting failure finalization. Keep its pointer
    // until that writer commits its current-run CAS (including the next Proactive timer).
    const unfinalized = await input.db.selectFrom('chat_turn')
      .select('id')
      .where('tenant_id', '=', input.tenantId)
      .where('agent_session_id', '=', input.session.id)
      .where('active_run_id', '=', input.session.active_run_id)
      .where('status', 'in', ['dispatching', 'running', 'background'])
      .executeTakeFirst()
    if (unfinalized) return input.session
  }

  const updated = await resetTerminalChatSession(agentSessionScope(input.tenantId, input.db), input.session, terminalChatSessionResetPatch(input.now ?? new Date()))

  if (!updated) {
    throw new Error(`CHAT_SESSION_RESET_FAILED: could not reset chat session ${input.session.id}`)
  }
  return updated as T
}
