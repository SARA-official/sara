import { decodeHtmlEntities } from '../utils/decodeHtmlEntities'

export const EMAIL_SEGMENTS_VERSION = 3
export type EmailSegmentAuthor = { email: string | null; name: string | null }
export type EmailSegmentLink = {
  url: string
  kind: 'booking' | 'linkedin' | 'website' | 'phone'
}
export type EmailThreadSegment = {
  kind:
    | 'own_text'
    | 'quoted'
    | 'inline_reply'
    | 'signature'
    | 'quoted_signature'
    | 'quote_header'
    | 'unattributed_quote'
    | 'system_banner'
  author: EmailSegmentAuthor
  sent_at: string | null
  text: string
  /** Exact, contiguous original source range. Joining source_text reconstructs the input byte for byte. */
  source_text: string
  source_start: number
  source_end: number
  links: EmailSegmentLink[]
  confidence: 'high' | 'low'
  attribution_confidence: 'high' | 'low'
  attribution_method: 'diff' | 'html' | 'heuristic' | 'history'
  quoted: boolean
  header?: string
  reply_to_segment?: number
  original_message_id?: string
  edit?: 'modified' | 'shortened'
}
export type EmailSegmentOriginal = {
  id: string
  author: EmailSegmentAuthor
  sentAt?: string | null
  bodyHtml?: string | null
  bodyText?: string | null
}
export type EmailSegmentInput = {
  bodyHtml?: string | null
  bodyText?: string | null
  from?: EmailSegmentAuthor
  sentAt?: string | null
  originals?: readonly EmailSegmentOriginal[]
}
export type SegmentedEmail = {
  version: number
  source_kind: 'html' | 'text'
  segments: EmailThreadSegment[]
}

const UNKNOWN: EmailSegmentAuthor = { email: null, name: null }
const SIGNATURE =
  /^\s*(?:--|—|__+|(?:mit (?:freundlichen|besten)|viele|beste|liebe|herzliche|freundliche) gr(?:ü|ue)(?:ß|ss)e[n]?|(?:best|kind|warm) regards|sincerely|cheers|thanks|thank you|regards|best|danke(?: dir)?(?: und)? (?:lg|liebe gr(?:ü|ue)(?:ß|ss)e)|vg|lg|mfg|bg)\s*[,!.]?\s*$/i
const MOBILE_SIGNATURE = /^\s*(?:sent from my |gesendet von meinem )/i
const ATTRIBUTION =
  /^\s*(?:am\s.+\bschrieb\b.*|on\s.+\bwrote\b.*|.+\bschrieb\s+am\b.*|.+\bhat am\s.+\bgeschrieben\b.*):?\s*$/i
const SEPARATOR =
  /^\s*(?:-{2,}\s*(?:urspr(?:ü|ue)ngliche nachricht|original message|weitergeleitete nachricht|forwarded message)\s*-{2,}|_{5,})\s*$/i
const HEADER = /^\s*(?:von|from):\s*/i
const HEADER_FIELD =
  /^\s*(?:von|from|gesendet|sent|datum|date|empfangen|received|an|to|cc|betreff|subject):/i
const BLOCK = /^(?:p|div|tr|li|h[1-6]|blockquote|table|hr)$/i

function author(email: string | null | undefined, name?: string | null): EmailSegmentAuthor {
  return { email: email?.trim().toLowerCase() || null, name: name?.trim() || null }
}

