/**
 * The verified-facts injection, on the rendered turn (AU5 C13-a).
 *
 * The nine fields the canonical agent produced per turn were discarded in the runtime loop, so a
 * tenant where the cell has never been granted and a tenant where it ran and added three facts
 * produced byte-identical turns. Every field persisted by this slice is asserted here on RENDERED
 * output, in both languages, including all three dark paths — a backend-only disclosure is no
 * disclosure at all.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'

import { fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'

import type { ChatMessageAtomicInjection } from '../../../model/read-model'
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

const CELL = 'au5.c11.canonical-agent-context.v1'

/** The canary shape C13-c will produce: the cell granted, reading, and bounded by its budget. */
const INJECTED: ChatMessageAtomicInjection = {
  state: 'injected',
  cellId: CELL,
  stage: 'canary_read',
  decisionRevision: 'rev-7',
  fallbackReason: null,
  includedUnitCount: 3,
  omittedItemCount: 2,
  omittedUnitCount: 1,
  hasContinuation: true,
  promptBudgetCapChars: 12_000,
}

/** Today's shape on dev: no governed decision exists for the cell, so it is inert every turn. */
const DISABLED: ChatMessageAtomicInjection = {
  state: 'disabled',
  cellId: CELL,
  stage: 'disabled',
  decisionRevision: null,
  fallbackReason: null,
  includedUnitCount: 0,
  omittedItemCount: 0,
  omittedUnitCount: 0,
  hasContinuation: false,
  promptBudgetCapChars: 0,
}

