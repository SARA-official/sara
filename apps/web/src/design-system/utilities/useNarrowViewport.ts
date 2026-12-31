'use client'

import * as React from 'react'

const NARROW_QUERY = '(width < 768px)'

function subscribe(notify: () => void) {
  const query = window.matchMedia?.(NARROW_QUERY)
  query?.addEventListener?.('change', notify)
  return () => query?.removeEventListener?.('change', notify)
}

/** Match the server during hydration, but do not mount a desktop dialog first on a client-side open. */
export function useNarrowViewport(): boolean {
  return React.useSyncExternalStore(subscribe, () => window.matchMedia?.(NARROW_QUERY)?.matches ?? false, () => false)
}
