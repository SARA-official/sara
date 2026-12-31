import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { Spinner } from './Spinner'

describe('Spinner', () => {
  it('announces its label, or nothing when the text beside it says it', () => {
    const { rerender, container } = render(<Spinner label="Synchronising" />)
    expect(screen.getByRole('status', { name: 'Synchronising' })).toBeInTheDocument()
    rerender(<Spinner decorative />)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(container.firstElementChild).toHaveAttribute('aria-hidden', 'true')
  })

  it('lies over its parent without taking room when asked to', () => {
    render(<Spinner overlay label="Opening" />)
    expect(screen.getByRole('status', { name: 'Opening' })).toHaveAttribute('data-overlay', 'true')
    const css = readFileSync(
      path.resolve(process.cwd(), 'src/design-system/primitives/Spinner/Spinner.module.css'),
      'utf8'
    )
    expect(css).toMatch(/\.overlay\s*\{[^}]*position: absolute;[^}]*inset: 0;/)
  })
})
