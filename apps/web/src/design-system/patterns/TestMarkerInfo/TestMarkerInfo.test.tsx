import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { TestMarkerInfo } from './TestMarkerInfo'

describe('TestMarkerInfo', () => {
  it('renders distinct reasons through the canonical info popover', async () => {
    render(<TestMarkerInfo label="Test data" reasons={['Reason one', 'Reason one', null, 'Reason two']} />)
    const trigger = screen.getByRole('button', { name: 'Test data' })
    expect(trigger).toHaveAttribute('data-sara-info-button')
    fireEvent.click(trigger)
    const dialog = await screen.findByRole('dialog', { name: 'Test data' })
    expect(dialog).toHaveTextContent('Reason one')
    expect(dialog).toHaveTextContent('Reason two')
    expect(dialog.querySelectorAll('div')).toHaveLength(2)
  })

  it('renders no trigger without an explicit reason', () => {
    const { container } = render(<TestMarkerInfo label="Test data" reasons={[null, undefined, '']} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('stops the marker click from activating its parent', async () => {
    const parentClick = vi.fn()
    render(<div onClick={parentClick}><TestMarkerInfo label="Test data" reasons={['Reason']} /></div>)
    fireEvent.click(screen.getByRole('button', { name: 'Test data' }))
    await screen.findByRole('dialog', { name: 'Test data' })
    expect(parentClick).not.toHaveBeenCalled()
  })
})
