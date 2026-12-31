import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { SortMenu } from './SortMenu'

describe('SortMenu', () => {
  const options = [
    { value: 'name', label: 'Name', directionLabels: { asc: 'A to Z', desc: 'Z to A' } },
    { value: 'last', label: 'Last contact', naturalDirection: 'desc' as const },
  ]

  it('flips the current field on a second click and starts another one in its natural direction', async () => {
    const onSortChange = vi.fn()
    render(
      <SortMenu label="A to Z" title="Sort" closeLabel="Close" sortLabel="Sort by" options={options} value="name" direction="asc" flipTitle="Click again for Z to A" triggerTitle="Sort contacts" onSortChange={onSortChange} />
    )
    expect(screen.getByRole('button', { name: 'A to Z' })).toHaveAttribute('title', 'Sort contacts')
    fireEvent.click(screen.getByRole('button', { name: 'A to Z' }))
    const name = await screen.findByRole('button', { name: /^Name/u })
    expect(name).toHaveAttribute('aria-pressed', 'true')
    expect(name).toHaveAttribute('title', 'Click again for Z to A')
    expect(screen.getByRole('button', { name: 'Last contact' })).not.toHaveAttribute('title')
    fireEvent.click(name)
    expect(onSortChange).toHaveBeenLastCalledWith('name', 'desc')
    fireEvent.click(screen.getByRole('button', { name: 'Last contact' }))
    expect(onSortChange).toHaveBeenLastCalledWith('last', 'desc')
  })

  it('leaves the direction to the switch when there is one', async () => {
    const onSortChange = vi.fn()
    render(
      <SortMenu
        label="Name"
        title="Sort"
        closeLabel="Close"
        sortLabel="Sort by"
        options={options}
        value="name"
        direction="desc"
        directionControl={{ label: 'Direction', asc: 'Ascending', desc: 'Descending' }}
        onSortChange={onSortChange}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Name' }))
    fireEvent.click(await screen.findByRole('radio', { name: 'Ascending' }))
    expect(onSortChange).toHaveBeenLastCalledWith('name', 'asc')
  })
})
