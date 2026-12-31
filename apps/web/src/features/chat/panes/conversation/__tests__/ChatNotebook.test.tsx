import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { ChatNotebook } from '../ChatNotebook'
import { ChatApiRequestError } from '@/lib/chat-queries'
import { knowledgeReceiptEntries } from '../KnowledgeReceipt'
import type { ChatRunDetails } from '@/lib/api/chat-run-details'
const state = vi.hoisted(() => ({
  isPending: false,
  isError: false,
  complete: true,
  toast: vi.fn(),
  refetch: vi.fn(),
  deleteLine: vi.fn(),
  notes: Array.from({ length: 8 }, (_, i) => ({
    unit_id: `note-${i}`,
    text: `Sitzungsnotiz ${i}`,
    observed_at: '2026-11-04T10:00:00Z',
    author: 'sara',
  })),
}))
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: { notes: state.notes, complete: state.complete },
    isError: state.isError,
    isPending: state.isPending,
    refetch: state.refetch,
  }),
}))
vi.mock('@/lib/toast', () => ({ useToast: () => ({ toast: state.toast }) }))
vi.mock('@/lib/api/chat-notebook', () => ({
  fetchChatNotebook: vi.fn(),
  deleteChatNotebookLine: state.deleteLine,
}))
const messages = JSON.parse(
  readFileSync(path.resolve(process.cwd(), 'messages/de/chat.json'), 'utf8')
)
afterEach(() => {
  cleanup()
  state.isPending = false
  state.isError = false
  state.complete = true
  vi.clearAllMocks()
})
function renderNotebook(threadId: string | null = 'thread', onChanged?: () => void) {
  return render(
    <NextIntlClientProvider locale="de" timeZone="Europe/Vienna" messages={{ chat: messages }}>
      <ChatNotebook threadId={threadId} onChanged={onChanged} />
    </NextIntlClientProvider>
  )
}
it('says what a scratchpad is while its lines are being read, and nothing about their number', () => {
  state.isPending = true
  renderNotebook()
  expect(screen.getByText(messages.notebook.about)).toBeVisible()
  expect(screen.queryByText(messages.notebook.emptyTitle)).not.toBeInTheDocument()
})
it('says that nothing is there yet, for an empty scratchpad and for a new chat', () => {
  const notes = state.notes
  state.notes = []
  try {
    renderNotebook()
    expect(screen.getByText(messages.notebook.emptyTitle)).toBeVisible()
    cleanup()
    state.isPending = true
    renderNotebook(null)
    expect(screen.getByText(messages.notebook.emptyTitle)).toBeVisible()
  } finally {
    state.notes = notes
  }
})
it('tells a failure and an incomplete reading apart from an empty scratchpad', () => {
  state.isError = true
  renderNotebook()
  expect(screen.getByText(messages.notebook.loadError)).toBeVisible()
  expect(screen.queryByText(messages.notebook.emptyTitle)).not.toBeInTheDocument()
  expect(screen.queryByText('Sitzungsnotiz 0')).not.toBeInTheDocument()
  cleanup()
  state.isError = false
  state.complete = false
  renderNotebook()
  expect(screen.getByText(messages.notebook.partial)).toBeVisible()
  expect(screen.getByText('Sitzungsnotiz 0')).toBeVisible()
})
it('shows every line at once, without a five-line ceiling', () => {
  renderNotebook()
  for (const note of state.notes) expect(screen.getByText(note.text)).toBeVisible()
})
it('keeps SARA notebook receipts out of the owner-knowledge change count', () => {
  const details = {
    tools: { executed: [] },
    memory_pass: {
      entries: [
        {
          unit_id: 'note',
          kind: 'chat_note',
          action: 'stored',
          activated: true,
          value: 'SARA wrote this.',
        },
      ],
    },
  } as ChatRunDetails
  expect(knowledgeReceiptEntries(details)).toEqual([])
})

it('deletes a line, reads again, and says so', async () => {
  const onChanged = vi.fn()
  renderNotebook('thread', onChanged)
  fireEvent.click(screen.getAllByRole('button', { name: messages.notebook.delete })[0])
  await waitFor(() => expect(state.toast).toHaveBeenCalledWith({ variant: 'success', title: messages.notebook.deleteSuccess }))
  expect(state.deleteLine).toHaveBeenCalledWith('thread', 'note-0')
  expect(state.refetch).toHaveBeenCalledOnce()
  expect(onChanged).toHaveBeenCalledOnce()
})
it('keeps the line and says so when it could not be deleted', async () => {
  state.deleteLine.mockRejectedValueOnce(new Error('Denied'))
  renderNotebook()
  fireEvent.click(screen.getAllByRole('button', { name: messages.notebook.delete })[0])
  await waitFor(() => expect(state.toast).toHaveBeenCalledWith({ variant: 'destructive', title: messages.notebook.deleteError }))
  expect(screen.getByText('Sitzungsnotiz 0')).toBeVisible()
})

it('explains the scratchpad refusal and keeps the entry visible', async () => {
  state.deleteLine.mockRejectedValueOnce(new ChatApiRequestError('Denied', 403, {
    error: { code: 'CHAT_SCRATCHPAD_DELETE_FORBIDDEN', message: 'Denied', retryable: false },
  }))
  renderNotebook()
  fireEvent.click(screen.getAllByRole('button', { name: messages.notebook.delete })[0])
  await waitFor(() => expect(state.toast).toHaveBeenCalledWith({
    variant: 'destructive', title: 'In diesem Workspace darfst du keine Scratchpad-Einträge löschen.',
  }))
  expect(screen.getByText('Sitzungsnotiz 0')).toBeVisible()
})
