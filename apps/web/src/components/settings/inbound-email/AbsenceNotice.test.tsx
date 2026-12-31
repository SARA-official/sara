import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { AbsenceNotice } from './AbsenceNotice'
import { renderInboundEmail } from './test-utils'

describe('AbsenceNotice', () => {
  it('states what did not happen and why, for each block', () => {
    renderInboundEmail(
      <AbsenceNotice block="rating" absence={{ reason: 'skipped', source_status: 'skipped' }} />
    )

    expect(screen.getByText('Rating was skipped for this message.')).toBeInTheDocument()
  })

  it('names the reason topic matching was unavailable rather than omitting the block', () => {
    renderInboundEmail(
      <AbsenceNotice
        block="topic"
        absence={{ reason: 'unavailable', source_status: 'unavailable' }}
      />
    )

    expect(
      screen.getByText('Topic matching was unavailable when this message arrived.')
    ).toBeInTheDocument()
  })

  it('says that nothing is filled in for a missing result', () => {
    renderInboundEmail(
      <AbsenceNotice block="intake" absence={{ reason: 'failed', source_status: 'error' }} />
    )

    expect(screen.getByText('The intake check failed for this message.')).toBeInTheDocument()
    expect(screen.getByText('Nothing is filled in for a missing result.')).toBeInTheDocument()
  })

  it('still speaks when the API carried no reason at all', () => {
    renderInboundEmail(<AbsenceNotice block="rating" absence={null} />)

    expect(
      screen.getByText('No result was recorded for this message, and no reason was given.')
    ).toBeInTheDocument()
    expect(screen.getByText('Nothing is filled in for a missing result.')).toBeInTheDocument()
  })
})
