import { describe, expect, it } from 'vitest'
import { measureNativePresentation } from './nativePresentationOutline'
import {
  AUDIO_PRESENTATION_OUTLINE_ANSWER_RESERVE_TOKENS,
  AudioPresentationOutlineError,
  buildPresentationOutline,
  detectFactLanguage,
  factsInWrongLanguage,
  factsRequestLanguage,
  factsSystem,
  splitIntoGroups,
  presentationVisibleIdLabels,
  presentationSlideRepairAssessment,
  PRESENTATION_REPAIR_MIN_VISIBLE_TEXT_SHARE,
  removePresentationVisibleIdLabels,
  type BuildOutlineInput,
  type OutlineFact,
  type OutlineModelAnswer,
  type OutlineTraceEntry,
} from './audioPresentationOutline'

const TRANSCRIPT = [
  '[00:00:00] Willkommen zur Quartalsrunde. Wir geben das Budget von 40.000 Euro frei.',
  '[00:10:06] Das Risiko: Die Lieferung der 60 Scanner verzögert sich um 5 Wochen.',
  '[00:19:57] Nächster Schritt: Anna schickt den Projektplan bis zum 20. Oktober an alle.',
].join('\n')

const FACTS = {
  decisions: [
    {
      text: 'Budget von 40.000 Euro freigegeben',
      quote: 'Wir geben das Budget von 40.000 Euro frei',
    },
  ],
  risks: [
    {
      text: 'Lieferung der 60 Scanner verzögert sich um 5 Wochen',
      quote: 'Die Lieferung der 60 Scanner verzögert sich um 5 Wochen',
    },
  ],
  next_steps: [
    {
      text: 'Projektplan an alle schicken',
      owner: 'Anna',
      due: '20. Oktober',
      quote: 'Anna schickt den Projektplan bis zum 20. Oktober an alle',
    },
  ],
  numbers: [],
}

const DECK = {
  schema: 'presentation.v1',
  slides: [
    { layout: 'title', title: 'Quartalsrunde', sources: [], covers: [] },
    {
      layout: 'bullets',
      title: 'Beschlüsse',
      bullets: ['Budget von 40.000 Euro freigegeben'],
      sources: ['Wir geben das Budget von 40.000 Euro frei'],
      covers: ['D1'],
    },
    {
      layout: 'bullets',
      title: 'Risiken',
      bullets: ['60 Scanner kommen 5 Wochen später'],
      sources: ['die lieferung der 60 scanner   verzögert sich um 5 wochen'],
      covers: ['R1'],
    },
    {
      layout: 'table',
      title: 'Nächste Schritte',
      headers: ['Aufgabe', 'Wer', 'Bis'],
      rows: [['Projektplan schicken', 'Anna', '20. Oktober']],
      sources: ['Anna schickt den Projektplan bis zum 20. Oktober an alle'],
      covers: ['N1'],
    },
  ],
}
const estimateTokens = (text: string) => Math.ceil(text.length / 3)

function setup(options: {
  /** Answers to outline / repair / fit_repair requests, in order. */
  answers: Array<OutlineModelAnswer>
  facts?: OutlineModelAnswer
  /** Answers to consecutive facts requests; the last one repeats (a re-extraction round). */
  factsSequence?: OutlineModelAnswer[]
  contextWindow?: number | null
  transcript?: Partial<BuildOutlineInput['transcript']>
  title?: string | null
  language?: string | null
  fit?: BuildOutlineInput['fit']
  source_kind?: BuildOutlineInput['source_kind']
}) {
  const answers = [...options.answers]
  const requests: Array<{ purpose: string; system: string; user: string; json: boolean }> = []
  const trace: OutlineTraceEntry[] = []
  const steps: string[] = []
  const input: BuildOutlineInput = {
    source_kind: options.source_kind,
    transcript: {
      text: TRANSCRIPT,
      status: 'complete',
      language: 'de',
      duration_seconds: 1438,
      missing_ranges: [],
      ...options.transcript,
    },
    recording_name: 'Quartalsrunde',
    template: {
      key: 'minutes',
      version: 3,
      name: 'Meeting minutes',
      outline_instruction: 'Erst Agenda, dann Beschlüsse.',
      layout_hints: {
        bullets: { use: 'prefer', hint: 'Kernpunkte' },
        figure: { use: 'avoid', hint: '' },
      },
    },
    instruction: 'Nichts erfinden.',
    title: options.title ?? null,
    language: options.language ?? null,
    focus: 'Beschlüsse',
    estimateTokens,
    fit: options.fit ?? null,
    onTrace: (entry) => {
      trace.push(entry)
    },
    onStep: (step) => {
      steps.push(step)
    },
    model: {
      describe: async () => ({
        provider: 'p',
        model: 'm',
        context_window: options.contextWindow === undefined ? 100_000 : options.contextWindow,
        profile_source: 'runtime_profile_binding',
        thinking: 'off',
        transport: 'direct',
        request_timeout_ms: 600_000,
        fallback_model: 'm-fallback',
      }),
      complete: async (request) => {
        requests.push(request)
        if (request.purpose === 'facts') {
          if (options.factsSequence && options.factsSequence.length > 0) {
            return options.factsSequence.length > 1
              ? (options.factsSequence.shift() as OutlineModelAnswer)
              : (options.factsSequence[0] as OutlineModelAnswer)
          }
          return options.facts ?? final(FACTS)
        }
        const next = answers.shift()
        if (!next) throw new Error('no answer scripted')
        return next
      },
    },
  }
  return { input, requests, trace, steps }
}

function final(value: unknown): OutlineModelAnswer {
  return {
    text: typeof value === 'string' ? value : JSON.stringify(value),
    stop_reason: 'final',
    usage: { input_tokens: 100, output_tokens: 50, reasoning_tokens: 0 },
    duration_ms: 1200,
  }
}

