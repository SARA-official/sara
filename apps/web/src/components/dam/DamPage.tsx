'use client'

import { useFormatter, useLocale, useTranslations } from 'next-intl'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  assetsAPI,
  AssetDetail,
  AssetListItem,
  AssetTypeFilter,
  AssetDuplicateMatch,
  AssetDuplicateReference,
  InitUploadResponse,
  checkAssetDuplicates,
  type LinkTarget,
  type LinkableEntityType,
} from '@/lib/api/assets'
import { getSupabaseUrl, rewriteStorageUrl } from '@/lib/api-config'
import { supabase } from '@/lib/supabase/client'
import { cn } from '@/lib/utils'
import { getActiveWorkspaceId, ACTIVE_WORKSPACE_CHANGE_EVENT } from '@/lib/active-workspace'
import { useAuth, getTenantId } from '@/lib/supabase/auth-context'
import {
  AlertDialog,
  AlertDialogContent,
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogFooter,
  DrawerHeader,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Field,
  Input,
  Label,
  MobileDrawer,
  PageHeader,
  Progress,
  SearchField,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetContent,
  Textarea,
  ToastAction,
  useToast,
} from '@/design-system'
import { useNarrowViewport } from '@/design-system/utilities'
import { DamQuickLook } from './DamQuickLook'
import { DamDesktopPresentation } from './DamDesktopPresentation'
import { DamFilterChip, DamFilterGroup } from './DamFilterGroup'
import { DamMobilePresentation } from './DamMobilePresentation'
import { DamDesktopLibrary, type DamDesktopLibraryProps } from './DamDesktopLibrary'
import {
  DamDetailInspector,
  type DamDetailInspectorProps,
  type DamDetailDraft,
} from './DamDetailInspector'
import styles from './DamPage.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type UploadFormState = {
  title: string
  description: string
  readOnly: boolean
  noAiUsage: boolean
  entityType: string
  entityId: string
}

type UploadEntry = {
  id: string
  file: File
  status:
    | 'queued'
    | 'checking'
    | 'preparing'
    | 'uploading'
    | 'finalizing'
    | 'placing'
    | 'needs-choice'
    | 'complete'
    | 'failed'
  progress: number | null
  error?: string
  duplicateMatches?: AssetDuplicateMatch[]
  duplicateCheckUnavailable?: boolean
  duplicateOf?: AssetDuplicateReference | null
  uploadedAssetId?: string
}

type DetailDraft = DamDetailDraft

type ViewMode = 'list' | 'grid'
type SortField = 'title' | 'updated' | 'type'
type SortDirection = 'asc' | 'desc'

type LinkedContext = {
  entityType: string
  entityId: string
}

type DeleteIntent =
  | {
      kind: 'asset'
      assetId: string
      label: string
    }
  | {
      kind: 'version'
      assetId: string
      versionNumber: number
      label: string
    }
  | {
      kind: 'bulk'
      assetIds: string[]
    }
  | null

type DamQuerySubject = { tenantId: string; userId: string }
class DamQueryScopeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DamQueryScopeError'
  }
}
type DamListFilters = {
  search?: string
  type?: AssetTypeFilter
  dateFrom?: string
  folderId?: string
  entityType?: string
  entityId?: string
}

const EMPTY_SELECTED_ASSET_IDS = new Set<string>()

const damQueryKeys = {
  scope: (subject: DamQuerySubject) => ['dam', subject.tenantId, subject.userId] as const,
  assets: (subject: DamQuerySubject) => [...damQueryKeys.scope(subject), 'assets'] as const,
  list: (subject: DamQuerySubject, filters: DamListFilters) =>
    [...damQueryKeys.assets(subject), filters] as const,
  folders: (subject: DamQuerySubject) => [...damQueryKeys.scope(subject), 'folders'] as const,
  details: (subject: DamQuerySubject) => [...damQueryKeys.scope(subject), 'detail'] as const,
  detail: (subject: DamQuerySubject, assetId: string) =>
    [...damQueryKeys.details(subject), assetId] as const,
}

const DEFAULT_UPLOAD_STATE: UploadFormState = {
  title: '',
  description: '',
  readOnly: false,
  noAiUsage: false,
  entityType: '',
  entityId: '',
}

