import { describe, expect, it } from 'vitest'

import { ArtifactError } from '../types'
import {
  documentContentWidthMm,
  documentFigureBlocks,
  figureRefKey,
  parseDocumentSpec,
  segmentMarkedText,
} from './documentSpec'

// Main DDL-Befund 2026-09-28: revision_ref is the revision uuid primary key (never a
// `rev_`-prefixed value); only artifact_ref carries the public `art_`+22 form.
const ARTIFACT_A = 'art_bjq8m6v2x9t4h7w3k5n6p8r2'
const REVISION_A = '5f0d3a9c-41be-4c2a-9d77-2b61e0c4a8f1'
const ARTIFACT_B = 'art_c7r3k9p2m6v8t4h1w5x0j7q3'
const REVISION_B = '9a1c7e05-3d82-4f6b-b0e9-4c72a1d80b63'

function fullSpec() {
  return {
    schema: 'document.v1' as const,
    title: 'Quartalsbericht',
    locale: 'de-DE',
    template: 'report',
    template_version: 2,
    margins: { top_mm: 20, right_mm: 18, bottom_mm: 20, left_mm: 18 },
    blocks: [
      { block: 'heading' as const, level: 1, text: 'Zusammenfassung' },
      {
        block: 'paragraph' as const,
        text: 'Umsatz deutlich gestiegen',
        marks: [{ type: 'bold' as const, start: 0, end: 6 }],
      },
      {
        block: 'table' as const,
        columns: ['Monat', 'Umsatz'],
        rows: [
          ['Januar', '12.000'],
          ['Februar', '14.500'],
        ],
      },
      { block: 'list' as const, items: ['Nächster Schritt', 'Ressourcen klären'], ordered: true },
      {
        block: 'figure' as const,
        artifact_ref: ARTIFACT_A,
        revision_ref: REVISION_A,
        format: 'png' as const,
        caption: 'Umsatz je Monat',
      },
    ],
  }
}

function parseFailure(value: unknown): ArtifactError {
  try {
    parseDocumentSpec(value)
  } catch (error) {
    expect(error).toBeInstanceOf(ArtifactError)
    return error as ArtifactError
  }
  throw new Error('expected parseDocumentSpec to reject the input')
}

