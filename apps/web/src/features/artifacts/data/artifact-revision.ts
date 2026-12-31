'use client'

/**
 * Query binding for one artifact revision read (PPW-104).
 *
 * The endpoint `GET /api/artifacts/:ref` returns `{ receipt, source_json, instance.title }`.
 * The card reads it while collapsed to show the artifact title and passes the same read to the
 * opened viewer. No other endpoint or source store is involved.
 *
 * A revision's `source_json` is sealed and immutable, but its `receipt` is live render state, so
 * a non-terminal receipt is polled at the run-card's interval and a terminal one is cached.
 */

import { useContext, useSyncExternalStore } from 'react'
import { useQuery, type QueryClient, type QueryKey } from '@tanstack/react-query'

import { getApiBaseUrl } from '@/lib/api-config'
import { readRetryBudgetJustSpent } from '@/lib/api/read-retry'
import { getAuthenticatedSession, getAuthHeaders } from '@/lib/auth-utils'
import { ACTIVE_WORKSPACE_CHANGE_EVENT, getActiveWorkspaceId } from '@/lib/active-workspace'
import { AuthContext } from '@/lib/supabase/auth-context'

import {
  parseArtifactRevisionRead,
  type ArtifactReceipt,
  type ArtifactRevisionRead,
} from '../types'

/** The interval the run card already uses for live chat state; drift here would be drift there. */
export const ARTIFACT_POLL_INTERVAL_MS = 2_000

const TERMINAL_RECEIPT_STATES: Readonly<Partial<Record<ArtifactReceipt['state'], true>>> = {
  ready: true,
  failed: true,
  cancelled: true,
}

/** A terminal receipt needs no further reads; everything else keeps the card honest by polling. */
export function artifactReceiptIsTerminal(receipt: ArtifactReceipt | undefined): boolean {
  return (
    receipt !== undefined &&
    Object.prototype.hasOwnProperty.call(TERMINAL_RECEIPT_STATES, receipt.state)
  )
}

/** A non-terminal receipt keeps the viewer honest by polling; a terminal one reads once. */
export function artifactRevisionRefetchInterval(read: ArtifactRevisionRead | undefined) {
  return artifactReceiptIsTerminal(read?.receipt) ? false : ARTIFACT_POLL_INTERVAL_MS
}

/** A terminal read is sealed data except for the receipt, and the receipt no longer changes. */
export function artifactRevisionStaleTime(read: ArtifactRevisionRead | undefined): number {
  return artifactReceiptIsTerminal(read?.receipt) ? Infinity : 0
}

interface ArtifactReadScope {
  userId: string
  workspaceId: string | null
}

class ArtifactRevisionRequestError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
    this.name = 'ArtifactRevisionRequestError'
  }
}

function isReadRefused(error: unknown): boolean {
  return error instanceof ArtifactRevisionRequestError && [401, 403, 404].includes(error.status)
}

function subscribeWorkspace(onChange: () => void) {
  window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, onChange)
  window.addEventListener('storage', onChange)
  return () => {
    window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, onChange)
    window.removeEventListener('storage', onChange)
  }
}

export const artifactQueryKeys = {
  /** Immutable identity does not confer access: partition private reads by authenticated scope. */
  revision: (revisionRef: string, scope: ArtifactReadScope | null): QueryKey => [
    'artifacts',
    'revision',
    revisionRef,
    'user',
    scope?.userId ?? null,
    'workspace',
    scope?.workspaceId ?? 'session-default',
  ],
} as const

/** Replace even an initial pre-seal GET; invalidation alone can reuse that stale in-flight read. */
export async function refreshArtifactPreview(
  client: QueryClient,
  revisionRef: string,
  scope: ArtifactReadScope,
  isCurrentScope: () => boolean,
): Promise<void> {
  if (!isCurrentScope()) return
  const queryKey = artifactQueryKeys.revision(revisionRef, scope)
  await client.cancelQueries({ queryKey, exact: true })
  if (!isCurrentScope()) return
  await client.invalidateQueries({ queryKey, exact: true })
}

export async function getArtifactRevision(
  revisionRef: string,
  options: { signal?: AbortSignal; scope?: ArtifactReadScope } = {}
): Promise<ArtifactRevisionRead> {
  const { signal, scope } = options
  signal?.throwIfAborted()
  const session = scope ? await getAuthenticatedSession() : null
  if (scope && (!session || session.user.id !== scope.userId)) {
    throw new ArtifactRevisionRequestError('Artifact reader is no longer authenticated.', 401)
  }
  const headers = await getAuthHeaders(scope ? { session: async () => session } : undefined)
  signal?.throwIfAborted()
  if (
    scope &&
    (getActiveWorkspaceId(scope.userId) !== scope.workspaceId ||
      new Headers(headers).get('X-SARA-Tenant-ID') !== scope.workspaceId)
  ) {
    throw new DOMException('Artifact workspace changed.', 'AbortError')
  }
  const response = await fetch(
    `${getApiBaseUrl()}/api/artifacts/${encodeURIComponent(revisionRef)}`,
    { headers, signal, cache: 'no-store' }
  )
  if (!response.ok) {
    const error = await response.json().catch(() => ({ message: response.statusText }))
    throw new ArtifactRevisionRequestError(
      error?.error?.message || error.message || `API error: ${response.statusText}`,
      response.status
    )
  }
  const body = await response.json()
  signal?.throwIfAborted()
  return parseArtifactRevisionRead(body)
}

/** Uses the canonical auth/workspace scope; no read while the authenticated reader is unknown. */
export function useArtifactRevision(
  revisionRef: string | null,
  options: { staleTime?: number } = {}
) {
  const auth = useContext(AuthContext)
  const userId = auth && !auth.loading ? auth.user?.id : undefined
  const workspaceId = useSyncExternalStore(
    subscribeWorkspace,
    () => (userId ? getActiveWorkspaceId(userId) : null),
    () => null
  )
  const scope = userId ? { userId, workspaceId } : null
  const query = useQuery({
    queryKey: artifactQueryKeys.revision(revisionRef ?? '', scope),
    queryFn: ({ signal }) => {
      if (!scope || !revisionRef)
        throw new ArtifactRevisionRequestError('Artifact reader is unavailable.', 401)
      return getArtifactRevision(revisionRef, { signal, scope })
    },
    enabled: Boolean(revisionRef && scope),
    retry: (failureCount, error) =>
      !isReadRefused(error) &&
      error.name !== 'AbortError' &&
      failureCount < 1 &&
      !readRetryBudgetJustSpent(),
    refetchInterval: (query) =>
      isReadRefused(query.state.error) ? false : artifactRevisionRefetchInterval(query.state.data),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    staleTime: (query) =>
      query.state.status === 'error'
        ? 0
        : (options.staleTime ?? artifactRevisionStaleTime(query.state.data)),
  })
  // React Query retains the previous successful data after a refetch failure. Consumers must
  // not render that private title/source after the server has refused the current read.
  return { ...query, data: scope && revisionRef && !query.isError ? query.data : undefined }
}
