import { fireEvent, screen } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectKeyboardOperable,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../../test/a11y/helpers'
import type { ChatSourceView } from '../../model/read-model'
import { SourcePeek } from './SourcePeek'
import buttonStyles from '../../../../design-system/primitives/Button/Button.module.css'
import { makeSource, renderWithChatMessages } from './__tests__/render'

const source = 'src/design-system/primitives/Button/Button.module.css'

const peekSource: ChatSourceView = makeSource({
  id: 'quote',
  ordinal: 6,
  kind: 'email',
  title: 'Verlängerung 2023 — Instandhaltung',
  url: '/emails/quote',
  excerpt: 'Die Instandhaltung geht mit dieser Verlängerung auf Sie über.',
})

function PeekHarness() {
  const [current, setCurrent] = useState<ChatSourceView | null>(null)

  return (
    <>
      <button onClick={() => setCurrent(peekSource)} type="button">
        Row #6
      </button>
      <SourcePeek
        onClose={() => setCurrent(null)}
        onOpenSource={() => undefined}
        railOpen
        source={current}
      />
    </>
  )
}

/** Opens the peek the way a rail row does: from a focused control. */
function openPeek(): HTMLElement {
  const opener = screen.getByRole('button', { name: 'Row #6' })
  opener.focus()
  fireEvent.click(opener)
  return opener
}

/** A full axe pass outruns the 5s default under host load; the assertion itself is unchanged. */
const AXE_TIMEOUT_MS = 30_000

describe('SourcePeek accessibility', () => {
  it(
    'is a named modal dialog whose controls are named, sized and focus-visible',
    async () => {
      renderWithChatMessages(<PeekHarness />)
      openPeek()

      const dialog = screen.getByRole('dialog')
      expectAccessibleName(dialog)
      expect(dialog).toHaveAttribute('aria-modal', 'true')

      const close = screen.getByRole('button', { name: 'Close' })
      expectAccessibleName(close)
      expectTargetSize(close, {
        min: 24,
        token: '--sara-control-height-xs',
        source: { file: source, selector: '.sizeXs', appliedClass: buttonStyles.sizeXs },
      })
      expectVisibleFocus(close, {
        widthToken: '--sara-border-width-focus',
        colorToken: '--sara-color-border-focus',
        source: { file: source, selector: '.button:focus-visible', appliedClass: buttonStyles.button },
      })

      const action = screen.getByRole('button', { name: 'Open the source' })
      expectAccessibleName(action)
      expectTargetSize(action, {
        token: '--sara-density-hit-target',
        source: { file: source, selector: '.sizeMd', appliedClass: buttonStyles.sizeMd },
      })
      expectVisibleFocus(action, {
        widthToken: '--sara-border-width-focus',
        colorToken: '--sara-color-border-focus',
        source: { file: source, selector: '.button:focus-visible', appliedClass: buttonStyles.button },
      })

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )

  it('keeps Tab inside the panel and lets Escape out of it', () => {
    renderWithChatMessages(<PeekHarness />)
    openPeek()

    const close = screen.getByRole('button', { name: 'Close' })
    const action = screen.getByRole('button', { name: 'Open the source' })

    action.focus()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Tab' })
    expect(close).toHaveFocus()

    // Runs last: the check ends by proving Escape leaves the dialog.
    expectKeyboardOperable(close)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('returns focus to the control that opened it', () => {
    renderWithChatMessages(<PeekHarness />)
    const opener = openPeek()

    expect(screen.getByRole('dialog')).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
  })
})