describe('buildPresentationOutline', () => {
  it('names the final unverified slide correctly after a table continuation shifts its index', async () => {
    const deck = { schema: 'presentation.v1', slides: [DECK.slides[0],
      { ...DECK.slides[3], rows: Array.from({ length: 6 }, () => ['Plan', 'Anna', '20. Oktober']) },
      { layout: 'bullets', title: 'Unverified later slide', bullets: ['Unverified statement'], sources: ['S999'], covers: [] },
    ] }
    const { input } = setup({ answers: [final(deck), final(deck)], fit: { capacity: async () => null,
      measure: async spec => spec.slides.flatMap((s, i) => (s.rows?.length ?? 0) > 3 ? [i] : []) } })
    const result = await buildPresentationOutline(input)
    expect(result.spec.slides[2]!.title).toContain('Fortsetzung')
    expect(result.spec.slides[3]!.title).toBe('Unverified later slide')
    expect(result.info.grounding.unverified_slides).toEqual([4])
    const notice = result.incomplete.find(entry => entry.code === 'SOURCES_NOT_VERIFIED')!
    expect(notice.message_de).toContain('„Unverified later slide“')
    expect(notice.message_en).toContain('„Unverified later slide“')
    expect(notice.message_de).not.toContain('Fortsetzung')
    expect(notice.message_de).not.toContain('„4“')
  })

  it('validates S14 provenance after continuation without treating speaker notes as visible coverage', async () => {
    const sentences = Array.from({ length: 55 }, () => 'Einleitung.')
    sentences[13] = 'Und in diesem Video möchte ich euch vielleicht auf fünf Themen hinweisen.'
    sentences[53] = 'Ich halte am 30. Mai um 20:00 Uhr ein Webinar zum Thema Immobilien und Steuern.'
    sentences[54] = 'Anna schickt den Plan am 20. Oktober.'
    const facts = { decisions: [{ text: 'Das Video behandelt fünf Themen zur steuerlichen Gestaltung von Immobilien', source: 'S14' }],
      risks: [], next_steps: [{ text: 'Webinar am 30. Mai um 20:00 Uhr halten', owner: 'die sprechende Person', due: '30. Mai, 20:00 Uhr', source: 'S54' },
        { text: 'Plan schicken', owner: 'Anna', due: '20. Oktober', source: 'S55' }], numbers: [] }
    const deck = { schema: 'presentation.v1', slides: [
      { layout: 'title', title: 'Steuerliche Gestaltung bei Immobilien', body: 'Webinar am 30. Mai um 20:00 Uhr mit Magnus Rolker.', covers: ['D1', 'N1'], sources: ['S14', 'S54'] },
      { layout: 'table', title: 'Fünf steuerliche Vorteile von Immobilien', headers: ['Punkt'], rows: Array.from({ length: 6 }, (_, i) => [`Vorteil ${i + 1}`]), covers: [], sources: ['S14'] },
      { layout: 'bullets', title: 'Nächster Schritt', bullets: ['Anna schickt den Plan am 20. Oktober.'], covers: ['N2'], sources: ['S55'] },
    ] }
    const { input, requests } = setup({ answers: [final(deck), final(deck)], facts: final(facts), transcript: { text: sentences.join(' ') },
      fit: { capacity: async () => null, measure: async spec => spec.slides.flatMap((s, i) => (s.rows?.length ?? 0) > 3 ? [i] : []) } })
    const result = await buildPresentationOutline(input)
    expect(result.spec.slides).toHaveLength(4)
    expect(result.spec.slides[0]!.notes).toContain('fünf Themen hinweisen')
    expect(result.spec.slides[2]!.title).toContain('Fortsetzung')
    expect(result.spec.slides[3]!.title).toBe('Nächster Schritt')
    expect(result.info.facts.not_in_presentation).toEqual(['D1'])
    expect(result.incomplete).toContainEqual(expect.objectContaining({ code: 'FACTS_NOT_IN_PRESENTATION' }))
    expect(result.info.grounding.status).toBe('verified')
    expect(requests).toHaveLength(3) // Existing outline repair only; final validation makes no request.
    expect(result.spec.slides.every(s => !('sources' in s) && !('covers' in s))).toBe(true)
    expect(result.spec.slides.every(s => Object.getOwnPropertySymbols(s).length === 0)).toBe(true)
  })

  it('retains unverified coverage for wrong final anchors and unclaimed facts, without asserting absence', async () => {
    const text = 'Wir besprechen den Vertrag. Es gibt ein Projekt.'
    const facts = { decisions: [{ text: 'Projekt', source: 'S2' }], risks: [], numbers: [],
      next_steps: [{ text: 'Vertrag unterschreiben', owner: 'Markus Person', due: '30. Mai um 20:00 Uhr', source: 'S1' }] }
    const deck = { schema: 'presentation.v1', slides: [{ layout: 'title', title: 'Vertrag', body: 'Anna, 31. Mai um 19:00 Uhr', covers: ['N1'], sources: ['S1'] }] }
    const { input } = setup({ answers: [final(deck), final(deck)], facts: final(facts), transcript: { text } })
    const result = await buildPresentationOutline(input)
    expect(result.info.facts.not_in_presentation).toEqual(['D1', 'N1'])
    expect(result.incomplete).toEqual([expect.objectContaining({ code: 'FACTS_NOT_IN_PRESENTATION',
      message_de: expect.stringContaining('nicht verifiziert'), message_en: expect.stringContaining('is unverified') })])
    expect(result.incomplete[0]!.message_de).toContain('Markus Person')
    expect(result.incomplete[0]!.message_de).toContain('30. Mai um 20:00 Uhr')
    expect(result.incomplete[0]!.message_de).not.toContain('stehen auf keiner Folie')
  })

  it('accepts the supported title-body webinar and reports the remaining unverified claimed five-topic coverage', async () => {
    const text = 'Das Video behandelt fünf Themen zur steuerlichen Gestaltung von Immobilien. Ich halte am 30. Mai um 20:00 Uhr ein Webinar zum Thema Immobilien und Steuern.'
    const deck = { schema: 'presentation.v1', slides: [{ layout: 'title', title: 'Immobilien und Steuern',
      body: 'Webinar am 30. Mai um 20:00 Uhr mit Magnus Rolker.', sources: ['S2'], covers: ['D1', 'N1'] }] }
    const facts = { decisions: [{ text: 'Das Video behandelt fünf Themen zur steuerlichen Gestaltung von Immobilien', source: 'S1' }],
      risks: [], next_steps: [{ text: 'Am 30. Mai um 20:00 Uhr ein Webinar zum Thema Immobilien und Steuern halten',
        owner: 'die sprechende Person', due: '30. Mai, 20:00 Uhr', source: 'S2' }], numbers: [] }
    const { input } = setup({ answers: [final(deck), final(deck)], facts: final(facts), transcript: { text } })
    const result = await buildPresentationOutline(input)
    expect(result.info.facts.not_in_presentation).toEqual(['D1'])
    expect(result.incomplete).toEqual([expect.objectContaining({ code: 'FACTS_NOT_IN_PRESENTATION',
      message_de: expect.stringContaining('fünf Themen') })])
    expect(result.incomplete[0]!.message_de).not.toContain('Webinar')
    expect(result.spec.slides[0]!.body).toBe(deck.slides[0]!.body)
  })

  it('grounds document sentences without inventing recording time marks', async () => {
    const { input, requests } = setup({
      answers: [final(DECK)],
      source_kind: 'document',
      transcript: {
        text: TRANSCRIPT.replace(/\[\d{2}:\d{2}:\d{2}\] /g, ''),
        duration_seconds: null,
      },
    })
    input.recording_name = 'Plan.pdf'
    await buildPresentationOutline(input)
    expect(requests[0]!.user).toContain('Document: Plan.pdf')
    expect(requests[0]!.user).toContain('S1: Willkommen zur Quartalsrunde.')
    expect(requests[0]!.user).not.toMatch(/\[\d{2}:\d{2}:\d{2}\]/)
    expect(requests[1]!.system).toContain('COMPLETE source text')
    expect(requests[1]!.system).not.toContain('when the recording has time marks')
    expect(requests[1]!.system).toContain('this source has no resolved figure references')
    expect(requests[1]!.user).toContain('Document: Plan.pdf')
  })

  it('keeps document sentence IDs and literal time-like text during long-source condensation', async () => {
    const longDocument = Array.from(
      { length: 90 },
      (_, index) => `[12:34:56] Section ${index + 1} records the approved value as 40,000 euros.`
    ).join('\n')
    const { input, requests } = setup({
      answers: [
        final('S1: Section 1, approved value 40,000 euros.'),
        final('S2: Section 2, approved value 40,000 euros.'),
        final('S3: Section 3, approved value 40,000 euros.'),
        final(DECK),
      ],
      facts: final({ decisions: [], risks: [], next_steps: [], numbers: [] }),
      source_kind: 'document',
      transcript: { text: longDocument, duration_seconds: null },
      contextWindow: 18_000,
    })
    input.recording_name = 'Plan.pdf'

    await buildPresentationOutline(input)

    const summaries = requests.filter((request) => request.purpose === 'summary')
    expect(summaries.length).toBeGreaterThan(1)
    expect(summaries[0]!.system).toContain('Keep every sentence ID (S#) exactly as written')
    expect(summaries[0]!.system).toContain(
      'Do not add timestamps; any time-like text is literal source content.'
    )
    expect(summaries[0]!.system).not.toContain('[hh:mm:ss] time marks')
    expect(summaries[0]!.user).toContain('S1: [12:34:56] Section 1 records the approved value')
    expect(summaries[0]!.user).toContain('source text "Plan.pdf"')
  })

  it.each([false, true])('preserves notes and adds fresh or different sources (revision=%s)', async (revision) => {
    const sourceBlock = [
      'Quelle: [00:00:00] „Willkommen zur Quartalsrunde.“',
      'Quelle: [00:00:00] „Wir geben das Budget von 40.000 Euro frei.“',
    ].join('\n')
    // Keep repeated human text and even previously duplicated annotations byte for byte.
    const preservedNotes = [
      'Remember the approval. Remember the approval.',
      sourceBlock,
      sourceBlock,
      'Ask the owner about the next meeting.',
    ].join('\n\n')
    const differentBlock = 'Quelle: [00:00:00] „Willkommen zur Quartalsrunde.“'
    const revised = {
      ...DECK,
      slides: DECK.slides.map((slide, index) => {
        if (index === 1) return { ...slide, sources: ['S1', 'S2'], notes: preservedNotes }
        if (index === 2) return { ...slide, sources: ['S1', 'S3'], notes: differentBlock }
        return slide
      }),
    }
    const { input } = setup({ answers: [final(revised)] })
    const result = await buildPresentationOutline(input)

    expect(result.incomplete).toEqual([])
    expect(result.spec.slides[1]!.notes).toBe(preservedNotes)
    expect(result.spec.slides[2]!.notes).toBe(
      `${differentBlock}\n\n${differentBlock}\nQuelle: [00:10:06] „Das Risiko: Die Lieferung der 60 Scanner verzögert sich um 5 Wochen.“`
    )
    expect(result.spec.slides[3]!.notes).toBe(
      'Quelle: [00:19:57] „Nächster Schritt: Anna schickt den Projektplan bis zum 20. Oktober an alle.“'
    )
  })

  it('extracts the facts, then builds a grounded deck: two requests, every source verified', async () => {
    const { input, requests, trace, steps } = setup({ answers: [final(DECK)] })
    const result = await buildPresentationOutline(input)

    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline'])
    // The facts request sees the whole transcript and asks for the four kinds.
    const NUMBERED = [
      'S1 [00:00:00]: Willkommen zur Quartalsrunde.',
      'S2 [00:00:00]: Wir geben das Budget von 40.000 Euro frei.',
      'S3 [00:10:06]: Das Risiko: Die Lieferung der 60 Scanner verzögert sich um 5 Wochen.',
      'S4 [00:19:57]: Nächster Schritt: Anna schickt den Projektplan bis zum 20. Oktober an alle.',
    ].join('\n')
    // Both requests see the whole recording as numbered sentences.
    expect(requests[0]!.user).toContain(`<transcript>\n${NUMBERED}\n</transcript>`)
    expect(requests[0]!.system).toContain('next_steps')
    expect(requests[0]!.system).toContain('"source"')
    expect(requests[0]!.system).toContain('Speaker attribution')
    expect(requests[0]!.system).toContain('UNKNOWN')
    expect(requests[0]!.system).toContain('never automatically to the authenticated chat user')
    // The outline request: complete transcript, clearly delimited, nothing called a part of it.
    const outline = requests[1]!
    expect(outline.user).toContain(`<transcript>\n${NUMBERED}\n</transcript>`)
    // The exact JSON shape per layout, with examples: bullets are strings.
    expect(outline.system).toContain(
      '{"layout":"bullets","title":"…","bullets":["first point","second point"]}'
    )
    expect(outline.system).toContain('never of objects')
    expect(outline.system).toContain('"sources":["S12"]')
    expect(outline.system).toContain('COMPLETE recording from its first to its last word')
    expect(outline.system).toContain('Never state that something was not said')
    expect(outline.system).toContain(
      'Never describe how the recording begins or ends unless that is in the transcript.'
    )
    expect(outline.system).toContain('the transcript explicitly identifies them as the speaker')
    expect(outline.system).toContain('Merely mentioning a name does not identify the speaker')
    expect(outline.system).toContain('never automatically to the authenticated chat user')
    expect(outline.system).toContain('Apply this to the deck title, slide text, and speaker notes')
    expect(`${outline.system}\n${outline.user}`).not.toMatch(
      /segment|excerpt of|Source text below/i
    )
    expect(outline.system).toContain('layout "figure" is not available')
    expect(outline.user).toContain('Erst Agenda, dann Beschlüsse.')
    expect(outline.user).toContain('- bullets: prefer — Kernpunkte')
    expect(outline.user).not.toContain('- figure:')
    expect(outline.user).toContain('Nichts erfinden.')
    // The facts go into the outline request with their ids, owner and date.
    expect(outline.user).toContain('D1 [decision] Budget von 40.000 Euro freigegeben (S2)')
    expect(outline.user).toContain(
      'N1 [next_step] Projektplan an alle schicken (Anna, 20. Oktober) (S4)'
    )

    expect(result.incomplete).toEqual([])
    expect(result.spec).toMatchObject({ template: 'minutes', template_version: 3 })
    expect(result.spec.slides).toHaveLength(4)
    // `sources` and `covers` are not slide fields; the verified quotes are in the notes, with the
    // time mark of the passage they were found in.
    expect(JSON.stringify(result.spec)).not.toContain('"covers"')
    // The note is the recording's own sentence with its time mark.
    expect(result.spec.slides[1]!.notes).toBe(
      'Quelle: [00:00:00] „Wir geben das Budget von 40.000 Euro frei.“'
    )
    expect(result.spec.slides[2]!.notes).toContain('Quelle: [00:10:06] „')
    expect(result.spec.slides[3]!.notes).toContain('Quelle: [00:19:57] „')
    expect(result.info).toMatchObject({
      mode: 'full_transcript',
      fit: 'fits',
      thinking: 'off',
      transport: 'direct',
      request_timeout_ms: 600_000,
      fallback_model: 'm-fallback',
      fallback_used: false,
      model_requests: 2,
      repair_attempted: false,
      // What the two requests cost, in tokens.
      usage: { input_tokens: 200, output_tokens: 100, reasoning_tokens: 0 },
      facts: {
        status: 'extracted',
        found: 3,
        unverified: 0,
        by_kind: { decision: 1, risk: 1, next_step: 1, number: 0 },
        not_in_presentation: [],
      },
      grounding: { status: 'verified', slides_checked: 3, sources: 3, unverified_slides: [] },
      layout: { status: 'not_measured' },
    })
    expect(
      result.info.steps.map((step) => [step.purpose, step.input_tokens, step.duration_ms])
    ).toEqual([
      ['facts', 100, 1200],
      ['outline', 100, 1200],
    ])
    // Every request and raw answer is handed to the trace.
    expect(trace.map((entry) => entry.purpose)).toEqual(['facts', 'outline'])
    expect(trace[1]).toMatchObject({
      system: outline.system,
      user: outline.user,
      answer: JSON.stringify(DECK),
      stop_reason: 'final',
      error: null,
    })
    expect(steps).toEqual(['extracting', 'outlining', 'checking'])
  })

  it('refuses an invented quote and an uncovered item, and asks once for a correction', async () => {
    const bad = {
      ...DECK,
      slides: [
        DECK.slides[0],
        DECK.slides[1],
        // The quote is not in the transcript; the risk is claimed with none of its figures.
        {
          layout: 'bullets',
          title: 'Risiken',
          bullets: ['Details wurden in der Aufnahme nicht genannt'],
          sources: ['The steering meeting ends here. Thank you.'],
          covers: ['R1'],
        },
      ],
    }
    const { input, requests } = setup({ answers: [final(bad), final(DECK)] })
    const result = await buildPresentationOutline(input)

    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline', 'repair'])
    const repair = requests[2]!.user
    expect(repair).toContain('<previous_answer>')
    expect(repair).toContain(
      'slides.2.sources: "The steering meeting ends here. Thank you." names no sentence of the transcript'
    )
    expect(repair).toContain(
      'slides.2.covers: R1 is named, but 60, 5 of "Lieferung der 60 Scanner verzögert sich um 5 Wochen" are not written on this slide'
    )
    expect(repair).toContain(
      'Not covered by any slide: N1 (Projektplan an alle schicken (Anna, 20. Oktober))'
    )
    expect(result.incomplete).toEqual([])
    expect(result.info).toMatchObject({
      repair_attempted: true,
      model_requests: 3,
      grounding: { status: 'verified' },
      facts: { not_in_presentation: [] },
    })
  })

  it('keeps an exact revision deck and full notes while reporting uncovered facts and missing ranges', async () => {
    const deck = {
      schema: 'presentation.v1',
      title: 'Unchanged ten slides',
      slides: Array.from({ length: 10 }, (_, i) => ({
        layout: 'title',
        title: `Slide ${i + 1}`,
        notes: `Full notes ${i + 1}\n\nQuelle: historical\nQuelle: historical`,
        sources: [],
        covers: [],
      })),
    }
    const { input } = setup({
      answers: [final(deck), final(deck)],
      transcript: {
        status: 'partial',
        missing_ranges: [{ from_seconds: 12, to_seconds: 24, reason: 'failed' }],
      },
    })
    const result = await buildPresentationOutline(input)
    expect(result.spec.slides).toEqual(deck.slides.map(({ sources, covers, ...slide }) => slide))
    expect(result.spec.slides).toHaveLength(10)
    expect(result.incomplete).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'FACTS_NOT_IN_PRESENTATION',
          message_de: expect.stringContaining('Projektplan an alle schicken (Anna, 20. Oktober)'),
        }),
        expect.objectContaining({
          code: 'COVERAGE_NOT_CHECKED',
          message_en: expect.stringContaining('00:12'),
        }),
      ])
    )
    expect(result.incomplete.map((entry) => entry.message).join(' ')).not.toContain(
      'auf der Folie „Nicht in der Präsentation“'
    )
    expect(result.info.facts.not_in_presentation).toEqual(['D1', 'R1', 'N1'])
  })

  it('reports the deck as incomplete and names the slide when the correction still invents a source', async () => {
    const bad = {
      ...DECK,
      slides: [
        ...DECK.slides.slice(0, 3),
        {
          layout: 'bullets',
          title: 'Nächste Schritte',
          bullets: ['Es wurden keine nächsten Schritte genannt'],
          sources: ['Next steps were listed on the agenda but no actions were stated'],
          covers: [],
        },
      ],
    }
    const { input } = setup({ answers: [final(bad), final(bad)] })
    const result = await buildPresentationOutline(input)

    expect(result.incomplete.map((entry) => entry.code)).toEqual([
      'SOURCES_NOT_VERIFIED',
      'FACTS_NOT_IN_PRESENTATION',
    ])
    expect(result.incomplete[0]!.message).toContain('„Nächste Schritte“')
    // Both languages are there whatever language the deck is in.
    expect(result.incomplete[1]).toMatchObject({
      message_de: expect.stringContaining('nicht verifiziert'),
      message_en: expect.stringContaining('is unverified'),
    })
    expect(result.info.grounding).toMatchObject({
      status: 'partly_unverified',
      unverified_slides: [4],
    })
    expect(result.info.facts.not_in_presentation).toEqual(['N1'])
    expect(result.spec.slides).toHaveLength(bad.slides.length)
    expect(result.incomplete[1]!.message_de).toContain('Projektplan an alle schicken (Anna, 20. Oktober)')
    // The invented sentence is never written into the notes as a source.
    expect(result.spec.slides[3]!.notes).toBeUndefined()
  })

  it('does not use a fact whose quote is not in the transcript', async () => {
    const { input, requests } = setup({
      facts: final({
        ...FACTS,
        numbers: [{ text: 'Umsatz 3 Millionen', quote: 'Der Umsatz liegt bei 3 Millionen Euro' }],
      }),
      answers: [final(DECK)],
    })
    const result = await buildPresentationOutline(input)
    expect(requests[1]!.user).not.toContain('Umsatz 3 Millionen')
    expect(result.info.facts).toMatchObject({ found: 4, unverified: 1, by_kind: { number: 0 } })
    expect(result.incomplete).toEqual([])
  })

  it('still builds the deck when the facts cannot be read, and says the completeness was not checked', async () => {
    const { input } = setup({ facts: final('I found three decisions.'), answers: [final(DECK)] })
    const result = await buildPresentationOutline(input)
    expect(result.info.facts.status).toBe('unavailable')
    expect(result.incomplete).toEqual([expect.objectContaining({ code: 'COVERAGE_NOT_CHECKED' })])
    expect(result.spec.slides).toHaveLength(DECK.slides.length)
  })

  it('accepts JSON in a code fence and drops a template the model set itself', async () => {
    const { input } = setup({
      answers: [final('```json\n' + JSON.stringify({ ...DECK, template: 'pitch' }) + '\n```')],
      title: 'Mein Titel',
    })
    const result = await buildPresentationOutline(input)
    expect(result.spec.template).toBe('minutes')
    expect(result.spec.title).toBe('Mein Titel')
  })

  it('treats an answer cut off at the output limit as invalid, not as a short deck', async () => {
    const { input, requests } = setup({
      answers: [
        { text: '{"schema":"presentation.v1","slides":[', stop_reason: 'length', usage: { output_tokens: 8192 } },
        final(DECK),
      ],
    })
    const result = await buildPresentationOutline(input)
    expect(requests[2]!.user).toContain('cut off at the model output limit')
    expect(requests[2]!.purpose).toBe('repair')
    expect(requests[2]!.user).toContain('8192 output tokens (stop_reason=length)')
    expect(requests[2]!.user).toContain('The answer is not valid JSON:')
    expect(requests[2]!.user).toContain('compact JSON without indentation')
    expect(requests[2]!.user).toContain('never silently drop content to fit')
    expect(requests).toHaveLength(3) // Facts, outline, one existing correction round.
    expect(result.spec.slides).toHaveLength(DECK.slides.length)
  })

  it('never accepts a truncated repair as a deck and retains the measured validator diagnostics', async () => {
    const truncated = { text: '{"slides":[', stop_reason: 'length', usage: { output_tokens: 8192 } }
    const { input, requests, trace } = setup({ answers: [truncated, truncated] })
    await expect(buildPresentationOutline(input)).rejects.toMatchObject({
      code: 'OUTLINE_INVALID',
      details: { repair_attempted: true, issues: expect.arrayContaining([
        expect.stringContaining('8192 output tokens'),
        expect.stringContaining('not valid JSON'),
      ]) },
    })
    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline', 'repair'])
    expect(trace.slice(1).map((entry) => entry.answer)).toEqual([truncated.text, truncated.text])
  })

  it('fails with the problems when no answer is a presentation', async () => {
    const { input, requests } = setup({ answers: [final('nope'), final({ slides: [] })] })
    input.model.describe = async () => ({ provider: 'tokenplan', model: 'tokenplan/deepseek-v4.1-flash',
      context_window: null, profile_source: 'runtime_profile_binding' })
    const attempt = buildPresentationOutline(input)
    await expect(attempt).rejects.toBeInstanceOf(AudioPresentationOutlineError)
    await expect(attempt).rejects.toMatchObject({
      code: 'OUTLINE_INVALID',
      details: { provider: 'tokenplan', model: 'tokenplan/deepseek-v4.1-flash', repair_attempted: true },
    })
    await expect(attempt).rejects.toThrow('The model tokenplan/deepseek-v4.1-flash (provider tokenplan) did not return')
    expect(requests).toHaveLength(3)
  })

  it('keeps a readable first answer when the correction itself is unreadable', async () => {
    const ungrounded = {
      ...DECK,
      slides: [...DECK.slides.slice(0, 3), { ...DECK.slides[3], sources: [] }],
    }
    const { input } = setup({ answers: [final(ungrounded), final('{"slides": 5}')] })
    const result = await buildPresentationOutline(input)
    expect(result.spec.slides.slice(0, 4).map((slide) => slide.title)).toEqual(
      DECK.slides.map((slide) => slide.title)
    )
    expect(result.incomplete).toEqual([expect.objectContaining({ code: 'SOURCES_NOT_VERIFIED' })])
  })

  it('gives the model the measured capacity and continues an overflowing table on a further slide', async () => {
    const rows = Array.from({ length: 6 }, (_, index) => [
      `Aufgabe ${index + 1}`,
      'Anna',
      '20. Oktober',
    ])
    const deck = {
      ...DECK,
      slides: [...DECK.slides.slice(0, 3), { ...DECK.slides[3], rows }],
    }
    const measured: number[] = []
    const { input, requests, steps } = setup({
      answers: [final(deck)],
      fit: {
        capacity: async () => 'Measured capacity of this template: table with 3 columns: 3 rows.',
        // A table fits with up to three rows.
        measure: async (spec) => {
          measured.push(spec.slides.length)
          return spec.slides.flatMap((slide, index) =>
            (slide.rows?.length ?? 0) > 3 ? [index] : []
          )
        },
      },
    })
    const result = await buildPresentationOutline(input)

    expect(requests[1]!.user).toContain(
      '<slide_capacity>\nMeasured capacity of this template: table with 3 columns: 3 rows.\n</slide_capacity>'
    )
    // No further model request: the rows are moved, not rewritten.
    expect(requests).toHaveLength(2)
    // One same-layout title-only probe distinguishes row overflow from an overlong heading.
    expect(measured).toEqual([4, 4, 5])
    const titles = result.spec.slides.map((slide) => slide.title)
    expect(titles).toEqual([
      'Quartalsrunde',
      'Beschlüsse',
      'Risiken',
      'Nächste Schritte',
      'Nächste Schritte (Fortsetzung)',
    ])
    expect([...result.spec.slides[3]!.rows!, ...result.spec.slides[4]!.rows!]).toEqual(rows)
    expect(result.spec.slides[4]!.headers).toEqual(['Aufgabe', 'Wer', 'Bis'])
    expect(result.info.layout).toEqual({
      status: 'fits',
      capacity_given: true,
      overflowing_at_first: [4],
      continuation_slides: 1,
      model_repair_attempted: false,
    })
    expect(result.info.actual_slide_count).toBe(5)
    expect(result.info.actual_slide_count).toBe(result.spec.slides.length)
    expect(steps).toContain('fitting')
  })

  it('asks the model once when a slide cannot be continued, with the slide numbers', async () => {
    const long = {
      ...DECK.slides[1],
      bullets: [`Budget von 40.000 Euro freigegeben ${'x'.repeat(900)}`],
    }
    const deck = { ...DECK, slides: [DECK.slides[0], long, ...DECK.slides.slice(2)] }
    const { input, requests } = setup({
      answers: [final(deck), final({ slide: DECK.slides[1], condensed_content: ['Auxiliary text was condensed.'] })],
      fit: {
        capacity: async () => null,
        measure: async (spec) =>
          spec.slides.flatMap((slide, index) =>
            (slide.bullets ?? []).some((bullet) => bullet.length > 500) ? [index] : []
          ),
      },
    })
    const result = await buildPresentationOutline(input)
    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline', 'fit_repair'])
    expect(requests[2]!.system).toContain('Rewrite ONLY slide 2')
    expect(requests[2]!.user).toContain('Slide 2, field bullets.0: actual length 935, limit 2000')
    expect(result.info.layout).toMatchObject({ status: 'fits', model_repair_attempted: true })
    expect(result.spec.slides[1]!.bullets).toEqual(['Budget von 40.000 Euro freigegeben'])
  })

  it('delivers a measured, disclosed excerpt when the unbounded slide still does not fit', async () => {
    const long = {
      ...DECK.slides[1],
      bullets: [`Budget von 40.000 Euro freigegeben ${'x'.repeat(900)}`],
    }
    const deck = { ...DECK, slides: [DECK.slides[0], long, ...DECK.slides.slice(2)] }
    const { input } = setup({
      answers: [final(deck), final(deck)],
      fit: {
        capacity: async () => null,
        measure: async (spec) =>
          spec.slides.flatMap((slide, index) =>
            (slide.bullets ?? []).some((bullet) => bullet.length > 500) ? [index] : []
          ),
      },
    })
    const result = await buildPresentationOutline(input)
    expect(result.spec.slides[1]!.bullets).toEqual(['Budget von 40.000 Euro freigegeben…'])
    expect(result.incomplete).toContainEqual(expect.objectContaining({ code: 'PRESENTATION_FIELD_SHORTENED' }))
    expect(result.info.condensed_content!.join()).toContain(JSON.stringify(long.bullets[0]))
    expect(await input.fit!.measure(result.spec)).toEqual([])

  })

  it('condenses part by part when the transcript does not fit, and says the checks did not run', async () => {
    const line = (index: number) =>
      `[00:${String(index).padStart(2, '0')}:00] ${'Wort '.repeat(400)}`
    const text = Array.from({ length: 30 }, (_, index) => line(index)).join('\n')
    const window = AUDIO_PRESENTATION_OUTLINE_ANSWER_RESERVE_TOKENS + 9_000
    expect(estimateTokens(text)).toBeGreaterThan(9_000)
    const { input, requests } = setup({ contextWindow: window, transcript: { text }, answers: [] })
    let summaries = 0
    input.model.complete = async (request) => {
      requests.push(request)
      if (request.purpose === 'summary') {
        summaries += 1
        return final(`Zusammenfassung ${summaries}`)
      }
      return final({
        ...DECK,
        slides: DECK.slides.map(({ sources: _s, covers: _c, ...slide }) => slide),
      })
    }
    const result = await buildPresentationOutline(input)

    expect(summaries).toBeGreaterThan(1)
    expect(requests.map((request) => request.purpose)).not.toContain('facts')
    expect(result.info).toMatchObject({
      mode: 'summaries',
      fit: 'does_not_fit',
      summary_groups: summaries,
      model_requests: summaries + 1,
      facts: { status: 'not_run' },
      grounding: { status: 'not_run' },
    })
    // Every character of the transcript went to exactly one summary request.
    const sent = requests
      .filter((request) => request.purpose === 'summary')
      .map((request) => request.user.slice(request.user.indexOf('\n\n') + 2))
      .join('\n')
    expect(sent).toBe(text.trim())
    const outline = requests[requests.length - 1]!
    expect(outline.user).toContain('is a condensed version of the complete recording')
    expect(outline.user).toContain('<condensed_transcript>')
    expect(outline.user).toContain('Zusammenfassung 1')
    expect(outline.user).not.toContain('Wort Wort Wort')
    // The quotes of a condensed text cannot be checked against the recording: said, not hidden.
    expect(outline.system).not.toContain('"sources"')
    expect(result.incomplete).toEqual([expect.objectContaining({ code: 'CHECKS_NOT_RUN' })])
    expect(result.spec.slides).toHaveLength(DECK.slides.length)
  })

  it('names the numbers when even the summaries do not fit', async () => {
    const text = Array.from({ length: 40 }, () => 'Satz. '.repeat(300)).join('\n')
    const window = AUDIO_PRESENTATION_OUTLINE_ANSWER_RESERVE_TOKENS + 4_000
    const { input } = setup({ contextWindow: window, transcript: { text }, answers: [] })
    input.model.complete = async () => final('lang '.repeat(3_000))
    await expect(buildPresentationOutline(input)).rejects.toMatchObject({
      code: 'TRANSCRIPT_TOO_LONG_FOR_MODEL',
      details: { context_window: window, stage: 'summaries_do_not_fit' },
    })
  })

  it('sends everything and reports the fit as unknown when the model record has no window', async () => {
    const { input, requests } = setup({ contextWindow: null, answers: [final(DECK)] })
    const result = await buildPresentationOutline(input)
    expect(requests).toHaveLength(2)
    expect(result.info).toMatchObject({
      mode: 'full_transcript',
      fit: 'unknown',
      context_window: null,
    })
  })

  it('reports all missing ranges without adding slides or notes', async () => {
    const { input, requests } = setup({
      answers: [final(DECK)],
      transcript: {
        status: 'partial',
        missing_ranges: [
          { from_seconds: 600, to_seconds: 1200, reason: 'x' },
          { from_seconds: 3600, to_seconds: 4200, reason: 'x' },
        ],
      },
    })
    const result = await buildPresentationOutline(input)
    expect(requests[1]!.user).toContain('The transcript is INCOMPLETE')
    expect(result.spec.slides).toHaveLength(DECK.slides.length)
    expect(result.spec.slides[0]!.notes).toBeUndefined()
    expect(result.incomplete).toEqual([expect.objectContaining({ code: 'COVERAGE_NOT_CHECKED',
      message_de: expect.stringContaining('00:10:00–00:20:00, 01:00:00–01:10:00') })])
    expect(result.info.missing_ranges_slides).toBe(0)
  })

  it('reports a long gap list completely without adding slides', async () => {
    const ranges = Array.from({ length: 14 }, (_, i) => ({ from_seconds: i * 60, to_seconds: i * 60 + 30 }))
    const { input } = setup({ answers: [final(DECK)], transcript: { status: 'partial', missing_ranges: ranges } })
    const result = await buildPresentationOutline(input)
    expect(result.spec.slides).toHaveLength(DECK.slides.length)
    const notice = result.incomplete.find(entry => entry.code === 'COVERAGE_NOT_CHECKED')!
    for (let i = 0; i < ranges.length; i += 1) {
      expect(notice.message_en).toContain(`00:${String(i).padStart(2, '0')}:00–00:${String(i).padStart(2, '0')}:30`)
    }
  })

  it('refuses a recording without any transcribed text', async () => {
    const { input } = setup({ answers: [], transcript: { text: '   ' } })
    await expect(buildPresentationOutline(input)).rejects.toMatchObject({
      code: 'TRANSCRIPT_EMPTY',
    })
  })

  it('splits text without losing a character, also when there is no line or sentence end', () => {
    const text = `${'a'.repeat(1000)}\nKurz. ${'b '.repeat(200)}`
    const groups = splitIntoGroups(text, 50, estimateTokens)
    expect(groups.every((group) => estimateTokens(group) <= 50)).toBe(true)
    expect(groups.join('\n').replace(/\s/g, '')).toBe(text.replace(/\s/g, ''))
  })
})

