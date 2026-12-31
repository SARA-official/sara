import { readFileSync } from 'node:fs'
import path from 'node:path'

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AuthContext } from '@/lib/supabase/auth-context'
import { userPreferencesQueryKeys } from '@/lib/user-preferences-query'

import { MessageTurn } from '../MessageTurn'
import type { ChatMessageView } from '../../../model/read-model'
import { messageView, openMessageActions, selectMessageAction, sourceView, testMessages } from './test-harness'

const messageTurnCss = readFileSync(
  path.resolve(process.cwd(), 'src/features/chat/panes/conversation/MessageTurn.module.css'),
  'utf8'
)
const englishChat = JSON.parse(
  readFileSync(path.resolve(process.cwd(), 'messages/en/chat.json'), 'utf8')
)
const germanChat = JSON.parse(
  readFileSync(path.resolve(process.cwd(), 'messages/de/chat.json'), 'utf8')
)

const actions = {
  onCopyMessage: vi.fn(),
  onCopyTranscript: null,
  onFork: null,
  onToggleContext: null,
  onDelete: vi.fn(),
}

function renderTurn({
  locale = 'en',
  messages = testMessages,
  onSelectMessageSources = vi.fn(),
  onOpenSourcePeek = vi.fn(),
  sourceCount = 2,
  secondOrdinal = 2,
  openDetails = true,
  role = 'assistant' as ChatMessageView['role'],
  coverage = null as ChatMessageView['coverage'],
  atomicInjection = null as ChatMessageView['atomicInjection'],
} = {}) {
  const sources = [
    sourceView({
      id: 'safe-source',
      ordinal: 1,
      title: 'Annual report',
      url: 'https://reports.example.test/annual',
      kind: 'document',
      excerpt: 'Revenue and margin are reported together.',
    }),
    sourceView({
      id: 'unsafe-source',
      ordinal: secondOrdinal,
      title: 'Stored workspace note',
      url: 'javascript:alert(1)',
      kind: 'note',
      excerpt: 'A persisted note excerpt.',
    }),
    sourceView({
      id: 'task-source',
      ordinal: 3,
      title: 'Task evidence',
      url: '/tasks?task=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      kind: 'task',
    }),
    sourceView({
      id: 'protocol-relative-source',
      ordinal: 4,
      title: 'Protocol-relative attack',
      url: '//evil.example.test/tasks?task=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      kind: 'task',
    }),
    sourceView({
      id: 'noncanonical-relative-source',
      ordinal: 5,
      title: 'Noncanonical relative path',
      url: 'tasks?task=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      kind: 'task',
    }),
  ].slice(0, sourceCount)
  const message = messageView({
    id: 'source-turn',
    content: 'An answer with evidence.',
    sources,
    role,
    coverage,
    atomicInjection,
  })

  const result = render(
    <NextIntlClientProvider locale={locale} messages={messages} timeZone="Europe/Vienna">
      <MessageTurn
        message={message}
        isSourceTurnActive={false}
        onSelectMessageSources={onSelectMessageSources}
        onOpenSourcePeek={onOpenSourcePeek}
        actions={actions}
      >
        Message body
      </MessageTurn>
    </NextIntlClientProvider>
  )

  // Existing source-specific assertions exercise the owner's explicit Info disclosure first.
  if (openDetails) {
    selectMessageAction(messages.chat.actions.messageDetails, messages.chat.actions.groupLabel)
  }
  return { ...result, onSelectMessageSources, onOpenSourcePeek }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('MessageTurn mobile actions and sources', () => {
  it('toggles all supplementary details below an unchanged footer with Info after Delete', async () => {
    const { container } = renderTurn({
      openDetails: false,
      sourceCount: 1,
      coverage: {
        status: 'partial',
        detail: null,
        gaps: [],
        read: { incompleteReadCount: 1, returnedCount: 2, examinedCount: 3, omittedCount: 1 },
      },
      atomicInjection: {
        state: 'disabled',
        cellId: 'au5.c11.canonical-agent-context.v1',
        stage: 'default',
        decisionRevision: '191',
        fallbackReason: null,
        includedUnitCount: 0,
        omittedItemCount: 0,
        omittedUnitCount: 0,
        hasContinuation: false,
        promptBudgetCapChars: 12000,
      },
      messages: { ...testMessages, chat: englishChat },
    })
    const footer = screen.getByRole('button', { name: 'Message actions' }).closest('footer')!
    const details = container.querySelector('[data-message-details]')!
    const menu = openMessageActions()
    const info = menu.getByRole('menuitem', { name: 'Details' })
    const deleteAction = menu.getByRole('menuitem', { name: 'Delete' })

    expect(deleteAction.nextElementSibling).toBe(info)
    expect(info.querySelector('svg')).toHaveClass('lucide-info')
    expect(info).toHaveAttribute('aria-expanded', 'false')
    expect(info).toHaveAttribute('aria-controls', details.id)
    expect(footer.nextElementSibling).toBe(details)
    expect(footer.querySelector('time')).not.toBeNull()
    expect(details).toBeEmptyDOMElement()

    fireEvent.click(info)
    expect(screen.getByRole('button', { name: '1 source' })).toBeInTheDocument()
    expect(screen.getByRole('note')).toHaveTextContent('not read')
    expect(screen.getByText('Verified facts')).toBeInTheDocument()
    expect(details.querySelector('[data-atomic-injection]')).toHaveTextContent('191')
    expect(footer.nextElementSibling).toBe(details)
    expect(messageTurnCss).toMatch(/\.details\s*\{\s*display:\s*contents;\s*\}/)

    const openInfo = openMessageActions().getByRole('menuitem', { name: 'Details' })
    expect(openInfo).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(openInfo)
    expect(details).toBeEmptyDOMElement()
    expect(screen.queryByRole('button', { name: '1 source' })).toBeNull()
    expect(screen.queryByRole('note')).toBeNull()
    expect(screen.queryByText('Verified facts')).toBeNull()
  })

  it.each(['user', 'assistant'] as const)('omits Info on a %s turn without details', (role) => {
    renderTurn({ openDetails: false, sourceCount: 0, role })
    expect(openMessageActions().queryByRole('menuitem', { name: 'Details' })).toBeNull()
  })

  it('offers Info even when metadata is the only disclosure and no sources exist', () => {
    renderTurn({
      openDetails: false,
      sourceCount: 0,
      atomicInjection: {
        state: 'not_recorded',
        cellId: null,
        stage: null,
        decisionRevision: null,
        fallbackReason: null,
        includedUnitCount: null,
        omittedItemCount: null,
        omittedUnitCount: null,
        hasContinuation: false,
        promptBudgetCapChars: null,
      },
    })
    expect(screen.queryByText('Verified facts')).toBeNull()
    selectMessageAction('Details')
    expect(screen.getByText('Verified facts')).toBeInTheDocument()
  })

  it('shows copy and menu without first opening the turn', async () => {
    const user = userEvent.setup()
    const { container } = renderTurn({ openDetails: false })
    const primary = container.querySelector('[data-turn-actions="primary"]')!

    expect(primary.querySelector('[data-action="copy"]')).toBeVisible()
    expect(primary.querySelector('[data-action="more"]')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Copy message' }))
    expect(actions.onCopyMessage).toHaveBeenCalledWith('source-turn')
  })

  it('explains sparse numbers and opens the actual cited source without renumbering it', () => {
    const { onOpenSourcePeek } = renderTurn({
      messages: { ...testMessages, chat: englishChat },
      secondOrdinal: 56,
    })
    expect(screen.getByText(englishChat.citation.numbering)).toBeInTheDocument()
    expect(screen.getByText('#1')).toBeInTheDocument()
    expect(screen.queryByText('#2')).toBeNull()
    fireEvent.click(screen.getByText('#56'))
    expect(onOpenSourcePeek).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'unsafe-source', ordinal: 56 })
    )
  })

  it('starts source details collapsed, exposes persisted detail, and rejects unsafe links', async () => {
    const user = userEvent.setup()
    const { onSelectMessageSources, onOpenSourcePeek } = renderTurn({ sourceCount: 5 })
    expect(screen.queryByText(englishChat.citation.numbering)).toBeNull()
    const disclosure = screen.getByRole('button', { name: '5 sources' })

    expect(disclosure).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Revenue and margin are reported together.')).toBeNull()

    await user.click(disclosure)
    expect(disclosure).toHaveAttribute('aria-expanded', 'true')
    expect(onSelectMessageSources).toHaveBeenCalledWith('source-turn')
    expect(screen.getByText('document · reports.example.test')).toBeInTheDocument()
    expect(screen.getByText('Revenue and margin are reported together.')).toBeInTheDocument()

    const safeLink = screen.getByRole('link', { name: 'Annual report' })
    expect(safeLink).toHaveAttribute('href', 'https://reports.example.test/annual')
    expect(safeLink).toHaveAttribute('rel', 'noopener noreferrer')
    expect(screen.queryByRole('link', { name: 'Stored workspace note' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Task evidence' })).toHaveAttribute(
      'href',
      '/tasks?task=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    )
    expect(screen.getByText('task · SARA')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Protocol-relative attack' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Noncanonical relative path' })).toBeNull()

    await user.click(screen.getByText('Stored workspace note'))
    expect(onOpenSourcePeek).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'unsafe-source', url: 'javascript:alert(1)' })
    )
  })

  it('uses touch capability to expand inline without opening the mobile sources sheet', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: query === '(hover: none) and (pointer: coarse)',
      }))
    )
    const { onSelectMessageSources } = renderTurn()

    fireEvent.click(screen.getByRole('button', { name: '2 sources' }))

    expect(screen.getByRole('button', { name: '2 sources' })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    expect(onSelectMessageSources).not.toHaveBeenCalled()
  })

  it('renders the real English and German singular/plural source counts', () => {
    const { unmount } = renderTurn({
      sourceCount: 1,
      messages: { ...testMessages, chat: englishChat },
    })
    expect(screen.getByRole('button', { name: '1 source' })).toBeInTheDocument()
    unmount()

    renderTurn({
      locale: 'de',
      sourceCount: 2,
      messages: { ...testMessages, chat: germanChat },
    })
    expect(screen.getByRole('button', { name: '2 Quellen' })).toBeInTheDocument()
  })
})

