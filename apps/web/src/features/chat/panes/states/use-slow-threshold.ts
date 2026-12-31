'use client'

/**
 * The 8-second threshold behind `ChatStateNotice`'s `isSlow`.
 *
 * The component takes `isSlow` as a prop rather than owning a timer, so the same threshold can be
 * driven by a stream, a query or a test clock. This hook is the default driver: one interval per
 * open wait, cleared the moment the wait ends, so nothing keeps ticking behind a finished screen.
 */

import { useEffect, useState } from 'react'

/** "Slower than it should be" starts here. States §slow. */
export const CHAT_SLOW_THRESHOLD_MS = 8_000

export function useSlowThreshold(
  isWaiting: boolean,
  thresholdMs: number = CHAT_SLOW_THRESHOLD_MS
): boolean {
  const [isSlow, setIsSlow] = useState(false)

  useEffect(() => {
    if (!isWaiting) {
      setIsSlow(false)
      return
    }

    setIsSlow(false)
    const handle = window.setTimeout(() => setIsSlow(true), thresholdMs)
    return () => window.clearTimeout(handle)
  }, [isWaiting, thresholdMs])

  return isSlow
}
