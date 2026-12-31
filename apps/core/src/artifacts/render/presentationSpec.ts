/**
 * PPW-501 PresentationSpec `presentation.v1` — slice S7 (artifacts/render).
 *
 * Additive table/metrics contract (active PPW rev0002 M4B):
 * literal table headers/rows and metric label/value cards join the four legacy S7 layouts without changing their
 * payloads or rendering. The fixed 960×540 pt business theme remains shared by exports.
 *
 * SLIDE ORDER IS THE ARRAY INDEX. Contract: "Folienfolge = Array-Reihenfolge, NIE umsortieren".
 * Every implementation MUST preserve index consistency: spec.slides[i] becomes PDF page i and
 * PPTX slide i. The renderers' validators fail closed on any deviation because journey J5
 * ("Folienfolge-Identitaet", ppw-l06-journey-script.md:13) and L05(a) make the order identity
 * itself the acceptance evidence — a re-sorted deck is a broken deck even if every slide is
 * individually correct.
 *
 * Reference identity (Main-Praezisierung 2026-09-28, DDL-Befund S1): `artifact_ref` is the
 * art_+22 public id, `revision_ref` is the uuid PK of `artifact_revision` — there is NO
 * rev_-prefixed revision format anywhere in Train 13.
 */

import { z } from 'zod'
import { ArtifactError } from '../types'
import { PUBLIC_ID_ALPHABET, PUBLIC_ID_BODY_LENGTH } from '../public-id'
import { PRESENTATION_SLIDE_REQUIRED_FIELDS } from './artifactSourceContract'

const PRESENTATION_SLIDE_DIAGNOSTIC =
  `Allowed layout values: ${Object.keys(PRESENTATION_SLIDE_REQUIRED_FIELDS).join('|')}; required fields by value: ` +
  Object.entries(PRESENTATION_SLIDE_REQUIRED_FIELDS)
    .map(([layout, fields]) => `${layout} {${fields}}`)
    .join('; ')

/** Frozen schema id of the presentation source (spec/06 vocabulary). */
export const PRESENTATION_SPEC_SCHEMA = 'presentation.v1' as const

/** Approved layouts: four legacy S7 values plus literal table and metric payloads. */
export const PRESENTATION_SLIDE_LAYOUTS = [
  'title',
  'bullets',
  'figure',
  'split',
  'table',
  'metrics',
] as const
export type PresentationSlideLayout = (typeof PRESENTATION_SLIDE_LAYOUTS)[number]

/** Bounded-runtime limits (spec/05): a deck that exceeds them is rejected before any renderer runs. */
export const PRESENTATION_MAX_SLIDES = 60
export const PRESENTATION_MAX_BULLETS_PER_SLIDE = 40
export const PRESENTATION_MAX_TITLE_CHARS = 300
export const PRESENTATION_MAX_BODY_CHARS = 12_000
export const PRESENTATION_MAX_BULLET_CHARS = 2_000
export const PRESENTATION_MAX_TABLE_HEADERS = 6
export const PRESENTATION_MAX_TABLE_HEADER_CHARS = 120
export const PRESENTATION_MAX_TABLE_ROWS = 8
export const PRESENTATION_MAX_TABLE_CELL_CHARS = 300
export const PRESENTATION_MAX_METRICS = 4

const ARTIFACT_REF_PATTERN = new RegExp(`^art_[${PUBLIC_ID_ALPHABET}]{${PUBLIC_ID_BODY_LENGTH}}$`)
const REVISION_REF_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Theme tokens every renderer reads. The rendering CODE stays approved application code (ADR10);
 * the VALUES are resolved per deck from a presentation template (`artifacts/templates`), so the
 * PDF and the PPTX of one deck always read the same palette, typography, logo and footer.
 * Coordinate model of the default: 960×540 pt at 72 pt/in ⇒ exactly 13.333×7.5 in = 16:9 (ppw-501 §A).
 */
