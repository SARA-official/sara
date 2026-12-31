import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { Switch } from './Switch'
import styles from './Switch.module.css'
import { SwitchPreview } from './Switch.preview'

const switchCss = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/primitives/Switch/Switch.module.css'),
  'utf8'
)

describe('Switch', () => {
  it.each([
    [false, 'false'],
    [true, 'true'],
  ])('announces the %s state', (checked, ariaChecked) => {
    render(<Switch aria-label="Setting" checked={checked} />)

    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', ariaChecked)
  })

  it('changes state through the Radix interaction contract', () => {
    const onCheckedChange = vi.fn()
    render(<Switch aria-label="Setting" onCheckedChange={onCheckedChange} />)

    fireEvent.click(screen.getByRole('switch'))

    expect(onCheckedChange).toHaveBeenCalledWith(true)
  })

  it('makes loading win visually and blocks interaction', () => {
    const onCheckedChange = vi.fn()
    render(
      <Switch
        aria-label="Setting"
        checked
        disabled
        invalid
        loading
        onCheckedChange={onCheckedChange}
      />
    )

    const control = screen.getByRole('switch')
    expect(control).toBeDisabled()
    expect(control).toHaveAttribute('aria-busy', 'true')
    expect(control).toHaveAttribute('aria-invalid', 'true')
    expect(control).toHaveAttribute('data-loading', 'true')
    expect(control).toHaveAttribute('data-visual-state', 'loading')
    expect(control.querySelector('[data-state-shape="loading:spinner"]')).toBeInTheDocument()
    expect(control.querySelector('[data-state-shape="invalid:icon"]')).not.toBeInTheDocument()
    expect(control.querySelector('[data-state-shape="checked:check"]')).not.toBeInTheDocument()
    expect(control.querySelectorAll('svg')).toHaveLength(1)
    fireEvent.click(control)
    expect(onCheckedChange).not.toHaveBeenCalled()
  })

  it('uses shape and semantic state for invalid controls', () => {
    render(<Switch aria-label="Setting" invalid />)

    const control = screen.getByRole('switch')
    expect(control).toHaveAttribute('aria-invalid', 'true')
    expect(control).toHaveAttribute('data-invalid', 'true')
    expect(control.querySelector('[data-state-shape="invalid:icon"]')).toBeInTheDocument()
    expect(control.querySelector('svg')).toBeInTheDocument()
  })

  it('exposes the checked state through the exact check shape cue', () => {
    render(<Switch aria-label="Setting" checked />)

    expect(
      screen.getByRole('switch').querySelector('[data-state-shape="checked:check"]')
    ).toBeInTheDocument()
  })

  it('forwards the ref and merges the consumer class last', () => {
    const ref = createRef<HTMLButtonElement>()
    render(
      <Switch ref={ref} aria-label="Setting" className="consumer-class" data-testid="setting" />
    )

    expect(ref.current).toBe(screen.getByTestId('setting'))
    expect(ref.current?.className.split(' ').at(-1)).toBe('consumer-class')
  })

  it('uses density rhythm and reading-spacing tokens without shrinking the hit target', () => {
    render(
      <SwitchPreview
        offLabel="Off"
        onLabel="On"
        invalidLabel="Invalid"
        disabledLabel="Disabled"
        loadingLabel="Loading"
      />
    )

    expect(screen.getByText('Off')).toHaveClass(styles.previewLabel)
    expect(switchCss).toMatch(/\.previewGrid\s*\{[^}]*gap:\s*var\(--sara-density-row-gap\)/s)
    expect(switchCss).toMatch(
      /\.previewRow\s*\{[^}]*column-gap:\s*calc\(var\(--sara-space-2\) \* var\(--sara-density-factor\)\)/s
    )
    expect(switchCss).toMatch(
      /\.previewLabel\s*\{[^}]*letter-spacing:\s*var\(--sara-reading-letter-spacing\)[^}]*word-spacing:\s*var\(--sara-reading-word-spacing\)/s
    )
    expect(switchCss).toMatch(
      /\.root\s*\{[^}]*width:\s*var\(--sara-control-height-lg\)[^}]*height:\s*var\(--sara-control-height-lg\)/s
    )
  })
})