/**
 * Reduced from the owner job `97f88fcd…` (2026-10-09, transcript language `de`): the facts answer
 * came back as English sentences over a German recording, and those sentences then reached the
 * German report (`incomplete[].message_de`) and the German appendix slide.
 */
const FACTS_EN = {
  decisions: [
    {
      text: 'The budget of 40,000 euros is approved',
      quote: 'Wir geben das Budget von 40.000 Euro frei',
    },
  ],
  risks: [
    {
      text: 'The delivery of the 60 scanners is delayed',
      quote: 'Die Lieferung der 60 Scanner verzögert sich um 5 Wochen',
    },
  ],
  next_steps: [
    {
      text: 'Send the project plan to everyone',
      owner: 'Anna',
      due: '20 October',
      quote: 'Anna schickt den Projektplan bis zum 20. Oktober an alle',
    },
  ],
  numbers: [],
}

describe('the language of the extracted facts follows the transcript', () => {
  it('writes the facts request in the language of the transcript, not of the slides', () => {
    expect(factsRequestLanguage('de')).toBe('de')
    expect(factsRequestLanguage('de-DE')).toBe('de')
    expect(factsRequestLanguage('en')).toBe('en')
    // No language on the transcript: its own text decides, never a default to English.
    expect(factsRequestLanguage(null, TRANSCRIPT)).toBe('de')
    const german = factsSystem('de')
    expect(german).toContain('in the language of the transcript')
    expect(german).toContain('Translate nothing')
    expect(german).toContain('The transcript is written in German')
    expect(german).not.toMatch(/Du liest|Sprache des Transkripts/)
  })

  it('uses sentence-source attribution for documents without inventing an audio speaker', () => {
    const german = factsSystem('de', 'document')
    const english = factsSystem('en', 'text')
    expect(german).toContain('COMPLETE document')
    expect(german).toContain('language of the document')
    expect(german).toContain('Source attribution')
    expect(german).not.toContain('Speaker attribution')
    expect(german).not.toContain('audio recording')
    expect(english).toContain('COMPLETE source text')
    expect(english).toContain('Source attribution')
    expect(english).not.toContain('Speaker attribution')
    expect(english).not.toContain('audio recording')
  })

  it('names an item written in the other language and leaves an ambiguous one alone', () => {
    expect(detectFactLanguage('Peter H. is the new managing director')).toBe('en')
    expect(detectFactLanguage('Als Softwarelieferant wurde LogiWare gewählt')).toBe('de')
    expect(detectFactLanguage('Budget: 480.000 €')).toBe(null)
    const facts: OutlineFact[] = [
      {
        id: 'D1',
        kind: 'decision',
        text: 'The budget is approved',
        owner: null,
        due: null,
        sources: ['S1'],
      },
      {
        id: 'K1',
        kind: 'number',
        text: 'Budget von 40.000 Euro',
        owner: null,
        due: null,
        sources: ['S1'],
      },
    ]
    expect(factsInWrongLanguage(facts, 'de')).toEqual(['D1'])
    expect(factsInWrongLanguage(facts, 'en')).toEqual(['K1'])
  })

  it('re-extracts English items over a German recording and keeps the German answer', async () => {
    const { input, requests } = setup({
      answers: [final(DECK)],
      factsSequence: [final(FACTS_EN), final(FACTS)],
    })
    const result = await buildPresentationOutline(input)
    const factsRequests = requests.filter((request) => request.purpose === 'facts')
    expect(factsRequests).toHaveLength(2)
    expect(factsRequests[0].system).toContain('You read the COMPLETE transcript')
    expect(factsRequests[1].user).toContain('<problems>')
    expect(factsRequests[1].user).toContain('not in the language of the transcript')
    // The German answer is kept: nothing was translated here and nothing was dropped.
    expect(result.info.facts.found).toBe(3)
    expect(result.info.facts.not_in_presentation).toEqual([])
    expect(result.incomplete.map((entry) => entry.code)).not.toContain(
      'FACTS_LANGUAGE_NOT_ENFORCED'
    )
  })

  it('leaves a German facts answer untouched: one request, no language note', async () => {
    const { input, requests } = setup({ answers: [final(DECK)] })
    const result = await buildPresentationOutline(input)
    expect(requests.filter((request) => request.purpose === 'facts')).toHaveLength(1)
    expect(result.info.facts.found).toBe(3)
    expect(result.incomplete.map((entry) => entry.code)).not.toContain(
      'FACTS_LANGUAGE_NOT_ENFORCED'
    )
  })

  it('reports items that stay in the wrong language instead of hiding or dropping them', async () => {
    const { input, requests } = setup({
      answers: [final(DECK), final(DECK)],
      factsSequence: [final(FACTS_EN)],
    })
    const result = await buildPresentationOutline(input)
    expect(requests.filter((request) => request.purpose === 'facts')).toHaveLength(2)
    expect(result.info.facts.found).toBe(3)
    // Ruling 2026-10-09 20:05 UTC: items that stay in the wrong language are kept verbatim and
    // WARNED — never incomplete, so the job never goes partial over them and the status line never
    // shows them.
    const note = result.warnings.find((entry) => entry.code === 'FACTS_LANGUAGE_NOT_ENFORCED')
    expect(note?.message_de).toContain('not in the language of the transcript')
    expect(result.incomplete.map((entry) => entry.code)).not.toContain(
      'FACTS_LANGUAGE_NOT_ENFORCED'
    )
    expect(result.incomplete).toEqual([])
  })
})

