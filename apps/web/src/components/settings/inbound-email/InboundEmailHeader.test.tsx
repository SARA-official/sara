import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { InboundEmailHeader } from './InboundEmailHeader'
import { renderInboundEmail } from './test-utils'

describe('InboundEmailHeader', () => {
  it('offers Overview, Rules, and Expert settings as sibling destinations', () => {
    renderInboundEmail(<InboundEmailHeader active="expert" />)

    expect(screen.getByRole('link', { name: 'Overview' })).toHaveAttribute(
      'href',
      '/settings/inbound-email'
    )
    expect(screen.getByRole('link', { name: 'Rules' })).toHaveAttribute(
      'href',
      '/settings/inbound-email/rules'
    )
    expect(screen.getByRole('link', { name: 'Expert settings' })).toHaveAttribute(
      'href',
      '/settings/inbound-email/expert'
    )
    expect(screen.getByRole('link', { name: 'Expert settings' })).toHaveAttribute(
      'aria-current',
      'page'
    )
  })
})
