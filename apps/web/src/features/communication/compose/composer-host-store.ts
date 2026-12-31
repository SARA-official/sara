import { useSyncExternalStore } from 'react'

import type { ComposerRequest } from './composer-request'

/**
 * Module level store of the one app-wide composer (ComposerHost renders it). One request at a
 * time: opening while one is open replaces it, and a changed `id` resets the composer.
 */
/** Callbacks of whoever opened the composer (e.g. the contact page keeps its URL in step). */
export interface ComposerHandlers {
  onDraftChange?: (draftId: string | null) => void
  onSaved?: (draftId: string) => void
  /** Called when the user closes the drawer (not when `closeComposer()` is called by code). */
  onClose?: () => void
}

interface Session {
  request: ComposerRequest
  handlers: ComposerHandlers | null
}

let current: Session | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of [...listeners]) listener()
}

export function openComposer(request: ComposerRequest, handlers?: ComposerHandlers): void {
  current = { request, handlers: handlers ?? null }
  emit()
}

export function closeComposer(): void {
  if (current === null) return
  current = null
  emit()
}

export function getComposerRequest(): ComposerRequest | null {
  return current?.request ?? null
}

function getSession(): Session | null {
  return current
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useComposerRequest(): ComposerRequest | null {
  return useSyncExternalStore(subscribe, getComposerRequest, () => null)
}

/** The open request together with its callbacks; what ComposerHost renders. */
export function useComposerSession(): Session | null {
  return useSyncExternalStore(subscribe, getSession, () => null)
}
