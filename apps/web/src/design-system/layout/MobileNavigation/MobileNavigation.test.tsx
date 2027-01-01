import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fireEvent, render, screen } from '@testing-library/react'
import * as React from 'react'
import { createPortal } from 'react-dom'
import { describe, expect, it, vi } from 'vitest'

import { MOBILE_AREA_ORDER, MobileBar, MobileBarCount, MobileBarTitleSwitcher, MobileNavigation } from './MobileNavigation'

const copy = {
  tabListLabel: 'Primary navigation',
  areas: { today: 'Today', work: 'Work', relations: 'Relations', ask: 'Ask' },
} as const

describe('MobileNavigation', () => {
  it('puts a list count into the bar heading, and nothing while the number is unknown', () => {
    const bar = (count: number | null) => (
      <>
        <MobileBar copy={{ barLabel: 'bar' }} title="Contacts" />
        <MobileBarCount count={count} />
      </>
    )
    const view = render(bar(null))
    expect(screen.getByRole('heading', { name: 'Contacts' })).toBeInTheDocument()
    view.rerender(bar(112))
    expect(view.container.querySelector('h1')?.textContent).toBe('Contacts, 112')
    const css = readFileSync(path.resolve(process.cwd(), 'src/design-system/layout/MobileNavigation/MobileNavigation.module.css'), 'utf8')
    // The title gives way, the number never does.
    expect(css).toMatch(/\.titleText\s*\{[^}]*text-overflow: ellipsis;/)
    expect(css).toMatch(/\.titleCount\s*\{[^}]*flex: none;/)
  })

  it('turns the bar title into a switcher that is still the heading', () => {
    const onClick = vi.fn()
    const view = render(
      <>
        <MobileBar copy={{ barLabel: 'bar' }} title="Notes" />
        <MobileBarTitleSwitcher label="All notes" count={112} expanded={false} onClick={onClick} />
      </>
    )
    const button = screen.getByRole('button', { name: 'All notes' })
    expect(button.closest('h1')).not.toBeNull()
    expect(button).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(view.container.querySelector('[data-sara-bar-title]')?.textContent).toBe('All notes112')
    const css = readFileSync(path.resolve(process.cwd(), 'src/design-system/layout/MobileNavigation/MobileNavigation.module.css'), 'utf8')
    expect(css).toMatch(/\.switcherSlot:not\(:empty\) ~ \*\s*\{\s*display: none;/)
  })

  it('renders exactly Today, Work, Relations, Ask in fixed order and destinations', () => {
    render(<MobileNavigation copy={copy} activeModule="home" />)
    expect(MOBILE_AREA_ORDER).toEqual(['today', 'work', 'relations', 'ask'])
    expect(
      screen
        .getAllByRole('link')
        .map((link) => [link.getAttribute('aria-label'), link.getAttribute('href')])
    ).toEqual([
      ['Today', '/'],
      ['Work', '/work'],
      ['Relations', '/contacts'],
      ['Ask', '/chat'],
    ])
    expect(screen.queryByRole('link', { name: 'Knowledge' })).not.toBeInTheDocument()
    // The four areas are still the four areas. The menu is a fifth item, not a fifth area, and it
    // is absent unless the caller hands one over.
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('replaces Relations with the active Files destination on the DAM route', () => {
    render(
      <MobileNavigation
        copy={copy}
        activeModule="media"
        relationsReplacement={{ href: '/dam', label: 'Files' }}
      />
    )

    expect(
      screen
        .getAllByRole('link')
        .map((link) => [link.getAttribute('aria-label'), link.getAttribute('href')])
    ).toEqual([
      ['Today', '/'],
      ['Work', '/work'],
      ['Files', '/dam'],
      ['Ask', '/chat'],
    ])
    expect(screen.getByRole('link', { name: 'Files' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('link', { name: 'Files' })).toHaveAttribute('data-area', 'files')
  })

  it('adds the menu as a rightmost fifth tab that reads like the other four', () => {
    const onSelect = vi.fn()
    render(
      <MobileNavigation
        copy={copy}
        activeModule="home"
        menu={{ label: 'Menu', expanded: false, onSelect }}
      />
    )

    const tabs = Array.from(document.querySelectorAll('[data-area]'))
    expect(tabs.map((tab) => tab.getAttribute('data-area'))).toEqual([
      'today',
      'work',
      'relations',
      'ask',
      'menu',
    ])

    const menu = screen.getByRole('button', { name: 'Menu' })
    expect(menu).toBe(tabs.at(-1))
    // Same grammar as a tab: one icon, one label.
    expect(menu.children).toHaveLength(2)
    expect(menu).toHaveTextContent('Menu')
    expect(menu).toHaveAttribute('aria-expanded', 'false')
    expect(menu).toHaveAttribute('aria-haspopup', 'dialog')
    expect(menu).not.toHaveAttribute('aria-current')

    fireEvent.click(menu)
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it('reports the open sheet on the menu tab and hands the caller its trigger element', () => {
    const triggerRef = React.createRef<HTMLButtonElement>()
    render(
      <MobileNavigation
        copy={copy}
        menu={{ label: 'Menu', expanded: true, onSelect: vi.fn(), triggerRef }}
      />
    )
    const menu = screen.getByRole('button', { name: 'Menu' })
    expect(menu).toHaveAttribute('aria-expanded', 'true')
    // The shell returns focus here when a sheet closes, so it has to be able to hold the node.
    expect(triggerRef.current).toBe(menu)
  })

  it('keeps the menu tab when the area subset shrinks', () => {
    render(
      <MobileNavigation
        copy={copy}
        visibleAreas={['today']}
        menu={{ label: 'Menu', expanded: false, onSelect: vi.fn() }}
      />
    )
    expect(screen.getAllByRole('link')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Menu' })).toBeInTheDocument()
  })

  it.each(['contacts', 'companies'] as const)(
    'marks the Contacts destination active only on Contacts, current module %s',
    (activeModule) => {
      render(<MobileNavigation copy={copy} activeModule={activeModule} />)
      const contacts = screen.getByRole('link', { name: 'Relations' })
      if (activeModule === 'contacts') {
        expect(contacts).toHaveAttribute('aria-current', 'page')
        expect(contacts).toHaveAttribute('data-active', 'true')
      } else {
        expect(contacts).not.toHaveAttribute('aria-current')
        expect(contacts).not.toHaveAttribute('data-active')
      }
    }
  )

  it('maps secondary modules to the active tab with aria-current and weight but no indicator', () => {
    render(<MobileNavigation copy={copy} activeModule="inbox" />)
    const today = screen.getByRole('link', { name: 'Today' })
    expect(today).toHaveAttribute('aria-current', 'page')
    expect(today).toHaveAttribute('data-active', 'true')
    expect(today.children).toHaveLength(2)
  })

  it('applies the caller-owned tab visibility subset', () => {
    render(<MobileNavigation copy={copy} visibleAreas={['today', 'ask']} />)
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('aria-label'))).toEqual([
      'Today',
      'Ask',
    ])
  })

  it('limits the separate AppFrame mobile-bar slot to three actions', () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    render(
      <MobileBar
        copy={{ barLabel: 'Current area' }}
        title="Today"
        actions={[
          <button key="1">One</button>,
          <button key="2">Two</button>,
          <button key="3">Three</button>,
          <button key="4">Four</button>,
        ]}
      />
    )
    expect(screen.queryByRole('button', { name: 'Four' })).not.toBeInTheDocument()
    expect(warning).toHaveBeenCalled()
    warning.mockRestore()
  })

  it('keeps the standing trailing action after actions portalled by a route', () => {
    function BarWithPortal() {
      const [target, setTarget] = React.useState<Element | null>(null)
      React.useLayoutEffect(() => { setTarget(document.querySelector('[data-sara-bar-actions]')) }, [])
      return <><MobileBar copy={{ barLabel: 'Current area' }} title="Tasks"
        actions={[<button key="bell">Notifications</button>]} trailingAction={<button>SARA</button>} />
        {target ? createPortal(<button>Help</button>, target) : null}</>
    }
    render(<BarWithPortal />)
    const bar = screen.getByRole('banner', { name: 'Current area' })
    expect(Array.from(bar.querySelectorAll('button')).map(button => button.textContent))
      .toEqual(['Notifications', 'Help', 'SARA'])
  })

  it('renders a route-owned leading slot before the title and collapses it when empty', () => {
    const { rerender } = render(
      <MobileBar
        copy={{ barLabel: 'Current area' }}
        title="Chat"
        leading={<button key="history">History</button>}
        actions={[<button key="notifications">Notifications</button>]}
      />
    )

    const bar = screen.getByRole('banner', { name: 'Current area' })
    const leadingSlot = bar.querySelector('[data-sara-bar-leading]')
    expect(leadingSlot).toContainElement(screen.getByRole('button', { name: 'History' }))
    // Reading order is the visual order: leading control, then the title, then the shell's actions.
    const order = Array.from(bar.querySelectorAll('button, h1')).map(
      (node) => node.textContent ?? ''
    )
    expect(order).toEqual(['History', 'Chat', 'Notifications'])

    rerender(
      <MobileBar
        copy={{ barLabel: 'Current area' }}
        title="Today"
        actions={[<button key="notifications">Notifications</button>]}
      />
    )
    expect(screen.queryByRole('button', { name: 'History' })).not.toBeInTheDocument()
    expect(bar.querySelector('[data-sara-bar-leading]')).toBeEmptyDOMElement()
  })

  it('freezes the 52px bar, 15px/600 title, 64px tabs, safe area, and 44px targets', () => {
    const css = readFileSync(
      path.resolve(
        process.cwd(),
        'src/design-system/layout/MobileNavigation/MobileNavigation.module.css'
      ),
      'utf8'
    )
    expect(css).toMatch(/block-size:\s*calc\(var\(--sara-measure-mobile-bar\) \+ env\(safe-area-inset-top\)\)/)
    expect(css).toMatch(/font-size:\s*calc\(15px \* var\(--sara-text-scale-factor\)\)/)
    expect(css).toMatch(/font-weight:\s*600/)
    expect(css).toMatch(/block-size:\s*calc\(var\(--sara-measure-mobile-tab-bar\) \+ env\(safe-area-inset-bottom\)\)/)
    expect(css).toMatch(/min-block-size:\s*var\(--sara-density-hit-target\)/)
    expect(css).toMatch(/env\(safe-area-inset-bottom\)/)
    // The leading slot carries the same touch target and frameless treatment as the trailing one:
    // a 28px box with no border, and the 44px target as the invisible `::after` around it.
    expect(css).toMatch(
      /\.bar \.leading > \*,\s*\.bar \.actions > \* \{[^}]*inline-size:\s*var\(--mobile-bar-button-size\);[^}]*border:\s*0/u
    )
    expect(css).toMatch(
      /\.bar \.leading > \*::after,\s*\.bar \.actions > \*::after \{[^}]*inset:\s*calc\(-1 \* var\(--mobile-bar-button-inset\)\)/u
    )
    expect(css).toMatch(
      /--mobile-bar-button-inset:\s*calc\(\s*\(var\(--sara-density-hit-target\) - var\(--mobile-bar-button-size\)\) \/ 2\s*\)/u
    )
    expect(css).toMatch(/\.leading:empty\s*\{[^}]*display:\s*none/u)
    expect(css).not.toMatch(/activeMarker/)
    // The menu tab is a button and must not bring a button's own frame into the tab row.
    expect(css).toMatch(/button\.tab\s*\{[^}]*border:\s*0/u)
    expect(css).toMatch(/button\.tab\s*\{[^}]*background:\s*none/u)
  })
})
