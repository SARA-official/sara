'use client'

import { useCallback, useEffect, useState } from 'react'

const STORAGE_KEY = 'sara.boards.testMode'

export interface BoardTestMode {
  /** Items flagged `isTest` are shown in their normal position. Off by default. */
  readonly showTestData: boolean
  readonly setShowTestData: (next: boolean) => void
}

/**
 * The board-wide Test mode switch, kept per browser. It is read after mount so the server render and
 * the first client render agree (off); storage that is unavailable leaves the switch working for
 * this visit only.
 */
export function useBoardTestMode(): BoardTestMode {
  const [showTestData, setState] = useState(false)

  useEffect(() => {
    try {
      if (window.localStorage.getItem(STORAGE_KEY) === 'true') setState(true)
    } catch {
      /* Storage is unavailable: stay off. */
    }
  }, [])

  const setShowTestData = useCallback((next: boolean) => {
    setState(next)
    try {
      window.localStorage.setItem(STORAGE_KEY, next ? 'true' : 'false')
    } catch {
      /* Storage is unavailable: the choice holds for this visit. */
    }
  }, [])

  return { showTestData, setShowTestData }
}
