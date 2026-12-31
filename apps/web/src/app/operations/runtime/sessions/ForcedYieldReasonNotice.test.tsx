import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { ForcedYieldReasonNotice } from './ForcedYieldReasonNotice'

describe('ForcedYieldReasonNotice', () => {
  it('shows a clear German explanation for the allowlisted mail privacy reason', () => {
    render(
      <ForcedYieldReasonNotice
        reason="principal_mail_output_blocked"
        status="failed"
        awaitingInput
      />
    )

    const notice = screen.getByRole('status')
    expect(notice).toHaveTextContent('Wartet auf Klärung')
    expect(notice).toHaveTextContent(
      'E-Mail-Inhalte aus dem Postfach eines anderen Mitglieds dürfen aus Datenschutzgründen nicht geteilt werden.'
    )
    expect(notice).toHaveTextContent('Ein neuer Lauf startet erst nach neuer Eingabe.')
    expect(notice).not.toHaveTextContent('principal_mail_output_blocked')
  })

  it('shows a compact explanation in the session list', () => {
    render(
      <ForcedYieldReasonNotice
        compact
        reason="principal_mail_output_blocked"
        status="blocked"
        awaitingInput
      />
    )

    expect(
      screen.getByText(/Wartet auf Klärung: Inhalte aus dem Postfach eines anderen Mitglieds/)
    ).toBeVisible()
  })

  it('keeps scheduled rechecks distinct from waiting for new input', () => {
    render(
      <ForcedYieldReasonNotice
        reason="principal_mail_output_blocked"
        status="blocked"
        awaitingInput
        nextRecheckAt="2026-10-03T09:00:00.000Z"
      />
    )

    const notice = screen.getByRole('status')
    expect(notice).toHaveTextContent('Folgearbeit wartet')
    expect(notice).not.toHaveTextContent('Ein neuer Lauf startet erst nach neuer Eingabe.')
  })

  it.each(['unknown_internal_reason', null, undefined])(
    'does not render unknown or absent reason %s',
    (reason) => {
      const { container } = render(<ForcedYieldReasonNotice reason={reason} />)
      expect(container).toBeEmptyDOMElement()
    }
  )
})
