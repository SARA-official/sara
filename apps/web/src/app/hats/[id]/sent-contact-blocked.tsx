'use client'

import { Alert, AlertDescription, Button } from '@/design-system'
import Link from 'next/link'

/** One sent-contact candidate Core did not accept, with Core's reason code. */
export interface SentContactBlockedEntry {
  candidate_id: string
  email: string | null
  reason: string
  message: string | null
}

/**
 * Reads `blocked[]` of `POST /api/hats/:id/sent-contact-candidates/accept`: the name needs review
 * (`low_name_confidence`), the address belongs to a contact in the trash (`contact_in_trash`), or
 * to a deleted contact whose address is not recreated on its own (`address_suppressed`).
 */
export function readSentContactBlocked(payload: unknown): SentContactBlockedEntry[] {
  const blocked = (payload as { blocked?: unknown } | null)?.blocked
  if (!Array.isArray(blocked)) return []
  return blocked.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return []
    const row = entry as Record<string, unknown>
    if (typeof row.candidate_id !== 'string' || typeof row.reason !== 'string') return []
    return [
      {
        candidate_id: row.candidate_id,
        email: typeof row.email === 'string' && row.email ? row.email : null,
        reason: row.reason,
        message: typeof row.message === 'string' && row.message ? row.message : null,
      },
    ]
  })
}

/** The sentence for one reason; an unknown code falls back to Core's own message. */
export function sentContactBlockedReason(entry: SentContactBlockedEntry): string {
  switch (entry.reason) {
    case 'low_name_confidence':
      return 'SARA could not read the name reliably. Edit the name, then accept it again.'
    case 'contact_in_trash':
      return 'This address belongs to a contact in the trash. Restore that contact instead of accepting it again.'
    case 'address_suppressed':
      return 'This address belonged to a contact that was deleted, so SARA does not add it again on its own.'
    default:
      return entry.message ?? `Not accepted (${entry.reason}).`
  }
}

interface Props {
  entries: readonly SentContactBlockedEntry[]
  onDismiss: () => void
}

/** Each candidate the last accept left out: its address and why. Stays until dismissed. */
export function SentContactBlockedList({ entries, onDismiss }: Props) {
  if (!entries.length) return null
  const trashed = entries.some((entry) => entry.reason === 'contact_in_trash')
  return (
    <Alert tone="warning" role="status">
      <AlertDescription>
        <p className="font-medium">
          {entries.length === 1
            ? '1 candidate was not accepted:'
            : `${entries.length} candidates were not accepted:`}
        </p>
        <ul className="mt-2 space-y-1">
          {entries.map((entry) => (
            <li key={entry.candidate_id}>
              <span className="font-medium">{entry.email ?? 'Address not known'}</span>
              {' — '}
              {sentContactBlockedReason(entry)}
            </li>
          ))}
        </ul>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          {trashed ? (
            <Link href="/contacts?view=trash" className="underline">
              Open the trash
            </Link>
          ) : null}
          <Button variant="ghost" size="sm" onClick={onDismiss}>
            Dismiss
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  )
}
