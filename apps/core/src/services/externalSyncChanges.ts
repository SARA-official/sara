import { isDeepStrictEqual } from 'node:util'

// Only these keys belong to the provider mirror; triage owns its own keys.
export const PROVIDER_EMAIL_FLAG_KEYS = [
  'isRead', 'isDraft', 'categories', 'importance', 'has_attachments',
  'labels', 'seen', 'flagged', 'deleted', 'answered', 'forwarded', 'last_verb_executed', 'draft', 'raw',
] as const

export function providerEmailFlags(flags: Record<string, unknown>): Record<string, unknown> {
  const verb = typeof flags.last_verb_executed === 'number' ? flags.last_verb_executed : null
  return {
    ...Object.fromEntries(PROVIDER_EMAIL_FLAG_KEYS
      .filter((key) => Object.prototype.hasOwnProperty.call(flags, key))
      .map((key) => [key, flags[key]])),
    answered: flags.answered === true || verb === 102 || verb === 103,
    forwarded: flags.forwarded === true || verb === 104,
    last_verb_executed: verb,
  }
}

export function emailProviderUnchanged(
  existing: { raw?: any; source_etag?: string | null; source_last_modified_at?: Date | string | null } | undefined,
  provider: string,
  incoming: any,
): boolean {
  if (!existing?.raw) return false
  const prior = existing.raw
  if (provider === 'microsoft') {
    return (existing.source_etag ?? null) === (incoming.changeKey ?? null)
      && new Date(existing.source_last_modified_at ?? 0).getTime()
        === new Date(incoming.lastModifiedDateTime ?? 0).getTime()
      && prior.parentFolderId === incoming.parentFolderId
      && Boolean(prior.isRead) === Boolean(incoming.isRead)
      && Boolean(prior.isDraft) === Boolean(incoming.isDraft)
      && isDeepStrictEqual(prior.singleValueExtendedProperties ?? [], incoming.singleValueExtendedProperties ?? [])
      && isDeepStrictEqual(prior.internetMessageHeaders ?? [], incoming.internetMessageHeaders ?? [])
      && prior.importance === incoming.importance
      && Boolean(prior.hasAttachments) === Boolean(incoming.hasAttachments)
      && isDeepStrictEqual([...(prior.categories ?? [])].sort(), [...(incoming.categories ?? [])].sort())
      // Missing provider versions cannot prove equal content.
      && (Boolean(incoming.changeKey || incoming.lastModifiedDateTime) || isDeepStrictEqual(prior, incoming))
  }
  if (provider === 'google') {
    return String(prior.historyId ?? '') === String(incoming.historyId ?? '')
      && isDeepStrictEqual([...(prior.labelIds ?? [])].sort(), [...(incoming.labelIds ?? [])].sort())
      && (Boolean(incoming.historyId) || isDeepStrictEqual(prior, incoming))
  }
  // The stored payload is JSON: compare what would be stored, not the live Date objects.
  return isDeepStrictEqual(prior, JSON.parse(JSON.stringify(incoming)))
}

/**
 * Calendar day (YYYY-MM-DD) of a DATE column value or a provider day string.
 * node-postgres reads DATE as a JavaScript Date at local midnight, so only the local
 * getters give the stored day back; toISOString() is one day early east of Greenwich.
 */
