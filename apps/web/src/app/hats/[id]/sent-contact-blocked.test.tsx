import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
  readSentContactBlocked,
  SentContactBlockedList,
  sentContactBlockedReason,
} from './sent-contact-blocked'

const payload = {
  blocked: [
    { candidate_id: 'c1', reason: 'low_name_confidence', email: 'j.doe@example.test' },
    {
      candidate_id: 'c2',
      reason: 'contact_in_trash',
      email: 'ada@example.test',
      message: 'This address belongs to a contact in the trash; restore that contact instead',
    },
    { candidate_id: 'c3', reason: 'address_suppressed', email: 'gone@example.test' },
    { candidate_id: 'c4', reason: 'something_new', message: 'Core says why.' },
    { reason: 'no id' },
  ],
}

describe('D-2 hat sent-contact acceptance: blocked addresses', () => {
  it('reads every blocked entry Core returns and skips malformed ones', () => {
    expect(readSentContactBlocked(payload).map((entry) => entry.candidate_id)).toEqual([
      'c1',
      'c2',
      'c3',
      'c4',
    ])
    expect(readSentContactBlocked({})).toEqual([])
    expect(readSentContactBlocked(null)).toEqual([])
  })

  it('gives each reason its own sentence and falls back to Core’s message', () => {
    const [review, trash, suppressed, unknown] = readSentContactBlocked(payload)
    expect(sentContactBlockedReason(review!)).toMatch(/could not read the name/)
    expect(sentContactBlockedReason(trash!)).toMatch(/contact in the trash/)
    expect(sentContactBlockedReason(suppressed!)).toMatch(/was deleted/)
    expect(sentContactBlockedReason(unknown!)).toBe('Core says why.')
  })

  it('lists each address with its reason, links the trash, and can be dismissed', () => {
    const onDismiss = vi.fn()
    render(
      <SentContactBlockedList entries={readSentContactBlocked(payload)} onDismiss={onDismiss} />
    )
    expect(screen.getByText('4 candidates were not accepted:')).toBeInTheDocument()
    expect(screen.getByText('ada@example.test')).toBeInTheDocument()
    expect(screen.getByText('gone@example.test')).toBeInTheDocument()
    expect(screen.getByText('Address not known')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open the trash' })).toHaveAttribute(
      'href',
      '/contacts?view=trash'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(onDismiss).toHaveBeenCalled()
  })

  it('renders nothing when nothing was blocked', () => {
    const { container } = render(<SentContactBlockedList entries={[]} onDismiss={vi.fn()} />)
    expect(container).toBeEmptyDOMElement()
  })
})
