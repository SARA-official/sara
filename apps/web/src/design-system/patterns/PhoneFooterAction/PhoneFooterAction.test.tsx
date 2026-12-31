import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { PhoneFooterAction } from './PhoneFooterAction'

describe('PhoneFooterAction', () => {
  it('is a named button or link and hides the badge from the name', () => {
    render(
      <>
        <PhoneFooterAction icon="action.filterList" label="Filter, 2 active" badge={2} aria-haspopup="dialog" />
        <PhoneFooterAction icon="navigation.start" label="Today" href="/today" aria-current="page" />
      </>
    )
    expect(screen.getByRole('button', { name: 'Filter, 2 active' })).toHaveAttribute('aria-haspopup', 'dialog')
    expect(screen.getByRole('link', { name: 'Today' })).toHaveAttribute('aria-current', 'page')
  })

  it('draws no badge for zero', () => {
    render(<PhoneFooterAction icon="action.filterList" label="Filter" badge={0} />)
    expect(screen.getByRole('button', { name: 'Filter' })).toHaveTextContent('')
  })
})