describe('documentSpec document.v1 validation', () => {
  it('accepts the full closed block inventory', () => {
    const spec = parseDocumentSpec(fullSpec())
    expect(spec.blocks).toHaveLength(5)
    expect(documentFigureBlocks(spec)).toHaveLength(1)
    expect(spec.margins.left_mm).toBe(18)
  })

  it('applies reviewed defaults when optional fields are absent', () => {
    const spec = parseDocumentSpec({
      schema: 'document.v1',
      title: 'Ohne Ränder',
      blocks: [{ block: 'paragraph', text: 'Nur Text.' }],
    })
    expect(spec.locale).toBe('de')
    expect(spec.template).toBe('report')
    expect(spec.template_version).toBe(1)
    // Contract 2 hands the "16" margin figure to the spec: 16 mm per edge on A4.
    expect(spec.margins).toEqual({ top_mm: 16, right_mm: 16, bottom_mm: 16, left_mm: 16 })
    expect(documentContentWidthMm(spec)).toBe(210 - 32)
  })

  it('rejects unknown schema versions and unknown top-level fields (strict)', () => {
    expect(parseFailure({ ...fullSpec(), schema: 'document.v2' }).details).toBeTruthy()
    expect(parseFailure({ ...fullSpec(), footer: 'x' }).code).toBe('SOURCE_INVALID')
  })

  it('rejects unknown block types and unknown block fields (strict union)', () => {
    const unknownType = {
      schema: 'document.v1',
      title: 't',
      blocks: [{ block: 'quote', text: 'zitiert' }],
    }
    expect(parseFailure(unknownType).code).toBe('SOURCE_INVALID')
    const unknownField = {
      schema: 'document.v1',
      title: 't',
      blocks: [{ block: 'heading', level: 1, text: 'ok', align: 'center' }],
    }
    expect(parseFailure(unknownField).code).toBe('SOURCE_INVALID')
  })

  it.each([
    { block: 'text', text: 'legacy' },
    { type: 'paragraph', text: 'legacy' },
  ])('explains the discriminator contract at the exact failing block path: %j', (block) => {
    const failure = parseFailure({
      schema: 'document.v1',
      title: 't',
      blocks: [{ block: 'paragraph', text: 'valid' }, block],
    })
    const issues = failure.details?.issues as Array<{ path: string; message: string }>
    expect(issues).toHaveLength(1)
    expect(issues[0]?.path).toBe('blocks.1.block')
    const message = issues[0]?.message
    expect(message).toMatch(/heading.*level.*text/)
    expect(message).toMatch(/paragraph.*text/)
    expect(message).toMatch(/table.*columns.*rows/)
    expect(message).toMatch(/list.*items.*ordered/)
    expect(message).toMatch(/figure.*artifact_ref.*revision_ref.*format/)
  })

  it.each([
    {
      block: { block: 'heading', level: 1 },
      path: 'blocks.0.text',
      fields: ['block', 'level', 'text'],
    },
    {
      block: { block: 'table', columns: 'wrong', rows: [] },
      path: 'blocks.0.columns',
      fields: ['block', 'columns', 'rows'],
    },
  ])(
    'names the required fields of a malformed recognized block: $path',
    ({ block, path, fields }) => {
      const failure = parseFailure({ schema: 'document.v1', title: 't', blocks: [block] })
      const issues = failure.details?.issues as Array<{ path: string; message: string }>
      expect(issues).toHaveLength(1)
      expect(issues[0]?.path).toBe(path)
      expect(issues[0]?.message).toContain(`block '${block.block}' requires fields:`)
      const requiredFields = issues[0]?.message.split('requires fields: ')[1]
      for (const field of fields) expect(requiredFields).toContain(field)
    }
  )

  it('enforces per-block invariants: heading level, table shape, list content', () => {
    const wrap = (blocks: unknown[]): unknown => ({ schema: 'document.v1', title: 't', blocks })
    expect(parseFailure(wrap([{ block: 'heading', level: 4, text: 'x' }]))).toBeTruthy()
    expect(parseFailure(wrap([{ block: 'heading', level: 0, text: 'x' }]))).toBeTruthy()
    expect(
      parseFailure(wrap([{ block: 'table', columns: ['a', 'b'], rows: [['nur eins']] }]))
    ).toBeTruthy()
    expect(parseFailure(wrap([{ block: 'list', items: [], ordered: false }]))).toBeTruthy()
    expect(
      parseFailure(
        wrap([
          { block: 'figure', artifact_ref: ARTIFACT_A, revision_ref: REVISION_A, format: 'pdf' },
        ])
      )
    ).toBeTruthy()
  })

  it.each(['latest', 'rev_example', 'https://example.com/revision'])(
    'rejects a non-UUID figure pin with an actionable field diagnostic: %s',
    (revisionRef) => {
      const failure = parseFailure({
        schema: 'document.v1',
        title: 'Pinned figure',
        blocks: [
          { block: 'figure', artifact_ref: ARTIFACT_A, revision_ref: revisionRef, format: 'png' },
        ],
      })
      expect(failure.code).toBe('SOURCE_INVALID')
      expect(failure.details?.issues).toEqual([
        expect.objectContaining({
          path: 'blocks.0.revision_ref',
          message: expect.stringMatching(/exact.*revision UUID.*artifact_create/),
        }),
      ])
    }
  )

  it('requires figure blocks to carry the EXAKTE artifact+revision ref pair', () => {
    const missingArtifact = {
      schema: 'document.v1',
      title: 't',
      blocks: [{ block: 'figure', revision_ref: REVISION_A, format: 'svg' }],
    }
    expect(parseFailure(missingArtifact).code).toBe('SOURCE_INVALID')
    const emptyRevision = {
      schema: 'document.v1',
      title: 't',
      blocks: [
        { block: 'figure', artifact_ref: ARTIFACT_A, revision_ref: '', format: 'svg' as const },
      ],
    }
    expect(parseFailure(emptyRevision).code).toBe('SOURCE_INVALID')
  })

  it('validates inline marks: ranges, link href presence and protocol allowlist', () => {
    const paragraph = (marks: unknown[]): unknown => ({
      schema: 'document.v1',
      title: 't',
      blocks: [{ block: 'paragraph', text: 'Hello world', marks }],
    })
    expect(parseFailure(paragraph([{ type: 'bold', start: 5, end: 5 }])).code).toBe(
      'SOURCE_INVALID'
    )
    expect(parseFailure(paragraph([{ type: 'bold', start: 0, end: 12 }])).code).toBe(
      'SOURCE_INVALID'
    )
    expect(
      parseFailure(
        paragraph([
          { type: 'bold', start: 0, end: 5 },
          { type: 'italic', start: 3, end: 7 },
        ])
      ).code
    ).toBe('SOURCE_INVALID')
    expect(parseFailure(paragraph([{ type: 'link', start: 0, end: 5 }])).code).toBe(
      'SOURCE_INVALID'
    )
    expect(
      parseFailure(paragraph([{ type: 'link', start: 0, end: 5, href: 'javascript:alert(1)' }]))
        .code
    ).toBe('SOURCE_INVALID')
    expect(
      parseFailure(paragraph([{ type: 'bold', start: 0, end: 5, href: 'https://hosted-sara.example' }]))
        .code
    ).toBe('SOURCE_INVALID')
    expect(
      parseDocumentSpec(
        paragraph([{ type: 'link', start: 0, end: 5, href: 'https://hosted-sara.example' }])
      ).blocks
    ).toHaveLength(1)
  })

  it('carries a bounded issue list in the SOURCE_INVALID details', () => {
    const failure = parseFailure({
      schema: 'document.v1',
      title: 't',
      blocks: Array.from({ length: 45 }, () => ({ block: 'text' })),
    })
    const issues = failure.details?.issues
    expect(Array.isArray(issues)).toBe(true)
    expect((issues as unknown[]).length).toBe(40)
  })
})

