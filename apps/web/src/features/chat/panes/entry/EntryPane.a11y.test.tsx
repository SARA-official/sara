/**
 * Accessibility of the entry pane.
 *
 * The axe pass covers what axe can see in jsdom. The assertions around it cover what it cannot:
 * that the headline names the region, that the portrait never becomes an unlabelled image, and that
 * a starter chip is a real 44px keyboard-operable button with a 2px focus ring.
 */

import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectKeyboardOperable,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../../test/a11y/helpers'
import { EntryPane } from './EntryPane'
import buttonStyles from '../../../../design-system/primitives/Button/Button.module.css'
import { renderWithChatMessages, testStarters } from './__tests__/render'

const source = 'src/design-system/primitives/Button/Button.module.css'

/** A full axe pass outruns the 5s default under host load; the assertion itself is unchanged. */
const AXE_TIMEOUT_MS = 30_000

describe('EntryPane accessibility', () => {
  it(
    'names the region, keeps chips 44px and shows a 2px focus ring',
    async () => {
      renderWithChatMessages(
        <EntryPane
          onInsertStarter={() => undefined}
          portraitSrc="/employee_avatars/sara.jpg"
          starters={testStarters}
          userName="Fabian"
        />
      )

      expect(
        screen.getByRole('region', { name: 'What should I look into, Fabian?' })
      ).toBeInTheDocument()
      expect(screen.getByRole('list', { name: 'Ways to start' })).toBeInTheDocument()

      const chip = screen.getByRole('button', {
        name: 'Document the industrial machinery business',
      })
      expectAccessibleName(chip)
      expectKeyboardOperable(chip)
      expectTargetSize(chip, {
        token: '--sara-density-hit-target',
        source: { file: source, selector: '.sizeMd', appliedClass: buttonStyles.sizeMd },
      })
      expectVisibleFocus(chip, {
        widthToken: '--sara-border-width-focus',
        colorToken: '--sara-color-border-focus',
        source: { file: source, selector: '.button:focus-visible', appliedClass: buttonStyles.button },
      })

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )

  it(
    'has no violations when there is no portrait asset and no starters',
    async () => {
      const { container } = renderWithChatMessages(
        <EntryPane onInsertStarter={() => undefined} portraitSrc={null} starters={[]} />
      )

      // Nothing is substituted for the missing still, so nothing needs a name (D-10).
      expect(container.querySelector('img')).toBeNull()
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'What should I look into?'
      )

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )

  it(
    'holds up in German, where every label is longer',
    async () => {
      renderWithChatMessages(
        <EntryPane
          onInsertStarter={() => undefined}
          portraitSrc={null}
          starters={testStarters}
          userName="Fabian"
        />,
        { locale: 'de' }
      )

      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'Was soll ich mir ansehen, Fabian?'
      )
      expect(screen.getByRole('list', { name: 'Möglichkeiten zu beginnen' })).toBeInTheDocument()
      expect(
        screen.getByRole('button', { name: 'Document the industrial machinery business' })
      ).toBeInTheDocument()

      await expectNoAxeViolations(document.body)
    },
    AXE_TIMEOUT_MS
  )
})
