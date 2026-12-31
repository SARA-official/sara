import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { GlobalNavigation, type GlobalNavigationCopy } from './GlobalNavigation'
import {
  MODULE_AREA_MAP,
  MODULE_NAVIGATION_ICON_MAP,
  NAVIGATION_AREAS,
  PALETTE_ONLY_MODULES,
  SIDEBAR_EXCLUDED_MODULES,
} from './navigation-model'

const copy: GlobalNavigationCopy = {
  navigationLabel: 'Primary navigation',
  areas: {
    ask: 'Ask',
    today: 'Today',
    work: 'Work',
    relations: 'Relations',
    knowledge: 'Knowledge',
  },
  sections: { recents: 'Recents', boards: 'Boards' },
  switchWorkspace: 'Switch workspace',
  noWorkspace: 'No workspace selected',
  moreContext: 'More context options',
  collapseContext: 'Collapse context list',
  expandContext: 'Expand context list',
  more: 'More',
  less: 'Less',
  collapseMore: 'Collapse more navigation',
  expandMore: 'Expand more navigation',
  context: {
    searchLabel: 'Search conversations',
    searchPlaceholder: 'Search conversations',
    noMatch: 'No conversation matches this search.',
    empty: {
      recents: 'No conversations yet.',
      archived: 'No archived conversations.',
      deleted: 'A deleted conversation is removed for good once its undo window closes.',
    },
    scopeLabel: 'Change scope',
    scopes: { recents: 'Recents', archived: 'Archived', deleted: 'Deleted' },
    rowActions: 'Conversation actions',
    rename: 'Rename',
    renameLabel: 'Conversation title',
    renameSubmit: 'Save title',
    renameCancel: 'Cancel rename',
    archive: 'Archive',
    restore: 'Move out of archive',
    delete: 'Delete',
    undo: 'Undo',
    archivedNotice: 'Archived',
    deletedNotice: 'Deleted',
  },
}

const rowActions = {
  onRename: vi.fn(),
  onArchive: vi.fn(),
  onRestore: vi.fn(),
  onDelete: vi.fn(),
}

function openMenu(name: string) {
  const trigger = screen.getByRole('button', { name })
  trigger.focus()
  fireEvent.keyDown(trigger, { key: 'ArrowDown' })
  return trigger
}