export interface PresentationTheme {
  /** Template key and version these values were resolved from (stored as the revision's template_pin). */
  template: string
  templateVersion: number
  aspectRatio: '16:9' | '4:3'
  geometry: {
    widthPt: number
    heightPt: number
    paddingPt: number
    pointsPerInch: number
  }
  palette: {
    background: string
    title: string
    body: string
    accent: string
    muted: string
    figureFrameBorder: string
  }
  typography: {
    /** Body CSS font list; NO network font fetches (ppw-201-202:46-48 precedent). */
    fontStack: string
    /** Heading CSS font list; equal to `fontStack` when heading and body share one family. */
    headingFontStack: string
    /** Single body family for OOXML runs (pptx has no CSS font stack fallback). */
    pptxFontFace: string
    /** Single heading family for OOXML title runs. */
    pptxHeadingFontFace: string
    titlePt: number
    coverTitlePt: number
    coverSubtitlePt: number
    bodyPt: number
    bulletPt: number
    captionPt: number
  }
  /** Logo bytes already loaded by the template resolver; null renders no logo. */
  logo: { mime: string; base64: string; widthPx: number; heightPx: number } | null
  /** Footer line repeated on every slide; null renders no footer. */
  footerText: string | null
  /**
   * What the template resolver could not honour; the renderers copy it into the render evidence
   * so a substituted template or a missing logo is never silent.
   */
  notices: { fallbackFrom: string | null; logoMissing: boolean }
  /**
   * Resolved fit-to-zone bounds of the template record this theme came from. ABSENT (never
   * `fixed`) for every theme that has no `fit` block — the built-ins and every deck authored
   * before the option existed — so the renderers take today's code path byte-for-byte.
   */
  fit?: ResolvedTemplateFit
}

/**
 * The built-in `business` theme: the default every deck without a template renders with, and
 * the values every artifact created before templates existed keeps rendering with, unchanged.
 */
export const PRESENTATION_THEME: PresentationTheme = {
  template: 'business',
  templateVersion: 1,
  aspectRatio: '16:9',
  geometry: {
    widthPt: 960,
    heightPt: 540,
    paddingPt: 40,
    pointsPerInch: 72,
  },
  palette: {
    background: '#FFFFFF',
    title: '#1B2A41',
    body: '#33475B',
    accent: '#0F6CBD',
    muted: '#718096',
    figureFrameBorder: '#CBD5E0',
  },
  typography: {
    fontStack: '"Segoe UI", "Liberation Sans", Inter, Roboto, "Helvetica Neue", Arial, sans-serif',
    headingFontStack: '"Segoe UI", "Liberation Sans", Inter, Roboto, "Helvetica Neue", Arial, sans-serif',
    pptxFontFace: 'Segoe UI',
    pptxHeadingFontFace: 'Segoe UI',
    titlePt: 30,
    coverTitlePt: 44,
    coverSubtitlePt: 20,
    bodyPt: 18,
    bulletPt: 18,
    captionPt: 14,
  },
  logo: null,
  footerText: null,
  notices: { fallbackFrom: null, logoMissing: false },
}

/**
 * Opt-in dynamic text fitting ("fit-to-zone") bounds, resolved from a template record.
 *
 * `mode: 'fixed'` — and an absent `fit` block — is today's behaviour exactly: every text zone is
 * set at its hard-coded size and the renderers refuse a slide that overflows (the outline's
 * continuation-slide path then moves content, never shrinks it). `mode: 'fit'` lets a zone shrink
 * towards `min_font_pt` and never below it; a zone that still overflows at `min_font_pt` keeps
 * overflowing, so the SAME continuation path stays the only answer to too much text.
 *
 * The resolved role carries `base_font_pt`/`base_line_spacing`: today's hard-coded values, so a
 * `fixed` resolution is provably today's numbers rather than a restatement of them.
 */
export const PRESENTATION_FIT_ROLES = [
  'title',
  'body',
  'table_cell',
  'metric_value',
  'metric_label',
] as const
export type PresentationFitRole = (typeof PRESENTATION_FIT_ROLES)[number]

export interface ResolvedTemplateFitRole {
  min_font_pt: number
  max_font_pt: number
  min_line_spacing: number
  max_line_spacing: number
  /** Today's hard-coded size of this zone; the neutral point a `fit` resolution starts from. */
  base_font_pt: number
  /** Today's hard-coded line-height of this zone. */
  base_line_spacing: number
}

