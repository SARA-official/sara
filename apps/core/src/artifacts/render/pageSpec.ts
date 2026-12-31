/**
 * PageSpec `page.v1` — the only source a `page` artifact may carry (PPW-601, contract S9).
 *
 * ADR10 keeps templates as reviewed application code: the spec selects one of the four approved
 * template ids and supplies data sections only — never generated code, never model CSS/JS. The
 * 601 rule "Seiten enthalten EXAKTE Revision-Refs, keine kopierten Fachdaten, keine latest-Links"
 * is enforced structurally: every non-text section pins both an `artifact_ref` and the revision
 * uuid. DDL truth (identity-contract correction 2026-09-28): a revision reference IS the
 * `artifact_revision` uuid primary key — there is no `rev_` public id; only artifact refs carry
 * the open-format public id, so `artifact_ref` is bounded the way the DDL bounds it
 * (V20260928180000:184-185: trim, 1..200, deliberately no shape CHECK) while `revision_ref` is
 * a lowercase uuid exactly like the browser guard `ARTIFACT_REVISION_REF_PATTERN`
 * (apps/web/src/features/artifacts/types.ts).
 *
 * `.strict()` on every object is the Must-reject surface: unknown keys (a future `latest: true`
 * or an injected `html` blob) fail as SOURCE_INVALID with bounded issue paths, never silently.
 */

import { z } from 'zod'
import { ArtifactError } from '../types'

/** The four approved templates (contract S9 / PPW-601; final ids per the slice contract). */
export const PAGE_TEMPLATES = [
  'meeting_followup',
  'weekly_review',
  'report_cover',
  'custom',
] as const
export type PageTemplateId = (typeof PAGE_TEMPLATES)[number]

/** The six controlled section kinds; every non-text kind pins an exact artifact revision. */
export const PAGE_SECTION_KINDS = ['text', 'chart', 'diagram', 'document', 'presentation', 'asset'] as const
export type PageSectionKind = (typeof PAGE_SECTION_KINDS)[number]

/** DDL bounds: artifact_instance_public_id_check (V20260928180000:184-185,189-191). */
const ARTIFACT_REF_MAX_LENGTH = 200
const TITLE_MAX_LENGTH = 500
const SUMMARY_MAX_LENGTH = 2000
const SECTION_TEXT_MAX_LENGTH = 8000
/** A page is a reading order, not a dump; the bound is generous and keeps the source under the 256 KiB create limit. */
const MAX_PAGE_SECTIONS = 64

const REVISION_REF_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export const pageSectionSpecSchema = z
  .strictObject({
    kind: z.enum(PAGE_SECTION_KINDS),
    /** Free text (authored content of the page) or the caption of a referenced artifact. */
    text: z.string().trim().min(1).max(SECTION_TEXT_MAX_LENGTH).optional(),
    artifact_ref: z.string().trim().min(1).max(ARTIFACT_REF_MAX_LENGTH).optional(),
    revision_ref: z.string().regex(REVISION_REF_PATTERN, 'revision_ref must be the lowercase revision uuid').optional(),
  })
  .superRefine((section, ctx) => {
    const hasArtifactRef = section.artifact_ref !== undefined
    const hasRevisionRef = section.revision_ref !== undefined
    if (section.kind === 'text') {
      if (section.text === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['text'],
          message: 'A text section must carry its text.',
        })
      }
      if (hasArtifactRef || hasRevisionRef) {
        ctx.addIssue({
          code: 'custom',
          path: ['artifact_ref'],
          message: 'A text section must not carry references; only chart/diagram/document/asset pin refs.',
        })
      }
      return
    }
    // PPW-601: everything out of text is a pinned reference — a missing half of the pair is not a latest-link.
    if (!hasArtifactRef) {
      ctx.addIssue({
        code: 'custom',
        path: ['artifact_ref'],
        message: `A ${section.kind} section must pin artifact_ref.`,
      })
    }
    if (!hasRevisionRef) {
      ctx.addIssue({
        code: 'custom',
        path: ['revision_ref'],
        message: `A ${section.kind} section must pin the exact revision_ref (uuid).`,
      })
    }
  })

export const pageSpecSchema = z.strictObject({
  schema: z.literal('page.v1'),
  template: z.enum(PAGE_TEMPLATES),
  title: z.string().trim().min(1).max(TITLE_MAX_LENGTH),
  summary: z.string().trim().max(SUMMARY_MAX_LENGTH).optional(),
  sections: z.array(pageSectionSpecSchema).min(1).max(MAX_PAGE_SECTIONS),
})

export type PageSectionSpec = z.infer<typeof pageSectionSpecSchema>
export type PageSpec = z.infer<typeof pageSpecSchema>

/**
 * Parses an untrusted source payload into a `PageSpec`. Failures surface as the create contract's
 * `SOURCE_INVALID` with at most five bounded issues (path + message only — never echoed payloads),
 * mirroring the berandete-Fundstelle discipline of ppw-103 §5.
 */
export function parsePageSpec(value: unknown): PageSpec {
  const parsed = pageSpecSchema.safeParse(value)
  if (parsed.success) {
    return parsed.data
  }
  throw new ArtifactError('SOURCE_INVALID', 'The page source is not a valid page.v1 spec.', {
    issues: parsed.error.issues.slice(0, 5).map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    })),
  })
}

