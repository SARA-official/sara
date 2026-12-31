/**
 * The chats rail (SPEC §2 window sidebar): section partition, row-kind icons, the running-job dot,
 * the absent-tables tolerance at the surface, and the folder-delete undo fallback.
 */

import { fireEvent, render, screen, within } from '@testing-library/react'
import * as React from 'react'
import { describe, expect, it, vi } from 'vitest'

import type { ChatRecents } from '@/components/layout/chat-recents'
import type { GlobalNavigationContextItem } from '@/design-system/layout/GlobalNavigation'

import { ChatRail, type ChatRailCopy } from './ChatRail'
import type { ChatRailRow } from './chat-rail-model'
import {
  buildChatRailSections,
  resolveChatRowIconName,
  resolveFolderReorder,
} from './chat-rail-model'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ prefetch: vi.fn() }),
}))

const NOW = new Date('2026-10-10T12:00:00Z')
const TIME_ZONE = 'Europe/Vienna'

const copy: ChatRailCopy = {
  searchLabel: 'Search conversations',
  searchPlaceholder: 'Search chats',
  scopeLabel: 'Change scope',
  scopes: { recents: 'Recents', archived: 'Archived', deleted: 'Deleted' },
  empty: {
    recents: 'No conversations yet.',
    archived: 'No archived conversations.',
    deleted: 'Gone for good.',
  },
  noMatch: (query: string) => `No chat matches "${query}".`,
  pinned: 'Pinned',
  folders: 'Folders',
  folderCreate: 'New folder',
  folderCreateDefaultName: 'New folder',
  folderExpand: 'Expand folder',
  folderCollapse: 'Collapse folder',
  folderRowActions: 'Folder actions',
  folderRename: 'Rename',
  folderRenameLabel: 'Folder name',
  folderRenameSubmit: 'Save folder name',
  folderRenameCancel: 'Cancel rename',
  folderDelete: 'Delete',
  folderDeletedNotice: 'Folder deleted',
  folderUndo: 'Undo',
  dropHint: 'Drop here',
  emptyFolderDrop: 'Drop a chat here',
  rowActions: 'Conversation actions',
  renameLabel: 'Conversation title',
  renameSubmit: 'Save title',
  renameCancel: 'Cancel rename',
  undo: 'Undo',
  deletedNotice: 'Deleted',
  groups: { today: 'Today', yesterday: 'Yesterday', week: 'This week', earlier: 'Earlier' },
  label: 'Chats',
  countAria: (count: number) => `${count} conversations`,
  newChat: 'New chat',
  collapse: 'Collapse chats',
  reopenLabel: 'Show the chats sidebar',
  resize: 'Resize chats',
  resizeReset: 'Reset width',
  filesFromChats: 'Files from chats',
}

function row(id: string, over: Partial<ChatRailRow> = {}): ChatRailRow {
  return {
    id,
    href: `/chat?conversation=${id}`,
    title: `Thread ${id}`,
    active: false,
    kind: 'chat',
    running: false,
    shared: false,
    owned: true,
    at: '2026-10-10T09:00:00Z',
    ...over,
  }
}

function recents(over: Partial<ChatRecents> = {}): ChatRecents {
  const items: readonly GlobalNavigationContextItem[] = []
  return {
    scope: 'recents',
    onScopeChange: vi.fn(),
    search: { value: '', onValueChange: vi.fn() },
    items,
    groups: [],
    pending: [],
    rowActions: {
      onRename: vi.fn(),
      onArchive: vi.fn(),
      onRestore: vi.fn(),
      onDelete: vi.fn(),
    },
    onUndo: vi.fn(),
    onShareThread: vi.fn(),
    now: NOW,
    timeZone: TIME_ZONE,
    railRows: [],
    organizationSupported: true,
    pins: [],
    folders: [],
    placements: [],
    filesFromChats: null,
    folderPending: [],
    onCreateFolder: vi.fn(),
    createFolder: vi.fn(),
    onRenameFolder: vi.fn(),
    onDeleteFolder: vi.fn(),
    onRestoreFolder: vi.fn(),
    onUndoFolder: vi.fn(),
    onReorderFolders: vi.fn(),
    onMoveThreadToFolder: vi.fn(),
    onSetPinned: vi.fn(),
    ...over,
  } as ChatRecents
}

describe('resolveChatRowIconName', () => {
  it('maps the three kinds onto existing registry semantics', () => {
    expect(resolveChatRowIconName('audio')).toBe('action.record')
    expect(resolveChatRowIconName('document')).toBe('entity.file')
    expect(resolveChatRowIconName('chat')).toBe('navigation.chat')
    expect(resolveChatRowIconName(null)).toBe('navigation.chat')
  })
})

