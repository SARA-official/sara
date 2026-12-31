import { OutboundAddressSchema } from '@sara/contracts'
import { normalizeOutboundMailboxAddress } from '../delivery/OutboundHardGate'

export type ReplyKind = 'reply' | 'reply_all'
export interface ReplySource {
  from_addr: unknown
  reply_to_addrs: unknown
  to_addrs: unknown
  cc_addrs: unknown
  subject: string
}
type Address = { email: string; name?: string | null }
function addresses(value: unknown): Address[] {
  if (value == null) return []
  const items = Array.isArray(value) ? value : [value]
  return items.map(item => OutboundAddressSchema.parse(typeof item === 'string' ? { email: item } : item))
}

/** Reply-To takes precedence over From for the primary reply recipients. */
export function replyPrimaryAddresses(source: Pick<ReplySource, 'from_addr' | 'reply_to_addrs'>): Address[] {
  const replyTo = addresses(source.reply_to_addrs)
  return replyTo.length ? replyTo : addresses(source.from_addr)
}

/** Mechanical mail-envelope rules; no recipient or account is inferred by the browser/model. */
export function messageReplyFields(source: ReplySource, accountEmail: string, kind: ReplyKind) {
  const primary = replyPrimaryAddresses(source)
  const own = normalizeOutboundMailboxAddress(accountEmail)
  if (!own) throw new Error('Invalid receiving account address')
  const seen = new Set<string>()
  const unique = (items: Address[], excludeOwn: boolean) => items.filter(item => {
    const key = item.email.trim().toLowerCase()
    if (excludeOwn && normalizeOutboundMailboxAddress(item.email) === own || seen.has(key)) return false
    seen.add(key)
    return true
  })
  const to = unique(kind === 'reply_all' ? [...primary, ...addresses(source.to_addrs)] : primary, kind === 'reply_all')
  const cc = kind === 'reply_all' ? unique(addresses(source.cc_addrs), true) : []
  return { to_addrs: to, cc_addrs: cc, bcc_addrs: [],
    subject: `Re: ${source.subject.replace(/^(?:(?:re|aw)\s*:\s*)+/i, '')}` }
}
