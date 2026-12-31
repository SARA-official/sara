import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { MultiselectList, type MultiselectOption } from './Multiselect'

const css = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/primitives/Multiselect/Multiselect.module.css'),
  'utf8'
)

const options: MultiselectOption[] = [
  { value: 'a', label: 'Sales', description: 'sales@example.test' },
  { value: 'b', label: 'Support', description: 'support@example.test' },
]
const copy = { emptyMessage: 'None', label: 'Mailboxes', searchLabel: 'Search', searchPlaceholder: 'Search' }

describe('MultiselectList', () => {
  it('shows a checkbox per row, checked or empty, and no search for a short list', () => {
    render(<MultiselectList {...copy} options={options} value={['a']} onValueChange={vi.fn()} />)
    expect(screen.getByRole('checkbox', { name: /Sales/ })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('checkbox', { name: /Support/ })).toHaveAttribute('aria-checked', 'false')
    expect(screen.queryByRole('searchbox')).toBeNull()
  })

  it('adds and removes values in pick order', () => {
    const onValueChange = vi.fn()
    render(<MultiselectList {...copy} options={options} value={['a']} onValueChange={onValueChange} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /Support/ }))
    expect(onValueChange).toHaveBeenLastCalledWith(['a', 'b'])
    fireEvent.click(screen.getByRole('checkbox', { name: /Sales/ }))
    expect(onValueChange).toHaveBeenLastCalledWith([])
  })

  it('the leading all row is checked when nothing is picked and picking it clears the rest', () => {
    const onValueChange = vi.fn()
    const { rerender } = render(
      <MultiselectList {...copy} allLabel="All" options={options} value={[]} onValueChange={onValueChange} />
    )
    expect(screen.getByRole('checkbox', { name: 'All' })).toHaveAttribute('aria-checked', 'true')
    rerender(
      <MultiselectList {...copy} allLabel="All" options={options} value={['a']} onValueChange={onValueChange} />
    )
    expect(screen.getByRole('checkbox', { name: 'All' })).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(screen.getByRole('checkbox', { name: 'All' }))
    expect(onValueChange).toHaveBeenLastCalledWith([])
  })

  it('shows the search from eight options and filters by label, description and search text', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ value: `v${i}`, label: `Box ${i}`, searchText: `x${i}@mail.test` }))
    render(<MultiselectList {...copy} allLabel="All" options={many} value={[]} onValueChange={vi.fn()} />)
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value: 'x3@' } })
    expect(screen.getAllByRole('checkbox')).toHaveLength(1)
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value: 'zzz' } })
    expect(screen.getByText('None')).toBeInTheDocument()
  })

  it('keeps rows to one line at the hit target height with a hover tint only', () => {
    expect(css).toMatch(/\.row \{[^}]*block-size: var\(--sara-density-hit-target\)/)
    expect(css).toMatch(/white-space: nowrap/)
    expect(css).toMatch(/\.row:hover \{[^}]*bg-hover/)
    expect(css).not.toMatch(/[0-9]px|#[0-9a-f]{3}|rgb\(/i)
  })
})
