'use client';

import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createContext, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ACTIVE_WORKSPACE_CHANGE_EVENT, getActiveWorkspaceId, isWorkspaceNamedByCore } from '@/lib/active-workspace';
import { discardDeniedCompanyDetailRead } from '@/lib/queries/companies/cache-scope';
import { defaultQueryRetry, installReadRetry } from '@/lib/api/read-retry';
import { AuthContext, getTenantId } from '@/lib/supabase/auth-context';
import { clearChatSnapshot, clearChatSnapshotOutsideScope } from '@/lib/chat-snapshot';
import { attachQueryPersistence, clearCompaniesListScrollOutsideScope, clearPersistedQueriesOutsideScope, restorePersistedQueries, type PersistedQueryScope } from '@/lib/persisted-query-cache';

// Reads that meet a restarting Core are asked again below every `fetch`; see read-retry.ts.
installReadRetry();

const PersistedQueryScopeContext = createContext<PersistedQueryScope | null>(null);

export function usePersistedQueryScope() {
  return useContext(PersistedQueryScopeContext);
}

function ScopedQueryProvider({ children, persistenceScope }: { children: React.ReactNode; persistenceScope: PersistedQueryScope | null }) {
  const [queryClient] = useState(() => {
    const queryCache: QueryCache = new QueryCache({
      onError: (error, query) => discardDeniedCompanyDetailRead(queryCache, query.queryKey, error),
    });
    return new QueryClient({
      queryCache,
      defaultOptions: {
        queries: {
          staleTime: 1000 * 60 * 5, // 5 minutes
          gcTime: 1000 * 60 * 30, // 30 minutes (formerly cacheTime)
          refetchOnWindowFocus: false,
          // Transient transport failures are waited out by the transport itself (about 90 s);
          // this keeps the single retry for everything else and never repeats a known 4xx.
          retry: defaultQueryRetry,
        },
      },
    });
  });

  const userId = persistenceScope?.userId;
  const tenantId = persistenceScope?.tenantId;
  const workspaceId = persistenceScope?.workspaceId;
  const activeWorkspaceId = persistenceScope?.activeWorkspaceId;
  useLayoutEffect(() => {
    if (!userId || !tenantId || !workspaceId) return;
    const scope = { userId, tenantId, workspaceId, activeWorkspaceId };
    const controller = new AbortController();
    const detach = attachQueryPersistence(queryClient, scope);
    void restorePersistedQueries(queryClient, scope, undefined, controller.signal);
    return () => { controller.abort(); detach(); };
  }, [queryClient, userId, tenantId, workspaceId, activeWorkspaceId]);

  return (
    <QueryClientProvider client={queryClient}>
      <PersistedQueryScopeContext.Provider value={persistenceScope}>
        {children}
      </PersistedQueryScopeContext.Provider>
    </QueryClientProvider>
  );
}

/** Auth/workspace changes replace private query state before the new scope can paint. */
export function QueryProvider({ children }: { children: React.ReactNode }) {
  const auth = useContext(AuthContext);
  const userId = auth?.user?.id ?? null;
  const workspace = useSyncExternalStore(
    (notify) => {
      const changed = (event?: Event) => {
        if (!(event as CustomEvent<{ named?: boolean }> | undefined)?.detail?.named) clearChatSnapshot();
        notify();
      };
      const storageChanged = (event: StorageEvent) => {
        if (event.storageArea === window.localStorage &&
          (event.key === null || event.key === `sara.active-workspace:${userId}`)) changed();
      };
      window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, changed);
      window.addEventListener('storage', storageChanged);
      return () => {
        window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, changed);
        window.removeEventListener('storage', storageChanged);
      };
    },
    () => { try { return userId ? getActiveWorkspaceId(userId) : null; } catch { return null; } },
    () => null,
  );
  let metadataTenant: string | null = null;
  try { metadataTenant = getTenantId(auth?.user ?? null); } catch {}
  const tenantId = workspace ?? (typeof metadataTenant === 'string' ? metadataTenant : null);
  const scope = JSON.stringify([userId, tenantId, metadataTenant]);
  // The key below remounts the whole app tree. The very first auth answer of a page load (still
  // loading, no user -> the stored session) is not a scope change: no private data was ever cached
  // for "nobody", and remounting there ran every page's mount effects twice (/emails fetched its
  // list, mailboxes and drafts twice, the first set wasted). A later sign-in/out or user/workspace
  // change still replaces the client.
  // Nor is the first workspace of the same user, when Core named it itself: every answer in the cache
  // was already for it, and remounting there emptied the chat's field while somebody typed. A workspace
  // that was chosen, or that replaces another one (also the one in the auth metadata), still does.
  // The key counts and never comes back: a kept key may not meet its own scope again after a sign-out.
  const keyState = useRef({ scope, key: 0, initialAuth: Boolean(auth?.loading) && userId === null, named: false });
  if (!auth?.loading && keyState.current.scope === scope) keyState.current.initialAuth = false;
  if (keyState.current.scope !== scope) {
    const { key, initialAuth, scope: before } = keyState.current;
    const named = Boolean(userId && workspace) && metadataTenant === null &&
      before === JSON.stringify([userId, null, null]) && isWorkspaceNamedByCore(userId!, workspace!);
    keyState.current = initialAuth || named
      ? { scope, key, initialAuth: false, named }
      : { scope, key: key + 1, initialAuth: Boolean(auth?.loading) && userId === null, named: false };
  }
  const { key, named } = keyState.current;
  useLayoutEffect(() => {
    // Readers of the workspace below used to learn of it from the remount; Core's cookie tells nobody.
    if (named) window.dispatchEvent(new CustomEvent(ACTIVE_WORKSPACE_CHANGE_EVENT, { detail: { userId, tenantId, named } }));
  }, [named, userId, tenantId]);
  const previousUserId = useRef(userId);
  useLayoutEffect(() => {
    if (auth?.loading) return; // Preserve this tab's warm snapshot until auth has actually settled.
    if (previousUserId.current && previousUserId.current !== userId) clearChatSnapshot();
    let liveTenantId = tenantId;
    try { if (userId) liveTenantId = getActiveWorkspaceId(userId) ?? tenantId; } catch {}
    if (userId) clearChatSnapshotOutsideScope({userId, tenantId: liveTenantId});
    else if (auth) clearChatSnapshot();
    if (auth) {
      const currentScope = userId && metadataTenant && liveTenantId
        ? { userId, tenantId: metadataTenant, workspaceId: liveTenantId }
        : null;
      clearCompaniesListScrollOutsideScope(currentScope);
      void clearPersistedQueriesOutsideScope(currentScope);
    }
    previousUserId.current = userId;
  }, [userId, tenantId, metadataTenant, scope, auth?.loading]);
  return <ScopedQueryProvider key={key} persistenceScope={!auth?.loading && userId && metadataTenant && tenantId
    ? { userId, tenantId: metadataTenant, workspaceId: tenantId, activeWorkspaceId: workspace } : null}>{children}</ScopedQueryProvider>;
}
