import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { RadioGroup, RadioGroupItem } from './RadioGroup'
import styles from './RadioGroup.module.css'
import { RadioGroupPreview } from './RadioGroup.preview'

const radioGroupCss = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/primitives/RadioGroup/RadioGroup.module.css'),
  'utf8'
)

function renderGroup(props: React.ComponentProps<typeof RadioGroup> = {}) {
  return render(
    <RadioGroup aria-label="Selection" defaultValue="first" {...props}>
      <RadioGroupItem aria-label="First" value="first" />
      <RadioGroupItem aria-label="Second" value="second" />
      <RadioGroupItem aria-label="Third" value="third" />
    </RadioGroup>
  )
}

describe('RadioGroup', () => {
  it('announces group and item selection state', () => {
    renderGroup()

    expect(screen.getByRole('radiogroup')).toHaveAccessibleName('Selection')
    const checkedRadio = screen.getByRole('radio', { name: 'First' })
    expect(checkedRadio).toBeChecked()
    expect(checkedRadio.querySelector('[data-state-shape="checked:dot"]')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Second' })).not.toBeChecked()
  })

  it('uses Radix arrow-key navigation and loops from the last item', async () => {
    const user = userEvent.setup()
    renderGroup()
    const radios = screen.getAllByRole('radio')

    await user.click(radios[2])
    await user.keyboard('{ArrowRight}')

    expect(radios[0]).toHaveFocus()
  })

  it('reports value changes', async () => {
    const onValueChange = vi.fn()
    const user = userEvent.setup()
    renderGroup({ onValueChange })

    await user.click(screen.getByRole('radio', { name: 'Second' }))

    expect(onValueChange).toHaveBeenCalledWith('second')
  })

  it('makes loading non-interactive and lets loading win over invalid styling', async () => {
    const onValueChange = vi.fn()
    const user = userEvent.setup()
    renderGroup({ loading: true, invalid: true, onValueChange })

    const group = screen.getByRole('radiogroup')
    expect(group).toHaveAttribute('aria-busy', 'true')
    expect(group).toHaveAttribute('aria-invalid', 'true')
    expect(group).toHaveAttribute('data-loading', 'true')
    expect(group).toHaveAttribute('data-visual-state', 'loading')
    expect(group.querySelector('[data-state-shape="loading:spinner"]')).toBeInTheDocument()
    expect(group.querySelector('[data-state-shape="invalid:icon"]')).not.toBeInTheDocument()
    expect(screen.getAllByRole('radio')).toEqual(
      expect.arrayContaining([expect.objectContaining({ disabled: true })])
    )
    await user.click(screen.getByRole('radio', { name: 'Second' }))
    expect(onValueChange).not.toHaveBeenCalled()
  })

  it('forwards refs, data-testid, and consumer classes', () => {
    const groupRef = createRef<HTMLDivElement>()
    const itemRef = createRef<HTMLButtonElement>()
    render(
      <RadioGroup
        ref={groupRef}
        aria-label="Selection"
        className="group-consumer"
        data-testid="group"
      >
        <RadioGroupItem
          ref={itemRef}
          aria-label="First"
          value="first"
          className="item-consumer"
          data-testid="item"
        />
      </RadioGroup>
    )

    expect(groupRef.current).toBe(screen.getByTestId('group'))
    expect(groupRef.current?.className.split(' ').at(-1)).toBe('group-consumer')
    expect(itemRef.current).toBe(screen.getByTestId('item'))
    expect(itemRef.current?.className.split(' ').at(-1)).toBe('item-consumer')
  })

  it('names preview groups from their legends', () => {
    render(
      <RadioGroupPreview
        legend="Available options"
        invalidLegend="Invalid options"
        disabledLegend="Disabled options"
        loadingLegend="Loading options"
        options={[{ value: 'first', label: 'First option' }]}
      />
    )

    expect(screen.getByRole('radiogroup', { name: 'Available options' })).toBeInTheDocument()
    expect(screen.getByRole('radiogroup', { name: 'Invalid options' })).toBeInTheDocument()
    expect(screen.getByRole('radiogroup', { name: 'Disabled options' })).toBeInTheDocument()
    expect(screen.getByRole('radiogroup', { name: 'Loading options' })).toBeInTheDocument()
  })

  it('uses density rhythm and reading-spacing tokens without shrinking item targets', () => {
    render(
      <RadioGroupPreview
        legend="Available options"
        invalidLegend="Invalid options"
        disabledLegend="Disabled options"
        loadingLegend="Loading options"
        options={[{ value: 'first', label: 'First option' }]}
      />
    )

    expect(screen.getAllByText('First option')[0]).toHaveClass(styles.previewLabel)
    expect(screen.getByText('Available options')).toHaveClass(styles.previewLegend)
    expect(radioGroupCss).toMatch(/\.root\s*\{[^}]*gap:\s*var\(--sara-density-row-gap\)/s)
    expect(radioGroupCss).toMatch(
      /\.previewRow\s*\{[^}]*column-gap:\s*calc\(var\(--sara-space-2\) \* var\(--sara-density-factor\)\)/s
    )
    expect(radioGroupCss).toMatch(
      /\.preview(?:Label|Legend)\s*\{[^}]*letter-spacing:\s*var\(--sara-reading-letter-spacing\)[^}]*word-spacing:\s*var\(--sara-reading-word-spacing\)/s
    )
    expect(radioGroupCss).toMatch(
      /\.item\s*\{[^}]*width:\s*var\(--sara-control-height-lg\)[^}]*height:\s*var\(--sara-control-height-lg\)/s
    )
  })
  it('draws the focus ring on the circle, keeping the 44px hit area', () => {
    expect(radioGroupCss).toMatch(/\.item:focus-visible\s*\{\s*outline:\s*none;/s)
    expect(radioGroupCss).toMatch(
      /\.item:focus-visible::before\s*\{[^}]*outline:\s*var\(--sara-border-width-focus\) solid[^}]*outline-offset:\s*var\(--sara-space-1\)/s
    )
  })
})
