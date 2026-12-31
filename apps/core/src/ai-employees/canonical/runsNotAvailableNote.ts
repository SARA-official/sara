// Goes with: tell the person once per task that the assigned work does not start.
import type { getDatabase } from '../../config/database'
import { leaveSystemComment } from './runtime/loopLifecycle'

export const RUNS_NOT_AVAILABLE_NOTE = {
  en: 'SARA cannot carry out tasks on her own in this version yet. The task stays with you. This comes with an update.',
  de: 'SARA kann Aufgaben in dieser Version noch nicht selbst erledigen. Die Aufgabe bleibt bei dir. Das kommt mit einem Update.',
}

export async function leaveRunsNotAvailableNote(
  db: ReturnType<typeof getDatabase>,
  input: { tenantId: string; taskId: string; agentId: string }
): Promise<void> {
  try {
    const task = await db.selectFrom('task')
      .leftJoin('user_profiles as creator', (join) => join
        .onRef('creator.id', '=', 'task.created_by_user_profile_id').onRef('creator.tenant_id', '=', 'task.tenant_id'))
      .leftJoin('user_preferences as preference', 'preference.user_id', 'creator.user_id')
      .select(['task.id', 'task.created_by_user_profile_id', 'task.assignee_user_profile_id', 'preference.ui_locale'])
      .where('task.tenant_id', '=', input.tenantId).where('task.id', '=', input.taskId).executeTakeFirst()
    if (!task) return
    const said = await db.selectFrom('task_comment').select('id')
      .where('tenant_id', '=', input.tenantId).where('task_id', '=', input.taskId)
      .where('body', 'in', Object.values(RUNS_NOT_AVAILABLE_NOTE)).executeTakeFirst()
    if (said) return
    await leaveSystemComment({
      db, task: task as Parameters<typeof leaveSystemComment>[0]['task'],
      tenantId: input.tenantId, agentId: input.agentId,
      body: RUNS_NOT_AVAILABLE_NOTE[task.ui_locale?.startsWith('de') ? 'de' : 'en'],
    })
  } catch (error) {
    // The refusal stands without the note; a throw here would bring back the queue retries.
    console.warn('[agent-loop] Runs-not-available note failed', {
      task_id: input.taskId, message: error instanceof Error ? error.message : String(error),
    })
  }
}
