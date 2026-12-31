import React from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../PhoneFooter/PhoneFooter', () => ({
  PhoneFooter: ({ children, renderPill }: { children: React.ReactNode; renderPill?: (cells: React.ReactNode) => React.ReactNode }) => (
    <div>{renderPill ? renderPill(<div>deck</div>) : null}{children}</div>
  ),
}))
vi.mock('../MobileDrawer', () => ({
  DrawerHeader: () => null,
  MobileDrawer: ({ open, title, children }: { open: boolean; title: string; children: React.ReactNode }) =>
    open ? <div role="dialog" aria-label={title}>{children}</div> : null,
}))
vi.mock('../../layout/GlobalNavigation/NavigationLink', () => ({
  NavigationLink: ({ children, href, onClick, className }: {
    children: React.ReactNode
    href: string
    onClick?: () => void
    className?: string
  }) => <a href={href} onClick={onClick} className={className}>{children}</a>,
}))
vi.mock('../../icons/SaraIcon', () => ({ SaraIcon: () => null }))
vi.mock('../../primitives/Button', () => ({
  Button: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>{children}</button>
  ),
}))
vi.mock('../../primitives/SegmentedControl', () => ({ SegmentedControl: () => null }))

import { LiquidFooter } from './LiquidFooter'

const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')
const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect
const originalInnerHeight = window.innerHeight

const items = Array.from({ length: 9 }, (_, index) => ({
  id: `item:${index}`,
  icon: 'navigation.chat' as const,
  title: `History entry ${index}`,
  meta: 'Chat',
  when: '25. Dez.',
  href: `/chat/${index}`,
}))

const labels = {
  openHistory: 'open',
  close: 'close',
  deckHere: 'here',
  deckEverywhere: 'everywhere',
  historyCard: 'history',
  historyTitle: 'Where I was',
  all: 'all',
  here: 'here',
  more: (remaining: number) => `${remaining} more`,
  failed: 'failed',
  retry: 'retry',
  empty: 'empty',
  resize: 'resize',
  points: { compact: 'compact', half: 'half', full: 'full' },
}

function history(overrides: Partial<React.ComponentProps<typeof LiquidFooter>['history']> = {}) {
  return {
    items,
    loading: false,
    error: false,
    remaining: 0,
    scope: 'all' as const,
    hasHere: false,
    onScopeChange: vi.fn(),
    onMore: vi.fn(),
    onRetry: vi.fn(),
    ...overrides,
  }
}

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', () => 0)
  vi.stubGlobal('cancelAnimationFrame', () => {})
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 })
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get() {
      return this.hasAttribute('data-lf-history-row') ? 52 : 0
    },
  })
  HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    return { top: 800 } as DOMRect
  }
})

afterEach(() => {
  vi.unstubAllGlobals()
  if (originalOffsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight)
  else delete (HTMLElement.prototype as { offsetHeight?: number }).offsetHeight
  HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight })
})

function renderFooter(value = history()) {
  return render(
    <LiquidFooter
      footer={{ onOpenChange: vi.fn() } as never}
      children={<div>content</div>}
      everywhere={() => <div>everywhere</div>}
      history={value}
      onHistoryOpen={vi.fn()}
      resetKey="/today"
      labels={labels}
    />
  )
}

// At most five entries while the keyboard is closed (decided 2026-12-30).
describe('LiquidFooter history bounds', () => {
  it('toggles the only card directly and closes it with Escape', () => {
    renderFooter()
    const card = screen.getByRole('region', { name: 'history' })
    expect(card.hasAttribute('inert')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'open' }))
    expect(card.hasAttribute('inert')).toBe(false)
    fireEvent.keyDown(screen.getByRole('button', { name: 'close' }), { key: 'Escape' })
    expect(card.hasAttribute('inert')).toBe(true)
  })

  it('shows only whole rows that fit and keeps the rest reachable through the sheet', async () => {
    renderFooter()

    await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(5))
    fireEvent.click(screen.getByRole('button', { name: '4 more' }))
    const dialog = screen.getByRole('dialog', { name: 'Where I was' })
    expect(within(dialog).getAllByRole('link')).toHaveLength(9)
  })

  it('offers the next server page when history is not complete yet', async () => {
    renderFooter(history({ remaining: 12 }))

    await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(5))
    expect(screen.getByRole('button', { name: '16 more' })).toBeTruthy()
  })
})
