import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'
import { getEmailMailboxes } from '@/lib/api/email-gate-emails'

export interface EmailRouteSelection {
  messageId: string | null
  threadId: string | null
  draftId: string | null
}

/** Canonical source-link selectors; `email` remains an alias for previously copied UI URLs. */
export function readEmailRouteSelection(search: string): EmailRouteSelection {
  const params = new URLSearchParams(search)
  const value = (key: string) => params.get(key)?.trim() || null
  return { messageId: value('message') ?? value('email'), threadId: value('thread'), draftId: value('draft') }
}

interface ThreadMessage {
  id: string
  effective_at: string | null
}

/**
 * Open a thread in the existing single-message reader at its newest admitted message. Each mailbox
 * endpoint already sorts effective_at/id descending, so one row per admitted account is sufficient.
 * Account admission and message fences stay in that existing Core reader, including empty results.
 */
export async function resolveEmailThreadMessage(threadId: string, signal: AbortSignal): Promise<string> {
  const accounts = await getEmailMailboxes()
  const accountIds = [...new Set(accounts.map((account) => account.id))]
  const headers = await getAuthHeaders()
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
  const newest = await Promise.all(accountIds.map(async (accountId): Promise<ThreadMessage | null> => {
    const response = await fetch(
      `${getApiBaseUrl()}/api/users/email-gate/mailboxes/${encodeURIComponent(accountId)}/threads/${encodeURIComponent(threadId)}/messages?limit=1`,
      { headers, cache: 'no-store', signal }
    )
    // A mailbox removed since the admitted-account read is no longer an available source.
    if (response.status === 404) return null
    if (!response.ok) throw new Error('Die Unterhaltung konnte nicht geladen werden. Bitte versuche es erneut.')
    const body = await response.json() as { items?: ThreadMessage[] }
    return body.items?.[0] ?? null
  }))
  const message = newest.filter((item): item is ThreadMessage => item !== null).sort((a, b) =>
    (Date.parse(b.effective_at ?? '') || 0) - (Date.parse(a.effective_at ?? '') || 0) || b.id.localeCompare(a.id)
  )[0]
  if (!message) throw new Error('Diese Unterhaltung ist nicht verfügbar oder du hast keinen Zugriff darauf.')
  return message.id
}