describe('buildChatRailSections', () => {
  const pins = [{ thread_id: 't1', pinned_at: '2026-10-10T08:00:00Z' }]
  const folders = [{ id: 'f1', name: 'Leerstand', position: 1, deleted_at: null }]
  const placements = [{ thread_id: 't2', folder_id: 'f1' }]
  const rows = [row('t1'), row('t2'), row('t3'), row('t4', { at: '2026-09-01T09:00:00Z' })]

  it('floats pinned rows above folders and lifts them out of the date groups', () => {
    const sections = buildChatRailSections({
      items: rows,
      pins,
      folders,
      placements,
      query: '',
      now: NOW,
      timeZone: TIME_ZONE,
    })
    expect(sections.pinnedItems.map((entry) => entry.id)).toEqual(['t1'])
    expect(sections.folderSections).toHaveLength(1)
    expect(sections.folderSections[0].items.map((entry) => entry.id)).toEqual(['t2'])
    const grouped = sections.dateGroups.flatMap((group) => group.items.map((entry) => entry.id))
    expect(grouped).toEqual(['t3', 't4'])
  })

  it('keeps the running-job dot on the row that carries it', () => {
    const sections = buildChatRailSections({
      items: [row('t1', { running: true, kind: 'audio' })],
      pins: [],
      folders: [],
      placements: [],
      query: '',
      now: NOW,
      timeZone: TIME_ZONE,
    })
    expect(sections.dateGroups[0].items[0].running).toBe(true)
    expect(sections.dateGroups[0].items[0].kind).toBe('audio')
  })

  it('hides folders with zero matches entirely while a query is active', () => {
    const sections = buildChatRailSections({
      items: [row('t3', { title: 'Steuern export' })],
      pins: [],
      folders,
      placements,
      query: 'Steuern',
      now: NOW,
      timeZone: TIME_ZONE,
    })
    expect(sections.folderSections).toHaveLength(0)
  })

  it('treats a placement into a soft-deleted folder as no placement', () => {
    const sections = buildChatRailSections({
      items: [row('t2')],
      pins: [],
      folders: [{ id: 'f1', name: 'Gone', position: 1, deleted_at: '2026-10-10T08:00:00Z' }],
      placements,
      query: '',
      now: NOW,
      timeZone: TIME_ZONE,
    })
    expect(sections.folderSections).toHaveLength(0)
    expect(sections.dateGroups.flatMap((group) => group.items)).toHaveLength(1)
  })
})

describe('resolveFolderReorder', () => {
  it('moves the dragged folder onto the target and keeps the rest', () => {
    expect(resolveFolderReorder(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b'])
    expect(resolveFolderReorder(['a', 'b', 'c'], 'a', 'a')).toEqual(['a', 'b', 'c'])
  })
})

describe('ChatRail surface', () => {
  function renderRail(state: Partial<ChatRecents> = {}) {
    return render(
      <ChatRail
        recents={recents(state)}
        copy={copy}
        open
        onOpenChange={vi.fn()}
        width={320}
        onWidthChange={vi.fn()}
        onNewChat={vi.fn()}
      />
    )
  }

  it('draws no PINNED/FOLDERS markup at all while the tables are absent', () => {
    renderRail({ organizationSupported: false })
    expect(screen.queryByText('Pinned')).toBeNull()
    expect(screen.queryByText('Folders')).toBeNull()
  })

  it('draws both sections once the reader has pins and folders', () => {
    renderRail({
      pins: [{ thread_id: 't1', pinned_at: '2026-10-10T08:00:00Z' }],
      folders: [{ id: 'f1', name: 'Leerstand', position: 1, deleted_at: null }],
      railRows: [row('t1'), row('t2')],
      items: [
        { id: 't1', href: '/chat?conversation=t1', title: 'Thread t1' },
        { id: 't2', href: '/chat?conversation=t2', title: 'Thread t2' },
      ],
    })
    expect(screen.getByText('Pinned')).toBeInTheDocument()
    expect(screen.getByText('Folders')).toBeInTheDocument()
  })

  it('shows the files-from-chats footer with the folder count, and hides it without one', () => {
    const { unmount } = renderRail({ filesFromChats: { folder_id: 'folder-1', count: 7 } })
    const link = screen.getByRole('link', { name: /Files from chats/ })
    expect(link).toHaveAttribute('href', '/dam')
    expect(within(link).getByText('7')).toBeInTheDocument()
    unmount()
    renderRail({ filesFromChats: null })
    expect(screen.queryByText('Files from chats')).toBeNull()
  })

  it('offers Undo for a folder delete inside its window and restores on click', () => {
    const onUndoFolder = vi.fn()
    renderRail({
      folderPending: [{ id: 'f1', name: 'Steuern' }],
      onUndoFolder,
    })
    const undo = screen.getByRole('button', { name: 'Undo' })
    fireEvent.click(undo)
    expect(onUndoFolder).toHaveBeenCalledWith('f1')
  })
})