const EMPTY_FACTS = { decisions: [], risks: [], next_steps: [], numbers: [] }

describe('BOX5 bounded presentation recovery', () => {
  it('reports count, structural and all field bounds together, including errors beyond the old diagnostic cap', async () => {
    const bad = { ...DECK, slides: [
      { ...DECK.slides[0], body: '' },
      ...Array.from({ length: 22 }, () => ({ layout: 'table', title: 'T'.repeat(301),
        headers: ['A', 'B'], rows: [['Long clause. '.repeat(40), 'B', 'extra cell']], sources: ['S1'], covers: [] })),
    ] }
    const { input, requests } = setup({ answers: [final(bad), final({ ...DECK, condensed_content: [] })], facts: final(EMPTY_FACTS) })
    input.requested_content_slide_count = 3
    const result = await buildPresentationOutline(input)
    const repair = requests.find((request) => request.purpose === 'repair')!
    expect(repair.user).toContain('received 22 content slides')
    expect(repair.user).toContain('Slide 1, field body')
    expect(repair.user).toContain('actual length 0; limit 1')
    expect(repair.user).toContain('Slide 23, field title')
    expect(repair.user).toContain('actual length 301; limit 300')
    expect(repair.user).toContain('Slide 23, field rows.0.0')
    expect(repair.user).toContain('Table row must contain exactly 2 cells')
    expect(result.spec.slides).toHaveLength(4)
  })

  it('delivers a fitting count deviation as partial metadata after the existing single correction', async () => {
    const short = { ...DECK, slides: DECK.slides.slice(0, 3), condensed_content: [] }
    const { input, requests } = setup({ answers: [final(short), final(short)], facts: final(EMPTY_FACTS),
      fit: { capacity: async () => 'If a heading exceeds its layout limit, continue it. Never shorten what was said to make it fit.', measure: async () => [] } })
    input.requested_content_slide_count = 3
    const result = await buildPresentationOutline(input)
    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline', 'repair'])
    expect(result.info).toMatchObject({ requested_content_slide_count: 3, actual_content_slide_count: 2, title_slide_count: 1 })
    const deviation = result.incomplete.find((notice) => notice.code === 'CONTENT_SLIDE_COUNT_DEVIATION')!
    expect(deviation.message_de).toContain('Angefragt: 3')
    expect(deviation.message_de).toContain('Geliefert: 2')
    expect(deviation.message_en).toContain('after the correction')
    expect(requests[1]!.system).not.toContain('split data across explicit further source slides')
    expect(requests[1]!.user).not.toContain('Never shorten what was said')
    expect(JSON.stringify(result.spec)).not.toContain('CONTENT_SLIDE_COUNT_DEVIATION')
  })

  it('repairs an isolated schema bound on only that slide, then preserves whole tokens and the complete original on deterministic fallback', async () => {
    const value = `Approved budget 1000000 EUR. ${'Further details are unchanged. '.repeat(20)}`
    const original = { schema: 'presentation.v1', condensed_content: [], slides: [DECK.slides[0],
      { layout: 'table', title: 'Budget', headers: ['Detail'], rows: [[value]], sources: ['S1'], covers: ['D1'],
        notes: 'Wir geben das Budget von 40.000 Euro frei.' },
    ] }
    const { input, requests } = setup({ answers: [final(original), final('invalid JSON')], facts: final(FACTS) })
    input.requested_content_slide_count = 1
    const result = await buildPresentationOutline(input)
    const repair = requests.find((request) => request.purpose === 'repair')!
    expect(repair.system).toContain('Rewrite ONLY slide 2')
    expect(repair.user).toContain('field rows.0.0')
    expect(repair.user).toContain(`actual length ${value.length}; limit 300`)
    expect(repair.user).not.toContain('<previous_answer>')
    expect(repair.user).toContain('<previous_slide number="2">')
    expect(result.spec.slides[1]!.rows![0]![0]).toMatch(/\.\u2026$/u)
    expect(result.spec.slides[1]!.rows![0]![0]).toContain('1000000 EUR')
    expect(result.spec.slides[1]!.notes).not.toContain('shortened')
    const notice = result.incomplete.find((entry) => entry.code === 'PRESENTATION_FIELD_SHORTENED')!
    expect(notice.message).toContain(JSON.stringify(value))
    expect(notice.message).toContain('rows.0.0')
    expect(result.info.facts.not_in_presentation).toContain('D1')
  })

  it('rejects serialized slide syntax before any shortening and keeps the prior valid slide for measured field repair', async () => {
    const cell = 'First clause. Remaining detail.'
    const original = { ...DECK, condensed_content: [], slides: [DECK.slides[0], DECK.slides[1],
      { ...DECK.slides[3], headers: ['Detail'], rows: [[cell]] }, DECK.slides[2]] }
    const corruption = 'Innocent prefix. '.repeat(30) + '"layout":"bullets","rows":[["swallowed deck"]]'
    const replacement = { slide: { ...original.slides[2], rows: [[corruption]] }, condensed_content: [] }
    const { input, requests } = setup({ answers: [final(original), final(replacement)], facts: final(EMPTY_FACTS), fit: {
      capacity: async () => '- table with 1 columns: 3 rows with cells of at most 20 characters.',
      measure: async (deck) => deck.slides.flatMap((slide, index) => slide.rows?.some((row) => row.some((text) => text.length > 20)) ? [index] : []),
    } })
    input.requested_content_slide_count = 3
    const result = await buildPresentationOutline(input)
    expect(requests[2]!.system).toContain('Rewrite ONLY slide 3')
    expect(requests[2]!.user).toContain('field rows.0.0: actual length 31, limit 20')
    expect(result.spec.slides[2]!.layout).toBe('table')
    expect(result.spec.slides[2]!.rows).toEqual([['First clause.…']])
    expect(result.spec.slides[2]!.headers).toEqual(['Detail'])
    expect(JSON.stringify(result.spec)).not.toContain('Innocent prefix')
    expect(result.info.condensed_content!.join()).toContain(JSON.stringify(cell))
    expect(result.info.condensed_content!.join()).toContain('rows.0.0')
    expect(result.spec.slides).toHaveLength(4)
  })

  it('retains a usable deck after correction transport failure and still honors cancellation', async () => {
    const short = { ...DECK, condensed_content: [], slides: DECK.slides.slice(0, 3) }
    const { input } = setup({ answers: [final(short)], facts: final(EMPTY_FACTS) })
    input.requested_content_slide_count = 3
    const result = await buildPresentationOutline(input)
    expect(result.info.actual_content_slide_count).toBe(2)
    expect(result.incomplete.some((notice) => notice.code === 'CONTENT_SLIDE_COUNT_DEVIATION')).toBe(true)
    let stopped = false
    const cancelled = setup({ answers: [final(short)], facts: final(EMPTY_FACTS) }).input
    cancelled.requested_content_slide_count = 3
    cancelled.throwIfStopped = () => { if (stopped) throw new Error('cancelled') }
    const complete = cancelled.model.complete
    cancelled.model.complete = async (request) => {
      if (request.purpose === 'repair') { stopped = true; throw new Error('repair unavailable') }
      return complete(request)
    }
    await expect(buildPresentationOutline(cancelled)).rejects.toThrow('cancelled')
  })
})

describe('BOX5 valid slide repair and remaining hard boundaries', () => {
  it('accepts a valid correction of only the over-bound slide and retains every other slide', async () => {
    const original = { ...DECK, condensed_content: [], slides: [DECK.slides[0],
      { ...DECK.slides[3], headers: ['Detail'], rows: [['Details. '.repeat(50)]] }] }
    const correctedSlide = { ...original.slides[1], rows: [['Details.']] }
    const { input, requests } = setup({ answers: [final(original), final({ slide: correctedSlide,
      condensed_content: ['Details wurden verdichtet; die vollständige Quelle bleibt zugänglich.'] })], facts: final(EMPTY_FACTS) })
    input.requested_content_slide_count = 1
    const result = await buildPresentationOutline(input)
    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline', 'repair'])
    expect(result.spec.slides[0]!.title).toBe(original.slides[0]!.title)
    expect(result.spec.slides[1]!.rows).toEqual([['Details.']])
    expect(result.info.actual_content_slide_count).toBe(1)
    expect(result.info.condensed_content).toContain('Details wurden verdichtet; die vollständige Quelle bleibt zugänglich.')
    expect(result.info.condensed_content!.join()).toContain(original.slides[1]!.rows![0]![0])
    expect(result.info.condensed_content!.join()).toContain('Complete replacement visible content')
    expect(result.incomplete.some((notice) => notice.code === 'CONTENT_CONDENSED_FOR_SLIDE_COUNT')).toBe(true)
  })

  it('never accepts an initial serialized-syntax cell by shortening away the invalid suffix', async () => {
    const junk = 'Safe-looking clause. '.repeat(30) + '"layout":"table","rows":[["lost structure"]]'
    const bad = { schema: 'presentation.v1', slides: [DECK.slides[0],
      { layout: 'table', title: 'Invalid', headers: ['A'], rows: [[junk]], sources: ['S1'], covers: [] }] }
    const { input } = setup({ answers: [final(bad), final(bad)], facts: final(EMPTY_FACTS) })
    input.requested_content_slide_count = 1
    await expect(buildPresentationOutline(input)).rejects.toMatchObject({ code: 'OUTLINE_INVALID' })
  })

  it('still refuses a physically unusable template after testing the minimal disclosed excerpt', async () => {
    const { input } = setup({ answers: [final({ ...DECK, condensed_content: [] }), final('unparsable')], facts: final(EMPTY_FACTS),
      fit: { capacity: async () => null, measure: async () => [0] } })
    input.requested_content_slide_count = 3
    await expect(buildPresentationOutline(input)).rejects.toMatchObject({ code: 'OUTLINE_DOES_NOT_FIT',
      message: expect.stringContaining('template cannot display a usable valid deck') })
  })
})

