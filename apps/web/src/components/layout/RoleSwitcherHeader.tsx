'use client'

import { useState, useEffect, useRef } from 'react'
import { Briefcase, ChevronsUpDown, Check } from 'lucide-react'
import { useHats } from '@/lib/hat-context'
import { useAuth } from '@/lib/supabase/auth-context'
import { cn } from '@/lib/utils'
import { hatColorKey } from '@/components/hats/hat-colors'
import hatColors from '@/components/hats/hat-colors.module.css'
import type { Hat } from '@/types/hats'

export function RoleSwitcherHeader({ isCollapsed }: { isCollapsed: boolean }) {
  const { activeHat, hats, setActiveHat, setHats, isLoading } = useHats()
  const { user } = useAuth()
  const [isOpen, setIsOpen] = useState(false)
  const [isFetching, setIsFetching] = useState(false)
  const [glowingHatId, setGlowingHatId] = useState<string | null>(null)
  const hatsFetchAttemptedRef = useRef(false)
  const glowTimerRef = useRef<number | null>(null)

  // Fetch hats on mount if not already loaded
  useEffect(() => {
    const fetchHats = async () => {
      if (!user || hats.length > 0 || isFetching || hatsFetchAttemptedRef.current) return // Already loaded/fetching/attempted

      hatsFetchAttemptedRef.current = true
      setIsFetching(true)
      try {
        const { getAuthHeaders } = await import('@/lib/auth-utils')
        const headers = await getAuthHeaders()

        const hatsResponse = await fetch('/api/hats', {
          headers,
          cache: 'no-store',
        })
        const hatsData = hatsResponse.ok ? ((await hatsResponse.json()) as Hat[]) : null

        if (!hatsData) {
          console.warn('Failed to fetch hats')
          return
        }

        setHats(hatsData)
      } catch (error) {
        console.warn('Error fetching hats:', error)
      } finally {
        setIsFetching(false)
      }
    }

    void fetchHats()
  }, [hats.length, isFetching, setHats, user])

  const handleSelectHat = (hat: (typeof hats)[number] | null) => {
    setActiveHat(hat)
    setIsOpen(false)
  }

  useEffect(() => {
    if (glowTimerRef.current !== null) {
      window.clearTimeout(glowTimerRef.current)
      glowTimerRef.current = null
    }

    if (!isOpen || !activeHat) {
      setGlowingHatId(null)
      return undefined
    }

    glowTimerRef.current = window.setTimeout(() => {
      setGlowingHatId(activeHat.id)
    }, 500)

    return () => {
      if (glowTimerRef.current !== null) {
        window.clearTimeout(glowTimerRef.current)
        glowTimerRef.current = null
      }
    }
  }, [activeHat, isOpen])

  return (
    <div className={cn('relative', isCollapsed ? '' : 'w-full')}>
      {/* Role Switcher Button */}
      <button
        onClick={() => setIsOpen(!isOpen)}
        className={cn(
          'flex items-center rounded-lg border border-[hsl(var(--sara-color-border-default))] bg-[hsl(var(--sara-color-bg-surface))] transition-all duration-200 hover:border-[hsl(var(--sara-color-border-strong))] group',
          isCollapsed
            ? 'justify-center w-11 h-11 p-0 shadow-sm min-h-[44px] min-w-[44px]'
            : 'justify-between w-full p-2 shadow-sm min-h-[44px]',
          isOpen &&
            'border-[hsl(var(--sara-color-border-focus))] ring-2 ring-[hsl(var(--sara-color-border-focus)/0.24)]'
        )}
        title={isCollapsed ? activeHat?.name || 'All Hats' : undefined}
      >
        <div className="flex items-center gap-3 overflow-hidden">
          {/* Icon */}
          <div className="flex-shrink-0 flex items-center justify-center">
            {activeHat ? (
              <div
                className={cn('w-3 h-3 rounded-full', hatColors.color, hatColors.fill)}
                data-hat-color={hatColorKey(activeHat.color)}
              />
            ) : (
              <Briefcase
                size={18}
                className="text-[hsl(var(--sara-color-text-secondary))]"
                strokeWidth={2}
              />
            )}
          </div>

          {/* Label - Only visible if expanded */}
          <span
            className={cn(
              'text-sm font-semibold text-[hsl(var(--sara-color-text-primary))] whitespace-nowrap truncate transition-all duration-300',
              isCollapsed ? 'w-0 opacity-0 hidden' : 'w-auto opacity-100 block'
            )}
          >
            {activeHat?.name || 'All Hats'}
          </span>
        </div>

        {/* Chevron - Only visible if expanded AND not loading */}
        {!isCollapsed && !isLoading && !isFetching && (
          <ChevronsUpDown
            size={14}
            className="text-[hsl(var(--sara-color-text-muted))] flex-shrink-0 ml-2"
          />
        )}
      </button>

      {/* Dropdown Menu */}
      {isOpen && (
        <>
          {/* Backdrop to close */}
          <div className="fixed inset-0 z-40 cursor-default" onClick={() => setIsOpen(false)} />

          {/* Menu Container */}
          <div
            className={cn(
              'absolute z-50 rounded-xl border border-[hsl(var(--sara-color-border-default))] bg-[hsl(var(--sara-color-bg-surface-raised))] py-1 text-[hsl(var(--sara-color-text-primary))] shadow-2xl shadow-[hsl(var(--sara-color-text-primary)/0.18)] animate-fade-in',
              isCollapsed
                ? 'left-16 top-4 w-60 origin-top-left'
                : 'left-0 top-14 right-0 w-auto origin-top'
            )}
          >
            {/* All Hats Option */}
            <button
              onClick={() => handleSelectHat(null)}
              className="w-full text-left px-3 py-3 min-h-[44px] flex items-center justify-between hover:bg-[hsl(var(--sara-color-bg-hover))] group transition-colors"
            >
              <div className="flex items-center gap-3">
                <div className="w-5 flex justify-center flex-shrink-0">
                  <Briefcase size={16} className="text-[hsl(var(--sara-color-text-secondary))]" />
                </div>
                <span
                  className={cn(
                    'text-sm font-medium',
                    !activeHat
                      ? 'text-[hsl(var(--sara-color-text-primary))]'
                      : 'text-[hsl(var(--sara-color-text-secondary))]'
                  )}
                >
                  All Hats
                </span>
              </div>
              {!activeHat && (
                <Check size={14} className="text-[hsl(var(--sara-color-agent-accent))]" />
              )}
            </button>

            {/* Specific Roles */}
            {hats.map((hat) => (
              <button
                key={hat.id}
                onClick={() => handleSelectHat(hat)}
                className={cn(
                  'w-full text-left px-3 py-3 min-h-[44px] flex items-center justify-between hover:bg-[hsl(var(--sara-color-bg-hover))] group transition-all duration-300',
                  glowingHatId === hat.id &&
                    'bg-[hsl(var(--sara-color-bg-accent-subtle))] shadow-[inset_0_0_0_1px_hsl(var(--sara-color-border-focus)/0.35),0_0_18px_hsl(var(--sara-color-border-focus)/0.22)]'
                )}
              >
                <div className="flex items-center gap-3">
                  <div className="w-5 flex justify-center flex-shrink-0">
                    <div
                      className={cn(
                        'w-2.5 h-2.5 rounded-full transition-all duration-300',
                        hatColors.color,
                        hatColors.fill,
                        glowingHatId === hat.id &&
                          'shadow-[0_0_10px_hsl(var(--sara-color-border-focus)/0.5)] ring-2 ring-[hsl(var(--sara-color-border-focus)/0.5)]'
                      )}
                      data-hat-color={hatColorKey(hat.color)}
                    />
                  </div>
                  <span
                    className={cn(
                      'text-sm font-medium transition-colors duration-300',
                      activeHat?.id === hat.id
                        ? 'text-[hsl(var(--sara-color-text-primary))]'
                        : 'text-[hsl(var(--sara-color-text-secondary))]'
                    )}
                  >
                    {hat.name}
                  </span>
                </div>
                {activeHat?.id === hat.id && (
                  <Check
                    size={14}
                    className={cn(
                      'text-[hsl(var(--sara-color-agent-accent))] transition-all duration-300',
                      glowingHatId === hat.id &&
                        'drop-shadow-[0_0_6px_hsl(var(--sara-color-border-focus)/0.65)]'
                    )}
                  />
                )}
              </button>
            ))}

            <div className="h-px bg-[hsl(var(--sara-color-border-quiet))] my-1" />

            <a
              href="/hats"
              className="w-full text-left px-3 py-3 min-h-[44px] text-sm text-[hsl(var(--sara-color-text-secondary))] visited:text-[hsl(var(--sara-color-text-secondary))] hover:bg-[hsl(var(--sara-color-bg-hover))] hover:text-[hsl(var(--sara-color-text-primary))] pl-11 transition-colors block"
            >
              Manage Hats...
            </a>
          </div>
        </>
      )}
    </div>
  )
}
