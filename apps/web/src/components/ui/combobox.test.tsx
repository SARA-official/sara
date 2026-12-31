/**
 * The combobox's label association.
 *
 * The design rules put a combobox — not a plain dropdown — behind contact and company selection, so
 * this is the control that carries the selectors that matter most, across 33 importing modules. It
 * accepted no `id`, which meant a `<label for>` beside it pointed at nothing and screen readers
 * announced an unnamed button. These tests resolve the association through the accessibility tree
 * rather than asserting that a prop is spelled correctly: `getByLabelText` and
 * `toHaveAccessibleName` fail if the id lands on a wrapper instead of the element carrying
 * `role="combobox"`.
 */

import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { Combobox, type ComboboxOption } from './combobox'

const OPTIONS: ComboboxOption[] = [
  { value: 'acme', label: 'Acme GmbH' },
  { value: 'globex', label: 'Globex AG' },
]

describe('Combobox label association', () => {
  it('is named by a <label for> pointing at its id', () => {
    render(
      <>
        <label htmlFor="company-select">Company</label>
        <Combobox id="company-select" options={OPTIONS} value="" onChange={vi.fn()} />
      </>
    )

    const trigger = screen.getByRole('combobox')
    expect(trigger).toHaveAttribute('id', 'company-select')
    expect(trigger).toHaveAccessibleName('Company')
    expect(screen.getByLabelText('Company')).toBe(trigger)
  })

  it('is named by aria-labelledby when the caller renders its own label element', () => {
    render(
      <>
        <span id="contact-label">Primary contact</span>
        <Combobox
          aria-labelledby="contact-label"
          options={OPTIONS}
          value="acme"
          onChange={vi.fn()}
        />
      </>
    )

    expect(screen.getByRole('combobox')).toHaveAccessibleName('Primary contact')
  })

  it('is described by aria-describedby', () => {
    render(
      <>
        <label htmlFor="owner-select">Owner</label>
        <Combobox
          id="owner-select"
          aria-describedby="owner-hint"
          options={OPTIONS}
          value=""
          onChange={vi.fn()}
        />
        <p id="owner-hint">Only members of this workspace can be owners</p>
      </>
    )

    const trigger = screen.getByRole('combobox')
    expect(trigger).toHaveAccessibleName('Owner')
    expect(trigger).toHaveAccessibleDescription('Only members of this workspace can be owners')
  })

  /* Additive only: the 33 modules that already call this component pass none of the three props and
     must keep rendering exactly as they did, without an invented id or a dangling reference. */
  it('renders unchanged when a caller passes none of the three', () => {
    render(<Combobox options={OPTIONS} value="globex" onChange={vi.fn()} />)

    const trigger = screen.getByRole('combobox')
    expect(trigger).not.toHaveAttribute('id')
    expect(trigger).not.toHaveAttribute('aria-labelledby')
    expect(trigger).not.toHaveAttribute('aria-describedby')
    expect(trigger).toHaveTextContent('Globex AG')
  })
})
