import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { FilterMenu, FilterMenuGroup } from './FilterMenu'

describe('FilterMenu', () => {
  it('shows the count, the values and the reset, and reports changes', async () => {
    const onReset = vi.fn()
    const onStatus = vi.fn()
    const onSize = vi.fn()
    render(
      <FilterMenu label="Filter" title="Filter" closeLabel="Close" activeCount={2} onReset={onReset} resetLabel="Reset" summary="12 results">
        <FilterMenuGroup label="Status" value={['open']} onValueChange={onStatus} options={[{ value: 'open', label: 'Open', count: 12 }, { value: 'done', label: 'Done' }]} />
        <FilterMenuGroup label="Size" mode="single" value={['all']} onValueChange={onSize} options={[{ value: 'all', label: 'All' }, { value: 'small', label: 'Small' }]} />
        <FilterMenuGroup label="Tags" value={[]} onValueChange={onStatus} options={[]} emptyMessage="No tags" />
      </FilterMenu>
    )
    fireEvent.click(screen.getByRole('button', { name: /Filter\s*2/u }))
    expect(await screen.findByRole('dialog', { name: 'Filter' })).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: /Open/u })).toBeChecked()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Done' }))
    expect(onStatus).toHaveBeenLastCalledWith(['open', 'done'])
    fireEvent.click(screen.getByRole('checkbox', { name: /Open/u }))
    expect(onStatus).toHaveBeenLastCalledWith([])
    fireEvent.keyDown(screen.getByRole('radio', { name: 'All' }), { key: 'ArrowDown' })
    expect(onSize).toHaveBeenLastCalledWith(['small'])
    expect(screen.getByText('No tags')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  it('says on hover what it does, keeps the label as its name and lets Enter set a value', async () => {
    const onStatus = vi.fn()
    render(
      <FilterMenu label="Filter" title="Filter" triggerTitle="Filter contacts" closeLabel="Close">
        <FilterMenuGroup label="Status" value={[]} onValueChange={onStatus} options={[{ value: 'open', label: 'Open' }]} />
      </FilterMenu>
    )
    const trigger = screen.getByRole('button', { name: 'Filter' })
    expect(trigger).toHaveAttribute('title', 'Filter contacts')
    fireEvent.click(trigger)
    fireEvent.keyDown(await screen.findByRole('checkbox', { name: 'Open' }), { key: 'Enter' })
    expect(onStatus).toHaveBeenLastCalledWith(['open'])
  })

  it('is a sheet without a trigger when another control opens it', () => {
    render(
      <FilterMenu label="Filter" title="Filter tasks" closeLabel="Close" presentation="sheet" showTrigger={false} open onOpenChange={() => undefined}>
        <FilterMenuGroup label="Status" value={[]} onValueChange={() => undefined} options={[{ value: 'open', label: 'Open' }]} />
      </FilterMenu>
    )
    expect(screen.getByRole('dialog', { name: 'Filter tasks' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument()
  })
})
