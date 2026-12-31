'use client'

/**
 * Which phone sheet of /tasks is open: the footer's "Ansicht" (layout switch and views) or "Filter".
 * The footer cell and the toolbar that renders the sheet are siblings in different subtrees, so the
 * one open sheet lives here, the way /emails keeps its phone sheets (`emails-phone-ui-store`).
 */

import { useSyncExternalStore } from 'react'

export type TasksPhoneSheet = 'view' | 'filter' | null

let current: TasksPhoneSheet = null
const listeners = new Set<() => void>()

export function setTasksPhoneSheet(next: TasksPhoneSheet): void {
  if (current === next) return
  current = next
  listeners.forEach((listener) => listener())
}

export function toggleTasksPhoneSheet(which: Exclude<TasksPhoneSheet, null>): void {
  setTasksPhoneSheet(current === which ? null : which)
}

export function useTasksPhoneSheet(): TasksPhoneSheet {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => current,
    () => null
  )
}
