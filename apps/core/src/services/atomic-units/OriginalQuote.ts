const wordCharacter = /[\p{L}\p{M}\p{N}]/u, digit = /\p{N}/u, sign = /[-+\u00b1\u2212\u2013]/u

/** The text in lower case and without whitespace; for each code unit its place in the text and whether whitespace stood before it. */
function withoutWhitespace(text: string): { letters: string; places: number[]; spaced: boolean[] } {
  const places: number[] = [], spaced: boolean[] = []
  let letters = '', place = 0, gap = false
  for (const character of text) {
    if (/\s/u.test(character)) gap = true
    else {
      const lower = character.toLowerCase()
      letters += lower.length === character.length ? lower : character
      for (let unit = 0; unit < character.length; unit++) {
        places.push(place + unit)
        spaced.push(gap && unit === 0)
      }
      gap = false
    }
    place += character.length
  }
  return { letters, places, spaced }
}

/** Where whitespace may neither appear nor vanish: inside words and numbers, behind a sign, between two numbers. */
function fixedBoundaries(letters: string): number[] {
  const characters = [...letters], numberFollows: boolean[] = [], fixed: number[] = []
  for (let index = characters.length - 1; index >= 0; index--) {
    const character = characters[index]!
    numberFollows[index] = wordCharacter.test(character) ? digit.test(character) : numberFollows[index + 1] ?? false
  }
  let place = 0, previous = '', previousWord = ''
  for (const [index, character] of characters.entries()) {
    if (previous && ((wordCharacter.test(previous) && wordCharacter.test(character)) ||
      (sign.test(previous) && digit.test(character)) || (digit.test(previousWord) && numberFollows[index]))) fixed.push(place)
    if (wordCharacter.test(character)) previousWord = character
    previous = character
    place += character.length
  }
  return fixed
}

/** A place inside a longer word or number is not the quoted one. */
function insideLongerWord(content: string, start: number, end: number): boolean {
  const text = content.slice(start, end), before = content.slice(Math.max(0, start - 3), start), after = content.slice(end, end + 3)
  return (/^[\p{L}\p{M}\p{N}]/u.test(text) && /[\p{L}\p{M}\p{N}]$/u.test(before)) || (/^\p{N}/u.test(text) && /\p{N}[.,]$/u.test(before)) ||
    (/[\p{L}\p{M}\p{N}]$/u.test(text) && /^[\p{L}\p{M}\p{N}]/u.test(after)) || (/\p{N}$/u.test(text) && /^[.,]\p{N}/u.test(after))
}

/**
 * The source's own text for a quote a model copied, or undefined when the source does not hold it.
 * Capitals and the whitespace beside punctuation may differ, if exactly one place fits. Words, numbers,
 * punctuation and negations have to match: whitespace may neither appear nor vanish between two word
 * characters, behind the sign of a number, or anywhere between two numbers ("10 20" is not "1020",
 * "10, 20" is not "10,20"). A place inside a longer word or number does not fit either.
 */
export function originalQuote(content: string, quote: string): string | undefined {
  if (!quote.trim()) return undefined
  if (content.includes(quote)) return quote
  const source = withoutWhitespace(content), wanted = withoutWhitespace(quote), fixed = fixedBoundaries(wanted.letters)
  let found: string | undefined
  for (let at = source.letters.indexOf(wanted.letters); at >= 0; at = source.letters.indexOf(wanted.letters, at + 1)) {
    if (fixed.some(boundary => source.spaced[at + boundary] !== wanted.spaced[boundary])) continue
    const start = source.places[at]!, end = source.places[at + wanted.letters.length - 1]! + 1
    if (insideLongerWord(content, start, end)) continue
    if (found !== undefined) return undefined
    found = content.slice(start, end)
  }
  return found
}

/** Split only at clause-ending punctuation; keep German ordinal and abbreviation periods intact. */
export function splitPredecessorText(text: string): string[] {
  const parts: string[] = []
  let start = 0
  for (const match of text.matchAll(/(?<=[.!?;])\s+/gu)) {
    const end = match.index ?? 0
    const prior = text.slice(start, end).trimEnd().split(/\s+/u)
    const last = prior.at(-1) ?? ''
    const previous = prior.at(-2) ?? ''
    const next = text.slice(end + match[0].length)
    const punctuation = text[end - 1]
    const nextToken = next.match(/^\s*([^\s.!?;]+)/u)?.[1] ?? ''
    const nextWord = nextToken.toLocaleLowerCase('de')
    const month = /^(januar|februar|märz|april|mai|juni|juli|august|september|oktober|november|dezember)$/u.test(nextWord)
    const ordinalDate = punctuation === '.' && /^\d{1,2}\.$/u.test(last) && month
    const dottedDate = punctuation === '.' && /^\d{1,2}\.\d{1,2}\.$/u.test(last)
    const spacedDateDay = punctuation === '.' && /^\d{1,2}\.$/u.test(last) && /^\s*\d{1,2}\.\s+\d{4}\b/u.test(next)
    const spacedDateMonth = punctuation === '.' && /^\d{1,2}\.$/u.test(last) && /^\d{1,2}\.$/u.test(previous) && /^\s*\d{4}\b/u.test(next)
    const ordinal = punctuation === '.' && /^\d+\.$/u.test(last) && /^[a-zäöüß]/u.test(nextToken)
    const abbreviation = punctuation === '.' && /^[A-ZÄÖÜ]\.$/u.test(last) && /^[a-zäöü]\.$/u.test(previous)
    const initialBeforeInitial = punctuation === '.' && /^[a-zäöü]\.$/u.test(last) && /^\s*[A-ZÄÖÜ]\./u.test(next)
    if (ordinal || ordinalDate || dottedDate || spacedDateDay || spacedDateMonth || abbreviation || initialBeforeInitial) continue
    parts.push(text.slice(start, end).trim())
    start = end + match[0].length
  }
  parts.push(text.slice(start).trim())
  return parts.filter(Boolean)
}
