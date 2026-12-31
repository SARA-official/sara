import { readFileSync } from 'node:fs'
import path from 'node:path'

import { fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'

import type { ChatMessageCoverage, ChatMessageView } from '../../../model/read-model'
import { MessageTurn } from '../MessageTurn'
import { messageView } from './test-harness'

const chatMessages = {
  en: JSON.parse(readFileSync(path.resolve(process.cwd(), 'messages/en/chat.json'), 'utf8')),
  de: JSON.parse(readFileSync(path.resolve(process.cwd(), 'messages/de/chat.json'), 'utf8')),
}

const actions = {
  onCopyMessage: vi.fn(),
  onCopyTranscript: null,
  onFork: null,
  onToggleContext: null,
  onDelete: null,
}

/* The measured turn: 20 of 147 wiki items reached the answer. */
const PARTIAL_READ: ChatMessageCoverage = {
  status: 'partial',
  detail: null,
  gaps: [],
  read: {
    incompleteReadCount: 1,
    returnedCount: 20,
    examinedCount: 147,
    omittedCount: 127,
  },
}

function renderTurn(
  coverage: ChatMessageCoverage | null,
  locale: 'en' | 'de' = 'en',
  readCompaction: ChatMessageView['readCompaction'] = null
) {
  const result = render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ chat: chatMessages[locale] }}
      timeZone="Europe/Vienna"
    >
      <MessageTurn
        message={messageView({
          id: 'partial-turn',
          content: 'What I know about Nora.',
          coverage,
          readCompaction,
        })}
        isSourceTurnActive={false}
        onSelectMessageSources={vi.fn()}
        onOpenSourcePeek={vi.fn()}
        actions={actions}
      >
        Message body
      </MessageTurn>
    </NextIntlClientProvider>
  )
  const notes = result.queryByRole('button', { name: chatMessages[locale].answerFooter.notesDetails })
  if (notes) fireEvent.click(notes)
  const more = result.queryByRole('button', { name: chatMessages[locale].actions.groupLabel })
  if (more) {
    fireEvent.keyDown(more, { key: 'Enter' })
    const info = result.getByRole('menuitem', {
      name: new RegExp(chatMessages[locale].actions.messageDetails),
    })
    expect(info).toBeVisible()
    fireEvent.click(info)
  }
  return result
}

describe('the partial-read disclosure on a turn', () => {
  it('puts no line under a normal answer whose read only had a further page', () => {
    const view = renderTurn({ status: 'partial', detail: null, gaps: [],
      read: { incompleteReadCount: 2, returnedCount: 45, examinedCount: 237, omittedCount: 192 } })
    expect(view.container.querySelector('[data-chat-answer-notes]')).toBeNull()
    // Nothing is lost: it stands under Details.
    expect(screen.getByRole('note')).toHaveTextContent(chatMessages.en.turn.partialReadUncounted)
  })

  it('opens Details and renders the single localized read-compaction notice when it is the only detail', () => {
    for (const locale of ['en', 'de'] as const) {
      const { unmount } = renderTurn(null, locale, {
        state: 'compacted',
        generation: 1,
        read_count: 3,
        source_count: 6,
        originals_retained: true,
      })

      expect(document.querySelector('[data-message-details]')).toBeVisible()
      expect(screen.getAllByRole('note')).toHaveLength(1)
      expect(screen.getByRole('note')).toHaveTextContent(chatMessages[locale].turn.readCompaction)
      unmount()
    }
  })

  it('states what the answer was built from without waiting for the model to mention it', () => {
    renderTurn(PARTIAL_READ)

    const note = screen.getByRole('note')
    expect(note).toHaveTextContent('20')
    expect(note).toHaveTextContent('147')
    expect(note).toHaveTextContent('127')
  })

  it('speaks the reader’s language', () => {
    renderTurn(PARTIAL_READ, 'de')

    expect(screen.getByRole('note')).toHaveTextContent('nicht gelesen')
  })

  it('says nothing about coverage when no read was incomplete', () => {
    renderTurn({ status: 'complete', detail: null, gaps: [], read: null })

    expect(screen.queryByRole('note')).toBeNull()
  })

  it('says nothing when the turn carries no coverage projection at all', () => {
    renderTurn(null)

    expect(screen.queryByRole('note')).toBeNull()
  })

  /*
   * `has_more: true` next to `omitted_count: 0` is a measured shape: the backend knows the read was
   * truncated but not by how much. It used to be dropped on the way in, which left the sources rail
   * on "partial coverage" and the answer with no sentence at all. The line is the disclosure, the
   * numbers are only its wording.
   */
  it('still discloses an incomplete read that states no omission', () => {
    renderTurn({
      status: 'partial',
      detail: null,
      gaps: [],
      read: {
        incompleteReadCount: 1,
        returnedCount: 20,
        examinedCount: 20,
        omittedCount: 0,
      },
    })

    const note = screen.getByRole('note')
    expect(note).toHaveTextContent('incomplete read')
    expect(note).not.toHaveTextContent('20')
  })

  /* Two corpora cannot share one "X of Y": adding a 147-item wiki to a 90-item board states a
     total nobody read from. The count-free sentence is the honest one. */
  it('drops the counts when the turn read more than one corpus', () => {
    renderTurn({
      status: 'partial',
      detail: null,
      gaps: [],
      read: {
        incompleteReadCount: 2,
        returnedCount: 45,
        examinedCount: 237,
        omittedCount: 192,
      },
    })

    const note = screen.getByRole('note')
    expect(note).toHaveTextContent('incomplete read')
    expect(note).not.toHaveTextContent('237')
  })

  /*
   * AU5 C11: the Atomic chat-context seam records ONE content-free Broker run per resolution, and
   * the projection hands its reason codes to the turn as `coverage.gaps`. A code is a disclosure
   * only once someone can read it, so the turn labels each code in the reader's language and
   * falls back to the raw code rather than to silence.
   */
  describe('the reason codes behind an Atomic partial read', () => {
    const ATOMIC_PARTIAL: ChatMessageCoverage = {
      status: 'partial',
      detail: null,
      gaps: ['HISTORICAL_EVENTS_OMITTED', 'SOURCE_POLICY_FILTERED'],
      read: {
        incompleteReadCount: 1,
        returnedCount: 6,
        examinedCount: 13,
        omittedCount: 7,
      },
    }

    it('labels each reason code in English next to the counts', () => {
      renderTurn(ATOMIC_PARTIAL)

      const note = screen.getByRole('note')
      expect(note).toHaveTextContent('6')
      expect(note).toHaveTextContent('13')
      expect(note).toHaveTextContent(chatMessages.en.gaps.reason.HISTORICAL_EVENTS_OMITTED)
      expect(note).toHaveTextContent(chatMessages.en.gaps.reason.SOURCE_POLICY_FILTERED)
      expect(note.querySelectorAll('[data-reason-code]')).toHaveLength(2)
    })

    it('labels each reason code in German, addressing the reader informally', () => {
      renderTurn(ATOMIC_PARTIAL, 'de')

      const note = screen.getByRole('note')
      expect(note).toHaveTextContent(chatMessages.de.gaps.reason.HISTORICAL_EVENTS_OMITTED)
      expect(note).toHaveTextContent(chatMessages.de.gaps.reason.SOURCE_POLICY_FILTERED)
      expect(note.textContent).not.toMatch(/\bSie\b/)
    })

    it('discloses a legacy fallback that carries a reason but no counted read', () => {
      renderTurn({
        status: 'partial',
        detail: null,
        gaps: ['ATOMIC_CONTEXT_DEADLINE_EXCEEDED'],
        read: null,
      })

      const note = screen.getByRole('note')
      expect(note).toHaveTextContent(chatMessages.en.gaps.reason.ATOMIC_CONTEXT_DEADLINE_EXCEEDED)
    })

    it('says in words that something was not read when a code has no label', () => {
      renderTurn({
        status: 'partial',
        detail: null,
        gaps: ['A_CODE_NOBODY_LABELLED_YET'],
        read: null,
      })

      expect(screen.getByRole('note')).toHaveTextContent(chatMessages.en.gaps.unnamed)
      expect(screen.getByRole('note').textContent).not.toContain('A_CODE_NOBODY_LABELLED_YET')
    })

    it('leaves a prose gap to the sources rail and says nothing on the turn', () => {
      renderTurn({
        status: 'partial',
        detail: null,
        gaps: ['Needed from you: the invoice number'],
        read: null,
      })

      expect(screen.queryByRole('note')).toBeNull()
    })

    it('ships every label in both languages', () => {
      expect(Object.keys(chatMessages.de.gaps.reason)).toEqual(
        Object.keys(chatMessages.en.gaps.reason)
      )
      expect(Object.keys(chatMessages.en.gaps.reason)).toEqual(
        [...Object.keys(chatMessages.en.gaps.reason)].sort()
      )
    })
  })
})

