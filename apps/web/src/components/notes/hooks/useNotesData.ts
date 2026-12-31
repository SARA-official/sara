import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import type { Note, NoteDetail, NoteFolder, NoteStatus } from '@/lib/api/notes'
import { NotesApiError, notesApi } from '@/lib/api/notes'
import { discardPersistedNotesLists, notesListMatchesWorkspace, notesListQueryPrefix } from '@/lib/persisted-query-cache'
import { usePersistedQueryScope } from '@/lib/query-client'
import { sortNotesList, toNoteSummary } from '../lib/note-formatting'
import type { NotesSort } from '../NotesCatalogHeader'

/** 'all' or the id of a note folder. */
type FolderScope = string
const emptyNotes: Note[] = []

function isListAccessDenied(error: unknown): boolean {
  return error instanceof NotesApiError && (error.status === 401 || error.status === 403)
}

type UseNotesDataOptions = {
  userId?: string
  onError: (title: string, error: unknown) => void
  onRefreshSelectedNote: (list: Note[]) => void
  onCreated: (note: Note) => void
  onSelectedNotePatched: (detail: NoteDetail) => void
}

function listStatus(statusFilter: NoteStatus | 'all' | 'pinned'): NoteStatus | undefined {
  return statusFilter === 'all' || statusFilter === 'pinned' ? undefined : statusFilter
}

/** The complete list (every page) for a status, search text and order. */
async function fetchNotesList({
  status, search, sortMode, userId, workspaceId, signal,
}: {
  status: NoteStatus | undefined
  search: string
  sortMode: NotesSort
  userId: string
  workspaceId: string | undefined
  signal: AbortSignal
}): Promise<Note[]> {
  const list = await notesApi.listAllNotes({
    status,
    search: search || undefined,
    sort_by:
      sortMode === 'created_desc' || sortMode === 'created_asc' ? 'created_at' : 'updated_at',
    sort_order: sortMode === 'updated_asc' || sortMode === 'created_asc' ? 'asc' : 'desc',
  }, userId, signal)
  signal.throwIfAborted()
  if (workspaceId && !notesListMatchesWorkspace(list, workspaceId)) {
    throw new NotesApiError('Note list workspace changed', 403)
  }
  return sortMode.startsWith('title_')
    ? list.sort((a, b) => {
        const comparison = (a.title || '').localeCompare(b.title || '', undefined, {
          sensitivity: 'base',
        })
        return sortMode === 'title_asc' ? comparison : -comparison
      })
    : list
}

/** The folder and the pinned filter narrow the read list on the client. */
function scopeNotes(notes: Note[], folderScope: string, statusFilter: NoteStatus | 'all' | 'pinned') {
  const scoped =
    folderScope === 'all' ? notes : notes.filter((note) => note.note_folder_id === folderScope)
  return statusFilter === 'pinned' ? scoped.filter((note) => note.pinned) : scoped
}

/**
 * The phone search drawer: the same read as the page list, under its own query, so the list behind the
 * drawer (and its scroll position) stays as it is.
 */
export function useNotesSearch({
  userId, query, statusFilter, sortMode, folderScope,
}: {
  userId?: string
  query: string
  statusFilter: NoteStatus | 'all' | 'pinned'
  sortMode: NotesSort
  folderScope: string
}) {
  const [search, setSearch] = useState(query.trim())
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 220)
    return () => clearTimeout(timer)
  }, [query])
  const client = useQueryClient()
  const scope = usePersistedQueryScope()
  const tenantId = scope?.tenantId
  const workspaceId = scope?.workspaceId
  const status = listStatus(statusFilter)
  const { data, error, isFetching, isPending, refetch } = useQuery({
    queryKey: [...notesListQueryPrefix, { userId, tenantId, workspaceId }, { search, sortMode, status }] as const,
    enabled: Boolean(userId),
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnReconnect: false,
    retry: false,
    queryFn: async ({ signal }) => {
      try {
        return await fetchNotesList({ status, search, sortMode, userId: userId!, workspaceId, signal })
      } catch (readError) {
        if (!signal.aborted && isListAccessDenied(readError)) {
          void discardPersistedNotesLists(client)
        }
        throw readError
      }
    },
  })
  const allowed = isListAccessDenied(error) ? undefined : data
  const results = useMemo(
    () => scopeNotes(allowed ?? emptyNotes, folderScope, statusFilter),
    [allowed, folderScope, statusFilter]
  )
  return {
    results,
    /** Nothing to show yet, or the typed text has not been asked for. */
    loading: isPending || query.trim() !== search,
    failed: Boolean(error),
    retry: () => void refetch(),
    fetching: isFetching,
  }
}

