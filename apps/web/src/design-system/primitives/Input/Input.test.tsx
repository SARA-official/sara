import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { Input } from './Input'
import styles from './Input.module.css'

const inputCss = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/primitives/Input/Input.module.css'),
  'utf8'
)

describe('Input', () => {
  it.each(['xs', 'sm', 'md', 'lg'] as const)('renders the %s size', (size) => {
    render(<Input size={size} aria-label={`${size} input`} />)
    expect(screen.getByRole('textbox')).toHaveAccessibleName(`${size} input`)
  })

  it('applies the bare appearance class only when requested', () => {
    render(
      <>
        <Input aria-label="Boxed" />
        <Input appearance="bare" aria-label="Bare" />
      </>
    )
    expect(screen.getByLabelText('Boxed')).not.toHaveClass(styles.bare)
    expect(screen.getByLabelText('Bare')).toHaveClass(styles.bare)
  })

  it('renders adornments without exposing decorative content', () => {
    render(
      <Input
        aria-label="Amount"
        leadingAdornment={<span>€</span>}
        trailingAdornment={<span>EUR</span>}
      />
    )
    expect(screen.getByRole('textbox')).toHaveAccessibleName('Amount')
    expect(screen.getByText('€').parentElement).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByText('EUR').parentElement).toHaveAttribute('aria-hidden', 'true')
  })

  it('wires invalid state and a non-colour state marker', () => {
    render(<Input aria-label="Email" invalid aria-describedby="email-error" />)
    const input = screen.getByRole('textbox')
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input).toHaveAttribute('aria-describedby', 'email-error')
    expect(input).toHaveAttribute('data-state', 'invalid')
    expect(document.querySelector('[data-state-indicator="invalid"]')).toBeInTheDocument()
    expect(document.querySelector('[data-state-shape="invalid:icon"]')).toBeInTheDocument()
  })

  it('makes loading non-interactive and exposes busy state', () => {
    render(<Input aria-label="Search" loading />)
    const input = screen.getByRole('textbox')
    expect(input).toBeDisabled()
    expect(input).toHaveAttribute('aria-busy', 'true')
    expect(input).toHaveAttribute('data-state', 'loading')
    expect(document.querySelector('[data-state-indicator="loading"]')).toBeInTheDocument()
    expect(document.querySelector('[data-state-shape="loading:spinner"]')).toBeInTheDocument()
  })

  it('keeps loading visual precedence over disabled and invalid while retaining semantics', () => {
    render(<Input aria-label="Search" aria-describedby="search-error" disabled invalid loading />)
    const input = screen.getByRole('textbox')

    expect(input).toBeDisabled()
    expect(input).toHaveAttribute('aria-busy', 'true')
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input).toHaveAttribute('aria-describedby', 'search-error')
    expect(input).toHaveAttribute('data-invalid', 'true')
    expect(input).toHaveAttribute('data-state', 'loading')
    expect(document.querySelector('[data-state-indicator="loading"]')).toBeInTheDocument()
    expect(document.querySelector('[data-state-indicator="invalid"]')).not.toBeInTheDocument()
    expect(inputCss).toMatch(/\.input\[data-state='loading'\]\s*\{/)
    expect(inputCss).toMatch(/\.input\[data-state='disabled'\]\s*\{/)
    expect(inputCss).toMatch(/\.input\[data-state='invalid'\]\s*\{/)
  })

  it('uses density and reading-spacing tokens while retaining the md target floor', () => {
    render(
      <>
        <div data-density="comfortable">
          <Input size="md" aria-label="Comfortable account" leadingAdornment={<span>?</span>} />
        </div>
        <div data-density="compact">
          <Input size="md" aria-label="Compact account" leadingAdornment={<span>?</span>} />
        </div>
      </>
    )
    const comfortable = screen.getByRole('textbox', { name: 'Comfortable account' })
    const compact = screen.getByRole('textbox', { name: 'Compact account' })

    expect(comfortable.closest('[data-density]')).toHaveAttribute('data-density', 'comfortable')
    expect(compact.closest('[data-density]')).toHaveAttribute('data-density', 'compact')
    expect(comfortable).toHaveClass(styles.sizeMd, styles.withLeading)
    expect(compact).toHaveClass(styles.sizeMd, styles.withLeading)
    expect(inputCss).toMatch(
      /\.sizeMd\s*\{[^}]*min-block-size:\s*max\([^;]*--sara-density-hit-target[^;]*\)[^}]*min-inline-size:\s*var\(--sara-density-hit-target\)[^}]*padding-inline:\s*calc\([^;]*--sara-density-factor[^;]*\)/s
    )
    expect(inputCss).toMatch(
      /\.withLeading\s*\{[^}]*padding-inline-start:\s*calc\([^;]*--sara-density-factor[^;]*--sara-icon-size-md[^;]*\)/s
    )
    expect(inputCss).toMatch(
      /\.input\s*\{[^}]*letter-spacing:\s*var\(--sara-reading-letter-spacing\)[^}]*word-spacing:\s*var\(--sara-reading-word-spacing\)/s
    )
  })

  it('warns when a placeholder is the only attempted label', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    render(<Input placeholder="Email address" />)
    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
  })
})

it('keeps a trailing action accessible outside decorative adornments', () => {
  render(<Input aria-label="Password" trailingAction={<button type="button">Reveal</button>} />)
  expect(screen.getByRole('button', { name: 'Reveal' })).toBeVisible()
})

it('keeps the trailing action in its place while the field is invalid', () => {
  const { rerender } = render(
    <Input aria-label="Password" trailingAction={<button type="button">Reveal</button>} />
  )
  const action = screen.getByRole('button', { name: 'Reveal' })
  rerender(<Input aria-label="Password" invalid trailingAction={<button type="button">Reveal</button>} />)
  expect(screen.getByRole('button', { name: 'Reveal' })).toBe(action)
  expect(document.querySelector('[data-state-indicator="invalid"]')).toBeInTheDocument()
  // Through Field the state arrives as aria-invalid.
  rerender(<Input aria-label="Password" aria-invalid trailingAction={<button type="button">Reveal</button>} />)
  expect(screen.getByRole('button', { name: 'Reveal' })).toBe(action)
})

it('keeps the trailing action reachable while the field is loading', () => {
  render(<Input aria-label="Search" loading trailingAction={<button type="button">Clear</button>} />)
  expect(screen.getByRole('textbox', { name: 'Search' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Clear' })).toBeEnabled()
  expect(document.querySelector('[data-state-indicator="loading"]')).toBeInTheDocument()
})
