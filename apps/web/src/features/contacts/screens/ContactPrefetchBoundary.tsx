'use client'

import { useSyncExternalStore } from 'react'
import type { DehydratedState } from '@tanstack/react-query'
import type { ObjectWikiPage } from '@sara/contracts'
import { HydrationBoundary } from '@tanstack/react-query'
import {
  ACTIVE_WORKSPACE_CHANGE_EVENT,
  getActiveWorkspaceId,
} from '@/lib/active-workspace'
import { canHydrateContactPrefetch } from '@/lib/queries/contacts/read-keys'
import {
  ContactOverviewMessagesContext,
  type ContactOverviewMessagesRead,
} from '@/lib/queries/contacts'
import { useAuth } from '@/lib/supabase/auth-context'
import { AuthGuard } from '@/components/auth/AuthGuard'
import { ContactScreen } from './ContactScreen'

interface Props {
  id: string
  state: DehydratedState
  scope: { principalId: string; tenantId: string }
  dossier: ObjectWikiPage | null
  serverVerified: boolean
  overviewMessages?: ContactOverviewMessagesRead
}

function subscribeWorkspace(change: () => void) {
  window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, change)
  window.addEventListener('storage', change)
  return () => {
    window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, change)
    window.removeEventListener('storage', change)
  }
}

/** Hydrates a server read only for the browser identity and active workspace it was read under. */
export function ContactPrefetchBoundary({
  id,
  state,
  scope,
  dossier,
  serverVerified,
  overviewMessages,
}: Props) {
  const { user, session, loading } = useAuth()
  const earlyPrincipalId = serverVerified && loading ? scope.principalId : undefined
  const currentPrincipalId = user?.id ?? earlyPrincipalId
  const activeTenantId = useSyncExternalStore(
    subscribeWorkspace,
    () => (currentPrincipalId ? getActiveWorkspaceId(currentPrincipalId) : null),
    () => (earlyPrincipalId ? scope.tenantId : null)
  )
  // Read once during hydration as well: a stale cookie may never expose a seed for a different
  // workspace while React is still using the server snapshot from useSyncExternalStore.
  const browserTenantId =
    typeof window === 'undefined' || !currentPrincipalId
      ? null
      : getActiveWorkspaceId(currentPrincipalId)
  const matchesScope =
    canHydrateContactPrefetch(currentPrincipalId, activeTenantId, scope) &&
    (!browserTenantId || browserTenantId === scope.tenantId)
  const mayRenderEarly = serverVerified && loading && matchesScope
  const authenticatedMatch = Boolean(!loading && session && user && matchesScope)

  if (!mayRenderEarly && !authenticatedMatch) {
    return (
      <AuthGuard>
        <ContactScreen id={id} />
      </AuthGuard>
    )
  }
  return (
    <HydrationBoundary state={state}>
      <ContactOverviewMessagesContext.Provider value={overviewMessages ?? null}>
        <ContactScreen
          id={id}
          initialPrincipalId={scope.principalId}
          initialTenantId={scope.tenantId}
          initialDossierPage={dossier}
        />
      </ContactOverviewMessagesContext.Provider>
    </HydrationBoundary>
  )
}
