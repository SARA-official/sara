import type { QueryCache, QueryClient } from '@tanstack/react-query'

interface CompanyWorkspaceTasksScope {
  userId: string
  tenantId: string
  workspaceId: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function isCompanyWorkspaceTasksCacheKey(queryKey: readonly unknown[]): boolean {
  return (
    queryKey[0] === 'tasks' &&
    queryKey[1] === 'list' &&
    queryKey[2] === 'company-workspace-complete' &&
    isRecord(queryKey[3])
  )
}

export function isCompanyWorkspaceTasksCacheKeyForScope(
  queryKey: readonly unknown[],
  scope: CompanyWorkspaceTasksScope
): boolean {
  if (!isCompanyWorkspaceTasksCacheKey(queryKey)) return false
  const keyScope = queryKey[3] as Record<string, unknown>
  return (
    keyScope.userId === scope.userId &&
    keyScope.tenantId === scope.tenantId &&
    keyScope.workspaceId === scope.workspaceId
  )
}

export function isCompaniesCacheKey(queryKey: readonly unknown[]): boolean {
  return queryKey[0] === 'companies-list' || queryKey[0] === 'companies-list-mail' || isCompanyWorkspaceTasksCacheKey(queryKey)
}

/** Drop every kept company list or complete workspace task read when authority changes. */
export function dropCompaniesCaches(client: QueryClient): void {
  client.removeQueries({ predicate: (query) => isCompaniesCacheKey(query.queryKey) })
}

const detailFamilies = [
  'company-labels',
  'company-master-plan',
  'company-acceptance',
  'company-setup',
  'company-setup-suggestions',
] as const

export type CompanyDetailQueryFamily = (typeof detailFamilies)[number]

function companyDetailScope(queryKey: readonly unknown[]): CompanyWorkspaceTasksScope | null {
  const [family, userId, tenantId, workspaceId] = queryKey
  if (
    !detailFamilies.some((candidate) => candidate === family) ||
    typeof userId !== 'string' ||
    typeof tenantId !== 'string' ||
    typeof workspaceId !== 'string'
  ) return null
  return { userId, tenantId, workspaceId }
}

export function isCompanyReadDenied(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status
  return status === 401 || status === 403
}

export function discardCompanyDetailReads(
  cache: QueryCache,
  scope: CompanyWorkspaceTasksScope,
  error: unknown
) {
  for (const query of cache.findAll({
    predicate: ({ queryKey }) => {
      const current = companyDetailScope(queryKey)
      return current?.userId === scope.userId &&
        current.tenantId === scope.tenantId &&
        current.workspaceId === scope.workspaceId
    },
  })) {
    if (query.getObserversCount() === 0) {
      cache.remove(query)
      continue
    }
    // Clear the observed result as well as the cache so a mounted panel cannot keep painting
    // revoked data. The empty query retains the error and can be retried by the existing controls.
    void query.cancel({ silent: true })
    query.setState({
      data: undefined,
      dataUpdatedAt: 0,
      error: error instanceof Error ? error : new Error('Company detail access changed'),
      errorUpdatedAt: Date.now(),
      fetchStatus: 'idle',
      status: 'error',
    })
  }
}

export function discardDeniedCompanyDetailRead(cache: QueryCache, queryKey: readonly unknown[], error: unknown) {
  const scope = companyDetailScope(queryKey)
  if (scope && isCompanyReadDenied(error)) discardCompanyDetailReads(cache, scope, error)
}
