import { describe, expect, it } from 'vitest'
import {
  factAnchors,
  flattenToText,
  missingAnchors,
  normaliseSlideShape,
  numberTranscript,
  numericAnchors,
  readSourceRefs,
} from './audioPresentationGrounding'

const TEXT = [
  '[00:00:00] Good morning. Today is the 9th of October. The approved budget is €480,000.',
  '[00:10:06] [MISSING 00:10:06-00:12:00]',
  '[00:12:00] Thomas Berger signs the contract by the 20th of October! Wir starten am 2. März.',
].join('\n')

describe('numbered transcript', () => {
  const transcript = numberTranscript(TEXT)

  it('numbers every sentence, keeps its time mark and never splits a date', () => {
    expect(transcript.sentences).toEqual([
      { id: 'S1', text: 'Good morning.', mark: '00:00:00' },
      { id: 'S2', text: 'Today is the 9th of October.', mark: '00:00:00' },
      { id: 'S3', text: 'The approved budget is €480,000.', mark: '00:00:00' },
      { id: 'S4', text: 'Thomas Berger signs the contract by the 20th of October!', mark: '00:12:00' },
      { id: 'S5', text: 'Wir starten am 2. März.', mark: '00:12:00' },
    ])
    // The gap is shown to the model but has no number: nothing can be based on it.
    expect(transcript.prompt.split('\n')).toEqual([
      'S1 [00:00:00]: Good morning.',
      'S2 [00:00:00]: Today is the 9th of October.',
      'S3 [00:00:00]: The approved budget is €480,000.',
      '[00:10:06] [MISSING 00:10:06-00:12:00]',
      'S4 [00:12:00]: Thomas Berger signs the contract by the 20th of October!',
      'S5 [00:12:00]: Wir starten am 2. März.',
    ])
    expect(numberTranscript('Eins. Zwei.').prompt).toBe('S1: Eins.\nS2: Zwei.')
  })

  it('reads sources however a model writes them, and only sentences that exist', () => {
    const read = (value: unknown) => readSourceRefs(value, transcript)
    expect(read(['S2', 's3', '[S4]'])).toEqual({ ids: ['S2', 'S3', 'S4'], unresolved: [] })
    expect(read(['S2-S4'])).toEqual({ ids: ['S2', 'S3', 'S4'], unresolved: [] })
    expect(read('S1, S5')).toEqual({ ids: ['S1', 'S5'], unresolved: [] })
    expect(read([{ id: 'S3' }])).toEqual({ ids: ['S3'], unresolved: [] })
    expect(read([['S2'], ['S3']])).toEqual({ ids: ['S2', 'S3'], unresolved: [] })
    // A verbatim passage — with an invented time mark in front, as run 2 produced them.
    expect(read(['[00:00:33] The approved budget is €480,000.'])).toEqual({
      ids: ['S3'],
      unresolved: [],
    })
    // An object with a made-up id beside the real text: the text decides.
    expect(read([{ id: 'S1', text: 'Thomas Berger signs the contract by the 20th of October' }])).toEqual({
      ids: ['S4'],
      unresolved: [],
    })
    expect(read(['S99', 'Das genehmigte Budget beträgt 480.000 €'])).toEqual({
      ids: [],
      unresolved: ['S99', 'Das genehmigte Budget beträgt 480.000 €'],
    })
    expect(read(undefined)).toEqual({ ids: [], unresolved: [] })
  })
})

