/**
 * PPW-401 `document.v1` — the DocumentSpec every S6 document renderer consumes (PPW-403/404).
 *
 * Frozen block inventory (contract 2 §S6; ppw-401-document-spec-contract.md §1):
 * `heading` (level 1-3), `paragraph` (text + offset-based inline marks), `table`
 * (columns + inline rows — Wave 1 never references live data), `list` (ordered|bullet),
 * `figure` (EXAKTE artifact_ref + revision_ref pair, svg|png — figures are exact revision
 * refs, never `latest`, never copied bytes; spec/02:41, I03). Text is Markdown-Inline
 * (marks), raw HTML is never authored here and is escaped at the HTML seam.
 *
 * `document.v1` is a closed set: every object is `.strict()`, so unknown fields are loud
 * validation failures, not silent drops (ppw-401 §4 — extensions need a version step).
 */
import { z } from 'zod'

import { ArtifactError } from '../types'
import { DOCUMENT_BLOCK_REQUIRED_FIELDS } from './artifactSourceContract'

const DOCUMENT_BLOCK_DIAGNOSTIC =
  `Allowed block values: ${Object.keys(DOCUMENT_BLOCK_REQUIRED_FIELDS).join('|')}; required fields by value: ` +
  Object.entries(DOCUMENT_BLOCK_REQUIRED_FIELDS)
    .map(([block, fields]) => `${block} {${fields}}`)
    .join('; ')

const documentInlineMarkSchema = z
  .object({
    type: z.enum(['bold', 'italic', 'code', 'link']),
    start: z.number().int().min(0),
    end: z.number().int().min(0),
    href: z.string().max(2048).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.end <= value.start) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['end'],
        message: 'mark range must satisfy start < end',
      })
    }
    if (value.type === 'link') {
      if (!value.href) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['href'],
          message: 'link marks require an href',
        })
      } else if (!/^(https?:\/\/|mailto:)/i.test(value.href)) {
        // Same http(s)/mailto allowlist the HTML seam enforces at render time — a
        // javascript:/data: href is rejected before a renderer ever sees it.
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['href'],
          message: 'link marks allow http(s) or mailto targets only',
        })
      }
    } else if (value.href) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['href'],
        message: 'href is only valid on link marks',
      })
    }
  })

const documentHeadingBlockSchema = z
  .object({
    block: z.literal('heading'),
    level: z.number().int().min(1).max(3),
    text: z.string().min(1).max(2000),
  })
  .strict()

const documentParagraphBlockSchema = z
  .object({
    block: z.literal('paragraph'),
    text: z.string().min(1).max(20000),
    marks: z.array(documentInlineMarkSchema).max(200).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.marks || value.marks.length === 0) return
    const ordered = [...value.marks].sort((a, b) => a.start - b.start)
    let previousEnd = 0
    for (const mark of ordered) {
      if (mark.end > value.text.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `mark end ${mark.end} exceeds text length ${value.text.length}`,
        })
      }
      if (mark.start < previousEnd) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'marks must be non-overlapping so HTML and DOCX projections stay identical',
        })
      }
      previousEnd = Math.max(previousEnd, mark.end)
    }
  })

const documentTableBlockSchema = z
  .object({
    block: z.literal('table'),
    columns: z.array(z.string().max(2000)).min(1).max(50),
    rows: z.array(z.array(z.string().max(2000))).max(500),
  })
  .strict()
  .superRefine((value, ctx) => {
    value.rows.forEach((row, rowIndex) => {
      if (row.length !== value.columns.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['rows', rowIndex],
          message: `row ${rowIndex} has ${row.length} cells, expected ${value.columns.length}`,
        })
      }
    })
  })

const documentListBlockSchema = z
  .object({
    block: z.literal('list'),
    items: z.array(z.string().max(20000)).min(1).max(500),
    ordered: z.boolean(),
  })
  .strict()

/**
 * A figure is EXAKT one sealed output revision (ppw-401 §1; Main DDL-Befund: `revision_ref`
 * is the revision uuid PK, `artifact_ref` carries the `art_` public id). The renderer never
 * resolves these itself — it asks the injected `FigureLoader` (S1.resolve + asset read,
 * owner-scoped).
 */
const documentFigureBlockSchema = z
  .object({
    block: z.literal('figure'),
    artifact_ref: z.string().min(1).max(120),
    revision_ref: z.string().uuid({
      message:
        'figure revision_ref must be the exact revision UUID returned by artifact_create; latest, rev_ values and URLs are not revision pins',
    }),
    format: z.enum(['svg', 'png']),
    caption: z.string().max(2000).optional(),
  })
  .strict()

const documentBlockSchema = z.discriminatedUnion('block', [
  documentHeadingBlockSchema,
  documentParagraphBlockSchema,
  documentTableBlockSchema,
  documentListBlockSchema,
  documentFigureBlockSchema,
])

const marginMillimeters = z.number().int().min(5).max(100)

const documentMarginsSchema = z
  .object({
    top_mm: marginMillimeters,
    right_mm: marginMillimeters,
    bottom_mm: marginMillimeters,
    left_mm: marginMillimeters,
  })
  .strict()