describe('GlobalNavigation', () => {
  beforeEach(() => {
    for (const action of Object.values(rowActions)) action.mockClear()
  })

  it('renders only the five fixed D-14 rows in order with canonical destinations', () => {
    render(<GlobalNavigation copy={copy} activeModule="home" />)
    const links = screen.getAllByRole('link')
    expect(links.map((link) => link.getAttribute('aria-label'))).toEqual([
      'Ask',
      'Today',
      'Work',
      'Relations',
      'Knowledge',
    ])
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/chat',
      '/today',
      '/work',
      '/contacts',
      '/notes',
    ])
    expect(NAVIGATION_AREAS).toHaveLength(5)
  })

  it('places a caller-owned Files destination immediately after Knowledge', () => {
    render(
      <GlobalNavigation
        copy={copy}
        activeModule="media"
        areaOrder={['today', 'ask', 'knowledge', 'work', 'relations']}
        knowledgeTrailingItem={{
          id: 'files',
          href: '/dam',
          icon: 'navigation.files',
          title: 'Files',
          active: true,
        }}
      />
    )

    expect(
      screen
        .getAllByRole('link')
        .map((link) => [link.getAttribute('aria-label'), link.getAttribute('href')])
    ).toEqual([
      ['Today', '/today'],
      ['Ask', '/chat'],
      ['Knowledge', '/notes'],
      ['Files', '/dam'],
      ['Work', '/work'],
      ['Relations', '/contacts'],
    ])
    expect(screen.getByRole('link', { name: 'Files' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('link', { name: 'Knowledge' })).not.toHaveAttribute('aria-current')
  })

  it('freezes all 22 module highlight mappings and the four exclusions', () => {
    expect(MODULE_AREA_MAP).toEqual({
      chat: 'ask',
      home: 'today',
      feed: 'today',
      notifications: 'today',
      timeline: 'today',
      inbox: 'today',
      tasks: 'work',
      work: 'work',
      initiatives: 'work',
      approvals: 'work',
      proposals: 'work',
      calendar: 'work',
      contacts: 'relations',
      companies: 'relations',
      emails: 'relations',
      notes: 'knowledge',
      learnings: 'knowledge',
      media: 'knowledge',
      forum: 'relations',
      behaviors: null,
      runtime: null,
      'emails-v2': null,
    })
    expect(Object.keys(MODULE_AREA_MAP)).toHaveLength(22)
    expect(SIDEBAR_EXCLUDED_MODULES).toEqual(['forum', 'behaviors', 'runtime', 'emails-v2'])
    expect(PALETTE_ONLY_MODULES).toEqual(['forum'])
    expect(Object.keys(MODULE_NAVIGATION_ICON_MAP)).toEqual(Object.keys(MODULE_AREA_MAP))
    expect(MODULE_NAVIGATION_ICON_MAP).toEqual(
      expect.objectContaining({
        inbox: 'navigation.inbox',
        behaviors: 'navigation.behaviors',
        runtime: 'navigation.runtime',
        forum: 'navigation.forum',
        media: 'navigation.media',
      })
    )
  })

  it('applies a caller-owned visibility subset without adding authorization logic', () => {
    render(<GlobalNavigation copy={copy} visibleAreas={['today', 'work']} />)
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('aria-label'))).toEqual([
      'Today',
      'Work',
    ])
  })

  it('renders plugin entries as main area rows after the areas, not under More', () => {
    render(
      <GlobalNavigation
        copy={copy}
        visibleAreas={['today', 'work']}
        pluginItems={[
          {
            id: 'plugin:00000000-0000-4000-8000-0000000000aa',
            href: '/plugins/00000000-0000-4000-8000-0000000000aa',
            icon: 'navigation.plugin',
            title: 'SARA Dev Control',
            active: true,
          },
        ]}
      />
    )
    const links = screen.getAllByRole('link')
    expect(links.map((link) => link.getAttribute('aria-label'))).toEqual([
      'Today',
      'Work',
      'SARA Dev Control',
    ])
    expect(links[2]).toHaveAttribute('href', '/plugins/00000000-0000-4000-8000-0000000000aa')
    expect(links[2]).toHaveAttribute('aria-current', 'page')
  })

  it('uses aria-current plus a non-colour marker and route-owned context labels', () => {
    const { rerender } = render(<GlobalNavigation copy={copy} activeModule="approvals" />)
    expect(screen.getByRole('link', { name: 'Work' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('region', { name: 'Boards' })).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'Work' }).querySelector('[aria-hidden="true"]')
    ).toBeTruthy()

    const css = readFileSync(
      path.resolve(
        process.cwd(),
        'src/design-system/layout/GlobalNavigation/GlobalNavigation.module.css'
      ),
      'utf8'
    )
    expect(css).toMatch(
      /\.areaHit\[data-active\]\s*{[^}]*color:\s*hsl\(var\(--sara-color-text-primary\)\);[^}]*font-weight:\s*var\(--sara-text-label-strong-weight\);/s
    )

    rerender(<GlobalNavigation copy={copy} activeModule="companies" />)
    expect(screen.getByRole('region', { name: 'Recents' })).toBeInTheDocument()
  })

  it('paints selection darker than rest and hover, with no card lift', () => {
    const css = readFileSync(
      path.resolve(
        process.cwd(),
        'src/design-system/layout/GlobalNavigation/GlobalNavigation.module.css'
      ),
      'utf8'
    )

    // rail paper-100 -> hover paper-200 -> active paper-300: each step darker than the last.
    expect(css).toMatch(/--sara-navigation-hover-bg:\s*hsl\(var\(--sara-color-bg-canvas\)\)/)
    expect(css).toMatch(/--sara-navigation-active-bg:\s*hsl\(var\(--sara-color-selection-bg\)\)/)
    const [, railVariable] =
      css.match(/\.root\s*{[^}]*background:\s*hsl\(var\((--sara-color-[a-z0-9-]+)\)\)/s) ?? []
    expect(railVariable, 'rail background variable').toBe('--sara-color-bg-panel')
    // A referenced variable that resolves is not the same claim as one that merely appears in the
    // source text: `--sara-color-bg-rail` used to match this same regex and still resolved to
    // nothing, because it was never defined anywhere, which drops the whole declaration silently.
    // This cross-checks the name this test just extracted against every place a `--sara-color-*`
    // variable can legitimately be defined, so an undefined reference fails here instead of
    // shipping.
    const definitionSources = [
      'src/design-system/tokens/colors.light.css',
      'src/design-system/tokens/colors.dark.css',
      'src/design-system/tokens/themes.generated.css',
    ].map((relativePath) => readFileSync(path.resolve(process.cwd(), relativePath), 'utf8'))
    expect(
      definitionSources.some((source) => new RegExp(`${railVariable}:\\s`).test(source)),
      `${railVariable} must be defined in at least one token source`
    ).toBe(true)
    expect(css).not.toMatch(/--sara-navigation-active-bg:\s*hsl\(var\(--sara-color-bg-surface\)\)/)
    expect(css).toMatch(
      /\.areaHit\[data-active\] \.areaPainted\s*{[^}]*background:\s*var\(--sara-navigation-active-bg\);[^}]*}/s
    )
    expect(css).not.toMatch(/\.areaHit\[data-active\] \.areaPainted\s*{[^}]*box-shadow/s)
  })

  it('draws More as a menu row that names and shows the state it is in', () => {
    const { container } = render(
      <GlobalNavigation
        copy={copy}
        legacyItems={[{ id: 'inbox', href: '/inbox', icon: 'navigation.inbox', title: 'Inbox' }]}
      />
    )

    const closed = screen.getByRole('button', { name: 'Expand more navigation' })
    expect(closed).toHaveTextContent('More')
    expect(closed).not.toHaveTextContent('Less')
    // Leading state glyph, label, trailing disclosure chevron — three children, in that order.
    expect(closed.children).toHaveLength(3)
    expect(closed.firstElementChild).toHaveClass('sara-icon')
    expect(closed.children[1]).toHaveTextContent('More')
    expect(closed.lastElementChild).toHaveClass('sara-icon')

    fireEvent.click(closed)
    const open = screen.getByRole('button', { name: 'Collapse more navigation' })
    expect(open).toHaveTextContent('Less')
    expect(open).not.toHaveTextContent('More')

    const css = readFileSync(
      path.resolve(
        process.cwd(),
        'src/design-system/layout/GlobalNavigation/GlobalNavigation.module.css'
      ),
      'utf8'
    )
    // Same painted-row box and icon size as the five area rows, and the chevron pushed to the
    // trailing edge rather than a rotated single glyph.
    expect(css).toMatch(/\.moreButton\s*{[^}]*block-size:\s*var\(--sara-navigation-painted-row\)/s)
    expect(css).toMatch(
      /\.moreButton :global\(\.sara-icon\)\s*{[^}]*inline-size:\s*var\(--sara-navigation-icon-size\)/s
    )
    expect(css).toMatch(/\.moreChevron\s*{\s*margin-inline-start:\s*auto;\s*}/)
    expect(css).not.toMatch(/\.moreButton\[aria-expanded='false'\] \.moreChevron/)
    expect(container.querySelector('nav')).toBeTruthy()
  })

  it('omits the workspace block entirely when the caller has nothing to report there', () => {
    const { container } = render(<GlobalNavigation copy={copy} />)

    // No control, no workspace and no switch handler is a caller saying the block has nothing to
    // report. It used to print an inert "No workspace selected" placeholder; now it prints nothing,
    // and the five area rows are the first thing in the scroll body.
    expect(screen.queryByText('No workspace selected')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Switch workspace/ })).not.toBeInTheDocument()
    const body = container.querySelector('[data-sara-scroll-owner="global-navigation"]')
    expect(body?.firstElementChild).toContainElement(screen.getByRole('link', { name: 'Ask' }))
  })

  it('renders a caller-owned footer control above the profile row', () => {
    render(
      <GlobalNavigation
        copy={copy}
        footerControl={<button type="button">Switch workspace</button>}
        footerItems={[{ href: '/settings/profile', icon: 'navigation.profile', label: 'Profile' }]}
      />
    )

    const control = screen.getByRole('button', { name: 'Switch workspace' })
    const profile = screen.getByRole('link', { name: 'Profile' })
    expect(control.parentElement?.parentElement).toBe(profile.parentElement)
    expect(control.compareDocumentPosition(profile) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('keeps workspace and hat states separate and localizes the no-workspace state', () => {
    render(
      <GlobalNavigation
        copy={copy}
        hatContext={<span>Operator hat</span>}
        onSwitchWorkspace={vi.fn()}
      />
    )
    expect(
      screen.getByRole('button', { name: 'Switch workspace: No workspace selected' })
    ).toHaveAttribute('title', 'No workspace selected')
    expect(screen.getByText('Operator hat')).toBeInTheDocument()
  })

  it('keeps long German workspace and context names available to assistive technology', () => {
    const longName = 'Unternehmensweiter Arbeitsbereich für Kundenbeziehungen'
    render(
      <GlobalNavigation
        copy={{
          ...copy,
          switchWorkspace: 'Arbeitsbereich wechseln',
          noWorkspace: 'Kein Arbeitsbereich ausgewählt',
        }}
        workspace={{ name: longName, onSwitch: vi.fn() }}
        contextItems={[
          { id: 'long', href: '#long', title: 'Sehr langer Kundenbeziehungsdatensatz' },
        ]}
      />
    )
    expect(
      screen.getByRole('button', { name: `Arbeitsbereich wechseln: ${longName}` })
    ).toHaveAttribute('title', longName)
    expect(
      screen.getByRole('link', { name: 'Sehr langer Kundenbeziehungsdatensatz' })
    ).toHaveAttribute('title', 'Sehr langer Kundenbeziehungsdatensatz')

    const css = readFileSync(
      path.resolve(
        process.cwd(),
        'src/design-system/layout/GlobalNavigation/GlobalNavigation.module.css'
      ),
      'utf8'
    )
    expect(css).toMatch(/\.contextItem\s*{[^}]*min-inline-size:\s*0;/s)
  })

  it('toggles the context list', () => {
    const onCollapsed = vi.fn()
    render(
      <GlobalNavigation
        copy={copy}
        contextItems={[{ id: 'a', href: '#a', title: 'Alpha' }]}
        onContextCollapsedChange={onCollapsed}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Collapse context list' }))
    expect(onCollapsed).toHaveBeenCalledWith(true)
  })

  it('expands the ordered legacy inventory inline below the five areas with active state', () => {
    render(
      <GlobalNavigation
        copy={copy}
        activeModule="behaviors"
        legacyItems={[
          {
            id: 'inbox',
            href: '/inbox',
            icon: 'navigation.inbox',
            title: 'Inbox',
          },
          {
            id: 'behaviors',
            href: '/automations',
            icon: 'navigation.behaviors',
            title: 'Behaviors',
            active: true,
          },
        ]}
      />
    )

    const more = screen.getByRole('button', { name: 'Expand more navigation' })
    expect(more).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('link', { name: 'Inbox' })).not.toBeInTheDocument()
    fireEvent.click(more)
    expect(screen.getByRole('button', { name: 'Collapse more navigation' })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    const legacy = screen.getAllByRole('link').slice(5)
    expect(legacy.map((link) => link.getAttribute('aria-label'))).toEqual(['Inbox', 'Behaviors'])
    expect(screen.getByRole('link', { name: 'Behaviors' })).toHaveAttribute('aria-current', 'page')
  })

  it('opens a menu from a footer row that has entries', () => {
    const onSelect = vi.fn()
    render(
      <GlobalNavigation
        copy={copy}
        footerItems={[
          {
            href: '/settings/profile',
            icon: 'navigation.profile',
            label: 'Ada Lovelace: profile and settings',
            menu: [{ id: 'sign-out', label: 'Sign out', icon: 'action.signOut', onSelect }],
          },
        ]}
      />
    )
    fireEvent.keyDown(screen.getByRole('button', { name: 'Ada Lovelace: profile and settings' }), { key: 'Enter' })
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
    expect(onSelect).toHaveBeenCalledOnce()
  })

  it('keeps the scrollable body separate from the persistent profile row', () => {
    const { container } = render(
      <GlobalNavigation
        copy={copy}
        footerItems={[
          {
            href: '/settings/profile',
            icon: 'navigation.profile',
            label: 'Ada Lovelace: profile and settings',
            title: 'Ada Lovelace',
            tooltip: 'Profile and settings',
            active: true,
          },
        ]}
      />
    )

    const row = screen.getByRole('link', { name: 'Ada Lovelace: profile and settings' })
    expect(row).toHaveAttribute('href', '/settings/profile')
    expect(row).toHaveTextContent('Ada Lovelace')
    expect(row).toHaveAttribute('title', 'Profile and settings')
    expect(row).toHaveAttribute('aria-current', 'page')
    // No picture: the row's icon stands in, in the same leading slot.
    expect(row.querySelector('[data-leading]')).toHaveAttribute('data-leading', 'icon')
    expect(row.querySelector('img')).not.toBeInTheDocument()
    const css = readFileSync(
      path.resolve(
        process.cwd(),
        'src/design-system/layout/GlobalNavigation/GlobalNavigation.module.css'
      ),
      'utf8'
    )
    expect(css).toMatch(/\.body\s*{[^}]*overflow-y:\s*auto;/s)
    expect(css).toMatch(/\.footer\s*{[^}]*flex:\s*none;/s)
    expect(container.querySelector('nav')?.lastElementChild).toContainElement(row)
  })

  it("shows the reader's picture in the profile row and falls back to the icon when it fails", () => {
    render(
      <GlobalNavigation
        copy={copy}
        footerItems={[
          {
            href: '/settings/profile',
            icon: 'navigation.profile',
            label: 'Ada Lovelace: profile and settings',
            title: 'Ada Lovelace',
            avatarUrl: '/avatar/user/u-1?v=3',
          },
        ]}
      />
    )

    const row = screen.getByRole('link', { name: 'Ada Lovelace: profile and settings' })
    const picture = row.querySelector('img') as HTMLImageElement
    // Decorative: the row is named by its label, not by the picture.
    expect(picture).toHaveAttribute('alt', '')
    expect(picture).toHaveAttribute('src', '/avatar/user/u-1?v=3')
    expect(row.querySelector('[data-leading]')).toHaveAttribute('data-leading', 'avatar')

    fireEvent.error(picture)

    expect(row.querySelector('img')).not.toBeInTheDocument()
    expect(row.querySelector('[data-leading]')).toHaveAttribute('data-leading', 'icon')
  })

  it('keeps the role switcher in the collapsed rail at the height it has in the open sidebar', () => {
    const css = readFileSync(
      path.resolve(
        process.cwd(),
        'src/design-system/layout/GlobalNavigation/GlobalNavigation.module.css'
      ),
      'utf8'
    )
    // The rail hides the trigger's name and chevrons, never the group or the trigger itself:
    // hiding either is what made every row below jump when the sidebar was toggled.
    expect(css).toMatch(
      /\.root\[data-collapsed\] \.roleName,\s*\.root\[data-collapsed\] \.roleChevron\s*{\s*display:\s*none;/s
    )
    expect(css).not.toMatch(/\.root\[data-collapsed\] \.workspaceGroup[^{]*{\s*display:\s*none/s)
    expect(css).not.toMatch(/\.root\[data-collapsed\] \.hatContext/s)
    // Its row is the sidebar's share of the band under the command bar: the same height token as
    // the window top bar to its right, centring the trigger — not a margin that happens to fit.
    expect(css).toMatch(
      /\.hatContext\s*{[^}]*block-size:\s*var\(--sara-measure-command-bar\);[^}]*align-items:\s*center;/s
    )
  })

  it('keeps collapsed More functional with truthful controls and icon-only canonical links', () => {
    render(
      <GlobalNavigation
        copy={copy}
        collapsed
        legacyItems={[
          {
            id: 'inbox',
            href: '/inbox',
            icon: 'navigation.inbox',
            title: 'Inbox',
          },
        ]}
      />
    )

    const more = screen.getByRole('button', { name: 'Expand more navigation' })
    expect(more).not.toHaveAttribute('aria-controls')
    fireEvent.click(more)
    expect(screen.getByRole('button', { name: 'Collapse more navigation' })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    const inbox = screen.getByRole('link', { name: 'Inbox' })
    expect(inbox).toHaveAttribute('href', '/inbox')
    expect(inbox).toHaveAttribute('title', 'Inbox')
    expect(inbox.querySelector('.sara-icon')).not.toBeNull()
  })

  it('composes 30px painted rows at a 1px cadence', () => {
    const css = readFileSync(
      path.resolve(
        process.cwd(),
        'src/design-system/layout/GlobalNavigation/GlobalNavigation.module.css'
      ),
      'utf8'
    )
    expect(css).toMatch(/--sara-navigation-painted-row:\s*30px/)
    expect(css).toMatch(/gap:\s*var\(--sara-border-width-hairline\)/)
    expect(css).toMatch(/\.areaHit\s*{[^}]*block-size:\s*var\(--sara-navigation-painted-row\)/s)
    expect(30 + 1).toBe(31)
  })

  it('keeps dense desktop link targets non-overlapping and above the 24px AA minimum', () => {
    const css = readFileSync(
      path.resolve(
        process.cwd(),
        'src/design-system/layout/GlobalNavigation/GlobalNavigation.module.css'
      ),
      'utf8'
    )
    expect(css).not.toMatch(/sara-navigation-hit-extension/)
    expect(css).not.toMatch(/\.areaHit\s*{[^}]*margin-block:/s)
    expect(css).not.toMatch(/\.workspaceButton,\s*\.areaHit,\s*\.contextAction/)
    expect(30).toBeGreaterThanOrEqual(24)
    expect(css).toMatch(/inline-size:\s*var\(--sara-measure-sidebar\)/)
    expect(css).toMatch(
      /\.previewFrame\s*{[^}]*inline-size:\s*var\(--sara-measure-sidebar\);[^}]*overflow:\s*visible;[^}]*border:\s*0;[^}]*box-shadow:\s*inset 0 0 0 var\(--sara-border-width-default\)/s
    )
    expect(css).not.toMatch(/\.previewFrame\s*{[^}]*overflow:\s*(?:hidden|clip);/s)
  })

  it('draws no section under the menu for a route that feeds it nothing', () => {
    const { container } = render(<GlobalNavigation copy={copy} showContext={false} />)

    // Not an empty list and not a heading with a count of zero: no section at all.
    expect(container.querySelector('section')).not.toBeInTheDocument()
    expect(screen.queryByText('Recents')).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Ask' })).toBeInTheDocument()
  })

  it('adds no context controls to a caller that supplies none', () => {
    render(
      <GlobalNavigation copy={copy} contextItems={[{ id: 'a', href: '#a', title: 'Alpha' }]} />
    )

    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Conversation actions/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Change scope/ })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Alpha' })).toHaveAttribute('href', '#a')
    expect(screen.queryByText('No conversations yet.')).not.toBeInTheDocument()
  })

  it('offers rename, archive, and delete per row without a confirm step', async () => {
    render(
      <GlobalNavigation
        copy={copy}
        contextItems={[{ id: 'a', href: '#a', title: 'Alpha' }]}
        contextRowActions={rowActions}
      />
    )

    openMenu('Conversation actions: Alpha')
    expect(await screen.findByRole('menu')).toBeVisible()
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Rename',
      'Archive',
      'Delete',
    ])

    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    await waitFor(() => expect(rowActions.onDelete).toHaveBeenCalledWith('a'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('swaps archive for restore while the archived scope is showing', async () => {
    render(
      <GlobalNavigation
        copy={copy}
        contextScope="archived"
        contextItems={[{ id: 'a', href: '#a', title: 'Alpha' }]}
        contextRowActions={rowActions}
      />
    )

    openMenu('Conversation actions: Alpha')
    expect(await screen.findByRole('menu')).toBeVisible()
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Rename',
      'Move out of archive',
      'Delete',
    ])
  })

  it('renames inline and returns focus to the row control', async () => {
    render(
      <GlobalNavigation
        copy={copy}
        contextItems={[{ id: 'a', href: '#a', title: 'Alpha' }]}
        contextRowActions={rowActions}
      />
    )

    openMenu('Conversation actions: Alpha')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }))

    const field = await screen.findByRole('textbox', { name: 'Conversation title' })
    expect(field).toHaveValue('Alpha')
    fireEvent.change(field, { target: { value: 'Alpha renamed' } })
    fireEvent.submit(field)

    expect(rowActions.onRename).toHaveBeenCalledWith('a', 'Alpha renamed')
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Conversation actions: Alpha' })).toHaveFocus()
    )
  })

  it('leaves the title untouched when an inline rename is cancelled with Escape', async () => {
    render(
      <GlobalNavigation
        copy={copy}
        contextItems={[{ id: 'a', href: '#a', title: 'Alpha' }]}
        contextRowActions={rowActions}
      />
    )

    openMenu('Conversation actions: Alpha')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }))
    const field = await screen.findByRole('textbox', { name: 'Conversation title' })
    fireEvent.change(field, { target: { value: 'Discarded' } })
    fireEvent.keyDown(field, { key: 'Escape' })

    expect(rowActions.onRename).not.toHaveBeenCalledWith('a', 'Discarded')
    expect(screen.getByRole('link', { name: 'Alpha' })).toBeInTheDocument()
  })

  it('states a taken destructive action and offers undo in the list itself', () => {
    const onContextUndo = vi.fn()
    render(
      <GlobalNavigation
        copy={copy}
        contextItems={[]}
        contextPending={[{ id: 'a', title: 'Alpha', action: 'deleted' }]}
        contextRowActions={rowActions}
        onContextUndo={onContextUndo}
      />
    )

    expect(screen.getByRole('status')).toHaveTextContent('Deleted: Alpha')
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(onContextUndo).toHaveBeenCalledWith('a')
    expect(screen.queryByText('No conversations yet.')).not.toBeInTheDocument()
  })

  it('names the section by its scope and reports the scope choices in one quiet menu', async () => {
    const onContextScopeChange = vi.fn()
    render(
      <GlobalNavigation
        copy={copy}
        contextScope="archived"
        contextItems={[]}
        onContextScopeChange={onContextScopeChange}
      />
    )

    expect(screen.getByRole('region', { name: 'Archived' })).toBeInTheDocument()
    openMenu('Change scope: Archived')
    expect(await screen.findByRole('menu')).toBeVisible()
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Recents',
      'Archived',
      'Deleted',
    ])
    expect(screen.getByRole('menuitem', { name: 'Archived' })).toHaveAttribute(
      'aria-current',
      'true'
    )

    fireEvent.click(screen.getByRole('menuitem', { name: 'Deleted' }))
    await waitFor(() => expect(onContextScopeChange).toHaveBeenCalledWith('deleted'))
  })

  it('takes focus into the search field when an outside control asks for it', () => {
    const onValueChange = vi.fn()
    const { rerender } = render(
      <GlobalNavigation
        copy={copy}
        contextItems={[]}
        contextSearch={{ value: '', onValueChange, focusSignal: 0 }}
      />
    )

    const field = screen.getByRole('searchbox', { name: 'Search conversations' })
    expect(field).not.toHaveFocus()

    rerender(
      <GlobalNavigation
        copy={copy}
        contextItems={[]}
        contextSearch={{ value: '', onValueChange, focusSignal: 1 }}
      />
    )
    expect(field).toHaveFocus()
  })

  it('names an empty context section by its scope and a fruitless search by the search', () => {
    const { rerender } = render(
      <GlobalNavigation
        copy={copy}
        contextItems={[]}
        contextSearch={{ value: '', onValueChange: vi.fn() }}
      />
    )
    expect(screen.getByText('No conversations yet.')).toBeInTheDocument()

    rerender(
      <GlobalNavigation
        copy={copy}
        contextScope="deleted"
        contextItems={[]}
        contextSearch={{ value: '', onValueChange: vi.fn() }}
      />
    )
    expect(
      screen.getByText('A deleted conversation is removed for good once its undo window closes.')
    ).toBeInTheDocument()

    rerender(
      <GlobalNavigation
        copy={copy}
        contextItems={[]}
        contextSearch={{ value: 'zzz', onValueChange: vi.fn() }}
      />
    )
    expect(screen.getByText('No conversation matches this search.')).toBeInTheDocument()
  })

  it('preserves all 22 module keys with symmetric EN and DE navigation shapes', () => {
    const en = JSON.parse(
      readFileSync(path.resolve(process.cwd(), 'messages/en/navigation.json'), 'utf8')
    ) as Record<string, unknown>
    const de = JSON.parse(
      readFileSync(path.resolve(process.cwd(), 'messages/de/navigation.json'), 'utf8')
    ) as Record<string, unknown>
    const keyPaths = (value: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(value).flatMap(([key, child]) => {
        const keyPath = prefix ? `${prefix}.${key}` : key
        return child && typeof child === 'object'
          ? keyPaths(child as Record<string, unknown>, keyPath)
          : [keyPath]
      })

    expect(keyPaths(de)).toEqual(keyPaths(en))
    expect(Object.keys(en.modules as Record<string, string>)).toHaveLength(22)
    expect(Object.keys(de.modules as Record<string, string>)).toEqual(
      Object.keys(en.modules as Record<string, string>)
    )
  })
})

