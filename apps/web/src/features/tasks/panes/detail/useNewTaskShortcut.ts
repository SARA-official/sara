'use client'

/**
 * The C key opens the Add task drawer (spec section 9). The lane mounts it once:
 *   useNewTaskShortcut(() => setNewTaskOpen(true), !newTaskOpen && taskId === null)
 *
 * It stays out of the way of typing: modifier chords, text fields, editors and any open dialog
 * or drawer already holding the keyboard are ignored.
 */

import { useEffect } from 'react'

const NEW_TASK_KEY = 'c'

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"], [role="combobox"]') !== null
}

export function useNewTaskShortcut(onOpen: () => void, enabled = true): void {
  useEffect(() => {
    if (!enabled) return
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (event.key.toLowerCase() !== NEW_TASK_KEY) return
      if (isTypingTarget(event.target)) return
      if (document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]')) return
      event.preventDefault()
      onOpen()
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [enabled, onOpen])
}
