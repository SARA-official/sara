export type OutboundGateMode = 'off' | 'own_addresses_only' | 'normal' | 'human_external'
export type OutboundGateDecision = { allowed: true } | {
  allowed: false
  reason_code: 'hard_off' | 'mode_off' | 'state_unreadable' | 'no_recipients' | 'recipient_invalid' | 'recipient_not_own' | 'human_click_required' | 'approval_hash_mismatch'
  offending: string[]
}

/** Read on every check; a runtime setting cannot override this host switch. */
export function outboundMailHardOff(): boolean {
  return process.env.OUTBOUND_MAIL_HARD_OFF?.trim().toLowerCase() === 'true'
}

function address(value: unknown): string | null {
  const raw = typeof value === 'string' ? value :
    value && typeof value === 'object' ? (value as { email?: unknown }).email : null
  if (typeof raw !== 'string') return null
  const email = raw.trim().toLowerCase()
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) return null
  const [local, originalDomain] = email.split('@')
  const domain = originalDomain === 'googlemail.com' ? 'gmail.com' : originalDomain
  const withoutTag = local.split('+')[0]
  if (!withoutTag) return null
  return `${domain === 'gmail.com' ? withoutTag.replace(/\./g, '') : withoutTag}@${domain}`
}

export { address as normalizeOutboundMailboxAddress }

/** The same rule is used before enqueueing and immediately before provider dispatch. */
export function evaluateOutboundGate(input: {
  mode: OutboundGateMode | null
  hardOff: boolean
  recipients: { to: unknown; cc?: unknown; bcc?: unknown }
  ownAddresses: readonly string[] | null
  initiatedBy?: 'human_click' | 'ai_or_system' | null
  approvalMatches?: boolean
}): OutboundGateDecision {
  const block = (reason_code: Exclude<OutboundGateDecision, { allowed: true }>['reason_code'], offending: string[] = []): OutboundGateDecision =>
    ({ allowed: false, reason_code, offending })
  if (input.hardOff) return block('hard_off')
  if (input.mode === 'off') return block('mode_off')
  if (input.mode !== 'normal' && input.mode !== 'own_addresses_only' && input.mode !== 'human_external') return block('state_unreadable')
  const groups = [input.recipients.to, input.recipients.cc ?? [], input.recipients.bcc ?? []]
  if (!groups.every(Array.isArray)) return block('recipient_invalid')
  const recipients = (groups as unknown[][]).flat()
  if (!recipients.length) return block('no_recipients')
  const normalized = recipients.map(address)
  if (normalized.some(email => email === null)) return block('recipient_invalid')
  // A claimed human approval is valid only for its exact content, including own mail.
  if (input.initiatedBy === 'human_click' && input.approvalMatches !== true)
    return block('approval_hash_mismatch')
  if (!input.ownAddresses || input.ownAddresses.some(email => !address(email))) return block('state_unreadable')
  const own = new Set(input.ownAddresses.map(address))
  const offending = recipients.filter((_, index) => !own.has(normalized[index])).map(value =>
    typeof value === 'string' ? value : String((value as { email?: unknown }).email))
  if (!offending.length) return { allowed: true }
  if (input.mode === 'own_addresses_only') return block('recipient_not_own', offending)
  if (input.initiatedBy !== 'human_click') return block('human_click_required', offending)
  return input.approvalMatches === true ? { allowed: true } : block('approval_hash_mismatch', offending)
}

export function outboundGateMessage(decision: Exclude<OutboundGateDecision, { allowed: true }>): string {
  switch (decision.reason_code) {
    case 'human_click_required': return 'Gesperrt: Externe Empfänger brauchen deinen ausdrücklichen Klick auf Senden.'
    case 'approval_hash_mismatch': return 'Gesperrt: Die Mail wurde nach deiner Freigabe geändert. Bitte erneut prüfen und freigeben.'
    case 'hard_off': return 'Gesperrt: Der Umgebungsschalter schaltet ausgehende Mails aus.'
    case 'mode_off': return 'Gesperrt: Ausgehende Mails sind ausgeschaltet.'
    case 'state_unreadable': return 'Gesperrt: Die Versandeinstellung oder eigenen Postfächer konnten nicht gelesen werden.'
    case 'no_recipients': return 'Gesperrt: Die Mail hat keine Empfänger.'
    case 'recipient_invalid': return 'Gesperrt: Die Empfängerliste ist ungültig.'
    case 'recipient_not_own': return `Gesperrt: Empfänger ${decision.offending.join(', ')} ist keine deiner eigenen Adressen.`
  }
}

export class OutboundGateBlockedError extends Error {
  readonly code = 'OUTBOUND_BLOCKED'
  constructor(readonly decision: Exclude<OutboundGateDecision, { allowed: true }>) {
    super(outboundGateMessage(decision))
    this.name = 'OutboundGateBlockedError'
  }
}