function renderTurn(
  atomicInjection: ChatMessageAtomicInjection | null,
  options: { locale?: 'en' | 'de'; role?: 'assistant' | 'user' } = {}
) {
  const locale = options.locale ?? 'en'
  const result = render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ chat: chatMessages[locale] }}
      timeZone="Europe/Vienna"
    >
      <MessageTurn
        message={messageView({
          id: 'injection-turn',
          role: options.role ?? 'assistant',
          content: 'What I know about Nora.',
          atomicInjection,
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

function block(container: HTMLElement): HTMLElement {
  const found = container.querySelector<HTMLElement>('[data-atomic-injection]')
  if (!found) throw new Error('no injection disclosure was rendered')
  return found
}

describe('the verified-facts injection on a turn', () => {
  describe('an injection that ran', () => {
    it('states how many verified facts reached the answer', () => {
      const { container } = renderTurn(INJECTED)

      expect(block(container)).toHaveTextContent('3 verified facts were added')
      expect(block(container).dataset.atomicInjection).toBe('injected')
    })

    it('names the exact cell and the stage it ran at', () => {
      const { container } = renderTurn(INJECTED)

      const cell = block(container).querySelector('[data-injection-cell]')
      expect(cell).toHaveAttribute('data-injection-cell', CELL)
      expect(cell).toHaveTextContent(CELL)
      expect(cell).toHaveTextContent('canary')
    })

    it('names the governed decision the stage came from', () => {
      const { container } = renderTurn(INJECTED)

      expect(block(container).querySelector('[data-injection-decision]')).toHaveTextContent('rev-7')
    })

    it('states the entries the budget cap left out', () => {
      const { container } = renderTurn(INJECTED)

      expect(block(container).querySelector('[data-injection-omitted-items]')).toHaveTextContent(
        '2 entries were left out at the budget cap'
      )
    })

    it('states the facts that were left out', () => {
      const { container } = renderTurn(INJECTED)

      expect(block(container).querySelector('[data-injection-omitted-units]')).toHaveTextContent(
        'One fact was left out'
      )
    })

    /* G4: a continuation is a human-readable hint. The opaque cursor never reaches the reader. */
    it('offers the continuation as a sentence, never as a cursor', () => {
      const { container } = renderTurn(INJECTED)

      const hint = block(container).querySelector('[data-injection-continuation]')
      expect(hint).toHaveTextContent('ask for the rest')
      expect(block(container).textContent).not.toMatch(/continuation|cursor|[0-9a-f]{32}/i)
    })

    it('states the character budget the bundle was held to', () => {
      const { container } = renderTurn(INJECTED)

      expect(block(container).querySelector('[data-injection-budget]')).toHaveTextContent('12,000')
    })

    /*
     * An injection that ran but reported no usable count used to render the DISABLED sentence --
     * `included` with a defaulted 0 says "No verified facts were added to this answer", which is a
     * different fact from "some were added and nobody counted them".
     */
    it('does not borrow the disabled sentence when the count is unusable', () => {
      const { container } = renderTurn({ ...INJECTED, includedUnitCount: null })

      expect(block(container).dataset.atomicInjection).toBe('injected')
      expect(block(container)).toHaveTextContent('how many was not reported')
      expect(block(container)).not.toHaveTextContent('No verified facts were added to this answer')
    })

    it('speaks the reader’s language, informally', () => {
      const { container } = renderTurn(INJECTED, { locale: 'de' })

      expect(block(container)).toHaveTextContent('Gesicherte Fakten')
      expect(block(container)).toHaveTextContent('3 gesicherte Fakten')
      expect(block(container).textContent).not.toMatch(/\bSie\b/)
    })
  })

  /* ---- the dark paths. Each is a different sentence, and none of them is silence. ---- */

  describe('an injection that did not run', () => {
    it('says the cell added nothing, and still names the cell and stage', () => {
      const { container } = renderTurn(DISABLED)

      expect(block(container).dataset.atomicInjection).toBe('disabled')
      expect(block(container)).toHaveTextContent('No verified facts were added to this answer')
      expect(block(container).querySelector('[data-injection-cell]')).toHaveTextContent(CELL)
      expect(block(container).querySelector('[data-injection-cell]')).toHaveTextContent('off')
    })

    it('labels the reason code when the route itself could not be read', () => {
      const { container } = renderTurn({
        ...DISABLED,
        stage: 'unavailable',
        fallbackReason: 'ATOMIC_ROUTE_UNAVAILABLE',
      })

      const reason = block(container).querySelector('[data-injection-reason-code]')
      expect(reason).toHaveAttribute('data-injection-reason-code', 'ATOMIC_ROUTE_UNAVAILABLE')
      expect(reason).toHaveTextContent(chatMessages.en.gaps.reason.ATOMIC_ROUTE_UNAVAILABLE)
    })

    it('renders an unlabelled reason code verbatim rather than dropping it', () => {
      const { container } = renderTurn({
        ...DISABLED,
        fallbackReason: 'A_CODE_NOBODY_LABELLED_YET',
      })

      expect(block(container)).toHaveTextContent('A_CODE_NOBODY_LABELLED_YET')
    })

    it('still reports the facts a stale fence discarded', () => {
      const { container } = renderTurn({
        ...DISABLED,
        stage: 'canary_read',
        fallbackReason: 'ATOMIC_ROLLOUT_STALE',
        omittedUnitCount: 4,
      })

      expect(block(container)).toHaveTextContent(chatMessages.en.gaps.reason.ATOMIC_ROLLOUT_STALE)
      expect(block(container).querySelector('[data-injection-omitted-units]')).toHaveTextContent(
        '4 facts were left out'
      )
    })

    it('speaks the reader’s language on the disabled path too', () => {
      const { container } = renderTurn(DISABLED, { locale: 'de' })

      expect(block(container)).toHaveTextContent(
        'Zu dieser Antwort wurden keine gesicherten Fakten ergänzt'
      )
      expect(block(container).textContent).not.toMatch(/\bSie\b/)
    })
  })

  describe('an injection nobody recorded', () => {
    const NOT_RECORDED: ChatMessageAtomicInjection = {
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
    }

    /* "The step did not report" and "the step ran and added nothing" are different facts. */
    it('is a different sentence from an injection that ran and added nothing', () => {
      const { container } = renderTurn(NOT_RECORDED)

      expect(block(container).dataset.atomicInjection).toBe('not_recorded')
      expect(block(container)).toHaveTextContent('recorded nothing for this answer')
      expect(block(container)).not.toHaveTextContent('No verified facts were added')
    })

    /*
     * The rendered half of the recorder-failure path proved in
     * `AtomicUnitCanonicalAgentInjectionDisclosure.test.ts` -- when the recorder rejects the turn
     * keeps its facts and loses only the record, and the projection then carries
     * `atomic_injection: null`, which reaches the page as `not_recorded`.
     */
    it('is what a turn whose recorder failed says to the reader', () => {
      const { container } = renderTurn(NOT_RECORDED)

      expect(block(container)).toHaveTextContent(
        chatMessages.en.gaps.injection.notRecorded as string
      )
      expect(block(container)).not.toHaveTextContent('verified facts were added')
    })

    it('and a different sentence again from a turn that was never loaded', () => {
      const { container } = renderTurn({ ...NOT_RECORDED, state: 'not_loaded' })

      expect(block(container).dataset.atomicInjection).toBe('not_loaded')
      expect(block(container)).toHaveTextContent('was not loaded for this answer')
      expect(block(container)).not.toHaveTextContent('recorded nothing')
    })

    it('never claims completeness for any of the three dark states', () => {
      for (const state of ['disabled', 'not_recorded', 'not_loaded'] as const) {
        const { container, unmount } = renderTurn({ ...NOT_RECORDED, state })
        expect(block(container).textContent).not.toMatch(/complete|nothing (was )?left out/i)
        unmount()
      }
    })
  })

  /* A user's own turn composed no prompt, so it has no injection outcome to report. */
  it('says nothing on a turn the user wrote', () => {
    const { container } = renderTurn(INJECTED, { role: 'user' })

    expect(container.querySelector('[data-atomic-injection]')).toBeNull()
  })

  it('says nothing when the mapped message carries no injection at all', () => {
    const { container } = renderTurn(null)

    expect(container.querySelector('[data-atomic-injection]')).toBeNull()
  })

  /* The partial-read line (AU5 C11) is a separate disclosure and must stay separately queryable. */
  it('leaves the partial-read note alone', () => {
    renderTurn(INJECTED)

    expect(screen.queryByRole('note')).toBeNull()
  })

  it('ships every injection label in both languages', () => {
    expect(Object.keys(chatMessages.de.gaps.injection)).toEqual(
      Object.keys(chatMessages.en.gaps.injection)
    )
    expect(Object.keys(chatMessages.de.gaps.injection.stage)).toEqual(
      Object.keys(chatMessages.en.gaps.injection.stage)
    )
  })
})