export interface ResolvedTemplateFit {
  mode: 'fixed' | 'fit'
  vertical_align: 'top' | 'middle'
  roles: Record<PresentationFitRole, ResolvedTemplateFitRole>
}

/**
 * The one source of today's per-zone sizes and line-heights. `table_cell` is 18 pt because that is
 * what the renderer's `tableBoxes()` hard-codes; the rest are the theme's own typography values and
 * the line-heights `deckCss()` writes (title 1.15, body/bullets 1.35, table 1.2).
 */
export const PRESENTATION_TABLE_CELL_PT = 18

export const PRESENTATION_FIT_FIXED_ROLES: Record<PresentationFitRole, ResolvedTemplateFitRole> = {
  title: {
    min_font_pt: PRESENTATION_THEME.typography.titlePt,
    max_font_pt: PRESENTATION_THEME.typography.titlePt,
    min_line_spacing: 1.15,
    max_line_spacing: 1.15,
    base_font_pt: PRESENTATION_THEME.typography.titlePt,
    base_line_spacing: 1.15,
  },
  body: {
    min_font_pt: PRESENTATION_THEME.typography.bulletPt,
    max_font_pt: PRESENTATION_THEME.typography.bulletPt,
    min_line_spacing: 1.35,
    max_line_spacing: 1.35,
    base_font_pt: PRESENTATION_THEME.typography.bulletPt,
    base_line_spacing: 1.35,
  },
  table_cell: {
    min_font_pt: PRESENTATION_TABLE_CELL_PT,
    max_font_pt: PRESENTATION_TABLE_CELL_PT,
    min_line_spacing: 1.2,
    max_line_spacing: 1.2,
    base_font_pt: PRESENTATION_TABLE_CELL_PT,
    base_line_spacing: 1.2,
  },
  metric_value: {
    min_font_pt: PRESENTATION_THEME.typography.coverTitlePt,
    max_font_pt: PRESENTATION_THEME.typography.coverTitlePt,
    min_line_spacing: 1.15,
    max_line_spacing: 1.15,
    base_font_pt: PRESENTATION_THEME.typography.coverTitlePt,
    base_line_spacing: 1.15,
  },
  metric_label: {
    min_font_pt: PRESENTATION_THEME.typography.bodyPt,
    max_font_pt: PRESENTATION_THEME.typography.bodyPt,
    min_line_spacing: 1.35,
    max_line_spacing: 1.35,
    base_font_pt: PRESENTATION_THEME.typography.bodyPt,
    base_line_spacing: 1.35,
  },
}

/** The `fixed` resolution: today's sizes, no range to move in. */
export const PRESENTATION_FIT_FIXED: ResolvedTemplateFit = {
  mode: 'fixed',
  vertical_align: 'top',
  roles: PRESENTATION_FIT_FIXED_ROLES,
}

/** The slide box of a theme expressed in inches (pptxgenjs works in inches). */
export function presentationSlideBoxInches(theme: PresentationTheme = PRESENTATION_THEME): {
  widthIn: number
  heightIn: number
  paddingIn: number
} {
  return {
    widthIn: theme.geometry.widthPt / theme.geometry.pointsPerInch,
    heightIn: theme.geometry.heightPt / theme.geometry.pointsPerInch,
    paddingIn: theme.geometry.paddingPt / theme.geometry.pointsPerInch,
  }
}

/**
 * Figure slot: exact revision reference (never `latest`), same contract shape as the
 * document figure port. `format` is limited to raster/vector bytes the render seam can
 * actually load (S5 svg/png), never a nested document format.
 */
export const presentationFigureSchema = z
  .object({
    artifact_ref: z
      .string()
      .regex(ARTIFACT_REF_PATTERN, 'artifact_ref must be art_ + 22 public-id characters'),
    revision_ref: z
      .string()
      .regex(
        REVISION_REF_PATTERN,
        'revision_ref must be the artifact_revision uuid (Main-Praezisierung 2026-09-28)'
      ),
    format: z.enum(['svg', 'png']),
  })
  .strict()
export type PresentationFigureRef = z.infer<typeof presentationFigureSchema>

