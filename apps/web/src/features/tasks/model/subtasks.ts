/**
 * One task's steps, as the drawer is allowed to see them.
 *
 * The transport's `TaskSubtask` carries eighteen fields. Three of them are a step: an identity, a
 * sentence, and whether it is done. The rest — an execution status, a blocked reason, an assignee,
 * two lifecycle timestamps and the pause/stop lifecycle field the feature guard names — describe
 * machinery the canon's Steps section does not draw, and a component that could reach them would
 * eventually draw one of them.
 *
 * So this is a narrowing, not a rename. It is the same job `model/read-model.ts` does for the list:
 * the wide server shape stops here, and what leaves is exactly what the section renders.
 *
 * **Nothing here counts.** `X of Y done` above the section is `task.progress`, which the backend
 * projects; deriving it from this array instead would make the drawer disagree with the card that
 * opened it the moment a step is added on another device (§25, backend-owned).
 */

import type { TaskSubtask } from '@/lib/api/tasks'

/** A step as the section draws it. */
export interface TaskStepView {
  id: string
  title: string
  done: boolean
}

/**
 * The server's order, made explicit.
 *
 * `sort_order` is the field the backend ranks by, and reading it here rather than trusting array
 * order means a response that arrives unsorted still renders in the order the workspace agreed on.
 * Ties keep their arrival order, so two steps created in the same second do not swap on every
 * render.
 */
export function toTaskStepViews(subtasks: readonly TaskSubtask[]): TaskStepView[] {
  return subtasks
    .map((subtask, index) => ({ index, subtask }))
    .sort((left, right) => {
      const byOrder = left.subtask.sort_order - right.subtask.sort_order
      return byOrder === 0 ? left.index - right.index : byOrder
    })
    .map(({ subtask }) => toTaskStepView(subtask))
}

export function toTaskStepView(subtask: TaskSubtask): TaskStepView {
  return {
    id: subtask.id,
    title: subtask.title,
    done: subtask.completed,
  }
}
