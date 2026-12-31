'use client'

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { hashKey, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  MobileBarCount,
  Alert,
  Button,
  Dialog,
  DialogContent,
  EmptyState,
  FilterMenu,
  SearchField,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetContent,
  Skeleton,
  StateNotice,
  WorkspaceLayout,
  type IconName,
} from '@/design-system'
import { useNarrowViewport } from '@/design-system/utilities'
import { getTenantId, useAuth } from '@/lib/supabase/auth-context'
import { toast } from '@/lib/toast'
import { getActiveWorkspaceId } from '@/lib/active-workspace'
import {
  clearContactsListScroll,
  getPersistedQueryBuild,
  isCurrentPersistedQueryVersion,
  type PersistedContactsListScroll,
} from '@/lib/persisted-query-cache'
import {
  advanceContactsV2BulkJob,
  createContactsV2BulkJob,
  createContactsV2Label,
  createContactsV2Selection,
  getContactsDuplicateGroups,
  getContactsUnmatched,
  getContactsV2BulkJob,
  getContactsV2BulkOutcomes,
  getContactsV2Favourite,
  reorderContactsV2Labels,
  requestContactsV2Export,
  setContactsV2Favourite,
  setContactActive,
  updateContactsV2Label,
  updateContactsV2Preferences,
  ContactsV2HttpError,
  type ContactsV2BulkJob,
  type ContactsV2BulkJobCreate,
  type ContactsV2ExportRequest,
  type ContactsV2ListItem,
  type ContactsV2ViewPreferenceRead,
} from '@/lib/api/contacts'
import { getContactsHatCandidates } from '@/lib/api/contacts-review'
import {
  contactsRetry,
  contactsRetryDelay,
  ContactsScopeChangedError,
  contactsV2Keys,
  invalidateContactsV2,
  invalidateContactsV2Personal,
  restoreContactsV2TrashItem,
  useContactsV2BulkCapabilities,
  useContactsV2FacetSearch,
  useContactsV2Labels,
  useContactsV2List,
  useContactsV2Preferences,
  useContactsV2Trash,
} from '@/lib/queries/contacts'
import {
  CONTACTS_VIEW_FACETS,
  contactsListHref,
  contactsListQuery,
  contactsViewIsBound,
  readContactsListUrl,
  type ContactsListUrlState,
  type ContactsSort,
} from '../model/url-state'
import dynamic from 'next/dynamic'
import { CLEARED_FILTERS, ContactsFilters } from '../list/ContactsFilters'
import { ContactsRail, isMailView, unknownReasonKey } from '../list/ContactsRail'
import { MailWindow } from '../shared/MailWindow'
import { ContactsTable } from '../list/ContactsTable'
import { ContactsSortMenu, currentStructure, naturalOrder } from '../list/ContactsSortMenu'
import {
  BULK_PROBLEM_KINDS,
  ContactsBulkActions,
  ContactsBulkReport,
  bulkJobView,
  type BulkJobView,
} from '../list/ContactsBulkActions'
import { selectionIntent, type SelectionScope } from '../list/ContactsSelection'
import type { ContactLabel, LabelColor } from '../labels'
import { labelErrorKey } from '../labels/label-errors'
import type {
  ContactsTrashCopy,
  ContactsTrashItem,
  ContactsTrashRestoreResult,
} from '../trash/types'
import { bulkErrorKey, trashRestoreStatus } from '../model/bulk'
import { preferredListState } from '../model/preferences'
import { openDuplicates } from '../review/review-queries'
import styles from '../list/contacts-index.module.css'
import { useLoadedContactPages } from './useLoadedContactPages'
import { WindowTopBar, windowTopBarStyles as topBar } from '@/components/layout/WindowTopBar'

// Panels a list visit rarely opens load when they open, not with the list. Each carries its own
// `loading` fallback: without one next/dynamic adds no Suspense boundary, and the lazy chunk would
// suspend the whole route. next/dynamic accepts the options only as an inline object literal.
const ContactPeek = dynamic(
  () => import('../list/ContactPeek').then((module) => module.ContactPeek),
  { loading: () => null }
)
const ContactsExport = dynamic(
  () => import('../list/ContactsExport').then((module) => module.ContactsExport),
  { loading: () => null }
)
const ContactsPreferences = dynamic(
  () => import('../list/ContactsPreferences').then((module) => module.ContactsPreferences),
  { loading: () => null }
)
const MergeWorkbench = dynamic(
  () => import('../review/MergeReview').then((module) => module.MergeWorkbench),
  { loading: () => null }
)
/** Read-only mapping; the form itself stays a lazily loaded chunk. */
function preferencesValue(read: ContactsV2ViewPreferenceRead) {
  return {
    quietAfterDays: read.quiet_after_days,
    sort: read.sort_key,
    group: read.group_key,
    pageSize: read.page_size,
    rail: read.rail_state,
  }
}
const CreateContactForm = dynamic(
  () => import('../editors/CreateContactForm').then((module) => module.CreateContactForm),
  { loading: () => null }
)
const LabelCatalogue = dynamic(() => import('../labels').then((module) => module.LabelCatalogue), {
  loading: () => null,
})
const TrashList = dynamic(() => import('../trash/TrashList').then((module) => module.TrashList), {
  loading: () => null,
})

/** One sentence about the list with what the reader can do about it. */
function ListNotice({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <Alert className={styles.notice} density="compact" role="alert">
      <div className={styles.noticeRow}>
        <span>{children}</span>
        {action}
      </div>
    </Alert>
  )
}

/** The list has nothing to show: centred, the same as on companies and files. */
function ListEmpty({
  title,
  description,
  action,
  icon = 'entity.contact',
}: {
  title: string
  description: string
  action?: ReactNode
  icon?: IconName
}) {
  return (
    <EmptyState
      className={styles.empty}
      state="empty"
      presentation="first-use"
      icon={icon}
      title={title}
      description={description}
      action={action}
    />
  )
}

function BulkSelect({
  label,
  value,
  placeholder,
  options,
  onValueChange,
}: {
  label: string
  value: string
  placeholder?: string
  options: ReadonlyArray<{ value: string; label: string }>
  onValueChange: (value: string) => void
}) {
  return (
    <span className={styles.selectionSelect}>
      <Select value={value} onValueChange={onValueChange}>
        <SelectTrigger size="sm" aria-label={label}>
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value} density="compact">
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </span>
  )
}

const LABEL_FACET_QUERY = { facet: 'label' as const, page: 1, page_size: 100 as const }

