import { createHash } from 'node:crypto'
import type { EmailMessageSpeakerView } from './EmailMessageSpeakerView'

type Segment = EmailMessageSpeakerView['segments'][number]
export type EmailSpeakerMessage = {
  id: string
  from: { email: string | null; name: string | null }
  sent_at?: string | null
  effective_at?: string | null
  view: EmailMessageSpeakerView & { id?: string }
}
type Participant = {
  ref: string
  email: string | null
  name: string | null
  role: 'me' | 'counterpart' | null
  signature: { text: string; source: { message_ref: string; span: [number, number] } } | null
  links: Array<{ url: string; kind: Segment['links'][number]['kind']; owner: string }>
}
export const EMAIL_SPEAKER_SEGMENT_ENCODING = {
  columns: ['kind', 'author_ref', 'start_char', 'end_char', 'low?'],
  kinds: ['own_text', 'inline_reply'],
  selection: 'Authored ranges; context attribution in body_text/cards and complete detail segments',
  text_url_refs: 'pN.links[i] resolves an exact URL, zero-based index',
  coordinates: 'UTF-16 in joined detail segments[].text; full attribution in detail',
  confidence: 'omitted low means high; 1 means low',
} as const
export type EmailSpeakerLeanSegment = [
  kind: number,
  author_ref: string,
  start_char: number,
  end_char: number,
  low?: 1,
]
type DisplayGroup = {
  first: number
  last: number
  kind: Segment['kind']
  author: Segment['author']
  start: number
  end: number
  text: string
  low: boolean
  dates: Set<string>
  originals: Set<string>
  edited: boolean
  replyTargets: Set<number>
}
const messageRef = (id: string) => 'email_message:' + id
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const normalized = (text: string) => text.replace(/\s+/g, ' ').trim()
const label = (speaker: { email: string | null; name: string | null }) => {
  const name = speaker.name?.trim()
  return name && name.toLowerCase() !== speaker.email?.toLowerCase()
    ? name
    : speaker.email || 'Unknown author'
}

/** Coalesce only adjacent spans with the same kind and exact author address. Storage/detail keep
 * every original attribution decision; the reader needs one range rather than repeated word metadata. */
function displayGroups(segments: readonly Segment[]): DisplayGroup[] {
  const groups: DisplayGroup[] = []
  for (const segment of segments) {
    let group = groups.at(-1)
    if (
      !group ||
      group.kind !== segment.kind ||
      group.author.email !== segment.author.email ||
      group.end !== segment.start_char ||
      segment.kind === 'inline_reply'
    ) {
      group = {
        first: segment.index,
        last: segment.index,
        kind: segment.kind,
        author: segment.author,
        start: segment.start_char,
        end: segment.start_char,
        text: '',
        low: false,
        dates: new Set(),
        originals: new Set(),
        edited: false,
        replyTargets: new Set(),
      }
      groups.push(group)
    }
    group.last = segment.index
    group.end = segment.end_char
    group.text += segment.text
    group.low ||= segment.confidence === 'low'
    group.edited ||= Boolean(segment.edit)
    if (segment.sent_at) group.dates.add(segment.sent_at)
    if (segment.orig_message_id) group.originals.add(segment.orig_message_id)
    if (segment.reply_to_segment !== null) group.replyTargets.add(segment.reply_to_segment)
  }
  return groups
}

/** Pure Format F. References can name only input messages or text already displayed in this read.
 * Every display span maps to unchanged full detail segments; nothing is truncated or removed in storage. */