describe('BOX7 unbounded recovery and visible provenance labels', () => {
  it('reports all structural and field errors together without a requested count', async () => {
    const bad = { schema: 'presentation.v1', slides: [
      ...Array.from({ length: 22 }, () => ({ layout: 'table', title: 'T'.repeat(301),
        headers: ['A', 'B'], rows: [['Detail. '.repeat(50), 'B', 'extra']], sources: ['S1'], covers: [] })),
    ] }
    const { input, requests } = setup({ answers: [final(bad), final(DECK)], facts: final(EMPTY_FACTS) })
    const result = await buildPresentationOutline(input)
    const repairs = requests.filter((request) => request.purpose === 'repair')
    expect(repairs).toHaveLength(1)
    expect(repairs[0]!.user).toContain('Slide 22, field title')
    expect(repairs[0]!.user).toContain('actual length 301; limit 300')
    expect(repairs[0]!.user).toContain('Slide 22, field rows.0.0')
    expect(repairs[0]!.user).toContain('Table row must contain exactly 2 cells')
    expect(result.spec.slides).toHaveLength(4)
  })

  it('continues an over-bound table cell losslessly before any model wording repair or shortening', async () => {
    const value = 'Approved budget 1000000 EUR. ' + 'Further details are unchanged. '.repeat(20).trimEnd()
    const original = { schema: 'presentation.v1', slides: [DECK.slides[0],
      { layout: 'table', title: 'Budget', headers: ['Detail', 'Owner'], rows: [[value, 'Anna']],
        sources: ['S1'], covers: [] },
    ] }
    const { input, requests } = setup({ answers: [final(original), final('invalid JSON')], facts: final(EMPTY_FACTS) })
    const result = await buildPresentationOutline(input)
    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline'])
    expect(result.info.layout.continuation_slides).toBe(result.spec.slides.length - 2)
    const cells = result.spec.slides.slice(1).flatMap((slide) => slide.rows!.map((row) => row[0]!))
    expect(cells.join(' ')).toBe(value)
    expect(cells.every((cell) => cell.length <= 300)).toBe(true)
    expect(result.spec.slides.slice(1).flatMap((slide) => slide.rows!.map((row) => row[1]!))).toEqual(Array(result.spec.slides.length - 1).fill('Anna'))
    expect(result.info.condensed_content ?? []).toEqual([])
    expect(result.incomplete.some((item) => item.code === 'PRESENTATION_FIELD_SHORTENED')).toBe(false)
  })

  it('repairs labels at the continued slide indices while preserving original source and cell content', async () => {
    const value = 'Approved budget 1000000 EUR. ' + 'Further details are unchanged. '.repeat(20).trimEnd()
    const original = { schema: 'presentation.v1', slides: [DECK.slides[0],
      { layout: 'table', title: 'S1: Budget', headers: ['Detail'], rows: [[value]], sources: ['S1'], covers: [] },
    ] }
    const { input } = setup({ answers: [final(original)], facts: final(EMPTY_FACTS) })
    const repairRequests: string[] = []
    const complete = input.model.complete
    input.model.complete = async (request) => {
      if (request.purpose !== 'repair') return complete(request)
      repairRequests.push(request.user)
      const previous = request.user.match(/<previous_slide number="(\d+)">\n([^]*?)\n<\/previous_slide>/u)!
      const slide = JSON.parse(previous[2]!)
      expect(slide.rows[0][0].length).toBeLessThanOrEqual(300)
      expect(slide.sources).toEqual(['S1'])
      expect(slide.covers).toEqual([])
      return final({ slide })
    }
    const result = await buildPresentationOutline(input)
    expect(repairRequests).toHaveLength(result.spec.slides.length - 1)
    expect(result.info.layout.continuation_slides).toBe(result.spec.slides.length - 2)
    expect(result.spec.slides.slice(1).flatMap((slide) => slide.rows!.map((row) => row[0]!)).join(' ')).toBe(value)
    expect(presentationVisibleIdLabels(result.spec, ['S1'])).toEqual([])
    expect(result.info.grounding.unverified_slides).toEqual([])
  })

  it('discloses the full original when an unbounded schema field is indivisible', async () => {
    const value = 'UnteilbarerWert'.repeat(40)
    const original = { schema: 'presentation.v1', slides: [DECK.slides[0],
      { layout: 'table', title: 'Wert', headers: ['Wert'], rows: [[value]], sources: ['S1'], covers: [] },
    ] }
    const { input } = setup({ answers: [final(original), final('unparsable')], facts: final(EMPTY_FACTS) })
    const result = await buildPresentationOutline(input)
    expect(result.spec.slides[1]!.rows).toEqual([['…']])
    expect(result.info.condensed_content!.join()).toContain(JSON.stringify(value))
    expect(result.incomplete).toContainEqual(expect.objectContaining({ code: 'PRESENTATION_FIELD_SHORTENED',
      message_en: expect.stringContaining('complete source remains accessible through the job') }))
  })

  it('rejects serialized replacement cells and recovers the prior unbounded deck', async () => {
    const value = 'UnteilbarerWert'.repeat(12)
    const original = { schema: 'presentation.v1', slides: [DECK.slides[0],
      { layout: 'table', title: 'Wert', headers: ['Wert'], rows: [[value]], sources: ['S1'], covers: [] },
    ] }
    const corruption = 'Safe prefix. '.repeat(30) + '"layout":"table","rows":[["lost deck"]]'
    const { input } = setup({ answers: [final(original), final({ slide: { ...original.slides[1], rows: [[corruption]] } })],
      facts: final(EMPTY_FACTS), fit: {
        capacity: async () => '- table with 1 columns: 3 rows with cells of at most 20 characters.',
        measure: async (deck) => deck.slides.flatMap((slide, index) =>
          slide.rows?.some((row) => row.some((cell) => cell.length > 20)) ? [index] : []),
      } })
    const result = await buildPresentationOutline(input)
    expect(JSON.stringify(result.spec)).not.toContain('Safe prefix')
    expect(result.spec.slides[1]!.rows).toEqual([['…']])
    expect(result.info.condensed_content!.join()).toContain(JSON.stringify(value))
    expect(await input.fit!.measure(result.spec)).toEqual([])
    const bad = setup({ answers: [final({ ...original, slides: [original.slides[0],
      { ...original.slides[1], rows: [[corruption]] }] }), final('invalid')], facts: final(EMPTY_FACTS) })
    await expect(buildPresentationOutline(bad.input)).rejects.toMatchObject({ code: 'OUTLINE_INVALID' })
  })

  it('keeps fit recovery cancellable and refuses a physically unusable unbounded template', async () => {
    const unusable = setup({ answers: [final(DECK), final('unparsable')], facts: final(EMPTY_FACTS),
      fit: { capacity: async () => null, measure: async () => [0] } })
    await expect(buildPresentationOutline(unusable.input)).rejects.toMatchObject({ code: 'OUTLINE_DOES_NOT_FIT' })
    const cancelled = setup({ answers: [final(DECK)], facts: final(EMPTY_FACTS),
      fit: { capacity: async () => null, measure: async () => [0] } }).input
    let stopped = false
    cancelled.throwIfStopped = () => { if (stopped) throw new Error('cancelled') }
    const complete = cancelled.model.complete
    cancelled.model.complete = async (request) => {
      if (request.purpose === 'fit_repair') { stopped = true; throw new Error('provider unavailable') }
      return complete(request)
    }
    await expect(buildPresentationOutline(cancelled)).rejects.toThrow('cancelled')
  })

  it('scans every visible field only for issued IDs in label positions, preserving other text and provenance', () => {
    const original = { schema: 'presentation.v1' as const, slides: [
      { layout: 'bullets' as const, title: 'D1: Beschluss', body: 'R4 – Risiko',
        bullets: ['N8: Anna handelt', 'Termin (N2): morgen', 'R7/R8: Risiko', 'D1,N2 – gemeinsam',
          'Papier A4: passt', 'Q3 2026', 'Produkt D1 Pro', 'D1 bleibt im Satz', 'D10: unbekannt'],
        notes: 'Provenienz D1: (N2) R7/R8:', sources: ['S1'], covers: ['D1'] },
      { layout: 'table' as const, title: 'Tabelle', headers: ['S12: Herkunft'], rows: [['(N2)', 'D1: 1000000 EUR']] },
      { layout: 'metrics' as const, title: 'Kennzahlen', metrics: [{ label: 'N8: Aufgabe', value: 'R4 – 40' }] },
    ] }
    const issued = ['D1', 'R4', 'N8', 'N2', 'R7', 'R8', 'S12']
    const labels = presentationVisibleIdLabels(original, issued)
    expect(labels.map((label) => label.field)).toEqual(['title', 'body', 'bullets.0', 'bullets.1', 'bullets.2', 'bullets.3',
      'headers.0', 'rows.0.0', 'rows.0.1', 'metrics.0.label', 'metrics.0.value'])
    const cleaned = removePresentationVisibleIdLabels(original, issued)
    expect(cleaned.slides[0]!.title).toBe(' Beschluss')
    expect(cleaned.slides[0]!.bullets).toEqual([' Anna handelt', 'Termin  morgen', ' Risiko', ' gemeinsam',
      'Papier A4: passt', 'Q3 2026', 'Produkt D1 Pro', 'D1 bleibt im Satz', 'D10: unbekannt'])
    expect(cleaned.slides[0]!.notes).toBe(original.slides[0]!.notes)
    expect((cleaned.slides[0] as typeof original.slides[0]).sources).toEqual(['S1'])
    expect((cleaned.slides[0] as typeof original.slides[0]).covers).toEqual(['D1'])
    expect(cleaned.slides[1]!.rows).toEqual([['…', ' 1000000 EUR']])
    expect(presentationVisibleIdLabels(cleaned, issued)).toEqual([])
  })

  it('requests one named-slide label correction, then removes residual labels without changing factual text', async () => {
    const leakingSlide = { ...DECK.slides[1], title: 'D1: Beschlüsse',
      bullets: ['D1: Budget von 40.000 Euro freigegeben (S2)'] }
    const original = { ...DECK, slides: [DECK.slides[0], leakingSlide, ...DECK.slides.slice(2)] }
    const { input, requests } = setup({ answers: [final(original), final({ slide: leakingSlide })] })
    const result = await buildPresentationOutline(input)
    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline', 'repair'])
    expect(requests[1]!.system).toContain('never print them as labels in any visible title')
    expect(requests[2]!.system).toContain('Rewrite ONLY slide 2')
    expect(requests[2]!.user).toContain('Slide 2, field title: internal ID labels D1')
    expect(requests[2]!.user).toContain('Slide 2, field bullets.0: internal ID labels D1, S2')
    expect(result.spec.slides[1]!.title).toBe(' Beschlüsse')
    expect(result.spec.slides[1]!.bullets).toEqual([' Budget von 40.000 Euro freigegeben '])
    expect(result.spec.slides[2]!.bullets).toEqual(DECK.slides[2]!.bullets)
    expect(result.info.facts.not_in_presentation).toEqual([])
    expect(result.info.condensed_content ?? []).toEqual([])
    expect(presentationVisibleIdLabels(result.spec, ['D1', 'R1', 'N1', 'S1', 'S2', 'S3', 'S4'])).toEqual([])
  })

  it('checks labels introduced by fit repair and deterministically cleans a failed label correction', async () => {
    const long = { ...DECK.slides[1], bullets: ['Budget von 40.000 Euro freigegeben ' + 'x'.repeat(900)] }
    const leaking = { ...DECK.slides[1], bullets: ['D1: Budget von 40.000 Euro freigegeben'] }
    const original = { ...DECK, slides: [DECK.slides[0], long, ...DECK.slides.slice(2)] }
    const { input, requests } = setup({ answers: [final(original), final({ slide: leaking, condensed_content: ['Auxiliary text was condensed.'] }), final('invalid')],
      fit: { capacity: async () => null, measure: async (deck) => deck.slides.flatMap((slide, index) =>
        slide.bullets?.some((text) => text.length > 500) ? [index] : []) } })
    const result = await buildPresentationOutline(input)
    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline', 'fit_repair', 'fit_repair'])
    expect(requests[3]!.user).toContain('Slide 2, field bullets.0: internal ID labels D1')
    expect(result.spec.slides[1]!.bullets).toEqual([' Budget von 40.000 Euro freigegeben'])
    expect(await input.fit!.measure(result.spec)).toEqual([])
  })

  it('checks a whole-deck validation repair for newly introduced labels and corrects only that slide', async () => {
    const leaking = { ...DECK.slides[1], title: 'D1: Beschlüsse' }
    const repaired = { ...DECK, slides: [DECK.slides[0], leaking, ...DECK.slides.slice(2)] }
    const { input, requests } = setup({ answers: [final({ slides: 'invalid' }), final(repaired), final({ slide: leaking })] })
    const result = await buildPresentationOutline(input)
    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline', 'repair', 'repair'])
    expect(requests[3]!.system).toContain('Rewrite ONLY slide 2')
    expect(requests[3]!.user).toContain('Slide 2, field title: internal ID labels D1')
    expect(result.spec.slides[1]!.title).toBe(' Beschlüsse')
    expect(result.info.facts.not_in_presentation).toEqual([])
    expect(presentationVisibleIdLabels(result.spec, ['D1'])).toEqual([])
  })

  it('removes the two stored mid-text labels while preserving their descriptive colon', () => {
    const original = { schema: 'presentation.v1' as const, slides: [{ layout: 'bullets' as const, title: 'Prinzipien',
      bullets: ['Umsetzungsprinzip D4: Bündeln und gemeinsam umsetzen', 'Skalierungsanspruch D6: Wachstum absichern',
        'Produkt D40: eine reale Produktbezeichnung', 'D4 ohne Label im Satz', 'Format A4: lesbar', 'Q3 2026'] }] }
    const labels = presentationVisibleIdLabels(original, ['D4', 'D6'])
    expect(labels.flatMap((label) => label.ids)).toEqual(['D4', 'D6'])
    expect(removePresentationVisibleIdLabels(original, ['D4', 'D6']).slides[0]!.bullets).toEqual([
      'Umsetzungsprinzip: Bündeln und gemeinsam umsetzen', 'Skalierungsanspruch: Wachstum absichern',
      'Produkt D40: eine reale Produktbezeichnung', 'D4 ohne Label im Satz', 'Format A4: lesbar', 'Q3 2026',
    ])
  })

  it('protects source-literal tokens in mixed ID lists and never protects a generated sentence prefix', () => {
    const original = { schema: 'presentation.v1' as const, slides: [{ layout: 'bullets' as const,
      title: 'Produkt D4: Preis', bullets: ['D4/N2: Kontext', '(N2,D4)', 'S12: Quelle', 'Produkt D6: unbekannt'],
      notes: 'S12: provenance marker D6' }] }
    const issued = ['D4', 'N2', 'S12', 'D6']
    const cited = [['Das Produkt D4 ist freigegeben; D60 ist eine andere Bezeichnung.']]
    expect(presentationVisibleIdLabels(original, issued, cited).flatMap((label) => label.ids)).toEqual(['N2', 'N2', 'S12', 'D6'])
    expect(removePresentationVisibleIdLabels(original, issued, cited).slides[0]).toMatchObject({
      title: 'Produkt D4: Preis', bullets: ['D4: Kontext', '(D4)', ' Quelle', 'Produkt: unbekannt'],
      notes: original.slides[0]!.notes,
    })
  })

  it('keeps a literal product ID from the cited sentence and lists the exception in warnings', async () => {
    const literal = { schema: 'presentation.v1', slides: [DECK.slides[0],
      { layout: 'bullets', title: 'Produkt D1: Freigabe', bullets: ['Produkt D1 wurde freigegeben'],
        sources: ['S1'], covers: ['D1'] },
    ] }
    const { input, requests } = setup({ answers: [final(literal)], transcript: { text: 'Produkt D1 wurde freigegeben.' },
      facts: final({ ...EMPTY_FACTS, decisions: [{ text: 'Produkt D1 wurde freigegeben', source: 'S1' }] }) })
    const result = await buildPresentationOutline(input)
    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline'])
    expect(result.spec.slides[1]!.title).toBe('Produkt D1: Freigabe')
    expect(result.incomplete).toEqual([])
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: 'SOURCE_LITERAL_ID_LABEL',
      message_en: expect.stringContaining('Slide 2, field title: D1') }))
  })

  it('matches an exact issued token before a colon after punctuation and respects literal case', () => {
    const original = { schema: 'presentation.v1' as const, slides: [{ layout: 'bullets' as const, title: 'Prinzipien',
      bullets: ['Prinzip—D4: bündeln', 'Produkt d4: anderer Name', 'Produkt D40: anderer Wert', 'D4: interne Kennung'] }] }
    const citedLowerCase = [['Der Produktname d4 und die Kennung D40 sind wörtlich genannt.']]
    expect(presentationVisibleIdLabels(original, ['D4'], citedLowerCase).flatMap((label) => label.ids)).toEqual(['D4', 'D4'])
    expect(removePresentationVisibleIdLabels(original, ['D4'], citedLowerCase).slides[0]!.bullets).toEqual([
      'Prinzip—: bündeln', 'Produkt d4: anderer Name', 'Produkt D40: anderer Wert', ' interne Kennung',
    ])
    const citedExact = [['Das Produkt D4 ist wörtlich genannt.']]
    expect(presentationVisibleIdLabels(original, ['D4'], citedExact)).toEqual([])
    expect(removePresentationVisibleIdLabels(original, ['D4'], citedExact).slides[0]!.bullets).toEqual(original.slides[0]!.bullets)
  })

  it('persists exact issued completion-label IDs and original cited-source literals even without visible labels', async () => {
    const plain = { schema: 'presentation.v1', slides: [DECK.slides[0],
      { layout: 'bullets', title: 'Freigabe', bullets: ['Freigabe erfolgt; Produkt freigegeben; Entscheidung bestätigt; Versand vorbereiten'],
        sources: ['S1'], covers: ['D1', 'D2', 'D3', 'N1'] },
    ] }
    const { input } = setup({ answers: [final(plain)], source_kind: 'document',
      transcript: { text: 'Freigabe erfolgt für Produkt D1, d2 und D30; Produkt freigegeben; Entscheidung bestätigt; Versand vorbereiten.\nN1 bleibt außerhalb der Folienquelle.' },
      facts: final({ ...EMPTY_FACTS,
        decisions: ['Freigabe erfolgt', 'Produkt freigegeben', 'Entscheidung bestätigt'].map((text) => ({ text, source: 'S1' })),
        next_steps: [{ text: 'Versand vorbereiten', source: 'S1' }],
      }) })
    const result = await buildPresentationOutline(input)
    expect(result.info.id_label_provenance).toEqual({
      issued_ids: ['D1', 'D2', 'D3', 'N1', 'S1', 'S2'], source_literal_ids: ['D1'],
    })
    expect(result.spec.slides[1]!.bullets).toEqual(plain.slides[1]!.bullets)
    // d2 differs in case, D30 is not D3, N1 is only in an uncited sentence, and S1/S2
    // are generated prompt prefixes rather than literal original source tokens.
  })
})

