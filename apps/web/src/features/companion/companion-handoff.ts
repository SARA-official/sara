import { useSyncExternalStore } from 'react'

/**
 * "Open in Chat" hands the companion's conversation over to the chat page. The panel must close
 * only once the chat has actually drawn that conversation, never before, so the click files a
 * request here and the chat page reports the thread it rendered. The shell closes the panel when
 * both name the same thread. There is no timer: a page that never loads simply leaves the panel open.
 */
let pendingThreadId: string | null = null
let renderedThreadId: string | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

export function requestHandoff(threadId: string): void {
  pendingThreadId = threadId
  emit()
}

export function cancelHandoff(): void {
  if (pendingThreadId === null) return
  pendingThreadId = null
  emit()
}

/** Called by the chat page after it has painted the thread's messages. */
export function reportThreadRendered(threadId: string): void {
  renderedThreadId = threadId
  emit()
}

export function clearThreadRendered(threadId: string): void {
  if (renderedThreadId !== threadId) return
  renderedThreadId = null
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function usePendingHandoffThreadId(): string | null {
  return useSyncExternalStore(subscribe, () => pendingThreadId, () => null)
}

export function useRenderedThreadId(): string | null {
  return useSyncExternalStore(subscribe, () => renderedThreadId, () => null)
}
