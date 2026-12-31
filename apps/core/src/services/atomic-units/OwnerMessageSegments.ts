/** Character ranges containing text attributed to someone other than the message author. */
export interface ForeignSegment { start: number; end: number; reason: string }

const header = /^[ \t>*]*(?:Von|From|Gesendet|Sent|Datum|Date|An|To|Cc|Betreff|Subject|Antwort an|Reply-To)\**:[^\n]+$/gm
const forward = /^[ \t]*(?:-{3,}[^\n]*(?:Forwarded|Weitergeleitet|Original Message|Urspr)[^\n]*|_{8,}|Am .{6,80} schrieb .{2,80}:|On .{6,80} wrote:)[ \t]*$/gm
const closing = /^[ \t]*(?:LG|VG|MfG|GLG|BG|Mit freundlichen Grüßen|Mit besten Grüßen|Beste Grüße|Viele Grüße|Liebe Grüße|Schöne Grüße|Freundliche Grüße|Herzliche Grüße|Grüße|Gruß|Best|Best regards|Kind regards|Regards|Cheers|Sincerely|Thanks|Danke)(?![\p{L}\p{N}_])[ ,!.]*(?<n>[^\n]{0,40})$/gmu
const salutation = /^\s*(?:Hallo|Hi|Hey|Liebe[r]?|Sehr geehrte[rs]?|Guten (?:Tag|Morgen|Abend)|Dear|Hello)(?![\p{L}\p{N}_])[^\n]{0,60}[,!]\s*\n/u
const chat = /^[ \t]*\[?(?:\d{1,2}[./]\d{1,2}[./]\d{2,4},?[ T]+)?\d{1,2}:\d{2}(?::\d{2})?(?:[ ]?[AP]M)?\]?[ \t]*(?:-|–|—)?[ \t]*(?<n>[A-ZÄÖÜ][^\n:]{1,40}):[ \t]*\S/gm
const attribution = /^[ \t]*(?<h>#{1,6}[ \t]*)?(?:(?:Von|From)[ \t]+(?<n1>[^\n:]{2,40})|(?<n2>[A-ZÄÖÜ][^\n:]{1,40}?)[ \t]+(?:schrieb|schreibt|sagt|sagte|meint|antwortet|wrote|writes|says|said|replied))[ \t]*:[ \t]*$/gm
const norm = (s: string) => s.replace(/[*_`#>]/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
const words = (s: string) => [...s.matchAll(/[\p{L}\p{N}_]+/gu)].length
const matches = (s: string, pattern: RegExp) => [...s.matchAll(pattern)]
const paraEnd = (text: string, i: number) => { const m = /\n[ \t]*\n/.exec(text.slice(i)); return m ? i + m.index : text.length }
const mailEnd = (text: string, i: number) => { const m = matches(text, closing).find(x => x.index! >= i); return m ? paraEnd(text, m.index! + m[0].length) : text.length }

/** End-exclusive ranges of the content between paired quotation marks. */
export function closedQuoteSpans(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = []
  const pairs: Record<string, string> = { '„': '“”"', '“': '”', '«': '»', '»': '«', '"': '"' }
  for (let i = 0; i < text.length; i++) {
    const opening = text[i]!, ends = pairs[opening]
    if (!ends || (opening === '"' && i > 0 && !/[\s(\[{.,;:!?\-–—>]/.test(text[i-1]!))) continue
    let j = i + 1, depth = 0
    for (; j < text.length; j++) {
      const ch = text[j]!
      if (opening === '"' && ch === '"') {
        const nested = /[\s(\[]/.test(text[j-1]!) && j + 1 < text.length && !/[\s.,;:!?)\]\-–—]/.test(text[j+1]!)
        if (nested) depth++
        else if (depth) depth--
        else break
      } else if (opening !== '"' && ends.includes(ch)) break
    }
    if (j < text.length) { out.push([i + 1, j]); i = j }
  }
  return out
}

export function ownerForeignSegments(text: string, earlier: readonly string[], ownerNames: readonly (string | null | undefined)[]): ForeignSegment[] {
  const result: ForeignSegment[] = [], prior = earlier.map(norm), own = ownerNames.filter((n): n is string => Boolean(n)).map(norm)
  const isOwn = (name: string) => own.some(o => norm(name) === o || norm(name).startsWith(o + ' ') || o.startsWith(norm(name) + ' '))
  const add = (start: number, end: number, reason: string) => result.push({ start, end, reason })
  const fences = matches(text, /```[\s\S]*?```/g)
  for (const m of fences) add(m.index!, m.index! + m[0].length, 'fence')
  for (const m of matches(text, /^[ \t]*>[^\n]*$/gm)) add(m.index!, m.index! + m[0].length, 'blockquote')
  for (const m of matches(text, /<([A-Za-z][\w-]{1,30})(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g)) {
    const start = m.index! + m[0].indexOf('>') + 1; add(start, start + m[2]!.length, 'tag')
  }
  for (const m of matches(text, forward)) add(m.index!, mailEnd(text, m.index! + m[0].length), 'forward')
  const headers = matches(text, header)
  for (let k = 0; k < headers.length;) {
    let j = k
    while (j + 1 < headers.length && !text.slice(headers[j]!.index! + headers[j]![0].length, headers[j+1]!.index!).trim()) j++
    if (j > k) add(headers[k]!.index!, mailEnd(text, headers[j]!.index! + headers[j]![0].length), 'mail_header')
    k = j + 1
  }
  const chats = matches(text, chat)
  for (let i = 0; i < chats.length; i++) {
    const m = chats[i]!
    if (!isOwn(m.groups!.n!)) add(m.index!, Math.min(paraEnd(text, m.index! + m[0].length), chats[i+1]?.index ?? text.length), 'chat_export')
  }
  for (const m of matches(text, attribution)) {
    if (isOwn(m.groups!.n1 || m.groups!.n2 || '')) continue
    const start = m.index! + m[0].length
    const fence = fences.find(f => f.index! >= start && !text.slice(start, f.index!).trim())
    let end = text.length
    if (fence) end = fence.index! + fence[0].length
    else if (m.groups!.h) {
      const level = m.groups!.h!.trim().length, next = new RegExp(`^#{1,${level}}[ \\t]`, 'm').exec(text.slice(start))
      if (next) end = start + next.index
    } else { const next = /^[ \t]*(?:-{3,}|={3,}|\*{3,})[ \t]*$/m.exec(text.slice(start)); if (next) end = start + next.index }
    add(start, end, 'attribution')
  }
  const sal = salutation.exec(text)
  if (sal) {
    const closes = matches(text, closing).filter(m => m.index! >= sal[0].length), last = closes.at(-1)
    if (last) {
      const sig = (last.groups!.n || '').trim() || text.slice(last.index! + last[0].length).trim().split('\n')[0]!.trim()
      if (sig && !isOwn(sig) && words(sig) <= 5) add(0, paraEnd(text, text.indexOf(sig, last.index!) + sig.length), 'letter')
    }
  }
  for (const [a, b] of closedQuoteSpans(text)) {
    const q = text.slice(a, b), n = norm(q)
    if (words(q) >= 4 && n.length >= 20 && prior.some(e => e.includes(n.replace(/[.!?]+$/, '')))) add(a, b, 'quote_of_earlier')
    else if (words(q) >= 12) add(a, b, 'long_quote')
  }
  return result.sort((a, b) => a.start - b.start || a.end - b.end || a.reason.localeCompare(b.reason))
}

export function quoteInsideForeign(text: string, quote: string, segments: readonly ForeignSegment[]): boolean {
  if (!quote) return false
  const merged: Array<[number, number]> = []
  for (const { start, end } of [...segments].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const last = merged.at(-1)
    if (last && start <= last[1] + 2) last[1] = Math.max(last[1], end)
    else merged.push([start, end])
  }
  let i = text.indexOf(quote), found = false
  while (i >= 0) {
    found = true
    if (!merged.some(([a, b]) => a <= i && i + quote.length <= b + 2)) return false
    i = text.indexOf(quote, i + 1)
  }
  return found
}