export function calendarDay(value: Date | string | null | undefined): string | null {
  if (!value) return null
  if (!(value instanceof Date)) return value.slice(0, 10)
  if (!Number.isFinite(value.getTime())) return null
  return `${String(value.getFullYear()).padStart(4, '0')}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
}

// Compare persisted JSON/date values without depending on JSONB object-key order.
export function syncValueEqual(left: unknown, right: unknown): boolean {
  const canonical = (value: any): any => {
    if (value instanceof Date) return value.toISOString()
    if (Array.isArray(value)) return value.map(canonical)
    if (value && typeof value === 'object') return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonical(value[key])]),
    )
    return value ?? null
  }
  return isDeepStrictEqual(canonical(left), canonical(right))
}

export type EmailMessageKind = 'received' | 'sent' | 'draft' | 'sara_draft'
export type EmailFolderRole = 'inbox' | 'sent' | 'drafts' | 'trash' | 'spam' | 'archive' | 'other'

/** Mailbox metadata is evidence of kind; sender/content text is never a draft classifier. */
export function classifyProviderEmail(input: {
  provider: string
  raw: any
  flags: Record<string, any>
  direction: 'inbound' | 'outbound'
  folderRole?: string | null
}): { messageKind: EmailMessageKind; folderRole: EmailFolderRole; providerState: 'active' | 'draft' | 'deleted' } {
  const smallLabels: string[] = Array.isArray(input.flags.labels) ? input.flags.labels : []
  const rawLabels: string[] = Array.isArray(input.raw?.labelIds) ? input.raw.labelIds : []
  const smallNative: string[] = Array.isArray(input.flags.raw) ? input.flags.raw : []
  const rawNative: string[] = Array.isArray(input.raw?.flags?.raw) ? input.raw.flags.raw
    : Array.isArray(input.raw?.flags) ? input.raw.flags : []
  const markerKnown = input.provider === 'microsoft' ? typeof input.flags.isDraft === 'boolean'
    : input.provider === 'google' ? Array.isArray(input.flags.labels)
    : input.provider === 'imap' ? typeof input.flags.draft === 'boolean' || Array.isArray(input.flags.raw)
    : input.provider === 'sara' ? typeof input.flags.draft === 'boolean' || typeof input.flags.isDraft === 'boolean' : false
  const slash = String.fromCharCode(92)
  const smallDraft = input.flags.isDraft === true || input.flags.draft === true
    || smallNative.includes(slash + 'Draft') || smallLabels.includes('DRAFT') || input.folderRole === 'drafts'
  const draft = smallDraft || (!markerKnown && (input.raw?.isDraft === true || input.raw?.flags?.draft === true
    || rawNative.includes(slash + 'Draft') || rawLabels.includes('DRAFT')))
  const sent = smallLabels.includes('SENT') || input.folderRole === 'sent' || input.direction === 'outbound'
    || (!markerKnown && rawLabels.includes('SENT'))
  const labels = [...smallLabels, ...rawLabels]
  const folderRole: EmailFolderRole = labels.includes('TRASH') || input.folderRole === 'trash' ? 'trash'
    : labels.includes('SPAM') || ['junk', 'spam'].includes(input.folderRole || '') ? 'spam'
    : draft ? 'drafts' : sent ? 'sent'
    : labels.includes('INBOX') || input.folderRole === 'inbox' ? 'inbox'
    : input.folderRole === 'archive' ? 'archive' : 'other'
  const deleted = folderRole === 'trash' || input.flags.deleted === true || input.raw?.flags?.deleted === true
    || smallNative.includes(slash + 'Deleted') || rawNative.includes(slash + 'Deleted')
  return {
    messageKind: draft ? input.provider === 'sara' ? 'sara_draft' : 'draft' : sent ? 'sent' : 'received',
    folderRole, providerState: deleted ? 'deleted' : draft ? 'draft' : 'active',
  }

}

/** Graph uses the MAPI last-verb property, independent of localized Outlook folder names. */
export function microsoftMailEvidence(message: any): {
  inReplyTo: string | null; references: string[]; lastVerbExecuted: number | null
} {
  const headers = Array.isArray(message?.internetMessageHeaders) ? message.internetMessageHeaders : []
  const header = (name: string): string | null => {
    const value = headers.find((item: any) => String(item?.name || '').toLowerCase() === name)?.value
    return typeof value === 'string' && value.trim() ? value.trim() : null
  }
  const property = (Array.isArray(message?.singleValueExtendedProperties) ? message.singleValueExtendedProperties : [])
    .find((item: any) => String(item?.id || '').toLowerCase() === 'integer 0x1081')
  const verb = property?.value == null ? NaN : Number(property.value)
  return {
    inReplyTo: header('in-reply-to'),
    references: header('references')?.split(/\s+/).filter(Boolean) || [],
    lastVerbExecuted: Number.isInteger(verb) ? verb : null,
  }
}
