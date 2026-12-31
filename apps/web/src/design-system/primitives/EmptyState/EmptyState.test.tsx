import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { EmptyState } from './EmptyState'

describe('EmptyState', () => {
  it.each(['loading', 'empty', 'forbidden'] as const)(
    'renders the %s state distinctly',
    (state) => {
      render(
        <EmptyState state={state} title={`${state} title`} description={`${state} guidance`} />
      )
      const root = screen.getByRole('status')
      expect(root).toHaveAttribute('data-state', state)
      expect(root.querySelector('[data-state-shape]')).toHaveAttribute(
        'data-state-shape',
        expect.stringMatching(new RegExp(`^${state}:`))
      )
    }
  )

  it('keeps forbidden distinguishable from empty and renders an action', () => {
    render(
      <EmptyState
        state="forbidden"
        title="Access unavailable"
        description="Ask an administrator for access."
        action={<button type="button">Request access</button>}
      />
    )
    expect(screen.getByRole('status')).toHaveAttribute('data-state', 'forbidden')
    expect(screen.getByRole('button', { name: 'Request access' })).toBeInTheDocument()
  })

  it('names the missing partial data and exposes a stable failure code', () => {
    const { rerender } = render(
      <EmptyState
        state="partial"
        title="Partial result"
        description="Available records are shown."
        missing="Attachments are missing."
      />
    )
    expect(screen.getByText('Attachments are missing.')).toBeInTheDocument()

    rerender(
      <EmptyState
        state="failure"
        title="Could not load records"
        description="Try again or contact support."
        errorCode="RECORDS_READ_FAILED"
      />
    )
    expect(screen.getByRole('alert')).toHaveTextContent('RECORDS_READ_FAILED')
    expect(screen.getByRole('alert').querySelector('[data-state-shape]')).toHaveAttribute(
      'data-state-shape',
      'failure:diamond'
    )
  })

  it('draws the state glyph at the standalone xl size, not as a dot inside a frame', () => {
    render(
      <EmptyState
        state="failure"
        title="Could not load records"
        description="Try again."
        errorCode="UNKNOWN_ERROR"
      />
    )
    const glyph = screen.getByRole('alert').querySelector('[data-state-shape] svg')
    expect(glyph).toHaveAttribute('width', 'var(--sara-icon-size-xl)')
    expect(glyph).toHaveAttribute('height', 'var(--sara-icon-size-xl)')
  })
})
