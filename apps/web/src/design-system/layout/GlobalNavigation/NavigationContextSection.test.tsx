import { readFileSync } from 'node:fs'
import path from 'node:path'

import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import type { GlobalNavigationContextCopy } from './NavigationContextSection'
import { NavigationContextSection } from './NavigationContextSection'
import styles from './GlobalNavigation.module.css'

const copy: GlobalNavigationContextCopy = {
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
}

describe('NavigationContextSection', () => {
  it('contains the iOS Chrome foreign-attribute hydration exception to the search input', () => {
    render(
      <NavigationContextSection
        copy={copy}
        sectionLabel="Recents"
        search={{ value: '', onValueChange: () => undefined }}
      />
    )

    expect(screen.getByRole('searchbox', { name: 'Search conversations' })).toBeInTheDocument()
    const source = readFileSync(
      path.resolve(
        process.cwd(),
        'src/design-system/layout/GlobalNavigation/NavigationContextSection.tsx'
      ),
      'utf8'
    )
    expect(source).toContain('iOS Chrome injects the non-product `__gcruniqueid` attribute')
    expect(source).toMatch(/type="search"[\s\S]*?suppressHydrationWarning[\s\S]*?className=/)
  })

  it('renders its own top gap by default, without the flush modifier class', () => {
    render(<NavigationContextSection copy={copy} sectionLabel="Recents" />)

    const header = screen.getByText('Recents').closest('header')
    expect(header).toHaveClass(styles.contextHeader)
    expect(header).not.toHaveClass(styles.contextHeaderFlush)
  })

  it('drops its own top padding when a wrapper (the mobile drawer) already pads every edge', () => {
    render(<NavigationContextSection copy={copy} sectionLabel="Recents" flushTop />)

    const header = screen.getByText('Recents').closest('header')
    expect(header).toHaveClass(styles.contextHeader)
    expect(header).toHaveClass(styles.contextHeaderFlush)
  })

  it('names each dated bucket once for a screen reader and keeps the painted heading out of the tree', () => {
    render(
      <NavigationContextSection
        copy={copy}
        sectionLabel="Recents"
        groups={[
          { key: 'today', label: 'Today', items: [{ id: 'a', href: '/chat?a', title: 'Alpha' }] },
          {
            key: 'earlier',
            label: 'Earlier',
            items: [{ id: 'b', href: '/chat?b', title: 'Beta' }],
          },
        ]}
      />
    )

    const buckets = screen.getAllByRole('group')
    expect(buckets.map((bucket) => bucket.getAttribute('aria-label'))).toEqual(['Today', 'Earlier'])
    // The wrapper already carries the heading as its accessible name, so the painted one is
    // decorative: announcing it a second time would repeat every bucket to a screen reader.
    for (const label of ['Today', 'Earlier']) {
      expect(screen.getByText(label).closest(`.${styles.contextGroupHeader}`)).toHaveAttribute(
        'aria-hidden',
        'true'
      )
    }
    // A grouped view is a partition, not a filter: both rows are still reachable.
    expect(screen.getByRole('link', { name: 'Alpha' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Beta' })).toBeInTheDocument()
  })

  it('renders no group markup at all for a caller that passes no groups, so a non-chat shell is unchanged', () => {
    const { container } = render(
      <NavigationContextSection
        copy={copy}
        sectionLabel="Recents"
        items={[{ id: 'a', href: '/chat?a', title: 'Alpha' }]}
      />
    )

    expect(container.querySelector(`.${styles.contextGroup}`)).toBeNull()
    expect(container.querySelector(`.${styles.contextGroupHeader}`)).toBeNull()
    expect(screen.queryAllByRole('group')).toEqual([])
    expect(screen.getByRole('link', { name: 'Alpha' })).toBeInTheDocument()
  })

  it('treats an explicit null groups the same as none', () => {
    const { container } = render(
      <NavigationContextSection
        copy={copy}
        sectionLabel="Recents"
        items={[{ id: 'a', href: '/chat?a', title: 'Alpha' }]}
        groups={null}
      />
    )

    expect(container.querySelector(`.${styles.contextGroup}`)).toBeNull()
    expect(screen.getByRole('link', { name: 'Alpha' })).toBeInTheDocument()
  })
})