export function ContactsScreen({ search }: { search: string }) {
  const phone = useNarrowViewport()
  const router = useRouter()
  const t = useTranslations('crm.contactsV2')
  const ti = useTranslations('crm.contactsV2.index')
  const queryClient = useQueryClient()
  const { user, loading: authLoading } = useAuth()
  const listRootRef = useRef<HTMLDivElement>(null)
  const initialScrollUrl = useRef<string | null>(null)
  const parsed = useMemo(() => readContactsListUrl(new URLSearchParams(search)), [search])
  const { state, invalid } = parsed
  const [draft, setDraft] = useState(state.search)
  const [urlWarning, setUrlWarning] = useState<string[]>([])
  const [railOpen, setRailOpen] = useState(true)
  const [mobileRail, setMobileRail] = useState(false)
  const [labelsOpen, setLabelsOpen] = useState(false)
  const [manageOpen, setManageOpen] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)

  useEffect(() => setDraft(state.search), [state.search])
  useEffect(() => {
    if (!invalid.length) return
    setUrlWarning(invalid)
    if (!invalid.includes('search')) router.replace(contactsListHref(state), { scroll: false })
  }, [invalid.join('|'), router, state])
  useEffect(() => {
    if (draft === state.search || draft.length > 500) return
    const timer = window.setTimeout(
      () =>
        router.replace(contactsListHref({ ...state, search: draft, page: 1, cursor: null }), {
          scroll: false,
        }),
      350
    )
    return () => window.clearTimeout(timer)
  }, [draft, router, state])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // "/" focuses the search; Ctrl/Cmd+F stays the browser's find-in-page.
      const target = event.target as HTMLElement | null
      const typing = target?.closest('input, textarea, select, [contenteditable="true"]')
      if (event.key === '/' && !typing && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault()
        searchRef.current?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Other addresses and merge live on the review surface; old links land there, not on a blank view.
  useEffect(() => {
    if (state.view === 'unmatched') router.replace('/contacts/review?tab=unmatched')
    else if (state.view === 'merge') router.replace('/contacts/review?tab=merge')
  }, [router, state.view])

  // Hand-edited filters Core does not serve yet never reach it. Formality, the legacy project
  // (an initiative) and introduced-by are served; direction, addresses and dates are not yet.
  const unsupported = Boolean(
    state.direction || state.addressIds.length || state.dateFrom || state.dateTo
  )
  const bound = contactsViewIsBound(state.view)
  const trashView = state.view === 'trash'
  const readable = !unsupported && invalid.length === 0 && draft.length <= 500
  const identity =
    user?.id && readable ? { userId: user.id, activeTenantId: getActiveWorkspaceId(user.id) } : null
  // Views Core serves elsewhere still read the unfiltered list, so the rail keeps its counts.
  const query = useMemo(
    // The list loads continuously, so the first read is always the first page; the pages after it
    // follow the cursor Core signed (`useLoadedContactPages`).
    () =>
      contactsListQuery(
        bound
          ? { ...state, page: 1, cursor: null }
          : { ...state, view: 'all', labelIds: [], page: 1, cursor: null }
      ),
    [bound, state]
  )
  const list = useContactsV2List(identity, query)
  const read = list.read
  // The list goes first on the wire; counts that only decorate the rail follow once it landed.
  const secondary = list.data || read.error ? identity : null
  const labelsRead = useContactsV2Labels(identity)
  const labelFacetQuery = useMemo(
    () => ({ ...LABEL_FACET_QUERY, activity: state.activity }),
    [state.activity]
  )
  const labelCounts = useContactsV2FacetSearch(secondary, labelFacetQuery)
  const preferencesRead = useContactsV2Preferences(secondary)
  const bulkCapabilities = useContactsV2BulkCapabilities(secondary)
  const trash = useContactsV2Trash(trashView ? identity : null, state.page, 25)
  const unmatched = useQuery({
    queryKey: ['contacts-review', 'unmatched', 'count', identity?.activeTenantId],
    queryFn: () => getContactsUnmatched({ page: 1, page_size: 25 }),
    enabled: Boolean(secondary),
    staleTime: 60_000,
    retry: contactsRetry,
    retryDelay: contactsRetryDelay,
  })
  const hatCandidates = useQuery({
    queryKey: ['contacts-review', 'hat-candidates', 'count', identity?.activeTenantId],
    queryFn: () => getContactsHatCandidates({ status: 'pending', page: 1, page_size: 1 }),
    enabled: Boolean(secondary),
    staleTime: 60_000,
    retry: contactsRetry,
    retryDelay: contactsRetryDelay,
  })
  const duplicates = useQuery({
    queryKey: ['contacts-review', 'duplicates', 'count', identity?.activeTenantId],
    queryFn: () => getContactsDuplicateGroups({ page: 1, page_size: 25 }),
    enabled: Boolean(secondary),
    staleTime: 60_000,
    retry: contactsRetry,
    retryDelay: contactsRetryDelay,
  })

  // Stored list defaults apply once per visit, and only to a bare /contacts: a link or a choice
  // already in the address wins. The side panel state is not in the address, so it always applies.
  const bareVisit = useRef(search === '')
  const preferencesApplied = useRef(false)
  useEffect(() => {
    const stored = preferencesRead.data
    if (!stored || preferencesApplied.current) return
    preferencesApplied.current = true
    if (stored.rail_state) setRailOpen(stored.rail_state === 'expanded')
    if (!bareVisit.current || search !== '') return
    const next = preferredListState(state, stored)
    if (next) router.replace(contactsListHref(next), { scroll: false })
  }, [preferencesRead.data, router, search, state])

  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [mergeContacts, setMergeContacts] = useState<
    [ContactsV2ListItem, ContactsV2ListItem] | null
  >(null)
  const [selectionScope, setSelectionScope] = useState<SelectionScope>('page')
  const [bulkLabelId, setBulkLabelId] = useState('')
  const [bulkKind, setBulkKind] = useState<
    'favourite_set' | 'label_add' | 'label_remove' | 'trash'
  >('favourite_set')
  const [bulkFavourite, setBulkFavourite] = useState(true)
  // The last job's result stays visible after the selection is cleared, until dismissed.
  const [bulkReport, setBulkReport] = useState<BulkJobView | null>(null)
  const [bulkError, setBulkError] = useState<string | null>(null)
  const [bulkPending, setBulkPending] = useState(false)
  const [lastBulk, setLastBulk] = useState<{
    ids: readonly string[]
    scope: SelectionScope
    operation: ContactsV2BulkJobCreate['operation']
  } | null>(null)
  const [favouritePending, setFavouritePending] = useState<string[]>([])
  const [favouriteError, setFavouriteError] = useState(false)

  const scopeChanged = list.scopeChanged
  // Core refused the reader (401/403). `list.data` is already empty then, and when the scope no
  // longer matches, so a list kept from an earlier visit never stays on screen after that answer.
  const permissionDenied = list.denied
  const response = list.data ?? null
  const mailPending = response?.data?.adjustments.includes('communication_metrics_pending') === true
  const more = useLoadedContactPages(query, response?.data ?? undefined)
  const data = more.data
  const blocked = permissionDenied || response?.availability.state === 'forbidden'
  const readError = read.error ?? list.mailError
  const failed = Boolean((readError || scopeChanged) && !permissionDenied)
  const stale = Boolean(readError && response && !scopeChanged)
  const snapshotChanged = readError instanceof ContactsV2HttpError && readError.status === 409
  const retry = list.retry
  const scrollQueryKey = useMemo(() => {
    if (!bound || trashView || !response || read.isPlaceholderData) return null
    const [family, scope, kind, filters] = contactsV2Keys.list(response, query)
    const { userId, tenantId, workspaceId, mailboxScope } = scope
    // A mailbox sync changes the row cache revision within the same authorised list scope.
    return [family, { userId, tenantId, workspaceId, mailboxScope }, kind, filters] as const
  }, [bound, trashView, response, read.isPlaceholderData, query])
  const shownCount = data?.items.length ?? 0
  const { hasMore, loading: loadingMore, failed: moreFailed, loadMore } = more
  const fetchStatus = read.fetchStatus
  const overviewScopeChanged = read.error instanceof ContactsScopeChangedError

  useLayoutEffect(() => {
    if (authLoading) return

    let tenantId: string | null = null
    try {
      if (user) tenantId = getTenantId(user)
    } catch {}
    const history = window.history
    const saved = history.state?.contactsListScroll as PersistedContactsListScroll | undefined
    const invalidScroll =
      saved &&
      (!tenantId ||
        saved.tenantId !== tenantId ||
        blocked ||
        overviewScopeChanged ||
        !Number.isFinite(saved.scrollTop) ||
        !isCurrentPersistedQueryVersion(saved) ||
        !Array.isArray(saved.queryKey) ||
        (scrollQueryKey && hashKey(saved.queryKey) !== hashKey(scrollQueryKey)))
    if (invalidScroll) clearContactsListScroll()

    if (scopeChanged || list.rereading) {
      // Mail can invalidate the displayed rows while the overview acquires its new revision.
      // The next authorised overview must still match the saved list scope before scrolling.
      initialScrollUrl.current = null
      return
    }
    if (!tenantId || !scrollQueryKey || blocked || !shownCount) return
    const scrollRegion = listRootRef.current?.closest<HTMLElement>(
      '[data-sara-scroll-owner="workspace"]'
    )
    if (!scrollRegion) return

    const listUrl = window.location.href
    if (initialScrollUrl.current !== listUrl) {
      if (saved && !invalidScroll) {
        // The reconciled overview may replace the hydrated rows before the scroll can stick.
        if (fetchStatus !== 'idle') return
        if (
          hasMore &&
          saved.shownCount > shownCount &&
          saved.scrollTop > scrollRegion.scrollHeight - scrollRegion.clientHeight
        ) {
          if (!loadingMore && !moreFailed) loadMore()
          return
        }
        scrollRegion.scrollTop = saved.scrollTop
      }
      initialScrollUrl.current = listUrl
    }

    const saveScroll = () => {
      if (window.location.href !== listUrl) return
      const contactsListScroll: PersistedContactsListScroll = {
        tenantId,
        queryKey: scrollQueryKey,
        scrollTop: scrollRegion.scrollTop,
        shownCount,
        build: getPersistedQueryBuild(),
        savedAt: Date.now(),
      }
      history.replaceState({ ...history.state, contactsListScroll }, '')
    }
    scrollRegion.addEventListener('scroll', saveScroll, { passive: true })
    window.addEventListener('pagehide', saveScroll)
    return () => {
      scrollRegion.removeEventListener('scroll', saveScroll)
      window.removeEventListener('pagehide', saveScroll)
    }
  }, [
    authLoading,
    user,
    blocked,
    overviewScopeChanged,
    scopeChanged,
    list.rereading,
    scrollQueryKey,
    shownCount,
    fetchStatus,
    hasMore,
    loadingMore,
    moreFailed,
    loadMore,
    search,
  ])

  useEffect(() => {
    setSelectedIds([])
    setSelectionScope('page')
    setMergeContacts(null)
  }, [contactsListHref(state)])
  useEffect(() => setMergeContacts(null), [identity?.userId, identity?.activeTenantId])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && selectedIds.length) setSelectedIds([])
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selectedIds.length])

  const labels: ContactLabel[] = (labelsRead.data ?? []).map((label) => ({
    id: label.id,
    name: label.name,
    color: label.color_key as LabelColor,
    archived: Boolean(label.archived_at),
    contactCount: label.contact_count ?? null,
    companyCount: label.company_count ?? null,
  }))
  const total = data?.count.relation === 'unknown' ? null : (data?.count.value ?? null)
  const pageIds = data?.items.map((item) => item.id) ?? []
  const ta = useTranslations('crm.contactsV2.activityActions')
  const activeIdentity = identity
  const quietAfterDays = preferencesRead.data?.quiet_after_days ?? 90
  const structure = currentStructure(state)

  async function invalidatePersonal(
    kind: 'labels' | 'preferences' | 'bulk' | 'favourite',
    id?: string
  ) {
    if (activeIdentity) await invalidateContactsV2Personal(queryClient, activeIdentity, kind, id)
  }

  async function toggleFavourite(item: ContactsV2ListItem) {
    if (!activeIdentity) return
    setFavouriteError(false)
    setFavouritePending((ids) => [...ids, item.id])
    try {
      // The favourite has its own version; read it rather than trusting the row snapshot.
      const current = await getContactsV2Favourite(item.id)
      await setContactsV2Favourite(item.id, {
        is_favourite: !current.is_favourite,
        expected_version: current.record_version,
      })
      await invalidatePersonal('favourite', item.id)
    } catch {
      setFavouriteError(true)
    } finally {
      setFavouritePending((ids) => ids.filter((id) => id !== item.id))
    }
  }

  const labelMutations = activeIdentity
    ? {
        create: async ({ name, color }: { name: string; color: LabelColor }) => {
          await createContactsV2Label({ name, color_key: color, sort_order: labels.length })
          await invalidatePersonal('labels')
        },
        rename: async (id: string, name: string) => {
          const current = labelsRead.data?.find((label) => label.id === id)
          if (!current) return
          await updateContactsV2Label(id, { name, expected_version: current.version })
          await invalidatePersonal('labels')
        },
        update: async (id: string, changes: { name?: string; color?: LabelColor }) => {
          const current = labelsRead.data?.find((label) => label.id === id)
          if (!current) return
          await updateContactsV2Label(id, {
            ...(changes.name !== undefined ? { name: changes.name } : {}),
            ...(changes.color !== undefined ? { color_key: changes.color } : {}),
            expected_version: current.version,
          })
          await invalidatePersonal('labels')
        },
        recolor: async (id: string, color: LabelColor) => {
          const current = labelsRead.data?.find((label) => label.id === id)
          if (!current) return
          await updateContactsV2Label(id, { color_key: color, expected_version: current.version })
          await invalidatePersonal('labels')
        },
        // The whole order in one versioned write: it applies completely or not at all.
        reorder: async (ids: readonly string[]) => {
          const versions = new Map(
            (labelsRead.data ?? []).map((label) => [label.id, label.version])
          )
          try {
            await reorderContactsV2Labels(
              ids.map((id) => ({ id, expected_version: versions.get(id) ?? 1 }))
            )
          } finally {
            await invalidatePersonal('labels')
          }
        },
        archive: async (id: string) => {
          const current = labelsRead.data?.find((label) => label.id === id)
          if (!current) return
          await updateContactsV2Label(id, { archived: true, expected_version: current.version })
          await invalidatePersonal('labels')
        },
        restore: async (id: string) => {
          const current = labelsRead.data?.find((label) => label.id === id)
          if (!current) return
          await updateContactsV2Label(id, { archived: false, expected_version: current.version })
          await invalidatePersonal('labels')
        },
      }
    : undefined

  /** Advances a job until Core reports it complete; a stop midway leaves it resumable. */
  async function driveBulk(initial: ContactsV2BulkJob): Promise<ContactsV2BulkJob> {
    let job = initial
    for (let attempt = 0; attempt < 100 && job.status !== 'complete'; attempt += 1) {
      job = await advanceContactsV2BulkJob(job.id)
      if (job.status !== 'complete') job = await getContactsV2BulkJob(job.id)
    }
    return job
  }

  async function finishBulk(job: ContactsV2BulkJob) {
    setBulkReport(bulkJobView(job))
    await invalidatePersonal('bulk', job.id)
    if (job.status === 'complete') setSelectedIds([])
  }

  async function runBulk(input: {
    ids: readonly string[]
    scope: SelectionScope
    operation: ContactsV2BulkJobCreate['operation']
  }) {
    if (!activeIdentity) return
    setBulkError(null)
    setBulkPending(true)
    setLastBulk(input)
    try {
      const selection = await createContactsV2Selection({
        request_key: crypto.randomUUID(),
        mode: input.scope === 'page' ? 'current_page' : 'entire_query',
        // The whole result set is independent of the page being viewed.
        query: input.scope === 'page' ? query : { ...query, page: 1, cursor: undefined },
        contact_ids: input.scope === 'page' ? [...input.ids] : undefined,
      })
      const job = await createContactsV2BulkJob({
        request_key: crypto.randomUUID(),
        selection_token: selection.token,
        operation: input.operation,
      })
      await finishBulk(await driveBulk(job))
    } catch (error) {
      setBulkError(t(`bulk.error.${bulkErrorKey(error)}`))
    } finally {
      setBulkPending(false)
    }
  }

  async function resumeBulk(jobId: string) {
    setBulkError(null)
    setBulkPending(true)
    try {
      await finishBulk(await driveBulk(await getContactsV2BulkJob(jobId)))
    } catch (error) {
      setBulkError(t(`bulk.error.${bulkErrorKey(error)}`))
    } finally {
      setBulkPending(false)
    }
  }

  /**
   * The trash list's "Restore selected": one bulk restore over the frozen page selection, each
   * contact's result read back from Core's outcomes.
   */
  async function restoreTrashItems(
    items: readonly ContactsTrashItem[]
  ): Promise<readonly ContactsTrashRestoreResult[]> {
    const current = trash.read.data ?? trash.probe.data
    try {
      const selection = await createContactsV2Selection({
        request_key: crypto.randomUUID(),
        mode: 'current_page',
        query: { record_domain: 'trash' },
        contact_ids: items.map((item) => item.id),
      })
      const job = await driveBulk(
        await createContactsV2BulkJob({
          request_key: crypto.randomUUID(),
          selection_token: selection.token,
          operation: { kind: 'restore' },
        })
      )
      const outcomes = new Map<string, ContactsV2BulkJob['outcomes'][number]>()
      let after: string | null = null
      do {
        const page = await getContactsV2BulkOutcomes(job.id, { after, limit: 100 })
        page.items.forEach((outcome) => outcomes.set(outcome.contact_id, outcome))
        after = page.has_more ? page.next_cursor : null
      } while (after)
      if (current)
        await invalidateContactsV2(queryClient, current, 'lifecycle', [...outcomes.keys()])
      return items.map((item) => {
        const status = trashRestoreStatus(outcomes.get(item.id))
        return status === 'restored'
          ? { status, id: item.id }
          : { status, id: item.id, message: t(`bulk.trashRestore.${status}`) }
      })
    } catch (error) {
      const message = t(`bulk.error.${bulkErrorKey(error)}`)
      return items.map((item) => ({ status: 'failed' as const, id: item.id, message }))
    }
  }

  async function downloadExport(input: {
    format: 'csv' | 'vcf' | 'json'
    scope: SelectionScope
    ids: readonly string[]
  }) {
    if (!activeIdentity) throw new Error(t('readError'))
    const selection = await createContactsV2Selection({
      request_key: crypto.randomUUID(),
      mode: input.scope === 'page' ? 'current_page' : 'entire_query',
      query: input.scope === 'page' ? query : { ...query, page: 1, cursor: undefined },
      contact_ids: input.scope === 'page' ? [...input.ids] : undefined,
    })
    const request: ContactsV2ExportRequest = {
      selection_token: selection.token,
      format: input.format === 'vcf' ? 'vcard' : input.format,
    }
    const blob = await requestContactsV2Export(request)
    return URL.createObjectURL(blob)
  }

  const navigate = (
    patch: Partial<ContactsListUrlState>,
    history: 'replace' | 'push' = 'replace'
  ) => {
    const next = { ...state, ...patch, page: patch.page ?? 1, cursor: patch.cursor ?? null }
    if (history === 'push') router.push(contactsListHref(next), { scroll: false })
    else router.replace(contactsListHref(next), { scroll: false })
  }
  // The preview only changes client-side list state. A route request delays unmounting
  // the drawer on Escape and can replace the row before it receives focus again.
  const setQuickPeek = (peekContactId: string | null) => {
    window.history.replaceState(
      { contactsListScroll: window.history.state?.contactsListScroll },
      '',
      contactsListHref({ ...state, peekContactId })
    )
  }
  const sortBy = (sort: ContactsSort) =>
    navigate(
      state.sort === sort
        ? { order: state.order === 'asc' ? 'desc' : 'asc' }
        : {
            sort,
            order: naturalOrder(sort),
            group:
              sort === 'name' || sort === 'last_name'
                ? state.group
                : state.group === 'activity_age'
                  ? 'activity_age'
                  : 'none',
          }
    )

  const activeLabel =
    state.view === 'label' ? labels.find((label) => label.id === state.labelIds[0]) : undefined
  const viewTitle = trashView
    ? ti('trash')
    : activeLabel
      ? activeLabel.name
      : state.view === 'all'
        ? t('title')
        : ti.has(`rail.${state.view}`)
          ? ti(`rail.${state.view}`)
          : t(`rail.${state.view}`)
  const headerCount = trashView ? trash.read.data?.data?.count : bound ? data?.count : undefined
  const filterCount =
    (state.activity !== 'active' ? 1 : 0) +
    state.companyIds.length +
    state.initiativeIds.length +
    state.hatIds.length +
    (state.view === 'label' ? 0 : state.labelIds.length) +
    state.groupIds.length +
    state.tags.length +
    (state.formality ? 1 : 0) +
    (state.legacyProjectId ? 1 : 0) +
    (state.legacyIntroducedBy ? 1 : 0)
  // "Clear filters" does not touch the two filters that only a link can set.
  const clearableFilters =
    filterCount > (state.legacyProjectId ? 1 : 0) + (state.legacyIntroducedBy ? 1 : 0)

  // The window every mail number on this screen holds for (decision D2); it travels to the
  // header count and the table head, never into a tooltip alone. The rail showed the same
  // sentence a second time until 2026-10-08; it now only appears once, above the table.
  const mailCoverage = mailPending ? null : response?.coverage.mail
  const facets = response?.facets
  const railCounts = {
    facets:
      mailPending && facets
        ? {
            ...facets,
            rail: facets.rail.filter(
              ({ key }) =>
                key !== 'frequent' &&
                key !== 'gone_quiet' &&
                key !== 'last_from_contact' &&
                key !== 'last_from_us' &&
                key !== 'never_answered_recorded'
            ),
          }
        : facets,
    labelCounts: labelCounts.read.data ?? labelCounts.probe.data ?? null,
    unmatched: unmatched.data?.total ?? null,
    hatCandidates: hatCandidates.data?.status_counts?.pending ?? null,
    duplicates: openDuplicates(duplicates.data),
  }
  const rail = (onNavigate?: () => void) => (
    <ContactsRail
      state={state}
      {...railCounts}
      labels={labels}
      quietAfterDays={quietAfterDays}
      onManageLabels={labelMutations ? () => setLabelsOpen(true) : undefined}
      onNavigate={onNavigate}
    />
  )

  const railPane = <div className={styles.rail}>{rail()}</div>

  const trashCopy: Partial<ContactsTrashCopy> = {
    title: ti('trashList.title'),
    deletedAt: ti('trashList.deletedAt'),
    deletedBy: ti('trashList.deletedBy'),
    purgeAt: ti('trashList.purgeAt'),
    restore: ti('trashList.restore'),
    name: ti('trashList.name'),
    pages: ti('trashList.pages'),
    restoreSelected: ti('trashList.restoreSelected'),
    selected: (count) => ti('selected', { count }),
    empty: ti('trashList.empty'),
    emptyHint: ti('trashList.emptyHint'),
    unavailable: ti('trashList.unavailable'),
    loading: ti('trashList.loading'),
    error: ti('trashList.error'),
    retry: ti('trashList.retry'),
    next: ti('trashList.next'),
    previous: ti('trashList.previous'),
    conflict: ti('trashList.conflict'),
    expired: ti('trashList.expired'),
    pendingPurge: ti('trashList.pendingPurge'),
    restoreDisabled: ti('trashList.restoreDisabled'),
  }

  const showColumns = (columns: string) =>
    navigate({
      columns: columns as ContactsListUrlState['columns'],
      page: state.page,
      cursor: state.cursor,
    })

  const header = (
    <WindowTopBar>
      <span className={topBar.desktopOnly}>
        <Button
          variant="ghost"
          appearance="toolbar"
          iconOnly
          icon="action.toggleSidebar"
          aria-label={ti('railToggle')}
          title={ti('railToggle')}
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
          aria-label={ti('railToggle')}
          title={ti('railToggle')}
          onClick={() => setMobileRail(true)}
        />
      </span>
      {/* The same number as beside this title, behind the phone bar's title; nothing while unknown. Another view
          names itself and its number in the line under the phone bar. */}
      <MobileBarCount
        count={
          state.view === 'all' && headerCount && headerCount.relation !== 'unknown'
            ? headerCount.relation === 'lower_bound'
              ? `${headerCount.value}+`
              : headerCount.value
            : null
        }
      />
      <h1 className={topBar.title}>
        <span className={topBar.titleText}>{viewTitle}</span>
        {headerCount ? (
          <span
            className={topBar.titleCount}
            title={
              headerCount.relation === 'unknown' ? ti(unknownReasonKey(state.view)) : undefined
            }
          >
            {headerCount.relation === 'unknown'
              ? '?'
              : headerCount.relation === 'lower_bound'
                ? `${headerCount.value}+`
                : headerCount.value}
          </span>
        ) : null}
        {/* A view counted from mail never stands without the period it was counted over. */}
        {headerCount && !trashView && isMailView(state.view) ? (
          <MailWindow mail={mailCoverage} form="short" className={topBar.titleWindow} />
        ) : null}
      </h1>
      <div className={styles.search}>
        <SearchField
          ref={searchRef}
          value={draft}
          maxLength={501}
          title={ti('searchHint')}
          placeholder={ti('searchPlaceholder')}
          aria-label={t('search')}
          clearLabel={ti('clearSearch')}
          onChange={setDraft}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && draft) setDraft('')
          }}
        />
      </div>
      {/* On a phone the same choice lives in the "more" sheet, which frees the width the search needs. */}
      <span className={styles.columnsToggle}>
        <SegmentedControl
          semantics="group"
          size="compact"
          label={ti('columnsLabel')}
          value={state.columns}
          options={[
            {
              value: 'details',
              label: '',
              icon: 'status.unmatchedAddress',
              ariaLabel: ti('columnsDetails'),
              title: ti('columnsDetails'),
            },
            {
              value: 'relationships',
              label: '',
              icon: 'status.frequent',
              ariaLabel: ti('columnsRelationships'),
              title: ti('columnsRelationships'),
            },
          ]}
          onValueChange={showColumns}
        />
      </span>
      <span className={topBar.divider} aria-hidden="true" />
      <FilterMenu
        foldLabel
        label={ti('filter')}
        title={phone ? ti('filter') : ti('filterTitle')}
        triggerTitle={ti('filterTitle')}
        closeLabel={t('close')}
        activeCount={filterCount}
        resetLabel={t('filters.clear')}
        onReset={clearableFilters ? () => navigate(CLEARED_FILTERS) : undefined}
      >
        <ContactsFilters state={state} identity={identity} onChange={(patch) => navigate(patch)} />
      </FilterMenu>
      <ContactsSortMenu state={state} onChange={(patch) => navigate(patch)} />
      <Button
        variant="ghost"
        appearance="toolbar"
        iconOnly
        icon="action.more"
        aria-label={ti('more')}
        title={ti('moreTitle')}
        onClick={() => setManageOpen(true)}
      />
      <Button
        size="sm"
        foldLabel
        leadingIcon="action.create"
        title={ti('addTitle')}
        onClick={() => setCreateOpen(true)}
      >
        {ti('add')}
      </Button>
    </WindowTopBar>
  )

  // The total stays visible under the list: loading is continuous, so nothing else says how many
  // contacts there are in all (project rule 1).
  const selection = selectionIntent(selectionScope, pageIds, selectedIds)
  // The shared merge workbench compares one pair. Never turn an entire-query selection into
  // a merge of just the two checked rows on this page.
  const mergeSelection =
    selectionScope === 'page' && selectedIds.length === 2 && selection.ids.length === 2
      ? (data?.items.filter((item) => selection.ids.includes(item.id)) ?? [])
      : []
  // Core's answer for the chosen operation; unknown while it loads, which Core rechecks anyway.
  const selectedCapability = bulkCapabilities.data?.operations[bulkKind]
  const restoreCapability = bulkCapabilities.data?.operations.restore
  const bulkResult =
    bulkReport || bulkError ? (
      <>
        {bulkReport ? (
          <ContactsBulkReport
            key={bulkReport.jobId}
            report={bulkReport}
            pending={bulkPending}
            error={bulkError}
            loadProblems={(after) =>
              getContactsV2BulkOutcomes(bulkReport.jobId, {
                outcomes: BULK_PROBLEM_KINDS,
                after,
                limit: 25,
              })
            }
            onResume={() => void resumeBulk(bulkReport.jobId)}
            onRetry={lastBulk ? () => void runBulk(lastBulk) : undefined}
            onDismiss={() => {
              setBulkReport(null)
              setBulkError(null)
            }}
          />
        ) : (
          <ListNotice
            action={
              <Button variant="ghost" size="sm" onClick={() => setBulkError(null)}>
                {t('close')}
              </Button>
            }
          >
            {bulkError}
          </ListNotice>
        )}
      </>
    ) : null
  const selectionBar = selectedIds.length ? (
    <div className={styles.selectionBar} role="toolbar" aria-label={t('slots.bulkActions')}>
      <span className={styles.selectionCount}>{ti('selected', { count: selectedIds.length })}</span>
      <Button
        variant="neutral"
        size="sm"
        besideField
        onClick={() => setSelectedIds(selectedIds.length === pageIds.length ? [] : [...pageIds])}
      >
        {selectedIds.length === pageIds.length
          ? ti('selectNone')
          : ti('selectPage', { count: pageIds.length })}
      </Button>
      {total !== null && data?.count.relation === 'exact' && total > pageIds.length ? (
        <Button
          variant="neutral"
          size="sm"
          besideField
          aria-pressed={selectionScope === 'query'}
          onClick={() => setSelectionScope(selectionScope === 'query' ? 'page' : 'query')}
        >
          {selectionScope === 'query'
            ? t('selection.currentPage')
            : `${t('selection.entireQuery')} · ${total}`}
        </Button>
      ) : null}
      <BulkSelect
        label={t('bulk.operation')}
        value={bulkKind}
        onValueChange={(value) => setBulkKind(value as typeof bulkKind)}
        options={[
          { value: 'favourite_set', label: t('bulk.favourite') },
          { value: 'label_add', label: t('bulk.labelAdd') },
          { value: 'label_remove', label: t('bulk.labelRemove') },
          { value: 'trash', label: t('bulk.trash') },
        ]}
      />
      {bulkKind === 'favourite_set' ? (
        <BulkSelect
          label={t('bulk.favouriteValue')}
          value={String(bulkFavourite)}
          onValueChange={(value) => setBulkFavourite(value === 'true')}
          options={[
            { value: 'true', label: t('bulk.setTrue') },
            { value: 'false', label: t('bulk.setFalse') },
          ]}
        />
      ) : bulkKind === 'trash' ? null : (
        <BulkSelect
          label={t('bulk.label')}
          value={bulkLabelId}
          placeholder={t('bulk.chooseLabel')}
          onValueChange={setBulkLabelId}
          options={labels
            .filter((label) => !label.archived)
            .map((label) => ({ value: label.id, label: label.name }))}
        />
      )}
      <ContactsBulkActions
        selectedCount={selectionScope === 'query' && total !== null ? total : selection.ids.length}
        actionLabel={ti('bulkApply')}
        destructive={bulkKind === 'trash'}
        disabled={
          bulkPending ||
          ((bulkKind === 'label_add' || bulkKind === 'label_remove') && !bulkLabelId) ||
          selectedCapability?.available === false
        }
        onApply={() =>
          runBulk({
            ids: selection.ids,
            scope: selectionScope,
            operation:
              bulkKind === 'favourite_set'
                ? { kind: 'favourite_set', value: bulkFavourite }
                : bulkKind === 'trash'
                  ? { kind: 'trash' }
                  : { kind: bulkKind, label_id: bulkLabelId },
          })
        }
      />
      {mergeSelection.length === 2 ? (
        <Button
          variant="neutral"
          size="sm"
          besideField
          leadingIcon="action.merge"
          disabled={bulkPending || blocked || scopeChanged}
          onClick={() => setMergeContacts([mergeSelection[0]!, mergeSelection[1]!])}
        >
          {ti('merge')}
        </Button>
      ) : null}
      <ContactsExport
        inline
        scope={selectionScope}
        selectedIds={selection.ids}
        total={total}
        start={async () => ({ jobId: '' })}
        readProgress={async () => ({
          status: 'failed',
          completed: 0,
          total,
          error: t('export.error'),
        })}
        download={downloadExport}
        formatLabel={t('export.format')}
        exportLabel={t('export.start')}
        downloadLabel={t('export.download')}
        progressLabel={(completed, count) =>
          t('export.progress', { completed, total: count ?? '?' })
        }
        errorLabel={t('export.error')}
      />
      <Button variant="ghost" size="sm" besideField onClick={() => setSelectedIds([])}>
        {ti('cancelSelection')}
      </Button>
      {selectedCapability?.available === false ? (
        // Why the chosen operation cannot run, in Core's terms, next to the disabled button.
        <p className={styles.selectionNote} role="note">
          {t(
            `bulk.unavailable.${selectedCapability.reason_code ?? 'write_not_permitted'}.${bulkKind === 'trash' ? 'trash' : 'change'}`
          )}
        </p>
      ) : null}
    </div>
  ) : null

  let body: ReactNode
  if (trashView) {
    body = (
      <div className={styles.list}>
        {restoreCapability &&
        !restoreCapability.available &&
        (trash.read.data ?? trash.probe.data)?.data?.items.length ? (
          <p className={styles.bulkNote} role="note">
            {t(
              `bulk.unavailable.${restoreCapability.reason_code ?? 'write_not_permitted'}.restore`
            )}
          </p>
        ) : null}
        <TrashList
          read={trash.read.data ?? trash.probe.data ?? null}
          copy={trashCopy}
          onRestore={async (item) => {
            const current = trash.read.data ?? trash.probe.data
            if (!current) return { status: 'failed', id: item.id }
            return restoreContactsV2TrashItem(queryClient, current, item)
          }}
          onBulkRestore={restoreCapability?.available ? restoreTrashItems : undefined}
          onNextPage={() => navigate({ view: 'trash', page: state.page + 1 }, 'push')}
          onPreviousPage={() =>
            navigate({ view: 'trash', page: Math.max(1, state.page - 1) }, 'push')
          }
          onRetry={() => void trash.probe.refetch()}
        />
      </div>
    )
  } else if (!bound) {
    // Only the review views are unbound here, and they redirect to the review surface at once.
    body = (
      <div className={styles.list}>
        <StateNotice className={styles.message} kind="loading" message={ti('openingReview')} />
      </div>
    )
  } else if (unsupported || invalid.length || draft.length > 500) {
    body = (
      <div className={styles.list}>
        {urlWarning.length ? (
          <ListNotice>{t('invalidFilter', { filter: urlWarning.join(', ') })}</ListNotice>
        ) : null}
        {draft.length > 500 ? <ListNotice>{t('searchTooLong')}</ListNotice> : null}
        {unsupported ? (
          <ListNotice
            action={
              <Button
                variant="neutral"
                size="sm"
                onClick={() =>
                  navigate({ direction: null, addressIds: [], dateFrom: null, dateTo: null })
                }
              >
                {ti('unsupportedFiltersRemove')}
              </Button>
            }
          >
            {ti('unsupportedFilters', {
              filters: [
                state.direction ? ti('unsupportedFilter.direction') : null,
                state.addressIds.length ? ti('unsupportedFilter.address') : null,
                state.dateFrom || state.dateTo ? ti('unsupportedFilter.date') : null,
              ]
                .filter(Boolean)
                .join(', '),
            })}
          </ListNotice>
        ) : null}
      </div>
    )
  } else if (blocked) {
    body = (
      <div className={styles.list}>
        <ListEmpty
          icon="status.blocked"
          title={ti('emptyState.forbidden')}
          description={t('forbidden')}
        />
      </div>
    )
  } else if (!response || !data) {
    body = (
      <div className={styles.list} aria-busy={!failed}>
        {failed ? (
          <ListNotice
            action={
              <Button variant="neutral" size="sm" onClick={retry}>
                {t('retry')}
              </Button>
            }
          >
            {t('readError')}
          </ListNotice>
        ) : response && !data ? (
          // Core answered but cannot serve this list: a precise sentence, never a raw code.
          <ListEmpty
            icon="status.warning"
            title={ti('emptyState.unavailable')}
            description={ti(
              `listUnavailable.${
                response.availability.reason_code === 'organization_source_not_bound' ||
                response.availability.reason_code === 'record_domain_not_bound'
                  ? response.availability.reason_code
                  : 'other'
              }`
            )}
          />
        ) : (
          <>
            <p className="sr-only" role="status">
              {ti('loadingList')}
            </p>
            <div className={styles.skeletons}>
              {Array.from({ length: 8 }, (_, index) => (
                <Skeleton key={index} size="lg" />
              ))}
            </div>
          </>
        )}
      </div>
    )
  } else {
    const empty = data.items.length === 0
    const viewFacet = response.facets?.rail.find(
      (facet) => facet.key === CONTACTS_VIEW_FACETS[state.view]
    )
    // An empty view whose count Core could not establish is unknown, not "nobody".
    const unknownView =
      empty &&
      state.view !== 'all' &&
      (data.count.relation === 'unknown' || viewFacet?.count.relation === 'unknown')
    // The count stands in the header (decided 29.12.2026). The end of the list names one only when rows
    // are missing there although nothing more loads, or when Core does not know the total.
    const endCount =
      data.count.relation === 'unknown'
        ? t('countUnknown')
        : more.hasMore || data.items.length >= data.count.value
          ? null
          : ti(data.count.relation === 'exact' ? 'balance' : 'balanceAtLeast', {
              shown: data.items.length,
              total: data.count.value,
            })
    body = (
      <>
        {selectionBar}
        {bulkResult}
        {failed && stale ? (
          <ListNotice
            action={
              <Button variant="neutral" size="sm" onClick={retry}>
                {t('retry')}
              </Button>
            }
          >
            {t('refreshError')}
          </ListNotice>
        ) : null}
        {snapshotChanged ? (
          <ListNotice
            action={
              <Button variant="neutral" size="sm" onClick={retry}>
                {t('refresh')}
              </Button>
            }
          >
            {t('snapshotChanged')}
          </ListNotice>
        ) : null}
        {favouriteError ? <ListNotice>{ti('favouriteError')}</ListNotice> : null}
        {empty ? (
          <div className={styles.list}>
            <ListEmpty
              icon={unknownView ? 'status.warning' : undefined}
              title={ti(
                `emptyState.${unknownView ? 'unknown' : state.search || filterCount ? 'noMatch' : 'empty'}`
              )}
              description={
                unknownView
                  ? ti(unknownReasonKey(state.view))
                  : state.search
                    ? ti('nothingMatches', { search: state.search })
                    : filterCount
                      ? ti('emptyState.noMatchFilters')
                      : ti('nothingInView')
              }
              action={
                state.search || clearableFilters ? (
                  <>
                    {state.search ? (
                      <Button variant="neutral" size="sm" onClick={() => setDraft('')}>
                        {ti('clearSearch')}
                      </Button>
                    ) : null}
                    {clearableFilters ? (
                      <Button variant="neutral" size="sm" onClick={() => navigate(CLEARED_FILTERS)}>
                        {t('filters.clear')}
                      </Button>
                    ) : null}
                  </>
                ) : undefined
              }
            />
          </div>
        ) : (
          <ContactsTable
            data={data}
            groups={response.groups}
            mail={mailCoverage}
            mailPending={mailPending}
            mode={state.columns}
            structure={structure}
            sort={state.sort}
            order={state.order}
            serverNow={response.server_now}
            returnHref={contactsListHref(state)}
            selectedIds={selectedIds}
            favouritePendingIds={favouritePending}
            onSelect={(id, selected) => {
              const next = new Set(selectedIds)
              if (selected) next.add(id)
              else next.delete(id)
              setSelectedIds([...next])
            }}
            onQuickPeek={setQuickPeek}
            onToggleFavourite={activeIdentity ? toggleFavourite : undefined}
            onActivate={
              activeIdentity
                ? async (item) => {
                    if (!response) return
                    try {
                      await setContactActive(item.id, true)
                      await invalidateContactsV2(queryClient, response, 'lifecycle', [item.id])
                    } catch {
                      toast.error({ title: ta('error') })
                    }
                  }
                : undefined
            }
            onSort={sortBy}
            hasMore={more.hasMore}
            loadingMore={more.loading}
            onLoadMore={more.loadMore}
          />
        )}
        {more.failed ? (
          <ListNotice
            action={
              <Button variant="neutral" size="sm" onClick={more.retry}>
                {t('retry')}
              </Button>
            }
          >
            {ti('loadMoreError', { shown: data.items.length })}
          </ListNotice>
        ) : null}
        {endCount || !mailPending ? (
          <p className={`${styles.balance} ${styles.list}`}>
            {endCount}
            {!mailPending ? (
              <>
                {endCount ? ' · ' : null}
                {t(`quality.${response.coverage.quality}`)} ·{' '}
                {t(`freshness.${stale ? 'stale' : response.freshness.state}`)}
                {mailCoverage ? (
                  <>
                    {' · '}
                    <MailWindow mail={mailCoverage} form="claim" className={styles.balanceWindow} />
                  </>
                ) : null}
                {data.adjustments.map((code) => (
                  <span key={code}>
                    {' · '}
                    {ti.has(`adjustments.${code}`)
                      ? ti(`adjustments.${code}`)
                      : ti('adjustments.other')}
                  </span>
                ))}
                {' · '}
                <Button
                  variant="ghost"
                  appearance="link"
                  tone="accent"
                  flush
                  size="3xs"
                  onClick={retry}
                >
                  {t('refresh')}
                </Button>
              </>
            ) : null}
          </p>
        ) : null}
      </>
    )
  }

  // A filter dropped from a hand-edited URL is announced until dismissed, whatever the view shows.
  const urlNotice =
    urlWarning.length && !(unsupported || invalid.length) ? (
      <ListNotice
        action={
          <Button variant="ghost" size="sm" onClick={() => setUrlWarning([])}>
            {t('close')}
          </Button>
        }
      >
        {t('invalidFilter', { filter: urlWarning.join(', ') })}
      </ListNotice>
    ) : null

  return (
    <WorkspaceLayout
      scrollRegionLabel={t('listRegion')}
      header={header}
      aside={railOpen ? railPane : undefined}
      asideLabel={ti('railMain')}
    >
      <div ref={listRootRef} className={styles.root}>
        <div className={styles.main}>
          {/* The app header already names "Contacts"; this line only names another view. */}
          {state.view !== 'all' ? (
            <div className={`${styles.mobileHere} ${styles.list}`}>
              <span className={styles.hereTitle}>{viewTitle}</span>
              {headerCount && !trashView && isMailView(state.view) ? (
                <MailWindow mail={mailCoverage} form="short" className={styles.hereWindow} />
              ) : null}
              {headerCount ? (
                <span className={styles.hereCount}>
                  {headerCount.relation === 'unknown'
                    ? '?'
                    : headerCount.relation === 'lower_bound'
                      ? `${headerCount.value}+`
                      : headerCount.value}
                </span>
              ) : null}
            </div>
          ) : null}
          {urlNotice}
          {body}
        </div>
      </div>

      <Dialog
        open={Boolean(mergeContacts) && !blocked && !scopeChanged}
        onOpenChange={(open) => !open && setMergeContacts(null)}
      >
        <DialogContent title={ti('merge')} closeLabel={t('close')}>
          {mergeContacts ? (
            <MergeWorkbench
              ids={[mergeContacts[0].id, mergeContacts[1].id]}
              contacts={
                new Map(
                  mergeContacts.map((contact) => [
                    contact.id,
                    {
                      id: contact.id,
                      name: contact.display_name,
                      email: contact.primary_email ?? contact.primary_channel,
                      settled: true,
                    },
                  ])
                )
              }
              expectedVersions={Object.fromEntries(
                mergeContacts.map((contact) => [contact.id, contact.record_version])
              )}
              onCancel={() => setMergeContacts(null)}
              onMerged={() => {
                setMergeContacts(null)
                setSelectedIds([])
              }}
            />
          ) : null}
        </DialogContent>
      </Dialog>

      <Sheet open={mobileRail} onOpenChange={setMobileRail}>
        <SheetContent flush title={ti('railMain')} closeLabel={t('close')} side="left">
          {rail(() => setMobileRail(false))}
        </SheetContent>
      </Sheet>

      <Sheet open={labelsOpen} onOpenChange={setLabelsOpen}>
        <SheetContent title={ti('manageLabels')} closeLabel={t('close')} side="right">
          <LabelCatalogue
            labels={labels}
            copy={{
              title: t('labels.title'),
              create: t('labels.create'),
              name: t('labels.name'),
              color: t('labels.color'),
              save: t('labels.save'),
              cancel: t('labels.cancel'),
              rename: t('labels.rename'),
              archive: t('labels.archive'),
              restore: t('labels.restore'),
              moveUp: t('labels.moveUp'),
              moveDown: t('labels.moveDown'),
              noLabels: t('labels.empty'),
              archived: t('labels.archived'),
              loading: t('loading'),
              retry: t('retry'),
              error: t('labels.error'),
              contactUsage: t('labels.contactUsage'),
              companyUsage: t('labels.companyUsage'),
            }}
            mutations={labelMutations}
            colorName={(color) => t(`labels.colors.${color}`)}
            describeError={(error) => t(`labels.errors.${labelErrorKey(error)}`)}
            loading={labelsRead.isPending}
            error={labelsRead.error ? t('labels.error') : null}
            onRetry={() => void labelsRead.refetch()}
          />
        </SheetContent>
      </Sheet>

      <Sheet open={manageOpen} onOpenChange={setManageOpen}>
        <SheetContent title={ti('manage.title')} closeLabel={t('close')} side="right">
          <div className={styles.manage}>
            <section className={`${styles.manageSection} ${styles.columnsSection}`}>
              <h2>{ti('manageColumns')}</h2>
              <SegmentedControl
                semantics="group"
                fullWidth
                label={ti('columnsLabel')}
                value={state.columns}
                options={[
                  {
                    value: 'details',
                    label: ti('columnsDetailsShort'),
                    title: ti('columnsDetails'),
                  },
                  {
                    value: 'relationships',
                    label: ti('columnsRelationshipsShort'),
                    title: ti('columnsRelationships'),
                  },
                ]}
                onValueChange={showColumns}
              />
            </section>
            <section className={styles.manageSection}>
              <h2>{ti('manage.export')}</h2>
              <ContactsExport
                scope="query"
                selectedIds={[]}
                total={total}
                start={async () => ({ jobId: '' })}
                readProgress={async () => ({
                  status: 'failed',
                  completed: 0,
                  total,
                  error: t('export.error'),
                })}
                download={downloadExport}
                formatLabel={t('export.format')}
                exportLabel={t('export.start')}
                downloadLabel={t('export.download')}
                progressLabel={(completed, count) =>
                  t('export.progress', { completed, total: count ?? '?' })
                }
                errorLabel={t('export.error')}
              />
            </section>
            <section className={styles.manageSection}>
              <h2>{ti('manage.preferences')}</h2>
              {preferencesRead.isPending ? (
                <div className={styles.skeletons} role="status" aria-label={t('loading')}>
                  <Skeleton size="lg" />
                  <Skeleton size="lg" />
                  <Skeleton size="lg" />
                </div>
              ) : null}
              {preferencesRead.error ? (
                <StateNotice
                  kind="error"
                  message={t('preferences.error')}
                  action={{ label: t('retry'), onAction: () => void preferencesRead.refetch() }}
                />
              ) : null}
              {preferencesRead.data ? (
                <ContactsPreferences
                  key={preferencesRead.data.record_version}
                  value={preferencesValue(preferencesRead.data)}
                  choices={preferencesRead.data.choices ?? 'schema_pending'}
                  save={async (value) => {
                    await updateContactsV2Preferences({
                      ...preferencesRead.data!,
                      quiet_after_days: value.quietAfterDays,
                      sort_key: value.sort,
                      group_key: value.group,
                      page_size: value.pageSize,
                      rail_state: value.rail,
                    })
                    await invalidatePersonal('preferences')
                  }}
                />
              ) : null}
            </section>
            <section className={styles.manageSection}>
              <Button
                variant="secondary"
                onClick={() => {
                  setManageOpen(false)
                  setLabelsOpen(true)
                }}
              >
                {ti('manage.labels')}
              </Button>
            </section>
          </div>
        </SheetContent>
      </Sheet>

      <Sheet open={createOpen} onOpenChange={setCreateOpen}>
        <SheetContent title={ti('create.title')} closeLabel={t('close')} side="right">
          <CreateContactForm
            onCancel={() => setCreateOpen(false)}
            onCreated={async (id) => {
              setCreateOpen(false)
              const current = response ?? null
              if (current)
                await invalidateContactsV2(queryClient, current, 'identity', id ? [id] : [])
              else {
                await queryClient.invalidateQueries({ queryKey: ['contacts-v2'] })
                await queryClient.invalidateQueries({ queryKey: ['contacts-v2-probe'] })
              }
              if (id)
                router.push(
                  `/contacts/${encodeURIComponent(id)}?return=${encodeURIComponent(contactsListHref(state))}`
                )
            }}
          />
        </SheetContent>
      </Sheet>

      {state.peekContactId ? (
        <ContactPeek
          id={state.peekContactId}
          identity={identity}
          returnHref={contactsListHref({ ...state, peekContactId: null })}
          onClose={() => setQuickPeek(null)}
        />
      ) : null}
    </WorkspaceLayout>
  )
}
