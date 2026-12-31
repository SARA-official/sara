import { render, screen } from '@testing-library/react'
import { describe, it, vi } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import {
  expectKeyboardOperable,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../test/a11y/helpers'
import { Card } from './Card'
import styles from './Card.module.css'

describe('Card accessibility', () => {
  it('makes an interactive card keyboard reachable with a token-backed focus perimeter', async () => {
    const { container } = render(
      <Card interactive onActivate={vi.fn()}>
        Open record
      </Card>
    )
    const card = screen.getByRole('button', { name: 'Open record' })
    await expectNoAxeViolations(container)
    expectKeyboardOperable(card)
    expectTargetSize(card, {
      min: 44,
      token: '--sara-control-height-lg',
      source: {
        file: 'src/design-system/primitives/Card/Card.module.css',
        selector: '.interactive',
        appliedClass: styles.interactive,
      },
    })
    expectVisibleFocus(card, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: {
        file: 'src/design-system/primitives/Card/Card.module.css',
        selector: '.interactive:focus-visible',
        appliedClass: styles.interactive,
      },
    })
  })
})
