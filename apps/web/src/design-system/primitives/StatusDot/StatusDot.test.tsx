import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { StatusDot } from './StatusDot'

describe('StatusDot', () => {
  it('carries the state in its word; a dot alone is decoration', () => {
    const { container } = render(
      <>
        <StatusDot tone="success">Connected</StatusDot>
        <StatusDot tone="danger" />
      </>
    )
    expect(screen.getByText('Connected').closest('[data-tone]')).toHaveAttribute('data-tone', 'success')
    expect(container.querySelector('[data-tone="danger"]')).toHaveAttribute('aria-hidden', 'true')
  })
})
