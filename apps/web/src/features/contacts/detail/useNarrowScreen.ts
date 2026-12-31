'use client'

import { useEffect, useState } from 'react'

/** True on a phone-width screen; false while rendering on the server and before the first effect. */
export function useNarrowScreen(): boolean {
  const [narrow, setNarrow] = useState(false)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const media = window.matchMedia('(width < 48rem)')
    const update = () => setNarrow(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  return narrow
}
