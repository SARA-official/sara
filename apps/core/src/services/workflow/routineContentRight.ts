import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import { OperationError } from '../../utils/errors'

/** Only routines use a standing personal principal. Ordinary event and manual workflows stay shared. */
export function assertRoutineActor(
  automation: { signoff_user_id: string | null; created_by: string | null; updated_by?: string | null },
  userId: string,
  scheduled: boolean,
): void {
  if (!scheduled && !automation.signoff_user_id) return
  if (automation.created_by?.toLowerCase() !== userId.toLowerCase()) {
    throw new OperationError('Automation not found', 'NOT_FOUND', 404)
  }
}

/** The active workspace supplies the role. A stop never grants edit, launch or read access. */
export function canDisableOtherRoutine(
  tenantId: string,
  automation: { signoff_user_id: string | null; created_by: string | null },
  userId: string,
): boolean {
  const scope = getDatabaseTenantContext()
  return scope?.tenantId === tenantId && scope.userId === userId &&
    automation.created_by?.toLowerCase() !== userId.toLowerCase() &&
    (scope.tenantRole === 'admin' || automation.signoff_user_id?.toLowerCase() === userId.toLowerCase())
}

/**
 * The creator shares what the routine read and wrote with the signer. This grants no execution rights.
 * Without a signoff person it belongs to the member who made the workflow, but only when the run
 * also worked with his rights: a run uses those of the member who started it (`user_id`), and what
 * it found with somebody else's stays closed. Name, schedule, status and times stay visible.
 */
export function readsRunContent(
  automation: { signoff_user_id: string | null; created_by: string | null } | null | undefined,
  run: { user_id: string | null },
  viewerUserId: string | null | undefined
): boolean {
  if (!automation || !viewerUserId) return false
  const isViewer = (id: string | null) => id?.toLowerCase() === viewerUserId.toLowerCase()
  if (automation.signoff_user_id) return isViewer(automation.signoff_user_id)
  return isViewer(automation.created_by) && isViewer(run.user_id)
}

/** The fields of a run that carry content: what triggered it, with which input, and its error text. */
export function withoutRunContent<Run extends { inputs_snapshot: unknown; error: unknown }>(run: Run): Run {
  return { ...run, inputs_snapshot: null, error: null }
}
