import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ScrollArea } from './ScrollArea'
import { ScrollAreaPreview } from './ScrollArea.preview'

const OriginalResizeObserver = globalThis.ResizeObserver

class TestResizeObserver implements ResizeObserver {
  disconnect() {}
  observe() {}
  unobserve() {}
}

beforeAll(() => {
  globalThis.ResizeObserver = TestResizeObserver
})

afterAll(() => {
  globalThis.ResizeObserver = OriginalResizeObserver
})

describe('ScrollArea', () => {
  it.each([
    ['vertical', 1],
    ['horizontal', 1],
    ['both', 2],
  ] as const)('renders %s scrollbar orientation', (orientation, count) => {
    const { container } = render(
      <ScrollArea orientation={orientation} type="always">
        <div>Scrollable content</div>
      </ScrollArea>
    )

    const root = container.firstElementChild
    const scrollbars = [...container.querySelectorAll('[data-orientation]')].filter(
      (element) => element !== root
    )
    expect(scrollbars).toHaveLength(count)
    expect(root).toHaveAttribute('data-orientation', orientation)
  })

  it('forwards root and viewport refs, props, and consumer classes last', () => {
    const rootRef = createRef<HTMLDivElement>()
    const viewportRef = createRef<HTMLDivElement>()
    render(
      <ScrollArea
        ref={rootRef}
        viewportRef={viewportRef}
        className="root-consumer"
        viewportClassName="viewport-consumer"
        scrollbarClassName="scrollbar-consumer"
        type="always"
        data-testid="root"
        viewportProps={{ id: 'viewport', role: 'region', 'aria-label': 'Records' }}
      >
        <div>Scrollable content</div>
      </ScrollArea>
    )

    expect(rootRef.current).toBe(screen.getByTestId('root'))
    expect(rootRef.current?.className.split(' ').at(-1)).toBe('root-consumer')
    expect(viewportRef.current).toBe(screen.getByRole('region', { name: 'Records' }))
    expect(viewportRef.current?.className.split(' ').at(-1)).toBe('viewport-consumer')
    expect(document.querySelector('.scrollbar-consumer')?.className.split(' ').at(-1)).toBe(
      'scrollbar-consumer'
    )
  })

  it('does not cancel native wheel, touch, keyboard, or focus escape events', () => {
    render(
      <>
        <ScrollArea viewportProps={{ role: 'region', 'aria-label': 'Scrollable content viewport' }}>
          <div>Scrollable content</div>
        </ScrollArea>
        <button type="button">After area</button>
      </>
    )
    const viewport = screen.getByRole('region', { name: 'Scrollable content viewport' })

    viewport.focus()
    expect(viewport).toHaveFocus()
    expect(fireEvent.wheel(viewport, { deltaY: 40 })).toBe(true)
    expect(fireEvent.touchMove(viewport)).toBe(true)
    expect(fireEvent.keyDown(viewport, { key: 'ArrowDown' })).toBe(true)
    expect(fireEvent.keyDown(viewport, { key: 'PageDown' })).toBe(true)
    expect(fireEvent.keyDown(viewport, { key: 'Tab' })).toBe(true)
  })

  it('coexists with the legacy scrollbar adapter through non-overlapping selectors', () => {
    const primitiveCss = readFileSync(
      path.resolve(process.cwd(), 'src/design-system/primitives/ScrollArea/ScrollArea.module.css'),
      'utf8'
    )
    const adapterCss = readFileSync(
      path.resolve(process.cwd(), 'src/design-system/adapters/scrollbars/index.css'),
      'utf8'
    )

    expect(adapterCss).toMatch(/\.custom-scrollbar::?-webkit-scrollbar/)
    expect(adapterCss).toMatch(/\.no-scrollbar/)
    expect(primitiveCss).not.toMatch(/\.custom-scrollbar|\.no-scrollbar/)
    expect(adapterCss).not.toMatch(/\.viewport|\.scrollbar|data-radix-scroll-area/)
  })

  it('renders copy-complete vertical, horizontal, and two-axis previews', () => {
    render(
      <ScrollAreaPreview
        verticalLabel="Vertical examples"
        horizontalLabel="Horizontal examples"
        bothLabel="Two-axis examples"
        items={['First record', 'Second record']}
      />
    )

    expect(screen.getByRole('region', { name: 'Vertical examples' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Horizontal examples' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Two-axis examples' })).toBeInTheDocument()
  })
})
