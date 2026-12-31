'use client'

import { useState } from 'react'

/** Shows a long, fully delivered list in pages, always saying how many remain. */
export function usePagedList<T>(items: readonly T[], pageSize = 50) {
  const [shown, setShown] = useState(pageSize)
  return {
    visible: items.slice(0, shown),
    left: Math.max(0, items.length - shown),
    next: Math.min(pageSize, Math.max(0, items.length - shown)),
    more: () => setShown((value) => value + pageSize),
  }
}