/*
 * A branch-level retrieval gap arrives as a stable code, `retrieval.<branch>.<code>`, written by
 * the WorkPlanner into the run's coverage and carried through the chat projection. The turn labels
 * the codes it knows in the reader's language and shows the others as their raw code: a gap the
 * backend disclosed is never dropped on the way to the page.
 */
describe('the retrieval gap codes on a turn', () => {
  const GAP_CODES: ChatMessageCoverage = {
    status: 'partial',
    detail: null,
    gaps: [
      'retrieval.atomic.representation_store_unreadable',
      'retrieval.sparse.branch_partial',
      'Two mailboxes were not reachable.',
    ],
    read: null,
  }

  it('labels the Atomic Unit store gap in English', () => {
    renderTurn(GAP_CODES)

    const note = document.querySelector(
      '[data-sara-coverage-gap="retrieval.atomic.representation_store_unreadable"]'
    )
    expect(note).not.toBeNull()
    expect(note).toHaveAttribute('role', 'note')
    expect(note).toHaveTextContent(
      'The Atomic Unit representation store could not be read; the answer comes from the existing sources only.'
    )
  })

  it('labels the Atomic Unit store gap in German', () => {
    renderTurn(GAP_CODES, 'de')

    expect(
      document.querySelector(
        '[data-sara-coverage-gap="retrieval.atomic.representation_store_unreadable"]'
      )
    ).toHaveTextContent('Der Atomic-Unit-Darstellungsspeicher konnte nicht gelesen werden')
  })

  it('shows no raw code for a gap without a label, and does not drop it', () => {
    renderTurn(GAP_CODES)

    // Without a name it is no reason for the line, it stands under Details in words.
    expect(screen.getByText(chatMessages.en.gaps.unnamed)).toBeVisible()
    expect(document.body.textContent).not.toContain('retrieval.sparse.branch_partial')
    /* The prose gap is not a code and takes no code note; the two notes are all there is. */
    expect(screen.getAllByRole('note')).toHaveLength(2)
  })

  it('labels every Atomic Unit gap code the backend can emit, in both languages', () => {
    for (const locale of ['en', 'de'] as const) {
      const labels = chatMessages[locale].gaps.codes.retrieval.atomic as Record<string, string>
      expect(Object.keys(labels)).toEqual([
        'atomic_branch_failed',
        'atomic_rollout_stale',
        'representation_index_empty',
        'representation_store_unreadable',
      ])
      for (const label of Object.values(labels)) expect(label.length).toBeGreaterThan(20)
    }
  })
})
