import type { ChatDateGroup } from '@/components/layout/chat-recents'
import { CHAT_DATE_GROUPS, resolveChatDateGroup } from '@/components/layout/chat-recents'
import type {
  ChatThreadFolder,
  ChatThreadPlacement,
  ChatThreadPin,
} from '@/lib/api/chat-thread-organization'
import type { IconName } from '@/design-system/icons'

/**
 * The read model behind the chat rail's list (SPEC §2): one pure partition of the conversations
 * the reader may see into PINNED, FOLDERS and the shell's date groups, plus the icon each row
 * carries. Pure on purpose — the hook owns fetching and writing, the components own rendering,
 * and this file owns only "which row sits where", so the partition can be tested without either.
 */

/** What a conversation row's icon says about it; Core derives it from the first user message. */
export type ChatRailKind = 'audio' | 'document' | 'chat'

export interface ChatRailRow {
  id: string
  href: string
  title: string
  active: boolean
  kind: ChatRailKind
  /** An audio-presentation job for this conversation is still running. */
  running: boolean
  shared: boolean
  owned: boolean
  /** Nothing was said in it yet. */
  empty?: boolean
  /** The timestamp the date bucket is judged by; `null` leaves the row out of the buckets. */
  at: string | null
}

export interface ChatRailFolderSection {
  folder: ChatThreadFolder
  items: readonly ChatRailRow[]
  expanded: boolean
}

export interface ChatRailDateGroup {
  key: ChatDateGroup
  items: readonly ChatRailRow[]
}

export interface ChatRailSections {
  pinnedItems: readonly ChatRailRow[]
  folderSections: readonly ChatRailFolderSection[]
  dateGroups: readonly ChatRailDateGroup[]
  /**
   * Rows that are neither pinned nor filed and carry no resolvable date.
   *
   * The date groups owe the reader a complete partition of what they show, so a row with no
   * honest bucket cannot go into one — and cannot be dropped either, because that would hide a
   * conversation the reader is entitled to see. It renders as a flat tail after the groups.
   */
  undatedItems: readonly ChatRailRow[]
}

export interface BuildChatRailSectionsInput {
  /**
   * The rows the reader may see right now, already filtered by scope and search — the same
   * filtering the flat list has always applied. Their order is the order every section keeps.
   */
  items: readonly ChatRailRow[]
  pins: readonly ChatThreadPin[]
  folders: readonly ChatThreadFolder[]
  placements: readonly ChatThreadPlacement[]
  /** The active search query. Non-empty hides folders with zero matches entirely (SPEC §2(e)). */
  query: string
  now: Date
  timeZone: string
  /**
   * The folders the reader has opened or closed. Absent means "no opinion yet": a folder starts
   * expanded exactly when it holds the conversation the reader is in, which is the one state the
   * rail must never hide.
   */
  expandedFolderIds?: ReadonlySet<string>
}

/**
 * The icon a conversation row carries: a microphone for a recording, a document for an uploaded
 * file, the chat bubble for everything else. The names are existing registry semantics — the icon
 * vocabulary is frozen (`SaraIcon.test.tsx` pins all 113 names), so this maps kinds onto what the
 * registry already means rather than inventing glyphs.
 */
export function resolveChatRowIconName(kind: ChatRailKind | string | null | undefined): IconName {
  if (kind === 'audio') return 'action.record'
  if (kind === 'document') return 'entity.file'
  return 'navigation.chat'
}

/**
 * The folder order a drop produces: the dragged folder takes the target's place and the rest keep
 * their relative order. Returns the input order unchanged when the drop is a no-op (a folder
 * dropped on itself, or ids the caller does not own).
 */
export function resolveFolderReorder(
  order: readonly string[],
  draggedId: string,
  targetId: string
): string[] {
  if (draggedId === targetId) return [...order]
  const withoutDragged = order.filter((id) => id !== draggedId)
  if (withoutDragged.length === order.length) return [...order]
  const targetIndex = withoutDragged.indexOf(targetId)
  if (targetIndex === -1) return [...order]
  return [...withoutDragged.slice(0, targetIndex), draggedId, ...withoutDragged.slice(targetIndex)]
}

/**
 * Partitions the visible conversations into PINNED, FOLDERS and the date groups.
 *
 * It is a partition, never a filter: every row lands in exactly one place, so a rail that shows
 * the sections shows the same conversations as the flat list would. Pinned rows float above the
 * folders and leave the date groups; filed rows live in their folder and leave them too. Soft-
 * deleted folders are not sections — Core has already moved their conversations back to the flat
 * inventory, so a placement into one reads as no placement.
 */
export function buildChatRailSections({
  items,
  pins,
  folders,
  placements,
  query,
  now,
  timeZone,
  expandedFolderIds,
}: BuildChatRailSectionsInput): ChatRailSections {
  const liveFolders = folders
    .filter((folder) => folder.deleted_at === null)
    .sort((left, right) => left.position - right.position)
  const liveFolderIds = new Set(liveFolders.map((folder) => folder.id))
  const pinnedIds = new Set(pins.map((pin) => pin.thread_id))
  const folderOfThread = new Map<string, string>()
  for (const placement of placements) {
    if (liveFolderIds.has(placement.folder_id)) {
      folderOfThread.set(placement.thread_id, placement.folder_id)
    }
  }

  const pinnedItems: ChatRailRow[] = []
  const folderItems = new Map<string, ChatRailRow[]>()
  const buckets = new Map<ChatDateGroup, ChatRailRow[]>()
  const undatedItems: ChatRailRow[] = []

  for (const row of items) {
    // A conversation filed in a live folder lives in that folder even when it is also pinned; the
    // pin stays stored and shows again once the conversation leaves the folder.
    const folderId = folderOfThread.get(row.id)
    if (folderId) {
      const bucket = folderItems.get(folderId)
      if (bucket) bucket.push(row)
      else folderItems.set(folderId, [row])
      continue
    }
    if (pinnedIds.has(row.id)) {
      pinnedItems.push(row)
      continue
    }
    const group = resolveChatDateGroup(row.at, now, timeZone)
    if (!group) {
      undatedItems.push(row)
      continue
    }
    const bucket = buckets.get(group)
    if (bucket) bucket.push(row)
    else buckets.set(group, [row])
  }

  const querying = query.trim().length > 0
  const folderSections: ChatRailFolderSection[] = liveFolders.flatMap((folder) => {
    const sectionItems = folderItems.get(folder.id) ?? []
    // While a query is active a folder with zero matches is hidden entirely (SPEC §2(e)): an
    // empty folder shell between matching rows would read as a result the search did not find.
    if (querying && sectionItems.length === 0) return []
    const expanded = expandedFolderIds
      ? expandedFolderIds.has(folder.id)
      : sectionItems.some((row) => row.active)
    return [{ folder, items: sectionItems, expanded }]
  })

  const dateGroups: ChatRailDateGroup[] = CHAT_DATE_GROUPS.flatMap((key) => {
    const groupItems = buckets.get(key)
    return groupItems?.length ? [{ key, items: groupItems }] : []
  })

  return { pinnedItems, folderSections, dateGroups, undatedItems }
}
