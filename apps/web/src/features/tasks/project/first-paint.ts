'use client'

import { createContext, useCallback, useContext, useSyncExternalStore } from 'react'

/**
 * What the server drew the screen with. The browser's first render has to come to the same picture,
 * so until it has taken over, the clock and the width are these; from then on its own.
 */
export interface FirstPaint {
  at: number
  phone: boolean
}
export const FirstPaintContext = createContext<FirstPaint | null>(null)

const never = () => () => undefined
/** false only while the browser takes over what the server drew. */
export const useTakenOver = () => useSyncExternalStore(never, () => true, () => false)

export function useClock(): () => number {
  const first = useContext(FirstPaintContext)
  const own = useTakenOver()
  return useCallback(() => (own || !first ? Date.now() : first.at), [own, first])
}
