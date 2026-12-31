/** Capability evidence is supplied by the account's synchronized IMAP metadata. */
export type MailAction = 'set_read' | 'set_flag' | 'archive' | 'trash' | 'restore' | 'move' | 'label' | 'draft_to_sent' | 'send'
export type MailActionCapability = { state: 'provider' | 'sara' | 'unavailable'; reason?: string }
export type ImapActionEvidence = { archive?: boolean; trash?: boolean; permanentKeywords?: boolean; move?: boolean }

/** LIST flags are server evidence. ImapFlow's specialUse can also be guessed from a name. */
export function imapActionEvidence(folders: unknown, actions: ImapActionEvidence | null): ImapActionEvidence {
  const advertised = (flag: string) => {
    if (!Array.isArray(folders) || !folders.length) return undefined
    const selectable = folders.filter(folder => folder?.selectable !== false)
    if (selectable.some(folder => Array.isArray(folder?.flags) && !folder.flags.includes('\\Noselect') &&
      folder.flags.includes(flag))) return true
    return selectable.every(folder => Array.isArray(folder?.flags)) ? false : undefined
  }
  return {
    archive: advertised('\\Archive'), trash: advertised('\\Trash'),
    permanentKeywords: actions?.permanentKeywords, move: actions?.move,
  }
}

/** Unknown IMAP evidence is not reported as provider support. Reasons are stable API codes. */
export function mailActionCapabilities(provider: string, imap: ImapActionEvidence = {}): Record<MailAction, MailActionCapability> {
  const available: MailActionCapability = { state: 'provider' }
  const unavailable = (reason: string): MailActionCapability => ({ state: 'unavailable', reason })
  if (provider === 'mail_import') {
    const archive = unavailable('archive_import_no_mailbox')
    return { set_read: archive, set_flag: archive, archive, trash: archive, restore: archive, move: archive, label: archive, draft_to_sent: archive, send: archive }
  }
  const knownProvider = provider === 'google' || provider === 'microsoft' || provider === 'imap'
  const unknown = unavailable('PROVIDER_NOT_SUPPORTED')
  const imapFeature = (value: boolean | undefined, missing: string): MailActionCapability =>
    value === true ? available : unavailable(value === false ? missing : 'IMAP_CAPABILITY_NOT_CHECKED')
  return {
    set_read: knownProvider ? available : unknown,
    set_flag: knownProvider ? available : unknown,
    archive: provider === 'imap' ? imapFeature(imap.archive, 'IMAP_ARCHIVE_UNAVAILABLE') : knownProvider ? available : unknown,
    trash: provider === 'imap' ? imapFeature(imap.trash, 'IMAP_TRASH_UNAVAILABLE') : knownProvider ? available : unknown,
    restore: knownProvider ? available : unknown,
    move: provider === 'imap' ? imapFeature(imap.move, 'IMAP_MOVE_UNAVAILABLE') : knownProvider ? available : unknown,
    label: provider === 'imap' ? imapFeature(imap.permanentKeywords, 'IMAP_KEYWORDS_UNAVAILABLE') : knownProvider ? available : unknown,
    draft_to_sent: provider === 'google' || provider === 'microsoft' ? available : unavailable('MAIL_ACTION_NOT_IMPLEMENTED'),
    send: provider === 'google' || provider === 'microsoft' ? available : unavailable(provider === 'imap' ? 'IMAP_SEND_PARKED' : 'PROVIDER_NOT_SUPPORTED'),
  }
}
