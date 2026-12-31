import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createRef } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { Field } from './Field'

const fieldStylesheet = readFileSync(
  resolve(process.cwd(), 'src/design-system/primitives/Field/Field.module.css'),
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

describe('Field', () => {
  it('generates a stable control id and associates the label', () => {
    const { rerender } = render(
      <Field label="Email address">
        <input />
      </Field>
    )

    const firstId = screen.getByLabelText('Email address').id
    rerender(
      <Field label="Email address">
        <input />
      </Field>
    )

    expect(firstId).not.toBe('')
    expect(screen.getByLabelText('Email address')).toHaveAttribute('id', firstId)
  })

  it('wires description then error in stable aria-describedby order', () => {
    render(
      <Field label="Email address" description="Used for notifications" error="Invalid address">
        <input aria-describedby="external-help" />
      </Field>
    )

    const control = screen.getByLabelText('Email address')
    const description = screen.getByText('Used for notifications')
    const error = screen.getByRole('alert')

    expect(control).toHaveAttribute(
      'aria-describedby',
      `external-help ${description.id} ${error.id}`
    )
    expect(control).toHaveAttribute('aria-errormessage', error.id)
    expect(control).toHaveAttribute('aria-invalid', 'true')
  })

  it('preserves supplied control props for react-hook-form style registration', () => {
    const onChange = vi.fn()

    render(
      <Field label="Contact name">
        <input name="contactName" onChange={onChange} />
      </Field>
    )

    const control = screen.getByLabelText('Contact name')
    fireEvent.change(control, { target: { value: 'Ada' } })

    expect(control).toHaveAttribute('name', 'contactName')
    expect(onChange).toHaveBeenCalledOnce()
  })

  it('forwards the root ref and merges the consumer class last', () => {
    const ref = createRef<HTMLDivElement>()

    render(
      <Field ref={ref} label="Name" className="consumer-field" data-testid="field">
        <input />
      </Field>
    )

    expect(ref.current).toBe(screen.getByTestId('field'))
    expect(ref.current).toHaveClass('consumer-field')
  })

  it('wires required semantics from supplied localized copy', () => {
    render(
      <Field label="Name" required requiredText="Required">
        <input />
      </Field>
    )

    const control = screen.getByRole('textbox', { name: /Name Required/u })
    expect(control).toBeRequired()
    expect(control).toHaveAttribute('aria-required', 'true')
  })

  it('makes Field error and required truth override explicit false child semantics', () => {
    render(
      <>
        <p id="external-help">External help</p>
        <Field
          label="Name"
          description="Profile name"
          error="Enter a name"
          required
          requiredText="Required"
        >
          <input
            required={false}
            aria-required={false}
            aria-invalid={false}
            aria-describedby="external-help"
          />
        </Field>
      </>
    )

    const control = screen.getByRole('textbox', { name: /Name Required/u })
    const description = screen.getByText('Profile name')
    const error = screen.getByRole('alert')

    expect(control).toBeRequired()
    expect(control).toHaveAttribute('aria-required', 'true')
    expect(control).toHaveAttribute('aria-invalid', 'true')
    expect(control).toHaveAttribute(
      'aria-describedby',
      `external-help ${description.id} ${error.id}`
    )
  })

  it('renders token-driven density rhythm with distinct comfortable and compact sources', () => {
    render(
      <>
        <div data-density="comfortable" data-testid="comfortable-density">
          <Field label="Comfortable name" data-testid="comfortable-field">
            <input />
          </Field>
        </div>
        <div data-density="compact" data-testid="compact-density">
          <Field label="Compact name" data-testid="compact-field">
            <input />
          </Field>
        </div>
      </>
    )

    expect(screen.getByTestId('comfortable-density')).toHaveAttribute('data-density', 'comfortable')
    expect(screen.getByTestId('compact-density')).toHaveAttribute('data-density', 'compact')
    expect(screen.getByTestId('comfortable-field').className).not.toBe('')
    expect(screen.getByTestId('compact-field').className).not.toBe('')
    expect(fieldStylesheet).toMatch(/\.root\s*\{/u)
    expect(fieldStylesheet).toMatch(
      /gap:\s*calc\(var\(--sara-field-gap, var\(--sara-space-1\)\)\s*\*\s*var\(--sara-density-factor\)\)/u
    )
    expect(densityStylesheet).toMatch(
      /\[data-density='comfortable'\][\s\S]*--sara-density-factor:\s*1;/u
    )
    expect(densityStylesheet).toMatch(
      /\[data-density='compact'\][\s\S]*--sara-density-factor:\s*0\.875;/u
    )
  })

  it('applies the frozen increased reading-spacing tokens to description and error text', () => {
    render(
      <div data-reading-spacing="increased">
        <Field label="Name" description="Profile name" error="Enter a name">
          <input />
        </Field>
      </div>
    )

    expect(screen.getByText('Profile name').className).not.toBe('')
    expect(screen.getByRole('alert').className).not.toBe('')
    expect(fieldStylesheet).toMatch(/\.description,\s*\n\.error\s*\{/u)
    expect(fieldStylesheet).toContain('letter-spacing: var(--sara-reading-letter-spacing)')
    expect(fieldStylesheet).toContain('word-spacing: var(--sara-reading-word-spacing)')
    expect(readingSpacingStylesheet).toMatch(
      /\[data-reading-spacing='increased'\][\s\S]*--sara-reading-letter-spacing:\s*0\.12em;[\s\S]*--sara-reading-word-spacing:\s*0\.16em;/u
    )
  })
})
