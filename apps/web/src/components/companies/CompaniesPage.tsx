'use client'

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { hashKey, useQueryClient } from '@tanstack/react-query'
import {
  MobileBarCount,
  Alert,
  Button,
  ColorSwatch,
  Combobox,
  EmptyState,
  FilterMenu,
  FilterMenuGroup,
  FilterMenuSection,
  ListRail,
  ListRailGroup,
  ListRailHint,
  ListRailItem,
  SearchField,
  SegmentedControl,
  Sheet,
  SheetContent,
  Skeleton,
  SortMenu,
  StateNotice,
  ToastAction,
  WorkspaceLayout,
  type IconName,
} from '@/design-system'
import { useNarrowViewport } from '@/design-system/utilities'
import { useTaskAssigneeOptions } from '@/features/tasks/data/use-task-assignee-options'
import {
  COMPANY_LIST_PAGE_SIZE,
  getCompanyFavourite,
  getCompanyTrashPage,
  restoreCompany,
  setCompanyFavourite,
  setCompanyActive,
  type CompanyActivity,
  CompanyApiError,
  type Company as ApiCompany,
  type CompanyTrashPage,
  type CompanyListMail,
} from '@/lib/api/companies'
import {
  CompaniesTable,
  type Company,
  type CompanyColumnMode,
  type SortDirection,
  type SortField,
} from './CompaniesTable'
import { AddCompanyDialog } from './AddCompanyDialog'
import { DeleteCompanyDialog } from './DeleteCompanyDialog'
import { EditCompanyDialog } from './EditCompanyDialog'
import { CompaniesTableSkeleton } from './CompaniesTableSkeleton'
import { CompanyQuickPeek } from './list/CompanyQuickPeek'
import { CompanyDomainSuggestions } from './list/CompanyDomainSuggestions'
import { ListLoadMore } from '@/components/layout/ListLoadMore'
import { WindowTopBar, windowTopBarStyles as topBar } from '@/components/layout/WindowTopBar'
import { toast } from '@/lib/toast'
import {
  clearCompaniesListScroll,
  getPersistedQueryBuild,
  isCurrentPersistedQueryVersion,
  type PersistedCompaniesListScroll,
} from '@/lib/persisted-query-cache'
import { useAuth } from '@/lib/supabase/auth-context'
import {
  companiesListKey,
  useCompaniesListIdentity,
  invalidateCompaniesLists,
  useCompaniesList,
  useCompaniesListMail,
  useCompanyListLabels,
  type CompaniesListPresentation,
} from '@/lib/queries/companies'
import type { LabelColor } from '@/features/contacts/labels'
import styles from './companies-list.module.css'

interface CompaniesFilters {
  search: string
  industries: string[]
  projects: string[]
  labelIds: string[]
  size: string
}

const SORT_OPTIONS: ReadonlyArray<{ field: SortField; icon: IconName }> = [
  { field: 'name', icon: 'entity.company' },
  { field: 'project_count', icon: 'entity.project' },
  { field: 'contact_count', icon: 'entity.contact' },
  { field: 'open_task_count', icon: 'status.openWork' },
  { field: 'industry', icon: 'entity.label' },
]

const companySortFields: readonly string[] = [
  'name',
  'industry',
  'size',
  'created_at',
  'updated_at',
  'project_count',
  'contact_count',
  'open_task_count',
  'last_email_at',
]

function readSortField(value: string | null): SortField {
  return value && companySortFields.includes(value) ? (value as SortField) : 'name'
}

function readPage(value: string | null): number {
  const page = Number(value)
  return Number.isSafeInteger(page) && page > 0 ? page : 1
}

function toDisplayCompany(company: ApiCompany, mail?: CompanyListMail): Company {
  const projected = company as ApiCompany & {
    contact_count?: number
    contact_preview?: Company['contact_preview']
    project_count?: number
    project_preview?: Company['project_preview']
    open_task_count?: number
    open_task_preview?: Company['open_task_preview']
  }
  return {
    id: company.id,
    tenant_id: company.tenant_id,
    is_active: company.is_active,
    name: company.name,
    industry: company.industry ?? null,
    primary_address_locality: company.primary_address_locality ?? null,
    website: company.website ?? company.domain ?? null,
    size: company.size ?? null,
    contacts: (company as ApiCompany & { contacts?: Record<string, unknown> }).contacts ?? {},
    metadata: (company as ApiCompany & { metadata?: Record<string, unknown> }).metadata ?? {},
    contact_count: projected.contact_count,
    contact_preview: projected.contact_preview,
    project_count: projected.project_count,
    project_preview: projected.project_preview,
    open_task_count: projected.open_task_count,
    open_task_preview: projected.open_task_preview,
    mail_quality: mail?.companyIds.has(company.id) ? mail.quality : 'unknown',
    mail_coverage_since: mail?.companyIds.has(company.id) ? parseDate(mail.coverage_since) : null,
    mail_coverage_reason: mail?.companyIds.has(company.id) ? mail.coverage_reason : null,
    last_email_at: parseDate(mail?.items.get(company.id)?.last_email_at),
    last_email_direction: mail?.items.get(company.id)?.last_email_direction ?? null,
    is_favourite: projected.is_favourite,
    favourite_version: projected.favourite_version,
    label_ids: projected.label_ids ?? [],
    created_at: parseDate(company.created_at),
    updated_at: parseDate(company.updated_at),
    purge_at: parseDate(company.purge_at),
  }
}

