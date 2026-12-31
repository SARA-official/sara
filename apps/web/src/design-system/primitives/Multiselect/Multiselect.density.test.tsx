import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { MultiselectList } from './Multiselect'

const css = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/primitives/Multiselect/Multiselect.module.css'),
  'utf8'
)

const copy = { emptyMessage: 'None', label: 'Status', searchLabel: 'Search', searchPlaceholder: 'Search' }
const options = [
  { value: 'open', label: 'Open' },
  { value: 'done', label: 'Done' },
]

describe('MultiselectList density="compact" (Boards v7 filter rows)', () => {
  it('uses the small checkbox in every row', () => {
    render(<MultiselectList {...copy} density="compact" options={options} value={['open']} onValueChange={vi.fn()} data-testid="list" />)
    expect(screen.getByTestId('list')).toHaveAttribute('data-row-density', 'compact')
    for (const box of screen.getAllByRole('checkbox')) expect(box).toHaveAttribute('data-size', 'sm')
  })

  it('keeps the default checkbox and row by default', () => {
    render(<MultiselectList {...copy} options={options} value={[]} onValueChange={vi.fn()} data-testid="list" />)
    expect(screen.getByTestId('list')).not.toHaveAttribute('data-row-density')
    for (const box of screen.getAllByRole('checkbox')) expect(box).not.toHaveAttribute('data-size')
  })

  it('draws 6/9 padding and a 10px gap, 44px rows on coarse pointers', () => {
    const row = css.match(/\.root\[data-row-density='compact'\] \.row \{([^}]*)\}/)?.[1]
    expect(row).toContain('padding: var(--sara-measure-dense-option-padding-block) var(--sara-measure-dense-row-padding-inline);')
    expect(row).toContain('gap: var(--sara-measure-dense-option-gap);')
    expect(css).toMatch(
      /@media \(pointer: coarse\) \{\s*\.root\[data-row-density='compact'\] \.row \{\s*min-block-size: var\(--sara-density-hit-target\);/
    )
  })
})
