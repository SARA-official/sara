import { describe, expect, it } from 'vitest'
import traces from './__fixtures__/run2-traces.json'
import { parsePresentationSpec } from '../../artifacts/render/presentationSpec'
import { buildPresentationOutline, type BuildOutlineInput } from './audioPresentationOutline'

/**
 * The raw model answers of three jobs of the second run on Demo (2026-10-09, fictional English
 * meeting), taken from their trace records: en → de (`e3ccd2b4…`), en → en (`7ff9ac92…`) and the
 * `minutes` job that failed with OUTLINE_INVALID (`3e273678…`). The answers are replayed as they
 * were given — quotes with invented time marks, lower-case ids, objects where strings belong.
 */
type TraceKey = 'en_de' | 'en_en' | 'minutes'
const trace = (key: TraceKey) =>
  (traces as Record<TraceKey, Record<string, string>>)[key]

const CLOSING = ['Nicht in der Präsentation', 'Not in the presentation', 'Nicht belegte Folien', 'Slides without a verified source', 'Hinweis zur Prüfung', 'Note on verification']

/**
 * The re-extraction answer of the fixtures: the stored facts of run 2 are German while the fixtures'
 * transcripts are English, so the language rule re-extracts once. This is that second answer — the
 * same kinds, counts, order and source refs (so the fact ids and the grounding stay identical), with
 * the items stated in the transcript's language. Index 4 is the scanner delay on purpose: the
 * coverage test below uncovers exactly that fact and names it in the appendix.
 */
const EN_FACTS = [
  'The provider LogiWare was selected as the software supplier.',
  'Old and new system run in parallel for 4 weeks after go-live instead of the 2 weeks first planned.',
  'Two temporary workers are hired for the data migration from January, 18,000 € in total.',
  'Data quality: about 12% of the article master data lack weights or dimensions.',
  'The delivery of the 60 new handheld scanners is delayed by 5 weeks.',
  'The March go-live is at risk if the training of the 40 employees in December does not happen.',
  'The contract with LogiWare has to be signed.',
  'The training plan has to be prepared.',
  'The budget forecast has to be updated.',
  'The board has to be informed.',
  'The next steering committee meeting has to be held.',
  'The meeting took place on 9 October.',
  'Goal: reduce the average picking time per order from 11 minutes to 7 minutes.',
  'Goal: raise the stock accuracy from 94% to 99%.',
  'Go-live in the Vienna warehouse on 2 March next year.',
  'Go-live in the Graz warehouse 3 months later.',
  'Approved budget: 480,000 €.',
  'Spent so far: 190,000 €.',
  'The offer of LogiWare: 210,000 €.',
  '30,000 € cheaper than the second bidder.',
  'The two temporary workers cost 18,000 € in total.',
  'About 12% of the article master data are affected.',
  '60 new scanners are bought.',
  'The scanner delivery is 5 weeks late.',
  '40 employees have to be trained.',
]

function factsInTranscriptLanguage(factsAnswer: string): string {
  const parsed = JSON.parse(factsAnswer) as Record<string, unknown>
  let index = 0
  for (const key of Object.keys(parsed)) {
    const entries = parsed[key]
    if (!Array.isArray(entries)) continue
    parsed[key] = entries.map((entry) => ({
      ...(entry as Record<string, unknown>),
      text: EN_FACTS[index++ % EN_FACTS.length],
    }))
  }
  return JSON.stringify(parsed)
}

async function replay(
  key: TraceKey,
  options: { language: string | null; outline?: (answer: string) => string; factsRetry?: string }
) {
  const data = trace(key)
  const purposes: string[] = []
  const first = (options.outline ?? ((answer: string) => answer))(data.outline_answer!)
  const answers = [first, first]
  let factsCalls = 0
  const input: BuildOutlineInput = {
    transcript: {
      text: data.transcript!,
      status: 'complete',
      language: 'en',
      duration_seconds: 146,
      missing_ranges: [],
    },
    recording_name: 'QA2 Audio-Präsentation',
    template: { key: 'business', version: 1, name: 'Business', outline_instruction: 'x', layout_hints: {} },
    instruction: 'x',
    title: null,
    language: options.language,
    focus: null,
    estimateTokens: (text) => Math.ceil(text.length / 3),
    model: {
      describe: async () => ({ provider: 'qwen', model: 'qwen3.8-flash', context_window: 129_024, profile_source: 's' }),
      complete: async (request) => {
        purposes.push(request.purpose)
        return {
          text:
            request.purpose === 'facts'
              ? factsCalls++ === 0
                ? data.facts_answer!
                : (options.factsRetry ?? data.facts_answer!)
              : answers.shift()!,
          stop_reason: 'final',
        }
      },
    },
  }
  return { result: await buildPresentationOutline(input), purposes }
}

