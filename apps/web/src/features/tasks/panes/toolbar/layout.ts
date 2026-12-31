/**
 * The four layouts of the layout switch (spec 4.3). Board and List are the two URL views the
 * screen already has; Timeline and Calendar are layout state only, drawn by panes another slice
 * owns (`panes/timeline/TaskTimeline.tsx`, `panes/calendar/TaskCalendar.tsx`).
 */
import type { TasksView } from '../../model/url-state'

export const TASKS_LAYOUTS = ['board', 'list', 'timeline', 'calendar'] as const
export type TasksLayout = (typeof TASKS_LAYOUTS)[number]

/** The layouts that are not a URL view. */
export type TasksDateLayout = Extract<TasksLayout, 'timeline' | 'calendar'>

export function isDateLayout(layout: TasksLayout): layout is TasksDateLayout {
  return layout === 'timeline' || layout === 'calendar'
}

export function layoutOfView(view: TasksView): TasksLayout {
  return view === 'table' ? 'list' : 'board'
}

export function viewOfLayout(layout: Exclude<TasksLayout, TasksDateLayout>): TasksView {
  return layout === 'list' ? 'table' : 'board'
}
