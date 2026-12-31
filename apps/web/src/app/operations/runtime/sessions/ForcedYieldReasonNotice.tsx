import { Alert } from '@/design-system'

type ForcedYieldReasonNoticeProps = {
  reason: string | null | undefined
  status?: string | null
  awaitingInput?: boolean
  nextRecheckAt?: string | null
  compact?: boolean
}

/** Owner-safe copy for the one backend reason this surface currently understands. */
export function ForcedYieldReasonNotice({
  reason,
  status,
  awaitingInput = false,
  nextRecheckAt = null,
  compact = false,
}: ForcedYieldReasonNoticeProps) {
  if (reason !== 'principal_mail_output_blocked') return null

  const waitsForClarification =
    (status === 'failed' || status === 'blocked') && awaitingInput && !nextRecheckAt

  if (compact) {
    return (
      <Alert tone="warning" density="compact" role="note">
        <p>
          {waitsForClarification ? 'Wartet auf Klärung' : 'Wartet'}: Inhalte aus dem Postfach eines
          anderen Mitglieds können nicht geteilt werden.
          {waitsForClarification ? ' Ein neuer Lauf startet erst nach neuer Eingabe.' : null}
        </p>
      </Alert>
    )
  }

  return (
    <Alert
      tone="warning"
      icon="status.warning"
      role="status"
      title={waitsForClarification ? 'Wartet auf Klärung' : 'Folgearbeit wartet'}
      description={
        <>
          <p>
            E-Mail-Inhalte aus dem Postfach eines anderen Mitglieds dürfen aus Datenschutzgründen
            nicht geteilt werden.
          </p>
          {waitsForClarification ? <p>Ein neuer Lauf startet erst nach neuer Eingabe.</p> : null}
        </>
      }
    />
  )
}
