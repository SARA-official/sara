import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createRef } from 'react'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { Label } from './Label'

const labelStylesheet = readFileSync(
  resolve(process.cwd(), 'src/design-system/primitives/Label/Label.module.css'),
  'utf8'
)
const densityStylesheet = readFileSync(
  resolve(process.cwd(), 'src/design-system/tokens/density.css'),
  'utf8'
)
const readingSpacingStylesheet = readFileSync(
  resolve(process.cwd(), 'src/design-system/tokens/text-scale.css'),
  'utf8'
)

describe('Label', () => {
  it('associates the label with its control', () => {
    render(
      <>
        <Label htmlFor="email">Email address</Label>
        <input id="email" />
      </>
    )

    expect(screen.getByLabelText('Email address')).toHaveAttribute('id', 'email')
  })

  it('renders a visual indicator and supplied accessible required text', () => {
    render(
      <>
        <Label
          htmlFor="required-email"
          required
          requiredIndicator={<span data-testid="indicator">•</span>}
          requiredText="Required"
        >
          Email address
        </Label>
        <input id="required-email" required />
      </>
    )

    expect(screen.getByTestId('indicator').parentElement).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByRole('textbox', { name: /Email address Required/u })).toBeRequired()
  })

  it('forwards its ref and merges the consumer class last', () => {
    const ref = createRef<HTMLLabelElement>()

    render(
      <Label ref={ref} className="consumer-label" data-testid="label">
        Name
      </Label>
    )

    expect(ref.current).toBe(screen.getByTestId('label'))
    expect(ref.current).toHaveClass('consumer-label')
  })

  it('renders token-driven density rhythm with distinct comfortable and compact sources', () => {
    render(
      <>
        <div data-density="comfortable" data-testid="comfortable-density">
          <Label data-testid="comfortable-label">Comfortable name</Label>
        </div>
        <div data-density="compact" data-testid="compact-density">
          <Label data-testid="compact-label">Compact name</Label>
        </div>
      </>
    )

    expect(screen.getByTestId('comfortable-density')).toHaveAttribute('data-density', 'comfortable')
    expect(screen.getByTestId('compact-density')).toHaveAttribute('data-density', 'compact')
    expect(screen.getByTestId('comfortable-label').className).not.toBe('')
    expect(screen.getByTestId('compact-label').className).not.toBe('')
    expect(labelStylesheet).toMatch(/\.root\s*\{/u)
    expect(labelStylesheet).toMatch(
      /gap:\s*calc\(var\(--sara-space-1\)\s*\*\s*var\(--sara-density-factor\)\)/u
    )
    expect(densityStylesheet).toMatch(
      /\[data-density='comfortable'\][\s\S]*--sara-density-factor:\s*1;/u
    )
    expect(densityStylesheet).toMatch(
      /\[data-density='compact'\][\s\S]*--sara-density-factor:\s*0\.875;/u
    )
  })

  it('applies the frozen increased reading-spacing tokens to label text', () => {
    render(
      <div data-reading-spacing="increased">
        <Label data-testid="label">Contact name</Label>
      </div>
    )

    expect(screen.getByTestId('label').className).not.toBe('')
    expect(labelStylesheet).toContain('letter-spacing: var(--sara-reading-letter-spacing)')
    expect(labelStylesheet).toContain('word-spacing: var(--sara-reading-word-spacing)')
    expect(readingSpacingStylesheet).toMatch(
      /\[data-reading-spacing='increased'\][\s\S]*--sara-reading-letter-spacing:\s*0\.12em;[\s\S]*--sara-reading-word-spacing:\s*0\.16em;/u
    )
  })
})
