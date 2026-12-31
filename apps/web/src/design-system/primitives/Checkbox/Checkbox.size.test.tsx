import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { Checkbox } from './Checkbox'

const css = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/primitives/Checkbox/Checkbox.module.css'),
  'utf8'
)
const measures = readFileSync(path.resolve(process.cwd(), 'src/design-system/tokens/measures.css'), 'utf8')

describe('Checkbox size="sm" (Boards v7 dense option rows)', () => {
  it('marks the small size and keeps the checkbox semantics', () => {
    render(<Checkbox size="sm" aria-label="Overdue" defaultChecked />)
    const box = screen.getByRole('checkbox', { name: 'Overdue' })
    expect(box).toHaveAttribute('data-size', 'sm')
    expect(box).toBeChecked()
  })

  it('leaves the default size unmarked', () => {
    render(<Checkbox aria-label="Default" />)
    expect(screen.getByRole('checkbox', { name: 'Default' })).not.toHaveAttribute('data-size')
  })

  it('draws a 15px box with a 1.5px border and a 10px tick', () => {
    expect(measures).toContain('--sara-measure-checkbox-sm: 15px;')
    expect(measures).toContain('--sara-measure-checkbox-sm-border: 1.5px;')
    expect(measures).toContain('--sara-measure-checkbox-sm-tick: 10px;')
    expect(css).toMatch(/\.root\[data-size='sm'\] \{\s*--sara-checkbox-box-size: var\(--sara-measure-checkbox-sm\);/)
  })

  it('shrinks the control to the box on a fine pointer only', () => {
    expect(css).toMatch(
      /@media \(pointer: fine\) \{\s*\.root\[data-size='sm'\] \{[^}]*width: var\(--sara-checkbox-box-size\);/
    )
    expect(css).toMatch(/\.root \{[^}]*width: var\(--sara-control-height-lg\);/)
  })
})
