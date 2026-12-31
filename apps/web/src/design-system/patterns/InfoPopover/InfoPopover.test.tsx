import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { InfoPopover } from './InfoPopover'

describe('InfoPopover', () => {
  it('names its canonical trigger and keeps the information collapsed until opened', async () => {
    render(<InfoPopover label="About this setting"><p>Saved choices remain unchanged.</p></InfoPopover>)
    const trigger = screen.getByRole('button', { name: 'About this setting' })
    expect(trigger).toHaveAttribute('data-sara-info-button')
    expect(trigger).toHaveAttribute('data-trigger-appearance', 'bare')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Saved choices remain unchanged.')).not.toBeInTheDocument()
    fireEvent.click(trigger)
    expect(await screen.findByRole('dialog', { name: 'About this setting' })).toHaveTextContent('Saved choices remain unchanged.')
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('opens from the words themselves with a text trigger', async () => {
    render(<InfoPopover trigger="text" label="Show details"><p>The model could not be reached.</p></InfoPopover>)
    const trigger = screen.getByRole('button', { name: 'Show details' })
    expect(trigger).toHaveTextContent('Show details')
    expect(trigger).not.toHaveAttribute('data-sara-info-button')
    fireEvent.click(trigger)
    expect(await screen.findByRole('dialog', { name: 'Show details' })).toHaveTextContent('The model could not be reached.')
  })

  it('forwards trigger metadata and preserves a marker click without activating its parent', async () => {
    const parentClick = vi.fn()
    render(
      <div onClick={parentClick}>
        <InfoPopover label="Test marker" triggerProps={{ 'data-marker': 'test', onClick: (event) => event.stopPropagation() }}>
          <p>Explicit marker reason.</p>
        </InfoPopover>
      </div>
    )
    const trigger = screen.getByRole('button', { name: 'Test marker' })
    expect(trigger).toHaveAttribute('data-marker', 'test')
    fireEvent.click(trigger)
    expect(await screen.findByRole('dialog', { name: 'Test marker' })).toHaveTextContent('Explicit marker reason.')
    expect(parentClick).not.toHaveBeenCalled()
  })
})
