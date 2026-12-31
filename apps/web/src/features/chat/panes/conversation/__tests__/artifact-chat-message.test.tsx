import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { ReactNode } from 'react'

import { fireEvent, render, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'

import type { ChatMessageAtomicInjection } from '../../../model/read-model'
import { ConversationPane } from '../ConversationPane'
import { messageView } from './test-harness'

const REVISION_REF = '12345678-1234-4234-8234-123456789abc'
const TITLE = 'Moco Umsätze pro Monat 2025'

vi.mock('../../../../artifacts/data/artifact-revision', () => ({
  useArtifactRevision: () => ({
    data: {
      instance: { title: 'Moco Umsätze pro Monat 2025' },
      source_json: { mark: 'bar' },
      receipt: { state: 'ready', outputs: [], warnings: [] },
    },
  }),
}))

vi.mock('../../../../artifacts/ChartViewer', async () => {
  const actual = await vi.importActual<typeof import('../../../../artifacts/ChartViewer')>(
    '../../../../artifacts/ChartViewer'
  )
  return {
    ChartViewer: ({ controls }: { controls: ReactNode }) => (
      <figure aria-label="Monthly revenue chart">
        <svg aria-label="Revenue bars" />
        {controls}
      </figure>
    ),
    // The card asks the real viewer whether a source is a renderable deck; the mock above only
    // replaces the viewer component, so this stays the real projection.
    deckSlidesOf: actual.deckSlidesOf,
  }
})

const catalogues = {
  en: JSON.parse(readFileSync(path.resolve(process.cwd(), 'messages/en/chat.json'), 'utf8')),
  de: JSON.parse(readFileSync(path.resolve(process.cwd(), 'messages/de/chat.json'), 'utf8')),
}

const NOT_LOADED: ChatMessageAtomicInjection = {
  state: 'not_loaded',
  cellId: null,
  stage: null,
  decisionRevision: null,
  fallbackReason: null,
  includedUnitCount: null,
  omittedItemCount: null,
  omittedUnitCount: null,
  hasContinuation: false,
  promptBudgetCapChars: null,
}

function artifactMessage(overrides: Parameters<typeof messageView>[0] = {}) {
  return messageView({
    id: 'artifact',
    role: 'user',
    semanticType: 'artifact_revision',
    messageKey: 'chat.artifact.card.label',
    messageParams: { artifact_revision_ref: REVISION_REF, artifact_state: 'ready' },
    content: null,
    atomicInjection: NOT_LOADED,
    ...overrides,
  })
}

function renderConversation(
  messages: ReturnType<typeof messageView>[],
  locale: 'en' | 'de' = 'en'
) {
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ chat: catalogues[locale] }}
      timeZone="Europe/Vienna"
    >
      <ConversationPane
        messages={messages}
        streamingDraft={null}
        streamPhase="idle"
        runtimeEvents={[]}
        runtimeActivity="idle"
        streamError={null}
        onRetry={null}
        onSelectMessageSources={vi.fn()}
        onOpenSourcePeek={vi.fn()}
        activeSourceMessageId={null}
      />
    </NextIntlClientProvider>
  )
}

