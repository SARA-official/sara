import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import * as React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import chat from '../../../messages/en/chat.json'
import navigation from '../../../messages/en/navigation.json'
import notifications from '../../../messages/en/notifications.json'
import { Toaster } from '@/design-system/primitives/Toast'

import type { GlobalNavigationContextCopy } from '@/design-system/layout/GlobalNavigation'
import type { ChatRailListCopy } from '@/components/layout/chat-rail/ChatRailList'

import { ChatHistorySheet } from './ChatHistorySheet'
import { THREAD_UNDO_WINDOW_MS, useChatRecents, type ChatRecentsCopy } from './chat-recents'

const state = vi.hoisted(() => ({
  search: '',
  threads: [] as Array<{
    id: string
    title: string | null
    last_message: { content: string | null } | null
  }>,
}))

const mocks = vi.hoisted(() => ({
  updateThread: vi.fn(),
  deleteThread: vi.fn(),
  infiniteThreads: vi.fn(),
}))

vi.mock('@/lib/api/chat-thread-organization', () => ({
  chatThreadOrganizationApi: {
    getOrganization: vi.fn(async () => ({
      supported: false,
      pins: [],
      folders: [],
      placements: [],
      files_from_chats: null,
    })),
    createFolder: vi.fn(),
    renameFolder: vi.fn(),
    setFolderPosition: vi.fn(),
    reorderFolders: vi.fn(),
    deleteFolder: vi.fn(),
    restoreFolder: vi.fn(),
    setReaderState: vi.fn(),
  },
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ prefetch: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(state.search),
}))

vi.mock('@/lib/api/chat-thread-menu', () => ({ fetchChatThreadOverview: () => new Promise(() => undefined) }))

// Transport only: the read model and its mutations are exercised by their own tests. What this
// file checks is what the drawer does with them.
vi.mock('@/lib/chat-queries', () => ({
  usePinnedChatThreads: () => ({ data: [], isFetching: false, isError: false, refetch: vi.fn() }),
  chatQueryKeys: { threads: ['chat', 'threads'], thread: (id: string) => ['chat', 'threads', id] },
  renameThreadInCache: vi.fn(),
  useInfiniteChatThreads: (options: { archived?: boolean; limit?: number }) => {
    mocks.infiniteThreads(options)
    return {
      data: { pages: [{ threads: options.archived ? [] : state.threads }] },
    }
  },
  useUpdateThread: () => ({ mutate: mocks.updateThread }),
  useSetThreadSharing: () => ({ mutateAsync: vi.fn() }),
  useDeleteThread: () => ({ mutate: mocks.deleteThread }),
  useCurrentChatTenantId: () => ({ data: 'tenant-1', isSuccess: true }),
}))

/**
 * The catalogue the shell resolves, spelled out here so a missing key is a failing assertion
 * rather than an English literal that silently ships.
 */
const copy: GlobalNavigationContextCopy = {
  searchLabel: 'Search conversations',
  searchPlaceholder: 'Search conversations',
  noMatch: 'No conversation matches this search.',
  empty: {
    recents: 'No conversations yet.',
    archived: 'No archived conversations.',
    deleted: 'A deleted conversation is removed for good once its undo window closes.',
  },
  scopeLabel: 'Change scope',
  scopes: { recents: 'Recents', archived: 'Archived', deleted: 'Deleted' },
  rowActions: 'Conversation actions',
  rename: 'Rename',
  renameLabel: 'Conversation title',
  renameSubmit: 'Save title',
  renameCancel: 'Cancel rename',
  archive: 'Archive',
  restore: 'Move out of archive',
  delete: 'Delete',
  undo: 'Undo',
  archivedNotice: 'Archived',
  deletedNotice: 'Deleted',
}

const railCopy: ChatRailListCopy = {
  ...copy,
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
  groups: { today: 'Today', yesterday: 'Yesterday', week: 'This week', earlier: 'Earlier' },
}

function Fixture({ startOpen = true }: { startOpen?: boolean }) {
  const [open, setOpen] = React.useState(startOpen)
  const recents = useChatRecents('Untitled conversation', { ...navigation.context.rail, ...navigation.context } as ChatRecentsCopy)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} aria-expanded={open}>
        History
      </button>
      <ChatHistorySheet
        open={open}
        onOpenChange={setOpen}
        title="History"
        closeLabel="Close history"
        resizeLabel="Resize history"
        pointLabels={{ compact: 'Small', half: 'Medium', full: 'Large' }}
        railCopy={railCopy}
        recents={recents}
      />
    </>
  )
}

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

async function openDrawer(startOpen = true) {
  render(
    <NextIntlClientProvider locale="en" messages={{ chat, navigation, notifications }} timeZone="Europe/Vienna">
      <QueryClientProvider client={queryClient}>
        <Fixture startOpen={startOpen} />
        <Toaster />
      </QueryClientProvider>
    </NextIntlClientProvider>
  )
  if (!startOpen) fireEvent.click(screen.getByRole('button', { name: 'History' }))
  return screen.findByRole('dialog', { name: 'History' })
}

/**
 * Radix menus open on pointer or keyboard, not on a synthetic click, so the keyboard path is the
 * one a jsdom test can drive — and it is the path a keyboard reader takes anyway.
 */
function openMenu(name: string) {
  const trigger = screen.getByRole('button', { name })
  trigger.focus()
  fireEvent.keyDown(trigger, { key: 'ArrowDown' })
  return trigger
}

