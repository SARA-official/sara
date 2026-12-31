import { createRef } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { Popover, PopoverContent, PopoverTrigger } from '../Popover'
import { InfoButton } from './InfoButton'

describe('InfoButton', () => {
  it('forwards its accessible name, ref and native click handler', () => {
    const ref = createRef<HTMLButtonElement>()
    const onClick = vi.fn()
    render(<InfoButton ref={ref} aria-label="Section information" onClick={onClick} />)
    const button = screen.getByRole('button', { name: 'Section information' })
    expect(ref.current).toBe(button)
    expect(button).toHaveAttribute('type', 'button')
    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('blocks activation when disabled', () => {
    const onClick = vi.fn()
    render(<InfoButton aria-label="Unavailable information" disabled onClick={onClick} />)
    const button = screen.getByRole('button', { name: 'Unavailable information' })
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(onClick).not.toHaveBeenCalled()
  })

  it('composes with a bare Popover trigger and closes on Escape', async () => {
    render(
      <Popover>
        <PopoverTrigger asChild appearance="bare">
          <InfoButton aria-label="Section information" />
        </PopoverTrigger>
        <PopoverContent>Section details</PopoverContent>
      </Popover>
    )
    const button = screen.getByRole('button', { name: 'Section information' })
    expect(button).toHaveAttribute('data-trigger-appearance', 'bare')
    fireEvent.click(button)
    expect(await screen.findByText('Section details')).toBeVisible()
    expect(button).toHaveAttribute('aria-expanded', 'true')
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByText('Section details')).not.toBeInTheDocument())
  })
})