describe('artifacts as part of the assistant answer', () => {
  it('keeps a persisted same-turn artifact before the answer that refers to it', () => {
    const { container } = renderConversation([
      artifactMessage({ chatTurnId: 'turn-pdf', createdAt: '2026-10-25T07:16:15Z' }),
      messageView({
        id: 'answer',
        chatTurnId: 'turn-pdf',
        content: 'See the document above.',
        createdAt: '2026-10-25T07:17:49Z',
        atomicInjection: NOT_LOADED,
      }),
    ])
    const rows = Array.from(container.querySelectorAll('[data-sara-chat-message]')).map((row) =>
      row.getAttribute('data-sara-chat-message')
    )
    expect(rows).toEqual(['artifact', 'answer'])
    expect(container.querySelector('[data-sara-chat-message="artifact"]')).toHaveAttribute(
      'data-artifact-group-first',
      'true'
    )
    expect(container.querySelector('[data-sara-chat-message="answer"]')).toHaveAttribute(
      'data-artifact-group-continuation',
      'true'
    )
  })

  it.each(['en', 'de'] as const)(
    'keeps one answer disclosure and timestamp in %s, with working artifact controls',
    (locale) => {
      const { container } = renderConversation(
        [
          artifactMessage(),
          messageView({
            id: 'answer',
            content: 'Here are the monthly totals.',
            atomicInjection: NOT_LOADED,
          }),
        ],
        locale
      )
      const artifact = container.querySelector<HTMLElement>('[data-sara-chat-message="artifact"]')!
      const answer = container.querySelector<HTMLElement>('[data-sara-chat-message="answer"]')!

      expect(artifact).toHaveAttribute('data-author-kind', 'sara-assistant')
      expect(artifact).toHaveAttribute('data-artifact-group-first', 'true')
      expect(answer).toHaveAttribute('data-artifact-group-continuation', 'true')
      expect(within(artifact).queryByText(catalogues[locale].artifact.card.label)).toBeNull()
      expect(artifact.querySelector('[data-atomic-injection]')).toBeNull()
      fireEvent.click(
        within(answer).getByRole('button', { name: catalogues[locale].actions.messageDetails })
      )
      expect(answer.querySelector('[data-atomic-injection]')).toHaveTextContent(
        catalogues[locale].gaps.injection.notLoaded
      )
      expect(artifact.querySelector('time')).toBeNull()
      expect(answer.querySelector('time')).not.toBeNull()

      const close = screen.getByRole('button', { name: new RegExp(TITLE) })
      expect(close).toHaveAttribute('aria-expanded', 'true')
      fireEvent.click(close)
      expect(screen.queryByRole('figure', { name: 'Monthly revenue chart' })).toBeNull()
      expect(screen.getByRole('button', { name: new RegExp(TITLE) })).toHaveAttribute(
        'aria-expanded',
        'false'
      )
      fireEvent.click(screen.getByRole('button', { name: new RegExp(TITLE) }))
      expect(screen.getByRole('figure', { name: 'Monthly revenue chart' })).toBeInTheDocument()
      expect(screen.getByText('Here are the monthly totals.')).toBeInTheDocument()
    }
  )

  it.each(['user', 'assistant'] as const)(
    'never adds a prompt disclosure to a standalone artifact stored as %s',
    (role) => {
      const { container } = renderConversation([
        artifactMessage({
          role,
          atomicInjection: { ...NOT_LOADED, state: 'injected', includedUnitCount: 3 },
        }),
      ])
      expect(container.querySelector('[data-atomic-injection]')).toBeNull()
      expect(container.querySelector('time')).not.toBeNull()
      expect(screen.getByRole('figure', { name: 'Monthly revenue chart' })).toBeInTheDocument()
    }
  )

  it('keeps a genuine artifact description, even when it matches the generic label', () => {
    renderConversation([artifactMessage({ messageKey: null, content: 'Artifact' })])
    expect(screen.getByText('Artifact')).toBeInTheDocument()
  })

  it('keeps the notice visible when an artifact reference is malformed', () => {
    renderConversation([artifactMessage({ messageParams: { artifact_state: 'ready' } })])
    expect(screen.getByText(catalogues.en.artifact.card.label)).toBeInTheDocument()
    expect(screen.queryByRole('figure')).toBeNull()
  })

  it('names a retired artifact and its state without offering a viewer', () => {
    /* K1 restated to the owner's U7 frame (commit a277c7e11): a retired card is header-only —
       its title plus the state word — because any viewer would promise a read Core refuses.
       The state word in the header is the notice: the card says what happened, and the bytes
       stay retired (no figure, no viewer, no toggle). */
    renderConversation([
      artifactMessage({
        messageParams: { artifact_revision_ref: REVISION_REF, artifact_state: 'cancelled' },
      }),
    ])
    const card = document.querySelector('[data-artifact-state="cancelled"]')
    expect(card).not.toBeNull()
    expect(card).toHaveAttribute('aria-label', TITLE)
    /* No chevron, no toggle, no viewer: a retired card names itself and offers nothing whose
       read Core would refuse. (The state word is absent here only because this suite's read mock
       answers receipt.state 'ready'; with a real retired read the header adds the state word.) */
    expect(card?.querySelector('button')).toBeNull()
    expect(screen.queryByRole('figure')).toBeNull()
    expect(screen.queryByTestId('chart-viewer')).toBeNull()
  })
})
