import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { Checkbox } from './Checkbox'
import styles from './Checkbox.module.css'
import { CheckboxPreview } from './Checkbox.preview'

const checkboxCss = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/primitives/Checkbox/Checkbox.module.css'),
  'utf8'
)

describe('Checkbox', () => {
  it.each([
    [false, 'false'],
    [true, 'true'],
    ['indeterminate' as const, 'mixed'],
  ])('announces the %s state', (checked, ariaChecked) => {
    render(<Checkbox aria-label="Selection" checked={checked} />)

    expect(screen.getByRole('checkbox')).toHaveAttribute('aria-checked', ariaChecked)
  })

  it('changes state through the Radix interaction contract', () => {
    const onCheckedChange = vi.fn()
    render(<Checkbox aria-label="Selection" onCheckedChange={onCheckedChange} />)

    fireEvent.click(screen.getByRole('checkbox'))

    expect(onCheckedChange).toHaveBeenCalledWith(true)
  })

  it('makes loading win visually and blocks interaction', () => {
    const onCheckedChange = vi.fn()
    render(
      <Checkbox
        aria-label="Selection"
        checked
        disabled
        invalid
        loading
        onCheckedChange={onCheckedChange}
      />
    )

    const checkbox = screen.getByRole('checkbox')
    expect(checkbox).toBeDisabled()
    expect(checkbox).toHaveAttribute('aria-busy', 'true')
    expect(checkbox).toHaveAttribute('aria-invalid', 'true')
    expect(checkbox).toHaveAttribute('data-loading', 'true')
    expect(checkbox).toHaveAttribute('data-visual-state', 'loading')
    expect(checkbox.querySelector('[data-state-shape="loading:spinner"]')).toBeInTheDocument()
    expect(checkbox.querySelector('[data-state-shape="invalid:icon"]')).not.toBeInTheDocument()
    expect(checkbox.querySelector('[data-state-shape="checked:check"]')).not.toBeInTheDocument()
    fireEvent.click(checkbox)
    expect(onCheckedChange).not.toHaveBeenCalled()
  })

  it('exposes invalid state through semantics and a non-color marker', () => {
    render(<Checkbox aria-label="Selection" invalid />)

    const checkbox = screen.getByRole('checkbox')
    expect(checkbox).toHaveAttribute('aria-invalid', 'true')
    expect(checkbox).toHaveAttribute('data-invalid', 'true')
    expect(checkbox.querySelector('[data-state-shape="invalid:icon"]')).toBeInTheDocument()
    expect(checkbox.querySelector('svg')).toBeInTheDocument()
  })

  it.each([
    [true, 'checked:check'],
    ['indeterminate' as const, 'indeterminate:line'],
  ])('exposes the %s state through the exact shape cue', (checked, stateShape) => {
    render(<Checkbox aria-label="Selection" checked={checked} />)

    expect(
      screen.getByRole('checkbox').querySelector(`[data-state-shape="${stateShape}"]`)
    ).toBeInTheDocument()
  })

  it('forwards the ref and merges the consumer class last', () => {
    const ref = createRef<HTMLButtonElement>()
    render(
      <Checkbox ref={ref} aria-label="Selection" className="consumer-class" data-testid="choice" />
    )

    expect(ref.current).toBe(screen.getByTestId('choice'))
    expect(ref.current?.className.split(' ').at(-1)).toBe('consumer-class')
  })

  it('uses density rhythm and reading-spacing tokens without shrinking the hit target', () => {
    render(
      <CheckboxPreview
        uncheckedLabel="Unchecked"
        checkedLabel="Checked"
        indeterminateLabel="Mixed"
        invalidLabel="Invalid"
        disabledLabel="Disabled"
        loadingLabel="Loading"
      />
    )

    expect(screen.getByText('Unchecked')).toHaveClass(styles.previewLabel)
    expect(checkboxCss).toMatch(/\.previewGrid\s*\{[^}]*gap:\s*var\(--sara-density-row-gap\)/s)
    expect(checkboxCss).toMatch(
      /\.previewRow\s*\{[^}]*column-gap:\s*calc\(var\(--sara-space-2\) \* var\(--sara-density-factor\)\)/s
    )
    expect(checkboxCss).toMatch(
      /\.previewLabel\s*\{[^}]*letter-spacing:\s*var\(--sara-reading-letter-spacing\)[^}]*word-spacing:\s*var\(--sara-reading-word-spacing\)/s
    )
    expect(checkboxCss).toMatch(
      /\.root\s*\{[^}]*width:\s*var\(--sara-control-height-lg\)[^}]*height:\s*var\(--sara-control-height-lg\)/s
    )
  })
})
