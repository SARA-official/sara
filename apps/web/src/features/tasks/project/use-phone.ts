'use client'

import { useContext, useSyncExternalStore } from 'react'

import { FirstPaintContext } from './first-paint'

const QUERY = '(width < 768px)'
function subscribe(update: () => void) {
  const media = window.matchMedia(QUERY)
  media.addEventListener('change', update)
  return () => media.removeEventListener('change', update)
}

/** Below 768 px the live phone patterns take over (footer, drawers, sheets). */
export function usePhone() {
  const first = useContext(FirstPaintContext)
  return useSyncExternalStore(subscribe, () => window.matchMedia(QUERY).matches, () => first?.phone ?? false)
}

/** The size of an action: 44 px high under a thumb, the dense one under a pointer. */
export const useActionSize = () => (usePhone() ? 'md' : 'sm')
