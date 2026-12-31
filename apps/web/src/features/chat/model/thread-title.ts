/**
 * The name a new conversation takes from its first message.
 *
 * The legacy screen derived this with English regexes — it stripped "can you", "please", "hi", and
 * appended a question mark when the text began with one of a dozen English question words
 * (`ChatWindow.tsx:1041`). That is a language rule applied to user content, and this product's
 * content is never rewritten and never assumed to be English: run it over a German draft and it
 * capitalises mid-sentence, or bolts a question mark onto a statement.
 *
 * So this derivation does one thing: it shortens. The reader's own words, their own punctuation,
 * their own language, cut at a word boundary when they are too long for a sidebar row. A draft with
 * nothing in it yields no title at all rather than a hardcoded English "New Chat" — the thread then
 * carries the backend's null and the shell shows whatever it shows for an unnamed thread.
 */

/** How much of the first message a Recents row can carry. */
export const THREAD_TITLE_MAX_LENGTH = 50

/** Cut back to this before adding the ellipsis, so the result stays within the limit. */
const THREAD_TITLE_CUT_LENGTH = 47

const ELLIPSIS = '…'

export function deriveThreadTitle(content: string): string | null {
  /* Collapse the draft's own line breaks: a title is one line, and that is a shape change, not a
     wording change. */
  const source = content.replace(/\s+/g, ' ').trim()
  if (!source) return null
  if (source.length <= THREAD_TITLE_MAX_LENGTH) return source

  const cut = source.slice(0, THREAD_TITLE_CUT_LENGTH)
  const lastSpace = cut.lastIndexOf(' ')
  /* Break on a word where there is one to break on; a single long token is cut where it runs out. */
  const head = lastSpace > 0 ? cut.slice(0, lastSpace) : cut

  return `${head.trimEnd()}${ELLIPSIS}`
}
