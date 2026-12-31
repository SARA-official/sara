import { createHash } from 'node:crypto'
import type { SegmentedEmail } from './EmailThreadSegmenter'

type Speaker = {
  email: string | null
  name: string | null
  role: 'me' | 'counterpart' | null
  contact_ref: string | null
}
const hash = (text: string) => createHash('sha256').update(text).digest('hex')

/** Immutable visible coordinates use JavaScript UTF-16, just like existing evidence spans. */
export function projectEmailSpeakerView(
  segmented: SegmentedEmail,
  context: {
    addressRoles: ReadonlyMap<string, 'own' | 'test_sender'>
    contactRefs?: ReadonlyMap<string, string | null>
  }
) {
  const speaker = (author: { email: string | null; name: string | null }): Speaker => {
    const email = author.email?.trim().toLowerCase() || null
    return {
      email,
      name: author.name,
      role: !email ? null : context.addressRoles.get(email) === 'own' ? 'me' : 'counterpart',
      contact_ref: email ? (context.contactRefs?.get(email) ?? null) : null,
    }
  }
  let offset = 0
  const segments = segmented.segments.map((segment, index) => {
    const start = offset
    offset += segment.text.length
    const owner = speaker(segment.author)
    return {
      index,
      kind: segment.kind,
      start_char: start,
      end_char: offset,
      text: segment.text,
      text_hash: hash(segment.text),
      author: owner,
      sent_at: segment.sent_at,
      via:
        segment.attribution_method === 'diff'
          ? ('diff' as const)
          : segment.attribution_method === 'history'
            ? ('history' as const)
            : segment.kind === 'quote_header' || segment.header
              ? ('header' as const)
              : segment.attribution_method === 'html'
                ? ('html' as const)
                : ('history' as const),
      confidence: segment.confidence,
      orig_message_id: segment.original_message_id ?? null,
      source_start: segment.source_start,
      source_end: segment.source_end,
      quoted: segment.quoted,
      links: segment.links.map((link) => ({
        ...link,
        offset: segment.text.includes(link.url) ? start + segment.text.indexOf(link.url) : null,
        owner,
      })),
      reply_to_segment: segment.reply_to_segment ?? null,
      edit: segment.edit ?? null,
    }
  })
  const view_text = segmented.segments.map((segment) => segment.text).join('')
  return {
    view_text,
    view_hash: hash(view_text),
    segments_version: segmented.version,
    source_kind: segmented.source_kind,
    segments_hash: hash(JSON.stringify(segments)),
    segments,
  }
}
export type EmailMessageSpeakerView = ReturnType<typeof projectEmailSpeakerView>

/** Append a corrected generation from stored spans; never parse or rewrite the source text. */
export function remapEmailSpeakerViewRoles(
  view: EmailMessageSpeakerView,
  addressRoles: ReadonlyMap<string, 'own' | 'test_sender'>
): EmailMessageSpeakerView {
  const remap = (author: Speaker): Speaker => ({
    ...author,
    role: !author.email || !addressRoles.has(author.email.trim().toLowerCase()) ? author.role
      : addressRoles.get(author.email.trim().toLowerCase()) === 'own' ? 'me' : 'counterpart',
  })
  const segments = view.segments.map(segment => ({
    ...segment,
    author: remap(segment.author),
    links: segment.links.map(link => ({ ...link, owner: remap(link.owner) })),
  }))
  return { ...view, segments, segments_hash: hash(JSON.stringify(segments)) }
}

/** Shared integrity check before stored spans become reader text, chunks or knowledge evidence. */
export function validateEmailSpeakerView(view: EmailMessageSpeakerView): boolean {
  if (hash(view.view_text) !== view.view_hash) return false
  let end = 0
  for (const [index, segment] of view.segments.entries()) {
    if (
      segment.index !== index ||
      segment.start_char !== end ||
      !Number.isInteger(segment.end_char) ||
      segment.end_char < end ||
      segment.end_char > view.view_text.length
    )
      return false
    const text = view.view_text.slice(segment.start_char, segment.end_char)
    if (segment.text !== text || hash(text) !== segment.text_hash) return false
    end = segment.end_char
  }
  return end === view.view_text.length
}
