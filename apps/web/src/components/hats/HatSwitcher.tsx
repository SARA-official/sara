'use client'

import { useState, useEffect, useRef } from 'react'

import { useHats } from '@/lib/hat-context'
import { useAuth } from '@/lib/supabase/auth-context'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  SaraIcon,
} from '@/design-system'
import { HatSwatch } from './HatSwatch'
import type { Hat } from '@/types/hats'

export function HatSwitcher() {
  const { user } = useAuth()
  const { activeHat, setActiveHat, hats, setHats, isLoading } = useHats()
  const [isFetching, setIsFetching] = useState(false)
  const hatsFetchAttemptedRef = useRef(false)

  // Fetch hats on mount if not already loaded
  useEffect(() => {
    const fetchHats = async () => {
      if (!user || hats.length > 0 || isFetching || hatsFetchAttemptedRef.current) return

      hatsFetchAttemptedRef.current = true
      setIsFetching(true)
      try {
        const { getAuthHeaders } = await import('@/lib/auth-utils')
        const headers = await getAuthHeaders()

        const hatsResponse = await fetch('/api/hats', {
          headers,
          cache: 'no-store',
        })
        if (!hatsResponse.ok) {
          console.warn('Failed to fetch hats')
          return
        }
        const hatsData: Hat[] = await hatsResponse.json()
        setHats(hatsData)
      } catch (error) {
        console.warn('Error fetching hats:', error)
      } finally {
        setIsFetching(false)
      }
    }

    void fetchHats()
  }, [hats.length, isFetching, setHats, user])

  const handleSelectHat = (hat: Hat | null) => {
    setActiveHat(hat)
  }

  const isBusy = isLoading || isFetching

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="neutral"
          size="sm"
          loading={isBusy}
          leadingIcon={activeHat ? undefined : 'entity.work'}
          trailingIcon="action.sort"
        >
          {activeHat ? (
            <span className="inline-flex items-center gap-2">
              <HatSwatch color={activeHat.color} />
              {activeHat.name}
            </span>
          ) : (
            'All Hats'
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" width="2xs">
        <DropdownMenuLabel>Switch Hat</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem icon="entity.work" onClick={() => handleSelectHat(null)}>
          <span className="flex flex-1 items-center justify-between gap-2">
            All Hats
            {activeHat === null && <SaraIcon name="action.approve" size="sm" decorative />}
          </span>
        </DropdownMenuItem>
        {hats.map((hat) => (
          <DropdownMenuItem key={hat.id} onClick={() => handleSelectHat(hat)}>
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <HatSwatch color={hat.color} />
              <span className="flex-1 truncate">{hat.name}</span>
              {activeHat?.id === hat.id && <SaraIcon name="action.approve" size="sm" decorative />}
            </span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <a href="/hats">Manage Hats...</a>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
