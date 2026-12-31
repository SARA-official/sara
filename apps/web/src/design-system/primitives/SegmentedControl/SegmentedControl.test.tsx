import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { SegmentedControl } from './SegmentedControl'

const options = [
  { value: 'a', label: 'A' },
  { value: 'b', label: 'B', disabled: true },
  { value: 'c', label: 'C' },
]

function Harness({ semantics }: { semantics?: 'radiogroup' | 'tablist' | 'group' }) {
  const [value, setValue] = useState('a')
  return (
    <SegmentedControl
      label="Choice"
      options={options}
      value={value}
      onValueChange={setValue}
      semantics={semantics}
    />
  )
}

describe('SegmentedControl', () => {
  it('is a named radiogroup with one checked radio and a roving tab stop', () => {
    render(<Harness />)
    expect(screen.getByRole('radiogroup')).toHaveAccessibleName('Choice')
    expect(screen.getByRole('radio', { name: 'A' })).toBeChecked()
    expect(screen.getByRole('radio', { name: 'C' })).toHaveAttribute('tabindex', '-1')
  })

  it('moves with arrows, skips disabled options and wraps', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    screen.getByRole('radio', { name: 'A' }).focus()
    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('radio', { name: 'C' })).toBeChecked()
    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('radio', { name: 'A' })).toBeChecked()
  })

  it('exposes tab and pressed semantics on request', () => {
    const { unmount } = render(<Harness semantics="tablist" />)
    expect(screen.getByRole('tab', { name: 'A' })).toHaveAttribute('aria-selected', 'true')
    unmount()
    render(<Harness semantics="group" />)
    expect(screen.getByRole('button', { name: 'A' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('reports a second press on the chosen option only through onReselect', async () => {
    const user = userEvent.setup()
    const onReselect = vi.fn()
    const onValueChange = vi.fn()
    render(
      <SegmentedControl
        label="Range"
        options={[
          { value: 'day', label: 'Day' },
          { value: 'week', label: 'Week' },
        ]}
        value="day"
        onValueChange={onValueChange}
        onReselect={onReselect}
      />
    )
    await user.click(screen.getByRole('radio', { name: 'Day' }))
    expect(onReselect).toHaveBeenCalledWith('day')
    expect(onValueChange).not.toHaveBeenCalled()
    await user.click(screen.getByRole('radio', { name: 'Week' }))
    expect(onValueChange).toHaveBeenCalledWith('week')
    expect(onReselect).toHaveBeenCalledTimes(1)
  })
})