export function useNotesData({
  userId,
  onError,
  onRefreshSelectedNote,
  onCreated,
  onSelectedNotePatched,
}: UseNotesDataOptions) {
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<NoteStatus | 'all' | 'pinned'>('active')
  const [sortMode, setSortMode] = useState<NotesSort>('updated_desc')
  const [folderScope, setFolderScope] = useState<FolderScope>('all')
  const [creatingInlineNote, setCreatingInlineNote] = useState(false)
  const [folders, setFolders] = useState<NoteFolder[]>([])

  const client = useQueryClient()
  const scope = usePersistedQueryScope()
  const tenantId = scope?.tenantId
  const workspaceId = scope?.workspaceId
  const status = listStatus(statusFilter)
  const queryKey = useMemo(() => [
    ...notesListQueryPrefix,
    { userId, tenantId, workspaceId },
    { search, sortMode, status },
  ] as const, [userId, tenantId, workspaceId, search, sortMode, status])
  const activeListKey = useRef(queryKey)
  useLayoutEffect(() => {
    activeListKey.current = queryKey
  }, [queryKey])

  const discardStoredLists = useCallback(() => {
    void discardPersistedNotesLists(client)
    client.removeQueries({ queryKey: notesListQueryPrefix, type: 'inactive' })
  }, [client])

  const { data, error, isFetching, isPending: loadingNotes, refetch } = useQuery({
    queryKey,
    enabled: Boolean(userId),
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnReconnect: false,
    retry: false,
    queryFn: async ({ signal }) => {
      try {
        return await fetchNotesList({ status, search, sortMode, userId: userId!, workspaceId, signal })
      } catch (readError) {
        if (!signal.aborted && isListAccessDenied(readError)) discardStoredLists()
        throw readError
      }
    },
  })
  const allowedList = isListAccessDenied(error) ? undefined : data
  const notes = allowedList ?? emptyNotes
  useEffect(() => {
    if (allowedList) onRefreshSelectedNote(allowedList)
  }, [allowedList, onRefreshSelectedNote])
  useEffect(() => {
    if (error) onError('Failed to load notes', error)
  }, [error, onError])

  /** A failed read is a state of its own: an empty list must never stand in for it. */
  const notesFailed = Boolean(error)
  const retryingNotes = notesFailed && isFetching
  const retryNotes = useCallback(() => {
    void refetch()
  }, [refetch])

  const applyNoteToList = useCallback((detail: NoteDetail) => {
    const key = activeListKey.current
    if (key[1].workspaceId && detail.tenant_id !== key[1].workspaceId) return
    const denied = isListAccessDenied(client.getQueryState(key)?.error)
    // A GET started before the write must not refill IndexedDB with the older rows.
    void client.cancelQueries({ queryKey: notesListQueryPrefix })
    discardStoredLists()
    client.setQueryData<Note[]>(key, (previous) => {
      const next = toNoteSummary(detail)
      const list = denied ? emptyNotes : previous ?? emptyNotes
      const index = list.findIndex((item) => item.id === next.id)
      if (index === -1) return sortNotesList([next, ...list])
      const copy = [...list]
      copy[index] = next
      return sortNotesList(copy)
    })
    return client.refetchQueries({ queryKey: key, exact: true, type: 'active' })
  }, [client, discardStoredLists])

  const loadNotes = useCallback(async () => {
    void client.cancelQueries({ queryKey: notesListQueryPrefix })
    discardStoredLists()
    await refetch()
  }, [client, discardStoredLists, refetch])

  const loadFolders = useCallback(async () => {
    try {
      setFolders(await notesApi.listFolders())
    } catch (error) {
      onError('Failed to load note folders', error)
    }
  }, [onError])

  useEffect(() => {
    void loadFolders()
  }, [loadFolders])

  const createInlineNote = useCallback(async () => {
    if (creatingInlineNote) return
    setCreatingInlineNote(true)
    try {
      const created = await notesApi.createNote({
        initial_markdown: '',
        note_folder_id: folderScope === 'all' ? null : folderScope,
      })
      void loadFolders()
      applyNoteToList(created)
      onCreated(created)
    } catch (error) {
      onError('Failed to create note', error)
    } finally {
      setCreatingInlineNote(false)
    }
  }, [applyNoteToList, creatingInlineNote, folderScope, loadFolders, onCreated, onError])

  const patchNote = useCallback(
    async (
      noteId: string,
      patch: {
        title?: string
        status?: NoteStatus
        pinned?: boolean
        note_folder_id?: string | null
      }
    ) => {
      try {
        const updated = await notesApi.patchNote(noteId, patch)
        const refresh = applyNoteToList(updated)
        onSelectedNotePatched(updated)
        if (patch.status === 'deleted') await refresh
        if (patch.status !== undefined || patch.note_folder_id !== undefined) void loadFolders()
      } catch (error) {
        onError('Failed to update note', error)
      }
    },
    [applyNoteToList, loadFolders, onError, onSelectedNotePatched]
  )

  const createFolder = useCallback(
    async (name: string) => {
      try {
        const created = await notesApi.createFolder(name)
        setFolders((previous) => [...previous, created])
      } catch (error) {
        onError('Failed to create folder', error)
      }
    },
    [onError]
  )

  const renameFolder = useCallback(
    async (folderId: string, name: string) => {
      try {
        await notesApi.renameFolder(folderId, name)
        setFolders((previous) =>
          previous.map((folder) => (folder.id === folderId ? { ...folder, name } : folder))
        )
      } catch (error) {
        onError('Failed to rename folder', error)
      }
    },
    [onError]
  )

  const deleteFolder = useCallback(
    async (folderId: string) => {
      try {
        await notesApi.deleteFolder(folderId)
        setFolders((previous) => previous.filter((folder) => folder.id !== folderId))
        setFolderScope((current) => (current === folderId ? 'all' : current))
        await loadNotes()
      } catch (error) {
        onError('Failed to delete folder', error)
      }
    },
    [loadNotes, onError]
  )

  const moveNoteToFolder = useCallback(
    (noteId: string, folderId: string | null) => patchNote(noteId, { note_folder_id: folderId }),
    [patchNote]
  )

  const visibleNotes = useMemo(
    () => scopeNotes(notes, folderScope, statusFilter),
    [folderScope, notes, statusFilter]
  )

  return {
    notes,
    loadingNotes,
    notesFailed,
    retryingNotes,
    retryNotes,
    searchInput,
    setSearchInput,
    search,
    setSearch,
    statusFilter,
    setStatusFilter,
    sortMode,
    setSortMode,
    folderScope,
    setFolderScope,
    creatingInlineNote,
    applyNoteToList,
    createInlineNote,
    patchNote,
    folders,
    createFolder,
    renameFolder,
    deleteFolder,
    moveNoteToFolder,
    visibleNotes,
  }
}
