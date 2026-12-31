/**
 * The native HTML5 drag payload, in one place.
 *
 * Two things travel with a dragged card and they are not the same thing:
 *
 * - **The platform payload.** `dataTransfer` carries the task id under a SARA-specific MIME type so
 *   a drop that lands somewhere else in the document cannot be mistaken for a task move, and so a
 *   drop that lands here from another surface cannot be read as one either. `text/plain` is set as
 *   well, because a drag with no plain-text flavour is a drag the OS refuses to start in some
 *   browsers — it is a courtesy, never the thing that is read back.
 * - **The React fallback.** jsdom implements no `DataTransfer`, and neither does Firefox during
 *   `dragover` (the payload is deliberately unreadable until `drop`). The board therefore also
 *   holds the dragged id in state. `readTaskDragData` is what the drop consults first; the state is
 *   what answers when the platform will not.
 *
 * None of this is the keyboard path. Drag is pointer-only by construction — that is exactly why
 * OD-2 requires the Move menu to exist beside it rather than after it.
 */

/** SARA's own flavour. A drop that does not carry it is not a task move. */
export const TASK_DRAG_MIME = 'application/x-sara-task-id'

/** The plain-text courtesy flavour. Written, never read back as the id. */
const TASK_DRAG_TEXT_MIME = 'text/plain'

/**
 * The slice of `DataTransfer` this module uses.
 *
 * Narrow on purpose: a test supplies an object with two methods, and a browser supplies the real
 * thing. Typing against the full DOM interface would force every test to build a `DataTransfer`
 * that jsdom does not have.
 */
export interface TaskDragTransfer {
  getData(format: string): string
  setData(format: string, data: string): void
  effectAllowed?: string
  dropEffect?: string
}

export function writeTaskDragData(
  transfer: TaskDragTransfer | null | undefined,
  taskId: string
): void {
  if (!transfer) return
  transfer.setData(TASK_DRAG_MIME, taskId)
  transfer.setData(TASK_DRAG_TEXT_MIME, taskId)
  transfer.effectAllowed = 'move'
}

/** The dragged task id, or null when this drag is not one of ours. */
export function readTaskDragData(transfer: TaskDragTransfer | null | undefined): string | null {
  if (!transfer) return null
  const taskId = transfer.getData(TASK_DRAG_MIME)
  return taskId ? taskId : null
}

/** Marks a dragover as a move so the pointer stops showing the "no drop" cursor. */
export function markMoveDropEffect(transfer: TaskDragTransfer | null | undefined): void {
  if (!transfer) return
  transfer.dropEffect = 'move'
}
