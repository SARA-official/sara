import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import {
  expectAccessibleName,
  expectKeyboardOperable,
  expectNotColorOnly,
  expectTargetSize,
  expectVisibleFocus,
} from '../../../../test/a11y/helpers'
import { Button } from './Button'
import styles from './Button.module.css'

const buttonCss = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/primitives/Button/Button.module.css'),
  'utf8'
)

describe('Button accessibility', () => {
  it('names primary icon-only controls and exposes the inverse focus treatment', () => {
    render(<Button iconOnly icon="action.create" aria-label="Create item" />)
    const button = screen.getByRole('button', { name: 'Create item' })
    expectAccessibleName(button)
    expectVisibleFocus(button, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: {
        file: 'src/design-system/primitives/Button/Button.module.css',
        selector: '.button:focus-visible',
        appliedClass: styles.button,
      },
    })
    expect(button).toHaveClass(styles.variantPrimary)
    expect(buttonCss).toMatch(
      /\.variantPrimary:focus-visible\s*\{[^}]*outline-color:\s*hsl\(var\(--sara-color-bg-inverse\)\)/s
    )
  })

  it.each(['secondary', 'ghost', 'danger'] as const)(
    'retains the global focus treatment for the %s variant',
    (variant) => {
      render(<Button variant={variant}>{variant}</Button>)
      expectVisibleFocus(screen.getByRole('button'), {
        widthToken: '--sara-border-width-focus',
        colorToken: '--sara-color-border-focus',
        source: {
          file: 'src/design-system/primitives/Button/Button.module.css',
          selector: '.button:focus-visible',
          appliedClass: styles.button,
        },
      })
    }
  )

  it.each(['md', 'lg'] as const)('provides a touch target for %s', (size) => {
    render(<Button size={size}>Continue</Button>)
    expectTargetSize(screen.getByRole('button'), {
      min: 44,
      token: size === 'md' ? '--sara-density-hit-target' : '--sara-control-height-lg',
      source: {
        file: 'src/design-system/primitives/Button/Button.module.css',
        selector: size === 'md' ? '.sizeMd' : '.sizeLg',
        appliedClass: size === 'md' ? styles.sizeMd : styles.sizeLg,
      },
    })
  })

  it.each(['xs', 'sm'] as const)('provides the WCAG 2.5.8 minimum target for %s', (size) => {
    render(<Button size={size}>Continue</Button>)
    expectTargetSize(screen.getByRole('button'), {
      min: 24,
      token: size === 'xs' ? '--sara-control-height-xs' : '--sara-control-height-sm',
      source: {
        file: 'src/design-system/primitives/Button/Button.module.css',
        selector: size === 'xs' ? '.sizeXs' : '.sizeSm',
        appliedClass: size === 'xs' ? styles.sizeXs : styles.sizeSm,
      },
    })
  })

  it('activates a native button with Enter and Space', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    render(<Button onClick={onClick}>Continue</Button>)
    const button = screen.getByRole('button')

    expectKeyboardOperable(button)
    button.focus()
    await user.keyboard('{Enter}')
    await user.keyboard(' ')

    expect(onClick).toHaveBeenCalledTimes(2)
  })

  it('keeps native anchor Enter activation and does not add Space activation', async () => {
    const user = userEvent.setup()
    const childOnClick = vi.fn((event: React.MouseEvent<HTMLAnchorElement>) => {
      event.preventDefault()
    })
    const buttonOnClick = vi.fn()
    render(
      <Button asChild onClick={buttonOnClick}>
        <a href="/destination" onClick={childOnClick}>
          Destination
        </a>
      </Button>
    )
    const link = screen.getByRole('link')

    expectKeyboardOperable(link)
    link.focus()
    await user.keyboard('{Enter}')

    expect(childOnClick).toHaveBeenCalledOnce()
    expect(buttonOnClick).toHaveBeenCalledOnce()

    await user.keyboard(' ')

    expect(childOnClick).toHaveBeenCalledOnce()
    expect(buttonOnClick).toHaveBeenCalledOnce()
  })

  it('does not express loading by colour alone', () => {
    render(<Button loading>Save</Button>)
    const loadingButton = screen.getByRole('button', { name: 'Save' })

    expectAccessibleName(loadingButton)
    expectNotColorOnly(loadingButton, 'loading')
    expect(loadingButton).toHaveAttribute('aria-busy', 'true')
    expect(buttonCss).toMatch(/\.content\[data-loading='true'\]\s*\{[^}]*opacity:\s*0/s)
    expect(buttonCss).not.toMatch(/\.content\[data-loading='true'\]\s*\{[^}]*visibility:\s*hidden/s)
  })

  it('passes an axe scan across representative states', async () => {
    const { container } = render(
      <>
        <Button>Continue</Button>
        <Button variant="danger" disabled>
          Delete
        </Button>
        <Button loading>Save</Button>
        <Button iconOnly icon="action.create" aria-label="Create item" />
        <Button asChild>
          <a href="/destination">Destination</a>
        </Button>
      </>
    )

    await expectNoAxeViolations(container)
  })
})
