import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { Checkbox } from './Checkbox'

// A checkbox inside a form measures itself; jsdom has no ResizeObserver.
beforeAll(() =>
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
)

describe('Checkbox shape="round" (the mark for "done")', () => {
  it('is a named checkbox that answers Space, Enter and a click', async () => {
    const user = userEvent.setup()
    const onCheckedChange = vi.fn()
    render(<Checkbox shape="round" aria-label="Mark as done: call Nora" checked={false} onCheckedChange={onCheckedChange} />)
    const mark = screen.getByRole('checkbox', { name: 'Mark as done: call Nora' })
    expect(mark).toHaveAttribute('data-shape', 'round')
    mark.focus()
    await user.keyboard(' ')
    await user.keyboard('{Enter}')
    await user.click(mark)
    expect(onCheckedChange).toHaveBeenCalledTimes(3)
    expect(onCheckedChange).toHaveBeenLastCalledWith(true)
  })

  it('does nothing while disabled', async () => {
    const user = userEvent.setup()
    const onCheckedChange = vi.fn()
    render(<Checkbox shape="round" aria-label="Done" disabled onCheckedChange={onCheckedChange} />)
    await user.click(screen.getByRole('checkbox', { name: 'Done' }))
    expect(onCheckedChange).not.toHaveBeenCalled()
  })

  it('leaves Enter to the form for the square box', async () => {
    const user = userEvent.setup()
    const onCheckedChange = vi.fn()
    render(<Checkbox aria-label="Select" onCheckedChange={onCheckedChange} />)
    screen.getByRole('checkbox', { name: 'Select' }).focus()
    await user.keyboard('{Enter}')
    expect(onCheckedChange).not.toHaveBeenCalled()
  })

  it('lets a square box toggle on Enter when asked, once per press, but never inside a form', async () => {
    const user = userEvent.setup()
    const onCheckedChange = vi.fn()
    const { rerender } = render(<Checkbox aria-label="Select" enterToggles onCheckedChange={onCheckedChange} />)
    screen.getByRole('checkbox', { name: 'Select' }).focus()
    await user.keyboard('{Enter}')
    expect(onCheckedChange).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(screen.getByRole('checkbox', { name: 'Select' }), { key: 'Enter', repeat: true })
    expect(onCheckedChange).toHaveBeenCalledTimes(1)

    onCheckedChange.mockClear()
    rerender(
      <form>
        <Checkbox aria-label="Accept" enterToggles onCheckedChange={onCheckedChange} />
        <Checkbox shape="round" aria-label="Done" onCheckedChange={onCheckedChange} />
      </form>
    )
    for (const name of ['Accept', 'Done']) {
      screen.getByRole('checkbox', { name }).focus()
      await user.keyboard('{Enter}')
    }
    expect(onCheckedChange).not.toHaveBeenCalled()
  })

  it('has no axe violations', async () => {
    const { container } = render(<Checkbox shape="round" size="sm" aria-label="Done" defaultChecked />)
    await expectNoAxeViolations(container)
  })
})
