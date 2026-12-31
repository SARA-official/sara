/**
 * System C writes the greeting and the intro as one text. The page head shows the short greeting (the
 * first sentence up to its first comma, colon or dash) as the heading; everything after it, the rest of
 * the first sentence and the following text, is the intro line. Nothing is cut or reworded. A first
 * sentence without such a separator stays the heading whole; without a valid C text the deterministic
 * greeting stays.
 */
export function splitEditorialGreeting(
  text: string | null | undefined,
  options: { splitAtSeparator?: boolean } = {}
): { title: string; intro: string | null } | null {
  const trimmed = text?.trim()
  if (!trimmed) return null
  const end = trimmed.search(/[!?](?=\s)|\.(?=\s+(?:[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]+\s*)*\p{Lu})/u)
  const sentence = end < 0 ? trimmed : trimmed.slice(0, end + 1)
  const after = end < 0 ? '' : trimmed.slice(end + 1).trim()
  // OFF by default (decided 11.11.): cutting at the comma tore the name off "Guten Morgen, Fabian!". The
  // greeting line and the intro arrive as two fields; this stays for that work to reuse.
  if (!options.splitAtSeparator) return { title: sentence, intro: after || null }
  // The first comma or colon followed by a space, or a spaced dash; "9,5" and "11:30" never match.
  const sep = sentence.search(/[,:](?=\s)|\s[-–—](?=\s)/u)
  if (sep < 2) return { title: sentence, intro: after || null }
  const punct = /[,:]/u.test(sentence[sep])
  const keep = punct ? sep + 1 : sep
  const rest = sentence.slice(punct ? sep + 1 : sep + 2).trim()
  if (!rest) return { title: sentence, intro: after || null }
  return { title: sentence.slice(0, keep).trim(), intro: after ? `${rest} ${after}` : rest }
}

/**
 * The page head from the two System C fields: `editorial_greeting` is the greeting line (with the
 * name) and `editorial_intro` the separate introduction, both used as delivered and never cut. A
 * legacy edition has no intro field; its greeting text is split as before (whole first sentence is
 * the heading, the rest the intro).
 */
export function resolveEditorialHead(
  greeting: string | null | undefined,
  intro: string | null | undefined
): { title: string; intro: string | null } | null {
  const line = greeting?.trim()
  const introduction = intro?.trim()
  if (line && introduction) return { title: line, intro: introduction }
  return splitEditorialGreeting(greeting)
}
