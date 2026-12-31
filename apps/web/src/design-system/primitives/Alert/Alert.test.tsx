import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { Alert, AlertDescription, AlertTitle } from './Alert'

describe('Alert', () => {
  it('uses alert for danger and warning, status otherwise', () => {
    render(
      <>
        <Alert tone="danger" title="Failed" />
        <Alert tone="warning" title="Careful" />
        <Alert tone="info" title="Note" />
        <Alert tone="success" title="Done" />
      </>
    )
    expect(screen.getAllByRole('alert')).toHaveLength(2)
    expect(screen.getAllByRole('status')).toHaveLength(2)
  })

  it('renders composable parts, an icon and merges className last', () => {
    const { container } = render(
      <Alert tone="info" icon="status.info" className="extra" role="alert">
        <AlertTitle>Title</AlertTitle>
        <AlertDescription>Body</AlertDescription>
      </Alert>
    )
    expect(screen.getByRole('alert')).toHaveClass('extra')
    expect(screen.getByRole('alert')).toHaveAttribute('data-tone', 'info')
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByText('Body')).toBeInTheDocument()
  })

  it('compact density and the soft amber tone are opt-in and keep the default untouched', () => {
    render(
      <>
        <Alert title="Plain" />
        <Alert tone="amber" density="compact" icon="editor.image" title="Soft" />
      </>
    )
    const [plain, soft] = screen.getAllByRole('status').concat(screen.getAllByRole('alert'))
    expect(plain).not.toHaveAttribute('data-density')
    expect(soft).toHaveAttribute('data-tone', 'amber')
    expect(soft).toHaveAttribute('data-density', 'compact')
  })

  it('has one rule for the height of the icon, in both densities', () => {
    const css = readFileSync(path.resolve(process.cwd(), 'src/design-system/primitives/Alert/Alert.module.css'), 'utf8')
    expect(css).toMatch(/\.icon,\s*\.root > svg\s*\{[^}]*inset-block-start:\s*max\([^}]*min\(50%[^}]*translate: 0 -50%/s)
    expect(css).not.toMatch(/\.compact > \.icon\s*\{[^}]*position: static/s)
  })
})