/**
 * The closed `document.v1` envelope: schema pin, title/locale, the template pin stored with
 * the revision (ppw-401 §1) and the block inventory. `.strict()` throughout — an extension
 * of this shape is a version step, not a live edit.
 */
export const documentSpecSchema = z
  .object({
    schema: z.literal('document.v1'),
    title: z.string().min(1).max(2000),
    locale: z.string().min(2).max(35).default('de'),
    template: z.string().min(1).max(120).default('report'),
    template_version: z.number().int().min(1).default(1),
    margins: documentMarginsSchema.default({
      top_mm: 16,
      right_mm: 16,
      bottom_mm: 16,
      left_mm: 16,
    }),
    blocks: z.array(documentBlockSchema).max(2000),
  })
  .strict()

export type DocumentSpec = z.infer<typeof documentSpecSchema>
export type DocumentBlock = z.infer<typeof documentBlockSchema>
export type DocumentInlineMark = z.infer<typeof documentInlineMarkSchema>
export type DocumentMargins = z.infer<typeof documentMarginsSchema>

/** A4 page width (mm) — the basis for the shared margin/figure-scaling math. */
export const DOCUMENT_A4_WIDTH_MM = 210
/** Printable content width in mm for a spec's margins; figures scale into this box. */
export function documentContentWidthMm(spec: Pick<DocumentSpec, 'margins'>): number {
  return DOCUMENT_A4_WIDTH_MM - spec.margins.left_mm - spec.margins.right_mm
}

/** The stable evidence identity of one figure reference (contract 2 §S6 evidence key). */
export function figureRefKey(figure: { artifact_ref: string; revision_ref: string }): string {
  return `${figure.artifact_ref}:${figure.revision_ref}`
}

/** All figure blocks of a spec, in document order (the load list for both renderers). */
export function documentFigureBlocks(
  spec: Pick<DocumentSpec, 'blocks'>
): Array<Extract<DocumentBlock, { block: 'figure' }>> {
  return spec.blocks.filter(
    (block): block is Extract<DocumentBlock, { block: 'figure' }> => block.block === 'figure'
  )
}

/** Parses renderer input; structural failures are SOURCE_INVALID with issue detail. */
export function parseDocumentSpec(sourceJson: unknown): DocumentSpec {
  const parsed = documentSpecSchema.safeParse(sourceJson)
  if (!parsed.success) {
    const blocks =
      sourceJson !== null &&
      typeof sourceJson === 'object' &&
      'blocks' in sourceJson &&
      Array.isArray(sourceJson.blocks)
        ? sourceJson.blocks
        : []
    throw new ArtifactError('SOURCE_INVALID', 'DocumentSpec validation failed', {
      issues: parsed.error.issues.slice(0, 40).map((issue) => {
        let message = issue.message
        if (issue.path[0] === 'blocks' && typeof issue.path[1] === 'number') {
          const block = blocks[issue.path[1]]
          if (issue.path[2] === 'block') {
            message = `Invalid block discriminator. ${DOCUMENT_BLOCK_DIAGNOSTIC}`
          } else if (
            block !== null &&
            typeof block === 'object' &&
            typeof block.block === 'string' &&
            Object.prototype.hasOwnProperty.call(DOCUMENT_BLOCK_REQUIRED_FIELDS, block.block)
          ) {
            const kind = block.block as keyof typeof DOCUMENT_BLOCK_REQUIRED_FIELDS
            message += `; block '${kind}' requires fields: ${DOCUMENT_BLOCK_REQUIRED_FIELDS[kind]}`
          }
        }
        return { path: issue.path.join('.'), message }
      }),
    })
  }
  return parsed.data
}

/** One unstyled text range with the marks active inside it; the basis for HTML+DOCX parity. */
export interface DocumentTextSegment {
  text: string
  bold: boolean
  italic: boolean
  code: boolean
  link?: string
}

/**
 * Splits `text` at mark boundaries into maximally uniform styled ranges. Mark validation
 * guarantees start<end, in-bounds and non-overlapping, so the scan below is total; an
 * unmarked span still appears (as plain text) between marks.
 */
export function segmentMarkedText(
  text: string,
  marks?: readonly DocumentInlineMark[]
): DocumentTextSegment[] {
  if (!marks || marks.length === 0) {
    return [{ text, bold: false, italic: false, code: false }]
  }
  const sorted = [...marks].sort((a, b) => a.start - b.start)
  const segments: DocumentTextSegment[] = []
  let cursor = 0
  const pushPlain = (until: number): void => {
    if (until > cursor) {
      segments.push({ text: text.slice(cursor, until), bold: false, italic: false, code: false })
      cursor = until
    }
  }
  for (const mark of sorted) {
    pushPlain(mark.start)
    const link = mark.type === 'link' ? mark.href : undefined
    segments.push({
      text: text.slice(mark.start, mark.end),
      bold: mark.type === 'bold',
      italic: mark.type === 'italic',
      code: mark.type === 'code',
      ...(link ? { link } : {}),
    })
    cursor = mark.end
  }
  pushPlain(text.length)
  return segments
}
