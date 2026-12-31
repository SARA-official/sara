import * as React from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { MobileSelectSheet, matchesMobileSelectQuery, type MobileSelectSheetGroup } from './MobileSelectSheet'

const groups: MobileSelectSheetGroup[] = [
  {
    id: 'tasks',
    label: 'Task projects',
    options: [
      { id: 'a', label: 'SARA Launch v1', meta: 39 },
      { id: 'b', label: 'Website SK Digital', meta: 35 },
    ],
  },
  { id: 'records', label: 'Record boards', options: [{ id: 'c', label: 'Leads', meta: 2, keywords: ['sara crm'] }] },
]

const base = {
  title: 'Switch project',
  searchLabel: 'Find project',
  searchPlaceholder: 'Find project',
  clearLabel: 'Clear search',
  closeLabel: 'Close',
  emptyLabel: (query: string) => `Nothing matches ${query}`,
  resizeLabel: 'Resize',
  pointLabels: { compact: 'Small', half: 'Medium', full: 'Large' },
}

function renderSheet(overrides: Partial<React.ComponentProps<typeof MobileSelectSheet>> = {}) {
  const onSelect = vi.fn()
  const onOpenChange = vi.fn()
  const onAll = vi.fn()
  const view = render(
    <MobileSelectSheet
      {...base}
      open
      onOpenChange={onOpenChange}
      groups={groups}
      selectedId="b"
      onSelect={onSelect}
      actions={[{ id: 'all', label: 'All projects', onSelect: onAll }]}
      {...overrides}
    />
  )
  return { ...view, onSelect, onOpenChange, onAll }
}

describe('MobileSelectSheet', () => {
  it('renders the grouped listbox with counts, the selected row, quiet actions and the search last', () => {
    renderSheet()
    const listbox = screen.getByRole('listbox', { name: 'Switch project' })
    const taskGroup = within(listbox).getByRole('group', { name: /Task projects/ })
    expect(within(taskGroup).getAllByRole('option')).toHaveLength(2)
    expect(taskGroup).toHaveTextContent('2')
    expect(screen.getByRole('option', { name: /Website SK Digital/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('option', { name: /SARA Launch v1/ })).toHaveAttribute('aria-selected', 'false')
    expect(screen.getByRole('option', { name: 'All projects' })).toBeInTheDocument()
    const dialog = screen.getByRole('dialog', { name: 'Switch project' })
    const search = screen.getByRole('combobox', { name: 'Find project' })
    // The search field comes after the list in the sheet: the list is above it and the keyboard.
    expect(listbox.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(dialog).toContainElement(search)
    expect(screen.getByRole('slider', { name: 'Resize' })).toBeInTheDocument()
  })

  it('filters by label and keywords, hides empty groups, keeps actions, and shows the empty notice', () => {
    renderSheet()
    const search = screen.getByRole('combobox', { name: 'Find project' })
    fireEvent.change(search, { target: { value: 'sara' } })
    expect(screen.getAllByRole('option').map((node) => node.textContent)).toEqual(['SARA Launch v139', 'Leads2', 'All projects'])
    fireEvent.change(search, { target: { value: 'zzz' } })
    expect(screen.queryByRole('group', { name: /Task projects/ })).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('Nothing matches zzz')
    expect(screen.getByRole('option', { name: 'All projects' })).toBeInTheDocument()
  })

  it('moves the active option with the arrow keys and picks it with Enter, then closes', () => {
    const { onSelect, onOpenChange } = renderSheet()
    const search = screen.getByRole('combobox', { name: 'Find project' })
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    const active = search.getAttribute('aria-activedescendant')
    expect(active).toBeTruthy()
    expect(document.getElementById(active!)).toHaveTextContent('Website SK Digital')
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }), expect.objectContaining({ id: 'tasks' }))
  })

  it('puts the first match under Enter while typing, and runs actions on tap', () => {
    const { onSelect, onAll } = renderSheet()
    const search = screen.getByRole('combobox', { name: 'Find project' })
    fireEvent.change(search, { target: { value: 'leads' } })
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'c' }), expect.objectContaining({ id: 'records' }))
    fireEvent.click(screen.getByRole('option', { name: 'All projects' }))
    expect(onAll).toHaveBeenCalledOnce()
  })

  it('matches every query word case-insensitively against label and keywords', () => {
    expect(matchesMobileSelectQuery({ id: 'x', label: 'FOSS und SaaS: Release' }, 'saas rel')).toBe(true)
    expect(matchesMobileSelectQuery({ id: 'x', label: 'Leads', keywords: ['CRM'] }, 'crm')).toBe(true)
    expect(matchesMobileSelectQuery({ id: 'x', label: 'Leads' }, 'release')).toBe(false)
    expect(matchesMobileSelectQuery({ id: 'x', label: 'Leads' }, '  ')).toBe(true)
  })
})
