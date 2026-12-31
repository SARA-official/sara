import { fireEvent, render, screen } from '@testing-library/react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { PhoneFooter, type PhoneFooterLabels } from './PhoneFooter'

const labels: PhoneFooterLabels = {
  region: 'Footer',
  menu: 'Menu',
  close: 'Close',
  drawer: 'Drawer',
  search: 'Search',
  noMatch: 'No match',
  searchAll: 'Search all',
  next: 'Next',
  back: 'Back',
  pages: 'Pages',
  pageOf: (page, total) => `Page ${page} of ${total}`,
  resize: 'Resize',
}

// jsdom does not scroll.
beforeAll(() => { Element.prototype.scrollTo ??= (() => undefined) as typeof Element.prototype.scrollTo })

describe('PhoneFooter pill layout', () => {
  it('puts lead in cell 1 and the children into one pill, the menu stays the last cell', () => {
    render(
      <PhoneFooter pill lead={<button type="button">Lead</button>} items={[]} labels={labels}>
        <button type="button">One</button>
        <button type="button">Two</button>
        <button type="button">Three</button>
      </PhoneFooter>
    )
    const nav = screen.getByRole('navigation', { name: 'Footer' })
    expect(nav).toHaveAttribute('data-pill')
    expect(nav).not.toHaveAttribute('data-columns')
    const lead = screen.getByRole('button', { name: 'Lead' })
    const pill = screen.getByRole('button', { name: 'One' }).parentElement as HTMLElement
    expect(pill).toBe(screen.getByRole('button', { name: 'Three' }).parentElement)
    expect(pill.contains(lead)).toBe(false)
    expect(pill.children).toHaveLength(3)
    expect(screen.getByRole('button', { name: 'Menu' })).toBeInTheDocument()
  })

  it('keeps the two-ends layout without pill', () => {
    render(
      <PhoneFooter items={[]} labels={labels}>
        <button type="button">Left</button>
      </PhoneFooter>
    )
    expect(screen.getByRole('navigation', { name: 'Footer' })).not.toHaveAttribute('data-pill')
  })

  it('draws the four circles glyph on the menu button', () => {
    render(
      <PhoneFooter items={[]} labels={labels}>
        <button type="button">Left</button>
      </PhoneFooter>
    )
    const toggle = screen.getByRole('button', { name: 'Menu' })
    expect(toggle.querySelectorAll('svg circle').length).toBeGreaterThanOrEqual(4)
  })

  it('draws an entry with an action as a button that closes the menu and runs it', () => {
    const onSelect = vi.fn()
    render(
      <PhoneFooter
        items={[{ id: 'today', label: 'Today', icon: 'navigation.settings', href: '/today' }]}
        moreItems={[{ id: 'out', label: 'Sign out', icon: 'action.signOut', href: '/login', onSelect }]}
        labels={labels}
      >
        <button type="button">Left</button>
      </PhoneFooter>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }))
    expect(screen.getByRole('link', { name: 'Today' })).toHaveAttribute('href', '/today')
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(onSelect).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: 'Menu' })).toBeInTheDocument()
  })
})