describe('documentSpec projections', () => {
  it('figureRefKey joins both refs for evidence lists', () => {
    expect(figureRefKey({ artifact_ref: ARTIFACT_A, revision_ref: REVISION_A })).toBe(
      `${ARTIFACT_A}:${REVISION_A}`
    )
  })

  it('segmentMarkedText keeps unmarked spans and flags each styled range', () => {
    const segments = segmentMarkedText('Hello world', [
      { type: 'bold', start: 0, end: 5 },
      { type: 'link', start: 6, end: 11, href: 'https://hosted-sara.example' },
    ])
    expect(segments).toEqual([
      { text: 'Hello', bold: true, italic: false, code: false },
      { text: ' ', bold: false, italic: false, code: false },
      { text: 'world', bold: false, italic: false, code: false, link: 'https://hosted-sara.example' },
    ])
  })

  it('segmentMarkedText without marks is the whole text', () => {
    expect(segmentMarkedText('Nur Text')).toEqual([
      { text: 'Nur Text', bold: false, italic: false, code: false },
    ])
  })

  it('segmentMarkedText supports code+bounds mixing in document order', () => {
    const segments = segmentMarkedText('aXb', [
      { type: 'code', start: 1, end: 2 },
      { type: 'italic', start: 2, end: 3 },
    ])
    expect(segments.map((s) => [s.text, s.bold, s.italic, s.code])).toEqual([
      ['a', false, false, false],
      ['X', false, false, true],
      ['b', false, true, false],
    ])
  })

  it('documentFigureBlocks returns figures in document order', () => {
    const spec = parseDocumentSpec({
      schema: 'document.v1',
      title: 't',
      blocks: [
        { block: 'figure', artifact_ref: ARTIFACT_B, revision_ref: REVISION_B, format: 'svg' },
        { block: 'paragraph', text: 'dazwischen' },
        { block: 'figure', artifact_ref: ARTIFACT_A, revision_ref: REVISION_A, format: 'png' },
      ],
    })
    const figures = documentFigureBlocks(spec)
    expect(figures.map((figure) => figure.revision_ref)).toEqual([REVISION_B, REVISION_A])
  })
})
