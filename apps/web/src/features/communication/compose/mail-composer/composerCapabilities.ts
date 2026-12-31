/**
 * What the drawer composer wires today and what it only marks. Owner rule for this build: "wire what
 * works, mark everything else". A marked element stays visible and disabled with a tooltip that says
 * why, never hidden and never faked with sample data. `reasonKey` is a key under
 * `crm.contactsV2.compose.mail.capability.*`.
 *
 * - `live`: wired to the controller or Core.
 * - `soon`: front-end work still to do (needs no Core change).
 * - `needs-core`: waits for an endpoint or field Core does not offer yet.
 */
export type ComposerCapabilityState = 'live' | 'soon' | 'needs-core'

export interface ComposerCapability {
  id: ComposerCapabilityId
  state: ComposerCapabilityState
  /** Tooltip copy key for a non-live entry; live entries have none. */
  reasonKey: string | null
}

export type ComposerCapabilityId =
  | 'draft'
  | 'fields'
  | 'sender'
  | 'attachments'
  | 'attachmentSearch'
  | 'attachmentSections'
  | 'attachmentTypeFilter'
  | 'attachmentSizeLimit'
  | 'send'
  | 'delivery'
  | 'discard'
  | 'richText'
  | 'undoSend'
  | 'quote'
  | 'phoneSheet'
  | 'severalDrafts'

export const composerCapabilities: readonly ComposerCapability[] = [
  { id: 'draft', state: 'live', reasonKey: null },
  { id: 'fields', state: 'live', reasonKey: null },
  { id: 'sender', state: 'live', reasonKey: null },
  { id: 'attachments', state: 'live', reasonKey: null },
  // Core's candidate list searches on the server (`search`) and pages by cursor, so both are live.
  { id: 'attachmentSearch', state: 'live', reasonKey: null },
  // No contact scope, recent-use section or type filter in the candidate endpoint yet.
  { id: 'attachmentSections', state: 'needs-core', reasonKey: 'attachmentSections' },
  { id: 'attachmentTypeFilter', state: 'needs-core', reasonKey: 'attachmentTypeFilter' },
  { id: 'attachmentSizeLimit', state: 'needs-core', reasonKey: 'attachmentSizeLimit' },
  { id: 'send', state: 'live', reasonKey: null },
  { id: 'delivery', state: 'live', reasonKey: null },
  { id: 'discard', state: 'live', reasonKey: null },
  // Tiptap mail body editor (HTML inside Core's outgoing-mail allowlist, signature block preserved).
  { id: 'richText', state: 'live', reasonKey: null },
  // Cancel works exactly while Core's status read offers it (queued); no hold window yet.
  { id: 'undoSend', state: 'needs-core', reasonKey: 'undoSend' },
  { id: 'quote', state: 'soon', reasonKey: 'quote' },
  { id: 'phoneSheet', state: 'soon', reasonKey: 'phoneSheet' },
  { id: 'severalDrafts', state: 'soon', reasonKey: 'severalDrafts' },
]

export function capabilityOf(id: ComposerCapabilityId): ComposerCapability {
  const found = composerCapabilities.find((entry) => entry.id === id)
  if (!found) throw new Error(`Unknown composer capability: ${id}`)
  return found
}
