import { emailHtmlToText, rootEmailHtmlComments, normalizeOutgoingEmailBody, sanitizeEmailHtml, textToEmailHtml } from '../emailHtml'

export const SIGNATURE_START = '<!--sara-signature:start-->'
export const SIGNATURE_END = '<!--sara-signature:end-->'
function rootSignatureBlocks(html: string) {
  const result: Array<{ start: number; end: number; content: string }> = []
  let start: { start: number; end: number } | null = null
  for (const comment of rootEmailHtmlComments(html)) {
    if (comment.value === 'sara-signature:start' && !start) start = comment
    else if (comment.value === 'sara-signature:end' && start) {
      result.push({ start: start.start, end: comment.end,
        content: html.slice(start.end, comment.start) })
      start = null
    }
  }
  return result
}

/** Only top-level owned footer boundaries count; quoted messages keep their own signatures. */
export function draftSignatureHtml(html: string | null | undefined): string | null {
  return html ? rootSignatureBlocks(html)[0]?.content ?? null : null
}

/** Strip only the known footer when a legacy text editor echoes the saved plain alternative. */
export function draftTextWithoutSignature(text: string, previousHtml: string | null | undefined): string {
  const previous = draftSignatureHtml(previousHtml)
  if (!previous) return text
  const footer = emailHtmlToText(previous)
  if (footer && text.endsWith(`\n\n${footer}`)) return text.slice(0, -footer.length - 2)
  if (text === footer) return ''
  return text
}

/** Core owns initial insertion and account replacement; edits inside the marked block survive. */
export function applyDraftSignature<T extends { body_html: string | null; body_text: string | null }>(
  body: T, signatureHtml: string, replace = false
): T {
  let html = body.body_html ?? (body.body_text ? textToEmailHtml(body.body_text) : '')
  if (!replace && draftSignatureHtml(html) !== null) return normalizeOutgoingEmailBody({ ...body, body_html: html })
  for (const block of rootSignatureBlocks(html).reverse()) html = html.slice(0, block.start) + html.slice(block.end)
  const signature = sanitizeEmailHtml(signatureHtml).replaceAll(SIGNATURE_START, '').replaceAll(SIGNATURE_END, '')
  const combined = signature ? `${html}${SIGNATURE_START}${signature}${SIGNATURE_END}` : html
  return normalizeOutgoingEmailBody({ ...body, body_html: combined })
}

/** Restore an unchanged footer's marker after an editor serialized only its visible HTML. */
export function retainDraftSignatureMarker(html: string, previousHtml: string | null): string {
  if (draftSignatureHtml(html) !== null) return html
  const previous = draftSignatureHtml(previousHtml)
  return previous && html.endsWith(previous)
    ? `${html.slice(0, -previous.length)}${SIGNATURE_START}${previous}${SIGNATURE_END}` : html
}
