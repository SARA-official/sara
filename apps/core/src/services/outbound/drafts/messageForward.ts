import { OutboundAddressSchema } from '@sara/contracts'
import { emailHtmlToText, sanitizeEmailHtml, textToEmailHtml } from '../emailHtml'

export interface ForwardOriginal {
  from_addr: unknown
  to_addrs: unknown
  subject: string
  sent_at: Date | string | null
  received_at: Date | string | null
  body_html: string | null
  body_text: string | null
}

type Body = { body_html?: string | null; body_text?: string | null }

export function forwardSubject(subject: string): string {
  return `Fwd: ${subject.replace(/^(?:(?:fw|fwd)\s*:\s*)+/i, '')}`
}

function headerValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ')
}

function address(value: unknown): string {
  const parsed = OutboundAddressSchema.parse(typeof value === 'string' ? { email: value } : value)
  return parsed.name ? `${headerValue(parsed.name)} <${parsed.email}>` : parsed.email
}

function originalDate(original: ForwardOriginal): string {
  const value = original.sent_at ?? original.received_at
  if (value === null) throw new Error('Forward original date is unavailable')
  if (typeof value === 'string') {
    const parts = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value)
    if (!parts) throw new Error('Forward original date is invalid')
    const year = Number(parts[1]), month = Number(parts[2]), day = Number(parts[3])
    const [hour, minute, second] = value.slice(11, 19).split(':').map(Number)
    if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate() ||
        hour! > 23 || minute! > 59 || second! > 59)
      throw new Error('Forward original date is invalid')
  }
  const date = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(date.getTime())) throw new Error('Forward original date is invalid')
  return date.toISOString()
}

/** Compose the full original once; source mail fields stay escaped evidence, never markup. */
export function renderForwardBody(own: Body, original: ForwardOriginal): { body_html: string; body_text: string } {
  if (!Array.isArray(original.to_addrs))
    throw new Error('Forward original recipient envelope is unavailable')
  const headers = [
    `From: ${address(original.from_addr)}`,
    `Date: ${originalDate(original)}`,
    `Subject: ${headerValue(original.subject)}`,
    `To: ${original.to_addrs.map(address).join(', ')}`,
  ].join('\n')
  const ownHtml = own.body_html != null ? sanitizeEmailHtml(own.body_html) : textToEmailHtml(own.body_text ?? '')
  const originalHtml = original.body_html?.trim()
    ? sanitizeEmailHtml(original.body_html) : textToEmailHtml(original.body_text ?? '')
  const body_html = sanitizeEmailHtml(`${ownHtml}<hr>${textToEmailHtml(headers)}<blockquote>${originalHtml}</blockquote>`)
  return { body_html, body_text: emailHtmlToText(body_html) }
}
