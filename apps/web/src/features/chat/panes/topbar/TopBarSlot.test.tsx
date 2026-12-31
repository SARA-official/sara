import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { TopBarSlot } from './TopBarSlot'

afterEach(() => document.body.replaceChildren())

/** The shell's bars name their places; the route paints into them without knowing the shell. */
describe('TopBarSlot', () => {
  it('paints into the named place of the bar and nowhere else', async () => {
    const host = document.createElement('div')
    host.innerHTML = '<div data-sara-bar-actions></div><div data-sara-bar-subtitle></div>'
    document.body.append(host)
    const { container } = render(<TopBarSlot at="bar-subtitle">Offers</TopBarSlot>)
    expect(await screen.findByText('Offers')).toHaveAttribute('data-sara-bar-subtitle')
    expect(host.querySelector('[data-sara-bar-actions]')).toBeEmptyDOMElement()
    expect(container).toBeEmptyDOMElement()
  })

  it('renders nothing when the shell has no such place', () => {
    const { container } = render(<TopBarSlot at="header-actions">Offers</TopBarSlot>)
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByText('Offers')).toBeNull()
  })
})
