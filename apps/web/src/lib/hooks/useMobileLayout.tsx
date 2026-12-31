'use client'

import { createContext, useContext, useEffect, useMemo, useState, ReactNode } from 'react'
import { useKeyboardOpen } from '@/lib/hooks/useKeyboardOpen'

type MobileLayoutContextType = {
  keyboardOpen: boolean
  visualViewport: { height: number; offsetTop: number } | null
}

const MobileLayoutContext = createContext<MobileLayoutContextType | null>(null)

export function useMobileLayout() {
  const context = useContext(MobileLayoutContext)
  if (!context) {
    throw new Error('useMobileLayout must be used within MobileLayoutProvider')
  }
  return context
}

interface MobileLayoutProviderProps {
  children: ReactNode
}

export function MobileLayoutProvider({ children }: MobileLayoutProviderProps) {
  const keyboardOpen = useKeyboardOpen({ thresholdPx: 150, focusedThresholdPx: 50 })

  const [visualViewport, setVisualViewport] =
    useState<MobileLayoutContextType['visualViewport']>(null)
  useEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) return
    const measure = () =>
      setVisualViewport((current) =>
        current?.height === viewport.height && current.offsetTop === viewport.offsetTop
          ? current
          : { height: viewport.height, offsetTop: viewport.offsetTop }
      )
    measure()
    viewport.addEventListener('resize', measure)
    viewport.addEventListener('scroll', measure)
    return () => {
      viewport.removeEventListener('resize', measure)
      viewport.removeEventListener('scroll', measure)
    }
  }, [])
  const value = useMemo(() => ({ keyboardOpen, visualViewport }), [keyboardOpen, visualViewport])
  return <MobileLayoutContext.Provider value={value}>{children}</MobileLayoutContext.Provider>
}
