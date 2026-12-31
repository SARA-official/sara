/**
 * The facts of a recording that no slide states, read out of the job's own German sentence.
 *
 * Core reports a deck with such a gap as `partial` and names every fact in one German sentence
 * (`apps/core/src/services/audio-presentation/audioPresentationOutline.ts`, note
 * `FACTS_NOT_IN_PRESENTATION`): "`3 Punkt(e) aus der Aufnahme stehen auf keiner Folie und sind auf
 * der Folie „Nicht in der Präsentation“ aufgeführt: a; b; c`". The view carries the same sentence
 * twice — as `error.message_de` and as one entry of `incomplete[]` — and the count and the items
 * live only inside it; there is no structured field for them.
 *
 * What is *decided* here is never the text: the caller dispatches on `error.code`, a contract field.
 * This module only takes the numbers and the list apart so the status line can print one short
 * sentence and keep the list behind a disclosure instead of inline. When the sentence is not the
 * one Core writes, it returns null and the caller says less rather than guessing — and it never
 * reads the English `message`, which must not reach this line.
 */

/** One `incomplete` entry / `error` of the job view, narrowed to the two fields read here. */
export interface AudioPresentationGermanReason {
  code: string
  message_de?: string | null
}

/** The contract code Core sets when facts of the recording are on no slide. */
export const FACTS_NOT_IN_PRESENTATION = 'FACTS_NOT_IN_PRESENTATION'

/** "`3 Punkt(e) … aufgeführt: a; b; c`" — count, then the list after the first colon. */
const FACTS_MESSAGE_DE = /^\s*(\d+)\s+Punkt\(e\)[^:]*:\s*(.+)$/s

export interface AudioPresentationFacts {
  /** How many facts no slide states. Always ≥ 1 when the parse succeeded. */
  count: number
  /** The facts as Core wrote them, one entry each. Empty when the sentence carried no list. */
  items: string[]
}

/** The facts of one German sentence, or null when it is not that sentence. */
export function parseFactsNotInPresentation(
  message: string | null | undefined
): AudioPresentationFacts | null {
  const german = message?.trim()
  if (!german) return null
  const match = FACTS_MESSAGE_DE.exec(german)
  if (!match) return null
  const count = Number(match[1])
  if (!Number.isFinite(count) || count < 1) return null
  return {
    count,
    items: match[2]!
      .split('; ')
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  }
}

/**
 * The facts of a job, from the German sentence it carries.
 *
 * `error.message_de` first, then the `incomplete[]` entry with the same code: both are written by
 * the same Core note, and a job whose error was replaced by a later one still names its facts in
 * `incomplete[]`.
 */
export function jobFactsNotInPresentation(job: {
  error?: AudioPresentationGermanReason | null
  incomplete?: AudioPresentationGermanReason[] | null
}): AudioPresentationFacts | null {
  if (job.error?.code === FACTS_NOT_IN_PRESENTATION) {
    const parsed = parseFactsNotInPresentation(job.error.message_de)
    if (parsed) return parsed
  }
  for (const entry of job.incomplete ?? []) {
    if (entry.code !== FACTS_NOT_IN_PRESENTATION) continue
    const parsed = parseFactsNotInPresentation(entry.message_de)
    if (parsed) return parsed
  }
  return null
}
