/** Without case and accents, for comparing names. */
export const fold = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()

/** The position of a whole term in a text, or -1. "Jour Fix" is not "Jour Fixe". */
export function placeOf(body: string, term: string): number {
  const text = fold(body), word = fold(term)
  if (!word) return -1
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1))
    if (!/[\p{L}\p{N}]/u.test(text[at - 1] ?? '') && !/[\p{L}\p{N}]/u.test(text[at + word.length] ?? '')) return at
  return -1
}
