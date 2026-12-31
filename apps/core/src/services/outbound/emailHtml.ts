const allowed = new Set(['p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'ul', 'ol', 'li', 'a', 'blockquote', 'h1', 'h2', 'h3', 'hr', 'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th'])
const discarded = new Set(['script', 'style', 'iframe', 'object', 'embed', 'template', 'svg', 'math', 'noscript', 'head', 'title', 'textarea', 'xmp', 'plaintext'])
const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])
const rawTags = new Set(['script', 'style', 'iframe', 'noscript', 'title', 'textarea', 'xmp', 'plaintext'])
const blocks = new Set(['p', 'ul', 'ol', 'li', 'blockquote', 'h1', 'h2', 'h3', 'hr', 'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th'])
const selfClosingDiscard = (token: Token) => voidTags.has(token.value) ||
  (['svg', 'math'].includes(token.value) && /\/\s*$/.test(token.attributes ?? ''))
const signatureComments = new Set(['sara-signature:start', 'sara-signature:end'])
const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const namedEntities: Record<string, string> = {
  amp: '&', AMP: '&', lt: '<', LT: '<', gt: '>', GT: '>', quot: '"', QUOT: '"', apos: "'", nbsp: '\u00a0',
  copy: '©', reg: '®', euro: '€', pound: '£', yen: '¥', cent: '¢', sect: '§', para: '¶',
  ndash: '–', mdash: '—', hellip: '…', laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  auml: 'ä', Auml: 'Ä', ouml: 'ö', Ouml: 'Ö', uuml: 'ü', Uuml: 'Ü', szlig: 'ß',
}
/** Unknown named references stay literal and their ampersand is escaped on output. */
function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+;?|#\d+;?|[a-z][a-z0-9]+;)/gi, (reference, entity: string) => {
    const value = entity.replace(/;$/, '')
    if (!value.startsWith('#')) return namedEntities[value] ?? reference
    const point = value[1]?.toLowerCase() === 'x' ? parseInt(value.slice(2), 16) : Number(value.slice(1))
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : '\ufffd'
  })
}
type Token = { kind: 'text' | 'comment' | 'start' | 'end'; value: string; start: number; end: number; attributes?: string }

