/**
 * PPW-501 PresentationSpec unit tests — strictness of `presentation.v1`, layout closure,
 * identity patterns (art_+22 / uuid revision_ref per Main-Praezisierung) and the fixed
 * theme constants. No DB, no browser; pure zod + helpers (contract: colocated *.test.ts).
 */

import { describe, expect, it } from 'vitest'
import { ArtifactError } from '../types'
import { PRESENTATION_CREATE_EXAMPLE, PRESENTATION_SLIDE_CONTRACT } from './artifactSourceContract'
import {
  PRESENTATION_MAX_BODY_CHARS,
  PRESENTATION_SLIDE_LAYOUTS,
  PRESENTATION_SPEC_SCHEMA,
  PRESENTATION_THEME,
  parsePresentationSpec,
  presentationFigureMarker,
  presentationSlideBoxInches,
  presentationSlideSchema,
  presentationSpecSchema,
  presentationSplitPanes,
  type PresentationSpec,
} from './presentationSpec'

const ARTIFACT_REF = `art_${'abcdefghjkmnpqrstuvwxyz2'.slice(0, 22)}`
const REVISION_UUID = '6f1d2c3b-4a59-4b68-9c77-8d9e0f1a2b3c'

function figurePayload() {
  return { artifact_ref: ARTIFACT_REF, revision_ref: REVISION_UUID, format: 'png' as const }
}

function minimalDeck(): PresentationSpec {
  return {
    schema: PRESENTATION_SPEC_SCHEMA,
    slides: [{ layout: 'title', title: 'Quarterly Review', body: 'Q3 wrap-up' }],
  }
}

function parseFailure(value: unknown): ArtifactError {
  try {
    parsePresentationSpec(value)
  } catch (error) {
    expect(error).toBeInstanceOf(ArtifactError)
    return error as ArtifactError
  }
  throw new Error('expected parsePresentationSpec to reject the input')
}

