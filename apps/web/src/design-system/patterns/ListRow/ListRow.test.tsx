import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ListRow } from './ListRow'

describe('ListRow', () => {
  it('is one native button and passes button props through', () => {
    const onClick = vi.fn()
    const onContextMenu = vi.fn()
    render(<ListRow title="Notes" preview="Two questions" meta="Yesterday" draggable onClick={onClick} onContextMenu={onContextMenu} />)
    const row = screen.getByRole('button', { name: /Notes/u })
    fireEvent.click(row)
    fireEvent.contextMenu(row)
    expect(row).toHaveAttribute('draggable', 'true')
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(onContextMenu).toHaveBeenCalledTimes(1)
  })

  it('marks the selected and the expanded row', () => {
    render(
      <>
        <ListRow title="Open one" selected />
        <ListRow title="Fold" expanded={false} />
      </>
    )
    expect(screen.getByRole('button', { name: 'Open one' })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('button', { name: 'Fold' })).toHaveAttribute('aria-expanded', 'false')
  })

  it('is a link with href', () => {
    render(<ListRow title="Transcript" href="/files/1" />)
    expect(screen.getByRole('link', { name: 'Transcript' })).toHaveAttribute('href', '/files/1')
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })
})
