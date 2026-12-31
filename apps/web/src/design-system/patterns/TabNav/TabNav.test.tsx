import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { TabNav } from './TabNav'

describe('TabNav', () => {
  it('is a navigation of links with one current page', () => {
    render(
      <TabNav
        label="Mail settings"
        items={[
          { href: '/overview', label: 'Overview', current: true },
          { href: '/rules', label: 'Rules' },
        ]}
      />
    )
    expect(screen.getByRole('navigation', { name: 'Mail settings' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Overview' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('link', { name: 'Rules' })).not.toHaveAttribute('aria-current')
  })
})