describe('BOX7b repair plausibility and complete loss disclosure', () => {
  const coordination = {
    layout: 'table' as const, title: 'Koordinierung', headers: ['Bereich', 'Entscheidung', 'Begründung'],
    rows: [['Koordinierung', 'Bei blockierten Reparaturen weist der Koordinator den nächsten verfügbaren zertifizierten Techniker zu.', 'Minimierung von Ausfallzeiten ']],
    sources: ['S6'], covers: ['D3', 'D5'],
  }

  it('rejects the stored rows [[":"]] answer before padding, even with a condensation declaration', () => {
    const colon = { ...coordination, rows: [[':']] }
    for (const declaration of [[], ['Details shortened']]) {
      const result = presentationSlideRepairAssessment(coordination, colon, declaration, 7)
      expect(result.issues).toContain('Repair table rows must contain exactly 3 plain-text cells without padding')
      expect(result.issues.join()).toContain('punctuation-only')
    }
    const padded = presentationSlideRepairAssessment(coordination, { ...colon, rows: [[':', '', '']] }, ['Shortened'], 7)
    expect(padded.issues.join()).toContain('nonempty text must not become empty or punctuation-only')
  })

  it('keeps the rejected prior slide and continues the full stored sentence with nonempty context', async () => {
    const original = { schema: 'presentation.v1', slides: [DECK.slides[0], { ...coordination,
      title: 'S1: Koordinierung', sources: ['S1'], covers: [] }] }
    const { input, requests } = setup({ answers: [final(original), final({ slide: { ...original.slides[1], rows: [[':']] }, condensed_content: [] })],
      facts: final(EMPTY_FACTS), fit: {
        capacity: async () => '- table with 3 columns: 3 rows with cells of at most 30 characters.',
        measure: async (deck) => deck.slides.flatMap((slide, index) =>
          slide.rows?.some((row) => row.some((cell) => cell.length > 30)) ? [index] : []),
      } })
    const result = await buildPresentationOutline(input)
    expect(requests.some((request) => request.purpose === 'repair')).toBe(true)
    const tables = result.spec.slides.slice(1)
    expect(tables.length).toBeGreaterThan(1)
    expect(tables.flatMap((slide) => slide.rows!.map((row) => row[1]!)).join(' ')).toBe(coordination.rows[0]![1])
    expect(tables.every((slide) => slide.rows!.every((row) => row.length === 3 && row.every((cell) => /[\p{L}\p{N}]/u.test(cell))))).toBe(true)
    expect(tables.flatMap((slide) => slide.rows!.map((row) => row[0]))).toEqual(Array(tables.length).fill('Koordinierung'))
    expect(result.info.condensed_content ?? []).toEqual([])
    expect(await input.fit!.measure(result.spec)).toEqual([])
  })

  it('rejects undeclared lost qualifiers even above the 90% share floor and refuses layout/field changes', () => {
    const original = { layout: 'bullets' as const, title: 'Safety', bullets: ['A supervisor reviews critical repairs before return to service. ' + 'Context remains unchanged. '.repeat(20)] }
    const missing = { ...original, bullets: [original.bullets[0]!.replace('before return to service. ', '')] }
    expect(PRESENTATION_REPAIR_MIN_VISIBLE_TEXT_SHARE).toBe(0.9)
    expect(missing.bullets[0]!.length / original.bullets[0]!.length).toBeGreaterThan(0.9)
    expect(presentationSlideRepairAssessment(original, missing, []).issues.join()).toContain('before, return, to, service')
    expect(presentationSlideRepairAssessment(coordination, { ...coordination, headers: ['A'], rows: [['Value']] }, ['Shortened']).issues.join()).toContain('headers count')
    expect(presentationSlideRepairAssessment(original, { layout: 'title', title: 'Safety', body: original.bullets[0] }, ['Shortened']).issues.join()).toContain('layout family')
  })

  it('accepts declared shortening, retains complete before/after content and marks removed claims uncovered', async () => {
    const long = { ...DECK.slides[1], bullets: ['Budget von 40.000 Euro freigegeben mit ausführlichen Zusatzdetails zur Freigabe'] }
    const shorter = { ...long, bullets: ['Budget freigegeben.'], notes: 'Budget von 40.000 Euro freigegeben.' }
    const { input } = setup({ answers: [final({ ...DECK, slides: [DECK.slides[0], long, ...DECK.slides.slice(2)] }),
      final({ slide: shorter, condensed_content: ['Budgetdetails verdichtet.'] })],
      fit: { capacity: async () => null, measure: async (deck) => deck.slides.flatMap((slide, index) =>
        slide.bullets?.some((text) => text.length > 50) ? [index] : []) } })
    const result = await buildPresentationOutline(input)
    expect(result.spec.slides[1]!.bullets).toEqual(shorter.bullets)
    const disclosure = result.info.condensed_content!.join('\n')
    expect(disclosure).toContain(long.bullets[0])
    expect(disclosure).toContain(shorter.bullets[0])
    expect(disclosure).toContain('Slide lineage 2')
    expect(result.incomplete.length).toBeGreaterThan(0)
    expect(result.info.facts.not_in_presentation).toContain('D1')
  })

  it('accepts a tiny formatting trim without a declaration and automatically records both complete strings', () => {
    const original = { layout: 'bullets' as const, title: 'Safety', bullets: ['Review every repair.  '] }
    const replacement = { ...original, bullets: ['Review every repair.'] }
    const result = presentationSlideRepairAssessment(original, replacement, [], 2)
    expect(result.issues).toEqual([])
    expect(result.lost_words).toEqual([])
    expect(result.condensed_content.join()).toContain(original.bullets[0])
    expect(result.condensed_content.join()).toContain(replacement.bullets[0])
  })

  it('preserves unchanged symbolic placeholders and units while rejecting newly degenerate content', () => {
    const original = { layout: 'table' as const, title: 'Safety', headers: ['Decision', 'Placeholder', 'Unit'],
      rows: [['A supervisor reviews critical repairs before return to service.', '—', '$']] }
    const shorter = { ...original, rows: [['Supervisor reviews critical repairs.', '—', '$']] }
    expect(presentationSlideRepairAssessment(original, shorter, ['Review wording shortened']).issues).toEqual([])
    const erased = { ...original, rows: [[':', '—', '$']] }
    expect(presentationSlideRepairAssessment(original, erased, ['Shortened']).issues.join()).toContain('punctuation-only')
  })
})

