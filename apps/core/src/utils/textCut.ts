/** A part of a text by its UTF-16 positions that never holds half of a character. An emoji on the edge is left out whole.
 * Half of one is no valid JSON for the database: the finished read is then lost as a whole. */
export function cutText(text: string, start: number, end: number): string {
  const splits = (at: number) => at > 0 && at < text.length && /[\uD800-\uDBFF]/.test(text[at - 1]!) && /[\uDC00-\uDFFF]/.test(text[at]!)
  return text.slice(splits(start) ? start + 1 : start, splits(end) ? end - 1 : end)
}

/** JSON text for the database. Half a character, which another cut may have left, becomes the replacement character. */
export function databaseJson(value: unknown): string {
  // JSON.stringify writes only a lone half as an escape. An escaped backslash before the same letters is ordinary text.
  return JSON.stringify(value).replace(/\\(?:\\|ud[89a-f][0-9a-f]{2})/g, part => part === '\\\\' ? part : '\uFFFD')
}
