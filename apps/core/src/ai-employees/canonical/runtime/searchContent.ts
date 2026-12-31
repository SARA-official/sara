/** Every sign a reader takes for a new line. A quote that misses one lets stored text open a heading of its own. */
export const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/
// Signs without a picture. Newsletters and receipts repeat them by the hundred to push text out of a preview.
const padded = /[\u034f\u00ad\u180e\u200b\u200c\u2060-\u2064\u2800\u3164\ufeff](?:[^\S\r\n]*[\u034f\u00ad\u180e\u200b\u200c\u2060-\u2064\u2800\u3164\ufeff]){2,}/g
/** Text without padding: chains of invisible signs, very wide gaps, blanks at the end of a line and more than one
 * empty line. No visible sign changes. */
export const unpadded = (text: string) => text.replace(padded, ' ').split(LINE_BREAK)
  .map(line => line.trimEnd().replace(/[^\S\r\n]{12,}/g, '    ')).join('\n').replace(/\n{3,}/g, '\n\n')
/** Stored text as a quote. Every line carries the mark, so none can open a heading of its own. */
export const quoteLines = (text: string) => searchContent(unpadded(text).replace(/^\n+/, '').trimEnd()).split(LINE_BREAK).map(line => '> ' + line).join('\n')
// Consume the entire switch command so no executable fragment is left in the prose.
const locations = /(?<![\p{L}\p{N}_./-])(?:touch[ \t]+)?(?:file:\/\/)?\/root\/[\p{L}\p{N}_+@%~./-]+(?<!\.)(?::\d+(?::\d+)?)?/giu

// A closing bracket or sentence mark after the address belongs to the text around it.
const address = /(\bhttps?:\/\/(?:\([^\s<>"'`\\()]*\)|[^\s<>"'`\\)])*(?:\([^\s<>"'`\\()]*\)|[^\s<>"'`\\).,;:!?\]*]))/gi

/** Shown whole when nothing in it is masked. Otherwise the link is only named, so that the user can still be told that
 * it exists and where: next to the numbered source that contains it. */
function shownAddress(url: string, hashes: RegExp) {
  const rest = url.replace(/^https?:\/\//i, '')
  if (hideIdentifiers(rest, hashes) === rest) return url
  // Only a complete host name is shown. A part of it would name another place.
  const host = /^(?:[^/?#]*@)?([\p{L}\p{N}._-]+)(?=[/?#]|:\d{1,5}(?:[/?#]|$)|$)/iu.exec(rest)?.[1]
  return host && hideIdentifiers(host, hashes) === host
    ? '[link to ' + host + ', open it in the original]' : '[link, open it in the original]'
}

// A chat title is what the user reads in the chat list, so a short commit or job number in it
// stays readable and the heading matches its source card. Addresses and full hashes stay hidden.
export const visibleTitle = (text: string) => searchContent(text, /\b(?=[a-f0-9]*[a-f])[a-f0-9]{12,}\b/gi)

// Keep technical identity outside the model-facing text. Source text stays unchanged for evidence checks.
// An address is never half replaced.
export function searchContent(text: string, hashes = /\b(?=[a-f0-9]*[a-f])(?:[a-f0-9]{12,}|(?=[a-f0-9]*\d)[a-f0-9]{8,11})\b/gi) {
  return text.split(address).map((part, i) => i % 2 ? shownAddress(part, hashes) : hideIdentifiers(part.replace(locations, value =>
    !/^touch\s/i.test(value) ? '[local path]' : value.endsWith('/AUS') ? '[local off switch]' : '[local file marker]'), hashes)).join('')
}

function hideIdentifiers(text: string, hashes: RegExp) {
  return text
    .replace(/\bpg_stat_statements\s+query[_ ]?id\s*[:=]?\s*-?\d+\b/gi, 'database statement')
    .replace(/\bv1\.[a-z0-9_-]+\.[a-z0-9_-]{43}(?![a-z0-9_-])/gi, '[continuation]')
    .replace(/\bchat_(?:thread|message):[a-f0-9-]+/gi, '[reference]')
    // A quoted historical call is text, never an address in the new turn.
    .replace(/"tool_use_id"\s*:\s*"[^"\r\n]*"/gi, '[prior tool call]')
    .replace(/\bbroker_reference_N\b/gi, 'short reference')
    .replace(/\b(?:(?:broker|record)_[a-z_]+_\d+|pg_[a-f0-9]{32}|(?:asset|art|rev)_[a-z0-9]{12,})\b/gi, '[reference]')
    .replace(/\b(?:[a-z][a-z0-9_]*:)?[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\b/gi, '[reference]')
    .replace(hashes, '[reference]')
    .replace(/\b(?:(?:source|address|canonical_meaning|evidence_set|source_set)_hash|source_ref|source_index|unit_id|thread_id|user_id|tenant_id|object_id|knowledge_citations|semantic_fingerprint|continuation_token)\b/gi, 'reference')
}
