import type { CapabilityCatalogEntry } from './capabilityCatalog'

/** Literal word/prefix matching of descriptions only; no semantic classifier or language model. */
export function catalogWords(text: string): string[] {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase('en')
    .match(/[\p{L}\p{N}]+/gu) ?? []
}

export function searchCapabilityCatalog(entries: readonly CapabilityCatalogEntry[], query: string): CapabilityCatalogEntry[] {
  const terms = [...new Set(catalogWords(query))]
  if (!terms.length) return [...entries]
  const documents = entries.map(entry => ({ entry, words: [...new Set(catalogWords(entry.search_text))] }))
  const frequencies = terms.map(term => documents.filter(d => d.words.some(word => word.startsWith(term))).length)
  return documents.map(document => ({ entry: document.entry,
    score: terms.reduce((score, term, i) => document.words.some(word => word.startsWith(term))
      ? score + Math.log(1 + entries.length / Math.max(1, frequencies[i])) : score, 0),
  })).filter(match => match.score > 0)
    // Among equal matches the one form for every kind of record stands first.
    .sort((a, b) => b.score - a.score || Number(b.entry.source_id === 'operation:data.change') - Number(a.entry.source_id === 'operation:data.change') || a.entry.handle.localeCompare(b.entry.handle)).map(match => match.entry)
}
