/**
 * How the plain lines of an order's texts are laid out. Presentation only: nothing is decided from
 * them, a line without a label is simply a line.
 */
export interface BriefLine {
  /** What stands before the colon, when the line names itself ("Unsicher: ..."). */
  label: string | null
  text: string
  /** A question to the owner, the one line he has to answer. */
  question: boolean
}
const LABEL = /^(\p{Lu}[^:.„“]{1,38}):\s+(\S.*)$/u
const QUESTION = /^frage\b/iu
/** "Frage an den Eigentümer: keine." says that there is none. */
const NO_QUESTION = /^(?:keine|nein|none)\b/iu
/** What a list of "what" or "how" sets apart from its points. */
const ASIDE = /^(nicht dabei|risiko|offen)$/iu
/** Written with paragraphs, bullets or inline marks: that is Markdown and stays Markdown. */
const MARKDOWN = /\n\s*\n|^\s*(?:[-*]|\d+\.)\s|[`*_[\]#]/mu

const lines = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean)

export function noteLines(note: string): BriefLine[] {
  const parsed = lines(note).map((line): BriefLine => {
    const [, label, rest] = LABEL.exec(line) ?? []
    if (!label || !rest) return { label: null, text: line, question: false }
    /* "Urteil: Frage an den Eigentümer: ..." is the question itself. */
    const [, inner, innerText] = LABEL.exec(rest) ?? []
    if (inner && innerText && QUESTION.test(inner) && !NO_QUESTION.test(innerText)) return { label: inner, text: innerText, question: true }
    return { label, text: rest, question: QUESTION.test(label) && !NO_QUESTION.test(rest) }
  })
  return [...parsed.filter((line) => line.question), ...parsed.filter((line) => !line.question)]
}

export function briefPoints(text: string): { points: string[]; asides: BriefLine[] } | null {
  const all = lines(text)
  if (all.length < 2 || MARKDOWN.test(text)) return null
  const points: string[] = []
  const asides: BriefLine[] = []
  for (const line of all) {
    const [, label, rest] = LABEL.exec(line) ?? []
    if (label && rest && ASIDE.test(label)) asides.push({ label, text: rest, question: false })
    else points.push(line)
  }
  return { points, asides }
}

/** "... Empfehlung: X" inside a question names the answer the writer proposes. */
export function splitRecommendation(text: string): { question: string; recommendation: string | null } {
  const [, question, recommendation] = /^(.*?)\s*Empfehlung:\s+(\S.*)$/su.exec(text) ?? []
  return question && recommendation ? { question, recommendation } : { question: text, recommendation: null }
}

/** The title itself is the question: such an order wants an answer, not a place in the plan. */
const ASKING_TITLE = /^(?:frage|entscheid|question|decision):\s*/iu
export const isQuestion = (title: string) => ASKING_TITLE.test(title)
const plain = (text: string) => text.replace(ASKING_TITLE, '').replace(/[\s?.!]+$/u, '').toLowerCase()
export const repeatsTitle = (title: string, question: string) => plain(title) === plain(question)
