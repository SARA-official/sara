import {
  emailHtmlToText,
  ownEmailText,
  segmentEmail,
  type EmailSegmentInput,
} from '../../../EmailThreadSegmenter'

/**
 * Reduce a mail body to what its sender actually wrote in THIS message.
 *
 * The waiting rules (decision D3) must not read a question out of the quoted history or out of a
 * signature block: "Könnten Sie mir das schicken?" quoted under a one-line "Danke!" is not a new
 * request, and "Fragen? Rufen Sie an!" in a footer is nobody's obligation.
 *
 * Core cannot rely on the ingest flags for this: on the Demo mailbox `quoted_text_removed` is set
 * on 1,177 of 19,014 messages and `signature_removed` on 1,641, so the cleaning is redone here
 * for every message, deterministically and without a model.
 */

/** Shared source-aware projection: inline replies survive, quoted questions and signatures do not. */
export function stripQuotedAndSignature(
  raw: string | null | undefined,
  evidence: Pick<EmailSegmentInput, 'from' | 'originals'> = {}
): string {
  if (!raw) return ''
  return ownEmailText(
    segmentEmail({
      ...evidence,
      ...(/<(?:html|body|div|p|blockquote|span|br)\b/i.test(raw)
        ? { bodyHtml: raw }
        : { bodyText: raw }),
    })
  ).text
}

/** Compatibility export; HTML flattening belongs exclusively to the shared segmenter. */
export function htmlToText(html: string | null | undefined): string {
  return html ? emailHtmlToText(html) : ''
}

/** Subject without the reply/forward prefixes of both languages, e.g. `AW:`, `WG:`, `Re:`. */
export function stripSubjectPrefixes(subject: string | null | undefined): string {
  if (!subject) return ''
  let value = subject.trim()
  for (let guard = 0; guard < 12; guard++) {
    const next = value.replace(
      /^\s*(re|aw|antw|antwort|fwd?|wg|weiterleitung|sv|vs|tr|rif|res)\s*(\[\d+\])?\s*:\s*/i,
      ''
    )
    if (next === value) break
    value = next
  }
  return value.trim()
}

/** URLs and mail addresses carry `?` and `!` that say nothing about a request. */
export function withoutLinks(text: string): string {
  return text
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/www\.\S+/gi, ' ')
    .replace(/<[^\s<>@]+@[^\s<>@]+>/g, ' ')
    .replace(/[^\s<>@]+@[^\s<>@]+\.[a-z]{2,}/gi, ' ')
}
