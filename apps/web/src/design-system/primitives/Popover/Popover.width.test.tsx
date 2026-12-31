import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { Popover, PopoverContent, PopoverTrigger, type PopoverWidth } from './Popover'

const css = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/primitives/Popover/Popover.css'),
  'utf8'
)
const measures = readFileSync(path.resolve(process.cwd(), 'src/design-system/tokens/measures.css'), 'utf8')

// Boards v7 popover widths (2026-12-03): prototype px per step.
const STEPS: ReadonlyArray<readonly [Exclude<PopoverWidth, 'peek'>, number]> = [
  ['2xs', 220],
  ['xs', 240],
  ['sm', 250],
  ['md', 270],
  ['lg', 290],
  ['xl', 320],
  ['2xl', 400],
]

function open(props: React.ComponentProps<typeof PopoverContent>) {
  render(
    <Popover open>
      <PopoverTrigger>Open</PopoverTrigger>
      <PopoverContent aria-label="Panel" {...props}>
        Body
      </PopoverContent>
    </Popover>
  )
  return screen.getByRole('dialog', { name: 'Panel' })
}

describe('Popover width and inset options', () => {
  it('keeps the default peek width and padding when no option is set', () => {
    const panel = open({})
    expect(panel).not.toHaveAttribute('data-width')
    expect(panel).not.toHaveAttribute('data-inset')
    expect(css).toMatch(/\.sara-popover__content \{[^}]*var\(--sara-measure-peek\)/)
  })

  it.each(STEPS)('maps width="%s" to the %ipx measure, capped at the viewport', (step, px) => {
    const panel = open({ width: step })
    expect(panel).toHaveAttribute('data-width', step)
    expect(measures).toContain(`--sara-measure-popover-${step}: ${px}px;`)
    expect(css).toContain(
      `.sara-popover__content[data-width='${step}'] {\n  inline-size: min(calc(100vw - (2 * var(--sara-space-4))), var(--sara-measure-popover-${step}));`
    )
  })

  it('uses the 6px inset for inset="compact" and flush still wins', () => {
    expect(open({ inset: 'compact' })).toHaveAttribute('data-inset', 'compact')
    expect(measures).toContain('--sara-measure-overlay-inset-compact: 6px;')
    const compactAt = css.indexOf("[data-inset='compact']")
    const flushAt = css.indexOf('.sara-popover__content[data-flush]')
    expect(compactAt).toBeGreaterThan(-1)
    expect(flushAt).toBeGreaterThan(compactAt)
  })
})