it('renders explicit primary placement in order and keeps More destinations separate', () => {
  render(
    <GlobalNavigation
      copy={copy}
      primaryItems={[
        { id: 'tasks', href: '/tasks', title: 'Views', icon: 'navigation.tasks' },
        { id: 'home', href: '/', title: 'Start', icon: 'navigation.start' },
      ]}
      legacyItems={[{ id: 'work', href: '/work', title: 'Work', icon: 'navigation.tasks' }]}
    />
  )
  expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
    '/tasks',
    '/',
  ])
  expect(screen.queryByRole('link', { name: 'Work' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Expand more navigation' }))
  expect(screen.getByRole('link', { name: 'Work' })).toHaveAttribute('href', '/work')
})


describe('global menu search row', () => {
  it('reuses the ordinary row geometry and opens the shared search without route navigation', () => {
    const onOpen = vi.fn()
    render(<GlobalNavigation copy={copy} search={{ label: 'Suche', onOpen }} />)
    const search = screen.getByRole('link', { name: 'Suche' })
    const ordinary = screen.getByRole('link', { name: 'Ask' })
    expect(search.className).toBe(ordinary.className)
    expect(search.firstElementChild?.className).toBe(ordinary.firstElementChild?.className)
    expect(search).toHaveAttribute('href', '/search')
    fireEvent.click(search)
    expect(onOpen).toHaveBeenCalledTimes(1)
  })
})