/** Choosing a row action replaces the list inside the same drawer. */
async function chooseRowAction(title: string, action: string) {
  const label = `Conversation actions: ${title}`
  const dialog = screen.getByRole('dialog', { name: 'History' })
  fireEvent.click(within(dialog).getByRole('button', { name: label }))
  expect(await screen.findByRole('dialog', { name: label })).toBe(dialog)
  fireEvent.click(within(dialog).getByRole('button', { name: action }))
}

describe('ChatHistorySheet', () => {
  beforeEach(() => {
    state.search = ''
    state.threads = [
      { id: 'thread-1', title: 'Launch plan', last_message: { content: 'ship it' } },
      { id: 'thread-2', title: 'Pricing', last_message: null },
    ]
    mocks.updateThread.mockClear()
    mocks.deleteThread.mockClear()
    mocks.infiniteThreads.mockClear()
  })

  it('lists the loaded threads as canonical conversation links and marks the open one', async () => {
    state.search = 'conversation=thread-2'
    const dialog = await openDrawer()

    const links = within(dialog).getAllByRole('link')
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/chat?conversation=thread-1',
      '/chat?conversation=thread-2',
    ])
    expect(links[1]).toHaveAttribute('aria-current', 'page')
    expect(links[0]).not.toHaveAttribute('aria-current')
  })

  it('closes when a conversation is chosen', async () => {
    const dialog = await openDrawer()

    fireEvent.click(within(dialog).getByRole('link', { name: 'Launch plan' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('closes on Escape, on the close button and on a scrim press', async () => {
    const dialog = await openDrawer()

    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: 'History' }))
    const reopened = await screen.findByRole('dialog', { name: 'History' })
    fireEvent.click(screen.getByRole('button', { name: 'Close history' }))
    await waitFor(() => expect(reopened).not.toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'History' }))
    const sheet = await screen.findByRole('dialog', { name: 'History' })
    fireEvent.click(sheet.previousElementSibling!.previousElementSibling!)
    await waitFor(() => expect(sheet).not.toBeInTheDocument())
  })

  it('renames a conversation inline through the read model', async () => {
    const dialog = await openDrawer()

    await chooseRowAction('Launch plan', 'Rename')

    const field = within(dialog).getByRole('textbox', { name: 'Conversation title' })
    fireEvent.change(field, { target: { value: 'Launch plan v2' } })
    fireEvent.submit(field.closest('form') as HTMLFormElement)

    expect(mocks.updateThread).toHaveBeenCalledWith({
      id: 'thread-1',
      data: { title: 'Launch plan v2' },
    }, expect.anything())
  })

  it('archives immediately and reverses it from the toast', async () => {
    const dialog = await openDrawer()

    await chooseRowAction('Launch plan', 'Archive')

    expect(mocks.updateThread).toHaveBeenCalledWith({
      id: 'thread-1',
      data: { is_archived: true },
    }, expect.anything())
    expect(within(dialog).queryByRole('link', { name: 'Launch plan' })).toBeNull()

    expect(within(dialog).queryByRole('status')).toBeNull()
    const notice = screen.getByText('Archived: Launch plan').closest('li') as HTMLElement
    fireEvent.click(within(notice).getByRole('button', { name: 'Undo', hidden: true }))

    expect(mocks.updateThread).toHaveBeenLastCalledWith({
      id: 'thread-1',
      data: { is_archived: false },
    }, expect.anything())
    expect(within(dialog).getByRole('link', { name: 'Launch plan' })).toBeInTheDocument()
  })

  it('holds a delete for the six-second window and sends nothing when it is undone', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const dialog = await openDrawer()

      await chooseRowAction('Pricing', 'Delete')

      expect(mocks.deleteThread).not.toHaveBeenCalled()
      // The deleted entry lives in the Deleted scope, which holds exactly the open undo windows.
      openMenu('Change scope: Recents')
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Deleted' }))

      const notice = within(dialog).getByRole('status')
      expect(notice).toHaveTextContent('Deleted: Pricing')
      fireEvent.click(within(notice).getByRole('button', { name: 'Undo' }))

      act(() => {
        vi.advanceTimersByTime(THREAD_UNDO_WINDOW_MS + 100)
      })
      expect(mocks.deleteThread).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends the held delete once the undo window closes with no undo', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      await openDrawer()

      await chooseRowAction('Pricing', 'Delete')

      expect(mocks.deleteThread).not.toHaveBeenCalled()
      act(() => {
        vi.advanceTimersByTime(THREAD_UNDO_WINDOW_MS + 100)
      })
      expect(mocks.deleteThread).toHaveBeenCalledWith('thread-2', expect.anything())
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads archived threads for the archived scope and says so when there are none', async () => {
    const dialog = await openDrawer()

    openMenu('Change scope: Recents')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Archived' }))

    await waitFor(() =>
      expect(mocks.infiniteThreads).toHaveBeenCalledWith({ archived: true, limit: 20 })
    )
    expect(within(dialog).getByText('No archived conversations.')).toBeInTheDocument()
  })

  it('filters the loaded threads by the search value', async () => {
    const dialog = await openDrawer()

    const field = within(dialog).getByRole('searchbox', { name: 'Search conversations' })
    fireEvent.change(field, { target: { value: 'pric' } })

    expect(within(dialog).queryByRole('link', { name: 'Launch plan' })).toBeNull()
    expect(within(dialog).getByRole('link', { name: 'Pricing' })).toBeInTheDocument()

    fireEvent.change(field, { target: { value: 'nothing matches this' } })
    // SPEC §2(e): the rail's no-match sentence is the dummy's exact string with the query in it.
    expect(within(dialog).getByText('No chat matches "nothing matches this".')).toBeInTheDocument()
  })
})
