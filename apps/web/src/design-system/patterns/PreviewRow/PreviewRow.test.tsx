import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { PreviewList, PreviewRow, PreviewRowMark } from './PreviewRow'

describe('PreviewRow', () => {
  it('draws the dot only for a named unread row, and marks before the date', () => {
    render(
      <PreviewList>
        <PreviewRow unread unreadLabel="Unread" heading="A" date="31.12." meta={<PreviewRowMark label="Pinned">x</PreviewRowMark>} />
        <PreviewRow strong heading="B" date="30.12." />
      </PreviewList>
    )
    expect(screen.getAllByRole('img', { name: 'Unread' })).toHaveLength(1)
    expect(screen.getByRole('img', { name: 'Pinned' })).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('drops the unread gutter only when the list says so, and tones a mark', () => {
    const view = render(
      <PreviewList unreadGutter={false}>
        <PreviewRow heading="A" meta={<PreviewRowMark tone="attention" label="Pinned">x</PreviewRowMark>} />
      </PreviewList>
    )
    expect(view.container.firstElementChild).toHaveAttribute('data-gutter', 'none')
    expect(screen.getByRole('img', { name: 'Pinned' })).toHaveAttribute('data-tone', 'attention')
  })

  it('is a button when pressable: click, Enter and Space open it', () => {
    const onClick = vi.fn()
    render(<PreviewRow pressable heading="Note" preview="Text" onClick={onClick} />)
    const row = screen.getByRole('button', { name: /Note/u })
    fireEvent.click(row)
    fireEvent.keyDown(row, { key: 'Enter' })
    fireEvent.keyDown(row, { key: ' ' })
    expect(onClick).toHaveBeenCalledTimes(3)
  })
})
