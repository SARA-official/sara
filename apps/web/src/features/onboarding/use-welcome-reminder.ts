'use client'

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { getActiveWorkspaceId } from '@/lib/active-workspace'
import { useAuth } from '@/lib/supabase/auth-context'
import { dismissWelcomeReminder, readWelcomeAccess, type WelcomeAccess } from './entry-routing'
import { readWelcomeConnections } from './welcome-connections'
import { welcomeReminder } from './welcome-flow'

function useWelcomeKey() {
  const { user } = useAuth()
  const userId = user?.id ?? null
  return { enabled: Boolean(userId), key: ['welcome', userId, userId ? getActiveWorkspaceId(userId) : null] as const }
}

/** Accounts from before the setup existed have none: `eligible` is false and nothing is shown. */
export function useWelcomeAccess() {
  const { enabled, key } = useWelcomeKey()
  return useQuery({ queryKey: key, queryFn: ({ signal }) => readWelcomeAccess(signal), enabled, retry: false })
}

export function useWelcomeReminder() {
  const queryClient = useQueryClient()
  const { key } = useWelcomeKey()
  const { data: access } = useWelcomeAccess()
  const asksForMailbox = Boolean(access?.eligible && !access.reminder_dismissed && access.open_steps?.includes('connections'))
  const connections = useQuery({
    queryKey: [...key, 'connections'], queryFn: ({ signal }) => readWelcomeConnections(signal), enabled: asksForMailbox, retry: false,
  })
  // The wording depends on the mailbox, so the card waits for that answer.
  const reminder = !access || asksForMailbox && connections.isPending ? null : welcomeReminder(access, connections.data)
  return {
    reminder,
    access,
    /** The reminder's answer is final: `null` then means there is none. */
    settled: Boolean(access) && !(asksForMailbox && connections.isPending),
    flow: access?.flow ?? 'saas',
    async dismiss() {
      await dismissWelcomeReminder()
      queryClient.setQueryData<WelcomeAccess>(key, current => current && { ...current, reminder_dismissed: true })
    },
  }
}
