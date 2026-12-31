'use client'

import { createContext, useContext, useState, useLayoutEffect, useCallback, useRef, ReactNode } from 'react'
import type { Hat, HatContextType } from '@/types/hats'
import { AuthContext } from './supabase/auth-context'
import { clearHatBootstrap, readHatBootstrap, writeHatBootstrap } from './hat-bootstrap'

const ACTIVE_HAT_KEY = 'sara_active_hat_id'

export function getSavedHatId(): string | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage.getItem(ACTIVE_HAT_KEY)
  } catch {
    return null
  }
}

const HatContext = createContext<HatContextType | null>(null)

interface HatProviderProps {
  children: ReactNode
  initialHats?: Hat[]
}

export function HatProvider({ children, initialHats = [] }: HatProviderProps) {
  const auth = useContext(AuthContext)
  const hasAuthContext = Boolean(auth)
  const userId = auth?.user?.id ?? null
  const [hats, setHatsState] = useState<Hat[]>(initialHats)
  const [activeHat, setActiveHatState] = useState<Hat | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [bootstrapUserId, setBootstrapUserId] = useState<string | null>(null)
  const initialHatsRef = useRef(initialHats)
  const hatsRef = useRef(initialHats)
  const previousUserId = useRef(userId)

  const setHats = useCallback((next: Hat[]) => {
    hatsRef.current = next
    setHatsState(next)
    setBootstrapUserId(null)
    setIsLoading(false)
  }, [])

  const setActiveHat = useCallback((hat: Hat | null) => {
    setActiveHatState(hat)
    try {
      if (hat) {
        localStorage.setItem(ACTIVE_HAT_KEY, hat.id)
        // Only an API-confirmed current row can renew the bootstrap snapshot.
        const confirmed = hatsRef.current.find((row) => row.id === hat.id && row.tenant_id === hat.tenant_id)
        if (userId && confirmed) writeHatBootstrap(userId, confirmed)
      } else {
        localStorage.removeItem(ACTIVE_HAT_KEY)
        if (userId) clearHatBootstrap(userId)
      }
    } catch {
      // A blocked private preference store must not prevent choosing an authorized role.
    }
  }, [userId])

  useLayoutEffect(() => {
    if (auth?.loading) return
    if (previousUserId.current && previousUserId.current !== userId) {
      clearHatBootstrap(previousUserId.current)
      try { localStorage.removeItem(ACTIVE_HAT_KEY) } catch {}
      hatsRef.current = []
      setHatsState([])
      setActiveHatState(null)
      setBootstrapUserId(null)
      setIsLoading(true)
    }
    previousUserId.current = userId
    if (hasAuthContext && !userId) {
      clearHatBootstrap()
      try { localStorage.removeItem(ACTIVE_HAT_KEY) } catch {}
      setHats([])
      setActiveHatState(null)
      return
    }
    if (userId) {
      const cached = readHatBootstrap(userId, getSavedHatId())
      if (cached) {
        // Last known selection, never an authorization grant or a complete role list.
        setActiveHatState(cached)
        setBootstrapUserId(userId)
      }
    }
    if (!hasAuthContext) setIsLoading(false)
    if (initialHatsRef.current.length > 0) {
      const selected = initialHatsRef.current.find((hat) => hat.id === getSavedHatId())
        ?? initialHatsRef.current.find((hat) => hat.is_default) ?? null
      setActiveHatState(selected)
      setIsLoading(false)
    }
  }, [userId, auth?.loading, hasAuthContext, setHats])

  const refetchHats = useCallback(async () => {
    try {
      const { getAuthHeaders } = await import('@/lib/auth-utils')
      const response = await fetch('/api/hats', { headers: await getAuthHeaders(), cache: 'no-store' })
      if (!response.ok) throw new Error('Failed to fetch hats')
      const fetched: Hat[] = await response.json()
      setHats(fetched)
      setActiveHat(fetched.find((hat) => hat.id === getSavedHatId())
        ?? fetched.find((hat) => hat.is_default) ?? null)
    } catch (error) {
      console.error('Error fetching hats:', error)
    }
  }, [setHats, setActiveHat])

  return <HatContext.Provider value={{ activeHat, setActiveHat, hats, setHats, refetchHats, isLoading, bootstrapUserId }}>
    {children}
  </HatContext.Provider>
}

export function useHats(): HatContextType {
  const context = useContext(HatContext)
  if (!context) throw new Error('useHats must be used within a HatProvider')
  return context
}
