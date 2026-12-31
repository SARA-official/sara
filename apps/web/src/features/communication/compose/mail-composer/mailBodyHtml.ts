/**
 * Pure helpers between the stored mail body and the editor. Core owns the final allowlist
 * (`apps/core/src/services/outbound/emailHtml.ts`) and re-sanitizes every save; these helpers only
 * keep the editor's input and output inside it.
 */

const SIGNATURE_START = '<!--sara-signature:start-->'
const SIGNATURE_END = '<!--sara-signature:end-->'
const SIGNATURE_OPEN = '<div data-sara-signature="">'
const SIGNATURE_CLOSE = '</div>'

const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** Same shape as Core's `textToEmailHtml`: blank line = paragraph, single newline = <br>. */
export function plainToHtml(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n\n')
    .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`)
    .join('')
}

/**
 * Core marks its owned signature footer with two HTML comments. The editor schema has no comments,
 * so the footer travels through the editor as a wrapper node and is turned back into the exact
 * markers on the way out. Anything but one ordered start/end pair is treated as plain markup.
 */
export function signatureMarkersToNode(html: string): string {
  const start = html.indexOf(SIGNATURE_START)
  const end = html.indexOf(SIGNATURE_END)
  const single =
    start >= 0 &&
    end > start &&
    html.indexOf(SIGNATURE_START, start + 1) < 0 &&
    html.indexOf(SIGNATURE_END, end + 1) < 0
  const bare = single ? html : html.split(SIGNATURE_START).join('').split(SIGNATURE_END).join('')
  return single ? bare.replace(SIGNATURE_START, SIGNATURE_OPEN).replace(SIGNATURE_END, SIGNATURE_CLOSE) : bare
}

export function signatureNodeToMarkers(html: string): string {
  const start = html.indexOf(SIGNATURE_OPEN)
  if (start < 0) return html
  const end = html.indexOf(SIGNATURE_CLOSE, start + SIGNATURE_OPEN.length)
  if (end < 0) return html
  return (
    html.slice(0, start) +
    SIGNATURE_START +
    html.slice(start + SIGNATURE_OPEN.length, end) +
    SIGNATURE_END +
    html.slice(end + SIGNATURE_CLOSE.length)
  )
}

/** A link target Core's allowlist accepts: http, https or mailto only. Bare input gets a scheme. */
export function normalizeLinkUrl(input: string): string | null {
  const value = input.trim()
  if (!value || /[\u0000- \u007f]/.test(value)) return null
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(value)
    ? value
    : /^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(value)
      ? `mailto:${value}`
      : `https://${value}`
  if (!/^(https?:\/\/|mailto:)/i.test(candidate)) return null
  try {
    return ['http:', 'https:', 'mailto:'].includes(new URL(candidate).protocol) ? candidate : null
  } catch {
    return null
  }
}

export const isAllowedLinkUrl = (url: string) => normalizeLinkUrl(url) === url.trim()

/**
 * Whether the draft holds anything the owner or SARA wrote: Core's signature footer, tags and spaces
 * are not text (the same line Core draws before it chooses to write or to revise).
 */
export function hasWrittenText(html: string | null, text: string): boolean {
  if (html === null) return text.trim().length > 0
  const start = html.indexOf(SIGNATURE_START)
  const end = html.indexOf(SIGNATURE_END)
  const written = start >= 0 && end > start ? html.slice(0, start) + html.slice(end + SIGNATURE_END.length) : html
  return written.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim().length > 0
}