describe('anchors that survive translation', () => {
  it('treats an unnamed speaking-person descriptor as a role while retaining the surname Person', () => {
    const webinar = { text: 'Webinar am 30. Mai um 20:00 Uhr', owner: 'die sprechende Person', due: '30. Mai, 20:00 Uhr' }
    expect(missingAnchors(factAnchors(webinar), 'Webinar am 30. Mai um 20:00 Uhr mit Magnus Rolker.')).toEqual([])
    expect(missingAnchors(factAnchors(webinar), 'Webinar am 31. Mai um 19:00 Uhr')).toEqual(['n:30', 'n:20'])
    const named = { ...webinar, owner: 'Markus Person' }
    expect(factAnchors(named).names).toEqual(['markus', 'person'])
    expect(missingAnchors(factAnchors(named), 'Webinar am 30. Mai um 20:00 Uhr mit Anna Rolker.')).toEqual(['name:markus person'])
    expect(missingAnchors(factAnchors({ ...webinar, owner: 'Person' }), 'Webinar am 30. Mai um 20:00 Uhr')).toEqual(['name:person'])
  })

  it('reads numbers, dates and number words the same in German and English', () => {
    const same = (a: string, b: string) =>
      expect([...numericAnchors(a)].sort()).toEqual([...numericAnchors(b)].sort())
    same('€18,000', '18.000 €')
    same('12,5 %', '12.5%')
    same('by the 20th of October', 'bis zum 20. Oktober')
    same('Oct 20', '20. Okt.')
    same('on the 13th of November at 10:00', 'am 13. November um 10 Uhr')
    same('three months later', '3 Monate später')
    same('€1,234,567.50', '1.234.567,50 €')
    expect([...numericAnchors('from 11 minutes to 7 minutes')].sort()).toEqual(['n:11', 'n:7'])
    // "one" / "ein" are articles as often as numbers: they demand nothing.
    expect(numericAnchors('Decision one: ein Vertrag')).toEqual(new Set())
  })

  it('accepts a cover when numbers, dates and a name are on the slide, whatever the wording', () => {
    const fact = {
      text: 'Sign the contract with LogiWare',
      owner: 'Thomas Berger',
      due: 'by the 20th of October',
    }
    const anchors = factAnchors(fact)
    expect(anchors).toEqual({ numeric: ['n:20', 'm:10'], names: ['thomas', 'berger'] })
    expect(missingAnchors(anchors, 'Vertrag unterschreiben | T. Berger | 20. Oktober')).toEqual([])
    expect(missingAnchors(anchors, 'Sign contract | Thomas Berger | Oct 20')).toEqual([])
    expect(missingAnchors(anchors, 'Vertrag unterschreiben | IT | Ende des Monats')).toEqual([
      'n:20',
      'm:10',
      'name:thomas berger',
    ])
    // A role is not a name, a fact without figures needs only its id.
    expect(factAnchors({ text: 'Report to the board', owner: 'Speaker (Chair)', due: null })).toEqual({
      numeric: [],
      names: [],
    })
  })
})

describe('tolerant reading of a slide', () => {
  it('flattens an object bullet to one line and keeps everything it says', () => {
    expect(flattenToText({ id: 'B0', text: 'Projektziele' }, true)).toBe('Projektziele')
    expect(
      flattenToText({ point: 'Vertrag unterschreiben', owner: 'Thomas Berger', due: '20. Oktober' }, true)
    ).toBe('Vertrag unterschreiben — Verantwortlich: Thomas Berger — bis: 20. Oktober')
    expect(flattenToText({ text: 'Sign', owner: 'TB', due: 'Oct 20', status: 'open' }, false)).toBe(
      'Sign — Owner: TB — due: Oct 20 — status: open'
    )
    expect(flattenToText({ text: 'Top', sub: ['a', 'b'] }, true)).toBe('Top — sub: a; b')
    expect(flattenToText({ id: 'B1' }, true)).toBeNull()
  })

  it('brings bullets, headers, rows and metrics into the shape the spec wants', () => {
    const { slide, changed } = normaliseSlideShape(
      {
        layout: 'table',
        title: 'Aufgaben',
        headers: [{ id: 'H0', text: 'Aufgabe' }, { id: 'H1', text: 'Zuständig' }],
        rows: [
          { id: 'R0', cells: ['Vertrag', { text: 'Berger' }] },
          { Aufgabe: 'Plan', 'Zuständig': 'Huber' },
          ['Prognose'],
          { id: 'R3', cells: [] },
        ],
      },
      true
    )
    expect(changed).toBe(true)
    expect(slide).toMatchObject({
      headers: ['Aufgabe', 'Zuständig'],
      // A wrapped row, a row written as an object, a short row padded, an empty row gone.
      rows: [
        ['Vertrag', 'Berger'],
        ['Plan', 'Huber'],
        ['Prognose', ''],
      ],
    })
    expect(
      normaliseSlideShape({ layout: 'metrics', title: 'Z', metrics: [{ label: 'Budget', value: 480000 }] }, true)
        .slide.metrics
    ).toEqual([{ label: 'Budget', value: '480000' }])
    const fine = { layout: 'bullets', title: 'T', bullets: ['a', 'b'] }
    expect(normaliseSlideShape(fine, true)).toEqual({ slide: fine, changed: false })
  })
})