/** A lexical scanner, not a browser parser: input markup is never emitted as output. */
function* tokenize(html: string): Generator<Token> {
  let offset = 0, rawTag: string | null = null
  while (offset < html.length) {
    if (rawTag) {
      // Raw discarded content may contain arbitrary quotes and '<' characters. Only its
      // own closing tag ends it; never let those bytes participate in attribute scanning.
      const closing = new RegExp(`</${rawTag}\\s*>`, 'ig')
      closing.lastIndex = offset
      const match = closing.exec(html)
      const end = match?.index ?? html.length
      if (end > offset) yield { kind: 'text', value: html.slice(offset, end), start: offset, end }
      if (!match) return
      offset = closing.lastIndex
      yield { kind: 'end', value: rawTag, start: end, end: offset }
      rawTag = null
      continue
    }
    const start = offset
    if (html[offset] !== '<') {
      const next = html.indexOf('<', offset)
      offset = next < 0 ? html.length : next
      yield { kind: 'text', value: html.slice(start, offset), start, end: offset }
      continue
    }
    if (html.startsWith('<!--', offset)) {
      const end = html.indexOf('-->', offset + 4)
      offset = end < 0 ? html.length : end + 3
      yield { kind: 'comment', value: html.slice(start + 4, end < 0 ? html.length : end), start, end: offset }
      continue
    }
    if (!/^<\/?[a-z]|^<!|^<\?/i.test(html.slice(offset, offset + 3))) {
      offset++
      yield { kind: 'text', value: '<', start, end: offset }
      continue
    }
    let quote = '', end = offset + 1
    for (; end < html.length; end++) {
      const character = html[end]!
      if (quote) { if (character === quote) quote = '' }
      else if (character === '"' || character === "'") quote = character
      else if (character === '>') break
    }
    if (end === html.length) {
      yield { kind: 'text', value: html.slice(offset), start, end }
      return
    }
    offset = end + 1
    const raw = html.slice(start, offset)
    const closing = /^<\/([a-z][a-z0-9:-]*)\s*>$/i.exec(raw)
    if (closing) { yield { kind: 'end', value: closing[1]!.toLowerCase(), start, end: offset }; continue }
    const opening = /^<([a-z][a-z0-9:-]*)(?=[\s/>])([\s\S]*)>$/i.exec(raw)
    if (opening) {
      const tag = opening[1]!.toLowerCase()
      yield { kind: 'start', value: tag, attributes: opening[2], start, end: offset }
      if (rawTags.has(tag)) rawTag = tag
    }
    // Declarations and malformed tag-shaped input cannot contribute output markup.
  }
}
function attributes(source: string): Map<string, string> {
  const result = new Map<string, string>()
  let offset = 0
  while (offset < source.length) {
    while (/\s/.test(source[offset] ?? '') && offset < source.length) offset++
    if (offset === source.length || /^\/\s*$/.test(source.slice(offset))) break
    const name = /^[^\s=<>"'`/]+/.exec(source.slice(offset))?.[0]
    if (!name) break
    offset += name.length
    while (/\s/.test(source[offset] ?? '') && offset < source.length) offset++
    let value = ''
    if (source[offset] === '=') {
      offset++
      while (/\s/.test(source[offset] ?? '') && offset < source.length) offset++
      const quote = source[offset]
      if (quote === '"' || quote === "'") {
        const end = source.indexOf(quote, ++offset)
        if (end < 0) break
        value = source.slice(offset, end); offset = end + 1
      } else {
        value = /^[^\s<>"'`]+/.exec(source.slice(offset))?.[0] ?? ''
        offset += value.length
      }
    }
    if (!result.has(name.toLowerCase())) result.set(name.toLowerCase(), decode(value))
  }
  return result
}
function safeHref(value: string): string | null {
  if (/[\u0000-\u0020\u007f]/.test(value) || !/^(https?:\/\/|mailto:)/i.test(value)) return null
  try { return ['http:', 'https:', 'mailto:'].includes(new URL(value).protocol) ? value : null }
  catch { return null }
}
function outputAttributes(tag: string, source: string): string {
  const input = attributes(source), output: string[] = []
  const href = tag === 'a' ? safeHref(input.get('href') ?? '') : null
  if (href) output.push(`href="${escape(href)}"`)
  if (tag === 'td' || tag === 'th') {
    for (const name of ['colspan', 'rowspan']) {
      const value = input.get(name)?.trim() ?? ''
      if (/^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value))) output.push(`${name}="${Number(value)}"`)
    }
    const scope = input.get('scope')?.toLowerCase()
    if (tag === 'th' && scope && ['row', 'col', 'rowgroup', 'colgroup'].includes(scope)) output.push(`scope="${scope}"`)
  }
  const styles = input.get('style')?.split(';').map(part => part.trim()) ?? []
  const alignment = styles
    .filter(part => /^text-align\s*:\s*(left|center|right|justify)$/i.test(part)).at(-1)
  const safeStyles: string[] = []
  if (alignment) safeStyles.push(`text-align: ${alignment.split(':')[1]!.trim().toLowerCase()}`)
  const margin = tag === 'p' ? styles
    .map(part => /^margin\s*:\s*0\s+0\s+(0|8|16)px\s+0$/i.exec(part)).filter(Boolean).at(-1) : null
  if (margin) safeStyles.push(`margin:0 0 ${margin[1]}px 0`)
  if (safeStyles.length) output.push(`style="${safeStyles.join('; ')}"`)
  return output.length ? ` ${output.join(' ')}` : ''
}