export const presentationSlideSchema = z
  .object({
    layout: z.enum(PRESENTATION_SLIDE_LAYOUTS),
    title: z.string().min(1).max(PRESENTATION_MAX_TITLE_CHARS),
    body: z.string().min(1).max(PRESENTATION_MAX_BODY_CHARS).optional(),
    // Speaker notes are source/PPTX metadata; the normal slide/PDF surface omits them.
    notes: z.string().max(PRESENTATION_MAX_BODY_CHARS).optional(),
    native: z.strictObject({
      layout: z.string().min(1),
      fields: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
      continuation_title_overflow: z.literal(true).optional(),
    }).optional(),
    bullets: z
      .array(z.string().min(1).max(PRESENTATION_MAX_BULLET_CHARS))
      .min(1)
      .max(PRESENTATION_MAX_BULLETS_PER_SLIDE)
      .optional(),
    figure: presentationFigureSchema.optional(),
    metrics: z
      .array(
        z
          .object({
            label: z.string().min(1).max(PRESENTATION_MAX_TITLE_CHARS),
            value: z.string().min(1).max(PRESENTATION_MAX_TITLE_CHARS),
          })
          .strict()
      )
      .min(1)
      .max(
        PRESENTATION_MAX_METRICS,
        'Metrics supports at most 4 cards; split data across explicit further source slides.'
      )
      .optional(),
    headers: z
      .array(z.string().min(1).max(PRESENTATION_MAX_TABLE_HEADER_CHARS))
      .min(1)
      .max(PRESENTATION_MAX_TABLE_HEADERS)
      .optional(),
    rows: z
      .array(z.array(z.string().max(PRESENTATION_MAX_TABLE_CELL_CHARS)))
      .max(
        PRESENTATION_MAX_TABLE_ROWS,
        'Table supports at most 8 data rows; split data across explicit further source slides.'
      )
      .optional(),
  })
  .strict()
  .superRefine((slide, ctx) => {
    // Cross-field closure: a layout only accepts the payload it can render, so an
    // un-renderable combination can never reach a validator downstream.
    if (slide.layout !== 'metrics' && slide.metrics !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['metrics'],
        message: `layout '${slide.layout}' must not carry metrics`,
      })
    }
    if (slide.layout !== 'table') {
      for (const field of ['headers', 'rows'] as const) {
        if (slide[field] !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: `layout '${slide.layout}' must not carry ${field}`,
          })
        }
      }
    }
    switch (slide.layout) {
      case 'metrics':
        if (slide.metrics === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['metrics'],
            message: "layout 'metrics' requires metrics [{label, value}]",
          })
        }
        for (const field of ['body', 'bullets', 'figure'] as const) {
          if (slide[field] !== undefined) {
            ctx.addIssue({
              code: 'custom',
              path: [field],
              message: `layout 'metrics' must not carry ${field}`,
            })
          }
        }
        break
      case 'table':
        for (const field of ['headers', 'rows'] as const) {
          if (slide[field] === undefined) {
            ctx.addIssue({
              code: 'custom',
              path: [field],
              message: `layout 'table' requires ${field}`,
            })
          }
        }
        for (const field of ['body', 'bullets', 'figure'] as const) {
          if (slide[field] !== undefined) {
            ctx.addIssue({
              code: 'custom',
              path: [field],
              message: `layout 'table' must not carry ${field}`,
            })
          }
        }
        if (slide.headers !== undefined && slide.rows !== undefined) {
          slide.rows.forEach((row, index) => {
            if (row.length !== slide.headers!.length) {
              ctx.addIssue({
                code: 'custom',
                path: ['rows', index],
                message: `Table row must contain exactly ${slide.headers!.length} cells to match headers.`,
              })
            }
          })
        }
        break
      case 'title':
        if (slide.bullets !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['bullets'],
            message: "layout 'title' must not carry bullets",
          })
        }
        if (slide.figure !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['figure'],
            message: "layout 'title' must not carry a figure",
          })
        }
        break
      case 'bullets':
        if (slide.bullets === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['bullets'],
            message: "layout 'bullets' requires at least one bullet",
          })
        }
        if (slide.figure !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['figure'],
            message: "layout 'bullets' must not carry a figure",
          })
        }
        break
      case 'figure':
        if (slide.figure === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['figure'],
            message: "layout 'figure' requires figure {artifact_ref, revision_ref, format}",
          })
        }
        if (slide.bullets !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['bullets'],
            message: "layout 'figure' must not carry bullets (use body as caption)",
          })
        }
        break
      case 'split':
        if (slide.body === undefined && slide.bullets === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['layout'],
            message: "layout 'split' requires body and/or bullets for the two panes",
          })
        }
        if (slide.figure !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['figure'],
            message: "layout 'split' must not carry a figure",
          })
        }
        break
    }
  })
