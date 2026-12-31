// Passage selection for the same two-pass judge used by knowledge search.
// Only already authorized, absent originals enter the index. A passage is for
// ranking, never a substitute for the complete original returned by the reader.
import type { Original } from './compactedTurns'

type Candidate = { id: string; text: string; vector: number[] | null }
const words = (value: string) => value.toLowerCase().normalize('NFC').match(/[\p{L}\p{N}]+/gu) ?? []
const stem = (word: string) => Array.from(word).slice(0, 6).join('')

// BM25 over the whole set, once for parts and once for overlapping passages.
// Repeated words in long results should not drown out an exact short match.
function scores(texts: string[], terms: Set<string>) {
  const frequency = new Map<string, number>()
  let length = 0
  const rows = texts.map(text => {
    const tokens = words(text)
    length += tokens.length
    const hits = new Map<string, number>()
    for (const word of tokens) {
      let prefix = '', width = 0
      for (const letter of word) {
        prefix += letter
        if (terms.has(prefix)) hits.set(prefix, (hits.get(prefix) ?? 0) + 1)
        if (++width === 6) break
      }
    }
    for (const term of hits.keys()) frequency.set(term, (frequency.get(term) ?? 0) + 1)
    return { hits, size: tokens.length }
  })
  return rows.map(({ hits, size }) => {
    let score = 0
    for (const [term, count] of hits) {
      const n = frequency.get(term)!
      const weight = Math.log(1 + (texts.length - n + 0.5) / (n + 0.5))
      score += weight * count * 2.2 / (count + 1.2 * (0.25 + 0.75 * size * texts.length / length))
    }
    return score
  })
}

export function compactSearch(question: string, originals: readonly Original[]): Candidate[] {
  const terms = new Set(words(question).map(stem))
  const rows = originals.filter(p => !p.closed)
  const lexical = scores(rows.map(p => [p.label, p.tool, p.content].filter(Boolean).join('\n')), terms)
  const ranks = new Map(lexical.map((score, i) => [i, score] as const).filter(([, score]) => score > 0))

  const spans: { i: number; text: string }[] = []
  for (const i of ranks.keys()) {
    const text = Array.from(rows[i]!.content)
    // The existing judge takes 2,000 code points. Include the very end even on an uneven stride.
    const last = Math.max(0, text.length - 2000)
    for (let start = 0; ; start = Math.min(start + 1000, last)) {
      spans.push({ i, text: text.slice(start, start + 2000).join('') })
      if (start === last) break
    }
  }
  const weights = scores(spans.map(span => span.text), terms)
  const best = new Map<number, number>()
  spans.forEach(({ i }, at) => {
    const prior = best.get(i)
    if (prior === undefined || weights[at]! > weights[prior]!) best.set(i, at)
  })
  return [...ranks].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([i]) => ({
    id: String(rows[i]!.position), text: spans[best.get(i)!]!.text, vector: null,
  }))
}
