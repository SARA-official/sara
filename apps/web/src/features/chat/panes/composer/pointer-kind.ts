'use client'

/**
 * Which pointer the composer is being driven with, as a subscription rather than a one-off read.
 *
 * The composer's key grammar forks on it (`composer-keys.ts`): under a coarse pointer ⏎ opens a
 * line and only the send button submits. That is a capability question — is there a finger or a
 * mouse on this screen — so it is asked of `(pointer: coarse)`, the same media feature the
 * stylesheet already keys the 16px field type and the hidden ⌘J segment on. It is deliberately not
 * asked of the viewport width: a narrow desktop window still has a keyboard, and a large tablet
 * still has none.
 *
 * `useSyncExternalStore` over the `MediaQueryList` rather than a `useState` read in an effect, so
 * a device whose answer changes under the reader — a rotation, a detached keyboard, a mouse
 * arriving on a tablet, a responsive-mode toggle in devtools — re-renders the composer instead of
 * leaving it wedged on whatever the first paint measured. The subscription is the same shape
 * `SplitLayout` uses for its viewport query.
 *
 * Three ways this has to answer without measuring, and all three answer `fine`:
 *
 *   - the server render, via the third snapshot argument, so hydration starts from the grammar the
 *     markup was written for and React swaps in the measured answer on the client;
 *   - a browser or a test environment with no `matchMedia` at all (jsdom does not have to provide
 *     one), via the guard in the snapshot;
 *   - anything else that throws while reading it.
 *
 * `fine` rather than `coarse`, because none of those three is a touch device that got misread —
 * they are all *unmeasured*. Every browser that can put a finger on this composer ships
 * `matchMedia`, so the fallback is only ever the server (corrected on the first client render) or
 * a test environment. Answering `fine` there leaves the desk grammar exactly as it was, which is
 * the whole scope of this change: touch moves, nothing else does.
 */

import { useSyncExternalStore } from 'react'

import type { ComposerPointerKind } from './composer-keys'

export const COARSE_POINTER_QUERY = '(pointer: coarse)'

/** The `MediaQueryList`, or nothing where the environment cannot answer. */
function coarsePointerQuery(): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null
  try {
    return window.matchMedia(COARSE_POINTER_QUERY)
  } catch {
    return null
  }
}

function subscribeToPointerKind(onStoreChange: () => void): () => void {
  const query = coarsePointerQuery()
  if (!query) return () => undefined

  query.addEventListener('change', onStoreChange)
  return () => query.removeEventListener('change', onStoreChange)
}

/**
 * Read live on every render rather than cached. `matchMedia` returns the same list object for the
 * same query string, so this is a property read, and `useSyncExternalStore` needs it to be current
 * at the moment it compares — a cached value is how a store starts lying after a change it missed.
 */
function getPointerKindSnapshot(): ComposerPointerKind {
  return coarsePointerQuery()?.matches ? 'coarse' : 'fine'
}

/** The server has no pointer to measure. The client corrects it on the very first render. */
function getServerPointerKindSnapshot(): ComposerPointerKind {
  return 'fine'
}

export function usePointerKind(): ComposerPointerKind {
  return useSyncExternalStore(
    subscribeToPointerKind,
    getPointerKindSnapshot,
    getServerPointerKindSnapshot
  )
}