export function CompaniesPage() {
  const phone = useNarrowViewport()
  const { user, loading: authLoading } = useAuth()
  const queryClient = useQueryClient()
  const router = useRouter()
  const searchParams = useSearchParams()
  const searchParamsString = searchParams.toString()
  const layoutRef = useRef<HTMLDivElement>(null)
  const initialScrollHandled = useRef(false)
  const t = useTranslations('crm.companiesIndex')
  const tContacts = useTranslations('crm.contactsV2.index')
  const tProjects = useTranslations('crm.companiesWorkspace.projects')
  const locale = useLocale()
  const searchRef = useRef<HTMLInputElement>(null)
  const undoCompanyRef = useRef<string | null>(null)
  const undoToastRef = useRef<{ dismiss: () => void } | null>(null)
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [structure, setStructure] = useState<'alphabetical' | 'industry' | 'none'>(() =>
    searchParams.get('group') === 'industry'
      ? 'industry'
      : searchParams.get('group') === 'none'
        ? 'none'
        : 'alphabetical'
  )
  const [mode, setMode] = useState<CompanyColumnMode>(() => {
    const requested = searchParams.get('columns')
    return requested === 'profile'
      ? 'profile'
      : requested === 'activity' || requested === 'relationship'
        ? 'activity'
        : 'details'
  })
  const [trashPage, setTrashPage] = useState<CompanyTrashPage | null>(null)
  const [trashLoading, setTrashLoading] = useState(true)
  const [trashLoadError, setTrashLoadError] = useState(false)
  const [restoringCompanyId, setRestoringCompanyId] = useState<string | null>(null)
  const [favouritePendingIds, setFavouritePendingIds] = useState<Set<string>>(() => new Set())
  const [favouriteError, setFavouriteError] = useState(false)
  const [restoreError, setRestoreError] = useState<
    | { kind: 'duplicate'; existingCompanyId: string | null }
    | { kind: 'expired' }
    | { kind: 'generic' }
    | null
  >(null)
  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false)
  const [editCompany, setEditCompany] = useState<Company | null>(null)
  const [deleteConfirmCompany, setDeleteConfirmCompany] = useState<Company | null>(null)
  const [peekCompany, setPeekCompany] = useState<Company | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const [filters, setFilters] = useState<CompaniesFilters>(() => ({
    search: searchParams.get('search') || '',
    industries: searchParams.getAll('industry'),
    projects: searchParams.getAll('project'),
    labelIds: searchParams.getAll('label'),
    size: searchParams.get('size') || 'all',
  }))
  const [filterQuery, setFilterQuery] = useState('')
  const [assigneeFilter, setAssigneeFilter] = useState<string | null>(() => {
    const kind = searchParams.get('assignee_kind')
    const id = searchParams.get('assignee_id')
    return (kind === 'user' || kind === 'agent') && id ? `${kind}:${id}` : null
  })
  const assigneeRoster = useTaskAssigneeOptions()
  const [sortField, setSortField] = useState(() => readSortField(searchParams.get('sort')))
  const [sortDirection, setSortDirection] = useState<SortDirection>(() =>
    searchParams.get('order') === 'desc' ? 'desc' : 'asc'
  )
  const [currentPage, setCurrentPage] = useState(() => readPage(searchParams.get('page')))
  const [railOpen, setRailOpen] = useState(true)
  const [mobileRail, setMobileRail] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const requestedView = searchParams.get('view')
  // Sender domains without a company: its own list, not a filter over the company list.
  const domainsView = requestedView === 'domains'
  const domainScope = searchParams.get('scope') === 'all' ? 'all' : 'replied'
  const activeView =
    requestedView === 'trash' ||
    requestedView === 'favourites' ||
    requestedView === 'open-work' ||
    requestedView === 'last-inbound' ||
    requestedView === 'last-outbound'
      ? requestedView
      : 'all'

  const listIdentity = useCompaniesListIdentity()
  const { read: labelsRead, options: labelOptions } = useCompanyListLabels(listIdentity)
  const labels = labelOptions.map((label) => ({
    id: label.id,
    name: label.name,
    color: label.color_key as LabelColor,
    companyCount: labelsRead.error ? null : (label.company_count ?? null),
  }))
  const listPresentation = useMemo<CompaniesListPresentation>(() => {
    const requestedMode = searchParams.get('columns')
    const requestedAssigneeKind = searchParams.get('assignee_kind')
    const requestedAssigneeId = searchParams.get('assignee_id')
    const hasAssignee =
      (requestedAssigneeKind === 'user' || requestedAssigneeKind === 'agent') &&
      Boolean(requestedAssigneeId)
    return {
      view: activeView,
      activity: (searchParams.get('activity') === 'inactive' ||
      searchParams.get('activity') === 'all'
        ? searchParams.get('activity')
        : 'active') as CompanyActivity,
      search: searchParams.get('search') || '',
      industries: searchParams.getAll('industry'),
      projects: searchParams.getAll('project'),
      labelIds: searchParams.getAll('label'),
      size: searchParams.get('size') || 'all',
      assigneeKind: hasAssignee ? requestedAssigneeKind : null,
      assigneeId: hasAssignee ? requestedAssigneeId : null,
      sortField: readSortField(searchParams.get('sort')),
      sortDirection: searchParams.get('order') === 'desc' ? 'desc' : 'asc',
      structure:
        searchParams.get('group') === 'industry'
          ? 'industry'
          : searchParams.get('group') === 'none'
            ? 'none'
            : 'alphabetical',
      mode:
        requestedMode === 'profile'
          ? 'profile'
          : requestedMode === 'activity' || requestedMode === 'relationship'
            ? 'activity'
            : 'details',
      page: readPage(searchParams.get('page')),
    }
  }, [activeView, searchParamsString])
  const companyList = useCompaniesList(
    listIdentity,
    listPresentation,
    !domainsView && activeView !== 'trash'
  )
  const { read: listRead, facetsRead } = companyList
  const projectedRows = useMemo(
    () => companyList.pages?.flatMap((page) => page.items),
    [companyList.pages]
  )
  const companyIds = useMemo(
    () => projectedRows?.map((company) => company.id) ?? [],
    [projectedRows]
  )
  const companyMail = useCompaniesListMail(listIdentity, companyIds)
  const data = useMemo(
    () =>
      companyMail.denied
        ? []
        : (projectedRows ?? []).map((company) => toDisplayCompany(company, companyMail.data)),
    [projectedRows, companyMail.data, companyMail.denied]
  )
  const facets = companyMail.denied ? undefined : companyList.facets
  const listPage = companyList.pages?.at(-1)
  const identityError = Boolean(user?.id && !listIdentity)
  const loading = !user?.id || (!identityError && listRead.isLoading && !listPage)
  const loadError =
    (identityError ||
      companyList.denied ||
      companyMail.denied ||
      companyList.scopeChanged ||
      Boolean(listRead.error)) &&
    (!listPage || companyMail.denied)
  const refreshError = Boolean(listPage && (listRead.error || facetsRead.error))
  const lastRefreshKey = useRef(refreshKey)

  const clearDeleteUndo = () => {
    undoCompanyRef.current = null
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current)
    undoTimerRef.current = null
    undoToastRef.current?.dismiss()
    undoToastRef.current = null
  }

  const restoreDeletedCompany = async (companyId: string) => {
    if (undoCompanyRef.current !== companyId) return
    undoCompanyRef.current = null
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current)
    undoTimerRef.current = null
    undoToastRef.current?.dismiss()
    undoToastRef.current = null
    try {
      await restoreCompany(companyId)
      setRestoreError(null)
      setRefreshKey((value) => value + 1)
      toast.success({ title: t('companyRestoredToast') })
    } catch (error) {
      const kind =
        error instanceof CompanyApiError && error.code === 'COMPANY_NAME_EXISTS'
          ? 'duplicate'
          : error instanceof CompanyApiError && error.code === 'COMPANY_RESTORE_EXPIRED'
            ? 'expired'
            : 'generic'
      setRestoreError(
        kind === 'duplicate'
          ? {
              kind,
              existingCompanyId: error instanceof CompanyApiError ? error.existingCompanyId : null,
            }
          : { kind }
      )
      router.push('/companies?view=trash')
      toast.error({ title: t(kind === 'expired' ? 'restoreExpired' : 'restoreFailed') })
    }
  }

  const offerDeleteUndo = (companyId: string) => {
    clearDeleteUndo()
    undoCompanyRef.current = companyId
    undoTimerRef.current = setTimeout(() => {
      if (undoCompanyRef.current === companyId) clearDeleteUndo()
    }, 10000)
    undoToastRef.current = toast.success({
      title: t('companyMovedToTrashToast'),
      description: t('companyUndoHint'),
      duration: 10000,
      action: (
        <ToastAction
          altText={t('undoCompany')}
          data-company-undo="true"
          onClick={(event) => {
            event.preventDefault()
            void restoreDeletedCompany(companyId)
          }}
        >
          {t('undoCompany')}
        </ToastAction>
      ),
    })
  }

  useEffect(() => {
    const companyId = searchParams.get('undoCompany')
    if (!companyId) return
    offerDeleteUndo(companyId)
    const params = new URLSearchParams(searchParamsString)
    params.delete('undoCompany')
    router.replace(`/companies${params.size ? `?${params}` : ''}`, { scroll: false })
  }, [searchParamsString])

  useEffect(
    () => () => {
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current)
      undoTimerRef.current = null
      undoCompanyRef.current = null
      undoToastRef.current?.dismiss()
      undoToastRef.current = null
    },
    []
  )

  useEffect(() => {
    if (lastRefreshKey.current === refreshKey) return
    lastRefreshKey.current = refreshKey
    if (listIdentity) void invalidateCompaniesLists(queryClient, listIdentity)
  }, [listIdentity, queryClient, refreshKey])

  useEffect(() => {
    let cancelled = false
    setTrashLoading(true)
    setTrashLoadError(false)
    void getCompanyTrashPage(activeView === 'trash' ? currentPage : 1, COMPANY_LIST_PAGE_SIZE)
      .then((page) => {
        if (!cancelled) setTrashPage(page)
      })
      .catch(() => {
        if (!cancelled) setTrashLoadError(true)
      })
      .finally(() => {
        if (!cancelled) setTrashLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [activeView, currentPage, refreshKey])

  const favouritesUnknown = !facets?.views.favourites_known
  const openWorkUnknown = !facets || facets.views.unknown_open_work_count > 0
  const mailView = activeView === 'last-inbound' || activeView === 'last-outbound'
  const mailViewUnknown = mailView && !listPage?.mail_coverage
  const mailFacets = facets?.mail
  const mailCoverageSince = parseDate(mailFacets?.common_coverage_since)

  const visibleTotalPages = Math.max(1, trashPage?.page_info.total_pages ?? 0)
  const visibleTotal =
    activeView === 'trash' ? trashPage?.page_info.total : listPage?.page_info.total
  const visibleData =
    activeView === 'trash'
      ? (trashPage?.items.map((company) => toDisplayCompany(company)) ?? [])
      : data
  const listLoading = activeView === 'trash' ? trashLoading : loading
  const listError = activeView === 'trash' ? trashLoadError : loadError
  const pageTitleCount =
    listLoading ||
    listError ||
    (activeView === 'favourites' && favouritesUnknown) ||
    mailViewUnknown
      ? null
      : (visibleTotal ?? null)

  const hasMoreRows = activeView !== 'trash' && Boolean(listRead.hasNextPage) && !loadError
  const { fetchNextPage, isFetching, isFetchNextPageError } = listRead
  const loadMoreRows = useCallback(() => {
    if (!isFetching && !isFetchNextPageError) void fetchNextPage({ cancelRefetch: false })
  }, [fetchNextPage, isFetching, isFetchNextPageError])
  const retryList = () => {
    if (!listIdentity) return
    if (isFetchNextPageError) void fetchNextPage({ cancelRefetch: false })
    else void listRead.refetch()
    if (facetsRead.error || !facets) void facetsRead.refetch()
  }
  const listScrollQueryKey = useMemo(
    () =>
      listIdentity && !domainsView && activeView !== 'trash'
        ? companiesListKey(listIdentity, listPresentation)
        : null,
    [listIdentity, domainsView, activeView, listPresentation]
  )
  const listScrollDenied = companyList.denied || companyList.scopeChanged || companyMail.denied
  const shownCount = data.length
  const exactRowsRendered = !listLoading && !listError && shownCount > 0

  useLayoutEffect(() => {
    if (authLoading) return

    const history = window.history
    const saved = history.state?.companiesListScroll as PersistedCompaniesListScroll | undefined
    const matchingScroll =
      saved &&
      listScrollQueryKey &&
      hashKey(saved.queryKey) === hashKey(listScrollQueryKey) &&
      !listScrollDenied &&
      Number.isFinite(saved.scrollTop) &&
      isCurrentPersistedQueryVersion(saved)
        ? saved
        : undefined
    if (saved && !matchingScroll) clearCompaniesListScroll()

    if (!listScrollQueryKey || listScrollDenied || !exactRowsRendered) return
    const scrollRegion = layoutRef.current?.querySelector<HTMLElement>(
      '[data-sara-scroll-owner="workspace"]'
    )
    if (!scrollRegion) return

    if (!initialScrollHandled.current) {
      if (matchingScroll) {
        // A pending first request can replace hydrated pages with page one.
        if (isFetching) return
        // A position in the continuous list can need more than the first rendered batch.
        if (
          hasMoreRows &&
          matchingScroll.shownCount > shownCount &&
          matchingScroll.scrollTop > scrollRegion.scrollHeight - scrollRegion.clientHeight
        ) {
          loadMoreRows()
          return
        }
        scrollRegion.scrollTop = matchingScroll.scrollTop
      }
      initialScrollHandled.current = true
    }

    const listUrl = window.location.href
    const saveScroll = () => {
      if (window.location.href !== listUrl) return
      const companiesListScroll: PersistedCompaniesListScroll = {
        queryKey: listScrollQueryKey,
        scrollTop: scrollRegion.scrollTop,
        shownCount,
        build: getPersistedQueryBuild(),
        savedAt: Date.now(),
      }
      history.replaceState({ ...history.state, companiesListScroll }, '')
    }
    scrollRegion.addEventListener('scroll', saveScroll, { passive: true })
    window.addEventListener('pagehide', saveScroll)
    return () => {
      scrollRegion.removeEventListener('scroll', saveScroll)
      window.removeEventListener('pagehide', saveScroll)
    }
  }, [
    authLoading,
    exactRowsRendered,
    hasMoreRows,
    isFetching,
    listScrollDenied,
    listScrollQueryKey,
    loadMoreRows,
    searchParamsString,
    shownCount,
  ])

  useEffect(() => {
    if (activeView === 'trash' && !listLoading && currentPage > visibleTotalPages) {
      setCurrentPage(visibleTotalPages)
      navigate({ page: visibleTotalPages })
    }
  }, [currentPage, visibleTotalPages, listLoading])

  useEffect(() => {
    setFilters({
      search: searchParams.get('search') || '',
      industries: searchParams.getAll('industry'),
      projects: searchParams.getAll('project'),
      labelIds: searchParams.getAll('label'),
      size: searchParams.get('size') || 'all',
    })
    const assigneeKind = searchParams.get('assignee_kind')
    const assigneeId = searchParams.get('assignee_id')
    setAssigneeFilter(
      (assigneeKind === 'user' || assigneeKind === 'agent') && assigneeId
        ? `${assigneeKind}:${assigneeId}`
        : null
    )
    setSortField(readSortField(searchParams.get('sort')))
    setSortDirection(searchParams.get('order') === 'desc' ? 'desc' : 'asc')
    setStructure(
      searchParams.get('group') === 'industry'
        ? 'industry'
        : searchParams.get('group') === 'none'
          ? 'none'
          : 'alphabetical'
    )
    const requestedMode = searchParams.get('columns')
    setMode(
      requestedMode === 'profile'
        ? 'profile'
        : requestedMode === 'activity' || requestedMode === 'relationship'
          ? 'activity'
          : 'details'
    )
    setCurrentPage(readPage(searchParams.get('page')))
  }, [searchParamsString])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const undoButton = target?.closest('[data-company-undo="true"]')
      const textFieldFocused = Boolean(
        target?.closest('input, textarea, select, [contenteditable="true"]')
      )
      if (
        undoCompanyRef.current &&
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === 'z' &&
        !textFieldFocused
      ) {
        event.preventDefault()
        void restoreDeletedCompany(undoCompanyRef.current)
        return
      }
      if (['Control', 'Meta', 'Shift', 'Alt'].includes(event.key)) return
      if (undoCompanyRef.current && !undoButton) clearDeleteUndo()
      if (event.key === 'Escape' && selectedIds.size) {
        setSelectedIds(new Set())
        return
      }
      if (
        event.key === '/' &&
        !(event.target as HTMLElement)?.closest(
          'input, textarea, select, [contenteditable="true"]'
        ) &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        event.preventDefault()
        searchRef.current?.focus()
      }
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null
      if (undoCompanyRef.current && !target?.closest('[data-company-undo="true"]')) {
        clearDeleteUndo()
      }
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [selectedIds.size])

  const navigate = (patch: Record<string, string | number>) => {
    const params = new URLSearchParams(searchParamsString)
    for (const [key, value] of Object.entries(patch)) {
      if (value === '' || (key === 'size' && value === 'all')) {
        params.delete(key)
      } else {
        params.set(key, String(value))
      }
    }
    router.replace(`/companies${params.size ? `?${params}` : ''}`, { scroll: false })
  }

  const navigateList = (
    key: 'industry' | 'project' | 'label',
    values: string[],
    showAll = false
  ) => {
    const params = new URLSearchParams(searchParamsString)
    params.delete(key)
    values.forEach((value) => params.append(key, value))
    if (showAll) params.delete('view')
    params.set('page', '1')
    router.replace(`/companies${params.size ? `?${params}` : ''}`, { scroll: false })
  }

  const chooseIndustry = (industry: string | null) => {
    const industries = industry === null ? [] : [industry]
    setFilters((current) => ({ ...current, industries }))
    setCurrentPage(1)
    navigateList('industry', industries, true)
  }

  const filterIndustries = (industries: string[]) => {
    setFilters((current) => ({ ...current, industries }))
    setCurrentPage(1)
    navigateList('industry', industries)
  }

  const filterProjects = (projects: string[]) => {
    setFilters((current) => ({ ...current, projects }))
    setCurrentPage(1)
    navigateList('project', projects)
  }

  const filterLabels = (labelIds: string[]) => {
    setFilters((current) => ({ ...current, labelIds }))
    setCurrentPage(1)
    navigateList('label', labelIds)
  }

  const toggleLabel = (labelId: string) =>
    filterLabels(
      filters.labelIds.includes(labelId)
        ? filters.labelIds.filter((value) => value !== labelId)
        : [...filters.labelIds, labelId]
    )

  const chooseSize = (size: string) => {
    setFilters((current) => ({ ...current, size }))
    setCurrentPage(1)
    navigate({ size, page: 1 })
  }

  const sort = (field: SortField) => {
    const countSort =
      field === 'project_count' ||
      field === 'contact_count' ||
      field === 'open_task_count' ||
      field === 'last_email_at'
    const order =
      sortField === field ? (sortDirection === 'asc' ? 'desc' : 'asc') : countSort ? 'desc' : 'asc'
    setSortField(field)
    setSortDirection(order)
    setCurrentPage(1)
    navigate({ sort: field, order, page: 1 })
  }

  const clear = () => {
    setFilters({ search: '', industries: [], projects: [], labelIds: [], size: 'all' })
    setAssigneeFilter(null)
    setCurrentPage(1)
    const params = new URLSearchParams(searchParamsString)
    const filterKeys = [
      'search',
      'industry',
      'project',
      'label',
      'size',
      'assignee_kind',
      'assignee_id',
      'activity',
      'page',
    ]
    filterKeys.forEach((key) => params.delete(key))
    router.replace(`/companies${params.size ? `?${params}` : ''}`, { scroll: false })
  }

  const requestDelete = (company: Company) => {
    setDeleteConfirmCompany(company)
  }

  const requestRestore = async (company: Company) => {
    setRestoringCompanyId(company.id)
    setRestoreError(null)
    try {
      await restoreCompany(company.id)
      setCurrentPage(1)
      navigate({ page: 1 })
      setRefreshKey((value) => value + 1)
    } catch (error) {
      setRestoreError(
        error instanceof CompanyApiError && error.code === 'COMPANY_NAME_EXISTS'
          ? { kind: 'duplicate', existingCompanyId: error.existingCompanyId }
          : error instanceof CompanyApiError && error.code === 'COMPANY_RESTORE_EXPIRED'
            ? { kind: 'expired' }
            : { kind: 'generic' }
      )
    } finally {
      setRestoringCompanyId(null)
    }
  }

  const toggleFavourite = async (company: Company) => {
    if (!listIdentity || typeof company.is_favourite !== 'boolean') return
    setFavouriteError(false)
    setFavouritePendingIds((current) => new Set(current).add(company.id))
    try {
      // Read the personal version immediately before writing, as the Contacts list does.
      const current = await getCompanyFavourite(company.id)
      const requestedState = !current.is_favourite
      try {
        await setCompanyFavourite(company.id, {
          is_favourite: requestedState,
          expected_version: current.record_version,
        })
      } catch (error) {
        if (!(error instanceof CompanyApiError) || error.code !== 'version_conflict') throw error
        // A concurrent request may already have committed the state this click requested.
        // Treat only that exact read-back as success; an opposite state remains visible as conflict.
        const latest = await getCompanyFavourite(company.id)
        if (latest.is_favourite !== requestedState) throw error
      }
      await invalidateCompaniesLists(queryClient, listIdentity)
    } catch {
      setFavouriteError(true)
      await invalidateCompaniesLists(queryClient, listIdentity)
    } finally {
      setFavouritePendingIds((current) => {
        const next = new Set(current)
        next.delete(company.id)
        return next
      })
    }
  }

  const unavailableViews = [
    ['frequent', 'status.frequent'],
    ['goneQuiet', 'status.quiet'],
    ['neverAnswered', 'status.neverAnswered'],
  ] as const

  const rail = (onNavigate?: () => void) => {
    const open = (action: () => void) => () => {
      action()
      onNavigate?.()
    }
    return (
      <ListRail label={t('smartViews')}>
        <ListRailGroup>
          <ListRailItem
            icon="entity.company"
            label={t('viewAll')}
            current={activeView === 'all' && !domainsView && !filters.industries.length}
            count={facets?.active_company_count || undefined}
            countUnknown={!facets}
            countTitle={facets ? undefined : t('unavailableCount')}
            onClick={open(() => chooseIndustry(null))}
          />
          <ListRailItem
            icon="action.favourite"
            label={t('favourites')}
            current={activeView === 'favourites'}
            title={favouritesUnknown ? t('favouritesUnavailable') : undefined}
            count={facets?.views.favourite_count ?? undefined}
            countUnknown={favouritesUnknown}
            countTitle={favouritesUnknown ? t('favouritesUnavailable') : undefined}
            onClick={open(() => navigate({ view: 'favourites', page: 1 }))}
          />
          {unavailableViews.map(([label, icon]) => (
            <ListRailItem
              key={label}
              icon={icon}
              label={t(label)}
              title={t('unavailableView')}
              disabled
            />
          ))}
        </ListRailGroup>
        <ListRailHint>{t('unavailableView')}</ListRailHint>
        <ListRailGroup>
          <ListRailItem
            icon="status.openWork"
            label={t('openWork')}
            current={activeView === 'open-work'}
            title={openWorkUnknown ? t('openWorkUnknown') : undefined}
            count={facets?.views.open_work_count ?? undefined}
            countUnknown={openWorkUnknown}
            countTitle={openWorkUnknown ? t('openWorkUnknown') : undefined}
            onClick={open(() => navigate({ view: 'open-work', page: 1 }))}
          />
          {(
            [
              [
                'theyEmailedLast',
                'status.lastInbound',
                'last-inbound',
                mailFacets?.last_inbound_count,
              ],
              [
                'youEmailedLast',
                'status.lastOutbound',
                'last-outbound',
                mailFacets?.last_outbound_count,
              ],
            ] as const
          ).map(([label, icon, view, count]) => (
            <ListRailItem
              key={label}
              icon={icon}
              label={t(label)}
              current={activeView === view}
              title={
                !mailFacets
                  ? t('unavailableCount')
                  : mailFacets.incomplete_count
                    ? t('mailViewsIncomplete', { count: mailFacets.incomplete_count })
                    : undefined
              }
              count={
                mailFacets && ((count ?? 0) > 0 || mailFacets.incomplete_count > 0)
                  ? `${count}${mailFacets.incomplete_count ? '+' : ''}`
                  : undefined
              }
              countUnknown={!mailFacets}
              countTitle={mailFacets ? undefined : t('unavailableCount')}
              onClick={open(() => navigate({ view, page: 1 }))}
            />
          ))}
        </ListRailGroup>
        {mailFacets?.incomplete_count ? (
          <ListRailHint>
            {t('mailViewsIncomplete', { count: mailFacets.incomplete_count })}
          </ListRailHint>
        ) : null}
        <ListRailGroup>
          <ListRailItem
            icon="status.unmatchedAddress"
            label={t('domainsNotCompanies')}
            current={domainsView}
            title={t('domainSuggestions.railTitle')}
            onClick={open(() => navigate({ view: 'domains', page: 1 }))}
          />
        </ListRailGroup>

        <ListRailGroup heading={t('fixManage')}>
          {(
            [
              ['mergeFix', 'action.merge'],
              ['import', 'action.upload'],
            ] as const
          ).map(([label, icon]) => (
            <ListRailItem
              key={label}
              icon={icon}
              label={t(label)}
              title={`${t(label)}: ${t('unavailableAction')}`}
              disabled
            />
          ))}
          <ListRailItem
            icon="action.delete"
            label={t('trash')}
            current={activeView === 'trash'}
            count={trashPage?.page_info.total ?? undefined}
            countUnknown={trashLoading || trashLoadError}
            countTitle={trashLoading || trashLoadError ? t('unavailableCount') : undefined}
            onClick={open(() => {
              setRestoreError(null)
              setCurrentPage(1)
              navigate({ view: 'trash', page: 1 })
            })}
          />
        </ListRailGroup>
        <ListRailHint>{t('unavailableAction')}</ListRailHint>

        <ListRailGroup heading={t('labels')}>
          {(labelsRead.isPending || labelsRead.error) && !labelsRead.data ? (
            <span
              className={styles.railUnknown}
              role="img"
              aria-label={t('unavailableCount')}
              title={t('unavailableCount')}
            >
              ?
            </span>
          ) : (
            labels.map((label) => (
              <ListRailItem
                key={label.id}
                leading={<ColorSwatch color={label.color} />}
                label={label.name}
                title={label.name}
                current={filters.labelIds.includes(label.id)}
                count={label.companyCount || undefined}
                countUnknown={label.companyCount === null}
                countTitle={label.companyCount === null ? t('unavailableCount') : undefined}
                onClick={open(() => toggleLabel(label.id))}
              />
            ))
          )}
        </ListRailGroup>

        <ListRailGroup heading={t('industry')} collapsible defaultOpen={false}>
          {facets?.industries.map(({ industry, count }) => (
            <ListRailItem
              key={industry ?? ''}
              label={industry ?? t('withoutIndustry')}
              title={industry ?? t('withoutIndustry')}
              current={filters.industries.includes(industry ?? '')}
              count={count}
              onClick={open(() => chooseIndustry(industry ?? ''))}
            />
          ))}
        </ListRailGroup>
      </ListRail>
    )
  }

  const railPane = railOpen ? <div className={styles.rail}>{rail()}</div> : undefined

  const activeFilterCount =
    filters.industries.length +
    filters.projects.length +
    filters.labelIds.length +
    Number(filters.size !== 'all') +
    Number(Boolean(assigneeFilter)) +
    Number(listPresentation.activity !== 'active')
  const noMatchingCompanies = Boolean(
    facets?.active_company_count || activeFilterCount || filters.search.trim() || visibleTotal
  )
  const normalizedFilterQuery = filterQuery.trim().toLocaleLowerCase()
  const visibleIndustries = facets?.industries.filter(({ industry }) =>
    (industry ?? t('withoutIndustry')).toLocaleLowerCase().includes(normalizedFilterQuery)
  )
  const visibleProjects = facets?.projects.filter((project) =>
    project.name.toLocaleLowerCase().includes(normalizedFilterQuery)
  )
  const visibleLabels = labels.filter((label) =>
    label.name.toLocaleLowerCase().includes(normalizedFilterQuery)
  )
  const visibleSizes = facets?.sizes.filter(({ size }) =>
    size.toLocaleLowerCase().includes(normalizedFilterQuery)
  )

  const railToggle = (
    <>
      <span className={topBar.desktopOnly}>
        <Button
          variant="ghost"
          appearance="toolbar"
          iconOnly
          icon="action.toggleSidebar"
          aria-label={t('railToggle')}
          title={t('railToggle')}
          aria-expanded={railOpen}
          onClick={() => setRailOpen((open) => !open)}
        />
      </span>
      <span className={topBar.mobileOnly}>
        <Button
          variant="ghost"
          appearance="toolbar"
          iconOnly
          icon="action.toggleSidebar"
          aria-label={t('railToggle')}
          onClick={() => setMobileRail(true)}
        />
      </span>
    </>
  )

  const facetsPending = (
    <span role="status" aria-busy="true">
      <span className="sr-only">{t('projectFilterLoading')}</span>
      <Skeleton size="sm" />
    </span>
  )
  // Values that were never read are not "no values": say so instead of an empty group.
  const facetNotice = facets ? undefined : facetsRead.error ? (
    <StateNotice kind="partial" message={t('unavailable')} />
  ) : (
    facetsPending
  )
  const projectNotice = facetsRead.error ? (
    <StateNotice kind="error" message={t('projectFilterLoadError')} />
  ) : facets ? undefined : (
    facetsPending
  )

  // What a second click on the chosen sort field turns the order to.
  const flippedDirection = SORT_OPTIONS.some(({ field }) => field === sortField)
    ? directionWords(sortField)[sortDirection === 'desc' ? 'asc' : 'desc']
    : null

  const header = (
    <WindowTopBar>
      {railToggle}
      {/* The same number as beside this title, behind the phone bar's title; nothing while unknown. Another view
          names itself and its number in the line under the phone bar. */}
      <MobileBarCount
        count={activeView === 'all' && pageTitleCount !== null && pageTitleCount > 0 ? pageTitleCount : null}
      />
      <h1 className={topBar.title}>
        <span className={topBar.titleText}>
          {activeView === 'trash'
            ? t('trash')
            : activeView === 'favourites'
              ? t('favourites')
              : activeView === 'open-work'
                ? t('openWork')
                : filters.industries.length !== 1
                  ? t('title')
                  : filters.industries[0]}
        </span>
        {pageTitleCount === null ? (
          <small
            className={topBar.titleCount}
            aria-label={t('unavailableCount')}
            title={t('unavailableCount')}
          >
            ?
          </small>
        ) : pageTitleCount > 0 ? (
          <small className={topBar.titleCount}>{pageTitleCount}</small>
        ) : null}
      </h1>
      {activeView !== 'trash' ? (
        <>
          <div className={styles.search}>
            <SearchField
              ref={searchRef}
              value={filters.search}
              title={t('searchHint')}
              placeholder={t('searchPlaceholder')}
              aria-label={t('search')}
              clearLabel={t('clearSearch')}
              onChange={(search) => {
                setFilters((current) => ({ ...current, search }))
                setCurrentPage(1)
                navigate({ search, page: 1 })
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  setFilters((current) => ({ ...current, search: '' }))
                  navigate({ search: '', page: 1 })
                }
              }}
            />
          </div>
          <SegmentedControl
            semantics="group"
            size="compact"
            label={t('columns')}
            value={mode}
            options={[
              {
                value: 'details',
                label: '',
                icon: 'field.website',
                ariaLabel: t('detailsColumns'),
                title: t('detailsColumns'),
              },
              {
                value: 'activity',
                label: '',
                icon: 'status.frequent',
                ariaLabel: t('activityColumns'),
                title: t('activityColumns'),
              },
            ]}
            onValueChange={(value) => {
              setMode(value as CompanyColumnMode)
              navigate({ columns: value })
            }}
          />
          <span className={topBar.divider} aria-hidden="true" />
          <FilterMenu
            foldLabel
            label={<span className={styles.filterLabel}>{t('filter')}</span>}
            triggerLabel={
              activeFilterCount ? t('filtersActive', { count: activeFilterCount }) : t('filter')
            }
            title={phone ? t('filter') : t('filterTitle')}
            triggerTitle={t('filterTitle')}
            closeLabel={t('close')}
            activeCount={activeFilterCount}
            summary={
              activeFilterCount ? t('filtersActive', { count: activeFilterCount }) : undefined
            }
            resetLabel={t('clearFilters')}
            onReset={clear}
            search={{
              value: filterQuery,
              onChange: setFilterQuery,
              placeholder: t('filterSearchPlaceholder'),
              clearLabel: t('clearSearch'),
            }}
          >
            <FilterMenuSection label={t('activityState.label')}>
              <SegmentedControl
                fullWidth
                size="compact"
                label={t('activityState.label')}
                value={listPresentation.activity ?? 'active'}
                options={(['active', 'inactive', 'all'] as const).map((value) => ({
                  value,
                  label: t(`activityState.${value}`),
                }))}
                onValueChange={(activity) => navigate({ activity, page: 1 })}
              />
            </FilterMenuSection>
            <FilterMenuGroup
              label={t('industries')}
              options={(visibleIndustries ?? []).map(({ industry, count }) => ({
                value: industry ?? '',
                label: industry ?? t('withoutIndustry'),
                count: count || undefined,
              }))}
              value={filters.industries}
              onValueChange={filterIndustries}
              notice={facetNotice}
              emptyMessage={t('noFilterOptions')}
            />
            <FilterMenuGroup
              label={t('projects')}
              options={(visibleProjects ?? []).map((project) => ({
                value: project.name,
                label: project.name,
                count: project.company_count || undefined,
              }))}
              value={filters.projects}
              onValueChange={filterProjects}
              notice={projectNotice}
              emptyMessage={t('noFilterOptions')}
            />
            <FilterMenuGroup
              label={t('labels')}
              options={visibleLabels.map((label) => ({
                value: label.id,
                label: label.name,
                leading: <ColorSwatch color={label.color} />,
                count: label.companyCount === null ? '?' : label.companyCount || undefined,
                countTitle: label.companyCount === null ? t('unavailableCount') : undefined,
              }))}
              value={filters.labelIds}
              onValueChange={filterLabels}
              emptyMessage={t('noFilterOptions')}
            />
            <FilterMenuSection label={t('tags')}>
              <StateNotice kind="empty" message={t('tagsFilterUnavailable')} />
            </FilterMenuSection>
            <FilterMenuSection label={t('assigneeFilter')}>
              <Combobox
                size="sm"
                value={assigneeFilter}
                onValueChange={(value) => {
                  setAssigneeFilter(value)
                  setCurrentPage(1)
                  const params = new URLSearchParams(searchParamsString)
                  const [kind, id] = value?.split(':') ?? []
                  if ((kind === 'user' || kind === 'agent') && id) {
                    params.set('assignee_kind', kind)
                    params.set('assignee_id', id)
                  } else {
                    params.delete('assignee_kind')
                    params.delete('assignee_id')
                  }
                  params.set('page', '1')
                  router.replace(`/companies?${params}`)
                }}
                options={(assigneeRoster.data ?? []).map((option) => ({
                  label: option.label,
                  description: t(option.kind === 'user' ? 'assigneePerson' : 'assigneeAgent'),
                  value: `${option.kind}:${option.id}`,
                }))}
                label={t('assigneeFilter')}
                placeholder={t('assigneeFilterPlaceholder')}
                searchLabel={t('assigneeFilterSearch')}
                searchPlaceholder={t('assigneeFilterSearch')}
                emptyMessage={t('assigneeFilterEmpty')}
                loading={assigneeRoster.isLoading}
              />
              {assigneeFilter ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setAssigneeFilter(null)
                    const params = new URLSearchParams(searchParamsString)
                    params.delete('assignee_kind')
                    params.delete('assignee_id')
                    params.set('page', '1')
                    router.replace(`/companies?${params}`)
                  }}
                >
                  {t('clearAssigneeFilter')}
                </Button>
              ) : null}
            </FilterMenuSection>
            <FilterMenuGroup
              label={t('size')}
              mode="optional"
              options={(visibleSizes ?? []).map(({ size }) => ({ value: size, label: size }))}
              value={filters.size === 'all' ? [] : [filters.size]}
              onValueChange={([size]) => chooseSize(size ?? 'all')}
              notice={facetNotice}
              emptyMessage={t('noFilterOptions')}
            />
          </FilterMenu>
          <SortMenu
            foldLabel
            label={
              sortField === 'name'
                ? sortDirection === 'desc'
                  ? 'Z–A'
                  : 'A–Z'
                : t(sortLabel(sortField))
            }
            title={tContacts('sortTitle')}
            triggerTitle={tContacts('sortTitle')}
            flipTitle={
              flippedDirection
                ? tContacts('flipTo', { direction: tContacts(`direction.${flippedDirection}`) })
                : undefined
            }
            triggerLabel={t('sort')}
            closeLabel={t('close')}
            sortLabel={tProjects('sortBy')}
            options={SORT_OPTIONS.map(({ field, icon }) => ({
              value: field,
              label: t(sortLabel(field)),
              icon,
              naturalDirection: field.endsWith('_count') ? 'desc' : 'asc',
              directionLabels: {
                asc: tContacts(`direction.${directionWords(field).asc}`),
                desc: tContacts(`direction.${directionWords(field).desc}`),
              },
            }))}
            value={sortField}
            direction={sortDirection === 'desc' ? 'desc' : 'asc'}
            onSortChange={(field) => sort(field as SortField)}
            sections={[
              {
                id: 'structure',
                label: tContacts('structure'),
                options: [
                  {
                    value: 'alphabetical',
                    label: t('favouritesThenAZ'),
                    icon: 'action.structureGrouped',
                  },
                  { value: 'industry', label: t('groupByIndustry'), icon: 'entity.label' },
                  { value: 'none', label: t('none'), icon: 'action.structureFlat' },
                ],
                value: structure,
                onValueChange: (group) => {
                  setStructure(group as typeof structure)
                  setCurrentPage(1)
                  navigate({ group, page: 1 })
                },
              },
            ]}
          />
          <Button
            size="sm"
            foldLabel
            leadingIcon="action.create"
            aria-label={t('addCompany')}
            title={t('addCompany')}
            onClick={() => setIsAddDialogOpen(true)}
          >
            {t('add')}
          </Button>
        </>
      ) : null}
    </WindowTopBar>
  )

  // Only the trash list keeps page buttons (Core pages it); a button that cannot act is left out
  // instead of shown disabled. Every other list loads continuously and has no bar at the bottom.
  const bottomBar =
    activeView === 'trash' && visibleTotalPages > 1 ? (
      <div className={styles.pager}>
        <span>
          {t('shown', { shown: trashPage?.items.length ?? 0, total: visibleTotal ?? 0 })}
        </span>
        <div>
          {currentPage > 1 ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setCurrentPage(currentPage - 1)
                navigate({ page: currentPage - 1 })
              }}
            >
              {t('previous')}
            </Button>
          ) : null}
          <span>
            {currentPage} / {visibleTotalPages}
          </span>
          {currentPage < visibleTotalPages ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setCurrentPage(currentPage + 1)
                navigate({ page: currentPage + 1 })
              }}
            >
              {t('next')}
            </Button>
          ) : null}
        </div>
      </div>
    ) : undefined

  if (domainsView) {
    return (
      <WorkspaceLayout
        header={
          <WindowTopBar>
            {railToggle}
            <h1 className={topBar.title}>
              <span className={topBar.titleText}>{t('domainsNotCompanies')}</span>
            </h1>
          </WindowTopBar>
        }
        aside={railPane}
        asideLabel={t('railToggle')}
        scrollRegionLabel={t('domainsNotCompanies')}
      >
        <div className={styles.page}>
          <div className={styles.mobileTitle}>
            <span>{t('domainsNotCompanies')}</span>
          </div>
          <CompanyDomainSuggestions
            scope={domainScope}
            onScopeChange={(scope) => navigate({ scope: scope === 'all' ? 'all' : '' })}
            onCompanyCreated={() => {
              if (listIdentity) void invalidateCompaniesLists(queryClient, listIdentity)
            }}
          />
        </div>
        <Sheet open={mobileRail} onOpenChange={setMobileRail}>
          <SheetContent flush title={t('railMain')} closeLabel={t('close')} side="left">
            {rail(() => setMobileRail(false))}
          </SheetContent>
        </Sheet>
      </WorkspaceLayout>
    )
  }

  const emptyKind =
    activeView === 'trash'
      ? 'trash'
      : activeView === 'favourites' && !activeFilterCount && !filters.search.trim()
        ? 'favourites'
        : noMatchingCompanies
          ? 'noMatch'
          : 'none'
  const emptyAction =
    activeView === 'trash' || activeView === 'favourites' ? (
      <Button
        variant="neutral"
        size="sm"
        onClick={() => navigate(activeView === 'trash' ? { view: '' } : { view: '', page: 1 })}
      >
        {t('viewAll')}
      </Button>
    ) : noMatchingCompanies ? (
      <Button variant="neutral" size="sm" onClick={clear}>
        {t('clearFilters')}
      </Button>
    ) : (
      <Button size="sm" leadingIcon="action.create" onClick={() => setIsAddDialogOpen(true)}>
        {t('add')}
      </Button>
    )

  const pageIds = data.map((company) => company.id)
  const allPageSelected = pageIds.length > 0 && pageIds.every((id) => selectedIds.has(id))

  return (
    <WorkspaceLayout
      ref={layoutRef}
      header={header}
      bottomBar={bottomBar}
      aside={railPane}
      asideLabel={t('railToggle')}
      scrollRegionLabel={t('results')}
    >
      <div className={styles.page}>
        {/* The app header already names "Companies"; this line only names another view. */}
        {activeView !== 'all' || filters.industries.length === 1 ? (
          <div className={styles.mobileTitle}>
            <span>
              {activeView === 'trash'
                ? t('trash')
                : activeView === 'favourites'
                  ? t('favourites')
                  : activeView === 'open-work'
                    ? t('openWork')
                    : t('title')}
            </span>
            {pageTitleCount === null ? (
              <small aria-label={t('unavailableCount')} title={t('unavailableCount')}>
                ?
              </small>
            ) : pageTitleCount > 0 ? (
              <small>{pageTitleCount}</small>
            ) : null}
          </div>
        ) : null}

        {selectedIds.size && activeView !== 'trash' ? (
          <div
            className={styles.selectionBar}
            role="toolbar"
            aria-label={t('selection', { count: selectedIds.size })}
          >
            <span className={styles.selectionCount}>
              {t('selection', { count: selectedIds.size })}
            </span>
            {/* With everything selected "clear selection" beside it is the way back. */}
            {allPageSelected ? null : (
              <Button
                variant="neutral"
                size="sm"
                onClick={() => setSelectedIds((current) => new Set([...current, ...pageIds]))}
              >
                {tContacts('selectPage', { count: pageIds.length })}
              </Button>
            )}
            {(['bulkLabel', 'bulkMerge', 'bulkExport', 'bulkDelete'] as const).map((key) => (
              <Button
                key={key}
                variant="neutral"
                size="sm"
                disabled
                title={t('bulkUnavailable')}
              >
                {t(key)}
              </Button>
            ))}
            <Button variant="ghost" size="sm" onClick={() => setSelectedIds(new Set())}>
              {t('clearSelection')}
            </Button>
            <p className={styles.selectionNote}>{t('bulkUnavailable')}</p>
          </div>
        ) : null}

        {activeView !== 'trash' && mode === 'activity' ? (
          <p className={styles.hint} role="status">
            {t('activityColumnsHint')}
            {mailFacets?.has_scoped_no_email ? (
              <>
                {' '}
                {mailCoverageSince
                  ? t('mailCoverageCommonSince', {
                      date: mailCoverageSince.toLocaleDateString(locale, {
                        day: 'numeric',
                        month: 'short',
                        year: 'numeric',
                      }),
                    })
                  : t('mailCoverageVaries')}
              </>
            ) : null}
          </p>
        ) : null}

        {activeView === 'open-work' && facets && openWorkUnknown ? (
          <p className={styles.hint} role="status">
            {t('openWorkUnknown')}
          </p>
        ) : null}

        {activeView !== 'trash' && refreshError ? (
          <Alert tone="warning" density="compact" className={styles.notice}>
            <div className={styles.noticeRow}>
              <span>{t('loadError')}</span>
              <Button size="sm" variant="neutral" onClick={retryList}>
                {t('retry')}
              </Button>
            </div>
          </Alert>
        ) : null}

        {favouriteError ? (
          <Alert
            tone="danger"
            density="compact"
            className={styles.notice}
            description={tContacts('favouriteError')}
          />
        ) : null}

        {listLoading ? (
          <CompaniesTableSkeleton />
        ) : listError ? (
          <div className={styles.message}>
            <StateNotice
              kind="error"
              message={t('loadError')}
              action={{
                label: t('retry'),
                onAction:
                  activeView === 'trash' ? () => setRefreshKey((key) => key + 1) : retryList,
              }}
            />
          </div>
        ) : !visibleData.length ? (
          <div className={styles.emptyArea}>
            <EmptyState
              state="empty"
              presentation="first-use"
              icon={emptyKind === 'favourites' ? 'action.favourite' : 'entity.company'}
              title={t(`emptyState.${emptyKind}.title`)}
              description={
                emptyKind === 'noMatch' ? t('noResults') : t(`emptyState.${emptyKind}.body`)
              }
              action={emptyAction}
            />
          </div>
        ) : (
          <>
            {restoreError ? (
              <Alert tone="danger" density="compact" className={styles.notice}>
                <span>
                  {restoreError.kind === 'duplicate' ? (
                    <>
                      {t('restoreDuplicate')}{' '}
                      {restoreError.existingCompanyId ? (
                        <Link
                          className={styles.noticeLink}
                          href={`/companies/${encodeURIComponent(restoreError.existingCompanyId)}`}
                        >
                          {data.find((company) => company.id === restoreError.existingCompanyId)
                            ?.name ?? t('viewExistingCompany')}
                        </Link>
                      ) : null}
                    </>
                  ) : restoreError.kind === 'expired' ? (
                    t('restoreExpired')
                  ) : (
                    t('restoreFailed')
                  )}
                </span>
              </Alert>
            ) : null}
            <ListLoadMore
              hasMore={hasMoreRows}
              loading={listRead.isFetchingNextPage}
              onLoadMore={loadMoreRows}
              label={t('loadingMore')}
            >
              <CompaniesTable
                listIdentity={listIdentity}
                data={visibleData}
                mode={activeView === 'trash' ? 'details' : mode}
                structure={
                  activeView === 'trash'
                    ? 'none'
                    : structure === 'alphabetical' && sortField !== 'name'
                      ? 'none'
                      : structure
                }
                trash={activeView === 'trash'}
                restoringCompanyId={restoringCompanyId}
                onRestore={activeView === 'trash' ? requestRestore : undefined}
                sortField={sortField}
                sortDirection={sortDirection}
                selectedIds={selectedIds}
                onSelect={(id) =>
                  setSelectedIds((current) => {
                    const next = new Set(current)
                    if (next.has(id)) next.delete(id)
                    else next.add(id)
                    return next
                  })
                }
                onSort={sort}
                onPeek={activeView === 'trash' ? undefined : setPeekCompany}
                onEdit={activeView === 'trash' ? undefined : setEditCompany}
                onDelete={activeView === 'trash' ? undefined : requestDelete}
                onActivate={
                  activeView === 'trash'
                    ? undefined
                    : async (company) => {
                        try {
                          await setCompanyActive(company.id, true)
                          if (listIdentity)
                            await invalidateCompaniesLists(queryClient, listIdentity)
                        } catch {
                          toast.error({ title: t('activityState.error') })
                        }
                      }
                }
                onToggleFavourite={activeView === 'trash' ? undefined : toggleFavourite}
                favouritePendingIds={favouritePendingIds}
                favouritesUnavailable={favouritesUnknown}
              />
            </ListLoadMore>
            {/* The count stands in the header (decided 29.12.2026). The end of the list names it only when
                rows are missing there although nothing more loads. */}
            {activeView === 'trash' ||
            mailViewUnknown ||
            visibleTotal === undefined ||
            hasMoreRows ||
            shownCount >= visibleTotal ? null : (
              <div className={styles.summary}>
                {t('footerSummary', {
                  shown: shownCount,
                  companies: visibleTotal,
                })}
              </div>
            )}
          </>
        )}
      </div>

      <Sheet open={mobileRail} onOpenChange={setMobileRail}>
        <SheetContent flush title={t('railMain')} closeLabel={t('close')} side="left">
          {rail(() => setMobileRail(false))}
        </SheetContent>
      </Sheet>
      <AddCompanyDialog
        open={isAddDialogOpen}
        onOpenChange={setIsAddDialogOpen}
        onCreated={() => setRefreshKey((value) => value + 1)}
      />
      <EditCompanyDialog
        company={editCompany}
        onOpenChange={(open) => {
          if (!open) setEditCompany(null)
        }}
        onSaved={() => setRefreshKey((value) => value + 1)}
      />
      <DeleteCompanyDialog
        company={deleteConfirmCompany}
        onOpenChange={(open) => {
          if (!open) setDeleteConfirmCompany(null)
        }}
        onDeleted={(company) => {
          setRefreshKey((value) => value + 1)
          offerDeleteUndo(company.id)
        }}
      />
      <CompanyQuickPeek
        company={peekCompany}
        onOpenChange={(open) => {
          if (!open) setPeekCompany(null)
        }}
        onOpenCompany={(company) => router.push(`/companies/${company.id}`)}
        onDelete={(company) => {
          setPeekCompany(null)
          requestDelete(company)
        }}
      />
    </WorkspaceLayout>
  )
}

function directionWords(field: SortField) {
  return field.endsWith('_count')
    ? ({ asc: 'leastFirst', desc: 'mostFirst' } as const)
    : ({ asc: 'az', desc: 'za' } as const)
}

function sortLabel(field: SortField) {
  if (field === 'created_at') return 'created'
  if (field === 'updated_at') return 'updated'
  if (field === 'project_count') return 'projects'
  if (field === 'contact_count') return 'contacts'
  if (field === 'open_task_count') return 'openWork'
  if (field === 'last_email_at') return 'lastEmail'
  return field
}

function parseDate(value: string | Date | null | undefined): Date | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}
