'use client'

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useRouter, useSearchParams } from 'next/navigation'
import * as React from 'react'

import type { ChatRailRow } from '@/components/layout/chat-rail/chat-rail-model'
import type {
  GlobalNavigationContextGroup,
  GlobalNavigationContextItem,
  GlobalNavigationContextPendingItem,
  GlobalNavigationContextRowActions,
  GlobalNavigationContextScope,
  GlobalNavigationContextSearch,
} from '@/design-system/layout/GlobalNavigation'
import { ToastAction } from '@/design-system/primitives/Toast'
import { toChatAppError } from '@/features/chat/data/api-errors'
import type { ChatList } from '@/features/chat/panes/menu/chat-list'
import {
  chatThreadOrganizationApi,
  type ChatThreadFolder,
  type ChatThreadOrganization,
  type ChatThreadPlacement,
  type ChatThreadPin,
} from '@/lib/api/chat-thread-organization'
import {
  chatQueryKeys,
  renameThreadInCache,
  usePinnedChatThreads,
  useCurrentChatTenantId,
  useDeleteThread,
  useInfiniteChatThreads,
  useSetThreadSharing,
  useUpdateThread,
  type ChatThread,
} from '@/lib/chat-queries'
import { chatConversationHref, isNewConversationOpen, startNewConversation } from '@/lib/chat-navigation'
import { resolveClientTimezone, subscribeToTimezoneChange } from '@/lib/locale-cookie'
import { useToast } from '@/lib/toast'

/**
 * How long a destructive row action stays reversible before it becomes real.
 *
 * Archiving is reversible on the server, so it is sent immediately and undone with the opposite
 * write. Deleting a thread cascades its messages and cannot be undone, so the request is held
 * for this window instead — the row leaves the list at once, and the network call only happens
 * when the window closes with no undo. Six seconds is the destructive-action rule in the states
 * contract; `--sara-motion-notice-decay` (9s) is the longer, non-destructive notice dwell.
 */
export const THREAD_UNDO_WINDOW_MS = 6_000

/** How many threads the sidebar loads per page; search filters what is loaded, not the server. */
export const SIDEBAR_THREAD_PAGE_SIZE = 20
/** A pinned-chats first load older than this stops reading as "loading" and offers a retry. */
export const PINS_STALL_MS = 10_000

/**
 * Substring match used by the thread search.
 *
 * It reads the title and the last message the list already holds — the same two fields the
 * legacy conversation list searched — and it filters loaded threads only. There is no thread
 * search endpoint, so promising a workspace-wide search here would be a lie; what the reader
 * sees filtered is exactly what the list has fetched.
 */
export function matchesThreadQuery(
  thread: { title: string | null; last_message: { content: string | null } | null },
  query: string
): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return `${thread.title ?? ''} ${thread.last_message?.content ?? ''}`
    .toLowerCase()
    .includes(needle)
}

/** The date buckets the conversation list groups into, newest first. */
export const CHAT_DATE_GROUPS = ['today', 'yesterday', 'week', 'earlier'] as const

export type ChatDateGroup = (typeof CHAT_DATE_GROUPS)[number]

const MS_PER_DAY = 86_400_000

/**
 * Whole calendar days since the Unix epoch, counted in one timezone.
 *
 * The list groups by the reader's own day, not by UTC: a conversation at 23:30 Vienna is "today"
 * for a reader in Vienna while UTC already reads tomorrow. `null` means the timezone or the value
 * could not be resolved, and the caller then leaves the row ungrouped rather than guessing a bucket.
 */
function localDayIndex(value: number, timeZone: string): number | null {
  if (!Number.isFinite(value)) return null
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(value))
  } catch {
    // An unknown timezone name is a broken cookie, not a broken conversation.
    return null
  }
  const read = (type: 'year' | 'month' | 'day') =>
    Number(parts.find((part) => part.type === type)?.value)
  const year = read('year')
  const month = read('month')
  const day = read('day')
  if (!year || !month || !day) return null
  return Math.floor(Date.UTC(year, month - 1, day) / MS_PER_DAY)
}