/** Rebuild balanced markup from allowlisted tokens and attributes; never pass input through. */
export function sanitizeEmailHtml(html: string): string {
  const output: string[] = [], stack: string[] = [], suppressed: string[] = []
  const close = (index: number) => { while (stack.length > index) output.push(`</${stack.pop()!}>`) }
  for (const token of tokenize(html)) {
    if (suppressed.length) {
      const current = suppressed.at(-1)!
      if (token.kind === 'end' && token.value === current) suppressed.pop()
      else if (!rawTags.has(current) && token.kind === 'start' && discarded.has(token.value) && !selfClosingDiscard(token)) suppressed.push(token.value)
      continue
    }
    if (token.kind === 'text') { output.push(escape(decode(token.value))); continue }
    if (token.kind === 'comment') {
      if (signatureComments.has(token.value)) output.push(`<!--${token.value}-->`)
      continue
    }
    if (token.kind === 'start' && discarded.has(token.value)) {
      if (!selfClosingDiscard(token)) suppressed.push(token.value)
      continue
    }
    if (!allowed.has(token.value)) continue
    if (token.kind === 'end') {
      const index = stack.lastIndexOf(token.value)
      if (index >= 0) close(index)
      continue
    }
    // Avoid browser-implied paragraph/list/link closes changing the reconstructed structure.
    if (blocks.has(token.value)) { const paragraph = stack.lastIndexOf('p'); if (paragraph >= 0) close(paragraph) }
    if (token.value === 'li') {
      const previous = stack.lastIndexOf('li'), list = Math.max(stack.lastIndexOf('ul'), stack.lastIndexOf('ol'))
      if (previous > list) close(previous)
    }
    if (token.value === 'tr') {
      const previous = stack.lastIndexOf('tr'), table = stack.lastIndexOf('table')
      if (previous > table) close(previous)
    }
    if (token.value === 'td' || token.value === 'th') {
      const previous = Math.max(stack.lastIndexOf('td'), stack.lastIndexOf('th'))
      const row = Math.max(stack.lastIndexOf('tr'), stack.lastIndexOf('table'))
      if (previous > row) close(previous)
    }
    if (token.value === 'a') { const previous = stack.lastIndexOf('a'); if (previous >= 0) close(previous) }
    output.push(`<${token.value}${outputAttributes(token.value, token.attributes ?? '')}>`)
    if (!voidTags.has(token.value)) stack.push(token.value)
  }
  close(0)
  return output.join('')
}

/** Source locations of exact root comments, used only for Core's owned signature footer. */
export function rootEmailHtmlComments(html: string): Array<{ value: string; start: number; end: number }> {
  const stack: string[] = [], suppressed: string[] = [], result: Array<{ value: string; start: number; end: number }> = []
  for (const token of tokenize(html)) {
    if (suppressed.length) {
      const current = suppressed.at(-1)!
      if (token.kind === 'end' && token.value === current) suppressed.pop()
      else if (!rawTags.has(current) && token.kind === 'start' && discarded.has(token.value) && !selfClosingDiscard(token)) suppressed.push(token.value)
      continue
    }
    if (token.kind === 'start' && discarded.has(token.value)) {
      if (!selfClosingDiscard(token)) suppressed.push(token.value)
      continue
    }
    if (token.kind === 'comment' && stack.length === 0 && signatureComments.has(token.value)) result.push(token)
    if (token.kind === 'start' && !voidTags.has(token.value)) stack.push(token.value)
    if (token.kind === 'end') { const index = stack.lastIndexOf(token.value); if (index >= 0) stack.splice(index) }
  }
  return result
}

