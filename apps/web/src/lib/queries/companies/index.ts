'use client'

import { useContext, useEffect, useMemo, useState } from 'react'
import { queryOptions, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'

import {
  CompanyListReadError,
  getCompanyLabels,
  getCompanyListMail,
  getCompanyMasterPlan,
  type CompanyListMail,
  getCompanyListFacets,
  getCompanyListPage,
  type CompanyListProjection,
  type CompanyActivity,
} from '@/lib/api/companies'

import { getActiveWorkspaceId } from '@/lib/active-workspace'
import { createSessionMemo, getAuthHeaders } from '@/lib/auth-utils'
import { getCompanyAcceptance } from '@/lib/api/company-acceptance'
import { getAllCompanySetupSuggestions, getCompanySetup } from '@/lib/api/company-setup'
import { useContactsV2Labels } from '@/lib/queries/contacts'
import { AuthContext, getTenantId } from '@/lib/supabase/auth-context'

import {
  discardCompanyDetailReads,
  isCompaniesCacheKey,
  type CompanyDetailQueryFamily,
} from './cache-scope'

export interface CompaniesListIdentity {
  userId: string
  tenantId: string
  workspaceId: string
}

export function useCompaniesListIdentity(): CompaniesListIdentity | null {
  const user = useContext(AuthContext)?.user ?? null
  const userId = user?.id
  let tenantId: string | undefined
  try {
    if (userId) tenantId = getTenantId(user)
  } catch {
    // An authenticated user without tenant metadata has no list identity yet.
  }
  const workspaceId = userId && tenantId ? getActiveWorkspaceId(userId) ?? tenantId : undefined
  return useMemo(
    () => userId && tenantId && workspaceId ? { userId, tenantId, workspaceId } : null,
    [userId, tenantId, workspaceId]
  )
}

function companyDetailKey<Family extends CompanyDetailQueryFamily>(
  family: Family,
  identity: CompaniesListIdentity | null,
  companyId: string | null
) {
  return [family, identity?.userId, identity?.tenantId, identity?.workspaceId, companyId] as const
}

export const companyLabelsKey = (identity: CompaniesListIdentity, companyId: string) =>
  companyDetailKey('company-labels', identity, companyId)

const companyDetailFreshness = { staleTime: 30_000, retry: false } as const

export function companyLabelsOptions(identity: CompaniesListIdentity | null, companyId: string | null) {
  return queryOptions({
    queryKey: companyDetailKey('company-labels', identity, companyId),
    queryFn: ({ signal }) => getCompanyLabels(companyId!, { signal }),
    enabled: Boolean(identity && companyId),
    ...companyDetailFreshness,
  })
}

export function companyMasterPlanOptions(identity: CompaniesListIdentity | null, companyId: string) {
  return queryOptions({
    queryKey: companyDetailKey('company-master-plan', identity, companyId),
    queryFn: ({ signal }) => getCompanyMasterPlan(companyId, { signal }),
    enabled: Boolean(identity),
    ...companyDetailFreshness,
  })
}

export const companyAcceptanceKey = (identity: CompaniesListIdentity | null, companyId: string) =>
  companyDetailKey('company-acceptance', identity, companyId)

export function companyAcceptanceOptions(
  identity: CompaniesListIdentity | null,
  companyId: string,
  page: number
) {
  return queryOptions({
    queryKey: [...companyAcceptanceKey(identity, companyId), page] as const,
    queryFn: ({ signal }) => getCompanyAcceptance(companyId, page, undefined, { signal }),
    enabled: Boolean(identity),
    ...companyDetailFreshness,
  })
}

export function companySetupOptions(identity: CompaniesListIdentity | null, companyId: string) {
  return queryOptions({
    queryKey: companyDetailKey('company-setup', identity, companyId),
    queryFn: ({ signal }) => getCompanySetup(companyId, { signal }),
    enabled: Boolean(identity),
    ...companyDetailFreshness,
  })
}

export function companySetupSuggestionsOptions(identity: CompaniesListIdentity | null, companyId: string) {
  return queryOptions({
    queryKey: companyDetailKey('company-setup-suggestions', identity, companyId),
    queryFn: ({ signal }) => getAllCompanySetupSuggestions(companyId, { signal }),
    enabled: Boolean(identity),
    ...companyDetailFreshness,
  })
}

export function useCompanyLabels(identity: CompaniesListIdentity | null, companyId: string | null) {
  return useQuery(companyLabelsOptions(identity, companyId))
}

export async function invalidateCompanyLabels(
  queryClient: ReturnType<typeof useQueryClient>,
  identity: CompaniesListIdentity,
  companyId: string
) {
  await queryClient.invalidateQueries({ queryKey: companyLabelsKey(identity, companyId) })
}

export interface CompaniesListPresentation {
  view: string
  search: string
  industries: string[]
  projects: string[]
  labelIds?: string[]
  activity?: CompanyActivity
  size: string
  assigneeKind: 'user' | 'agent' | null
  assigneeId: string | null
  sortField: string
  sortDirection: string
  structure: string
  mode: string
  page: number
}

export function useCompanyListLabels(identity: CompaniesListIdentity | null) {
  const read = useContactsV2Labels(identity ? {
    userId: identity.userId,
    activeTenantId: identity.workspaceId,
  } : null)
  return { read, options: read.data?.filter((label) => !label.archived_at) ?? [] }
}

export class CompaniesScopeChangedError extends Error {}

function scopeKey(identity: CompaniesListIdentity) {
  return {
    userId: identity.userId,
    tenantId: identity.tenantId,
    workspaceId: identity.workspaceId,
  }
}

function normalizedPresentation(presentation: CompaniesListPresentation) {
  return {
    ...presentation,
    activity: presentation.activity ?? 'active',
    industries: [...presentation.industries].sort(),
    projects: [...presentation.projects].sort(),
    labelIds: [...(presentation.labelIds ?? [])].sort(),
  }
}

export const companiesListKey = (
  identity: CompaniesListIdentity,
  presentation: CompaniesListPresentation
) => ['companies-list', scopeKey(identity), normalizedPresentation(presentation), 'pages'] as const

function sameScope(queryKey: readonly unknown[], identity: CompaniesListIdentity): boolean {
  return (
    isCompaniesCacheKey(queryKey) &&
    JSON.stringify(queryKey[1]) === JSON.stringify(scopeKey(identity))
  )
}

export async function invalidateCompaniesLists(
  queryClient: ReturnType<typeof useQueryClient>,
  identity: CompaniesListIdentity
) {
  await queryClient.invalidateQueries({
    predicate: (query) =>
      (query.queryKey[0] === 'companies-list' || query.queryKey[0] === 'companies-list-mail') &&
      JSON.stringify(query.queryKey[1]) === JSON.stringify(scopeKey(identity)),
  })
}

function assertTenantScope(
  companies: CompanyListProjection[],
  identity: CompaniesListIdentity
): void {
  if (companies.some((company) => company.tenant_id !== identity.workspaceId)) {
    throw new CompaniesScopeChangedError('Company list scope changed; refresh the workspace.')
  }
}

function isAuthFailure(error: unknown): boolean {
  return error instanceof CompanyListReadError && (error.status === 401 || error.status === 403)
}

function isScopeFailure(error: unknown): boolean {
  return isAuthFailure(error) || error instanceof CompaniesScopeChangedError
}

async function getListHeaders(identity: CompaniesListIdentity): Promise<Headers> {
  const session = createSessionMemo()
  const headers = new Headers(await getAuthHeaders({ session }))
  const user = (await session())?.user
  if (!user) throw new CompanyListReadError('Company list requires authentication.', 401)

  const workspaceId = headers.get('X-SARA-Tenant-ID') ?? identity.tenantId
  if (user.id !== identity.userId || workspaceId !== identity.workspaceId) {
    throw new CompaniesScopeChangedError('Company list scope changed; refresh the workspace.')
  }
  return headers
}

export function useCompaniesListMail(identity: CompaniesListIdentity | null, companyIds: string[]) {
  const client = useQueryClient()
  const sortedIds = [...companyIds].sort()
  const read = useQuery<CompanyListMail>({
    queryKey: identity ? ['companies-list-mail', scopeKey(identity), sortedIds] : ['companies-list-mail', 'inactive', sortedIds],
    queryFn: async ({ signal }) =>
      getCompanyListMail(sortedIds, { signal, headers: await getListHeaders(identity!) }),
    enabled: Boolean(identity && sortedIds.length),
    staleTime: 5_000,
    placeholderData: (previous, previousQuery) =>
      identity && previousQuery?.queryKey[0] === 'companies-list-mail' && sameScope(previousQuery.queryKey, identity)
        ? previous : undefined,
  })
  const denied = isScopeFailure(read.failureReason ?? read.error)
  useEffect(() => {
    if (denied && identity) {
      discardCompanyDetailReads(client.getQueryCache(), identity, read.failureReason ?? read.error)
      client.removeQueries({ predicate: (query) => sameScope(query.queryKey, identity) })
    }
  }, [client, denied, identity, read.error, read.failureReason])
  return { read, denied, data: denied || read.error ? undefined : read.data }
}

/**
 * Keep the last verified list for an instant return, then revalidate it against Core.
 *
 * The key carries the authenticated user, metadata tenant, active workspace and complete visible
 * list state. Workspace/auth changes remove the whole family in QueryProvider. A denied or
 * mismatched answer removes it here before stale rows can remain visible.
 */
export function useCompaniesList(
  identity: CompaniesListIdentity | null,
  presentation: CompaniesListPresentation,
  showRows: boolean
) {
  const client = useQueryClient()
  const identityHash = JSON.stringify(identity ? scopeKey(identity) : null)
  const [refusedIdentity, setRefusedIdentity] = useState<string | null>(null)
  const refused = refusedIdentity === identityHash
  const enabled = Boolean(identity) && !refused

  const read = useInfiniteQuery({
    queryKey: identity
      ? companiesListKey(identity, presentation)
      : ['companies-list', 'inactive', normalizedPresentation(presentation), 'pages'],
    queryFn: async ({ signal, pageParam }) => {
      const result = await getCompanyListPage({
        ...presentation,
        page: pageParam,
        activity: presentation.activity ?? 'active',
        favouritesOnly: presentation.view === 'favourites',
        openWorkOnly: presentation.view === 'open-work',
        mailDirection: presentation.view === 'last-inbound' ? 'inbound'
          : presentation.view === 'last-outbound' ? 'outbound' : undefined,
      }, { signal, headers: await getListHeaders(identity!) })
      assertTenantScope(result.items, identity!)
      return result
    },
    initialPageParam: presentation.page,
    getNextPageParam: (last) => last.page_info.has_next_page ? last.page_info.page + 1 : undefined,
    enabled: enabled && showRows,
    staleTime: 5_000,
    refetchOnMount: 'always',
  })

  const facets = useQuery({
    queryKey: ['companies-list', identity ? scopeKey(identity) : 'inactive', 'facets'],
    queryFn: async ({ signal }) => getCompanyListFacets({
      signal,
      headers: await getListHeaders(identity!),
    }),
    enabled,
    staleTime: 5_000,
    refetchOnMount: 'always',
  })

  // Revoke kept rows and facets at the first authority failure, including a failed next page.
  const listFailure = read.failureReason ?? read.error
  const facetFailure = facets.failureReason ?? facets.error
  const scopeFailure = isScopeFailure(listFailure) ? listFailure
    : isScopeFailure(facetFailure) ? facetFailure : null
  const deniedNow = isAuthFailure(scopeFailure)
  const scopeChangedNow = scopeFailure instanceof CompaniesScopeChangedError
  const revoked = Boolean(scopeFailure) || refused

  useEffect(() => {
    if (!scopeFailure || !identity) return
    setRefusedIdentity(identityHash)
    discardCompanyDetailReads(client.getQueryCache(), identity, scopeFailure)
    client.removeQueries({ predicate: (query) => sameScope(query.queryKey, identity) })
  }, [client, identity, identityHash, scopeFailure])

  const answered = read.isSuccess && facets.isSuccess && !scopeFailure
  useEffect(() => {
    if (answered) setRefusedIdentity(null)
  }, [answered])

  return {
    read,
    pages: revoked ? undefined : read.data?.pages,
    facets: revoked || facets.error ? undefined : facets.data,
    facetsRead: facets,
    denied: deniedNow || refused,
    scopeChanged: scopeChangedNow,
  }
}
