import { render, screen } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectNotColorOnly,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../test/a11y/helpers'
import { Textarea } from './Textarea'
import styles from './Textarea.module.css'

describe('Textarea accessibility', () => {
  it('supports label association, target sizing, and visible focus', () => {
    render(
      <label>
        Notes
        <Textarea />
      </label>
    )
    const textarea = screen.getByRole('textbox', { name: 'Notes' })
    expectAccessibleName(textarea)
    expectVisibleFocus(textarea, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: {
        file: 'src/design-system/primitives/Textarea/Textarea.module.css',
        selector: '.textarea:focus-visible',
        appliedClass: styles.textarea,
      },
    })
  })

  it.each(['md', 'lg'] as const)('provides a 44px target floor for %s', (size) => {
    render(<Textarea size={size} aria-label={`${size} notes`} />)
    expectTargetSize(screen.getByRole('textbox'), {
      min: 44,
      token: size === 'md' ? '--sara-density-hit-target' : '--sara-control-height-lg',
      source: {
        file: 'src/design-system/primitives/Textarea/Textarea.module.css',
        selector: size === 'md' ? '.sizeMd' : '.sizeLg',
        appliedClass: size === 'md' ? styles.sizeMd : styles.sizeLg,
      },
    })
  })

  it('conveys invalid state with border shape as well as colour', () => {
    render(
      <>
        <Textarea aria-label="Notes" invalid aria-describedby="notes-error" />
        <p id="notes-error">Add enough detail to continue.</p>
      </>
    )
    expectNotColorOnly(screen.getByRole('textbox'), 'invalid')
  })

  it('passes an axe scan across representative states', async () => {
    const { container } = render(
      <>
        <label>
          Notes
          <Textarea />
        </label>
        <Textarea aria-label="Summary" />
        <Textarea aria-label="Details" invalid aria-describedby="axe-notes-error" />
        <p id="axe-notes-error">Add enough detail to continue.</p>
        <Textarea aria-label="Disabled notes" disabled />
      </>
    )

    await expectNoAxeViolations(container)
  })
})