describe('BOX7c whole visible values and standalone table/metric IDs', () => {
  it('scans exact whole fields and standalone table/metric tokens while preserving ordinary prose and source literals', () => {
    const spec = { schema: 'presentation.v1' as const, slides: [
      { layout: 'bullets' as const, title: 'D1', bullets: ['Plain D1 prose stays', 'd1', 'D10', 'A4', 'Q3'], sources: ['S1'], covers: ['D1'] },
      { layout: 'table' as const, title: 'Context', headers: ['D1', 'Details'], rows: [['D1', 'Before D1, after'], ['d1/D10/A4/Q3', 'S1.']], notes: 'D1 notes', sources: ['S1'], covers: ['D1'] },
      { layout: 'metrics' as const, title: 'Measures', metrics: [{ label: 'Plain D1 label stays', value: '25; D1 / S1' }] },
    ] }
    const labels = presentationVisibleIdLabels(spec, ['D1', 'S1'])
    expect(labels.map(({ slide, field }) => [slide, field])).toEqual([
      [1, 'title'], [2, 'headers.0'], [2, 'rows.0.0'], [2, 'rows.0.1'], [2, 'rows.1.1'], [3, 'metrics.0.value'],
    ])
    const clean = removePresentationVisibleIdLabels(spec, ['D1', 'S1'])
    expect(clean.slides[0]!.title).toBe('…')
    expect(clean.slides[0]!.bullets).toEqual(spec.slides[0]!.bullets)
    expect(clean.slides[1]!.rows).toEqual([['…', 'Before , after'], ['d1/D10/A4/Q3', '…']])
    expect(clean.slides[1]!.notes).toBe('D1 notes')
    expect(clean.slides[1]).toMatchObject({ sources: ['S1'], covers: ['D1'] })
    expect(clean.slides[2]!.metrics![0]!.value).toBe('25; ')
    const cited = spec.slides.map(() => ['The product D1 and original token S1 are explicitly named.'])
    expect(presentationVisibleIdLabels(spec, ['D1', 'S1'], cited)).toEqual([])
    expect(removePresentationVisibleIdLabels(spec, ['D1', 'S1'], cited)).toEqual(spec)
  })

  const source = 'The pilot begins in one region with a named rollback owner.'
  const original = { schema: 'presentation.v1', condensed_content: [], slides: [
    { layout: 'title', title: 'Pilot', sources: [], covers: [] },
    { layout: 'bullets', title: 'Region', bullets: ['Pilot begins in one region'], sources: ['S1'], covers: [] },
    { layout: 'bullets', title: 'Responsibility', bullets: ['Named rollback owner'], sources: ['S1'], covers: [] },
    { layout: 'table', title: 'Pilotstart and responsibilities', headers: ['Decision', 'Details'],
      rows: [['Pilot begins in one region', 'D1'], ['Named rollback owner', 'D1']], sources: ['S1'], covers: ['D1'] },
  ] }
  function example(answers: OutlineModelAnswer[]) {
    return setup({ answers, source_kind: 'document', language: 'en', transcript: { text: source, language: 'en' },
      facts: final({ ...EMPTY_FACTS, decisions: [{ text: source, source: 'S1' }] }) })
  }

  it('rejects repeated ID-only or punctuation repairs within the existing budget and explicitly discloses unresolved rows', async () => {
    const bad = { slide: original.slides[3], condensed_content: [] }
    const { input, requests } = example([final(original), final(bad), final({ ...bad,
      slide: { ...original.slides[3], rows: [['Pilot begins in one region', '…'], ['Named rollback owner', '…']] } })])
    const result = await buildPresentationOutline(input)
    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline', 'repair', 'repair'])
    const repairs = requests.filter((request) => request.purpose === 'repair')
    expect(repairs.every((request) => request.user.includes('Slide 4, field rows.0.1: internal ID labels D1'))).toBe(true)
    expect(result.spec.slides[3]!.rows).toEqual([['Pilot begins in one region', '…'], ['Named rollback owner', '…']])
    expect(result.info.condensed_content).toHaveLength(2)
    expect(result.info.condensed_content!.join('\n')).toContain('Complete original row: ["Pilot begins in one region","D1"]')
    expect(result.info.condensed_content!.join('\n')).toContain('Complete original row: ["Named rollback owner","D1"]')
    expect(result.incomplete).toContainEqual(expect.objectContaining({ code: 'PRESENTATION_FIELD_SHORTENED' }))
    expect(result.info.facts.not_in_presentation).toContain('D1')
    expect(presentationVisibleIdLabels(result.spec, result.info.id_label_provenance!.issued_ids)).toEqual([])
  })

  it('accepts a substantive sourced per-slide replacement and preserves meaningful text after standalone ID removal', async () => {
    const repaired = { ...original.slides[3], rows: [['Pilot begins in one region', 'One region D1'], ['Named rollback owner', 'Named rollback owner']] }
    const { input, requests } = example([final(original), final({ slide: repaired, condensed_content: [] })])
    const result = await buildPresentationOutline(input)
    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline', 'repair'])
    expect(result.spec.slides[3]!.rows).toEqual([['Pilot begins in one region', 'One region '], ['Named rollback owner', 'Named rollback owner']])
    expect(result.info.condensed_content).toEqual([])
    expect(result.incomplete).toEqual([])
  })
})

