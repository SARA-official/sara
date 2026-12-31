import { createRef } from 'react'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { PanelCard } from './PanelCard'

describe('PanelCard', () => {
  it('renders the parts of the legacy card and passes html attributes and ref through', () => {
    const ref = createRef<HTMLElement>()
    render(
      <PanelCard
        ref={ref}
        id="accounts"
        as="h3"
        titleId="accounts-title"
        aria-labelledby="accounts-title"
        title="Accounts"
        description="SARA reads these."
        actions={<button type="button">Add</button>}
        footer="Last check today"
        data-testid="card"
      >
        Content
      </PanelCard>
    )
    expect(screen.getByRole('region', { name: 'Accounts' })).toBe(ref.current)
    expect(screen.getByRole('heading', { level: 3, name: 'Accounts' })).toHaveAttribute('id', 'accounts-title')
    expect(screen.getByTestId('card')).toHaveAttribute('id', 'accounts')
    expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument()
    expect(screen.getByText('SARA reads these.')).toBeInTheDocument()
  })

  it('takes a level five title for a card inside a card', () => {
    render(<PanelCard as="h5" title="Step">Content</PanelCard>)
    expect(screen.getByRole('heading', { level: 5, name: 'Step' })).toBeInTheDocument()
  })

  it('keeps the plain title and adds no wrapper by default', () => {
    render(<PanelCard title="Recent">Content</PanelCard>)
    expect(screen.getByRole('heading', { level: 2, name: 'Recent' }).parentElement?.tagName).toBe('HEADER')
  })
})