export function renderEmailSpeakerThread(
  messages: readonly EmailSpeakerMessage[],
  materializeSignatures = false
) {
  const available = new Map(
    messages.map((message, index) => [
      message.id,
      { message, number: index + 1, normalized: normalized(message.view.view_text) },
    ])
  )
  const groupsByMessage = messages.map((message) => displayGroups(message.view.segments))
  const participants = new Map<string, Participant>()
  const participant = (author: Segment['author']) => {
    const email = author.email?.trim().toLowerCase() || null
    const key = email ?? 'unknown'
    let value = participants.get(key)
    if (!value) {
      value = {
        ref: email ? 'p' + (participants.size + 1) : 'unknown',
        email,
        name: email ? author.name : null,
        role: email ? author.role : null,
        signature: null,
        links: [],
      }
      participants.set(key, value)
    } else if (!value.name && author.name && email) value.name = author.name
    return value
  }
  messages.forEach((message, messageIndex) => {
    for (const segment of message.view.segments) {
      const owner = participant(segment.author)
      for (const link of segment.links)
        if (
          !owner.links.some((existing) => existing.url === link.url && existing.kind === link.kind)
        )
          owner.links.push({ url: link.url, kind: link.kind, owner: owner.ref })
    }
    for (const group of groupsByMessage[messageIndex]) {
      const owner = participant(group.author)
      // Unknown sources are not one person and must never share an inferred signature.
      if (
        owner.email &&
        (group.kind === 'signature' || group.kind === 'quoted_signature') &&
        group.text.trim() &&
        (!owner.signature || group.text.trim().length > owner.signature.text.length)
      )
        owner.signature = {
          text: group.text.trim(),
          source: { message_ref: messageRef(message.id), span: [group.start, group.end] },
        }
    }
  })
  // These words are always printed in full, independently of history references: no cycles.
  const fullyDisplayed = groupsByMessage.flatMap((groups, i) =>
    groups
      .filter((group) => group.kind === 'own_text' || group.kind === 'inline_reply')
      .map((group) => ({ number: i + 1, text: normalized(group.text) }))
  )
  for (const participant of participants.values())
    if (materializeSignatures && participant.signature)
      fullyDisplayed.push({
        number:
          messages.findIndex(
            (message) => messageRef(message.id) === participant.signature!.source.message_ref
          ) + 1,
        text: normalized(participant.signature.text),
      })
  const shownQuotedText = new Map<string, { number: number }>()
  const shownMaterial: Array<{ number: number; text: string }> = []
  const rendered = messages.map((message, messageIndex) => {
    const groups = groupsByMessage[messageIndex]
    const sender = message.view.segments.find(
      (segment) =>
        segment.author.email && segment.author.email === message.from.email?.trim().toLowerCase()
    )?.author
    const out = [
      '## #' +
        (messageIndex + 1) +
        ' ' +
        label(message.from) +
        ' (' +
        (sender?.role ?? 'unknown') +
        ')',
    ]
    const references = new Set<string>()
    const datesShown = new Set<string>()
    const addRef = (value: string) => {
      if (!references.has(value)) {
        references.add(value)
        out.push(value)
      }
    }
    const inlineTargets = new Set(groups.flatMap((group) => [...group.replyTargets]))
    const lean: EmailSpeakerLeanSegment[] = []
    for (const group of groups) {
      const owner = participant(group.author)
      if (group.kind === 'own_text' || group.kind === 'inline_reply') {
        const compact: EmailSpeakerLeanSegment = [
          EMAIL_SPEAKER_SEGMENT_ENCODING.kinds.indexOf(group.kind),
          owner.ref,
          group.start,
          group.end,
        ]
        if (group.low) compact[4] = 1
        lean.push(compact)
      }
      const text = group.text.trim()
      if (!text) continue
      let displayText = text
      for (const target of owner.links
        .map((link, index) => ({ url: link.url, ref: '[' + owner.ref + '.links[' + index + ']]' }))
        .sort((a, b) => b.url.length - a.url.length))
        if (target.ref.length < target.url.length)
          displayText = displayText.split(target.url).join(target.ref)
      const dateKey = JSON.stringify([group.author.email, [...group.dates]])
      const date =
        (group.kind === 'quoted' || group.kind === 'unattributed_quote') &&
        group.dates.size &&
        !datesShown.has(dateKey)
          ? ' [' + [...group.dates].join('; ') + ']'
          : ''
      if (date) datesShown.add(dateKey)
      const prefix =
        '> ' + label(group.author) + date + (group.low ? ' (uncertain quote)' : '') + ': '
      if (group.kind === 'signature' || group.kind === 'quoted_signature') {
        if (owner.email) {
          addRef('[Signature ' + owner.ref + '; variants in this message detail]')
          continue
        }
        // Unattributed signature text is retained, never promoted into a named participant.
      } else if (group.kind === 'quote_header') {
        addRef('[Quote headers in this message detail]')
        continue
      } else if (group.kind === 'own_text') {
        out.push(displayText)
        continue
      } else if (group.kind === 'inline_reply') {
        out.push('-> ' + label(group.author) + ' (inline reply): ' + displayText)
        continue
      } else if (group.kind === 'system_banner') {
        out.push('[System banner] ' + displayText)
        continue
      }
      const isInlineContext = [...inlineTargets].some(
        (index) => index >= group.first && index <= group.last
      )
      const original = [...group.originals]
        .map((id) => available.get(id))
        .find(
          (candidate) =>
            candidate &&
            candidate.message.id !== message.id &&
            candidate.normalized.includes(normalized(text)) &&
            [...fullyDisplayed, ...shownMaterial].some(
              (item) => item.number === candidate.number && item.text.includes(normalized(text))
            )
        )
      const repeated =
        fullyDisplayed.find((item) => item.text.includes(normalized(text))) ??
        shownMaterial.find((item) => item.text.includes(normalized(text)))
      if ((original || repeated) && !isInlineContext) {
        const target = original?.number ?? repeated!.number
        const reference =
          prefix + '[' + (group.edited ? 'Edited quote; ' : '') + 'same text #' + target + ']'
        if (reference.length < prefix.length + text.length) {
          addRef(reference)
          continue
        }
      }
      // Full-text equality only. Current author/date stay explicit, so sharing text never asserts
      // that two unknown sources or two different authors are the same identity.
      const key = digest(text)
      const seen = shownQuotedText.get(key)
      const reference = prefix + '[Same quoted text as #' + seen?.number + '; detail]'
      if (seen && !isInlineContext && reference.length < prefix.length + text.length)
        out.push(reference)
      else {
        if (!seen) shownQuotedText.set(key, { number: messageIndex + 1 })
        shownMaterial.push({ number: messageIndex + 1, text: normalized(text) })
        out.push(prefix + (group.edited ? '[edited quote] ' : '') + displayText)
      }
    }
    return { id: message.id, speaker_text: out.join('\n\n'), segments: lean }
  })
  const last = messages.at(-1)
  const lastRole =
    last?.view.segments.find(
      (segment) =>
        segment.author.email && segment.author.email === last.from.email?.trim().toLowerCase()
    )?.author.role ?? 'unknown'
  const state = last
    ? 'STATE: latest in this stored read #' +
      messages.length +
      ': ' +
      label(last.from) +
      ' (' +
      lastRole +
      '); no later message here; open points: not assessed.'
    : 'STATE: no readable messages; open points: not assessed.'
  if (rendered.length) rendered[rendered.length - 1].speaker_text += '\n\n' + state
  return {
    participants: [...participants.values()].map((participant) => ({
      ...participant,
      signature: participant.signature
        ? {
            source: participant.signature.source,
            selection: 'richest' as const,
            ...(materializeSignatures ? { text: participant.signature.text } : {}),
          }
        : null,
      links: participant.links.map(({ owner, ...link }) => link),
    })),
    messages: rendered,
    state,
    segment_encoding: EMAIL_SPEAKER_SEGMENT_ENCODING,
  }
}

export function renderEmailSpeakerDetail(message: EmailSpeakerMessage): string {
  const rendered = renderEmailSpeakerThread([message], true)
  const cards = rendered.participants.map((participant) =>
    [
      participant.ref + ': ' + label(participant) + ' (' + (participant.role ?? 'unknown') + ')',
      ...(participant.signature ? ['Signature: ' + participant.signature.text] : []),
      ...participant.links.map((link) => link.kind + ': ' + link.url),
    ].join('\n')
  )
  return (
    'PARTICIPANTS:\n' +
    cards.join('\n\n') +
    '\n\n' +
    (rendered.messages[0]?.speaker_text ?? rendered.state)
  )
}