describe('one measured shortening pass before native continuation', () => {
  const paragraphs = [
    'Das ausdrücklich freigegebene Budget beträgt weiterhin ganz genau 40.000 Euro und bleibt für die vereinbarte Umsetzung vorgesehen.',
    'Die Planung wird anschließend mit allen zuständigen Beteiligten im bereits vorgesehenen gemeinsamen Termin ausführlich abgestimmt.',
  ]
  function example(reply?: (request: Record<string, any>) => unknown, enabled = true) {
    const field = (key: string, title: boolean) => ({
      field: key, idx: Number(key), type: title ? 'title' : 'body', kind: title ? 'text' : 'list',
      font_pt: 20, chars_per_line: 30, max_lines: title ? 2 : 4, max_chars: title ? 60 : 120,
      usable_height_pt: title ? 40 : 80, line_height_pt: 20,
      para_space_before_pt: 0, para_space_after_pt: 0, off_slide: false, unsupported: [],
    })
    const original = { title: 'Budgetrunde', condensed_content: [], slides: [
      { layout: 'content', fields: { '0': 'Budget', '15': paragraphs }, notes: 'Originalnotiz unverändert.', sources: ['S2'], covers: ['D1'] },
      { layout: 'content', fields: { '0': 'Weitere Themen', '15': ['Andere Themen werden später besprochen.'] }, notes: 'Unberührt.', sources: ['S1'], covers: [] },
    ] }
    const { input, requests, trace } = setup({ answers: [final(original)],
      facts: final({ ...EMPTY_FACTS, decisions: FACTS.decisions }) })
    input.template.native = { catalogue: { layouts: [{ id: 'content', enabled: true, name: 'Inhalt', kind: 'body',
      fields: [field('0', true), field('15', false)] }] } } as never
    input.enable_shorten = enabled
    const complete = input.model.complete
    input.model.complete = async (request) => {
      if (request.purpose !== 'shorten') return complete(request)
      requests.push(request)
      const data = JSON.parse(request.user)
      return final(reply ? reply(data) : { slides: data.slides.map((slide: Record<string, any>) => ({ ...slide,
        native: { ...slide.native, fields: { ...slide.native.fields, '15': ['Budget: 40.000 Euro freigegeben.', 'Planung gemeinsam abstimmen.'] } },
      })) })
    }
    return { input, requests, trace, original }
  }

  it('sends only overflow slides with canonical field facts, preserves facts and notes, then needs fewer continuations', async () => {
    const { input, requests, trace, original } = example()
    const result = await buildPresentationOutline(input)
    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline', 'shorten'])
    const request = JSON.parse(requests[2]!.user)
    expect(request.slides).toHaveLength(1)
    expect(request.slides[0]).toMatchObject({ slide_number: 1, title: 'Budget', covers: ['D1'],
      fact_context: [expect.objectContaining({ id: 'D1' })] })
    expect(request.measured_capacity[0].fields).toContainEqual(expect.objectContaining({
      field: '15', chars_per_line: 30, max_lines: 4, max_chars: 120, fits: false,
      current_chars: paragraphs.reduce((sum, text) => sum + Array.from(text).length, 0),
      current_paragraphs: 2, immutable: false,
      shorten_target: expect.objectContaining({ max_chars: 108, max_lines: 3, max_used_height_pt: 72 }),
    }))
    expect(requests[2]!.system).toContain('Return shorter text; unchanged text is rejected.')
    expect(requests[2]!.system).toContain('at most 90%')
    expect(requests[2]!.system).toContain('required_char_cut_percent=0 means only that the character count already meets its target; it never means no action is needed.')
    expect(request.measured_capacity[0].fields.find((field: { field: string }) => field.field === '15').lines).toBeGreaterThan(4)
    expect(result.spec.slides).toHaveLength(2)
    expect(result.spec.slides[0]!.native!.fields['15']).toEqual(['Budget: 40.000 Euro freigegeben.', 'Planung gemeinsam abstimmen.'])
    expect(result.spec.slides[0]!.notes).toContain('Originalnotiz unverändert.')
    for (const paragraph of paragraphs) expect(result.spec.slides[0]!.notes).toContain(paragraph)
    expect(result.spec.slides[1]!.native!.fields).toEqual(original.slides[1]!.fields)
    expect(result.info.facts.not_in_presentation).toEqual([])
    expect(result.info.layout).toMatchObject({ shorten_attempted: true, slides_sent: [1], slides_fixed: [1],
      overflowing_at_first: [1], continuation_slides_after: 0, continuation_slides: 0, model_repair_attempted: false })
    expect(result.info.layout.continuation_slides_before).toBeGreaterThan(0)
    expect(result.info.steps.filter((step) => step.purpose === 'shorten')).toEqual([
      expect.objectContaining({ input_tokens: 100, output_tokens: 50 })])
    expect(trace.filter((entry) => entry.purpose === 'shorten')).toHaveLength(1)
    const notice = result.incomplete.find((entry) => entry.code === 'PRESENTATION_FIELD_SHORTENED')!
    expect(notice.message_de).toContain('„Budget“')
    expect(notice.message_en).toContain('“Budget”')
    expect(notice.message).not.toMatch(/native\.fields|Slide lineage|\b[SDRNK]\d+\b/)
    expect(result.info.condensed_content!.join()).toContain(paragraphs[0])
  })

  it('counts Unicode text and canonical paragraph geometry and distinguishes capacity from the 90% target', () => {
    const { input } = example()
    const catalogue = structuredClone(input.template.native!.catalogue)
    const body = catalogue.layouts[0]!.fields[1]!
    Object.assign(body, { chars_per_line: 26, max_lines: 10, max_chars: 260, usable_height_pt: 200,
      para_space_before_pt: 4, para_space_after_pt: 2 })
    const measurement = measureNativePresentation({ schema: 'presentation.v1', slides: [{
      layout: 'split', title: 'Budget', body: 'Synthetic text', notes: 'Synthetic notes',
      native: { layout: 'content', fields: { '0': 'Budget', '15': ['😀' + 'a'.repeat(205), 'b'.repeat(206)] } },
    }] }, catalogue)
    expect(measurement.slides[0]!.fields).toContainEqual(expect.objectContaining({
      field: '15', current_chars: 412, current_paragraphs: 2, current_lines: 16, lines: 16,
      max_chars: 260, max_lines: 10, used_height_pt: 328, usable_height_pt: 200,
      chars_per_line: 26, longest_token_chars: 206, para_space_before_pt: 4, para_space_after_pt: 2,
      shorten_target: { max_chars: 234, max_lines: 9, max_used_height_pt: 180,
        line_target_90_percent_feasible: true, required_char_cut_percent: 44, char_cut_percent_to_capacity: 37 },
    }))
    expect(measurement.slides[0]!.fields).toContainEqual(expect.objectContaining({
      field: '0', current_chars: 6, current_lines: 1, immutable: true, shorten_target: null,
    }))
    Object.assign(body, { max_lines: 1, max_chars: 26, usable_height_pt: 20 })
    const oneLine = measureNativePresentation({ schema: 'presentation.v1', slides: [{
      layout: 'split', title: 'Budget', native: { layout: 'content', fields: { '0': 'Budget', '15': 'Brief' } },
    }] }, catalogue)
    expect(oneLine.slides[0]!.fields[1]!.shorten_target).toMatchObject({
      max_chars: 23, max_lines: 1, line_target_90_percent_feasible: false, required_char_cut_percent: 0,
    })
  })

  it('reports paragraph-height overflow even when the current character count needs no cut', () => {
    const { input } = example()
    const catalogue = structuredClone(input.template.native!.catalogue)
    Object.assign(catalogue.layouts[0]!.fields[1]!, { para_space_before_pt: 30, para_space_after_pt: 10 })
    const measurement = measureNativePresentation({ schema: 'presentation.v1', slides: [{
      layout: 'split', title: 'Budget', native: { layout: 'content', fields: {
        '0': 'Budget', '15': ['Planung.', 'Abstimmung.', 'Freigabe.'],
      } },
    }] }, catalogue)
    expect(measurement.overflowing).toEqual([1])
    expect(measurement.slides[0]!.fields[1]).toMatchObject({
      current_chars: 28, current_paragraphs: 3, current_lines: 3, max_lines: 4,
      max_chars: 120, used_height_pt: 150, usable_height_pt: 80, fits: false,
      shorten_target: { max_chars: 108, max_lines: 3, max_used_height_pt: 72, required_char_cut_percent: 0 },
    })
  })

  it.each(['malformed', 'count', 'order', 'title', 'layout', 'native_layout', 'native_title', 'number', 'empty', 'notes', 'unchanged'])(
    'keeps the original for deterministic continuation after an invalid %s replacement', async (failure) => {
      const { input, requests } = example((data) => {
        if (failure === 'malformed') return 'not JSON'
        if (failure === 'count') return { slides: [] }
        if (failure === 'unchanged') return { slides: data.slides }
        const slide = structuredClone(data.slides[0])
        slide.native.fields['15'] = ['Budget: 40.000 Euro freigegeben.', 'Planung gemeinsam abstimmen.']
        if (failure === 'order') slide.slide_number = 2
        if (failure === 'title') slide.title = 'Changed'
        if (failure === 'layout') slide.layout = 'bullets'
        if (failure === 'native_layout') slide.native.layout = 'changed'
        if (failure === 'native_title') slide.native.fields['0'] = 'Changed'
        if (failure === 'number') slide.native.fields['15'][0] = 'Budget: 40 Euro freigegeben.'
        if (failure === 'empty') slide.native.fields['15'][1] = ''
        return { slides: [slide] }
      })
      if (failure === 'notes') {
        // The complete original notes plus all visible text must fit; no note truncation.
        const complete = input.model.complete
        input.model.complete = async (request) => {
          const answer = await complete(request)
          if (request.purpose !== 'outline') return answer
          const deck = JSON.parse(answer.text)
          deck.slides[0].notes = 'n'.repeat(11_950)
          return final(deck)
        }
      }
      const result = await buildPresentationOutline(input)
      expect(requests.filter((request) => request.purpose === 'shorten')).toHaveLength(1)
      expect(result.info.layout.slides_fixed).toEqual([])
      const reasons: Record<string, string> = { malformed: 'response_json', count: 'response_count', order: 'response_order',
        title: 'slide_title', layout: 'slide_layout', native_layout: 'native_layout', native_title: 'native_title',
        number: 'numeric_literals', empty: 'native_field_empty', notes: 'notes_capacity', unchanged: 'unchanged' }
      expect(result.info.layout.shorten_rejections).toEqual([{ slide: 1, reason: reasons[failure] }])
      expect(result.incomplete.map((entry) => entry.message).join()).not.toContain(reasons[failure])
      expect(result.info.layout.continuation_slides).toBeGreaterThan(0)
      expect(result.info.layout.continuation_slides_after).toBe(result.info.layout.continuation_slides_before)
      const text = result.spec.slides.flatMap((slide) => Object.values(slide.native!.fields).flat()).join(' ')
      expect(text).toContain('40.000')
      expect(text).toContain('ausdrücklich')
    })

  it('accepts regrouped paraphrases and restores original provenance instead of rejecting model metadata formatting', async () => {
    const { input, requests } = example((data) => ({ slides: data.slides.map((slide: Record<string, any>) => ({ ...slide,
      sources: 'S2', covers: [],
      native: { ...slide.native, fields: { ...slide.native.fields, '15': ['40.000 Euro: Freigabe. Planung abstimmen.'] } },
    })) }))
    const result = await buildPresentationOutline(input)
    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline', 'shorten'])
    expect(result.info.layout.slides_fixed).toEqual([1])
    expect(result.info.layout.shorten_rejections).toEqual([])
    expect(result.spec.slides[0]!.native!.fields['15']).toEqual(['40.000 Euro: Freigabe. Planung abstimmen.'])
    for (const paragraph of paragraphs) expect(result.spec.slides[0]!.notes).toContain(paragraph)
    expect(result.info.facts.not_in_presentation).toEqual([])
    expect(result.info.grounding.unverified_slides).toEqual([])
  })

  it('accepts loss of visible name and date words when the complete originals remain in the same final notes', async () => {
    const { input, requests } = example((data) => ({ slides: data.slides.map((slide: Record<string, any>) => ({ ...slide,
      sources: [], covers: 'N1',
      native: { ...slide.native, fields: { ...slide.native.fields, '15': ['Projektplan: 20.'] } },
    })) }))
    const statement = 'Anna schickt den Projektplan bis zum 20. Oktober an alle; die Vorbereitung und gemeinsame Abstimmung bleiben vollständig vorgesehen.'
    const complete = input.model.complete
    input.model.complete = async (request) => {
      if (request.purpose === 'facts') {
        requests.push(request)
        return final({ ...EMPTY_FACTS, next_steps: FACTS.next_steps })
      }
      const answer = await complete(request)
      if (request.purpose !== 'outline') return answer
      const deck = JSON.parse(answer.text)
      deck.slides[0] = { ...deck.slides[0], sources: ['S4'], covers: ['N1'], fields: {
        '0': 'Budget', '15': [statement, paragraphs[1]],
      } }
      return final(deck)
    }
    const result = await buildPresentationOutline(input)
    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline', 'shorten'])
    expect(result.info.layout.slides_fixed).toEqual([1])
    expect(result.info.layout.shorten_rejections).toEqual([])
    expect(result.spec.slides[0]!.native!.fields['15']).toEqual(['Projektplan: 20.'])
    expect(result.spec.slides[0]!.notes).toContain(statement)
    expect(result.spec.slides[0]!.notes).toContain('Originalnotiz unverändert.')
    expect(result.info.facts.not_in_presentation).toEqual([])
  })

  it('fails safely if later fitting removes the original notes block from an approved shortening', async () => {
    let shortened = false
    const original = { schema: 'presentation.v1', condensed_content: [], slides: [
      { layout: 'bullets', title: 'Planung', bullets: [paragraphs[1]], notes: 'Originalnotiz.', sources: ['S1'], covers: [] },
    ] }
    const { input } = setup({ answers: [final(original)], facts: final(EMPTY_FACTS), fit: {
      capacity: async () => '- bullets: up to 2 bullets of at most 60 characters.',
      measure: async (spec) => {
        if (shortened) for (const slide of spec.slides) slide.notes = 'Original notes lost downstream.'
        return spec.slides.flatMap((slide, index) => slide.bullets!.some((text) => text.length > 60) ? [index] : [])
      },
    } })
    input.enable_shorten = true
    const complete = input.model.complete
    input.model.complete = async (request) => {
      if (request.purpose !== 'shorten') return complete(request)
      shortened = true
      const data = JSON.parse(request.user)
      return final({ slides: data.slides.map((slide: Record<string, any>) => ({ ...slide, bullets: ['Planung gemeinsam abstimmen.'] })) })
    }
    await expect(buildPresentationOutline(input)).rejects.toMatchObject({ code: 'OUTLINE_INVALID',
      details: { shortened_slide: 1, reason: 'original_notes_missing' } })
  })

  it.each(['-5', '−5', '+5', '5%', '5‰'])('rejects changing the exact original numeric literal %s to 5', async (literal) => {
    const { input, requests } = example((data) => ({ slides: data.slides.map((slide: Record<string, any>) => ({ ...slide,
      native: { ...slide.native, fields: { ...slide.native.fields, '15': ['Budget: 40.000 Euro freigegeben.', 'Planung: 5 Wochen.'] } },
    })) }))
    const complete = input.model.complete
    input.model.complete = async (request) => {
      const answer = await complete(request)
      if (request.purpose !== 'outline') return answer
      const deck = JSON.parse(answer.text)
      deck.slides[0].fields['15'][1] += ` Änderung: ${literal} Wochen.`
      return final(deck)
    }
    const result = await buildPresentationOutline(input)
    expect(requests.filter((request) => request.purpose === 'shorten')).toHaveLength(1)
    expect(result.info.layout.slides_fixed).toEqual([])
    expect(result.spec.slides.flatMap((slide) => Object.values(slide.native!.fields).flat()).join(' ')).toContain(literal)
  })

  it('accepts a valid slide while preserving another invalid slide from the same single overflow batch', async () => {
    const { input, requests, original } = example((data) => ({ slides: data.slides.map((slide: Record<string, any>, index: number) => ({ ...slide,
      title: index === 1 ? 'Changed title' : slide.title,
      native: { ...slide.native, fields: { ...slide.native.fields, '15': ['Budget: 40.000 Euro freigegeben.', 'Planung gemeinsam abstimmen.'] } },
    })) }))
    const complete = input.model.complete
    input.model.complete = async (request) => {
      const answer = await complete(request)
      if (request.purpose !== 'outline') return answer
      const deck = JSON.parse(answer.text)
      deck.slides.splice(1, 0, { ...deck.slides[0], fields: { ...deck.slides[0].fields, '0': 'Weiteres Budget',
        '15': paragraphs.map((text) => text.replace('Budget', 'Kostenrahmen')) } })
      return final(deck)
    }
    const result = await buildPresentationOutline(input)
    expect(requests.filter((request) => request.purpose === 'shorten')).toHaveLength(1)
    const batch = JSON.parse(requests.find((request) => request.purpose === 'shorten')!.user)
    expect(batch.slides.map((slide: { slide_number: number }) => slide.slide_number)).toEqual([1, 2])
    expect(result.info.layout.slides_fixed).toEqual([1])
    expect(result.spec.slides[0]!.native!.fields['15']).toEqual(['Budget: 40.000 Euro freigegeben.', 'Planung gemeinsam abstimmen.'])
    const kept = result.spec.slides.filter((slide) => slide.title === 'Weiteres Budget')
    expect(kept.length).toBeGreaterThan(1)
    expect(kept.flatMap((slide) => Object.values(slide.native!.fields).flat()).join(' ')).toContain('ausdrücklich')
    expect(result.spec.slides.at(-1)!.native!.fields).toEqual(original.slides[1]!.fields)
  })

  it('propagates a provider budget hold without trying another shortening request', async () => {
    const { input, requests } = example()
    const failure = Object.assign(new Error('Budget exhausted'), { code: 'AI_BUDGET_EXHAUSTED' })
    const complete = input.model.complete
    input.model.complete = (request) => request.purpose === 'shorten' ? Promise.reject(failure) : complete(request)
    await expect(buildPresentationOutline(input)).rejects.toBe(failure)
    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline'])
  })

  it('uses one pass even if the accepted shortened text still needs continuations', async () => {
    const { input, requests } = example((data) => ({ slides: data.slides.map((slide: Record<string, any>) => ({ ...slide,
      native: { ...slide.native, fields: { ...slide.native.fields, '15': [paragraphs[0].replace('ausdrücklich ', ''), paragraphs[1]] } },
    })) }))
    const result = await buildPresentationOutline(input)
    expect(requests.filter((request) => request.purpose === 'shorten')).toHaveLength(1)
    expect(result.info.layout.slides_fixed).toEqual([])
    expect(result.info.layout.shorten_rejections).toEqual([])
    expect(result.info.layout.continuation_slides).toBeGreaterThan(0)
    expect(result.spec.slides.filter((slide) => slide.title === 'Budget')
      .flatMap((slide) => Object.values(slide.native!.fields).flat()).join(' ')).not.toContain('ausdrücklich')
    for (const slide of result.spec.slides.filter((slide) => slide.title === 'Budget')) {
      expect(slide.notes).toContain(paragraphs[0])
    }
  })

  function overCapExample(shortenReply: boolean, enabled = true) {
    const fixture = example((data) => ({ slides: data.slides.map((slide: Record<string, any>) => shortenReply ? ({ ...slide,
      native: { ...slide.native, fields: { ...slide.native.fields, '15': ['Budget: 40.000 Euro freigegeben.', `Planung ${slide.title} abstimmen.`] } },
    }) : slide) }), enabled)
    const complete = fixture.input.model.complete
    fixture.input.model.complete = async (request) => {
      const answer = await complete(request)
      if (request.purpose !== 'outline') return answer
      const deck = JSON.parse(answer.text)
      deck.slides = [...Array.from({ length: 31 }, (_, index) => ({ ...deck.slides[0],
        fields: { '0': `Budget ${index}`, '15': paragraphs.map((text) => `${text} Stand ${index}.`) },
      })), deck.slides[1]]
      return final(deck)
    }
    return fixture
  }

  it('uses only overflow-only shorten when fewer than 60 authored slides project beyond the real total cap', async () => {
    const { input, requests } = overCapExample(true)
    const result = await buildPresentationOutline(input)
    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline', 'shorten'])
    const batch = JSON.parse(requests[2]!.user)
    expect(batch.slides).toHaveLength(31)
    expect(batch.slides.every((slide: { title: string }) => slide.title.startsWith('Budget'))).toBe(true)
    expect(result.spec.slides).toHaveLength(32)
    expect(result.info.layout.continuation_slides_before! + 32).toBeGreaterThan(60)
    expect(result.info.layout.continuation_slides_after).toBe(0)
  })

  it('fails the actual total cap after the sole shortening call if text still needs more than 60 slides', async () => {
    const { input, requests } = overCapExample(false)
    await expect(buildPresentationOutline(input)).rejects.toMatchObject({ code: 'OUTLINE_SLIDE_LIMIT' })
    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline', 'shorten'])
  })

  it('retains legacy all-deck condensation for an old job beyond the real total cap', async () => {
    const { input, requests } = overCapExample(false, false)
    const complete = input.model.complete
    input.model.complete = async (request) => {
      if (request.purpose !== 'condense') return complete(request)
      requests.push(request)
      const previous = JSON.parse(request.user.match(/<previous_outline>\s*([\s\S]*?)\s*<\/previous_outline>/u)![1]!)
      previous.slides = previous.slides.map((slide: Record<string, any>) => ({ ...slide,
        fields: { ...slide.fields, '15': [`Budget: 40.000 Euro; ${slide.fields['0']}.`, `Planung ${slide.fields['0']} abstimmen.`] },
      }))
      return final(previous)
    }
    const result = await buildPresentationOutline(input)
    expect(requests.map((request) => request.purpose)).toEqual(['facts', 'outline', 'condense'])
    expect(result.spec.slides.length).toBeLessThanOrEqual(60)
    expect(result.info.layout.shorten_attempted).toBe(false)
  })

  it('does not shorten old jobs without creation-time opt-in', async () => {
    const { input, requests } = example(undefined, false)
    delete input.enable_shorten
    const result = await buildPresentationOutline(input)
    expect(requests.some((request) => request.purpose === 'shorten')).toBe(false)
    expect(result.info.layout.shorten_attempted).toBe(false)
    expect(result.info.layout.continuation_slides).toBeGreaterThan(0)
  })

  it('does not call a model for an already fitting deck', async () => {
    const { input, requests } = example()
    const complete = input.model.complete
    input.model.complete = async (request) => {
      const answer = await complete(request)
      if (request.purpose !== 'outline') return answer
      const deck = JSON.parse(answer.text)
      deck.slides[0].fields['15'] = ['Budget: 40.000 Euro freigegeben.', 'Planung gemeinsam abstimmen.']
      return final(deck)
    }
    const result = await buildPresentationOutline(input)
    expect(requests.some((request) => request.purpose === 'shorten')).toBe(false)
    expect(result.info.layout).toMatchObject({ shorten_attempted: false, continuation_slides: 0 })
  })
})
