import { render, screen } from '@testing-library/react'
import { describe, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectNotColorOnly,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../test/a11y/helpers'
import { Input } from './Input'
import styles from './Input.module.css'

describe('Input accessibility', () => {
  it('supports label association and visible focus', () => {
    render(
      <label>
        Account
        <Input />
      </label>
    )
    const input = screen.getByRole('textbox', { name: 'Account' })
    expectAccessibleName(input)
    expectVisibleFocus(input, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: {
        file: 'src/design-system/primitives/Input/Input.module.css',
        selector: '.input:focus-visible',
        appliedClass: styles.input,
      },
    })
  })

  it.each(['md', 'lg'] as const)('provides a 44px target floor for %s', (size) => {
    render(<Input size={size} aria-label={`${size} account`} />)
    expectTargetSize(screen.getByRole('textbox'), {
      min: 44,
      token: size === 'md' ? '--sara-density-hit-target' : '--sara-control-height-lg',
      source: {
        file: 'src/design-system/primitives/Input/Input.module.css',
        selector: size === 'md' ? '.sizeMd' : '.sizeLg',
        appliedClass: size === 'md' ? styles.sizeMd : styles.sizeLg,
      },
    })
  })

  it('exposes invalid state through semantics and a non-colour marker', () => {
    render(
      <>
        <Input aria-label="Email" invalid aria-describedby="email-error" />
        <p id="email-error">Enter a valid email address.</p>
      </>
    )
    const input = screen.getByRole('textbox')
    expectNotColorOnly(input.parentElement as HTMLElement, 'invalid')
  })

  it('passes an axe scan across representative states', async () => {
    const { container } = render(
      <>
        <label>
          Account
          <Input />
        </label>
        <Input
          aria-label="Search"
          leadingAdornment={<span>?</span>}
          trailingAdornment={<span>!</span>}
        />
        <Input aria-label="Email" invalid aria-describedby="axe-email-error" />
        <p id="axe-email-error">Enter a valid email address.</p>
        <Input aria-label="Loading search" loading />
        <Input aria-label="Disabled account" disabled />
      </>
    )

    await expectNoAxeViolations(container)
  })
})
