'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useAuth } from '@/lib/supabase/auth-context'
import { Avatar } from '@/components/ui/avatar'
import { Skeleton } from '@/components/ui/skeleton'
import { getApiBaseUrl, rewriteStorageUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'

interface IdentityBarProps {
  className?: string
}

/**
 * Global mobile identity bar - sticky top bar showing user info
 * Routes: /home, /inbox
 * Tap anywhere → /profile
 */
export function IdentityBar({ className }: IdentityBarProps) {
  const router = useRouter()
  const { user, loading } = useAuth()
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null)

  useEffect(() => {
    let isMounted = true
    const metadataAvatar =
      typeof user?.user_metadata?.avatar_url === 'string' ? user.user_metadata.avatar_url : null
    setAvatarUrl(metadataAvatar)

    if (!user) {
      return () => {
        isMounted = false
      }
    }

    const fetchProfileAvatar = async () => {
      try {
        const response = await fetch(`${getApiBaseUrl()}/api/user/profile`, {
          headers: await getAuthHeaders(),
          cache: 'no-store',
        })

        if (!response.ok) {
          return
        }

        const payload = await response.json()
        const profileAvatar =
          typeof payload?.data?.avatar_url === 'string' ? payload.data.avatar_url : null

        if (isMounted) {
          setAvatarUrl(profileAvatar || metadataAvatar)
        }
      } catch {
        if (isMounted) {
          setAvatarUrl(metadataAvatar)
        }
      }
    }

    void fetchProfileAvatar()

    return () => {
      isMounted = false
    }
  }, [user])

  const handleClick = () => {
    router.push('/settings/profile')
  }

  if (loading) {
    return (
      <div className="md:hidden sticky top-0 z-30 h-12 bg-white dark:bg-gray-950 border-b border-gray-200 dark:border-gray-800 px-4 flex items-center gap-3">
        <Skeleton className="h-8 w-8 rounded-full" />
        <div className="flex-1 min-w-0">
          <Skeleton className="h-4 w-24 mb-1" />
          <Skeleton className="h-3 w-16" />
        </div>
      </div>
    )
  }

  return (
    <button
      onClick={handleClick}
      className={`md:hidden sticky top-0 z-30 w-full h-12 bg-white dark:bg-gray-950 border-b border-gray-200 dark:border-gray-800 px-4 flex items-center gap-3 text-left transition-colors active:bg-gray-50 dark:active:bg-gray-900 ${className || ''}`}
      type="button"
    >
      {/* Avatar */}
      <Avatar className="h-8 w-8 flex-shrink-0">
        {avatarUrl ? (
          <img
            src={rewriteStorageUrl(avatarUrl) || avatarUrl}
            alt={user?.user_metadata?.display_name || user?.email || 'User'}
            className="h-full w-full rounded-full object-cover"
          />
        ) : (
          <div className="h-full w-full rounded-full bg-gradient-to-br from-indigo-500 to-purple-600 flex items-center justify-center text-white text-sm font-medium">
            {(user?.user_metadata?.display_name || user?.email || 'U')?.[0]?.toUpperCase()}
          </div>
        )}
      </Avatar>

      {/* Display Name + Role */}
      <div className="flex-1 min-w-0">
        <div className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">
          {user?.user_metadata?.display_name || user?.email || 'User'}
        </div>
        <div className="text-xs text-gray-500 dark:text-gray-400 truncate">
          {user?.user_metadata?.active_role || 'Team Member'}
        </div>
      </div>
    </button>
  )
}