/**
 * Which of the four date buckets a timestamp falls into, judged against `now` in `timeZone`.
 *
 * Pure and exported for its own test: the boundaries are the reader's local calendar day and the
 * reader's local Monday, so "yesterday" wins over "this week" even when yesterday was last week's
 * Sunday. A timestamp at or after `now` (a clock ahead of the server) reads as today rather than
 * landing in a bucket that says it is older than it looks.
 */
export function resolveChatDateGroup(
  timestamp: string | number | null | undefined,
  now: Date,
  timeZone: string
): ChatDateGroup | null {
  const at = typeof timestamp === 'number' ? timestamp : Date.parse(timestamp ?? '')
  const day = localDayIndex(at, timeZone)
  const today = localDayIndex(now.getTime(), timeZone)
  if (day === null || today === null) return null
  const age = today - day
  if (age <= 0) return 'today'
  if (age === 1) return 'yesterday'
  // 1970-01-01 was a Thursday, so day index 4 modulo 7 is Saturday's neighbour: 0 = Sunday.
  const weekday = ((today + 4) % 7 + 7) % 7
  const mondayOfThisWeek = today - ((weekday + 6) % 7)
  return day >= mondayOfThisWeek ? 'week' : 'earlier'
}

/**
 * The timestamp a conversation's bucket is decided by: its own last update, else the last message
 * it carries, else its creation. Every one of them is optional on the read model, so a thread with
 * none of the three has no date to group by and stays out of the buckets.
 */
export function chatThreadActivityAt(thread: {
  updated_at?: string | null
  created_at?: string | null
  last_message?: { created_at?: string | null } | null
}): string | null {
  return thread.updated_at || thread.last_message?.created_at || thread.created_at || null
}

/**
 * The two sidebar fields Core computes per thread row (SPEC §2): the row kind from the first user
 * message's attachments and whether an audio-presentation job for the conversation is still
 * running. Both are in the thread-list response and are narrowed from `unknown` here.
 * Older responses without the sharing fields follow the original owned, private row behavior.
 */
export function readChatThreadRailExtras(
  thread: ChatThread
): Pick<ChatRailRow, 'kind' | 'running' | 'shared' | 'owned' | 'empty'> {
  const extra = thread as { kind?: unknown; running_presentation?: unknown }
  const kind = extra.kind
  return {
    kind: kind === 'audio' || kind === 'document' ? kind : 'chat',
    running: extra.running_presentation === true,
    shared: thread.visibility === 'tenant',
    owned: thread.is_owner !== false,
    empty: thread.message_count === 0,
  }
}

/** An archive or a delete inside its undo window. */
interface HeldThread {
  action: 'archived' | 'deleted'
  timer: ReturnType<typeof setTimeout>
  notice: { dismiss: () => void }
  onError: (error: unknown) => void
  /** It was the conversation on screen, so an undo brings it back there. */
  wasOpen: boolean
}

/** A folder delete inside its undo window: written now, reversible until the window closes. */
export interface ChatFolderPendingItem {
  id: string
  name: string
}

/**
 * Partitions already-filtered rows into their date buckets, dropping buckets with no rows.
 *
 * `labels` is the caller's translated heading per bucket; a caller that passed none gets `[]` and
 * renders the flat list, which is also the answer whenever the partition would not be complete.
 * A row with no resolvable timestamp has no honest bucket, and putting it in one anyway — or
 * leaving it out of the grouped view — would hide a conversation the reader is entitled to see, so
 * one undated row costs the grouping rather than the row. The order is `CHAT_DATE_GROUPS`, not the
 * order the rows arrived in, so the list reads newest first even if a page of older threads lands
 * before a newer one.
 */
export function groupChatRecents(
  entries: ReadonlyArray<{ item: GlobalNavigationContextItem; at: string | null }>,
  labels: Readonly<Record<ChatDateGroup, string>> | null | undefined,
  now: Date,
  timeZone: string
): GlobalNavigationContextGroup[] {
  if (!labels || entries.length === 0) return []
  const buckets = new Map<ChatDateGroup, GlobalNavigationContextItem[]>()
  let dated = 0
  for (const entry of entries) {
    const group = resolveChatDateGroup(entry.at, now, timeZone)
    if (!group) continue
    dated += 1
    const bucket = buckets.get(group)
    if (bucket) bucket.push(entry.item)
    else buckets.set(group, [entry.item])
  }
  if (dated !== entries.length) return []
  return CHAT_DATE_GROUPS.flatMap((group) => {
    const items = buckets.get(group)
    return items?.length ? [{ key: group, label: labels[group], items }] : []
  })
}