export type PresentationSlide = z.infer<typeof presentationSlideSchema>

export const presentationSpecSchema = z
  .object({
    schema: z.literal(PRESENTATION_SPEC_SCHEMA),
    title: z.string().min(1).max(PRESENTATION_MAX_TITLE_CHARS).optional(),
    // Template pin (same shape as document.v1). Absent = the built-in `business` template, so
    // every deck authored before templates existed parses and renders exactly as before.
    template: z.string().min(1).max(120).optional(),
    template_version: z.number().int().min(1).optional(),
    output_capability: z.strictObject({ formats: z.tuple([z.literal('pptx')]), reason: z.literal('NATIVE_TEMPLATE_PPTX_ONLY') }).optional(),
    slides: z.array(presentationSlideSchema).min(1).max(PRESENTATION_MAX_SLIDES),
  })
  .strict()
  .superRefine((spec, ctx) => {
    if (spec.template_version !== undefined && spec.template === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['template_version'],
        message: 'template_version requires template',
      })
    }
  })
export type PresentationSpec = z.infer<typeof presentationSpecSchema>

/** Canonical error-surface: every renderer entry point parses through this function. */
export function parsePresentationSpec(source: unknown): PresentationSpec {
  const parsed = presentationSpecSchema.safeParse(source)
  if (!parsed.success) {
    const slides =
      source !== null &&
      typeof source === 'object' &&
      'slides' in source &&
      Array.isArray(source.slides)
        ? source.slides
        : []
    const issues = parsed.error.issues.slice(0, 20).map((issue) => {
      let message = issue.message
      if (issue.path[0] === 'slides' && typeof issue.path[1] === 'number') {
        const slide = slides[issue.path[1]]
        if (
          slide !== null &&
          typeof slide === 'object' &&
          typeof slide.layout === 'string' &&
          Object.prototype.hasOwnProperty.call(PRESENTATION_SLIDE_REQUIRED_FIELDS, slide.layout)
        ) {
          const layout = slide.layout as keyof typeof PRESENTATION_SLIDE_REQUIRED_FIELDS
          message += `; layout '${layout}' requires fields: ${PRESENTATION_SLIDE_REQUIRED_FIELDS[layout]}`
        } else if (issue.path[2] === 'layout') {
          message = `Invalid slide layout. ${PRESENTATION_SLIDE_DIAGNOSTIC}`
        }
      }
      return { path: issue.path.map((segment) => String(segment)).join('.'), message }
    })
    throw new ArtifactError(
      'SOURCE_INVALID',
      'presentation source is not a valid presentation.v1 spec',
      {
        issues,
        issue_total: parsed.error.issues.length,
      }
    )
  }
  return parsed.data
}

/**
 * The OOXML/PDF picture labelling marker (journey J5 "Bild-Kennzeichnung"): every figure
 * image carries exactly `artifact:<revision_ref>` (revision_ref = uuid, per Main-Praezisierung).
 * Validators check this string in the reverse-parsed OOXML `descr` attribute.
 */
export function presentationFigureMarker(figure: PresentationFigureRef): string {
  return `artifact:${figure.revision_ref}`
}

/**
 * Two text panes for layout 'split': left = body (split on newlines), right = bullets.
 * Both renderers project the SAME pane data (PDF: two-column section; PPTX: native 2-column
 * table), so the split layout keeps one layout source across exports.
 */
export function presentationSplitPanes(slide: PresentationSlide): {
  left: string[]
  right: string[]
} {
  const left = (slide.body ?? '').split('\n').filter((line) => line.trim() !== '')
  const right = slide.bullets ?? []
  return { left, right }
}
