import * as agentSessionRepository from '../db/repositories/agentSession'
import { sql, type Kysely } from 'kysely'

import type { Database } from '../config/database'
import { WaitRequestService } from '../ai-employees/canonical/runtime/WaitRequestService'
import { NotificationService } from './NotificationService'

/** Close questions in the caller's lifecycle transaction, including historical terminal rows. */
export async function closeAsksOfEndedSessions(
  trx: Kysely<Database>,
  input: { tenantId: string; sessionId?: string; taskId?: string; reason: string }
): Promise<{ askIds: string[]; waitIds: string[] }> {
  const sessions = await (async () => { const rows = []; let after: string | null = null; do { const page = await agentSessionRepository.listEndedSessionsWithOpenQuestionsPage(agentSessionRepository.agentSessionScope(input.tenantId, trx), { sessionId: input.sessionId, taskId: input.taskId }, { after }); rows.push(...page.rows); after = page.next } while (after); return { rows } })()

  const askIds: string[] = []
  const waitIds: string[] = []
  const waits = new WaitRequestService(trx)
  const notifications = new NotificationService(trx)
  for (const session of sessions.rows) {
    const now = new Date()
    const closedReason = session.task_deleted ? 'task_deleted' : `session_ended:${session.status}`
    const asks = await trx.updateTable('agent_session_ask').set({
      status: 'resolved',
      resolved_at: now,
      resume_payload: sql`coalesce(resume_payload, '{}'::jsonb)
        || jsonb_build_object('closed_reason', ${closedReason}::text)`,
    }).where('tenant_id', '=', input.tenantId).where('session_id', '=', session.id)
      .where('status', '=', 'open').returning('id').execute()

    for (const wait of await waits.listOpenWaits({ tenantId: input.tenantId, sessionId: session.id })) {
      if (wait.kind !== 'human_question') continue
      const resolution = await waits.resolveWaitAsSystem({
        requestId: wait.requestId,
        tenantId: input.tenantId,
        mechanic: 'session_ended',
        resolution: { outcome: 'session_ended', closed_reason: closedReason, reason: input.reason },
        now,
      })
      if (resolution.outcome !== 'resolved' && resolution.outcome !== 'already_resolved') {
        throw new Error(`Could not close ended session question wait: ${resolution.outcome}`)
      }
      waitIds.push(wait.requestId)
    }
    for (const ask of asks) {
      await notifications.resolveTaskQuestionNotifications({ tenantId: input.tenantId, askId: ask.id })
      askIds.push(ask.id)
    }
  }
  return { askIds, waitIds }
}