/**
 * Everything a surface needs to render the chat Recents inventory, in the shape
 * `NavigationContextSection` consumes.
 */
export interface ChatRecents extends ChatList {
  scope: GlobalNavigationContextScope
  onScopeChange: (scope: GlobalNavigationContextScope) => void
  search: GlobalNavigationContextSearch
  items: readonly GlobalNavigationContextItem[]
  /** Server total for this archived/active list filter; null until the first page arrives. */
  totalCount: number | null
  pinsLoading?: boolean
  pinLoadError?: boolean
  onRetryPins?: () => void
  /**
   * The same rows as `items`, partitioned by date and carrying each bucket's own heading.
   *
   * It is a partition, never a filter: every item appears in exactly one group, so a surface that
   * renders the groups shows the same conversations as one that renders the flat list. Empty when
   * the caller passed no headings — then the flat list is what renders.
   */
  groups: readonly GlobalNavigationContextGroup[]
  pending: readonly GlobalNavigationContextPendingItem[]
  rowActions: GlobalNavigationContextRowActions
  onUndo: (id: string) => void
  /**
   * The moment and timezone the date buckets are judged against, so a surface that partitions the
   * rows itself (the rail) buckets them by the same clock the flat grouping used — one "today",
   * not one per surface.
   */
  now: Date
  timeZone: string
  /**
   * The same visible rows as `items`, with the rail's presentation, date and sharing metadata.
   */
  railRows: readonly ChatRailRow[]
  /**
   * Whether this database has the pin/folder tables at all.
   *
   * `false` while the migration train has not applied them (Core answers `supported: false`, or
   * `409 chat_organization_unavailable` on writes): the surfaces then draw no PINNED/FOLDERS
   * markup and no pin/folder menu items at all, because a control that cannot write is a dead
   * button pretending otherwise.
   */
  organizationSupported: boolean
  pins: readonly ChatThreadPin[]
  folders: readonly ChatThreadFolder[]
  placements: readonly ChatThreadPlacement[]
  /** The tenant's chat-uploads folder and file count; `null` hides the rail's footer row. */
  filesFromChats: { folder_id: string; count: number } | null
  /** Folder deletes inside their undo window, newest first. */
  folderPending: readonly ChatFolderPendingItem[]
  onCreateFolder: (name: string) => void
  /** The same, for a caller that goes on with the folder it made. */
  createFolder: (name: string) => Promise<ChatThreadFolder>
  onRenameFolder: (id: string, name: string) => void
  /** Written now, reversible for `THREAD_UNDO_WINDOW_MS` — the archive pattern, one folder up. */
  onDeleteFolder: (id: string) => void
  onRestoreFolder: (id: string) => void
  onUndoFolder: (id: string) => void
  onReorderFolders: (order: readonly string[]) => void
  onMoveThreadToFolder: (threadId: string, folderId: string | null) => void
  onSetPinned: (threadId: string, pinned: boolean) => void
  /** More conversations exist beyond the loaded pages; the surfaces load them as the reader scrolls. */
  hasMore: boolean
  loadingMore: boolean
  onLoadMore: () => void
}

/** What the toasts of this inventory say. */
export interface ChatRecentsCopy {
  sharedNotice: string
  unsharedNotice: string
  shareFailed: string
  archivedNotice: string
  deletedNotice: string
  undo: string
  changeFailed: string
  scratchpadDeleteForbidden: string
}

/**
 * The one Recents state for the chat surface, published to whichever surfaces render it.
 *
 * The rail (desktop), the history drawer (phone) and — until the rail replaced it — the app
 * navigation's context section all read this same object, so one undo window, one scope and one
 * search serve every surface. A surface outside the chat route gets `null` rather than a second
 * inventory.
 */
export const ChatRecentsContext = React.createContext<ChatRecents | null>(null)

