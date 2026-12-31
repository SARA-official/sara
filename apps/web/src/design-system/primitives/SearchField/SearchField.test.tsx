import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { SearchField } from './SearchField'

const base = { clearLabel: 'Clear', placeholder: 'Search', value: '', onChange: () => undefined }

describe('SearchField loading', () => {
  it('shows the search icon and no busy state by default', () => {
    const { container } = render(<SearchField {...base} />)
    expect(screen.getByRole('searchbox').getAttribute('aria-busy')).toBeNull()
    expect(container.querySelector('[data-state-shape="loading:spinner"]')).toBeNull()
  })

  it('swaps the icon for the spinner, sets aria-busy and speaks loadingLabel', () => {
    const { container } = render(<SearchField {...base} loading loadingLabel="Searching" />)
    expect(screen.getByRole('searchbox').getAttribute('aria-busy')).toBe('true')
    expect(container.querySelector('[data-state-shape="loading:spinner"]')).not.toBeNull()
    expect(screen.getByRole('status').textContent).toBe('Searching')
  })
})
