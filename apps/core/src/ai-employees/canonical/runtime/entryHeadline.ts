// One line that says what a stored development entry is about, in the entry's own words.
const sentences = new Intl.Segmenter('de', { granularity: 'sentence' })
/** Longer than this no line is read as a line. The full text stays one read away. */
const LINE = 300
// A sentence that only names place and time ("Finding 22.12.2026 10:03 Vienna.") says nothing yet.
const TELLING_WORDS = 12

// ICU ends a sentence after "z. B.", "22. Dezember" and initials, too.
const unfinished = (text: string) => /(?:^|[\s("„])(?:\p{L}{1,3}|\d{1,2})\.\s*$/u.test(text)
const telling = (text: string) => (text.replace(/\([^)]*\)/g, ' ').match(/\p{L}{3,}/gu) ?? []).length

const flat = (text: string) => text.replace(/\s+/g, ' ').trim()
/** Whole words only, and the reader sees that the text goes on. */
function short(text: string): string {
  if (text.length <= LINE) return text
  const cut = text.slice(0, LINE + 1)
  return cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : LINE) + ' …'
}

function opening(value: string): string {
  const text = flat(value)
  let line = '', part = ''
  for (const { segment } of sentences.segment(text)) {
    part += segment
    if (unfinished(part)) continue
    // The line so far says too little, so the start of the next sentence belongs to it.
    if (line && line.length + part.length > LINE) return short(text)
    line += part
    part = ''
    if (telling(line) >= TELLING_WORDS) break
  }
  line = line.trim()
  return line && line.length <= LINE ? line : short(text)
}

const FIELDS = /^(?:[A-Z_]+: *\S*(?:\n|$))+$/

/** A stored note is its address, a title, fields such as "WORK_PACKAGE: none" and the text.
 * The ledger shortens a long title and stores the whole text below it, so the title is often a cut copy of the text. */
function storedNote(value: string) {
  const note = /^(note \S+ (\S+) von \S+(?: pin)?): ([\s\S]*)$/.exec(value)
  if (!note) return
  const [title = '', ...rest] = note[3]!.split(/\n\s*\n/)
  const body = rest.filter(part => !FIELDS.test(part)).join('\n\n')
  const copied = Boolean(body) && (title.includes('(Title shortened.') || body.startsWith(title.slice(0, 40)))
  return { address: note[1]!, slug: note[2]!, title, body, copied,
    fields: rest.filter(part => FIELDS.test(part)).join('\n').split('\n').filter(line => line && !/: *none$/.test(line)) }
}

/** The whole entry as a reader needs it: a cut copy of its own text and empty fields are not repeated. */
export function entryText(value: string): string {
  const note = storedNote(value)
  return note?.copied ? [note.address, ...note.fields].join('\n') + '\n\n' + note.body : value
}

/** The writers' own frame around the statement is dropped: address, author, order number, shortened copy of the title. */
export function entryHeadline(value: string): string {
  const note = storedNote(value)
  if (note) return note.slug.replace(/-?\d{8}(?:t\d+z?)?$/i, '').replaceAll('-', ' ') + ': ' + opening(note.copied ? note.body : note.title)
  const card = /^card (\S+) [a-z]+ [^:]+: ([\s\S]*)$/.exec(value)
  if (card) {
    const text = card[2]!
    // A decision is its question and its answer. A result is its verdict and what it says about it.
    const decision = /^Entscheid: *([\s\S]*?)(?: \| |$)/.exec(text)
    if (decision) return 'Card ' + card[1] + ': ' + short(flat(decision[1]!))
    const [first = '', second = ''] = text.replace(/^Recherche [^:]+: */, '').split(' | ')
    const alone = !second || (telling(first) >= TELLING_WORDS / 2 && !/^\S+: /.test(first)) || /^Ergebnis /.test(second)
    return 'Card ' + card[1] + ': ' + (alone ? opening(first) : short(flat(first + ' | ' + second)))
  }
  return opening(value.replace(/^ERLEDIGT: */, ''))
}
