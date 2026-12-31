import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { StackedBar } from './StackedBar'

describe('StackedBar', () => {
  it('names the whole and draws only parts that hold something, by their share', () => {
    render(<StackedBar label="Tasks" segments={[
      { key: 'open', label: 'Open', count: 3, tone: 'open' },
      { key: 'waiting', label: 'Waiting', count: 0, tone: 'waiting' },
      { key: 'accepted', label: 'Accepted', count: 2, tone: 'accepted' },
      { key: 'done', label: 'Done', count: 1, tone: 'done' },
    ]} />)
    const bar = screen.getByRole('img', { name: 'Tasks: Open: 3 (50%), Accepted: 2 (33%), Done: 1 (17%)' })
    expect([...bar.children].map((part) => [(part as HTMLElement).style.flexGrow, (part as HTMLElement).dataset.tone])).toEqual([['3', 'open'], ['2', 'accepted'], ['1', 'done']])
    expect([...bar.children].map((part) => (part as HTMLElement).title)).toEqual(['Open: 3 (50%)', 'Accepted: 2 (33%)', 'Done: 1 (17%)'])
  })

  it('never rounds a part that exists down to nothing, and names an empty bar by its label', () => {
    const { rerender } = render(<StackedBar label="Mail" segments={[
      { key: 'sent', label: 'Sent', count: 999, tone: 'done' },
      { key: 'failed', label: 'Failed', count: 1, tone: 'danger' },
    ]} />)
    expect(screen.getByTitle('Failed: 1 (<1%)')).toBeInTheDocument()
    rerender(<StackedBar label="Mail" segments={[]} />)
    expect(screen.getByRole('img', { name: 'Mail' })).toBeEmptyDOMElement()
  })
})