export function useChatRecentsSurface(): ChatRecents | null {
  return React.useContext(ChatRecentsContext)
}

/**
 * The chat surface's Recents state: threads from the read model, row actions, undo, and search.
 *
 * It is a hook rather than a component because two surfaces show the same inventory — the desktop
 * sidebar section and the mobile history drawer — and each of them renders it differently. Holding
 * the state here means one undo window, one scope, one search across both, instead of two lists
 * that disagree about what was just archived.
 *
 * The shell may retain the hook across routes with `enabled=false`; no thread or organization
 * request runs off the chat surface. Other callers keep the original enabled-by-default contract.
 *
 * `groupLabels` is optional and owns the date headings: a caller that passes none gets an empty
 * `groups` and renders the flat list, exactly as before grouping existed. The words come from the
 * caller's message catalogue, never from a literal here, so the hook stays locale-free.
 */
export function useChatRecents(
  untitledLabel: string,
  copy: ChatRecentsCopy,
  searchFocusSignal?: number,
  groupLabels?: Readonly<Record<ChatDateGroup, string>> | null,
  enabled = true
): ChatRecents {
  const router = useRouter()
  const searchParams = useSearchParams()
  const activeConversationId = searchParams.get('conversation')
  const [scope, setScope] = React.useState<GlobalNavigationContextScope>('recents')
  const [query, setQuery] = React.useState('')
  const [pending, setPending] = React.useState<readonly GlobalNavigationContextPendingItem[]>([])
  /**
   * The moment the date buckets are judged against, and the timezone they are judged in.
   *
   * State rather than a `new Date()` inside the memo, so a list left open across midnight
   * re-buckets itself on the same 60-second cadence the shell's own clock already uses. The
   * timezone subscription is the shell's, so a reader who changes it does not have to reload for
   * "today" to mean their new today.
   */
  const [now, setNow] = React.useState(() => new Date())
  const [timeZone, setTimeZone] = React.useState(() => resolveClientTimezone())

  React.useEffect(() => {
    if (!enabled) return
    const intervalId = window.setInterval(() => setNow(new Date()), 60_000)
    const applyTimezone = () => setTimeZone(resolveClientTimezone())
    const unsubscribe = subscribeToTimezoneChange(applyTimezone)
    applyTimezone()
    return () => {
      window.clearInterval(intervalId)
      unsubscribe()
    }
  }, [enabled])
  const updateThread = useUpdateThread()
  const deleteThread = useDeleteThread()
  const { mutateAsync: setThreadSharing } = useSetThreadSharing()
  const { toast } = useToast()

  const onShareThread = React.useCallback(
    async (id: string, shared: boolean) => {
      try {
        const { visibility } = await setThreadSharing({
          id,
          visibility: shared ? 'private' : 'tenant',
        })
        toast({
          variant: 'success',
          title: visibility === 'tenant' ? copy.sharedNotice : copy.unsharedNotice,
        })
      } catch (error) {
        toast({
          variant: 'destructive',
          title: copy.shareFailed,
          description: error instanceof Error ? error.message : undefined,
        })
      }
    },
    [copy, setThreadSharing, toast]
  )

  const threadsQuery = useInfiniteChatThreads(
    {
      archived: scope === 'archived',
      limit: SIDEBAR_THREAD_PAGE_SIZE,
    },
    enabled
  )

  /**
   * The reader's pin/folder organization (SPEC §2). One query for the whole surface, partitioned
   * by tenant like every other chat query, and tolerant of both absent-tables answers: Core's
   * `supported: false` body and its `409 chat_organization_unavailable` both mean "this database
   * has no pins and folders yet", which the surfaces render as no PINNED/FOLDERS at all.
   */
  const tenantQuery = useCurrentChatTenantId(enabled)
  const tenantId = tenantQuery.data ?? ''
  const queryClient = useQueryClient()
  const organizationQueryKey = React.useMemo(
    () => ['chat-thread-organization', tenantId] as const,
    [tenantId]
  )
  const organizationQuery = useQuery({
    queryKey: [...organizationQueryKey],
    queryFn: () => chatThreadOrganizationApi.getOrganization(),
    enabled: enabled && tenantQuery.isSuccess && Boolean(tenantId),
    staleTime: 1000 * 60 * 2, // 2 minutes, the same cadence the thread list keeps
  })
  const pinnedThreadsQuery = usePinnedChatThreads({
    archived: scope === 'archived',
    enabled: enabled && scope !== 'deleted' && organizationQuery.data?.supported === true,
  })
  // "Loading" means the FIRST attempt only: no data, no error, no failed attempt being retried
  // (those have their own alert). It also ends after PINS_STALL_MS so a hung request cannot pin
  // a status line and a "…" counter over the rail forever.
  const pinsFirstLoad =
    pinnedThreadsQuery.isFetching &&
    !pinnedThreadsQuery.data &&
    !pinnedThreadsQuery.isError &&
    !(pinnedThreadsQuery.failureCount > 0)
  const [pinsStalled, setPinsStalled] = React.useState(false)
  React.useEffect(() => {
    if (!pinsFirstLoad) {
      setPinsStalled(false)
      return
    }
    const timer = setTimeout(() => setPinsStalled(true), PINS_STALL_MS)
    return () => clearTimeout(timer)
  }, [pinsFirstLoad])
  const invalidateOrganization = React.useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: [...chatQueryKeys.threads, 'pinned'] })
    void queryClient.invalidateQueries({ queryKey: [...organizationQueryKey] })
  }, [queryClient, organizationQueryKey])

  /**
   * What was archived or deleted and can still be taken back, by thread. A ref, because the toast's button
   * outlives the render it was made in.
   */
  const heldRef = React.useRef(new Map<string, HeldThread>())
  const updateThreadRef = React.useRef(updateThread)
  updateThreadRef.current = updateThread
  const deleteThreadRef = React.useRef(deleteThread)
  deleteThreadRef.current = deleteThread
  const folderTimersRef = React.useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const [folderPending, setFolderPending] = React.useState<readonly ChatFolderPendingItem[]>([])

  React.useEffect(() => {
    const allHeld = heldRef.current
    const folderTimers = folderTimersRef.current
    return () => {
      for (const [id, held] of allHeld) {
        clearTimeout(held.timer)
        held.notice.dismiss()
        // Leaving the surface is not an undo. A delete that was asked for still happens.
        if (held.action === 'deleted') void deleteThreadRef.current.mutateAsync(id).catch(held.onError)
      }
      allHeld.clear()
      // A folder delete was already written when it was asked for, so leaving only drops the
      // undo window's notice — there is nothing left to flush.
      for (const timer of folderTimers.values()) clearTimeout(timer)
      folderTimers.clear()
    }
  }, [enabled])

  /** Ends the undo window of a thread, and with it the toast: a button that no longer undoes is not shown. */
  const release = React.useCallback((id: string) => {
    const held = heldRef.current.get(id)
    if (!held) return null
    clearTimeout(held.timer)
    held.notice.dismiss()
    heldRef.current.delete(id)
    setPending((current) => current.filter((item) => item.id !== id))
    return held
  }, [])

  const changeFailed = React.useCallback(
    (error?: unknown) => {
      const denied = error && toChatAppError(error).code === 'CHAT_SCRATCHPAD_DELETE_FORBIDDEN'
      toast({ variant: 'destructive', title: denied ? copy.scratchpadDeleteForbidden : copy.changeFailed })
    },
    [copy, toast]
  )

  const onUndo = React.useCallback(
    (id: string) => {
      const held = release(id)
      if (!held) return
      if (held.action === 'archived') {
        updateThreadRef.current.mutate({ id, data: { is_archived: false } }, { onError: changeFailed })
      }
      // Back to where the reader was, unless they have gone on to something else since.
      if (held.wasOpen && isNewConversationOpen()) router.push(chatConversationHref(id), { scroll: false })
    },
    [changeFailed, release, router]
  )

  const threads = React.useMemo(
    () => {
      const loaded = threadsQuery.data?.pages.flatMap((page) => page.threads) ?? []
      const rows = new Map((pinnedThreadsQuery.data ?? []).map((thread) => [thread.id, thread]))
      // The recency page wins when it has fresher metadata; never render the same thread twice.
      for (const thread of loaded) rows.set(thread.id, thread)
      return [...rows.values()]
    },
    [threadsQuery.data, pinnedThreadsQuery.data]
  )
  const titleOf = React.useCallback(
    (id: string) => threads.find((thread) => thread.id === id)?.title?.trim() || untitledLabel,
    [threads, untitledLabel]
  )

  /**
   * The rows the reader may see right now, each still carrying the timestamp it was grouped by.
   *
   * One memo feeds both the flat list and the date buckets so the two can never disagree about
   * what the current scope, search and undo window left visible.
   */
  const visibleEntries = React.useMemo(
    () =>
      // Deleting cascades the thread's messages, so there is no server-side deleted list to read.
      // The Deleted scope holds exactly what is still inside its undo window and nothing else.
      scope === 'deleted'
        ? []
        : threads
            .filter((thread) => !pending.some((entry) => entry.id === thread.id &&
              !(scope === 'archived' && entry.action === 'archived')))
            .filter((thread) => matchesThreadQuery(thread, query))
            .map((thread) => {
              const extras = readChatThreadRailExtras(thread)
              return {
                at: chatThreadActivityAt(thread),
                extras,
                item: {
                  id: thread.id,
                  href: `/chat?conversation=${encodeURIComponent(thread.id)}`,
                  title: thread.title?.trim() || untitledLabel,
                  active: thread.id === activeConversationId,
                } satisfies GlobalNavigationContextItem,
              }
            }),
    [activeConversationId, pending, query, scope, threads, untitledLabel]
  )

  const items = React.useMemo<GlobalNavigationContextItem[]>(
    () => visibleEntries.map((entry) => entry.item),
    [visibleEntries]
  )

  /** The same visible rows in the shape the rail partitions and paints (SPEC §2). */
  const railRows = React.useMemo<ChatRailRow[]>(
    () =>
      visibleEntries.map((entry) => ({
        id: entry.item.id,
        href: entry.item.href,
        title: entry.item.title,
        active: entry.item.active,
        ...entry.extras,
        at: entry.at,
      })),
    [visibleEntries]
  )

  const groups = React.useMemo(
    () => groupChatRecents(visibleEntries, groupLabels, now, timeZone),
    [groupLabels, now, timeZone, visibleEntries]
  )

  // The toast says what was just archived. Only the Deleted view lists what is held: it is all it holds.
  const visiblePending = React.useMemo(
    () => (scope === 'deleted' ? pending.filter((entry) => entry.action === 'deleted') : []),
    [pending, scope]
  )

  const onRemoveThread = React.useCallback(
    (id: string, action: 'archived' | 'deleted', title: string) => {
      release(id)
      const wasOpen = id === activeConversationId
      if (wasOpen) startNewConversation(router)
      const notice = toast({
        variant: 'success',
        title: `${action === 'archived' ? copy.archivedNotice : copy.deletedNotice}: ${title}`,
        duration: THREAD_UNDO_WINDOW_MS,
        action: React.createElement(ToastAction, { altText: copy.undo, onClick: () => onUndo(id) }, copy.undo),
      })
      heldRef.current.set(id, {
        action,
        notice,
        onError: changeFailed,
        wasOpen,
        timer: setTimeout(() => {
          release(id)
          if (action === 'deleted') deleteThreadRef.current.mutate(id, { onError: changeFailed })
        }, THREAD_UNDO_WINDOW_MS),
      })
      setPending((current) => [{ id, title, action }, ...current.filter((item) => item.id !== id)])
      // Archiving is reversible on the server, so it is written now and undone by the opposite
      // write. Only the delete has to be held back.
      if (action === 'archived') {
        updateThreadRef.current.mutate({ id, data: { is_archived: true } }, {
          onError: () => {
            release(id)
            changeFailed()
          },
        })
      }
    },
    [activeConversationId, changeFailed, copy, onUndo, release, router, toast]
  )

  const rowActions = React.useMemo<GlobalNavigationContextRowActions>(
    () => ({
      onRename: (id: string, title: string) => {
        renameThreadInCache(queryClient, id, title)
        updateThreadRef.current.mutate({ id, data: { title } }, {
          onError: () => {
            void queryClient.invalidateQueries({ queryKey: chatQueryKeys.threads })
            changeFailed()
          },
        })
      },
      onArchive: (id: string) => onRemoveThread(id, 'archived', titleOf(id)),
      onRestore: (id: string) =>
        updateThreadRef.current.mutate({ id, data: { is_archived: false } }, { onError: changeFailed }),
      onDelete: (id: string) => onRemoveThread(id, 'deleted', titleOf(id)),
    }),
    [changeFailed, onRemoveThread, queryClient, titleOf]
  )

  const onScopeChange = React.useCallback((next: GlobalNavigationContextScope) => {
    setScope(next)
    setQuery('')
  }, [])

  const search = React.useMemo<GlobalNavigationContextSearch>(
    () => ({ value: query, onValueChange: setQuery, focusSignal: searchFocusSignal }),
    [query, searchFocusSignal]
  )

  const organization = organizationQuery.data
  // A failed read (transport, auth, or Core's absent-tables 409 on a write-only surface) leaves
  // `isSuccess` false, which reads exactly like `supported: false`: no pins, no folders, no dead
  // buttons. The rail never has to name the reason to draw the honest thing.
  const organizationSupported = organizationQuery.isSuccess && organization?.supported === true
  const pins = organizationSupported ? (organization?.pins ?? []) : []
  const folders = organizationSupported ? (organization?.folders ?? []) : []
  const placements = organizationSupported ? (organization?.placements ?? []) : []
  const filesFromChats = organizationSupported ? (organization?.files_from_chats ?? null) : null

  const createFolderMutation = useMutation({
    mutationFn: (name: string) => chatThreadOrganizationApi.createFolder(name),
    onSuccess: invalidateOrganization,
  })
  const renameFolderMutation = useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) =>
      chatThreadOrganizationApi.updateFolder(id, { name }),
    onSuccess: invalidateOrganization,
  })
  const deleteFolderMutation = useMutation({
    mutationFn: (id: string) => chatThreadOrganizationApi.deleteFolder(id),
    onSuccess: invalidateOrganization,
  })
  const restoreFolderMutation = useMutation({
    mutationFn: (id: string) => chatThreadOrganizationApi.restoreFolder(id),
    onSuccess: invalidateOrganization,
  })
  const reorderFoldersMutation = useMutation({
    mutationFn: (order: readonly string[]) =>
      chatThreadOrganizationApi.reorderFolders([...order]),
    onSuccess: invalidateOrganization,
  })
  const readerStateMutation = useMutation({
    mutationFn: ({
      threadId,
      patch,
    }: {
      threadId: string
      patch: { pinned?: boolean; folder_id?: string | null }
    }) => chatThreadOrganizationApi.setReaderState(threadId, patch),
    // Optimistic: the rail moves the row at once; the refetch afterwards only confirms it.
    onMutate: async ({ threadId, patch }) => {
      await queryClient.cancelQueries({ queryKey: [...organizationQueryKey] })
      const previous = queryClient.getQueryData<ChatThreadOrganization>([...organizationQueryKey])
      if (previous) {
        const next: ChatThreadOrganization = { ...previous }
        if (patch.folder_id !== undefined) {
          const others = previous.placements.filter((entry) => entry.thread_id !== threadId)
          next.placements = patch.folder_id
            ? [...others, { thread_id: threadId, folder_id: patch.folder_id }]
            : others
        }
        if (patch.pinned !== undefined) {
          const others = previous.pins.filter((entry) => entry.thread_id !== threadId)
          next.pins = patch.pinned
            ? [...others, { thread_id: threadId, pinned_at: new Date().toISOString() }]
            : others
        }
        queryClient.setQueryData([...organizationQueryKey], next)
      }
      return { previous }
    },
    onError: (_error, _variables, context) => {
      if (context?.previous) queryClient.setQueryData([...organizationQueryKey], context.previous)
    },
    onSettled: invalidateOrganization,
  })

  const onCreateFolder = React.useCallback(
    (name: string) => {
      if (!organizationSupported) return
      createFolderMutation.mutate(name)
    },
    [createFolderMutation, organizationSupported]
  )

  const { mutateAsync: writeFolder } = createFolderMutation
  const createFolder = React.useCallback((name: string) => writeFolder(name), [writeFolder])

  const onRenameFolder = React.useCallback(
    (id: string, name: string) => {
      if (!organizationSupported) return
      renameFolderMutation.mutate({ id, name })
    },
    [organizationSupported, renameFolderMutation]
  )

  const onDeleteFolder = React.useCallback(
    (id: string) => {
      if (!organizationSupported) return
      const name = folders.find((folder) => folder.id === id)?.name ?? ''
      // The archive pattern, one level up: the delete is written now and the notice stays
      // reversible for the undo window; undo restores the folder server-side.
      deleteFolderMutation.mutate(id)
      const running = folderTimersRef.current.get(id)
      if (running) clearTimeout(running)
      setFolderPending((current) => [{ id, name }, ...current.filter((entry) => entry.id !== id)])
      folderTimersRef.current.set(
        id,
        setTimeout(() => {
          folderTimersRef.current.delete(id)
          setFolderPending((current) => current.filter((entry) => entry.id !== id))
        }, THREAD_UNDO_WINDOW_MS)
      )
    },
    [deleteFolderMutation, folders, organizationSupported]
  )

  const onRestoreFolder = React.useCallback(
    (id: string) => {
      if (!organizationSupported) return
      restoreFolderMutation.mutate(id)
    },
    [organizationSupported, restoreFolderMutation]
  )

  const onUndoFolder = React.useCallback((id: string) => {
    const timer = folderTimersRef.current.get(id)
    if (timer) clearTimeout(timer)
    folderTimersRef.current.delete(id)
    setFolderPending((current) => current.filter((entry) => entry.id !== id))
    restoreFolderMutation.mutate(id)
  }, [restoreFolderMutation])

  const onReorderFolders = React.useCallback(
    (order: readonly string[]) => {
      if (!organizationSupported) return
      reorderFoldersMutation.mutate(order)
    },
    [organizationSupported, reorderFoldersMutation]
  )

  const onMoveThreadToFolder = React.useCallback(
    (threadId: string, folderId: string | null) => {
      if (!organizationSupported) return
      readerStateMutation.mutate({ threadId, patch: { folder_id: folderId } })
    },
    [organizationSupported, readerStateMutation]
  )

  const onSetPinned = React.useCallback(
    (threadId: string, pinned: boolean) => {
      if (!organizationSupported) return
      readerStateMutation.mutate({ threadId, patch: { pinned } })
    },
    [organizationSupported, readerStateMutation]
  )

  const { mutateAsync: writeReaderState } = readerStateMutation
  const organizeThread = React.useCallback(
    async (threadId: string, patch: { pinned?: boolean; folder_id?: string | null }) => {
      await writeReaderState({ threadId, patch })
    },
    [writeReaderState]
  )

  const { hasNextPage, isFetchingNextPage, fetchNextPage } = threadsQuery
  const onLoadMore = React.useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage()
  }, [fetchNextPage, hasNextPage, isFetchingNextPage])

  return {
    scope,
    onScopeChange,
    search,
    items,
    pinsLoading: pinsFirstLoad && !pinsStalled,
    // A first load that never settles is a failure the reader can retry, not an endless spinner.
    pinLoadError: pinnedThreadsQuery.isError || pinsStalled,
    onRetryPins: () => { void pinnedThreadsQuery.refetch() },
    totalCount: scope === 'deleted' ? 0 : (threadsQuery.data?.pages[0]?.total ?? null),
    groups,
    pending: visiblePending,
    rowActions,
    onShareThread,
    onRemoveThread,
    onUndo,
    now,
    timeZone,
    railRows,
    organizationSupported,
    pins,
    folders,
    placements,
    filesFromChats,
    folderPending,
    onCreateFolder,
    createFolder,
    onRenameFolder,
    onDeleteFolder,
    onRestoreFolder,
    onUndoFolder,
    onReorderFolders,
    onMoveThreadToFolder,
    onSetPinned,
    organizeThread,
    hasMore: Boolean(threadsQuery.hasNextPage),
    loadingMore: threadsQuery.isFetchingNextPage,
    onLoadMore,
  }
}