describe('presentationSpec strict schema', () => {
  it('accepts the additive table layout without changing source cells, notes or order', () => {
    const source = {
      schema: PRESENTATION_SPEC_SCHEMA,
      slides: [
        ...minimalDeck().slides,
        {
          layout: 'table',
          title: 'Data',
          headers: ['Label', 'Value'],
          rows: [['Grüße & <x>', '']],
          notes: 'PRIVATE_TABLE_NOTES',
        },
      ],
    }
    const before = structuredClone(source)
    expect(parsePresentationSpec(source)).toEqual(before)
    expect(source).toEqual(before)
  })

  it('PPW-501-T01 preserves optional notes on all six layouts, including empty notes and old decks', () => {
    const slides = [
      { layout: 'title', title: 'Cover', notes: '  Grüße & <start>\n\nEnde "ja"\n' },
      { layout: 'bullets', title: 'Findings', bullets: ['first'], notes: '' },
      { layout: 'figure', title: 'Chart', figure: figurePayload(), notes: 'Öl\r\nÄnderung' },
      {
        layout: 'split',
        title: 'Compare',
        body: 'left',
        notes: 'n'.repeat(PRESENTATION_MAX_BODY_CHARS),
      },
      {
        layout: 'table',
        title: 'Data',
        headers: ['Status'],
        rows: [['Ready']],
        notes: '  Tabelle: Grüße & <Plan>\n東京 🚀  ',
      },
      {
        layout: 'metrics',
        title: 'Metrics',
        metrics: [{ label: 'Open', value: '0' }],
        notes: '  Kennzahlen\nUmsatz 1.234,50 €  ',
      },
    ]
    const source = { schema: PRESENTATION_SPEC_SCHEMA, slides }
    const before = structuredClone(source)
    expect(parsePresentationSpec(source).slides).toEqual(slides)
    expect(source).toEqual(before)
    const withoutNotes = {
      ...source,
      slides: slides.map(({ notes: _notes, ...slide }) => slide),
    }
    const beforeWithoutNotes = structuredClone(withoutNotes)
    const parsedWithoutNotes = parsePresentationSpec(withoutNotes)
    expect(parsedWithoutNotes).toEqual(beforeWithoutNotes)
    parsedWithoutNotes.slides.forEach((slide) => expect(slide).not.toHaveProperty('notes'))
    expect(withoutNotes).toEqual(beforeWithoutNotes)
    expect(parsePresentationSpec(minimalDeck())).toEqual(minimalDeck())
    expect(parsePresentationSpec(minimalDeck()).slides[0]).not.toHaveProperty('notes')
  })

  it.each([42, null, ['notes'], 'n'.repeat(PRESENTATION_MAX_BODY_CHARS + 1)])(
    'rejects invalid notes with the exact actionable slide path: case %#',
    (notes) => {
      const failure = parseFailure({
        schema: PRESENTATION_SPEC_SCHEMA,
        slides: [...minimalDeck().slides, { layout: 'title', title: 'Notes', notes }],
      })
      const issues = failure.details?.issues as Array<{ path: string; message: string }>
      expect(failure.code).toBe('SOURCE_INVALID')
      expect(issues).toHaveLength(1)
      expect(issues[0]?.path).toBe('slides.1.notes')
      expect(issues[0]?.message).toMatch(typeof notes === 'string' ? /12000/ : /string/i)
    }
  )

  it('accepts a deck covering every approved layout in array order', () => {
    const deck: PresentationSpec = {
      schema: PRESENTATION_SPEC_SCHEMA,
      title: 'Board pack',
      slides: [
        { layout: 'title', title: 'Cover', body: 'subtitle' },
        { layout: 'bullets', title: 'Findings', bullets: ['first', 'second'] },
        { layout: 'figure', title: 'Chart', figure: figurePayload(), body: 'caption' },
        { layout: 'split', title: 'Compare', body: 'left line\nleft line 2', bullets: ['right 1'] },
        { layout: 'table', title: 'Data', headers: ['Status'], rows: [['Ready']], notes: '' },
        { layout: 'metrics', title: 'Metrics', metrics: [{ label: 'Open', value: '0' }] },
      ],
    }
    const parsed = parsePresentationSpec(deck)
    expect(parsed.slides.map((slide) => slide.title)).toEqual([
      'Cover',
      'Findings',
      'Chart',
      'Compare',
      'Data',
      'Metrics',
    ])
    expect(parsed.slides.map((slide) => slide.layout)).toEqual([...PRESENTATION_SLIDE_LAYOUTS])
  })

  it('accepts literal metric cards and the model-visible example without mutation', () => {
    const source = {
      schema: PRESENTATION_SPEC_SCHEMA,
      slides: [
        {
          layout: 'metrics',
          title: 'Kennzahlen',
          notes: 'Private notes',
          metrics: [
            { label: 'Österreich\nGrüße', value: '1.234,50 €' },
            { label: 'Offene Fälle', value: '0' },
            { label: 'Unicode', value: '東京 🚀' },
            { label: '<Plan>', value: '  +12 %  ' },
          ],
        },
      ],
    }
    const before = structuredClone(source)
    expect(parsePresentationSpec(source)).toEqual(before)
    expect(source).toEqual(before)
    expect(parsePresentationSpec(PRESENTATION_CREATE_EXAMPLE.spec)).toEqual(
      PRESENTATION_CREATE_EXAMPLE.spec
    )
    expect(PRESENTATION_SLIDE_CONTRACT).toMatch(/metrics.*1\.\.4.*label:string,value:string/)
  })

  it.each([
    { payload: {}, path: 'metrics' },
    { payload: { metrics: [] }, path: 'metrics' },
    { payload: { metrics: [{ label: 'L', value: 0 }] }, path: 'metrics.0.value' },
    { payload: { metrics: [{ label: '', value: '0' }] }, path: 'metrics.0.label' },
    { payload: { metrics: [{ label: 'L', value: 'x'.repeat(301) }] }, path: 'metrics.0.value' },
    { payload: { metrics: [{ label: 'L', value: '0', unit: '€' }] }, path: 'metrics.0' },
    { payload: { metrics: [{ label: 'L', value: '0' }], body: 'Hidden' }, path: 'body' },
    { payload: { metrics: [{ label: 'L', value: '0' }], headers: ['Hidden'] }, path: 'headers' },
  ])('rejects malformed metric fields at slides.1.$path', ({ payload, path }) => {
    const failure = parseFailure({
      schema: PRESENTATION_SPEC_SCHEMA,
      slides: [...minimalDeck().slides, { layout: 'metrics', title: 'Metrics', ...payload }],
    })
    expect(failure.code).toBe('SOURCE_INVALID')
    expect(failure.details?.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: `slides.1.${path}`,
          message: expect.stringContaining(
            "layout 'metrics' requires fields: layout, title, metrics"
          ),
        }),
      ])
    )
  })

  it('rejects a fifth card with an explicit further-source-slide instruction and forbids metrics on other layouts', () => {
    const failure = parseFailure({
      schema: PRESENTATION_SPEC_SCHEMA,
      slides: [
        { layout: 'metrics', title: 'Metrics', metrics: Array(5).fill({ label: 'L', value: '0' }) },
      ],
    })
    expect(failure.details?.issues).toEqual([
      expect.objectContaining({
        path: 'slides.0.metrics',
        message: expect.stringMatching(/explicit further source slides/),
      }),
    ])
    expect(
      presentationSlideSchema.safeParse({
        layout: 'title',
        title: 'T',
        metrics: [{ label: 'L', value: '0' }],
      }).success
    ).toBe(false)
  })

  it('accepts zero and eight data rows and all bounded table string edges', () => {
    const table = {
      layout: 'table',
      title: 'T',
      headers: Array(6).fill('h'.repeat(120)),
      rows: Array.from({ length: 8 }, () => ['c'.repeat(300), '', '3', '4', '5', '6']),
    }
    expect(presentationSlideSchema.parse(table)).toEqual(table)
    expect(presentationSlideSchema.parse({ ...table, rows: [] }).rows).toEqual([])
  })

  it.each([
    { payload: {}, path: 'headers' },
    { payload: { headers: ['H'] }, path: 'rows' },
    { payload: { headers: [], rows: [] }, path: 'headers' },
    { payload: { headers: Array(7).fill('H'), rows: [] }, path: 'headers' },
    { payload: { headers: [''], rows: [] }, path: 'headers.0' },
    { payload: { headers: ['h'.repeat(121)], rows: [] }, path: 'headers.0' },
    { payload: { headers: ['H'], rows: [['c'.repeat(301)]] }, path: 'rows.0.0' },
    { payload: { headers: ['H'], rows: [[42]] }, path: 'rows.0.0' },
    { payload: { headers: ['H'], rows: [['1'], ['2'], []] }, path: 'rows.2' },
    { payload: { headers: ['H'], rows: [['1', '2']] }, path: 'rows.0' },
    { payload: { headers: ['H'], rows: [], body: 'forbidden' }, path: 'body' },
    { payload: { headers: ['H'], rows: [], bullets: ['forbidden'] }, path: 'bullets' },
    { payload: { headers: ['H'], rows: [], figure: figurePayload() }, path: 'figure' },
  ])('rejects malformed table fields at slides.1.$path', ({ payload, path }) => {
    const failure = parseFailure({
      schema: PRESENTATION_SPEC_SCHEMA,
      slides: [...minimalDeck().slides, { layout: 'table', title: 'T', ...payload }],
    })
    const issues = failure.details?.issues as Array<{ path: string; message: string }>
    expect(issues.some((issue) => issue.path === `slides.1.${path}`)).toBe(true)
    expect(
      issues.every((issue) =>
        issue.message.includes("layout 'table' requires fields: layout, title, headers")
      )
    ).toBe(true)
  })

  it('rejects nine rows with an explicit further-source-slide instruction', () => {
    const failure = parseFailure({
      schema: PRESENTATION_SPEC_SCHEMA,
      slides: [
        ...minimalDeck().slides,
        { layout: 'table', title: 'T', headers: ['H'], rows: Array(9).fill(['Value']) },
      ],
    })
    expect(failure.details?.issues).toEqual([
      {
        path: 'slides.1.rows',
        message: expect.stringMatching(/split data across explicit further source slides/),
      },
    ])
  })

  it.each([
    { layout: 'title', title: 'T' },
    { layout: 'bullets', title: 'T', bullets: ['B'] },
    { layout: 'figure', title: 'T', figure: figurePayload() },
    { layout: 'split', title: 'T', body: 'B' },
  ])('rejects table payloads on legacy $layout', (slide) => {
    const failure = parseFailure({
      schema: PRESENTATION_SPEC_SCHEMA,
      slides: [{ ...slide, headers: ['H'], rows: [] }],
    })
    const issues = failure.details?.issues as Array<{ path: string; message: string }>
    expect(issues.map((issue) => issue.path)).toEqual(['slides.0.headers', 'slides.0.rows'])
  })

  it('rejects unknown keys at deck and slide level (strict)', () => {
    expect(presentationSpecSchema.safeParse({ ...minimalDeck(), theme: 'midnight' }).success).toBe(
      false
    )
    const smuggled = (minimalDeck().slides[0] ?? {}) as Record<string, unknown>
    smuggled['speaker_notes'] = 'off-contract payload'
    expect(
      presentationSpecSchema.safeParse({ schema: PRESENTATION_SPEC_SCHEMA, slides: [smuggled] })
        .success
    ).toBe(false)
    expect(
      presentationSlideSchema.safeParse({ ...(minimalDeck().slides[0] ?? {}), color: '#000' })
        .success
    ).toBe(false)
  })

  it('rejects an unknown schema id and empty decks', () => {
    expect(
      presentationSpecSchema.safeParse({ schema: 'presentation.v2', slides: minimalDeck().slides })
        .success
    ).toBe(false)
    expect(
      presentationSpecSchema.safeParse({ schema: PRESENTATION_SPEC_SCHEMA, slides: [] }).success
    ).toBe(false)
  })

  it('closes each layout to its renderable payload', () => {
    const base = (over: Record<string, unknown>): Record<string, unknown> => ({
      title: 'T',
      ...over,
    })
    expect(presentationSlideSchema.safeParse(base({ layout: 'bullets' })).success).toBe(false) // bullets required
    expect(
      presentationSlideSchema.safeParse(
        base({ layout: 'bullets', bullets: ['ok'], figure: figurePayload() })
      ).success
    ).toBe(false)
    expect(presentationSlideSchema.safeParse(base({ layout: 'figure' })).success).toBe(false) // figure required
    expect(
      presentationSlideSchema.safeParse(
        base({ layout: 'figure', figure: figurePayload(), bullets: ['x'] })
      ).success
    ).toBe(false)
    expect(
      presentationSlideSchema.safeParse(base({ layout: 'title', bullets: ['x'] })).success
    ).toBe(false)
    expect(presentationSlideSchema.safeParse(base({ layout: 'split' })).success).toBe(false) // needs a pane
    expect(presentationSlideSchema.safeParse(base({ layout: 'split', body: 'b' })).success).toBe(
      true
    )
    expect(
      presentationSlideSchema.safeParse(
        base({ layout: 'split', body: 'b', figure: figurePayload() })
      ).success
    ).toBe(false)
  })

  it('enforces identity shapes: art_+22 artifact refs and uuid revision refs (no rev_ format)', () => {
    expect(
      presentationSlideSchema.safeParse({
        layout: 'figure',
        title: 'T',
        figure: { ...figurePayload(), revision_ref: 'rev_abc123' },
      }).success
    ).toBe(false)
    expect(
      presentationSlideSchema.safeParse({
        layout: 'figure',
        title: 'T',
        figure: { ...figurePayload(), artifact_ref: 'art_short' },
      }).success
    ).toBe(false)
    expect(
      presentationSlideSchema.safeParse({
        layout: 'figure',
        title: 'T',
        figure: { ...figurePayload(), format: 'pdf' },
      }).success
    ).toBe(false)
    expect(
      presentationSlideSchema.safeParse({ layout: 'figure', title: 'T', figure: figurePayload() })
        .success
    ).toBe(true)
  })

  it.each([{ layout: 'hype', title: 'T' }, { title: 'T' }])(
    'explains supported layouts and their payloads at the exact failing slide path: %j',
    (slide) => {
      const failure = parseFailure({
        schema: PRESENTATION_SPEC_SCHEMA,
        slides: [...minimalDeck().slides, slide],
      })
      const issues = failure.details?.issues as Array<{ path: string; message: string }>
      expect(failure.code).toBe('SOURCE_INVALID')
      expect(issues).toHaveLength(1)
      expect(issues[0]?.path).toBe('slides.1.layout')
      const message = issues[0]?.message
      expect(message).toMatch(/title.*bullets.*figure.*split.*table/)
      expect(message).toMatch(/table.*headers.*rows/)
      expect(message).toMatch(/layout.*title/)
      expect(message).toMatch(/bullets.*nonempty/)
      expect(message).toMatch(/figure.*artifact_ref.*revision_ref.*format/)
      expect(message).toMatch(/split.*body.*bullets/)
    }
  )

  it.each([
    {
      slide: { layout: 'bullets', title: 'T' },
      path: 'slides.0.bullets',
      fields: 'layout, title, bullets',
    },
    {
      slide: { layout: 'split', title: 'T' },
      path: 'slides.0.layout',
      fields: 'layout, title and body and/or bullets',
    },
    {
      slide: { layout: 'figure', title: 'T', figure: { ...figurePayload(), format: 'pdf' } },
      path: 'slides.0.figure.format',
      fields: 'layout, title, figure {artifact_ref, revision_ref, format}',
    },
  ])(
    'names the required fields and payload of a malformed layout: $path',
    ({ slide, path, fields }) => {
      const failure = parseFailure({ schema: PRESENTATION_SPEC_SCHEMA, slides: [slide] })
      const issues = failure.details?.issues as Array<{ path: string; message: string }>
      expect(issues).toHaveLength(1)
      expect(issues[0]?.path).toBe(path)
      expect(issues[0]?.message).toContain(`layout '${slide.layout}' requires fields: ${fields}`)
    }
  )

  it('raises SOURCE_INVALID with bounded issue details and the complete issue count', () => {
    const failure = parseFailure({
      schema: PRESENTATION_SPEC_SCHEMA,
      slides: Array.from({ length: 25 }, () => ({ layout: 'hype', title: 'T' })),
    })
    expect(failure.code).toBe('SOURCE_INVALID')
    expect(failure.details?.issues).toHaveLength(20)
    expect(failure.details?.issue_total).toBe(25)
  })
})