/** Deterministic plain alternative, including list numbering and link targets. */
export function emailHtmlToText(html: string): string {
  const output: string[] = [], lists: Array<{ tag: string; ordinal: number }> = [], links: Array<string | null> = []
  const tableRows: number[] = [], cellStarts: number[] = []
  const emptyParagraphs = new Set<number>()
  let paragraphStart: number | null = null
  let tableCellDepth = 0
  const newline = () => { if (!output.at(-1)?.endsWith('\n')) output.push('\n') }
  for (const token of tokenize(sanitizeEmailHtml(html))) {
    if (token.kind === 'text') { output.push(decode(token.value)); continue }
    if (token.kind === 'comment') continue
    const open = token.kind === 'start', tag = token.value
    if (tag === 'p' && !tableCellDepth) {
      if (open) paragraphStart = output.length
      else {
        if (paragraphStart !== null && !output.slice(paragraphStart).join('').trim()) {
          output.splice(paragraphStart)
          emptyParagraphs.add(output.length)
          output.push('\n')
          paragraphStart = null
          continue
        }
        paragraphStart = null
      }
    }
    if (tag === 'tr') {
      if (open) tableRows.push(0)
      else tableRows.pop()
      newline()
    } else if (tag === 'td' || tag === 'th') {
      if (open) {
        if ((tableRows.at(-1) ?? 0) > 0) output.push(' | ')
        if (tableRows.length) tableRows[tableRows.length - 1] = (tableRows.at(-1) ?? 0) + 1
        cellStarts.push(output.length)
        tableCellDepth++
      } else {
        const start = cellStarts.pop()
        if (start !== undefined) output.push(output.splice(start).join('').trim())
        tableCellDepth = Math.max(0, tableCellDepth - 1)
      }
    } else if (tag === 'table' || tag === 'caption') newline()
    else if (tag === 'ul' || tag === 'ol') {
      if (open) { lists.push({ tag, ordinal: 0 }); newline() }
      else { lists.pop(); newline() }
    } else if (tag === 'li') {
      if (open) {
        const list = lists.at(-1)
        if (list) list.ordinal++
        newline()
        output.push(`${'  '.repeat(Math.max(0, lists.length - 1))}${list?.tag === 'ol' ? `${list.ordinal}. ` : '- '}`)
      } else newline()
    } else if (tag === 'a') {
      if (open) links.push(attributes(token.attributes ?? '').get('href') ?? null)
      else { const href = links.pop(); if (href) output.push(` (${href})`) }
    } else if (tag === 'br' && open) output.push('\n')
    else if (tag === 'hr' && open) output.push('\n---\n')
    else if (['p', 'blockquote', 'h1', 'h2', 'h3'].includes(tag)) output.push(tableCellDepth ? ' ' : '\n\n')
  }
  // Count authored empty paragraphs inside each separator before collapsing structural breaks.
  // Two filled paragraphs keep one blank line; n empty paragraphs keep n blank lines.
  const blankOffsets: number[] = []
  let offset = 0, blankIndex = 0
  for (const [index, part] of output.entries()) {
    if (emptyParagraphs.has(index)) blankOffsets.push(offset)
    offset += part.length
  }
  return output.join('').replace(/\n{3,}/g, (run, start: number) => {
    while ((blankOffsets[blankIndex] ?? Infinity) < start) blankIndex++
    let blanks = 0
    while ((blankOffsets[blankIndex] ?? Infinity) < start + run.length) { blanks++; blankIndex++ }
    return '\n'.repeat(Math.max(2, blanks + 1))
  }).replace(/[\t ]+\n/g, '\n').trim()
}

/** SARA produces text; paragraph/line-break markup and escaping are always owned by Core. */
export function textToEmailHtml(text: string): string {
  return text.replace(/\r\n?/g, '\n').split('\n\n')
    .map(paragraph => `<p>${paragraph.trim() ? escape(paragraph).replace(/\n/g, '<br>') : '&nbsp;'}</p>`).join('')
}

export function normalizeOutgoingEmailBody<T extends { body_html?: string | null; body_text?: string | null }>(body: T, paragraphSpacing?: 0 | 8 | 16): T {
  if (body.body_html == null) return body
  let html = sanitizeEmailHtml(body.body_html)
    .replace(/<p(\s[^>]*)?>(?:\s|&nbsp;|<br>)*<\/p>/g, '<p$1>&nbsp;</p>')
  if (paragraphSpacing !== undefined) {
    html = html.replace(/<p(?: style="([^"]*)")?>/g, (_tag, styles: string | undefined) => {
      const alignment = styles?.split(';').map(part => part.trim()).find(part => part.startsWith('text-align:'))
      return `<p style="${alignment ? `${alignment}; ` : ''}margin:0 0 ${paragraphSpacing}px 0">`
    })
  }
  return { ...body, body_html: html, body_text: emailHtmlToText(html) }
}
