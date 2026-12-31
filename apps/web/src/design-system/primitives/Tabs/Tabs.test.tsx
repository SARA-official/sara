import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { Tabs, TabsContent, TabsList, TabsTrigger } from './Tabs'
import styles from './Tabs.module.css'
import { TabsPreview } from './Tabs.preview'

const tabsCss = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/primitives/Tabs/Tabs.module.css'),
  'utf8'
)

function Example({ onValueChange }: { onValueChange?: (value: string) => void }) {
  return (
    <Tabs defaultValue="overview" onValueChange={onValueChange}>
      <TabsList aria-label="Record sections">
        <TabsTrigger value="overview">Overview</TabsTrigger>
        <TabsTrigger value="activity">Activity</TabsTrigger>
        <TabsTrigger value="details">Details</TabsTrigger>
      </TabsList>
      <TabsContent value="overview">Overview panel</TabsContent>
      <TabsContent value="activity">Activity panel</TabsContent>
      <TabsContent value="details">Details panel</TabsContent>
    </Tabs>
  )
}

describe('Tabs', () => {
  it('wires selected tabs to their panels', () => {
    render(<Example />)
    const selected = screen.getByRole('tab', { name: 'Overview' })
    expect(selected).toHaveAttribute('aria-selected', 'true')
    expect(selected).toHaveAttribute('aria-controls', screen.getByRole('tabpanel').id)
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Overview panel')
  })

  it('uses Radix arrows, Home, and End keyboard navigation', async () => {
    const user = userEvent.setup()
    render(<Example />)
    const overview = screen.getByRole('tab', { name: 'Overview' })
    await user.click(overview)
    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('tab', { name: 'Activity' })).toHaveFocus()
    await user.keyboard('{End}')
    expect(screen.getByRole('tab', { name: 'Details' })).toHaveFocus()
    await user.keyboard('{Home}')
    expect(overview).toHaveFocus()
  })

  it('scrolls the tab row to the selected tab and never the page', async () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    })
    const user = userEvent.setup()
    render(<Example />)
    const list = screen.getByRole('tablist')
    const details = screen.getByRole('tab', { name: 'Details' })
    Object.defineProperty(list, 'clientWidth', { configurable: true, value: 100 })
    Object.defineProperty(list, 'scrollWidth', { configurable: true, value: 300 })
    list.getBoundingClientRect = () => ({ left: 0, right: 100 }) as DOMRect
    details.getBoundingClientRect = () => ({ left: 150, right: 230 }) as DOMRect

    expect(document.body).toHaveFocus()
    await user.click(details)

    expect(list.scrollLeft).toBeGreaterThanOrEqual(130)
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it.each(
    (['line', 'enclosed'] as const).flatMap((variant) =>
      (['xs', 'sm', 'md', 'lg'] as const).map((size) => ({ size, variant }))
    )
  )('renders the $variant variant at $size size', ({ size, variant }) => {
    render(
      <Tabs variant={variant} size={size} defaultValue="first">
        <TabsList>
          <TabsTrigger value="first">First</TabsTrigger>
        </TabsList>
        <TabsContent value="first">First panel</TabsContent>
      </Tabs>
    )
    expect(screen.getByRole('tab')).toHaveClass(
      variant === 'line' ? styles.variantLine : styles.variantEnclosed,
      styles[`size${size[0].toUpperCase()}${size.slice(1)}` as keyof typeof styles]
    )
  })

  it('forwards refs, data-testid, and consumer classes', () => {
    const rootRef = createRef<HTMLDivElement>()
    const listRef = createRef<HTMLDivElement>()
    const triggerRef = createRef<HTMLButtonElement>()
    const contentRef = createRef<HTMLDivElement>()
    render(
      <Tabs ref={rootRef} defaultValue="first" className="root-consumer" data-testid="root">
        <TabsList ref={listRef} className="list-consumer" data-testid="list">
          <TabsTrigger
            ref={triggerRef}
            value="first"
            className="trigger-consumer"
            data-testid="trigger"
          >
            First
          </TabsTrigger>
        </TabsList>
        <TabsContent
          ref={contentRef}
          value="first"
          className="content-consumer"
          data-testid="content"
        >
          First panel
        </TabsContent>
      </Tabs>
    )

    expect(rootRef.current).toBe(screen.getByTestId('root'))
    expect(rootRef.current?.className.split(' ').at(-1)).toBe('root-consumer')
    expect(listRef.current?.className.split(' ').at(-1)).toBe('list-consumer')
    expect(triggerRef.current?.className.split(' ').at(-1)).toBe('trigger-consumer')
    expect(contentRef.current?.className.split(' ').at(-1)).toBe('content-consumer')
  })

  it('previews long German labels without fixed tab widths', () => {
    render(
      <TabsPreview
        disabledLabel="Nicht verfügbar"
        items={[
          { value: 'overview', label: 'Übersicht', content: 'Overview' },
          {
            value: 'communications',
            label: 'Kommunikationsverlauf und Zuständigkeiten',
            content: 'Communications',
          },
        ]}
      />
    )
    expect(screen.getAllByText('Kommunikationsverlauf und Zuständigkeiten')).toHaveLength(8)
    expect(tabsCss).toMatch(/\.list\s*\{[^}]*max-inline-size:\s*100%[^}]*overflow-x:\s*auto/s)
    const triggerBlock = tabsCss.match(/\.trigger\s*\{([^}]*)\}/)?.[1]
    expect(triggerBlock).toBeDefined()
    expect(triggerBlock).not.toMatch(/^\s*(?:inline-size|width):/m)
  })
})