describe('presentationSpec fixed theme + helpers', () => {
  it('pins the 960×540 pt 16:9 coordinate model from ppw-501 §A', () => {
    expect(PRESENTATION_THEME.aspectRatio).toBe('16:9')
    expect(PRESENTATION_THEME.template).toBe('business')
    const box = presentationSlideBoxInches()
    expect(box.widthIn).toBeCloseTo(13.3333, 3)
    expect(box.heightIn).toBe(7.5)
  })

  it('labels figures exactly as artifact:<revision_ref> (J5 Bild-Kennzeichnung)', () => {
    expect(presentationFigureMarker(figurePayload())).toBe(`artifact:${REVISION_UUID}`)
  })

  it('projects split panes: body lines left, bullets right', () => {
    const slide = presentationSlideSchema.parse({
      layout: 'split',
      title: 'T',
      body: 'a\nb\n',
      bullets: ['c'],
    })
    expect(presentationSplitPanes(slide)).toEqual({ left: ['a', 'b'], right: ['c'] })
    const bodyless = presentationSlideSchema.parse({ layout: 'split', title: 'T', bullets: ['c'] })
    expect(presentationSplitPanes(bodyless)).toEqual({ left: [], right: ['c'] })
  })
})

describe('presentationSpec template pin fields', () => {
  it('parses a deck without template unchanged — no template fields are added', () => {
    const parsed = parsePresentationSpec(minimalDeck())
    expect(parsed).toEqual(minimalDeck())
    expect('template' in parsed).toBe(false)
    expect('template_version' in parsed).toBe(false)
  })

  it('accepts template alone and template with template_version', () => {
    expect(parsePresentationSpec({ ...minimalDeck(), template: 'minutes' }).template).toBe(
      'minutes'
    )
    const pinned = parsePresentationSpec({
      ...minimalDeck(),
      template: 'minutes',
      template_version: 3,
    })
    expect(pinned.template).toBe('minutes')
    expect(pinned.template_version).toBe(3)
  })

  it('rejects a version without template, a non-positive version and an empty template', () => {
    expect(parseFailure({ ...minimalDeck(), template_version: 2 }).details?.issues).toEqual([
      { path: 'template_version', message: 'template_version requires template' },
    ])
    expect(parseFailure({ ...minimalDeck(), template: 'minutes', template_version: 0 }).code).toBe(
      'SOURCE_INVALID'
    )
    expect(parseFailure({ ...minimalDeck(), template: '' }).code).toBe('SOURCE_INVALID')
  })
})
