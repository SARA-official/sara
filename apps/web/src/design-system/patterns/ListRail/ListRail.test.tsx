import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { ListRail, ListRailGroup, ListRailItem } from './ListRail'

describe('ListRail', () => {
  it('marks the current entry and says why a count is missing', () => {
    render(
      <ListRail label="Contacts">
        <ListRailGroup>
          <ListRailItem label="All" count={12} current />
          <ListRailItem label="Quiet" countUnknown countTitle="Not available" />
        </ListRailGroup>
      </ListRail>
    )
    expect(screen.getByRole('navigation', { name: 'Contacts' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /All/u })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByTitle('Not available')).toHaveTextContent('?')
    expect(screen.getByRole('button', { name: /^Quiet\s*Not available$/u })).toBeInTheDocument()
  })

  it('draws links with href and buttons without, a disabled entry is never a link', () => {
    render(
      <ListRailGroup>
        <ListRailItem label="Link" href="/contacts" />
        <ListRailItem label="Off" href="/off" disabled />
      </ListRailGroup>
    )
    expect(screen.getByRole('link', { name: 'Link' })).toHaveAttribute('href', '/contacts')
    expect(screen.getByRole('button', { name: 'Off' })).toBeDisabled()
  })

  it('folds a collapsible group', () => {
    render(
      <ListRailGroup heading="Labels" collapsible>
        <ListRailItem label="VIP" />
      </ListRailGroup>
    )
    const toggle = screen.getByRole('button', { name: 'Labels' })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('button', { name: 'VIP' })).not.toBeInTheDocument()
  })
})
