import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { SegmentedControl } from './SegmentedControl'

const css = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/primitives/SegmentedControl/SegmentedControl.module.css'),
  'utf8'
)
const measures = readFileSync(path.resolve(process.cwd(), 'src/design-system/tokens/measures.css'), 'utf8')

const layouts = [
  { value: 'board', label: '', icon: 'navigation.initiatives' as const, ariaLabel: 'Board', title: 'Board' },
  { value: 'list', label: '', icon: 'navigation.list' as const, ariaLabel: 'List', title: 'List' },
  { value: 'timeline', label: '', icon: 'navigation.gantt' as const, ariaLabel: 'Timeline', title: 'Timeline' },
]

describe('SegmentedControl size="compact" (Boards v7 layout switch)', () => {
  it('renders icon-only segments with their title and accessible name', () => {
    render(
      <SegmentedControl
        label="Layout"
        semantics="group"
        size="compact"
        options={layouts}
        value="board"
        onValueChange={vi.fn()}
      />
    )
    expect(screen.getByRole('group', { name: 'Layout' })).toHaveAttribute('data-size', 'compact')
    const timeline = screen.getByRole('button', { name: 'Timeline' })
    expect(timeline).toHaveAttribute('title', 'Timeline')
    expect(timeline).toHaveAttribute('data-icon-only', 'true')
    expect(screen.getByRole('button', { name: 'Board' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('does not mark a labelled option icon-only and adds no title unless given', () => {
    render(
      <SegmentedControl
        label="Density"
        size="compact"
        options={[{ value: 'a', label: 'Compact' }]}
        value="a"
        onValueChange={vi.fn()}
      />
    )
    const option = screen.getByRole('radio', { name: 'Compact' })
    expect(option).not.toHaveAttribute('data-icon-only')
    expect(option).not.toHaveAttribute('title')
  })

  it('draws the prototype numbers: 30x26 segments, 2px track padding, 9px track radius, 15px glyph', () => {
    expect(measures).toContain('--sara-measure-segment-compact-inline: 30px;')
    expect(measures).toContain('--sara-measure-segment-compact-block: 26px;')
    expect(measures).toContain('--sara-measure-segment-compact-icon: 15px;')
    const track = css.match(/\.track\[data-size='compact'\] \{([^}]*)\}/)?.[1]
    expect(track).toContain('padding: var(--sara-space-0-5);')
    expect(track).toContain('border-radius: var(--sara-radius-sm);')
    expect(css).toMatch(/:root\.dark\) \.track\[data-size='compact'\] \.option\[data-state='selected'\] \{[^}]*--sara-color-selection-bg[^}]*--sara-color-border-focus/)
    const option = css.match(/\.track\[data-size='compact'\] \.option \{([^}]*)\}/)?.[1]
    expect(option).toContain('min-block-size: var(--sara-measure-segment-compact-block);')
    expect(option).toContain('min-inline-size: var(--sara-measure-segment-compact-inline);')
  })

  it('restores the 44px minimum width on coarse pointers only', () => {
    expect(css).toMatch(
      /@media \(pointer: coarse\) \{\s*\.track\[data-size='compact'\] \.option \{\s*min-inline-size: var\(--sara-density-hit-target\);/
    )
  })
})
