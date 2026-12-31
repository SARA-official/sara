import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import * as React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import chat from '../../../messages/en/chat.json'
import navigation from '../../../messages/en/navigation.json'

import type { GlobalNavigationContextCopy } from '@/design-system/layout/GlobalNavigation'
import type { ChatRailListCopy } from '@/components/layout/chat-rail/ChatRailList'

import { expectNoAxeViolations } from '../../../test/a11y/axe'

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

import { ChatHistorySheet } from './ChatHistorySheet'
import { useChatRecents, type ChatRecentsCopy } from './chat-recents'

const state = vi.hoisted(() => ({
  threads: [] as Array<{
    id: string
    title: string | null
    last_message: { content: string | null } | null
  }>,
}))

const mocks = vi.hoisted(() => ({
  updateThread: vi.fn(),
  deleteThread: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
  useRouter: () => ({ prefetch: vi.fn(), push: vi.fn() }),
}))

vi.mock('@/lib/chat-queries', () => ({
  usePinnedChatThreads: () => ({ data: [], isFetching: false, isError: false, refetch: vi.fn() }),
  chatQueryKeys: { threads: ['chat', 'threads'] },
  useInfiniteChatThreads: () => ({ data: { pages: [{ threads: state.threads }] } }),
  useUpdateThread: () => ({ mutate: mocks.updateThread }),
  useSetThreadSharing: () => ({ mutateAsync: vi.fn() }),
  useDeleteThread: () => ({ mutate: mocks.deleteThread }),
  useCurrentChatTenantId: () => ({ data: 'tenant-1', isSuccess: true }),
}))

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

function Fixture() {
  const [open, setOpen] = React.useState(false)
  const recents = useChatRecents('Untitled conversation', { ...navigation.context.rail, ...navigation.context } as ChatRecentsCopy)
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? 'chat-history-drawer' : undefined}
        onClick={() => setOpen(true)}
      >
        History
      </button>
      <button type="button">Outside action</button>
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

describe('ChatHistorySheet accessibility', () => {
  beforeEach(() => {
    state.threads = [
      { id: 'thread-1', title: 'Launch plan', last_message: { content: 'ship it' } },
      { id: 'thread-2', title: 'Pricing', last_message: null },
    ]
  })

  it('names every control, traps focus, and returns it to the trigger without axe violations', async () => {
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <NextIntlClientProvider locale="en" messages={{ chat, navigation }} timeZone="Europe/Vienna">
          <Fixture />
        </NextIntlClientProvider>
      </QueryClientProvider>
    )
    const trigger = screen.getByRole('button', { name: 'History' })
    trigger.focus()
    fireEvent.click(trigger)

    const dialog = await screen.findByRole('dialog', { name: 'History' })
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(trigger).toHaveAttribute('aria-controls', 'chat-history-drawer')
    expect(dialog.id).toBe(trigger.getAttribute('aria-controls'))
    expect(within(dialog).getByRole('slider', { name: 'Resize history' })).toBeVisible()

    // Every control the drawer offers carries a resolved name, not a glyph.
    expect(within(dialog).getByRole('button', { name: 'Close history' })).toBeVisible()
    expect(within(dialog).getByRole('button', { name: 'Change scope: Recents' })).toBeVisible()
    expect(within(dialog).getByRole('searchbox', { name: 'Search conversations' })).toBeVisible()
    expect(
      within(dialog).getByRole('button', { name: 'Conversation actions: Launch plan' })
    ).toBeVisible()

    // Focus cannot leave the layer while it is open. The layer marks its siblings `aria-hidden`,
    // so the outside control is reached by its text rather than by its role.
    screen.getByText('Outside action').focus()
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement))

    await expectNoAxeViolations(document.body)

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
  }, 20_000)
})
