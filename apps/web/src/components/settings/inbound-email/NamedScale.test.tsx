import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { NamedScale, type NamedScaleOption } from './NamedScale'
import { renderInboundEmail } from './test-utils'

const options: NamedScaleOption[] = [
  { id: 'relaxed', label: 'Relaxed', description: 'Only near-certain spam is blocked.' },
  { id: 'balanced', label: 'Balanced', description: 'Clear spam is blocked.' },
  { id: 'strict', label: 'Strict', description: 'Weak sender signatures are held back.' },
]

function renderScale(overrides: Partial<React.ComponentProps<typeof NamedScale>> = {}) {
  const onValueChange = vi.fn()
  renderInboundEmail(
    <NamedScale
      id="blocking"
      label="What gets blocked"
      options={options}
      value="balanced"
      onValueChange={onValueChange}
      {...overrides}
    />
  )
  return { onValueChange }
}

describe('NamedScale', () => {
  it('is a radio group, not a tab list or a slider', () => {
    renderScale()
    const group = screen.getByRole('radiogroup', { name: 'What gets blocked' })
    expect(group).toBeInTheDocument()
    expect(screen.getAllByRole('radio')).toHaveLength(3)
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument()
    expect(screen.queryByRole('slider')).not.toBeInTheDocument()
  })

  it('gives every position an accessible name and marks the selected one', () => {
    renderScale()
    for (const option of options) {
      expect(screen.getByRole('radio', { name: option.label })).toBeInTheDocument()
    }
    expect(screen.getByRole('radio', { name: 'Balanced' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'Strict' })).toHaveAttribute('aria-checked', 'false')
  })

  it('announces the selected position together with its sentence of consequence', () => {
    renderScale()
    const selected = screen.getByRole('radio', { name: 'Balanced' })
    const describedBy = selected.getAttribute('aria-describedby')
    expect(describedBy).toBeTruthy()
    expect(document.getElementById(describedBy!)?.textContent).toBe('Clear spam is blocked.')
  })

  it('shows one sentence of consequence per position, not only for the selected one', () => {
    renderScale()
    for (const option of options) {
      expect(screen.getByText(option.description)).toBeInTheDocument()
    }
  })

  it('does not carry the selection by colour alone', () => {
    renderScale()
    expect(screen.getByText('Selected option')).toBeInTheDocument()
  })

  it('reports the position the user picked', () => {
    const { onValueChange } = renderScale()
    fireEvent.click(screen.getByRole('radio', { name: 'Strict' }))
    expect(onValueChange).toHaveBeenCalledWith('strict')
  })

  it('disables every position when the scale is disabled', () => {
    const { onValueChange } = renderScale({ disabled: true })
    for (const radio of screen.getAllByRole('radio')) {
      expect(radio).toBeDisabled()
    }
    fireEvent.click(screen.getByRole('radio', { name: 'Strict' }))
    expect(onValueChange).not.toHaveBeenCalled()
  })

  it('renders a custom position when one is supplied', () => {
    renderScale({
      value: 'custom',
      options: [...options, { id: 'custom', label: 'Custom', description: 'Your stored values.' }],
    })
    expect(screen.getByRole('radio', { name: 'Custom' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'Balanced' })).toHaveAttribute('aria-checked', 'false')
  })
})
