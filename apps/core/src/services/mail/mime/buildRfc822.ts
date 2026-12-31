import { randomUUID } from 'node:crypto'
import { normalizeOutgoingEmailBody, sanitizeEmailHtml } from '../../outbound/emailHtml'

export interface Address {
  name?: string | null
  email: string
}

export function quoteHeader(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim()
}

/** RFC2047 encoded-words: each UTF-8 character stays whole; each word is below75 octets. */
function encodeTextHeader(value: string): string {
  const clean = quoteHeader(value)
  if (!/[^\x00-\x7f]/.test(clean)) return clean
  const words: string[] = []
  let chunk = ''
  for (const character of clean) {
    if (Buffer.byteLength(chunk + character, 'utf8') > 42) {
      words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`)
      chunk = ''
    }
    chunk += character
  }
  if (chunk) words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`)
  return words.join('\r\n ')
}

/** RFC2231 parameters, not RFC2047 words (which are forbidden inside MIME parameters). */
function filenameParameter(name: 'name' | 'filename', value: string): string {
  const clean = quoteHeader(value)
  if (!/[^\x00-\x7f]/.test(clean)) return `${name}="${clean.replace(/["\\]/g, '\\$&')}"`
  const encoded = encodeURIComponent(clean).replace(/[!'()*]/g,
    character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
  const chunks: string[] = []
  let chunk = ''
  // Continuations rejoin before UTF-8 decoding; never split a percent-encoded byte.
  for (const token of encoded.match(/%[0-9A-F]{2}|./g) || []) {
    if (chunk.length + token.length > 48) { chunks.push(chunk); chunk = '' }
    chunk += token
  }
  if (chunk) chunks.push(chunk)
  return chunks.map((part, index) => `${name}*${index}*=${index === 0 ? "UTF-8''" : ''}${part}`)
    .join(';\r\n ')
}

function formatAddressHeader(addresses: Address[]): string {
  return addresses
    .map((a) => {
      if (!a.name) return a.email
      const name = /[^\x00-\x7f]/.test(a.name)
        ? encodeTextHeader(a.name)
        : `"${quoteHeader(a.name).replace(/["\\]/g, '\\$&')}"`
      return `${name} <${a.email}>`
    })
    .join(', ')
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * SARA's own reply text as an HTML fragment. A full document is reduced to its body content so it
 * can sit above the quoted history; plain text keeps its line breaks.
 */
export function ownReplyHtml(bodyHtml: string | null | undefined, bodyText: string | null | undefined) {
  if (bodyHtml) {
    const inner = /<body[^>]*>([\s\S]*)<\/body>/i.exec(bodyHtml)
    return inner ? inner[1]! : bodyHtml
  }
  return escapeHtml(bodyText || '').replace(/\r?\n/g, '<br>\r\n')
}

function base64Lines(bytes: Buffer): string {
  return bytes.toString('base64').replace(/(.{76})/g, '$1\r\n')
}

/** The original message of a reply, quoted below SARA's text exactly as the provider stored it. */
export interface QuotedOriginal {
  /** "Am <date> schrieb <sender>:" */
  attribution: string
  html: string
  text: string
  /** Inline parts the original HTML references by `cid:`; carried as multipart/related. */
  related: Array<{ contentId: string; mime: string; filename: string | null; bytes: Buffer }>
}

export type BuildRfc822Input = {
  from: Address
  to: Address[]
  cc: Address[]
  bcc: Address[]
  replyTo?: Address[]
  subject: string
  bodyText: string | null
  bodyHtml: string | null
  attachments: Array<{ filename: string; mime: string; bytes: Buffer; contentId?: string }>
  attemptKey?: string
  messageId?: string
  inReplyTo?: string | null
  references?: string[]
  /** Original of a reply; sanitized at the outgoing MIME boundary, never edited at source. */
  quoted?: QuotedOriginal | null
  /** Archive imports retain stored body bytes and headers; outbound defaults are unchanged. */
  normalizeBody?: boolean
  date?: Date | null
  extraHeaders?: Record<string, string>
}

export function buildRfc822(input: BuildRfc822Input): string {
  if (input.normalizeBody !== false) {
    const body = normalizeOutgoingEmailBody({ body_text: input.bodyText, body_html: input.bodyHtml })
    input = { ...input, bodyText: body.body_text, bodyHtml: body.body_html }
  }
  if (input.quoted) return buildQuotedReplyMime(input, input.quoted)
  const mixedBoundary = `sara-mixed-${Date.now()}`
  const altBoundary = `sara-alt-${Date.now()}`
  const headers = [
    `From: ${formatAddressHeader([input.from])}`,
    `To: ${formatAddressHeader(input.to)}`,
    input.cc.length ? `Cc: ${formatAddressHeader(input.cc)}` : null,
    input.bcc.length ? `Bcc: ${formatAddressHeader(input.bcc)}` : null,
    input.replyTo?.length ? `Reply-To: ${formatAddressHeader(input.replyTo)}` : null,
    `Subject: ${encodeTextHeader(input.subject)}`,
    `Message-ID: ${input.messageId ?? `<${randomUUID()}@${input.from.email.split('@')[1]}>`}`,
    input.inReplyTo ? `In-Reply-To: ${input.inReplyTo}` : null,
    input.references?.length ? `References: ${input.references.join('\r\n ')}` : null,
    input.attemptKey ? `X-Sara-Attempt-Key: ${input.attemptKey}` : null,
    input.date ? `Date: ${input.date.toUTCString()}` : null,
    ...Object.entries(input.extraHeaders || {}).map(([name, value]) => `${name}: ${quoteHeader(value)}`),
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
  ]
    .filter(Boolean)
    .join('\r\n')

  const bodyParts: string[] = []
  bodyParts.push(`--${mixedBoundary}`)
  bodyParts.push(`Content-Type: multipart/alternative; boundary="${altBoundary}"\r\n`)

  if (input.bodyText) {
    bodyParts.push(`--${altBoundary}`)
    bodyParts.push('Content-Type: text/plain; charset="UTF-8"')
    bodyParts.push('Content-Transfer-Encoding: base64\r\n')
    bodyParts.push(base64Lines(Buffer.from(input.bodyText, 'utf8')))
  }

  if (input.bodyHtml) {
    bodyParts.push(`--${altBoundary}`)
    bodyParts.push('Content-Type: text/html; charset="UTF-8"')
    bodyParts.push('Content-Transfer-Encoding: base64\r\n')
    bodyParts.push(base64Lines(Buffer.from(input.bodyHtml, 'utf8')))
  }

  if (!input.bodyText && !input.bodyHtml) {
    bodyParts.push(`--${altBoundary}`)
    bodyParts.push('Content-Type: text/plain; charset="UTF-8"')
    bodyParts.push('Content-Transfer-Encoding: 7bit\r\n')
    bodyParts.push('')
  }

  bodyParts.push(`--${altBoundary}--`)

  for (const attachment of input.attachments) {
    bodyParts.push(`--${mixedBoundary}`)
    bodyParts.push(
      `Content-Type: ${attachment.mime}; ${filenameParameter('name', attachment.filename)}`,
      'Content-Transfer-Encoding: base64',
      ...(attachment.contentId ? [`Content-ID: <${quoteHeader(attachment.contentId).replace(/^<|>$/g, '')}>`] : []),
      `Content-Disposition: ${attachment.contentId ? 'inline' : 'attachment'}; ${filenameParameter('filename', attachment.filename)}\r\n`
    )
    bodyParts.push(attachment.bytes.toString('base64').replace(/(.{76})/g, '$1\r\n'))
  }

  bodyParts.push(`--${mixedBoundary}--`)

  return `${headers}\r\n\r\n${bodyParts.join('\r\n')}\r\n`
}

/**
 * A reply as Gmail composes one: SARA's text, then "Am ... schrieb ...:" and the original HTML in
 * an allowlisted blockquote (text part: ">"-quoted). Original inline bytes travel as
 * multipart/related; image tags stay outside the outgoing HTML allowlist. Text parts
 * are base64 because the original may hold 8-bit content and lines beyond the 998-octet limit.
 */
function buildQuotedReplyMime(
  input: BuildRfc822Input,
  quoted: QuotedOriginal
): string {
  const token = randomUUID()
  const mixedBoundary = `sara-mixed-${token}`
  const relatedBoundary = `sara-related-${token}`
  const altBoundary = `sara-alt-${token}`
  const headers = [
    `From: ${formatAddressHeader([input.from])}`,
    `To: ${formatAddressHeader(input.to)}`,
    input.cc.length ? `Cc: ${formatAddressHeader(input.cc)}` : null,
    input.bcc.length ? `Bcc: ${formatAddressHeader(input.bcc)}` : null,
    `Subject: ${encodeTextHeader(input.subject)}`,
    `Message-ID: ${input.messageId ?? `<${randomUUID()}@${input.from.email.split('@')[1]}>`}`,
    input.inReplyTo ? `In-Reply-To: ${input.inReplyTo}` : null,
    input.references?.length ? `References: ${input.references.join('\r\n ')}` : null,
    input.attemptKey ? `X-Sara-Attempt-Key: ${input.attemptKey}` : null,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
  ]
    .filter(Boolean)
    .join('\r\n')

  const textPart = (type: 'plain' | 'html', content: string) =>
    [
      `--${altBoundary}`,
      `Content-Type: text/${type}; charset="UTF-8"`,
      'Content-Transfer-Encoding: base64\r\n',
      base64Lines(Buffer.from(content, 'utf-8')),
    ].join('\r\n')

  const ownHtml = ownReplyHtml(input.bodyHtml, input.bodyText)
  const html = sanitizeEmailHtml(
    `${ownHtml}<br><p>${escapeHtml(quoted.attribution)}</p><blockquote>${quoted.html}</blockquote>`
  )
  const quotedText = quoted.text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => (line.startsWith('>') ? `>${line}` : line ? `> ${line}` : '>'))
    .join('\r\n')

  const alternative = [`Content-Type: multipart/alternative; boundary="${altBoundary}"\r\n`]
  if (input.bodyText) {
    alternative.push(
      textPart(
        'plain',
        `${input.bodyText.replace(/\r?\n/g, '\r\n')}\r\n\r\n${quoted.attribution}\r\n\r\n${quotedText}\r\n`
      )
    )
  }
  alternative.push(textPart('html', html))
  alternative.push(`--${altBoundary}--`)

  const parts: string[] = [`--${mixedBoundary}`]
  if (quoted.related.length) {
    parts.push(`Content-Type: multipart/related; boundary="${relatedBoundary}"\r\n`)
    parts.push(`--${relatedBoundary}`)
    parts.push(...alternative)
    for (const inline of quoted.related) {
      const name = inline.filename ? `; ${filenameParameter('name', inline.filename)}` : ''
      parts.push(`--${relatedBoundary}`)
      parts.push(
        `Content-Type: ${quoteHeader(inline.mime)}${name}`,
        'Content-Transfer-Encoding: base64',
        `Content-ID: <${quoteHeader(inline.contentId)}>`,
        `Content-Disposition: inline${inline.filename ? `; ${filenameParameter('filename', inline.filename)}` : ''}\r\n`
      )
      parts.push(base64Lines(inline.bytes))
    }
    parts.push(`--${relatedBoundary}--`)
  } else {
    parts.push(...alternative)
  }

  for (const attachment of input.attachments) {
    parts.push(`--${mixedBoundary}`)
    parts.push(
      `Content-Type: ${attachment.mime}; ${filenameParameter('name', attachment.filename)}`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; ${filenameParameter('filename', attachment.filename)}\r\n`
    )
    parts.push(base64Lines(attachment.bytes))
  }
  parts.push(`--${mixedBoundary}--`)

  return `${headers}\r\n\r\n${parts.join('\r\n')}\r\n`
}