describe('outline checks against the real answers of run 2', () => {
  it('en → de: German slides are verified against the English sentences; no appendix, complete', async () => {
    const data = trace('en_de')
    const { result, purposes } = await replay('en_de', {
      language: 'de',
      factsRetry: factsInTranscriptLanguage(data.facts_answer!),
    })
    // The stored facts answer is German over an English transcript, so the language rule asks exactly
    // once more; the fixture's re-extraction answer is in the transcript's language, so nothing is
    // incomplete and nothing is warned.
    expect(purposes).toEqual(['facts', 'facts', 'outline'])
    expect(result.warnings).toEqual([])
    expect(result.incomplete).toEqual([])
    expect(result.info.grounding).toMatchObject({ status: 'verified', unverified_slides: [] })
    expect(result.info.grounding.sources).toBeGreaterThan(10)
    expect(result.info.facts).toMatchObject({ found: 25, unverified: 0, not_in_presentation: [] })
    const titles = result.spec.slides.map((slide) => slide.title)
    expect(titles.filter((title) => CLOSING.some((closing) => title.startsWith(closing)))).toEqual([])
    // The note of a German slide is the recording's own English sentence.
    const goals = result.spec.slides[1]!
    expect(goals.bullets![0]).toBe('Durchschnittliche Kommissionierzeit von 11 auf 7 Minuten senken.')
    expect(goals.notes).toContain(
      'Quelle: „Goal number one: we want to reduce the average picking time per order from 11 minutes to 7 minutes.“'
    )
    expect(goals.notes).not.toContain('[00:00:15]')
  })

  it('en → en: the deck that was complete on Demo has no appendix any more', async () => {
    const data = trace('en_en')
    // The answer the job ended with on Demo (its repair answer): 22 sources, yet 4 appendix slides.
    const { result, purposes } = await replay('en_en', {
      language: null,
      outline: () => data.repair_answer!,
    })
    expect(purposes).toEqual(['facts', 'outline'])
    expect(result.incomplete).toEqual([])
    expect(result.info.facts.not_in_presentation).toEqual([])
    expect(result.info.grounding.status).toBe('verified')
    const titles = result.spec.slides.map((slide) => slide.title)
    expect(titles).toEqual((JSON.parse(data.repair_answer!) as { slides: Array<{ title: string }> }).slides.map((slide) => slide.title))
  })

  it('one fact taken off the slides: exactly that fact on the closing slide, and not complete', async () => {
    const data = trace('en_de')
    const { result, purposes } = await replay('en_de', {
      language: 'de',
      factsRetry: factsInTranscriptLanguage(data.facts_answer!),
      // The scanner delay (5 weeks, 60 scanners) leaves the slide that covered it.
      outline: (answer) => {
        const deck = JSON.parse(answer) as { slides: Array<Record<string, any>> }
        const slide = deck.slides.find((entry) => JSON.stringify(entry).includes('60'))!
        expect(slide.title).toContain('Scanner')
        slide.bullets = ['Die Geräte kommen später als geplant.']
        delete slide.notes
        return JSON.stringify(deck)
      },
    })
    expect(purposes).toEqual(['facts', 'facts', 'outline', 'repair'])
    const missing = result.info.facts.not_in_presentation
    expect(missing.length).toBeGreaterThan(0)
    expect(result.incomplete.map((entry) => entry.code)).toEqual(['FACTS_NOT_IN_PRESENTATION'])
    const closing = result.spec.slides.filter((slide) => slide.title.startsWith('Nicht in der Präsentation'))
    expect(closing.length).toBeGreaterThan(0)
    const listed = closing.flatMap((slide) => slide.bullets ?? [])
    // Only what was about the scanners, nothing else of the 25 facts.
    expect(listed.length).toBe(missing.length)
    expect(listed.every((line) => /scanner|60|5 Wochen|5 weeks/i.test(line))).toBe(true)
    expect(result.incomplete[0]!.message_de).toContain('stehen auf keiner Folie')
    expect(result.spec.slides.some((slide) => slide.title.startsWith('Nicht belegte Folien'))).toBe(false)
  })

  it('minutes: the answer that failed twice with "expected string, received object" is a valid deck', async () => {
    const data = trace('minutes')
    const raw = JSON.parse(data.outline_answer!) as { slides: Array<Record<string, any>> }
    // What the model wrote: bullets, headers and sources as {id, text} objects.
    expect(raw.slides[1]!.bullets[0]).toEqual({ id: 'B0', text: 'Projektziele' })

    const { result } = await replay('minutes', {
      language: 'de',
      factsRetry: factsInTranscriptLanguage(data.facts_answer!),
    })
    expect(() => parsePresentationSpec(result.spec)).not.toThrow()
    expect(result.info.normalised_slides).toBeGreaterThan(0)
    expect(result.spec.slides[1]).toMatchObject({
      title: 'Tagesordnung',
      bullets: ['Projektziele', 'Drei Entscheidungen', 'Haupt Risiken', 'Nächste Schritte'],
    })
    expect(result.info.grounding.status).toBe('verified')
    // Its tables came without any cell (`"rows":[{"id":"R2","cells":[]}]`): nothing is invented
    // for them, and the tasks they should have held are named as missing instead.
    const tasks = result.spec.slides.find((slide) => slide.title === 'Aufgaben')!
    expect(tasks).toMatchObject({ headers: ['Aufgabe', 'Zuständig', 'Fällig bis'], rows: [] })
    expect(result.incomplete.map((entry) => entry.code)).toEqual(['FACTS_NOT_IN_PRESENTATION'])
    expect(result.info.facts.not_in_presentation).toEqual(
      expect.arrayContaining(['N1', 'N2', 'N3', 'N4'])
    )
  })

  /* The maintainer's ruling of 2026-10-09 20:05 UTC: a SECOND answer that is still in the wrong
     language is kept verbatim and warned about — never incomplete, never partial, never in the
     status line. */
  it('a second facts answer still in the wrong language: kept, warned, and still complete', async () => {
    // No factsRetry: the re-extraction receives the same German answer over the English transcript.
    const { result, purposes } = await replay('en_de', { language: 'de' })

    expect(purposes).toEqual(['facts', 'facts', 'outline'])
    expect(result.warnings.map((warning) => warning.code)).toEqual([
      'FACTS_LANGUAGE_NOT_ENFORCED',
    ])
    // The facts are kept, not dropped: all 25 are still there and still grounded.
    expect(result.info.facts).toMatchObject({ found: 25, unverified: 0 })
    // And nothing about the language reaches the completeness contract: the job stays done, the
    // status line (which reads incomplete/error) stays silent about it.
    expect(result.incomplete).toEqual([])
    expect(result.info.grounding).toMatchObject({ status: 'verified' })
  })
})
