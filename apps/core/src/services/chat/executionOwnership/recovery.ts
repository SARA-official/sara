// Recover only admitted, unclaimed Hot intents. A live or ambiguous run remains
// under the canonical lease/recovery protocol and must never be resubmitted here.
import { sql } from 'kysely'
import { getDatabase } from '../../../config/database'
import { isHotWorker } from '../../../config/demoHot'
import { runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
import { chatTurnLifecycleService } from '../ChatTurnLifecycleService'
import { resumeOpenChatMemoryPasses } from '../memory-pass/ChatMemoryPassResume'

export function startHotChatRecovery(): () => void {
  if (!isHotWorker) throw new Error('HOT_CHAT_RECOVERY_PROCESS_INVALID')
  let running = false
  let stopped = false
  const recover = async () => {
    if (running || stopped) return
    running = true
    try {
      // Discover only the outstanding delivery keys. Dispatch with the stored user's authority.
      const { rows } = await runWithDatabaseTenantContext({ tenantRole: 'platform_worker', isPlatformAdmin: true }, async () => {
        const db = getDatabase()
        return sql<{ tenant_id: string, requested_by_user_id: string, thread_id: string, agent_session_id: string }>`
          SELECT DISTINCT t.tenant_id,t.requested_by_user_id,t.thread_id,t.agent_session_id FROM public.chat_turn t
          WHERE t.demo_hot_generation>0 AND t.demo_hot_generation=public.demo_hot_chat_generation()
            AND t.status IN ('queued','dispatching') AND t.active_run_id IS NULL
            AND t.cancel_requested_at IS NULL AND t.final_message_id IS NULL
            AND t.demo_hot_request_key IS NOT NULL AND t.demo_dispatch_id IS NOT NULL
            AND t.queue_job_id IS NOT NULL AND t.agent_session_id IS NOT NULL
            AND NOT EXISTS (SELECT FROM public.agent_session_run r WHERE r.tenant_id=t.tenant_id
              AND r.session_id=t.agent_session_id AND r.finished_at IS NULL)`.execute(db)
      })
      for (const row of rows) {
        if (stopped) return
        const tenantId = row.tenant_id
        const userId = row.requested_by_user_id
        try {
          await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'worker', isPlatformAdmin: false },
            () => chatTurnLifecycleService.dispatchNext({ tenantId, threadId: row.thread_id, sessionId: row.agent_session_id }))
        } catch {
          console.error('[Hot chat] Retained uncertain dispatch for reconciliation', { threadId: row.thread_id })
        }
      }
      await resumeOpenChatMemoryPasses(getDatabase())
    } catch {
      console.error('[Hot chat] Recovery could not inspect the activated workspace')
    } finally { running = false }
  }
  const timer = setInterval(() => { void recover() }, 15_000)
  timer.unref()
  void recover()
  return () => { stopped = true; clearInterval(timer) }
}
