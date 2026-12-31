// Own the quote grammar shared by the final presenter and the streaming boundary.
// Keep literal sources intact. A match can span more than one line.
export const presentationQuotes = /„[^“]*“|“[^”]*”|‘[^’]*’|«[^»]*»|"(?:\\.|[^"\\])*"|(?<![\p{L}\p{N}])'(?:\\.|[^'\\])*'(?![\p{L}\p{N}])/gu

// A later closing quote can retroactively protect a translated label. Find the first
// undecided span, including an unmatched outer quote around a completed inner one.
// The left boundary for apostrophes excludes contractions. A right boundary at the
// very end still needs the next character to rule out a word continuation.
const possibleOpening = /[„“‘«"]|(?<![\p{L}\p{N}])'/u

export function unsettledQuoteOffset(text: string): number {
  let offset = 0
  for (const match of text.matchAll(presentationQuotes)) {
    const start = match.index!
    const pending = text.slice(offset, start).search(possibleOpening)
    if (pending >= 0) return offset + pending
    offset = start + match[0].length
    if (offset === text.length && match[0].startsWith("'")) return start
  }
  const pending = text.slice(offset).search(possibleOpening)
  return pending < 0 ? text.length : offset + pending
}
