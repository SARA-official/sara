import { fireEvent, render, screen } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { expectNoAxeViolations } from '../../../../test/a11y/axe'
import { expectAccessibleName, expectVisibleFocus } from '../../../../test/a11y/helpers'
import { ScrollArea } from './ScrollArea'
import styles from './ScrollArea.module.css'

const source = 'src/design-system/primitives/ScrollArea/ScrollArea.module.css'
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

describe('ScrollArea accessibility', () => {
  it('names a focusable region and exposes visible token focus', async () => {
    const { container } = render(
      <ScrollArea
        orientation="both"
        type="always"
        viewportProps={{ role: 'region', 'aria-label': 'Scrollable records' }}
      >
        <div>Scrollable content</div>
      </ScrollArea>
    )
    const viewport = screen.getByRole('region', { name: 'Scrollable records' })

    expectAccessibleName(viewport)
    expect(viewport).toHaveAttribute('tabindex', '0')
    expectVisibleFocus(viewport, {
      widthToken: '--sara-border-width-focus',
      colorToken: '--sara-color-border-focus',
      source: {
        file: source,
        selector: '.viewport:focus-visible',
        appliedClass: styles.viewport,
      },
    })
    await expectNoAxeViolations(container)
  })

  it('leaves native scrolling and Tab escape uncancelled', () => {
    render(
      <ScrollArea viewportProps={{ role: 'region', 'aria-label': 'Scrollable records' }}>
        <div>Scrollable content</div>
      </ScrollArea>
    )
    const viewport = screen.getByRole('region', { name: 'Scrollable records' })

    viewport.focus()
    expect(fireEvent.keyDown(viewport, { key: 'ArrowDown' })).toBe(true)
    expect(fireEvent.keyDown(viewport, { key: 'Home' })).toBe(true)
    expect(fireEvent.keyDown(viewport, { key: 'End' })).toBe(true)
    expect(fireEvent.keyDown(viewport, { key: 'Tab' })).toBe(true)
    expect(fireEvent.wheel(viewport, { deltaY: 40 })).toBe(true)
  })
})
