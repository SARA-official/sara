import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import chat from '../../../messages/en/chat.json'
import navigation from '../../../messages/en/navigation.json'
import type { ChatRailListCopy } from './chat-rail/ChatRailList'
import type { ChatRailRow } from './chat-rail/chat-rail-model'
import { ChatHistorySheet } from './ChatHistorySheet'
import type { ChatRecents } from './chat-recents'

vi.mock('next/navigation', () => ({ useRouter: () => ({ prefetch: vi.fn(), push: vi.fn() }) }))
vi.mock('@/lib/api/chat-thread-menu', () => ({ fetchChatThreadOverview: () => new Promise(() => undefined) }))

const { context } = navigation
const copy = { ...context.rail, ...context, noMatch: () => '', searchPlaceholderCount: undefined } as unknown as ChatRailListCopy
const row = (id: string, title: string): ChatRailRow => ({
  id, title, href: `/chat?conversation=${id}`, active: false, kind: 'chat', running: false, shared: false, owned: true, at: '2026-12-29T09:00:00Z',
})
const recents = {
  scope: 'recents', search: { value: '', onValueChange: vi.fn() }, pending: [], folderPending: [], folders: [], pins: [], placements: [],
  railRows: [row('one', 'Offers'), row('two', 'Taxes')], organizationSupported: true, now: new Date('2026-12-29T12:00:00Z'), timeZone: 'UTC',
  rowActions: { onRename: vi.fn(), onRestore: vi.fn() }, onRemoveThread: vi.fn(), organizeThread: vi.fn(async () => undefined), createFolder: vi.fn(),
} as unknown as ChatRecents
const onOpenChange = vi.fn()

function Host() {
  const [open, setOpen] = useState(true)
  return (
    <ChatHistorySheet open={open} onOpenChange={(next) => { onOpenChange(next); setOpen(next) }} title="History" closeLabel="Close"
      resizeLabel="Resize" pointLabels={{ compact: 'Small', half: 'Medium', full: 'Large' }} railCopy={copy} recents={recents} />
  )
}
const show = () => render(
  <NextIntlClientProvider locale="en" messages={{ chat, navigation }} timeZone="UTC">
    <QueryClientProvider client={new QueryClient()}><Host /></QueryClientProvider>
  </NextIntlClientProvider>
)
const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'Conversation actions: Offers' }))

describe('ChatHistorySheet', () => {
  beforeEach(() => { vi.clearAllMocks() })
  afterEach(cleanup)

  it('puts the menu of a chat in the place of the list, in the one drawer there is', () => {
    show()
    const taxes = screen.getByText('Taxes')
    expect(screen.getByRole('dialog', { name: 'History' })).not.toHaveAttribute('data-fit')
    openMenu()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    const menu = screen.getByRole('dialog', { name: 'Conversation actions: Offers' })
    expect(menu).toHaveAttribute('data-fit', 'content')
    expect(within(menu).queryByRole('slider')).toBeNull()
    expect(within(menu).getByRole('heading', { name: 'Offers' })).toBeInTheDocument()
    // The list is still there behind it: the same nodes, so the same place in it.
    expect(taxes).toBeInTheDocument()
    fireEvent.click(within(menu).getByRole('button', { name: 'Back to the chat list' }))
    expect(screen.getByRole('dialog', { name: 'History' })).toBeInTheDocument()
    expect(screen.getByText('Taxes')).toBe(taxes)
    expect(screen.getByRole('button', { name: 'Conversation actions: Offers' })).toHaveFocus()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('restores the chosen list height after the content-sized menu closes', () => {
    show()
    const handle = screen.getByRole('slider')
    fireEvent.keyDown(handle, { key: 'End' })
    fireEvent.click(screen.getByRole('button', { name: copy.folders }))
    expect(handle).toHaveAttribute('aria-valuenow', '2')
    openMenu()
    expect(screen.queryByRole('slider')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Back to the chat list' }))
    expect(screen.getByRole('slider')).toBe(handle)
    expect(handle).toHaveAttribute('aria-valuenow', '2')
  })

  it('goes back one step on Escape and closes only from the list', () => {
    show()
    openMenu()
    fireEvent.click(screen.getByRole('button', { name: /Scratchpad/ }))
    expect(screen.getByRole('heading', { name: 'Scratchpad' })).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('heading', { name: 'Offers' })).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('dialog', { name: 'History' })).toBeInTheDocument()
    expect(onOpenChange).not.toHaveBeenCalled()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('renames in the row, with the focus there at once', () => {
    show()
    openMenu()
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    const field = screen.getByRole('textbox', { name: 'Conversation title' })
    expect(field).toHaveFocus()
    expect(field.closest('[class*="row"]')).not.toBeNull()
    fireEvent.change(field, { target: { value: 'Offers in December' } })
    fireEvent.submit(field.closest('form')!)
    expect(recents.rowActions.onRename).toHaveBeenCalledWith('one', 'Offers in December')
    expect(screen.queryByRole('textbox', { name: 'Conversation title' })).toBeNull()
  })

  it('returns to the list when a chat is archived or deleted', () => {
    show()
    openMenu()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(recents.onRemoveThread).toHaveBeenCalledWith('one', 'deleted', 'Offers')
    expect(screen.getByRole('dialog', { name: 'History' })).toBeInTheDocument()
    expect(onOpenChange).not.toHaveBeenCalled()
  })
})
