import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { HeaderIconButton, TopHeader, type TopHeaderProps } from './TopHeader'

const props: TopHeaderProps = {
  copy: {
    toggleSidebar: 'Toggle sidebar',
    newConversation: 'New conversation',
    search: 'Search',
    clock: 'Current time',
    toggleQuiet: 'Quiet mode',
    notifications: 'Notifications',
  },
  areaLabel: 'Work',
  areaHref: '/tasks',
  documentTitle: 'Launch plan',
  documentMeta: 'Updated now',
  clockText: '09:42',
  onToggleSidebar: vi.fn(),
  onNewConversation: vi.fn(),
  onSearch: vi.fn(),
  onToggleQuiet: vi.fn(),
  notificationPanel: null,
  notificationsOpen: false,
  onNotificationsOpenChange: vi.fn(),
}

describe('TopHeader', () => {
  it('renders the left, centre, and right controls in visual DOM order', () => {
    const { container } = render(<TopHeader {...props} />)
    const zones = container.querySelectorAll('[data-zone]')
    expect(Array.from(zones).map((zone) => zone.getAttribute('data-zone'))).toEqual([
      'left',
      'center',
      'right',
    ])
    expect(
      within(zones[0] as HTMLElement)
        .getAllByRole('button')
        .map((item) => item.getAttribute('aria-label'))
    ).toEqual(['Toggle sidebar', 'New conversation', 'Search, ⌘J'])
    expect(screen.getByRole('link', { name: 'Work' })).toHaveAttribute('href', '/tasks')
  })

  it('renders meeting, quiet, activity, and notification states only when supplied', () => {
    const { rerender } = render(<TopHeader {...props} />)
    expect(screen.queryByRole('button', { name: 'Next meeting' })).not.toBeInTheDocument()
    rerender(
      <TopHeader
        {...props}
        meeting={{ label: 'Next meeting', onSelect: vi.fn() }}
        quiet
        activity={{
          label: 'SARA is checking sources',
          portrait: (
            <span aria-label="SARA portrait" role="img">
              S
            </span>
          ),
        }}
        notificationCount={105}
      />
    )
    expect(screen.getByRole('button', { name: 'Next meeting' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Quiet mode' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(screen.getByRole('img', { name: 'SARA portrait' })).toBeInTheDocument()
    expect(screen.getByLabelText('SARA is checking sources')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Notifications: 105' })).toBeInTheDocument()
    expect(screen.getByText('105')).toBeInTheDocument()
  })

  it('omits unsupported search and quiet controls instead of advertising fake capabilities', () => {
    render(<TopHeader {...props} onSearch={undefined} onToggleQuiet={undefined} />)

    expect(screen.queryByRole('button', { name: /Search/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Quiet mode' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New conversation' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Notifications' })).toBeInTheDocument()
  })

  it('promises no shortcut on the search control when the caller binds none', () => {
    render(<TopHeader {...props} searchShortcut="" />)

    const search = screen.getByRole('button', { name: 'Search' })
    expect(search.querySelector('kbd')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Search, ⌘J' })).not.toBeInTheDocument()
  })

  it('draws search as an icon with no printed word, keeping the name and the tooltip', () => {
    render(<TopHeader {...props} />)

    const search = screen.getByRole('button', { name: 'Search, ⌘J' })
    expect(search).toHaveTextContent('')
    expect(search).toHaveAttribute('title', 'Search, ⌘J')
    expect(search.querySelector('.sara-icon')).not.toBeNull()
    expect(screen.queryByText('Search')).not.toBeInTheDocument()
  })

  it('retains accessible full names for truncating document and activity copy', () => {
    render(
      <TopHeader
        {...props}
        areaLabel="Ein außergewöhnlich langer Arbeitsbereichstitel"
        documentTitle="Ein außergewöhnlich langer Dokumenttitel"
        activity={{
          label: 'SARA verarbeitet einen sehr langen Aktivitätsstatus',
          portrait: (
            <span aria-label="SARA portrait" role="img">
              S
            </span>
          ),
        }}
      />
    )
    expect(
      screen.getByRole('link', { name: 'Ein außergewöhnlich langer Arbeitsbereichstitel' })
    ).toHaveAttribute('title', 'Ein außergewöhnlich langer Arbeitsbereichstitel')
    expect(screen.getByLabelText('Ein außergewöhnlich langer Dokumenttitel')).toHaveAttribute(
      'title',
      'Ein außergewöhnlich langer Dokumenttitel'
    )
    expect(
      screen.getByLabelText('SARA verarbeitet einen sehr langen Aktivitätsstatus')
    ).toHaveAttribute('title', 'SARA verarbeitet einen sehr langen Aktivitätsstatus')
  })

  it('freezes the 390px containment and desktop track contracts', () => {
    const css = readFileSync(
      path.resolve(process.cwd(), 'src/design-system/layout/TopHeader/TopHeader.module.css'),
      'utf8'
    )
    expect(css).toMatch(/block-size:\s*var\(--sara-measure-command-bar\)/)
    expect(css).toMatch(
      /border-block-end:\s*var\(--sara-border-width-hairline\) solid\s*hsl\(var\(--sara-color-border-quiet\)\)/
    )
    // The breadcrumb link draws the same 28px pill the icon buttons do, not the full 44px bar
    // height, so its hover/focus fill can never grow into a full-height slab again.
    expect(css).toMatch(
      /\.areaLink\s*{[^}]*block-size:\s*var\(--top-header-button-size\);[^}]*overflow:\s*hidden;/s
    )
    expect(css).not.toMatch(
      /\.areaLink\s*{[^}]*min-block-size:\s*var\(--sara-density-hit-target\)/s
    )
    // Icon buttons draw a 28px box and keep the 44px hit floor around it as an invisible target,
    // so a hover, pressed or open fill can never grow into a full-height slab again.
    expect(css).toMatch(/--top-header-button-size:\s*var\(--sara-control-height-xs\)/)
    expect(css).toMatch(
      /\.root \.iconButton,\s*\.root \.routeActions > \*\s*{[^}]*inline-size:\s*var\(--top-header-button-size\);[^}]*block-size:\s*var\(--top-header-button-size\);[^}]*margin-inline:\s*var\(--top-header-button-inset\);[^}]*border:\s*0;[^}]*border-radius:\s*var\(--sara-radius-xs\)/s
    )
    expect(css).toMatch(
      /\.root \.iconButton::after,\s*\.root \.routeActions > \*::after\s*{[^}]*inset:\s*calc\(-1 \* var\(--top-header-button-inset\)\)/s
    )
    expect(css).not.toMatch(/\.notificationTrigger/)
    expect(css).toMatch(
      /grid-template-columns:\s*minmax\(\s*calc\(\s*var\(--sara-density-hit-target\) \+ var\(--sara-density-hit-target\) \+\s*var\(--sara-density-hit-target\) \+ var\(--sara-space-5\)\s*\),\s*1fr\s*\)\s*minmax\(var\(--sara-density-hit-target\), 1\.5fr\)\s*minmax\(\s*calc\(\s*var\(--sara-density-hit-target\) \+ var\(--sara-density-hit-target\) \+\s*var\(--sara-density-hit-target\) \+ var\(--sara-space-4\)\s*\),\s*1fr\s*\)/s
    )
    expect(css).toMatch(/\.centerZone\s*{[^}]*justify-content:\s*safe center;/s)
    expect(css).toMatch(/\.rightZone\s*{[^}]*justify-content:\s*safe flex-end;/s)
    // The search control is an icon button now, so the class that once let a printed label shrink
    // and truncate is gone rather than left behind unused.
    expect(css).not.toMatch(/\.searchButton/)
    expect(css).not.toMatch(/\.searchLabel/)
    expect(css).toMatch(
      /\.clock\s*{[^}]*min-inline-size:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/s
    )
    expect(css).toMatch(/\.activity\s*{[^}]*overflow:\s*hidden;/s)
    expect(css).toMatch(
      /\.areaLink\s*{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s
    )
    expect(css).not.toMatch(/\.areaLink\s*{[^}]*min-inline-size:\s*0/s)
    expect(css).toMatch(/\.previewFrame\s*{[^}]*inline-size:\s*100%;[^}]*min-inline-size:\s*0;/s)
    expect(css).not.toMatch(/\.previewFrame\s*{[^}]*min-inline-size:\s*768px;/s)
    expect(css).not.toMatch(/@media\s*\(width\s*<\s*1100px\)/)
  })
})


describe('HeaderIconButton', () => {
  it('exports the existing accessible control for standalone header actions', () => {
    const onClick = vi.fn()
    render(<HeaderIconButton label="Search records" icon="action.search" pressed onClick={onClick} />)
    const button = screen.getByRole('button', { name: 'Search records' })
    expect(button).toHaveAttribute('type', 'button')
    expect(button).toHaveAttribute('aria-pressed', 'true')
    expect(button).toHaveAttribute('title', 'Search records')
    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('shares existing geometry for standalone use without changing TopHeader selectors', () => {
    const css = readFileSync(path.resolve(process.cwd(), 'src/design-system/layout/TopHeader/TopHeader.module.css'), 'utf8')
    expect(css).toMatch(/\.root,\s*\.iconButton\s*\{[^}]*--top-header-button-size:\s*var\(--sara-control-height-xs\)/s)
    expect(css).toMatch(/\.iconButton\.iconButton,\s*\.root \.iconButton,/s)
    expect(css).toMatch(/\.iconButton\.iconButton::after,\s*\.root \.iconButton::after,/s)
  })
})
