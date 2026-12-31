import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { SectionHeader } from './SectionHeader'

afterEach(cleanup)

describe('SectionHeader heading semantics', () => {
  it('keeps ordinary section titles at level two with description and actions', () => {
    render(
      <SectionHeader title="Section" description="Description">
        <button>Action</button>
      </SectionHeader>
    )
    expect(screen.getByRole('heading', { level: 2, name: 'Section' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument()
    expect(screen.getByText('Description')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Action' })).toBeInTheDocument()
  })

  it('renders a page title once, as the h1 of the route', () => {
    const { container } = render(
      <SectionHeader
        desktopPageTitle
        title="Semantic Memory"
        description="Description"
        className="custom"
        actions={<button>Page action</button>}
      >
        <button>Child action</button>
      </SectionHeader>
    )
    expect(screen.getAllByRole('heading', { name: 'Semantic Memory' })).toHaveLength(1)
    expect(screen.getByRole('heading', { level: 1, name: 'Semantic Memory' })).toBeInTheDocument()
    expect(container.firstChild).toHaveClass('custom')
    expect(screen.getByText('Description')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Page action' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Child action' })).toBeInTheDocument()
  })
})