function renderThoughts({
  role = 'assistant' as ChatMessageView['role'],
  reasoningContent = 'Compare both quarters first.' as string | null,
  liveThinking = undefined as boolean | undefined,
} = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(userPreferencesQueryKeys.subject('reader-1'), {
    additional_preferences: { chat: { live_thinking: liveThinking } },
  })
  const auth = { user: { id: 'reader-1' }, loading: false } as never
  return render(
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={auth}>
        <NextIntlClientProvider locale="en" messages={testMessages} timeZone="Europe/Vienna">
          <MessageTurn
            message={messageView({ id: 'thought-turn', role, content: 'The answer.', reasoningContent })}
            isSourceTurnActive={false}
            onSelectMessageSources={() => undefined}
            onOpenSourcePeek={() => undefined}
            actions={actions}
          >
            The answer.
          </MessageTurn>
        </NextIntlClientProvider>
      </AuthContext.Provider>
    </QueryClientProvider>
  )
}

describe('MessageTurn saved thoughts', () => {
  it('keeps them away until the menu asks, then opens a labelled block above the answer', async () => {
    renderThoughts()
    expect(screen.queryByRole('button', { name: "I'm thinking …" })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Thoughts' })).toBeNull()

    const item = openMessageActions().getByRole('menuitem', { name: 'Show thoughts' })
    expect(item).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(item)

    const block = screen.getByRole('region', { name: 'Thoughts' })
    expect(block).toHaveTextContent('Compare both quarters first.')
    expect(block.compareDocumentPosition(screen.getByText('The answer.')))
      .toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    const trigger = screen.getByRole('button', { name: 'Message actions' })
    await waitFor(() => expect(trigger).toHaveFocus())

    const hide = openMessageActions().getByRole('menuitem', { name: 'Hide thoughts' })
    expect(hide).toHaveAttribute('aria-expanded', 'true')
    expect(hide).toHaveAttribute('aria-controls', block.id)
    fireEvent.click(hide)
    expect(screen.queryByRole('region', { name: 'Thoughts' })).toBeNull()
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('closes from the block and hands the focus back to the menu button', () => {
    renderThoughts()
    selectMessageAction('Show thoughts')
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }))
    expect(screen.queryByRole('region', { name: 'Thoughts' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Message actions' })).toHaveFocus()
  })

  it.each([
    ['an answer without thoughts', { reasoningContent: null }],
    ['a message of the reader', { role: 'user' as const }],
    ['a reader who switched thoughts off', { liveThinking: false }],
  ])('offers nothing for %s', (_case, options) => {
    renderThoughts(options)
    const menu = openMessageActions()
    expect(menu.queryByRole('menuitem', { name: 'Show thoughts' })).toBeNull()
    expect(screen.queryByText('Compare both quarters first.')).toBeNull()
  })
})