/** The only HTML-to-text path for ingestion and attention. Offsets retain even tags, CSS and comments. */
function project(source: string, html: boolean) {
  let text = ''
  const rawOffsets: number[] = []
  const quote: boolean[] = []
  const inline: boolean[] = []
  const signature: boolean[] = []
  const quoteContainer: Array<number | null> = []
  let containerSequence = 0
  type Frame = {
    tag: string
    quote: boolean
    inline: boolean
    signature: boolean
    hidden: boolean
    quoteContainer: number | null
  }
  const stack: Frame[] = []
  let openingOffset: number | null = null
  let stickyQuote = false
  const add = (value: string, start: number, end: number) => {
    const current = stack[stack.length - 1]
    for (let i = 0; i < value.length; i++) {
      rawOffsets.push(
        i === 0 && openingOffset !== null
          ? openingOffset
          : start + Math.floor(((end - start) * i) / value.length)
      )
      openingOffset = null
      quote.push(Boolean(current?.quote || stickyQuote))
      inline.push(Boolean(current?.inline))
      signature.push(Boolean(current?.signature))
      quoteContainer.push(current?.quoteContainer ?? null)
    }
    text += value
  }
  if (!html) {
    for (let i = 0; i < source.length; i++) add(source[i], i, i + 1)
  } else {
    const tokens = /<!--[\s\S]*?-->|<![^>]*>|<\/?[a-zA-Z][^>]*>|[^<]+|</g
    for (const match of source.matchAll(tokens)) {
      const raw = match[0]
      const start = match.index!
      const tagMatch = /^<(\/?)([a-z][\w:-]*)\b/i.exec(raw)
      if (!tagMatch) {
        if (raw.startsWith('<!')) continue
        if (stack[stack.length - 1]?.hidden) continue
        for (const part of raw.matchAll(/&(?:#x[0-9a-f]+|#\d+|[a-z][a-z\d]+);|[^&]+|&/gi)) {
          const offset = start + part.index!
          add(decodeHtmlEntities(part[0]).replace(/\u00a0/g, ' '), offset, offset + part[0].length)
        }
        continue
      }
      const tag = tagMatch[2].toLowerCase()
      if (tagMatch[1]) {
        if (BLOCK.test(tag) && !stack[stack.length - 1]?.hidden)
          add('\n', start, start + raw.length)
        const index = stack.map((frame) => frame.tag).lastIndexOf(tag)
        if (index >= 0) stack.splice(index)
        continue
      }
      if (tag === 'body') {
        const headIndex = stack.map((frame) => frame.tag).lastIndexOf('head')
        if (headIndex >= 0) stack.splice(headIndex)
      }
      if (openingOffset === null) openingOffset = start
      const parent = stack[stack.length - 1]
      const quoted =
        /\b(?:gmail_quote|replyfwdmessage|divRplyFwdMsg|appendonsend)\b/i.test(raw) ||
        tag === 'blockquote'
      if (/\b(?:divRplyFwdMsg|replyfwdmessage|appendonsend)\b/i.test(raw)) stickyQuote = true
      const background = /background(?:-color)?\s*:\s*([^;"']+)/i
        .exec(raw)?.[1]
        .trim()
        .toLowerCase()
      // White/transparent canvas styles are not an inline answer. Original diff takes precedence below.
      const highlighted =
        tag === 'mark' ||
        (/^(?:span|font)$/.test(tag) &&
          Boolean(
            background &&
            !/^(?:transparent|inherit|initial|none|white|black|#fff(?:fff)?|#000(?:000)?|rgba?\(\s*255\s*,\s*255\s*,\s*255(?:\s*,\s*[01])?\s*\))$/i.test(
              background
            )
          )) ||
        /\b(?:inline[-_ ]reply|reply[-_ ]inline)\b/i.test(raw)
      // Mail clients show a linked image's alt text when images are blocked.
      if (tag === 'img' && !parent?.hidden && stack.some((frame) => frame.tag === 'a')) {
        const attributes = raw.slice(tagMatch[0].length).matchAll(
          /(?:^|\s)([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
        )
        const alt = [...attributes].find((attribute) => attribute[1].toLowerCase() === 'alt')
        const altText = decodeHtmlEntities(alt?.[2] ?? alt?.[3] ?? alt?.[4] ?? '').replace(/\u00a0/g, ' ').trim()
        if (altText) add(altText + ' ', start, start + raw.length)
      }
      if (tag === 'br' || tag === 'hr') add('\n', start, start + raw.length)
      if (
        !/^(?:br|hr|img|meta|link|input|wbr|area|base|embed|source)$/i.test(tag) &&
        !/\/\s*>$/.test(raw)
      ) {
        stack.push({
          tag,
          quote: Boolean(parent?.quote || quoted),
          inline: Boolean(parent?.inline || highlighted),
          signature: Boolean(
            parent?.signature || /\b(?:gmail_signature|moz-signature|signature)\b/i.test(raw)
          ),
          quoteContainer:
            parent?.quoteContainer ?? (tag === 'blockquote' ? ++containerSequence : null),
          hidden: Boolean(parent?.hidden || tag === 'script' || tag === 'style' || tag === 'head'),
        })
      }
    }
  }
  rawOffsets.push(source.length)
  return { text, rawOffsets, quote, inline, signature, quoteContainer }
}

export function emailHtmlToText(html: string): string {
  return project(html, true).text
}

function headerAuthor(header: string): EmailSegmentAuthor {
  const fromLine = header.split('\n')[0]
  const email = /[\w.!#$%&'*+/=?^`{|}~-]+@[\w.-]+\.[a-z]{2,}/i.exec(fromLine)?.[0]
  if (!email) return UNKNOWN
  let name = fromLine.replace(/^\s*(?:von|from):\s*/i, '')
  name = name
    .slice(0, name.indexOf(email))
    .replace(/[<>\[\]"'\n]/g, '')
    .trim()
  // Gmail/Apple attribution lines put the date before the author's name; never guess that name.
  return author(email, /^(?:am |on )/i.test(name) ? null : name)
}

function headerDate(header: string): string | null {
  const value =
    /^\s*(?:gesendet|sent|datum|date|empfangen|received):\s*(.+)$/im.exec(header)?.[1] ??
    /(?:am|on)\s+(.+?)(?:\s+(?:schrieb|wrote|geschrieben)\b)/i.exec(header)?.[1]
  if (!value) return null
  // Retain unparseable/local dates verbatim, rather than inventing a time zone.
  if (!/(?:\b(?:GMT|UTC)\b|[+-]\d{2}:?\d{2}\b|T[\d:.]+Z\s*$)/i.test(value)) return value.trim()
  const timestamp = Date.parse(value)
  return Number.isNaN(timestamp) ? value.trim() : new Date(timestamp).toISOString()
}

function links(text: string, raw: string): EmailSegmentLink[] {
  const found = new Map<string, EmailSegmentLink>()
  const values = [
    ...Array.from(raw.matchAll(/\bhref\s*=\s*["']([^"']+)["']/gi), (m) => decodeHtmlEntities(m[1])),
    ...Array.from(text.matchAll(/(?:https?:\/\/|www\.)[^\s<>]+|tel:[+\d(). -]+/gi), (m) =>
      m[0].replace(/[.,;)]*$/, '')
    ),
  ]
  for (const phone of text.matchAll(/(?:\+\d[\d ()/.-]{6,}\d)/g))
    values.push(`tel:${phone[0].replace(/[^+\d]/g, '')}`)
  for (const url of values) {
    if (!/^(?:https?:\/\/|www\.|tel:)/i.test(url)) continue
    found.set(url, {
      url,
      kind: /^tel:/i.test(url)
        ? 'phone'
        : /bookwithme|calendly|bookings|cal\.com\//i.test(url)
          ? 'booking'
          : /(?:^|\.)linkedin\.com\//i.test(url.replace(/^https?:\/\//i, ''))
            ? 'linkedin'
            : 'website',
    })
  }
  return [...found.values()]
}

type Word = { value: string; start: number; end: number }
function words(text: string): Word[] {
  return Array.from(text.matchAll(/[\p{L}\p{M}\p{N}_]+[.,;:!?]?|[^\s>]/gu), (match) => ({
    value: match[0],
    start: match.index!,
    end: match.index! + match[0].length,
  }))
}

type Match = { a: number; b: number; size: number }
/** Matching phrase anchors, then recurse through gaps. Never call a replacement an insertion.
 * Four-word anchors avoid punctuation/repeated single words being mistaken for evidence of authorship.
 */
function matchingPhrases(a: Word[], b: Word[]): Match[] {
  const result: Match[] = []
  const recurse = (a0: number, a1: number, b0: number, b1: number) => {
    const width = Math.min(4, a1 - a0, b1 - b0)
    if (width < 2) return
    const positions = new Map<string, number[]>()
    for (let i = a0; i <= a1 - width; i++) {
      const key = a
        .slice(i, i + width)
        .map((word) => word.value)
        .join('\u0000')
      const list = positions.get(key) ?? []
      list.push(i)
      positions.set(key, list)
    }
    let best: Match | null = null
    for (let j = b0; j <= b1 - width; j++) {
      const key = b
        .slice(j, j + width)
        .map((word) => word.value)
        .join('\u0000')
      for (const i of positions.get(key) ?? []) {
        // A repeated template is not evidence for a particular occurrence.
        if (best && Math.min(a1 - i, b1 - j) <= best.size) continue
        let size = width
        while (i + size < a1 && j + size < b1 && a[i + size].value === b[j + size].value) size++
        if (!best || size > best.size) best = { a: i, b: j, size }
      }
    }
    if (!best) return
    recurse(a0, best.a, b0, best.b)
    result.push(best)
    recurse(best.a + best.size, a1, best.b + best.size, b1)
  }
  recurse(0, a.length, 0, b.length)
  return result
}

type Label = Pick<
  EmailThreadSegment,
  | 'kind'
  | 'author'
  | 'sent_at'
  | 'confidence'
  | 'attribution_method'
  | 'quoted'
  | 'header'
  | 'original_message_id'
  | 'edit'
>

export function segmentEmail(input: EmailSegmentInput): SegmentedEmail {
  const html = Boolean(input.bodyHtml?.trim())
  const source = (html ? input.bodyHtml : input.bodyText) || ''
  const p = project(source, html)
  const sender = input.from ? author(input.from.email, input.from.name) : UNKNOWN
  const labels: Label[] = new Array(p.text.length)
  let quoted = false
  let quotedAuthor = UNKNOWN
  let sentAt: string | null = input.sentAt ?? null
  let inSignature = false
  let currentHeader: string | undefined
  let structuralQuoteSeen = false
  let lastQuoteContainer: number | null = null
  let pendingExternalHeader = false
  const headerPositions = new Set<number>()
  const systemPositions = new Set<number>()
  const lines = Array.from(p.text.matchAll(/[^\n]*(?:\n|$)/g)).filter((m) => m[0].length)
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex]
    const start = line.index!
    const value = line[0]
    const isHeader = HEADER.test(value) || ATTRIBUTION.test(value)
    const isSeparator = SEPARATOR.test(value)
    const structuralQuote = p.quote.slice(start, start + value.length).some(Boolean)
    const container = p.quoteContainer.slice(start, start + value.length).find((id) => id !== null)
    if (container !== undefined) {
      if (
        lastQuoteContainer !== null &&
        container !== lastQuoteContainer &&
        !pendingExternalHeader
      ) {
        // Independent sibling quotes have independent authors. A header before THIS container is
        // valid; a header inside an earlier sibling is not evidence for this one.
        quotedAuthor = UNKNOWN
        sentAt = null
        currentHeader = undefined
        inSignature = false
        quoted = true
      }
      lastQuoteContainer = container
      pendingExternalHeader = false
    }
    const lineQuoted = structuralQuote || /^\s*(?:>|\|\s*>)/.test(value)
    if (isHeader || isSeparator) {
      for (let i = start; i < start + value.length; i++) headerPositions.add(i)
      quoted = true
      inSignature = false
      if (isHeader) {
        pendingExternalHeader = container === undefined
        let head = value
        for (let next = lineIndex + 1; next < lines.length; next++) {
          if (!lines[next][0].trim()) {
            if (head.split('\n').length > 16) break
            continue
          }
          if (!HEADER_FIELD.test(lines[next][0])) break
          head += lines[next][0]
          for (let i = lines[next].index!; i < lines[next].index! + lines[next][0].length; i++)
            headerPositions.add(i)
        }
        quotedAuthor = headerAuthor(head)
        sentAt = headerDate(head)
        currentHeader = head
      }
    }
    // A closed blockquote can be followed by the sender's own answer.
    if (html && quoted && !structuralQuote && structuralQuoteSeen && !isHeader && !isSeparator) {
      currentHeader = undefined
      quotedAuthor = UNKNOWN
      structuralQuoteSeen = false
      quoted = false
      inSignature = false
      sentAt = input.sentAt ?? null
    }
    if (structuralQuote) structuralQuoteSeen = true
    if (lineQuoted && !quoted) {
      quoted = true
      sentAt = null
      inSignature = false
    }
    const isSystemBanner =
      /^\s*(?:\[?(?:external(?: email)?|externe (?:e-mail|nachricht))\]?\s*[:–-]|caution:\s*this email originated from outside|you (?:don['’]t|do not) often get email from|learn why this is important|sie erhalten (?:nicht oft|selten) e-mails von)/i.test(
        value
      )
    if (isSystemBanner) for (let i = start; i < start + value.length; i++) systemPositions.add(i)
    if (SIGNATURE.test(value) || MOBILE_SIGNATURE.test(value)) inSignature = true
    for (let i = start; i < start + value.length; i++) {
      const inline =
        quoted &&
        p.inline[i] &&
        !inSignature &&
        !p.signature[i] &&
        !isHeader &&
        !HEADER_FIELD.test(value)
      const owner = inline || !quoted ? sender : quotedAuthor
      const known = Boolean(owner.email)
      labels[i] = {
        kind: isSystemBanner
          ? 'system_banner'
          : inline
            ? 'inline_reply'
            : inSignature || p.signature[i]
              ? 'signature'
              : quoted && known
                ? 'quoted'
                : 'own_text',
        author: quoted && !known && !inline ? UNKNOWN : owner,
        sent_at: inline ? (input.sentAt ?? null) : sentAt,
        confidence: known ? 'high' : 'low',
        attribution_method: html ? 'html' : 'heuristic',
        quoted: quoted && !inline,
        ...(currentHeader && quoted ? { header: currentHeader } : {}),
      }
    }
  }

  // Use the stored own original before HTML hints. Replacements retain original authorship and an edit marker.
  const originals = (input.originals ?? []).map((original) => {
    // An original is itself a conversation. Copied historical highlights retain THAT segment's speaker.
    const parsed = segmentEmail({
      bodyHtml: original.bodyHtml,
      bodyText: original.bodyText,
      from: original.author,
      sentAt: original.sentAt,
    })
    const originalWords: (Word & { owner: EmailThreadSegment })[] = []
    let offset = 0
    for (const segment of parsed.segments) {
      for (const word of words(segment.text))
        originalWords.push({
          ...word,
          start: offset + word.start,
          end: offset + word.end,
          owner: segment,
        })
      offset += segment.text.length
    }
    return {
      ...original,
      words: originalWords,
      normalized: originalWords.map((word) => word.value).join(' '),
    }
  })
  const diffWithoutQuoteMarker = originals.length > 0 && !labels.some((label) => label.quoted)
  for (let start = 0; start < labels.length; ) {
    if (!diffWithoutQuoteMarker && !labels[start].quoted && labels[start].kind !== 'inline_reply') {
      start++
      continue
    }
    const header = labels[start].header
    let end = diffWithoutQuoteMarker ? labels.length : start + 1
    while (
      end < labels.length &&
      labels[end].header === header &&
      (labels[end].quoted || labels[end].kind === 'inline_reply')
    )
      end++
    const current = words(p.text.slice(start, end))
    const quotedEmail = labels.slice(start, end).find((label) => label.quoted && label.author.email)
      ?.author.email
    // RFC/thread-selected originals are stronger evidence than a flattened/misleading quote header.
    // A single container may include more than one speaker, so never filter original evidence by that header.
    let chosen:
      | { original: (typeof originals)[number]; matches: Match[]; score: number }
      | undefined
    for (const original of originals) {
      // Without a quote marker, the sender's own earlier mail is not evidence of a quotation.
      if (diffWithoutQuoteMarker && original.author.email?.trim().toLowerCase() === sender.email) continue
      const matches = matchingPhrases(original.words, current)
      const score = matches.reduce((total, match) => total + match.size, 0)
      if (score >= (quotedEmail ? 4 : 8) && (!chosen || score > chosen.score))
        chosen = { original, matches, score }
    }
    if (chosen) {
      const { original, matches } = chosen
      const mark = (
        from: number,
        to: number,
        inline: boolean,
        edit?: 'modified' | 'shortened',
        owner?: EmailThreadSegment
      ) => {
        for (let i = start + from; i < start + to; i++) {
          labels[i] = {
            ...labels[i],
            kind: inline
              ? 'inline_reply'
              : ['signature', 'quoted_signature'].includes(owner?.kind ?? labels[i].kind)
                ? 'signature'
                : 'quoted',
            author: inline
              ? sender
              : (owner?.author ?? author(original.author.email, original.author.name)),
            sent_at: inline
              ? (input.sentAt ?? null)
              : ((labels[i].quoted && labels[i].author.email === owner?.author.email
                  ? labels[i].sent_at
                  : null) ??
                owner?.sent_at ??
                original.sentAt ??
                null),
            quoted: !inline,
            confidence: edit || (!inline && !owner?.author.email) ? 'low' : 'high',
            attribution_method: 'diff',
            original_message_id: original.id,
            ...(edit ? { edit } : {}),
          }
        }
      }
      for (let index = 0; index < matches.length; index++) {
        const match = matches[index]
        const last = current[match.b + match.size - 1].end
        for (let wordIndex = 0; wordIndex < match.size; wordIndex++) {
          const from = current[match.b + wordIndex].start
          const to = wordIndex + 1 === match.size ? last : current[match.b + wordIndex + 1].start
          mark(from, to, false, undefined, original.words[match.a + wordIndex].owner)
        }
        const next = matches[index + 1]
        if (next) {
          const nextStart = current[next.b].start
          const originalGap = next.a - (match.a + match.size)
          const inserted = next.b > match.b + match.size
          const before = original.words[match.a + match.size - 1].owner
          const after = original.words[next.a].owner
          const ownBodyAnchor = (owner: EmailThreadSegment) =>
            !owner.quoted &&
            owner.kind !== 'signature' &&
            owner.author.email === original.author.email?.toLowerCase()
          const gapText = p.text.slice(start + last, start + nextStart)
          const meaningfulInsertion =
            /[\p{L}\p{N}]/u.test(gapText) &&
            !HEADER_FIELD.test(gapText) &&
            !ATTRIBUTION.test(gapText) &&
            !SEPARATOR.test(gapText)
          const gapLines = gapText.split(/\r?\n/).filter((line) => line.trim())
          const explicitlyQuoted =
            gapLines.length > 0 && gapLines.every((line) => /^\s*(?:>|\|\s*>)/.test(line))
          const signatureOnly = labels
            .slice(start + last, start + nextStart)
            .every((label, i) => !gapText[i]?.trim() || label.kind === 'signature')
          // A difference in historical quotations, transport fields or a footer is not a new reply.
          const gapWords = words(gapText)
          const historyCopy = gapWords.length
            ? originals.find((candidate) =>
                (' ' + candidate.normalized + ' ').includes(
                  ' ' + gapWords.map((word) => word.value).join(' ') + ' '
                )
              )
            : undefined
          const inline =
            inserted &&
            originalGap === 0 &&
            ownBodyAnchor(before) &&
            !after.quoted &&
            after.author.email === original.author.email?.toLowerCase() &&
            meaningfulInsertion &&
            !explicitlyQuoted &&
            !signatureOnly &&
            !historyCopy
          mark(
            last,
            nextStart,
            inline,
            originalGap > 0
              ? inserted
                ? 'modified'
                : 'shortened'
              : inserted && !inline
                ? 'modified'
                : undefined,
            before
          )
          if (inserted && historyCopy) {
            const historyIndex = historyCopy.words.findIndex((word, index) =>
              gapWords.every((gap, j) => historyCopy.words[index + j]?.value === gap.value)
            )
            const historicalOwner = historyCopy.words[historyIndex]?.owner
            if (historicalOwner)
              for (let i = start + last; i < start + nextStart; i++) {
                labels[i] = {
                  ...labels[i],
                  kind:
                    historicalOwner.kind === 'signature' ||
                    historicalOwner.kind === 'quoted_signature'
                      ? 'signature'
                      : 'quoted',
                  author: historicalOwner.author,
                  sent_at: historicalOwner.sent_at,
                  quoted: true,
                  confidence: historicalOwner.confidence,
                  attribution_method: 'history',
                  original_message_id: historyCopy.id,
                }
              }
          }
          if (inserted && originalGap === 0 && explicitlyQuoted) {
            // Missing original content is not evidence that the reply author wrote an explicit quotation.
            for (let i = start + last; i < start + nextStart; i++) {
              labels[i] = {
                ...labels[i],
                kind: 'own_text',
                author: UNKNOWN,
                confidence: 'low',
                quoted: true,
              }
            }
          }
        }
      }
      const firstMatch = matches[0]
      if (firstMatch.a > 0) {
        const prefix = p.text.slice(start, start + current[firstMatch.b].start)
        const content = Array.from(prefix.matchAll(/[^\n]+(?:\n|$)/g)).find(
          (line) =>
            line[0].trim() &&
            !HEADER_FIELD.test(line[0]) &&
            !ATTRIBUTION.test(line[0]) &&
            !SEPARATOR.test(line[0])
        )
        if (content) mark(content.index!, prefix.length, false, 'modified', original.words[0].owner)
        else {
          const first = current[firstMatch.b]
          mark(first.start, first.end, false, 'shortened', original.words[firstMatch.a].owner)
        }
      }
      const lastMatch = matches[matches.length - 1]
      if (lastMatch.a + lastMatch.size < original.words.length) {
        const last = current[lastMatch.b + lastMatch.size - 1]
        const tail = p.text.slice(start + last.end, end)
        if (tail.trim())
          mark(
            last.end,
            end - start,
            false,
            'modified',
            original.words[lastMatch.a + lastMatch.size].owner
          )
        else
          mark(
            last.start,
            last.end,
            false,
            'shortened',
            original.words[lastMatch.a + lastMatch.size - 1].owner
          )
      }
      // A trailing difference alone cannot distinguish a new reply from copied history/footer.
      // Preserve it as uncertain instead of attributing it to the outer sender.
      if (
        lastMatch.a + lastMatch.size === original.words.length &&
        lastMatch.b + lastMatch.size < current.length
      ) {
        const tailStart = start + current[lastMatch.b + lastMatch.size - 1].end
        for (let i = tailStart; i < end; i++) {
          if (!labels[i].quoted) continue
          labels[i] = {
            ...labels[i],
            kind: 'own_text',
            author: UNKNOWN,
            confidence: 'low',
            attribution_method: 'diff',
            quoted: true,
          }
        }
      }
    }
    start = end
  }

  // Prefer an author's stored own words over a later original's inferred historical copy.
  // Real reply chains can carry the same paragraph beneath a misleading older quote header.
  const currentWords = words(p.text)
  for (const original of originals) {
    const direct = original.words.filter(
      (word) =>
        !word.owner.quoted && word.owner.author.email === original.author.email?.toLowerCase()
    )
    for (const match of matchingPhrases(direct, currentWords)) {
      for (let wordIndex = 0; wordIndex < match.size; wordIndex++) {
        const word = currentWords[match.b + wordIndex]
        const to =
          wordIndex + 1 === match.size ? word.end : currentWords[match.b + wordIndex + 1].start
        const owner = direct[match.a + wordIndex].owner
        for (let i = word.start; i < to; i++) {
          if (!labels[i].quoted && labels[i].kind !== 'inline_reply') continue
          if (labels[i].author.email === owner.author.email) continue
          labels[i] = {
            ...labels[i],
            kind: ['signature', 'quoted_signature'].includes(owner.kind) ? 'signature' : 'quoted',
            author: owner.author,
            sent_at: owner.sent_at ?? original.sentAt ?? null,
            quoted: true,
            confidence: 'high',
            attribution_method: 'diff',
            original_message_id: original.id,
          }
        }
      }
    }
  }

  // A highlight is a hint, not proof of a new assertion. Headers and signatures stay explicit.
  for (let i = 0; i < labels.length; i++) {
    const label = labels[i]
    if (headerPositions.has(i)) label.kind = 'quote_header'
    else if (systemPositions.has(i)) {
      label.kind = 'system_banner'
      label.author = UNKNOWN
      label.confidence = 'low'
    } else if (label.kind === 'signature' && label.quoted) label.kind = 'quoted_signature'
    else if (label.kind === 'inline_reply' && label.attribution_method !== 'diff') {
      label.kind = 'unattributed_quote'
      label.author = UNKNOWN
      label.confidence = 'low'
      label.quoted = true
    } else if (label.quoted && !label.author.email) label.kind = 'unattributed_quote'
  }

  const segments: EmailThreadSegment[] = []
  const sameLabel = (a: Label, b: Label) =>
    a.kind === b.kind &&
    a.author.email === b.author.email &&
    a.author.name === b.author.name &&
    a.sent_at === b.sent_at &&
    a.confidence === b.confidence &&
    a.attribution_method === b.attribution_method &&
    a.quoted === b.quoted &&
    a.header === b.header &&
    a.original_message_id === b.original_message_id &&
    a.edit === b.edit
  for (let start = 0; start < labels.length; ) {
    let end = start + 1
    while (end < labels.length && sameLabel(labels[end], labels[start])) end++
    const sourceStart = start === 0 ? 0 : p.rawOffsets[start]
    const sourceEnd = end === labels.length ? source.length : p.rawOffsets[end]
    const text = p.text.slice(start, end)
    const raw = source.slice(sourceStart, sourceEnd)
    const segment: EmailThreadSegment = {
      ...labels[start],
      text,
      source_text: raw,
      source_start: sourceStart,
      source_end: sourceEnd,
      attribution_confidence: labels[start].confidence,
      links: links(text, raw),
    }
    if (segment.kind === 'inline_reply') {
      for (let i = segments.length - 1; i >= 0; i--) {
        if (segments[i].kind === 'quoted') {
          segment.reply_to_segment = i
          break
        }
      }
    }
    segments.push(segment)
    start = end
  }
  if (!segments.length && source) {
    segments.push({
      kind: 'own_text',
      author: sender,
      sent_at: input.sentAt ?? null,
      text: '',
      source_text: source,
      source_start: 0,
      source_end: source.length,
      links: [],
      confidence: 'low',
      attribution_confidence: 'low',
      attribution_method: html ? 'html' : 'heuristic',
      quoted: false,
    })
  }
  return { version: EMAIL_SEGMENTS_VERSION, source_kind: html ? 'html' : 'text', segments }
}

/** Own body projection. Removed flags describe this projection, never the preserved source/segments. */
export function ownEmailText(result: SegmentedEmail): {
  text: string
  quotedTextRemoved: boolean
  signatureRemoved: boolean
} {
  return {
    text: result.segments
      .filter(
        (segment) =>
          (segment.kind === 'own_text' && !segment.quoted) || segment.kind === 'inline_reply'
      )
      .map((segment) => segment.text)
      .join('')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
    quotedTextRemoved: result.segments.some(
      (segment) => segment.quoted && Boolean(segment.text.trim())
    ),
    signatureRemoved: result.segments.some(
      (segment) =>
        (segment.kind === 'signature' || segment.kind === 'quoted_signature') &&
        Boolean(segment.text.trim())
    ),
  }
}