function replaceAssetQueryParam(assetId: string | null): void {
  if (typeof window === 'undefined') return

  const url = new URL(window.location.href)
  if (assetId) {
    url.searchParams.set('asset', assetId)
  } else {
    url.searchParams.delete('asset')
  }

  const nextUrl = `${url.pathname}${url.search}${url.hash}`
  const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`
  if (nextUrl !== currentUrl) {
    window.history.replaceState(window.history.state, '', nextUrl)
  }
}

const TYPE_OPTIONS: Array<{ value: '' | AssetTypeFilter }> = [
  { value: '' },
  { value: 'image' },
  { value: 'document' },
  { value: 'audio' },
  { value: 'video' },
  { value: 'other' },
]

type AddedPreset = '' | 'week' | 'month' | 'year'

function addedDateFrom(preset: Exclude<AddedPreset, ''>, now = new Date()): string {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  if (preset === 'week') start.setDate(start.getDate() - 6)
  if (preset === 'month') start.setDate(start.getDate() - 29)
  if (preset === 'year') start.setMonth(0, 1)
  return start.toISOString()
}

function toNumber(value: number | string | null | undefined): number {
  if (value === null || value === undefined) return 0
  if (typeof value === 'number') return value
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function formatBytes(value: number | string | null | undefined): string {
  const bytes = toNumber(value)
  if (!bytes) return '0 B'

  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let size = bytes
  let idx = 0

  while (size >= 1024 && idx < units.length - 1) {
    size /= 1024
    idx += 1
  }

  const formatted = size >= 10 || idx === 0 ? size.toFixed(0) : size.toFixed(1)
  return `${formatted} ${units[idx]}`
}

function formatDate(value: string, locale: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return formatDisplayStamp(locale, date, undefined, { style: STAMP.full, plain: true })
}

function formatShortDate(value: string, locale: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleDateString(locale, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
}

function formatCompactDate(value: string, locale: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleDateString(locale, {
    month: 'short',
    day: 'numeric',
  })
}

function compactId(value: string): string {
  if (!value) return value
  return value.length <= 10 ? value : `${value.slice(0, 8)}...`
}

function detectType(asset: AssetListItem | AssetDetail): AssetTypeFilter | 'other' {
  return asset.type || 'other'
}

function assetTitle(asset: AssetListItem | AssetDetail): string {
  const value = (asset.title || '').trim()
  return value || asset.original_filename
}

async function uploadWithSignedUrl(
  init: InitUploadResponse,
  file: File,
  onProgress?: (loaded: number, total: number) => void
): Promise<void> {
  const contentType = file.type || 'application/octet-stream'
  const client = supabase()
  const storage = client.storage.from(init.bucket)

  if (onProgress) {
    const configuredStorageUrl = new URL(getSupabaseUrl())
    const uploadUrl = new URL(init.signed_upload_url, configuredStorageUrl)
    uploadUrl.protocol = configuredStorageUrl.protocol
    uploadUrl.host = configuredStorageUrl.host
    const requestUrl = rewriteStorageUrl(uploadUrl.toString()) || uploadUrl.toString()
    await new Promise<void>((resolve, reject) => {
      const request = new XMLHttpRequest()
      request.open('PUT', requestUrl)
      request.upload.onprogress = (event) => {
        if (event.lengthComputable) onProgress(event.loaded, event.total)
      }
      request.onload = () => {
        if (request.status >= 200 && request.status < 300) {
          resolve()
        } else {
          reject(new Error(`Upload failed: ${request.status} ${request.statusText}`))
        }
      }
      request.onerror = () => reject(new Error('Upload network error'))
      request.onabort = () => reject(new Error('Upload was interrupted'))
      request.send(file)
    })
    return
  }

  if (init.signed_upload_token && typeof storage.uploadToSignedUrl === 'function') {
    const { error } = await storage.uploadToSignedUrl(
      init.storage_path,
      init.signed_upload_token,
      file,
      { contentType }
    )

    if (error) throw new Error(error.message || 'Failed to upload file')
    return
  }

  const response = await fetch(init.signed_upload_url, {
    method: 'PUT',
    headers: { 'content-type': contentType },
    body: file,
  })

  if (!response.ok) {
    throw new Error(`Upload failed: ${response.status} ${response.statusText}`)
  }
}

interface DamPageProps {
  atomicContextEnabled?: boolean
  initialEntityType?: string
  initialEntityId?: string
  initialUploadOpen?: boolean
}

export function DamPage({
  atomicContextEnabled = false,
  initialEntityType = '',
  initialEntityId = '',
  initialUploadOpen = false,
}: DamPageProps) {
  const locale = useLocale()
  const formatter = useFormatter()
  const t = useTranslations('dam')
  const { toast } = useToast()
  const { user, loading: authLoading } = useAuth()
  const queryClient = useQueryClient()
  const [workspaceRevision, setWorkspaceRevision] = useState(0)
  const activeWorkspaceIdRef = useRef<string | null>(null)
  const tenantId = useMemo(() => {
    if (!user?.id) return null
    const activeWorkspaceId = getActiveWorkspaceId(user.id)
    if (activeWorkspaceId) return activeWorkspaceId
    try {
      return getTenantId(user)
    } catch {
      return null
    }
  }, [user, workspaceRevision])
  const querySubject = useMemo(
    () => (user?.id && tenantId ? { tenantId, userId: user.id } : null),
    [tenantId, user?.id]
  )
  const queryScope = querySubject ?? { tenantId: '', userId: '' }
  const selectionScopeKey = JSON.stringify([queryScope.tenantId, queryScope.userId])
  const selectedScopeKeyRef = useRef(selectionScopeKey)
  const currentUserRef = useRef(user)
  currentUserRef.current = user
  const currentQuerySubjectRef = useRef(querySubject)
  currentQuerySubjectRef.current = querySubject
  const assertQueryScope = useCallback(
    (expected: DamQuerySubject) => {
      const currentUser = currentUserRef.current
      const currentSubject = currentQuerySubjectRef.current
      if (
        !currentUser?.id ||
        currentUser.id !== expected.userId ||
        !currentSubject ||
        currentSubject.tenantId !== expected.tenantId ||
        currentSubject.userId !== expected.userId
      ) {
        throw new DamQueryScopeError(t('errors.unexpected'))
      }

      const activeWorkspaceId = getActiveWorkspaceId(currentUser.id)
      let currentTenantId = activeWorkspaceId
      if (!currentTenantId) {
        try {
          currentTenantId = getTenantId(currentUser)
        } catch {
          currentTenantId = null
        }
      }
      if (currentTenantId !== expected.tenantId) {
        throw new DamQueryScopeError(t('errors.unexpected'))
      }
    },
    [t]
  )
  const listPaneRef = useRef<HTMLElement | null>(null)
  const listScrollRef = useRef<HTMLDivElement | null>(null)
  const desktopLoadMoreRef = useRef<HTMLDivElement | null>(null)
  const mobileLoadMoreRef = useRef<HTMLDivElement | null>(null)
  const loadingMoreRef = useRef(false)

  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')
  const [typeFilter, setTypeFilter] = useState<'' | AssetTypeFilter>('')
  const [addedFilter, setAddedFilter] = useState<{ preset: AddedPreset; dateFrom?: string }>({
    preset: '',
  })
  const selectAddedPreset = (preset: AddedPreset) =>
    setAddedFilter(preset ? { preset, dateFrom: addedDateFrom(preset) } : { preset })
  const [viewMode, setViewMode] = useState<ViewMode>('list')
  const [sortField, setSortField] = useState<SortField | null>(null)
  const [sortDirection, setSortDirection] = useState<SortDirection | null>(null)
  const [selectedFolderId, setSelectedFolderId] = useState<string>('')
  const [linkedContext, setLinkedContext] = useState<LinkedContext | null>(() =>
    initialEntityType && initialEntityId
      ? { entityType: initialEntityType, entityId: initialEntityId }
      : null
  )
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [createFolderOpen, setCreateFolderOpen] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [newFolderParent, setNewFolderParent] = useState('')
  const createFolderScopeKeyRef = useRef(selectionScopeKey)
  const createFolderActive =
    createFolderOpen && createFolderScopeKeyRef.current === selectionScopeKey
  const openCreateFolder = () => {
    createFolderScopeKeyRef.current = selectionScopeKey
    setNewFolderName('')
    setNewFolderParent('')
    setCreateFolderOpen(true)
  }
  const closeCreateFolder = useCallback(() => {
    setCreateFolderOpen(false)
    setNewFolderName('')
    setNewFolderParent('')
  }, [])
  const closeFilters = () => {
    setFiltersOpen(false)
    closeCreateFolder()
  }
  const [storedSelectedAssetIds, setSelectedAssetIds] = useState<Set<string>>(new Set())
  const selectedAssetIds =
    selectedScopeKeyRef.current === selectionScopeKey
      ? storedSelectedAssetIds
      : EMPTY_SELECTED_ASSET_IDS
  const [bulkTagInput, setBulkTagInput] = useState('')
  const [bulkFolderId, setBulkFolderId] = useState('')

  const [uploadOpen, setUploadOpen] = useState(initialUploadOpen)
  const [uploading, setUploading] = useState(false)
  const [uploadQueue, setUploadQueue] = useState<UploadEntry[]>([])
  const [duplicateQuestion, setDuplicateQuestion] = useState<{
    entryId: string
    postUpload: boolean
  } | null>(null)
  const duplicateDeleteTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  useEffect(
    () => () => {
      for (const timer of duplicateDeleteTimersRef.current.values()) clearTimeout(timer)
      duplicateDeleteTimersRef.current.clear()
    },
    []
  )
  const [fileDragActive, setFileDragActive] = useState(false)
  const dragDepthRef = useRef(0)
  const [uploadForm, setUploadForm] = useState<UploadFormState>(() => ({
    ...DEFAULT_UPLOAD_STATE,
    entityType: initialEntityType,
    entityId: initialEntityId,
  }))

  const [detailAssetId, setDetailAssetId] = useState<string | null>(null)
  const [storedInspectorShortcut, setInspectorShortcut] = useState<{
    assetId: string
    scopeKey: string
    kind: 'title' | 'version'
    requestId: number
    menuClosed: boolean
  } | null>(null)
  const inspectorShortcutSequence = useRef(0)
  const suppressMenuReturnFocusRef = useRef<{ assetId: string; requestId: number } | null>(null)
  const currentMoveViewRef = useRef({ detailAssetId, selectedFolderId })
  currentMoveViewRef.current = { detailAssetId, selectedFolderId }
  const detailDraftAssetIdRef = useRef<string | null>(null)
  const [detailSaving, setDetailSaving] = useState(false)
  const [storedDeleteIntent, setDeleteIntent] = useState<DeleteIntent>(null)
  const deleteIntent = selectedScopeKeyRef.current === selectionScopeKey ? storedDeleteIntent : null
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [detailDraft, setDetailDraft] = useState<DetailDraft>({
    title: '',
    description: '',
    tagsCsv: '',
    readOnly: false,
    noAiUsage: false,
  })

  const [versionFile, setVersionFile] = useState<File | null>(null)
  const [versionUploading, setVersionUploading] = useState(false)
  const phoneDrawer = useNarrowViewport()
  const [isDesktopInspector, setIsDesktopInspector] = useState(false)
  const [isDesktopViewport, setIsDesktopViewport] = useState(false)
  const isDesktopViewportRef = useRef(isDesktopViewport)
  isDesktopViewportRef.current = isDesktopViewport
  const inspectorShortcut =
    storedInspectorShortcut?.scopeKey === selectionScopeKey &&
    storedInspectorShortcut.assetId === detailAssetId &&
    isDesktopViewport
      ? storedInspectorShortcut
      : null
  const [isNarrowViewport, setIsNarrowViewport] = useState(false)
  const [isTabletViewport, setIsTabletViewport] = useState(false)
  const [knowledgeExpandedAssetId, setKnowledgeExpandedAssetId] = useState<string | null>(null)
  const [quickLookOpen, setQuickLookOpen] = useState(false)

  useEffect(() => {
    if (!user?.id) return
    activeWorkspaceIdRef.current = getActiveWorkspaceId(user.id)
    const syncWorkspace = () => {
      const activeWorkspaceId = getActiveWorkspaceId(user.id)
      if (activeWorkspaceId === activeWorkspaceIdRef.current) return
      activeWorkspaceIdRef.current = activeWorkspaceId
      setWorkspaceRevision((revision) => revision + 1)
    }
    const handleWorkspaceChange = (event: Event) => {
      const detail = (event as CustomEvent<{ userId?: string }>).detail
      if (detail?.userId === user.id) syncWorkspace()
    }
    window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, handleWorkspaceChange)
    window.addEventListener('storage', syncWorkspace)
    return () => {
      window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, handleWorkspaceChange)
      window.removeEventListener('storage', syncWorkspace)
    }
  }, [user?.id])

  useEffect(() => {
    if (typeof window === 'undefined') return

    const inspectorMedia = window.matchMedia('(min-width: 1280px)')
    const desktopMedia = window.matchMedia('(min-width: 1024px)')
    const knowledgeDisclosureMedia = window.matchMedia('(max-width: 639px)')
    const sync = () => {
      setIsDesktopInspector(inspectorMedia.matches)
      setIsDesktopViewport(desktopMedia.matches)
      setIsNarrowViewport(knowledgeDisclosureMedia.matches)
      if (!knowledgeDisclosureMedia.matches) setFiltersOpen(false)
      setIsTabletViewport(!desktopMedia.matches && !knowledgeDisclosureMedia.matches)
    }
    sync()
    inspectorMedia.addEventListener('change', sync)
    desktopMedia.addEventListener('change', sync)
    knowledgeDisclosureMedia.addEventListener('change', sync)

    return () => {
      inspectorMedia.removeEventListener('change', sync)
      desktopMedia.removeEventListener('change', sync)
      knowledgeDisclosureMedia.removeEventListener('change', sync)
    }
  }, [])

  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput.trim()), 250)
    return () => clearTimeout(t)
  }, [searchInput])

  const getPageLimit = useCallback(() => {
    const panelHeight =
      typeof window !== 'undefined' && window.innerWidth < 1024
        ? window.innerHeight - 220
        : (listPaneRef.current?.clientHeight ?? 0)
    if (panelHeight <= 0) return 20

    const compact =
      typeof document !== 'undefined' &&
      document.documentElement.getAttribute('data-density') === 'compact'
    const measuredRowHeight = listScrollRef.current
      ?.querySelector('[data-dam-row]')
      ?.getBoundingClientRect().height
    const rowHeight = measuredRowHeight || (compact ? 96 : 132)
    const listHeight = Math.max(0, panelHeight - 120)
    return Math.min(100, Math.max(20, Math.ceil(listHeight / rowHeight) + 10))
  }, [])

  const listFilters = useMemo<DamListFilters>(
    () => ({
      search: search || undefined,
      type: typeFilter || undefined,
      dateFrom: addedFilter.dateFrom,
      folderId: selectedFolderId || undefined,
      entityType: linkedContext?.entityType || undefined,
      entityId: linkedContext?.entityId || undefined,
    }),
    [
      addedFilter.dateFrom,
      linkedContext?.entityId,
      linkedContext?.entityType,
      search,
      selectedFolderId,
      typeFilter,
    ]
  )

  const listQuery = useInfiniteQuery({
    queryKey: damQueryKeys.list(queryScope, listFilters),
    queryFn: async ({ pageParam }) => {
      if (!querySubject) throw new DamQueryScopeError(t('errors.unexpected'))
      assertQueryScope(querySubject)
      const page = await assetsAPI.listAssets(
        {
          cursor: pageParam || undefined,
          limit: getPageLimit(),
          type: listFilters.type,
          date_from: listFilters.dateFrom,
          folder_id: listFilters.folderId,
          entity_type: listFilters.entityType,
          entity_id: listFilters.entityId,
          search: listFilters.search,
        },
        querySubject
      )
      assertQueryScope(querySubject)
      return page
    },
    enabled: Boolean(querySubject && !authLoading),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.next_cursor || undefined,
    staleTime: 0,
    retry: false,
    placeholderData: (previousData, previousQuery) => {
      if (!querySubject) return undefined
      const previousKey = previousQuery?.queryKey
      return previousKey?.[0] === 'dam' &&
        previousKey[1] === querySubject.tenantId &&
        previousKey[2] === querySubject.userId
        ? previousData
        : undefined
    },
  })
  const {
    data: listData,
    error: listQueryError,
    refetch: refetchListQuery,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    isPending: isListPending,
    isSuccess: isListSuccess,
    isFetching: isListFetching,
    isPlaceholderData,
    dataUpdatedAt: listDataUpdatedAt,
  } = listQuery
  const items = listData?.pages.flatMap((page) => page.items) ?? []
  const nextCursor = isPlaceholderData ? null : listData?.pages.at(-1)?.next_cursor || null
  const isLoading = authLoading || Boolean(querySubject && isListPending && !listData)
  const isLoadingMore = isFetchingNextPage
  const isListSettled = isListSuccess && !isPlaceholderData && !isListFetching
  const listError = listQueryError
    ? listQueryError instanceof Error
      ? listQueryError.message
      : t('errors.unexpected')
    : user && !querySubject
      ? t('errors.unexpected')
      : null

  const foldersQuery = useQuery({
    queryKey: damQueryKeys.folders(queryScope),
    queryFn: async () => {
      if (!querySubject) throw new DamQueryScopeError(t('errors.unexpected'))
      const readFolderPage = async () => {
        assertQueryScope(querySubject)
        const page = await assetsAPI.listFolders(querySubject)
        assertQueryScope(querySubject)
        return page
      }
      const createDefaultFolder = async (input: Parameters<typeof assetsAPI.createFolder>[0]) => {
        assertQueryScope(querySubject)
        await assetsAPI.createFolder(input, querySubject)
        assertQueryScope(querySubject)
      }
      let response = await readFolderPage()
      let nextFolders = response.items || []

      const findFolder = (name: string, parentId: string | null = null) =>
        nextFolders.find(
          (folder) =>
            folder.name.trim().toLowerCase() === name && (folder.parent_id || null) === parentId
        ) || null

      let created = false
      let userRoot = findFolder('user', null)
      let aiRoot = findFolder('ai-employees', null)

      if (!userRoot) {
        try {
          await createDefaultFolder({ name: 'User' })
          created = true
        } catch (error) {
          if (error instanceof DamQueryScopeError) throw error
          // Keep Files page usable if the folder appears concurrently.
        }
      }

      if (!aiRoot) {
        try {
          await createDefaultFolder({ name: 'AI-Employees' })
          created = true
        } catch (error) {
          if (error instanceof DamQueryScopeError) throw error
          // Keep Files page usable if the folder appears concurrently.
        }
      }

      if (created) {
        response = await readFolderPage()
        nextFolders = response.items || []
        userRoot = findFolder('user', null)
        aiRoot = findFolder('ai-employees', null)
      }

      if (userRoot && !findFolder('user-notes', userRoot.id)) {
        try {
          await createDefaultFolder({ name: 'User-Notes', parent_id: userRoot.id })
          created = true
        } catch (error) {
          if (error instanceof DamQueryScopeError) throw error
          // Keep Files page usable if the folder appears concurrently.
        }
      }

      if (aiRoot && !findFolder('ai-employee-notes', aiRoot.id)) {
        try {
          await createDefaultFolder({
            name: 'AI-Employee-Notes',
            parent_id: aiRoot.id,
          })
          created = true
        } catch (error) {
          if (error instanceof DamQueryScopeError) throw error
          // Keep Files page usable if the folder appears concurrently.
        }
      }

      if (created) {
        response = await readFolderPage()
        nextFolders = response.items || []
      }

      assertQueryScope(querySubject)
      return nextFolders
    },
    enabled: Boolean(querySubject && listData),
    staleTime: 0,
    retry: false,
  })
  const folders = foldersQuery.data ?? []

  const detailQuery = useQuery({
    queryKey: damQueryKeys.detail(queryScope, detailAssetId ?? ''),
    queryFn: async () => {
      if (!querySubject) throw new DamQueryScopeError(t('errors.unexpected'))
      assertQueryScope(querySubject)
      const detail = await assetsAPI.getAsset(detailAssetId!, querySubject)
      assertQueryScope(querySubject)
      return detail
    },
    enabled: Boolean(querySubject && !authLoading && detailAssetId),
    staleTime: 15_000,
    retry: false,
  })
  const detailAsset = detailQuery.data ?? null
  const detailLoading = Boolean(detailAssetId) && detailQuery.isPending && !detailQuery.data
  const fetchAssetDetail = useCallback(
    (assetId: string) => {
      if (!querySubject) return Promise.reject(new DamQueryScopeError(t('errors.unexpected')))
      return queryClient.fetchQuery({
        queryKey: damQueryKeys.detail(querySubject, assetId),
        queryFn: async () => {
          assertQueryScope(querySubject)
          const detail = await assetsAPI.getAsset(assetId, querySubject)
          assertQueryScope(querySubject)
          return detail
        },
        staleTime: 0,
        retry: false,
      })
    },
    [assertQueryScope, queryClient, querySubject, t]
  )

  const loadAssets = useCallback(
    async (reset: boolean): Promise<AssetListItem[]> => {
      if (reset) {
        setSelectedAssetIds(new Set())
        if (listScrollRef.current) listScrollRef.current.scrollTop = 0
        const result = await refetchListQuery()
        return result.data?.pages.flatMap((page) => page.items) ?? []
      }
      if (!hasNextPage || loadingMoreRef.current || isFetchingNextPage || isPlaceholderData) {
        return []
      }

      loadingMoreRef.current = true
      try {
        const result = await fetchNextPage()
        return result.data?.pages.at(-1)?.items ?? []
      } finally {
        loadingMoreRef.current = false
      }
    },
    [fetchNextPage, hasNextPage, isFetchingNextPage, isPlaceholderData, refetchListQuery]
  )

  const invalidateAssetReads = useCallback(
    async (throwOnError = false) => {
      if (!querySubject) return
      await Promise.all([
        queryClient.invalidateQueries(
          { queryKey: damQueryKeys.assets(querySubject) },
          { throwOnError }
        ),
        queryClient.invalidateQueries(
          { queryKey: damQueryKeys.folders(querySubject) },
          { throwOnError }
        ),
        queryClient.invalidateQueries(
          { queryKey: damQueryKeys.details(querySubject) },
          { throwOnError }
        ),
      ])
    },
    [queryClient, querySubject]
  )

  const refreshList = useCallback(
    async (throwOnError = false) => {
      await invalidateAssetReads(throwOnError)
    },
    [invalidateAssetReads]
  )

  useEffect(() => {
    const scopeChanged = selectedScopeKeyRef.current !== selectionScopeKey
    selectedScopeKeyRef.current = selectionScopeKey
    setSelectedAssetIds(new Set())
    if (scopeChanged) setDeleteIntent(null)
    if (scopeChanged) {
      setFiltersOpen(false)
      setInspectorShortcut(null)
      setVersionFile(null)
      setBulkTagInput('')
      setBulkFolderId('')
      suppressMenuReturnFocusRef.current = null
    }
    if (createFolderScopeKeyRef.current !== selectionScopeKey) {
      createFolderScopeKeyRef.current = selectionScopeKey
      closeCreateFolder()
    }
    if (listScrollRef.current) listScrollRef.current.scrollTop = 0
  }, [closeCreateFolder, listFilters, selectionScopeKey])

  useEffect(() => {
    if (
      !detailAsset ||
      !detailAssetId ||
      detailAsset.id !== detailAssetId ||
      detailDraftAssetIdRef.current === detailAssetId
    ) {
      return
    }
    detailDraftAssetIdRef.current = detailAssetId
    setDetailDraft({
      title: detailAsset.title || '',
      description: detailAsset.description || '',
      tagsCsv: (detailAsset.tags || []).map((tag) => tag.name).join(', '),
      readOnly: Boolean(detailAsset.read_only),
      noAiUsage: Boolean(detailAsset.no_ai_usage),
    })
  }, [detailAsset, detailAssetId])

  useEffect(() => {
    if (!detailQuery.error || !detailAssetId || detailQuery.data) return
    toast({
      variant: 'destructive',
      title: t('errors.loadDetails'),
      description:
        detailQuery.error instanceof Error ? detailQuery.error.message : t('errors.unexpected'),
    })
    const failedAssetId = detailAssetId
    setDetailAssetId(null)
    const currentAssetId =
      typeof window !== 'undefined'
        ? new URLSearchParams(window.location.search).get('asset')
        : null
    if (currentAssetId === failedAssetId) replaceAssetQueryParam(null)
  }, [detailAssetId, detailQuery.data, detailQuery.error, t, toast])

  const prefetchAssetDetails = useCallback(
    (assetId: string) => {
      if (!querySubject) return
      void queryClient.prefetchQuery({
        queryKey: damQueryKeys.detail(querySubject, assetId),
        queryFn: async () => {
          assertQueryScope(querySubject)
          const detail = await assetsAPI.getAsset(assetId, querySubject)
          assertQueryScope(querySubject)
          return detail
        },
        staleTime: 15_000,
        retry: false,
      })
    },
    [assertQueryScope, queryClient, querySubject]
  )
  const updateDetailCache = useCallback(
    (asset: AssetDetail) => {
      if (querySubject) {
        queryClient.setQueryData(damQueryKeys.detail(querySubject, asset.id), asset)
      }
    },
    [queryClient, querySubject]
  )

  const [linkBusyKey, setLinkBusyKey] = useState<string | null>(null)
  const changeDetailLink = useCallback(
    async (
      operation: 'link' | 'unlink',
      link: { entity_type: LinkableEntityType; entity_id: string; label: string }
    ) => {
      if (!detailAsset || !querySubject) return
      const key = `${link.entity_type}:${link.entity_id}`
      setLinkBusyKey(key)
      try {
        assertQueryScope(querySubject)
        const updated =
          operation === 'link'
            ? await assetsAPI.addEntityLink(detailAsset.id, link, querySubject)
            : await assetsAPI.removeEntityLink(detailAsset.id, link, querySubject)
        assertQueryScope(querySubject)
        updateDetailCache(updated)
        void queryClient.invalidateQueries({ queryKey: ['dam-asset-history', detailAsset.id] })
        toast({
          title: t(operation === 'link' ? 'links.added' : 'links.removed', { name: link.label }),
        })
      } catch (error) {
        toast({
          variant: 'destructive',
          title: t('links.failed'),
          description: error instanceof Error ? error.message : t('errors.unexpected'),
        })
      } finally {
        setLinkBusyKey(null)
      }
    },
    [assertQueryScope, detailAsset, queryClient, querySubject, t, toast, updateDetailCache]
  )

  const openDetails = useCallback((assetId: string, options: { syncUrl?: boolean } = {}) => {
    setInspectorShortcut(null)
    suppressMenuReturnFocusRef.current = null
    if (currentMoveViewRef.current.detailAssetId !== assetId) setVersionFile(null)
    if (options.syncUrl !== false) replaceAssetQueryParam(assetId)
    setDetailAssetId(assetId)
  }, [])

  const closeDetails = useCallback((options: { syncUrl?: boolean } = {}) => {
    setInspectorShortcut(null)
    suppressMenuReturnFocusRef.current = null
    if (options.syncUrl !== false) replaceAssetQueryParam(null)
    setDetailAssetId(null)
    detailDraftAssetIdRef.current = null
    setQuickLookOpen(false)
    setVersionFile(null)
  }, [])

  const openInspectorShortcut = useCallback(
    (assetId: string, kind: 'title' | 'version') => {
      if (!isDesktopViewport || !querySubject) return
      openDetails(assetId)
      const requestId = ++inspectorShortcutSequence.current
      suppressMenuReturnFocusRef.current = { assetId, requestId }
      setInspectorShortcut({
        assetId,
        scopeKey: selectionScopeKey,
        kind,
        requestId,
        menuClosed: false,
      })
    },
    [isDesktopViewport, openDetails, querySubject, selectionScopeKey]
  )

  const handleInspectorShortcut = useCallback((requestId: number) => {
    setInspectorShortcut((current) => (current?.requestId === requestId ? null : current))
  }, [])

  const selectFolder = useCallback(
    (folderId: string) => {
      if (folderId === selectedFolderId) return
      closeDetails()
      setSelectedFolderId(folderId)
    },
    [closeDetails, selectedFolderId]
  )

  useEffect(() => {
    if (typeof window === 'undefined') return

    const openAssetFromUrl = () => {
      const assetId = new URLSearchParams(window.location.search).get('asset')
      if (assetId) {
        void openDetails(assetId, { syncUrl: false })
      } else {
        closeDetails({ syncUrl: false })
      }
    }

    openAssetFromUrl()
    window.addEventListener('popstate', openAssetFromUrl)
    return () => window.removeEventListener('popstate', openAssetFromUrl)
  }, [closeDetails, openDetails])

  const updateUploadEntry = useCallback((id: string, updates: Partial<UploadEntry>) => {
    setUploadQueue((entries) =>
      entries.map((entry) => (entry.id === id ? { ...entry, ...updates } : entry))
    )
  }, [])

  const addUploadFiles = useCallback((files: FileList | File[]) => {
    const selectedFiles = Array.from(files)
    if (selectedFiles.length === 0) return

    setUploadQueue((entries) => [
      ...entries,
      ...selectedFiles.map((file) => ({
        id: crypto.randomUUID(),
        file,
        status: 'queued' as const,
        progress: null,
      })),
    ])
    setUploadOpen(true)
  }, [])
  const handleUpload = useCallback(
    async (approvedEntryId?: string) => {
      const pendingEntries = uploadQueue.filter(
        (entry) =>
          entry.status === 'queued' ||
          (entry.id === approvedEntryId && entry.status === 'needs-choice')
      )
      if (pendingEntries.length === 0) return

      setUploading(true)
      let succeeded = 0
      let failed = 0
      let placementFailed = 0
      let pausedForChoice = false

      for (const entry of pendingEntries) {
        const { file } = entry
        updateUploadEntry(entry.id, { status: 'checking', progress: null, error: undefined })

        try {
          let duplicateCheckUnavailable = false
          if (entry.id !== approvedEntryId) {
            try {
              const duplicateCheck = await checkAssetDuplicates(file)
              if (duplicateCheck.status === 'unavailable') {
                duplicateCheckUnavailable = true
              } else if (duplicateCheck.matches.length > 0) {
                updateUploadEntry(entry.id, {
                  status: 'needs-choice',
                  duplicateMatches: duplicateCheck.matches,
                })
                setDuplicateQuestion({ entryId: entry.id, postUpload: false })
                pausedForChoice = true
                break
              } else if (duplicateCheck.matches_count > 0) {
                duplicateCheckUnavailable = true
              }
            } catch {
              duplicateCheckUnavailable = true
            }
          }
          if (duplicateCheckUnavailable) {
            updateUploadEntry(entry.id, { duplicateCheckUnavailable: true })
          }
          updateUploadEntry(entry.id, { status: 'preparing' })

          const init = await assetsAPI.initUpload({
            filename: file.name,
            mime: file.type || 'application/octet-stream',
            size: file.size,
            title: uploadForm.title.trim() || undefined,
            description: uploadForm.description.trim() || undefined,
            entity_links:
              uploadForm.entityType.trim() && uploadForm.entityId.trim()
                ? [
                    {
                      entity_type: uploadForm.entityType.trim(),
                      entity_id: uploadForm.entityId.trim(),
                    },
                  ]
                : undefined,
            read_only: uploadForm.readOnly,
            no_ai_usage: uploadForm.noAiUsage,
          })

          updateUploadEntry(entry.id, { status: 'uploading', progress: 0 })
          await uploadWithSignedUrl(init, file, (loaded, total) => {
            updateUploadEntry(entry.id, {
              progress: total > 0 ? Math.round((loaded / total) * 100) : null,
            })
          })

          const finalized = await assetsAPI.finalizeUpload({
            asset_id: init.asset_id,
            asset_version_id: init.asset_version_id,
            actual_size: file.size,
            detected_mime: file.type || 'application/octet-stream',
          })
          succeeded += 1

          let placementError: string | undefined
          if (selectedFolderId) {
            updateUploadEntry(entry.id, { status: 'placing' })
            try {
              await assetsAPI.updateAsset(init.asset_id, { folder_ids: [selectedFolderId] })
            } catch (error) {
              placementFailed += 1
              const detail = error instanceof Error ? error.message : t('errors.unexpected')
              placementError = t('upload.folderPlacementFailed', { error: detail })
            }
          }

          // An approved entry was already answered with "upload anyway": never ask again.
          if (finalized.duplicate_of && entry.id !== approvedEntryId) {
            updateUploadEntry(entry.id, {
              status: 'needs-choice',
              progress: 100,
              error: placementError,
              duplicateOf: finalized.duplicate_of,
              uploadedAssetId: init.asset_id,
            })
            setDuplicateQuestion({ entryId: entry.id, postUpload: true })
            pausedForChoice = true
            break
          }
          updateUploadEntry(entry.id, { status: 'complete', progress: 100, error: placementError })
        } catch (error) {
          failed += 1
          updateUploadEntry(entry.id, {
            status: 'failed',
            error: error instanceof Error ? error.message : t('errors.unexpected'),
          })
        }
      }

      if (succeeded > 0) await refreshList()
      setUploading(false)
      if (pausedForChoice) return
      toast({
        variant: failed > 0 ? 'destructive' : 'default',
        title: failed > 0 ? t('upload.failed') : t('upload.completed'),
        description: t('upload.batchSummary', { succeeded, failed, placementFailed }),
      })
    },
    [refreshList, selectedFolderId, t, toast, updateUploadEntry, uploadForm, uploadQueue]
  )

  const useExistingAfterDuplicate = useCallback(
    async (selectedMatch?: AssetDuplicateMatch | AssetDuplicateReference) => {
      if (!duplicateQuestion) return
      const entry = uploadQueue.find((item) => item.id === duplicateQuestion.entryId)
      const match =
        selectedMatch ??
        (duplicateQuestion.postUpload ? entry?.duplicateOf : entry?.duplicateMatches?.[0])
      if (!entry || !match) return
      setDuplicateQuestion(null)
      updateUploadEntry(entry.id, { status: 'complete' })
      openDetails(match.asset_id)

      if (!duplicateQuestion.postUpload || !entry.uploadedAssetId) {
        void handleUpload()
        return
      }
      const uploadedAssetId = entry.uploadedAssetId
      const pendingDeleteTimer = duplicateDeleteTimersRef.current.get(uploadedAssetId)
      if (pendingDeleteTimer) clearTimeout(pendingDeleteTimer)
      let undone = false
      const timer = setTimeout(() => {
        if (undone) return
        duplicateDeleteTimersRef.current.delete(uploadedAssetId)
        void assetsAPI
          .deleteAsset(uploadedAssetId)
          .then(async () => {
            await refreshList()
            toast({ title: t('upload.duplicateCopyDeleted') })
          })
          .catch((error: unknown) => {
            toast({
              variant: 'destructive',
              title: t('upload.duplicateCopyDeleteFailed'),
              description: error instanceof Error ? error.message : t('errors.unexpected'),
            })
          })
      }, 6_000)
      duplicateDeleteTimersRef.current.set(uploadedAssetId, timer)
      toast({
        title: t('upload.duplicateDeleteScheduled', { name: entry.file.name }),
        description: t('upload.duplicateDeleteUndoHint'),
        duration: 6_000,
        action: (
          <ToastAction
            altText={t('upload.undoDuplicateDelete')}
            onClick={(event) => {
              event.preventDefault()
              undone = true
              const timer = duplicateDeleteTimersRef.current.get(uploadedAssetId)
              if (timer) clearTimeout(timer)
              duplicateDeleteTimersRef.current.delete(uploadedAssetId)
              toast({ title: t('upload.duplicateDeleteUndone') })
            }}
          >
            {t('upload.undoDuplicateDelete')}
          </ToastAction>
        ),
      })
      void handleUpload()
    },
    [
      duplicateQuestion,
      handleUpload,
      openDetails,
      refreshList,
      t,
      toast,
      updateUploadEntry,
      uploadQueue,
    ]
  )

  const keepBothAfterDuplicate = useCallback(() => {
    if (!duplicateQuestion) return
    const entry = uploadQueue.find((item) => item.id === duplicateQuestion.entryId)
    if (!entry) return
    setDuplicateQuestion(null)
    updateUploadEntry(entry.id, { status: 'complete' })
    toast({ title: t('upload.duplicateBothKept') })
    void handleUpload()
  }, [duplicateQuestion, handleUpload, t, toast, updateUploadEntry, uploadQueue])

  const uploadDespiteDuplicate = useCallback(() => {
    if (!duplicateQuestion || duplicateQuestion.postUpload) return
    const entryId = duplicateQuestion.entryId
    setDuplicateQuestion(null)
    void handleUpload(entryId)
  }, [duplicateQuestion, handleUpload])

  const handleDownload = useCallback(
    async (assetId: string, version?: number) => {
      try {
        const file = await assetsAPI.fetchAssetFile(assetId, { version })
        const url = URL.createObjectURL(file.blob)
        const link = document.createElement('a')
        link.href = url
        link.download = file.filename
        document.body.appendChild(link)
        link.click()
        link.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      } catch (error) {
        toast({
          variant: 'destructive',
          title: t('actions.downloadFailed'),
          description: error instanceof Error ? error.message : t('errors.unexpected'),
        })
      }
    },
    [t, toast]
  )

  const saveDetailChanges = useCallback(async () => {
    if (!detailAsset) return

    setDetailSaving(true)
    try {
      const tags = detailDraft.tagsCsv
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)

      const updated = await assetsAPI.updateAsset(detailAsset.id, {
        title: detailDraft.title.trim() || null,
        description: detailDraft.description.trim() || null,
        tags,
        // Links are changed one at a time ("Verknüpfen mit …"); saving the metadata never
        // replaces them (it used to overwrite every link with the first one).
        read_only: detailDraft.readOnly,
        no_ai_usage: detailDraft.noAiUsage,
      })

      updateDetailCache(updated)
      setDetailDraft({
        title: updated.title || '',
        description: updated.description || '',
        tagsCsv: (updated.tags || []).map((tag) => tag.name).join(', '),
        readOnly: Boolean(updated.read_only),
        noAiUsage: Boolean(updated.no_ai_usage),
      })

      toast({ title: t('details.saved') })
      await refreshList()
    } catch (error) {
      toast({
        variant: 'destructive',
        title: t('details.saveFailed'),
        description: error instanceof Error ? error.message : t('errors.unexpected'),
      })
    } finally {
      setDetailSaving(false)
    }
  }, [detailAsset, detailDraft, refreshList, t, toast, updateDetailCache])

  const uploadNewVersion = useCallback(async () => {
    if (!detailAsset || !versionFile) {
      toast({
        variant: 'destructive',
        title: t('version.selectFile'),
      })
      return
    }

    setVersionUploading(true)
    try {
      const init = await assetsAPI.createVersion(detailAsset.id, {
        filename: versionFile.name,
        mime: versionFile.type || 'application/octet-stream',
        size: versionFile.size,
      })

      await uploadWithSignedUrl(init, versionFile)

      const updated = await assetsAPI.finalizeUpload({
        asset_id: init.asset_id,
        asset_version_id: init.asset_version_id,
        actual_size: versionFile.size,
        detected_mime: versionFile.type || 'application/octet-stream',
      })

      updateDetailCache(updated)
      setVersionFile(null)

      toast({
        title: updated.duplicate_of
          ? t('version.duplicateMatchKept', { name: updated.duplicate_of.name })
          : t('version.uploaded'),
        description: versionFile.name,
      })
      await refreshList()
    } catch (error) {
      toast({
        variant: 'destructive',
        title: t('version.uploadFailed'),
        description: error instanceof Error ? error.message : t('errors.unexpected'),
      })
    } finally {
      setVersionUploading(false)
    }
  }, [detailAsset, refreshList, t, toast, updateDetailCache, versionFile])

  const toggleAssetSelection = useCallback((assetId: string, checked: boolean) => {
    setSelectedAssetIds((prev) => {
      const next = new Set(prev)
      if (checked) next.add(assetId)
      else next.delete(assetId)
      return next
    })
  }, [])

  const toggleVisibleSelection = useCallback(
    (checked: boolean) => {
      setSelectedAssetIds((prev) => {
        const next = new Set(prev)
        for (const asset of items) {
          if (checked) next.add(asset.id)
          else next.delete(asset.id)
        }
        return next
      })
    },
    [items]
  )

  const toggleSort = useCallback(
    (field: SortField) => {
      if (sortField !== field) {
        setSortField(field)
        setSortDirection('desc')
        return
      }

      if (sortDirection === 'desc') {
        setSortDirection('asc')
        return
      }

      setSortField(null)
      setSortDirection(null)
    },
    [sortDirection, sortField]
  )

  const handleCreateFolder = useCallback(async () => {
    const folderSubject = querySubject
    if (!folderSubject || createFolderScopeKeyRef.current !== selectionScopeKey) return
    const name = newFolderName.trim()
    if (!name) {
      toast({
        variant: 'destructive',
        title: t('collections.nameRequired'),
      })
      return
    }

    try {
      assertQueryScope(folderSubject)
      await assetsAPI.createFolder(
        {
          name,
          parent_id: newFolderParent || null,
        },
        folderSubject
      )
      assertQueryScope(folderSubject)
      await queryClient.invalidateQueries({ queryKey: damQueryKeys.folders(folderSubject) })
      assertQueryScope(folderSubject)
      closeCreateFolder()
      toast({ title: t('collections.created') })
    } catch (error) {
      if (error instanceof DamQueryScopeError) return
      try {
        assertQueryScope(folderSubject)
      } catch {
        return
      }
      toast({
        variant: 'destructive',
        title: t('collections.createFailed'),
        description: error instanceof Error ? error.message : t('errors.unexpected'),
      })
    }
  }, [
    assertQueryScope,
    closeCreateFolder,
    newFolderName,
    newFolderParent,
    queryClient,
    querySubject,
    selectionScopeKey,
    t,
    toast,
  ])

  const handleCreateDesktopFolder = useCallback(
    async (name: string): Promise<boolean> => {
      const folderSubject = querySubject
      if (!folderSubject || !isDesktopViewportRef.current || !name.trim()) return false
      try {
        assertQueryScope(folderSubject)
        const folder = await assetsAPI.createFolder(
          { name: name.trim(), parent_id: null },
          folderSubject
        )
        assertQueryScope(folderSubject)
        await queryClient.invalidateQueries({ queryKey: damQueryKeys.folders(folderSubject) })
        assertQueryScope(folderSubject)
        if (!isDesktopViewportRef.current) return false
        selectFolder(folder.id)
        toast({ title: t('collections.created') })
        return true
      } catch (error) {
        if (error instanceof DamQueryScopeError) return false
        try {
          assertQueryScope(folderSubject)
        } catch {
          return false
        }
        toast({
          variant: 'destructive',
          title: t('collections.createFailed'),
          description: error instanceof Error ? error.message : t('errors.unexpected'),
        })
        return false
      }
    },
    [assertQueryScope, queryClient, querySubject, selectFolder, t, toast]
  )

  const handleBulkDelete = useCallback(
    async (idsInput?: string[]) => {
      const ids = idsInput ?? Array.from(selectedAssetIds)
      if (ids.length === 0) return

      setDeleteIntent({
        kind: 'bulk',
        assetIds: ids,
      })
    },
    [selectedAssetIds]
  )

  const handleBulkTag = useCallback(async () => {
    const bulkSubject = querySubject
    const ids = Array.from(selectedAssetIds)
    const tag = bulkTagInput.trim()
    if (!bulkSubject || !ids.length || !tag) return

    let succeeded = 0
    const failures: { name: string; reason: string }[] = []
    for (const [index, id] of ids.entries()) {
      const listedAsset = items.find((item) => item.id === id)
      let name = listedAsset
        ? assetTitle(listedAsset)
        : t('selection.selectedFile', { number: index + 1 })
      try {
        assertQueryScope(bulkSubject)
        const asset = await fetchAssetDetail(id)
        name = assetTitle(asset)
        assertQueryScope(bulkSubject)
        const tags = Array.from(new Set([...(asset.tags || []).map((item) => item.name), tag]))
        await assetsAPI.updateAsset(id, { tags }, bulkSubject)
        assertQueryScope(bulkSubject)
        succeeded += 1
      } catch (error) {
        try {
          assertQueryScope(bulkSubject)
        } catch {
          return
        }
        failures.push({
          name,
          reason: error instanceof Error ? error.message : t('errors.unexpected'),
        })
      }
    }
    let refreshError: string | null = null
    try {
      assertQueryScope(bulkSubject)
      if (succeeded > 0) await refreshList(true)
      assertQueryScope(bulkSubject)
    } catch (error) {
      try {
        assertQueryScope(bulkSubject)
      } catch {
        return
      }
      refreshError = error instanceof Error ? error.message : t('errors.unexpected')
    }
    if (failures.length > 0 || refreshError) {
      toast({
        variant: 'destructive',
        title: t(
          failures.length > 0
            ? succeeded > 0
              ? 'selection.tagPartial'
              : 'selection.tagFailed'
            : 'selection.tagApplied',
          { count: succeeded }
        ),
        description: (
          <div className={styles.toastDetails}>
            <p>{t('selection.bulkResult', { succeeded, failed: failures.length })}</p>
            {failures.length > 0 ? (
              <ul>
                {failures.map((failure, index) => (
                  <li key={`${index}-${failure.name}`}>{t('selection.failureDetail', failure)}</li>
                ))}
              </ul>
            ) : null}
            {refreshError ? <p>{t('selection.refreshFailed', { reason: refreshError })}</p> : null}
          </div>
        ),
      })
      return
    }
    setBulkTagInput('')
    toast({ title: t('selection.tagApplied', { count: succeeded }) })
  }, [
    assertQueryScope,
    bulkTagInput,
    fetchAssetDetail,
    items,
    querySubject,
    refreshList,
    selectedAssetIds,
    t,
    toast,
  ])

  /** "Verknüpfen" for every selected file: adds this one link, existing links stay. */
  const handleBulkLink = useCallback(
    async (target: LinkTarget) => {
      const bulkSubject = querySubject
      const ids = Array.from(selectedAssetIds)
      if (!bulkSubject || !ids.length) return
      let succeeded = 0
      const failures: { name: string; reason: string }[] = []
      for (const [index, id] of ids.entries()) {
        const listedAsset = items.find((item) => item.id === id)
        const name = listedAsset
          ? assetTitle(listedAsset)
          : t('selection.selectedFile', { number: index + 1 })
        try {
          assertQueryScope(bulkSubject)
          const updated = await assetsAPI.addEntityLink(
            id,
            { entity_type: target.type, entity_id: target.id },
            bulkSubject
          )
          assertQueryScope(bulkSubject)
          updateDetailCache(updated)
          succeeded += 1
        } catch (error) {
          try {
            assertQueryScope(bulkSubject)
          } catch {
            return
          }
          failures.push({
            name,
            reason: error instanceof Error ? error.message : t('errors.unexpected'),
          })
        }
      }
      void queryClient.invalidateQueries({ queryKey: ['dam-asset-history'] })
      if (failures.length > 0) {
        toast({
          variant: 'destructive',
          title: t('links.bulkPartial', { name: target.name }),
          description: (
            <div className={styles.toastDetails}>
              <p>{t('selection.bulkResult', { succeeded, failed: failures.length })}</p>
              <ul>
                {failures.map((failure, index) => (
                  <li key={`${index}-${failure.name}`}>{t('selection.failureDetail', failure)}</li>
                ))}
              </ul>
            </div>
          ),
        })
        return
      }
      toast({ title: t('links.bulkDone', { count: succeeded, name: target.name }) })
    },
    [
      assertQueryScope,
      items,
      queryClient,
      querySubject,
      selectedAssetIds,
      t,
      toast,
      updateDetailCache,
    ]
  )

  const handleBulkMoveFolder = useCallback(
    async (idsInput?: string[], folderInput?: string) => {
      const bulkSubject = querySubject
      const ids = idsInput ?? Array.from(selectedAssetIds)
      const folderId = folderInput ?? bulkFolderId
      if (!bulkSubject || !ids.length || !folderId) return

      let succeeded = 0
      const failures: { name: string; reason: string }[] = []
      for (const [index, id] of ids.entries()) {
        const listedAsset = items.find((item) => item.id === id)
        let name = listedAsset
          ? assetTitle(listedAsset)
          : t('selection.selectedFile', { number: index + 1 })
        try {
          assertQueryScope(bulkSubject)
          const asset = await fetchAssetDetail(id)
          name = assetTitle(asset)
          assertQueryScope(bulkSubject)
          const folderIds = Array.from(
            new Set([...(asset.folders || []).map((folder) => folder.id), folderId])
          )
          await assetsAPI.updateAsset(id, { folder_ids: folderIds }, bulkSubject)
          assertQueryScope(bulkSubject)
          succeeded += 1
        } catch (error) {
          try {
            assertQueryScope(bulkSubject)
          } catch {
            return
          }
          failures.push({
            name,
            reason: error instanceof Error ? error.message : t('errors.unexpected'),
          })
        }
      }
      let refreshError: string | null = null
      try {
        assertQueryScope(bulkSubject)
        if (succeeded > 0) await refreshList(true)
        assertQueryScope(bulkSubject)
      } catch (error) {
        try {
          assertQueryScope(bulkSubject)
        } catch {
          return
        }
        refreshError = error instanceof Error ? error.message : t('errors.unexpected')
      }
      if (failures.length > 0 || refreshError) {
        toast({
          variant: 'destructive',
          title: t(
            failures.length > 0
              ? succeeded > 0
                ? 'selection.folderAddPartial'
                : 'selection.folderAddFailed'
              : 'selection.folderUpdated',
            { count: succeeded }
          ),
          description: (
            <div className={styles.toastDetails}>
              <p>{t('selection.bulkResult', { succeeded, failed: failures.length })}</p>
              {failures.length > 0 ? (
                <ul>
                  {failures.map((failure, index) => (
                    <li key={`${index}-${failure.name}`}>
                      {t('selection.failureDetail', failure)}
                    </li>
                  ))}
                </ul>
              ) : null}
              {refreshError ? (
                <p>{t('selection.refreshFailed', { reason: refreshError })}</p>
              ) : null}
            </div>
          ),
        })
        return
      }
      setBulkFolderId('')
      toast({ title: t('selection.folderUpdated', { count: succeeded }) })
    },
    [
      assertQueryScope,
      bulkFolderId,
      fetchAssetDetail,
      items,
      querySubject,
      refreshList,
      selectedAssetIds,
      t,
      toast,
    ]
  )

  const handleMoveAsset = useCallback(
    async (assetId: string, destinationId: string): Promise<boolean> => {
      const moveSubject = querySubject
      if (!moveSubject) return false

      try {
        assertQueryScope(moveSubject)
        const currentAsset = await fetchAssetDetail(assetId)
        assertQueryScope(moveSubject)
        const currentFolderIds = currentAsset.folders.map((folder) => folder.id)
        if (
          currentFolderIds.length === (destinationId ? 1 : 0) &&
          (!destinationId || currentFolderIds[0] === destinationId)
        ) {
          return true
        }

        assertQueryScope(moveSubject)
        await assetsAPI.updateAsset(
          assetId,
          { folder_ids: destinationId ? [destinationId] : [] },
          moveSubject
        )
        assertQueryScope(moveSubject)
        const currentView = currentMoveViewRef.current
        if (
          currentView.detailAssetId === assetId &&
          currentView.selectedFolderId &&
          currentView.selectedFolderId !== destinationId &&
          currentAsset.folders.some((folder) => folder.id === currentView.selectedFolderId)
        ) {
          closeDetails()
        }
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: damQueryKeys.assets(moveSubject) }),
          queryClient.invalidateQueries({ queryKey: damQueryKeys.folders(moveSubject) }),
          queryClient.invalidateQueries({ queryKey: damQueryKeys.details(moveSubject) }),
        ])
        assertQueryScope(moveSubject)
        toast({ title: t('actions.moved') })
        return true
      } catch (error) {
        if (error instanceof DamQueryScopeError) return false
        try {
          assertQueryScope(moveSubject)
        } catch {
          return false
        }
        toast({
          variant: 'destructive',
          title: t('actions.moveFailed'),
          description: error instanceof Error ? error.message : t('errors.unexpected'),
        })
        return false
      }
    },
    [assertQueryScope, closeDetails, fetchAssetDetail, queryClient, querySubject, t, toast]
  )

  const handleMoveSelected = useCallback(
    async (ids: string[], destinationId: string): Promise<string[]> => {
      const moveSubject = querySubject
      if (!moveSubject) return ids
      const failedIds: string[] = []
      const failures: { name: string; reason: string }[] = []
      const succeededIds: string[] = []
      let succeeded = 0

      for (const [index, id] of ids.entries()) {
        const listedAsset = items.find((asset) => asset.id === id)
        const name = listedAsset
          ? assetTitle(listedAsset)
          : t('selection.selectedFile', { number: index + 1 })
        try {
          assertQueryScope(moveSubject)
          await assetsAPI.updateAsset(
            id,
            { folder_ids: destinationId ? [destinationId] : [] },
            moveSubject
          )
          assertQueryScope(moveSubject)
          succeeded += 1
          succeededIds.push(id)
        } catch (error) {
          try {
            assertQueryScope(moveSubject)
          } catch {
            return [...failedIds, ...ids.slice(index)]
          }
          failedIds.push(id)
          failures.push({
            name,
            reason: error instanceof Error ? error.message : t('errors.unexpected'),
          })
        }
      }

      let refreshError: string | null = null
      try {
        assertQueryScope(moveSubject)
        if (succeededIds.length > 0) {
          setSelectedAssetIds((current) => {
            const remaining = new Set(current)
            for (const id of succeededIds) remaining.delete(id)
            return remaining
          })
          const currentView = currentMoveViewRef.current
          const inspectedAsset = currentView.detailAssetId
            ? (queryClient.getQueryData<AssetDetail>(
                damQueryKeys.detail(moveSubject, currentView.detailAssetId)
              ) ?? items.find((asset) => asset.id === currentView.detailAssetId))
            : null
          if (
            currentView.detailAssetId &&
            succeededIds.includes(currentView.detailAssetId) &&
            currentView.selectedFolderId &&
            currentView.selectedFolderId !== destinationId &&
            inspectedAsset?.folders.some((folder) => folder.id === currentView.selectedFolderId)
          ) {
            closeDetails()
          }
        }
        if (succeeded > 0) {
          try {
            await Promise.all([
              queryClient.invalidateQueries(
                { queryKey: damQueryKeys.assets(moveSubject) },
                { throwOnError: true }
              ),
              queryClient.invalidateQueries(
                { queryKey: damQueryKeys.folders(moveSubject) },
                { throwOnError: true }
              ),
              queryClient.invalidateQueries(
                { queryKey: damQueryKeys.details(moveSubject) },
                { throwOnError: true }
              ),
            ])
          } catch (error) {
            assertQueryScope(moveSubject)
            refreshError = error instanceof Error ? error.message : t('errors.unexpected')
          }
        }
        assertQueryScope(moveSubject)
      } catch {
        return failedIds
      }

      toast({
        variant: failedIds.length || refreshError ? 'destructive' : 'default',
        title: failedIds.length
          ? t(succeeded ? 'selection.movePartial' : 'selection.moveFailed')
          : t('selection.folderUpdated', { count: succeeded }),
        description:
          failedIds.length || refreshError ? (
            <div className={styles.toastDetails}>
              <p>{t('selection.moveResult', { succeeded, failed: failedIds.length })}</p>
              {failures.length > 0 ? (
                <ul>
                  {failures.map((failure, index) => (
                    <li key={`${index}-${failure.name}`}>
                      {t('selection.failureDetail', failure)}
                    </li>
                  ))}
                </ul>
              ) : null}
              {refreshError ? (
                <p>{t('selection.refreshFailed', { reason: refreshError })}</p>
              ) : null}
            </div>
          ) : undefined,
      })
      return failedIds
    },
    [assertQueryScope, closeDetails, items, queryClient, querySubject, t, toast]
  )

  const handleCreateAndMove = useCallback(
    async (
      name: string,
      intent: { kind: 'single'; id: string } | { kind: 'selection'; ids: string[] }
    ): Promise<{ folderId: string; failedIds: string[] } | null> => {
      const moveSubject = querySubject
      if (!moveSubject || !name.trim()) return null
      try {
        assertQueryScope(moveSubject)
        const folder = await assetsAPI.createFolder(
          { name: name.trim(), parent_id: null },
          moveSubject
        )
        assertQueryScope(moveSubject)
        await queryClient.invalidateQueries({ queryKey: damQueryKeys.folders(moveSubject) })
        assertQueryScope(moveSubject)
        if (intent.kind === 'single') {
          const moved = await handleMoveAsset(intent.id, folder.id)
          return { folderId: folder.id, failedIds: moved ? [] : [intent.id] }
        }
        return {
          folderId: folder.id,
          failedIds: await handleMoveSelected(intent.ids, folder.id),
        }
      } catch (error) {
        if (error instanceof DamQueryScopeError) return null
        try {
          assertQueryScope(moveSubject)
        } catch {
          return null
        }
        toast({
          variant: 'destructive',
          title: t('collections.createFailed'),
          description: error instanceof Error ? error.message : t('errors.unexpected'),
        })
        return null
      }
    },
    [assertQueryScope, handleMoveAsset, handleMoveSelected, queryClient, querySubject, t, toast]
  )

  const typeLabels = useMemo<Record<AssetTypeFilter | '', string>>(
    () => ({
      '': t('types.all'),
      image: t('types.image'),
      document: t('types.document'),
      audio: t('types.audio'),
      video: t('types.video'),
      other: t('types.other'),
    }),
    [t]
  )
  const typeLabelForAsset = useCallback(
    (asset: AssetListItem | AssetDetail) => {
      const type = detectType(asset)
      if (type === 'image') return t('types.imageSingular')
      if (type === 'document') return t('types.documentSingular')
      return typeLabels[type]
    },
    [t, typeLabels]
  )

  const listHeadline = useMemo(() => {
    if (isLoading) return t('page.loading')
    if (listError) return t('errors.loadFiles')
    if (items.length === 0) return t('page.noFilesFound')
    // The count of this view, without paging words: "Mehr als 20 Dateien" while more exist.
    return nextCursor
      ? t('page.fileCountMore', { count: items.length })
      : t('page.fileCount', { count: items.length })
  }, [isLoading, items.length, listError, nextCursor, t])

  const sortedItems = useMemo(() => {
    if (!sortField || !sortDirection) {
      return items
    }

    const nextItems = [...items]

    nextItems.sort((left, right) => {
      let comparison = 0

      if (sortField === 'updated') {
        comparison = new Date(left.updated_at).getTime() - new Date(right.updated_at).getTime()
      } else if (sortField === 'type') {
        comparison = typeLabelForAsset(left).localeCompare(typeLabelForAsset(right), undefined, {
          sensitivity: 'base',
        })
      } else {
        comparison = assetTitle(left).localeCompare(assetTitle(right), undefined, {
          numeric: true,
          sensitivity: 'base',
        })
      }

      if (comparison === 0) {
        comparison = assetTitle(left).localeCompare(assetTitle(right), undefined, {
          numeric: true,
          sensitivity: 'base',
        })
      }

      return sortDirection === 'asc' ? comparison : comparison * -1
    })

    return nextItems
  }, [items, sortDirection, sortField, typeLabelForAsset])
  const getDateGroup = useCallback(
    (value: string) => {
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return { key: value, label: value }

      const today = new Date()
      if (date.toDateString() === today.toDateString()) {
        return { key: 'today', label: t('page.dateToday') }
      }
      const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
      if (date.toDateString() === yesterday.toDateString()) {
        return { key: 'yesterday', label: t('page.dateYesterday') }
      }
      const month = new Intl.DateTimeFormat(locale, { month: 'long' }).format(date)
      return {
        key: `${date.getFullYear()}-${date.getMonth()}`,
        label: t('page.dateEarlier', { month }),
      }
    },
    [locale, t]
  )
  const dateGroupCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const asset of sortedItems) {
      const dateValue =
        sortField === null ? asset.created_at : sortField === 'updated' ? asset.updated_at : null
      if (!dateValue) continue
      const key = getDateGroup(dateValue).key
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }, [getDateGroup, sortField, sortedItems])
  const currentIndex = sortedItems.findIndex((asset) => asset.id === detailAssetId)
  const stepSelection = useCallback(
    async (direction: -1 | 1) => {
      if (!detailAssetId || currentIndex < 0) return

      const nextAsset = sortedItems[currentIndex + direction]
      if (nextAsset) {
        void openDetails(nextAsset.id)
        return
      }

      if (direction === 1 && nextCursor) {
        const nextPage = await loadAssets(false)
        if (nextPage[0]) void openDetails(nextPage[0].id)
      }
    },
    [currentIndex, detailAssetId, loadAssets, nextCursor, openDetails, sortedItems]
  )

  const openQuickLook = useCallback(
    (assetId = detailAssetId) => {
      if (!assetId) return
      setQuickLookOpen(true)
      if (detailAsset?.id !== assetId) void openDetails(assetId)
    },
    [detailAsset?.id, detailAssetId, openDetails]
  )

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return

      const target = event.target instanceof HTMLElement ? event.target : null
      const isInteractive = Boolean(
        target?.closest(
          'input, textarea, select, [contenteditable="true"], button, a, [role="menuitem"], [role="combobox"]'
        )
      )
      const isPopoverTarget = Boolean(
        target?.closest('[data-radix-popper-content-wrapper], [role="menu"]')
      )
      const isSelectionCheckboxEscape =
        event.key === 'Escape' &&
        selectedAssetIds.size > 0 &&
        Boolean(target?.closest('[role="checkbox"]')) &&
        !document.querySelector(
          '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="menu"][data-state="open"]'
        )

      if (quickLookOpen && event.key === 'ArrowLeft') {
        event.preventDefault()
        void stepSelection(-1)
        return
      }
      if (quickLookOpen && event.key === 'ArrowRight') {
        event.preventDefault()
        void stepSelection(1)
        return
      }
      if (quickLookOpen && event.key === ' ' && !isInteractive && !isPopoverTarget) {
        event.preventDefault()
        setQuickLookOpen(false)
        return
      }
      if (quickLookOpen || isPopoverTarget) return

      if (event.key === '/' && !isInteractive) {
        event.preventDefault()
        const searchId = isNarrowViewport
          ? 'dam-search-mobile-presentation'
          : isDesktopViewport
            ? 'dam-search-desktop-presentation'
            : 'dam-search-desktop'
        document.getElementById(searchId)?.focus()
        return
      }
      // A click on a file row leaves focus on that row's button. Arrow keys must still step
      // from there: before this exception they only worked once focus had left every control,
      // which a reader who has just clicked a file never does.
      const isRowArrowStep =
        (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
        Boolean(target?.closest('[data-dam-row]')) &&
        !target?.closest('input, textarea, select, [contenteditable="true"]')
      if (isInteractive && !isSelectionCheckboxEscape && !isRowArrowStep) return

      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        if (!detailAssetId) return
        event.preventDefault()
        void stepSelection(event.key === 'ArrowUp' ? -1 : 1)
        return
      }
      if (event.key === ' ' && detailAssetId) {
        event.preventDefault()
        openQuickLook()
        return
      }
      if (event.key === 'Escape') {
        if (selectedAssetIds.size > 0) {
          event.preventDefault()
          setSelectedAssetIds(new Set())
        } else if (detailAssetId) {
          event.preventDefault()
          closeDetails()
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    closeDetails,
    detailAssetId,
    isDesktopViewport,
    isNarrowViewport,
    openQuickLook,
    quickLookOpen,
    selectedAssetIds.size,
    stepSelection,
  ])

  useEffect(() => {
    // Keep keyboard focus on the open file while stepping with the arrow keys, so that Space
    // opens Quick Look for the file the inspector shows and not for the row clicked earlier.
    const scrollBox = listScrollRef.current
    const focused = document.activeElement
    if (!detailAssetId || !scrollBox || !(focused instanceof HTMLElement)) return
    if (!scrollBox.contains(focused) || !focused.closest('[data-dam-row]')) return
    const openRowButton = scrollBox.querySelector<HTMLElement>(
      '[data-dam-row] button[aria-current="true"]'
    )
    if (!openRowButton || openRowButton === focused) return
    openRowButton.focus({ preventScroll: true })
    openRowButton.scrollIntoView({ block: 'nearest' })
  }, [detailAssetId])

  useEffect(() => {
    const scrollBox = listScrollRef.current
    if (!scrollBox || !nextCursor || isLoading || isLoadingMore || listError) return
    if (
      scrollBox.scrollHeight > scrollBox.clientHeight + 1 &&
      scrollBox.scrollHeight - scrollBox.scrollTop - scrollBox.clientHeight <= 300
    ) {
      void loadAssets(false)
    }
  }, [items.length, isLoading, isLoadingMore, listError, loadAssets, nextCursor, viewMode])
  useEffect(() => {
    const sentinel = (isNarrowViewport ? mobileLoadMoreRef : desktopLoadMoreRef).current
    if (!sentinel || !nextCursor || isLoading || isLoadingMore || listError) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries[0]?.isIntersecting) return
        observer.unobserve(sentinel)
        void loadAssets(false)
      },
      { rootMargin: '0px 0px 300px 0px' }
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [
    items.length,
    isLoading,
    isLoadingMore,
    listError,
    loadAssets,
    nextCursor,
    viewMode,
    isNarrowViewport,
  ])
  const handleListScroll = useCallback(() => {
    const scrollBox = listScrollRef.current
    if (
      !scrollBox ||
      listError ||
      scrollBox.scrollHeight <= scrollBox.clientHeight + 1 ||
      !nextCursor ||
      loadingMoreRef.current ||
      scrollBox.scrollHeight - scrollBox.scrollTop - scrollBox.clientHeight > 300
    ) {
      return
    }
    void loadAssets(false)
  }, [listError, loadAssets, nextCursor])

  const visibleSelectionCount = useMemo(
    () => sortedItems.filter((asset) => selectedAssetIds.has(asset.id)).length,
    [selectedAssetIds, sortedItems]
  )

  const allVisibleSelected = sortedItems.length > 0 && visibleSelectionCount === sortedItems.length
  const someVisibleSelected = visibleSelectionCount > 0 && !allVisibleSelected

  const selectedFolder = useMemo(
    () => folders.find((folder) => folder.id === selectedFolderId) || null,
    [folders, selectedFolderId]
  )

  const clearAllFilters = useCallback(() => {
    setSearchInput('')
    setSearch('')
    setTypeFilter('')
    setAddedFilter({ preset: '' })
    selectFolder('')
    setLinkedContext(null)
  }, [selectFolder])

  const confirmDelete = useCallback(async () => {
    if (!deleteIntent) return

    setDeleteBusy(true)
    try {
      if (deleteIntent.kind === 'asset') {
        await assetsAPI.deleteAsset(deleteIntent.assetId)
        if (detailAssetId === deleteIntent.assetId) {
          closeDetails()
        }
        toast({ title: t('delete.fileDeleted') })
      } else if (deleteIntent.kind === 'version') {
        const updated = await assetsAPI.deleteVersion(
          deleteIntent.assetId,
          deleteIntent.versionNumber
        )
        updateDetailCache(updated)
        toast({ title: t('version.deleteComplete', { number: deleteIntent.versionNumber }) })
      } else {
        await Promise.all(deleteIntent.assetIds.map((assetId) => assetsAPI.deleteAsset(assetId)))
        if (detailAssetId && deleteIntent.assetIds.includes(detailAssetId)) {
          closeDetails()
        }
        setSelectedAssetIds(new Set())
        toast({ title: t('delete.filesDeleted', { count: deleteIntent.assetIds.length }) })
      }

      setDeleteIntent(null)
      await refreshList()
    } catch (error) {
      await refreshList()
      toast({
        variant: 'destructive',
        title: t('delete.failed'),
        description: error instanceof Error ? error.message : t('errors.unexpected'),
      })
    } finally {
      setDeleteBusy(false)
    }
  }, [closeDetails, deleteIntent, detailAssetId, refreshList, t, toast, updateDetailCache])

  const renderActionMenu = useCallback(
    (asset: AssetListItem) => (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            icon="action.more"
            aria-label={t('actions.more')}
            onClick={(event) => event.stopPropagation()}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          density="compact"
          onCloseAutoFocus={(event) => {
            const pending = suppressMenuReturnFocusRef.current
            if (!pending) return
            event.preventDefault()
            if (pending.assetId !== asset.id) return
            suppressMenuReturnFocusRef.current = null
            setInspectorShortcut((current) =>
              current?.requestId === pending.requestId && current.kind === 'title'
                ? { ...current, menuClosed: true }
                : current
            )
          }}
        >
          <DropdownMenuItem
            icon="action.peek"
            onClick={(event) => {
              event.stopPropagation()
              void openDetails(asset.id)
            }}
          >
            {t('actions.openDetails')}
          </DropdownMenuItem>
          <DropdownMenuItem
            icon="action.edit"
            onClick={(event) => {
              event.stopPropagation()
              openInspectorShortcut(asset.id, 'title')
            }}
          >
            {t('mobile.editDisplayTitle')}
          </DropdownMenuItem>
          <DropdownMenuItem
            icon="action.upload"
            onClick={(event) => {
              event.stopPropagation()
              openInspectorShortcut(asset.id, 'version')
            }}
          >
            {t('details.uploadNewVersion')}
          </DropdownMenuItem>
          <DropdownMenuItem
            icon="action.download"
            onClick={(event) => {
              event.stopPropagation()
              void handleDownload(asset.id)
            }}
          >
            {t('actions.downloadCurrent')}
          </DropdownMenuItem>
          {foldersQuery.isSuccess ? (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger
                icon="action.moveToFolder"
                onClick={(event) => event.stopPropagation()}
              >
                {t('selection.moveToFolder')}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent density="compact">
                {folders.map((folder) => (
                  <DropdownMenuItem
                    key={folder.id}
                    icon={
                      asset.folders.some((current) => current.id === folder.id)
                        ? 'action.approve'
                        : 'entity.folder'
                    }
                    onClick={(event) => {
                      event.stopPropagation()
                      void handleMoveAsset(asset.id, folder.id)
                    }}
                  >
                    <span className={folder.parent_id ? styles.menuChild : undefined}>
                      {folder.name}
                    </span>
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  icon={asset.folders.length === 0 ? 'action.approve' : 'navigation.inbox'}
                  onClick={(event) => {
                    event.stopPropagation()
                    void handleMoveAsset(asset.id, '')
                  }}
                >
                  {t('desktop.unfiled')}
                </DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ) : (
            <DropdownMenuItem disabled>{t('actions.moveUnavailable')}</DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="danger"
            onClick={(event) => {
              event.stopPropagation()
              setDeleteIntent({
                kind: 'asset',
                assetId: asset.id,
                label: asset.title || asset.original_filename,
              })
            }}
          >
            {t('actions.deleteFile')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    ),
    [
      folders,
      foldersQuery.isSuccess,
      handleDownload,
      handleMoveAsset,
      openDetails,
      openInspectorShortcut,
      t,
    ]
  )

  const currentExtractedText = detailAsset?.current_text ?? null
  const extractedTextBody = currentExtractedText?.text_plain?.trim() || ''
  const latestExtractionAttempt = detailAsset?.extraction_attempts?.[0] ?? null

  const inspectorProps: DamDetailInspectorProps = {
    detailAsset,
    detailLoading,
    queryScope,
    shortcutIntent: inspectorShortcut,
    onShortcutHandled: handleInspectorShortcut,
    onClose: () => closeDetails(),
    positionLabel:
      currentIndex >= 0
        ? t(nextCursor ? 'desktop.positionMore' : 'desktop.positionLoaded', {
            current: currentIndex + 1,
            count: sortedItems.length,
          })
        : t('desktop.positionUnavailable'),
    canGoPrevious: currentIndex > 0,
    canGoNext: currentIndex >= 0 && (currentIndex < sortedItems.length - 1 || Boolean(nextCursor)),
    onPrevious: () => void stepSelection(-1),
    onNext: () => void stepSelection(1),
    detailDraft,
    setDetailDraft,
    detailSaving,
    onSaveDetailChanges: saveDetailChanges,
    onAddLink: (target) =>
      void changeDetailLink('link', {
        entity_type: target.type,
        entity_id: target.id,
        label: target.name,
      }),
    onRemoveLink: (link) => void changeDetailLink('unlink', link),
    linkBusyKey,
    onQuickLook: openQuickLook,
    onDownload: handleDownload,
    onDeleteAsset: (assetId, label) => setDeleteIntent({ kind: 'asset', assetId, label }),
    onDeleteVersion: (assetId, version, label) =>
      setDeleteIntent({ kind: 'version', assetId, versionNumber: version.version_number, label }),
    versionFile,
    setVersionFile,
    versionUploading,
    onUploadNewVersion: uploadNewVersion,
    atomicContextEnabled,
    isNarrowViewport,
    knowledgeExpandedAssetId,
    setKnowledgeExpandedAssetId,
    currentExtractedText,
    extractedTextBody,
    latestExtractionAttempt,
    formatBytes,
    formatShortDate,
    formatDate,
  }

  const desktopLibraryProps: DamDesktopLibraryProps = {
    items: sortedItems,
    viewMode,
    selectedAssetIds,
    detailAssetId,
    sortField,
    sortDirection,
    hasActiveFilters: Boolean(
      search || typeFilter || addedFilter.preset || selectedFolderId || linkedContext
    ),
    isLoading,
    listError,
    isLoadingMore,
    hasNextPage: Boolean(nextCursor),
    allVisibleSelected,
    someVisibleSelected,
    listScrollRef,
    loadMoreRef: desktopLoadMoreRef,
    getDateGroup,
    dateGroupCounts,
    assetTitle,
    formatBytes,
    formatShortDate,
    onListScroll: handleListScroll,
    onClearFilters: clearAllFilters,
    onUpload: () => setUploadOpen(true),
    onRetry: () => void loadAssets(true),
    onLoadMore: () => void loadAssets(false),
    onToggleSort: toggleSort,
    onToggleVisibleSelection: toggleVisibleSelection,
    onToggleAssetSelection: toggleAssetSelection,
    onPrefetchAsset: prefetchAssetDetails,
    onOpenAsset: (assetId) => void openDetails(assetId),
    onQuickLook: openQuickLook,
    renderActionMenu,
  }

  return (
    <>
      <main
        className={styles.workspace}
        data-dam-workspace
        onDragEnter={(event) => {
          if (!event.dataTransfer.types.includes('Files')) return
          event.preventDefault()
          dragDepthRef.current += 1
          setFileDragActive(true)
        }}
        onDragLeave={(event) => {
          if (!event.dataTransfer.types.includes('Files')) return
          dragDepthRef.current -= 1
          if (dragDepthRef.current <= 0) {
            dragDepthRef.current = 0
            setFileDragActive(false)
          }
        }}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('Files')) event.preventDefault()
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.types.includes('Files')) return
          event.preventDefault()
          dragDepthRef.current = 0
          setFileDragActive(false)
          addUploadFiles(event.dataTransfer.files)
        }}
      >
        {fileDragActive ? (
          <div aria-live="polite" className={styles.dropTarget}>
            {t('upload.dropFiles')}
          </div>
        ) : null}
        <div className={styles.page}>
          {isNarrowViewport ? (
            <DamMobilePresentation
              key={`${queryScope.tenantId}:${queryScope.userId}`}
              title={t('page.title')}
              summary={isListSettled ? listHeadline : ''}
              searchLabel={t('search.filterLabel')}
              searchPlaceholder={t('search.placeholderShort')}
              viewLabel={t('view.title')}
              listLabel={t('view.list')}
              gridLabel={t('view.grid')}
              selectLabel={t('mobile.selectFiles')}
              sortLabel={t('sort.updated')}
              uploadLabel={t('mobile.addFilesTitle')}
              uploadTarget={
                selectedFolderId
                  ? selectedFolder
                    ? t('mobile.addFilesTargetFolder', { folder: selectedFolder.name })
                    : t('mobile.addFilesTargetUnknown')
                  : t('mobile.addFilesTargetUnfiled')
              }
              cancelSelectionLabel={t('actions.cancel')}
              selectedCountLabel={(count) => t('selection.selected', { count })}
              search={searchInput}
              assets={sortedItems}
              folders={folders}
              foldersLoaded={foldersQuery.isSuccess}
              selectedAssetId={detailAssetId}
              selectedAssetIds={selectedAssetIds}
              assetTitle={(asset) => assetTitle(asset)}
              selectAssetLabel={(asset) => t('selection.selectAsset', { title: assetTitle(asset) })}
              typeLabelForAsset={(asset) => typeLabelForAsset(asset)}
              formatBytes={(value) => formatBytes(value)}
              formatDate={(value) => formatShortDate(value, locale)}
              locale={locale}
              groupDateField={
                sortField === null ? 'created_at' : sortField === 'updated' ? 'updated_at' : null
              }
              getDateGroup={getDateGroup}
              loadMoreRef={mobileLoadMoreRef}
              onPrefetchAsset={prefetchAssetDetails}
              onOpenAsset={(assetId) => void openDetails(assetId)}
              onQuickLook={(assetId) => openQuickLook(assetId)}
              onDownloadAsset={(assetId) => void handleDownload(assetId)}
              onMoveAsset={handleMoveAsset}
              onMoveSelected={handleMoveSelected}
              onCreateAndMove={handleCreateAndMove}
              onDeleteAsset={(assetId, label) => setDeleteIntent({ kind: 'asset', assetId, label })}
              onDeleteSelected={(assetIds) => void handleBulkDelete(assetIds)}
              onToggleSelection={toggleAssetSelection}
              isLoading={isLoading}
              isListSettled={isListSettled}
              listError={listError}
              loadingLabel={t('page.loading')}
              emptyLabel={
                search || typeFilter || addedFilter.preset || selectedFolderId || linkedContext
                  ? t('page.noMatches')
                  : t('page.noFilesFound')
              }
              emptyDescription={t('page.noMatchesDescription')}
              retryLabel={t('page.retry')}
              onRetry={() => void loadAssets(true)}
              hasMore={Boolean(nextCursor)}
              isLoadingMore={isLoadingMore}
              loadMoreLabel={t('page.loadMore')}
              noMoreFilesLabel={t('page.noMoreFiles')}
              onLoadMore={() => void loadAssets(false)}
              onClearSelection={() => setSelectedAssetIds(new Set())}
              onSearchChange={setSearchInput}
              viewMode={viewMode}
              onViewModeChange={setViewMode}
              onSelectLoaded={() => setSelectedAssetIds(new Set(items.map((asset) => asset.id)))}
              onSortUpdated={() => {
                setSortField('updated')
                setSortDirection((direction) => (direction === 'asc' ? 'desc' : 'asc'))
              }}
              onUpload={addUploadFiles}
              filterControls={
                <>
                  <span className={styles.filterAnchor}>
                    <Button
                      variant="neutral"
                      size="md"
                      iconOnly
                      icon="action.filterList"
                      aria-haspopup="dialog"
                      aria-expanded={filtersOpen}
                      aria-controls="dam-mobile-filter-drawer"
                      onClick={() => setFiltersOpen(true)}
                      className="damMobileToolButton"
                      aria-label={
                        addedFilter.preset
                          ? t('filters.addedSelected', {
                              name: t(`filters.added.${addedFilter.preset}`),
                            })
                          : t('filters.title')
                      }
                    />
                    {addedFilter.preset ? (
                      <span
                        aria-hidden="true"
                        className={cn('damMobileFilterActive', styles.filterDot)}
                      />
                    ) : null}
                  </span>
                  <MobileDrawer
                    id="dam-mobile-filter-drawer"
                    open={filtersOpen}
                    onOpenChange={(open) => { if (!open) closeFilters() }}
                    title={t('filters.title')}
                    expandOnKeyboard
                    header={
                      <DrawerHeader
                        title={t('filters.title')}
                        closeLabel={t('actions.cancel')}
                        onClose={closeFilters}
                      />
                    }
                    footer={
                      <div className={styles.filterFooter}>
                        <Button
                          variant="ghost"
                          leadingIcon="action.refresh"
                          disabled={isLoading || isLoadingMore}
                          onClick={() => void refreshList()}
                        >
                          {t('actions.refresh')}
                        </Button>
                        <Button onClick={closeFilters}>{t('filters.done')}</Button>
                      </div>
                    }
                  >
                    <div className={styles.filterGroups} data-sara-scroll="">
                      <DamFilterGroup label={t('filters.typeGroup')}>
                        {TYPE_OPTIONS.map((option) => (
                          <DamFilterChip
                            key={option.value || 'all'}
                            size="sm"
                            pressed={typeFilter === option.value}
                            onClick={() => setTypeFilter(option.value)}
                          >
                            {typeLabels[option.value]}
                          </DamFilterChip>
                        ))}
                      </DamFilterGroup>
                      <DamFilterGroup
                        label={t('collections.title')}
                        footer={
                          createFolderActive && isNarrowViewport ? (
                            <div className={styles.folderForm}>
                              <Input
                                id="dam-mobile-folder-name"
                                autoFocus
                                aria-label={t('collections.name')}
                                value={newFolderName}
                                onChange={(event) => setNewFolderName(event.target.value)}
                                onKeyDown={(event) => {
                                  if (event.key === 'Enter') void handleCreateFolder()
                                  if (event.key === 'Escape') {
                                    event.preventDefault()
                                    closeCreateFolder()
                                  }
                                }}
                                placeholder={t('collections.namePlaceholder')}
                              />
                              <Button onClick={() => void handleCreateFolder()}>
                                {t('collections.createAction')}
                              </Button>
                            </div>
                          ) : (
                            <div>
                              <Button
                                variant="neutral"
                                size="sm"
                                leadingIcon="action.newFolder"
                                onClick={openCreateFolder}
                              >
                                {t('collections.newFolder')}
                              </Button>
                            </div>
                          )
                        }
                      >
                        <DamFilterChip
                          size="sm"
                          pressed={!selectedFolderId}
                          onClick={() => selectFolder('')}
                        >
                          {t('collections.all')}
                        </DamFilterChip>
                        {folders.map((folder) => (
                          <DamFilterChip
                            key={folder.id}
                            size="sm"
                            pressed={selectedFolderId === folder.id}
                            onClick={() => selectFolder(folder.id)}
                          >
                            {folder.name}
                          </DamFilterChip>
                        ))}
                      </DamFilterGroup>
                      {(
                        [
                          {
                            group: 'source',
                            options: ['email', 'upload', 'chat', 'notes', 'sara'],
                          },
                          { group: 'linked', options: ['yes', 'no'] },
                        ] as const
                      ).map(({ group, options }) => (
                        <DamFilterGroup
                          key={group}
                          label={t(`filters.${group}Group`)}
                          note={t(`filters.${group}Unavailable`)}
                        >
                          {options.map((option) => (
                            <DamFilterChip key={option} size="sm" disabled>
                              {t(`filters.${group}.${option}`)}
                            </DamFilterChip>
                          ))}
                        </DamFilterGroup>
                      ))}
                      <DamFilterGroup label={t('filters.addedGroup')}>
                        {(['any', 'week', 'month', 'year'] as const).map((option) => (
                          <DamFilterChip
                            key={option}
                            size="sm"
                            pressed={(addedFilter.preset || 'any') === option}
                            onClick={() => selectAddedPreset(option === 'any' ? '' : option)}
                          >
                            {t(`filters.added.${option}`)}
                          </DamFilterChip>
                        ))}
                      </DamFilterGroup>
                    </div>
                  </MobileDrawer>
                </>
              }
            />
          ) : null}
          <header className={styles.compactHeader}>
            <PageHeader
              className={styles.tabletOnly}
              title={t('page.title')}
              description={t('page.description')}
              actions={
                <Button leadingIcon="action.upload" size="sm" onClick={() => setUploadOpen(true)}>
                  {t('actions.upload')}
                </Button>
              }
            />

            <div className={cn(styles.controls, styles.tabletOnly)}>
              <SearchField
                id="dam-search-desktop"
                className={styles.search}
                aria-label={t('search.filterLabel')}
                placeholder={t('search.placeholder')}
                clearLabel={t('search.clear')}
                value={searchInput}
                onChange={setSearchInput}
              />
              <span className={styles.fixed}>
                <Select
                  value={typeFilter || 'all'}
                  onValueChange={(value) =>
                    setTypeFilter(value === 'all' ? '' : (value as AssetTypeFilter))
                  }
                >
                  <SelectTrigger size="sm" aria-label={t('filters.typeLabel')}>
                    <SelectValue placeholder={t('types.all')} />
                  </SelectTrigger>
                  <SelectContent>
                    {TYPE_OPTIONS.map((option) => (
                      <SelectItem key={option.value || 'all'} value={option.value || 'all'}>
                        {typeLabels[option.value]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </span>
              <span className={styles.fixed}>
                <Select
                  value={selectedFolderId || 'all'}
                  onValueChange={(value) => selectFolder(value === 'all' ? '' : value)}
                >
                  <SelectTrigger size="sm" aria-label={t('collections.title')}>
                    <SelectValue placeholder={t('collections.all')} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{t('collections.all')}</SelectItem>
                    {folders.map((folder) => (
                      <SelectItem key={folder.id} value={folder.id}>
                        {folder.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </span>
            </div>

            <div className={cn(styles.controls, styles.tabletOnly)}>
              <SegmentedControl
                semantics="group"
                size="sm"
                label={t('view.title')}
                value={viewMode}
                options={[
                  { value: 'list', label: t('view.list'), icon: 'navigation.list' },
                  { value: 'grid', label: t('view.grid'), icon: 'navigation.overview' },
                ]}
                onValueChange={(value) => setViewMode(value as ViewMode)}
              />
              <Button
                variant="neutral"
                size="sm"
                leadingIcon="action.refresh"
                onClick={() => void refreshList()}
                disabled={isLoading || isLoadingMore}
              >
                {t('actions.refresh')}
              </Button>
              <Button
                variant="neutral"
                size="sm"
                leadingIcon="action.newFolder"
                onClick={openCreateFolder}
              >
                {t('collections.newFolder')}
              </Button>
            </div>

            {items.length > 0 && !isLoading && !listError ? (
              <p className={styles.listStatus}>
                <span>{listHeadline}</span>
                {isPlaceholderData ? (
                  <span aria-live="polite">{t('page.updating')}</span>
                ) : listDataUpdatedAt > 0 ? (
                  <span aria-live="polite">
                    {t('page.updated', {
                      date: formatDate(new Date(listDataUpdatedAt).toISOString(), locale),
                    })}
                  </span>
                ) : null}
              </p>
            ) : null}

            {search || typeFilter || addedFilter.preset || selectedFolderId || linkedContext ? (
              <div className={styles.activeFilters}>
                {search ? (
                  <Button
                    variant="neutral"
                    size="xs"
                    shape="pill"
                    trailingIcon="action.close"
                    onClick={() => {
                      setSearchInput('')
                      setSearch('')
                    }}
                  >
                    {t('search.label', { query: search })}
                  </Button>
                ) : null}
                {typeFilter ? (
                  <Button
                    variant="neutral"
                    size="xs"
                    shape="pill"
                    trailingIcon="action.close"
                    onClick={() => setTypeFilter('')}
                  >
                    {typeLabels[typeFilter]}
                  </Button>
                ) : null}
                {addedFilter.preset ? (
                  <Button
                    variant="neutral"
                    size="xs"
                    shape="pill"
                    trailingIcon="action.close"
                    onClick={() => setAddedFilter({ preset: '' })}
                  >
                    {t(`filters.added.${addedFilter.preset}`)}
                  </Button>
                ) : null}
                {selectedFolder ? (
                  <Button
                    variant="neutral"
                    size="xs"
                    shape="pill"
                    trailingIcon="action.close"
                    onClick={() => selectFolder('')}
                  >
                    {t('filters.collectionLabel', { name: selectedFolder.name })}
                  </Button>
                ) : null}
                {linkedContext ? (
                  <Button
                    variant="neutral"
                    size="xs"
                    shape="pill"
                    trailingIcon="action.close"
                    onClick={() => setLinkedContext(null)}
                  >
                    {t('filters.linkedLabel', {
                      entityType: linkedContext.entityType,
                      entityId: compactId(linkedContext.entityId),
                    })}
                  </Button>
                ) : null}
                <Button variant="ghost" size="xs" onClick={clearAllFilters}>
                  {t('actions.clearAll')}
                </Button>
              </div>
            ) : null}

            {selectedAssetIds.size > 0 ? (
              <div className={styles.compactSelection}>
                <Badge size="sm" tone="info" icon={false}>
                  {t('selection.selected', { count: selectedAssetIds.size })}
                </Badge>
                <div className={styles.selectionField}>
                  <Input
                    size="sm"
                    aria-label={t('selection.addTag')}
                    placeholder={t('selection.addTag')}
                    value={bulkTagInput}
                    onChange={(event) => setBulkTagInput(event.target.value)}
                  />
                  <Button size="sm" variant="neutral" onClick={handleBulkTag}>
                    {t('actions.applyTag')}
                  </Button>
                </div>
                <div className={styles.selectionField}>
                  <Select value={bulkFolderId} onValueChange={setBulkFolderId}>
                    <SelectTrigger size="sm" fill aria-label={t('selection.addToFolder')}>
                      <SelectValue placeholder={t('selection.addToFolder')} />
                    </SelectTrigger>
                    <SelectContent>
                      {folders.map((folder) => (
                        <SelectItem key={folder.id} value={folder.id}>
                          {folder.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button size="sm" variant="neutral" onClick={() => void handleBulkMoveFolder()}>
                    {t('actions.applyFolder')}
                  </Button>
                </div>
                <Button
                  size="sm"
                  variant="danger"
                  leadingIcon="action.delete"
                  onClick={() => void handleBulkDelete()}
                >
                  {t('actions.deleteSelected')}
                </Button>
              </div>
            ) : null}
          </header>

          {isTabletViewport ? (
            <section aria-label={t('page.title')} className={styles.tabletLibrary}>
              <DamDesktopLibrary {...desktopLibraryProps} />
            </section>
          ) : null}

          {isDesktopViewport ? (
            <DamDesktopPresentation
              key={selectionScopeKey}
              foldersLabel={t('collections.title')}
              folders={folders}
              selectedFolderId={selectedFolderId}
              onFolderSelect={selectFolder}
              allFilesLabel={t('view.allFiles')}
              centerTitle={selectedFolder?.name || t('view.allFiles')}
              allFilesSummary={listHeadline}
              listPaneRef={listPaneRef}
              library={desktopLibraryProps}
              inspector={inspectorProps}
              searchInput={searchInput}
              searchLabel={t('search.filterLabel')}
              searchPlaceholder={t('search.placeholder')}
              typeFilter={typeFilter}
              addedPreset={addedFilter.preset}
              typeLabels={typeLabels}
              viewMode={viewMode}
              onSearchChange={setSearchInput}
              onTypeFilterChange={setTypeFilter}
              onAddedPresetChange={selectAddedPreset}
              onViewModeChange={setViewMode}
              onUpload={() => setUploadOpen(true)}
              onCreateFolder={handleCreateDesktopFolder}
              selectedCount={selectedAssetIds.size}
              foldersLoaded={foldersQuery.isSuccess}
              bulkTagInput={bulkTagInput}
              bulkFolderId={bulkFolderId}
              onBulkTagInputChange={setBulkTagInput}
              onBulkFolderIdChange={setBulkFolderId}
              onBulkTag={handleBulkTag}
              onBulkMoveFolder={handleBulkMoveFolder}
              onBulkMoveTo={(folderId) =>
                handleMoveSelected(Array.from(selectedAssetIds), folderId)
              }
              onBulkDelete={handleBulkDelete}
              onBulkLink={handleBulkLink}
              onClearSelection={() => setSelectedAssetIds(new Set())}
            />
          ) : null}
        </div>
      </main>
      <Dialog open={uploadOpen} onOpenChange={setUploadOpen}>
        <DialogContent
          title={t('upload.title')}
          description={t('upload.description')}
          closeLabel={t('actions.cancel')}
        >
          <div className={styles.form}>
            <Field label={t('upload.file')}>
              <Input
                id="dam-upload-file"
                type="file"
                multiple
                disabled={uploading}
                onChange={(event) => {
                  if (event.target.files) addUploadFiles(event.target.files)
                  event.target.value = ''
                }}
              />
            </Field>
            {uploadQueue.length > 0 ? (
              <ul aria-label={t('upload.fileQueue')} className={styles.queue}>
                {uploadQueue.map((entry) => (
                  <li key={entry.id} className={styles.queueItem} aria-live="polite">
                    <div className={styles.queueHead}>
                      <span className={styles.queueName}>
                        {entry.file.name}
                        <span className={styles.queueSize}>{formatBytes(entry.file.size)}</span>
                      </span>
                      <span className={styles.queueStatus}>
                        {t(
                          entry.status === 'queued'
                            ? 'upload.statusQueued'
                            : entry.status === 'checking'
                              ? 'upload.statusCheckingDuplicates'
                              : entry.status === 'needs-choice'
                                ? 'upload.statusNeedsChoice'
                                : entry.status === 'preparing'
                                  ? 'upload.statusPreparing'
                                  : entry.status === 'uploading'
                                    ? 'upload.statusUploading'
                                    : entry.status === 'finalizing'
                                      ? 'upload.statusFinalizing'
                                      : entry.status === 'placing'
                                        ? 'upload.statusPlacing'
                                        : entry.status === 'complete'
                                          ? 'upload.statusComplete'
                                          : 'upload.statusFailed'
                        )}
                      </span>
                    </div>
                    {entry.status === 'uploading' ? (
                      <Progress
                        size="xs"
                        visuallyHiddenHeader
                        label={t('upload.progressFor', { filename: entry.file.name })}
                        statusText={`${entry.progress ?? 0} %`}
                        value={entry.progress ?? 0}
                      />
                    ) : null}
                    {entry.error ? (
                      <p role="alert" className={styles.queueError}>
                        {entry.error}
                      </p>
                    ) : null}
                    {entry.duplicateCheckUnavailable ? (
                      <p className={styles.hint} role="status">
                        {t('upload.duplicateUnavailable')}
                      </p>
                    ) : null}
                    {entry.status === 'needs-choice' && duplicateQuestion?.entryId === entry.id ? (
                      <div className={styles.duplicate} role="group" data-dam-el="duplicate-choice">
                        <p className={styles.duplicateText}>
                          {duplicateQuestion.postUpload
                            ? t('upload.duplicateExact', {
                                name: entry.duplicateOf?.name ?? entry.file.name,
                              })
                            : t('upload.duplicateCandidates', {
                                count: entry.duplicateMatches?.length ?? 0,
                              })}
                        </p>
                        <ul className={styles.duplicateMatches}>
                          {(duplicateQuestion.postUpload
                            ? entry.duplicateOf
                              ? [entry.duplicateOf]
                              : []
                            : (entry.duplicateMatches ?? [])
                          ).map((match) => (
                            <li key={match.asset_id} className={styles.duplicateMatch}>
                              <span>
                                {match.name} ·{' '}
                                {formatter.dateTime(new Date(match.uploaded_at), {
                                  dateStyle: 'medium',
                                })}
                              </span>
                              <Button
                                size="xs"
                                variant="secondary"
                                onClick={() => void useExistingAfterDuplicate(match)}
                              >
                                {t('upload.useExisting')}
                              </Button>
                            </li>
                          ))}
                        </ul>
                        {duplicateQuestion.postUpload ? (
                          <Button size="xs" variant="neutral" onClick={keepBothAfterDuplicate}>
                            {t('upload.keepBoth')}
                          </Button>
                        ) : (
                          <Button size="xs" variant="neutral" onClick={uploadDespiteDuplicate}>
                            {t('upload.uploadAnyway')}
                          </Button>
                        )}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}

            <Field label={t('upload.titleLabel')}>
              <Input
                id="dam-upload-title"
                value={uploadForm.title}
                onChange={(event) =>
                  setUploadForm((prev) => ({ ...prev, title: event.target.value }))
                }
                placeholder={t('upload.optionalTitle')}
              />
            </Field>
            <Field label={t('upload.descriptionLabel')}>
              <Textarea
                id="dam-upload-description"
                rows={3}
                value={uploadForm.description}
                onChange={(event) =>
                  setUploadForm((prev) => ({ ...prev, description: event.target.value }))
                }
                placeholder={t('upload.optionalDescription')}
              />
            </Field>
            <div className={styles.formRow}>
              <Field label={t('upload.entityType')}>
                <Input
                  id="dam-upload-entity-type"
                  value={uploadForm.entityType}
                  onChange={(event) =>
                    setUploadForm((prev) => ({ ...prev, entityType: event.target.value }))
                  }
                  placeholder={t('upload.projectTaskContact')}
                />
              </Field>
              <Field label={t('upload.entityId')}>
                <Input
                  id="dam-upload-entity-id"
                  value={uploadForm.entityId}
                  onChange={(event) =>
                    setUploadForm((prev) => ({ ...prev, entityId: event.target.value }))
                  }
                  placeholder={t('upload.uuid')}
                />
              </Field>
            </div>
            <div className={styles.checks}>
              <div className={styles.check}>
                <Checkbox
                  id="dam-upload-read-only"
                  checked={uploadForm.readOnly}
                  onCheckedChange={(checked) =>
                    setUploadForm((prev) => ({ ...prev, readOnly: checked === true }))
                  }
                />
                <Label htmlFor="dam-upload-read-only">{t('upload.readOnly')}</Label>
              </div>
              <div className={styles.check}>
                <Checkbox
                  id="dam-upload-no-ai"
                  aria-describedby="dam-upload-no-ai-hint"
                  checked={uploadForm.noAiUsage}
                  onCheckedChange={(checked) =>
                    setUploadForm((prev) => ({ ...prev, noAiUsage: checked === true }))
                  }
                />
                <Label htmlFor="dam-upload-no-ai">{t('upload.noAiUsage')}</Label>
              </div>
            </div>
            <p id="dam-upload-no-ai-hint" className={styles.hint}>
              {t('details.noAiUsageHint')}
            </p>
          </div>

          <DialogFooter>
            <Button
              variant="neutral"
              size="sm"
              onClick={() => setUploadOpen(false)}
              disabled={uploading}
            >
              {t('actions.cancel')}
            </Button>
            <Button
              size="sm"
              leadingIcon="action.upload"
              loading={uploading}
              onClick={() => void handleUpload()}
              disabled={
                duplicateQuestion !== null ||
                !uploadQueue.some((entry) => entry.status === 'queued')
              }
            >
              {uploading
                ? t('upload.uploading')
                : t('upload.uploadQueued', {
                    count: uploadQueue.filter((entry) => entry.status === 'queued').length,
                  })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={createFolderActive && !isNarrowViewport}
        onOpenChange={(open) => {
          if (open) openCreateFolder()
          else closeCreateFolder()
        }}
      >
        <DialogContent
          title={t('collections.create')}
          description={t('collections.description')}
          closeLabel={t('actions.cancel')}
        >
          <div className={styles.form}>
            <Field label={t('collections.name')}>
              <Input
                id="dam-folder-name"
                value={newFolderName}
                onChange={(event) => setNewFolderName(event.target.value)}
                placeholder={t('collections.namePlaceholder')}
              />
            </Field>
            <div className={styles.formField}>
              <Label id="dam-folder-parent-label" htmlFor="dam-folder-parent">
                {t('collections.parent')}
              </Label>
              <Select
                value={newFolderParent || 'root'}
                onValueChange={(value) => setNewFolderParent(value === 'root' ? '' : value)}
              >
                <SelectTrigger
                  id="dam-folder-parent"
                  fill
                  aria-labelledby="dam-folder-parent-label"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="root">{t('collections.topLevel')}</SelectItem>
                  {folders.map((folder) => (
                    <SelectItem key={folder.id} value={folder.id}>
                      {folder.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="neutral" size="sm" onClick={closeCreateFolder}>
              {t('actions.cancel')}
            </Button>
            <Button size="sm" onClick={() => void handleCreateFolder()}>
              {t('collections.createAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <DamQuickLook
        open={quickLookOpen}
        asset={detailAsset?.id === detailAssetId ? detailAsset : null}
        isLoading={detailLoading || Boolean(detailAssetId && detailAsset?.id !== detailAssetId)}
        current={currentIndex + 1}
        count={sortedItems.length}
        canGoPrevious={currentIndex > 0}
        canGoNext={
          currentIndex >= 0 && (currentIndex < sortedItems.length - 1 || Boolean(nextCursor))
        }
        onOpenChange={setQuickLookOpen}
        onPrevious={() => void stepSelection(-1)}
        onNext={() => void stepSelection(1)}
        onDownload={() => {
          if (detailAssetId) void handleDownload(detailAssetId)
        }}
      />

      {phoneDrawer ? (
        detailAssetId && !quickLookOpen ? <DamDetailInspector {...inspectorProps} inDrawer /> : null
      ) : (
        <Sheet
          open={!isDesktopInspector && Boolean(detailAssetId) && !quickLookOpen}
          onOpenChange={(open) => {
            if (!open && !isDesktopInspector && !quickLookOpen) closeDetails()
          }}
        >
          <SheetContent
            side="right"
            size="lg"
            visuallyHiddenHeader
            flush
            closeLabel={t('details.close')}
            title={
              detailLoading
                ? t('page.loadingDetails')
                : detailAsset
                  ? t('page.fileDetailsFor', {
                      title: detailAsset.title || detailAsset.original_filename,
                    })
                  : t('page.fileDetails')
            }
          >
            <div className={styles.detailSheet}>
              <DamDetailInspector {...inspectorProps} />
            </div>
          </SheetContent>
        </Sheet>
      )}

      <AlertDialog
        open={Boolean(deleteIntent)}
        onOpenChange={(open) => {
          if (!open && !deleteBusy) {
            setDeleteIntent(null)
          }
        }}
      >
        <AlertDialogContent
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            // Focus starts on the confirm button, the last one of the dialog.
            const buttons = (event.currentTarget as HTMLElement | null)?.querySelectorAll('button')
            if (buttons?.length) buttons[buttons.length - 1].focus()
          }}
          title={
            deleteIntent?.kind === 'bulk'
              ? t('delete.bulkTitle', { count: deleteIntent.assetIds.length })
              : deleteIntent?.kind === 'version'
                ? t('delete.versionTitle', { label: deleteIntent.label })
                : deleteIntent
                  ? t('delete.fileTitle', { label: deleteIntent.label })
                  : t('delete.defaultTitle')
          }
          description={
            deleteIntent?.kind === 'bulk'
              ? t('delete.bulkDescription')
              : deleteIntent?.kind === 'version'
                ? t('delete.versionDescription')
                : t('delete.fileDescription')
          }
          cancelLabel={t('actions.cancel')}
          confirmLabel={
            deleteIntent?.kind === 'version' ? t('actions.deleteVersion') : t('actions.delete')
          }
          confirmLoading={deleteBusy}
          onConfirm={(event) => {
            event.preventDefault()
            void confirmDelete()
          }}
        />
      </AlertDialog>
    </>
  )
}
