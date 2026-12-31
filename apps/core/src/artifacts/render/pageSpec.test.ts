import { describe, expect, it } from 'vitest'
import { ArtifactError } from '../types'
import { pageSpecSchema, parsePageSpec } from './pageSpec'

const REV_A = '11111111-1111-4111-8111-111111111111'
const REV_B = '22222222-2222-4222-8222-222222222222'

function spec(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'page.v1',
    template: 'meeting_followup',
    title: 'Sync notes',
    sections: [
      { kind: 'text', text: 'Weekly sync follow-up' },
      { kind: 'chart', artifact_ref: 'art_abcdefghjkmnpqrstuvwxy', revision_ref: REV_A },
      { kind: 'diagram', artifact_ref: 'art_zzzzzzzzzzzzzzzzzzzzzz', revision_ref: REV_B, text: 'Flow' },
    ],
    ...overrides,
  }
}

describe('pageSpec page.v1 (PPW-601)', () => {
  it('accepts each of the four controlled templates with pinned sections', () => {
    for (const template of ['meeting_followup', 'weekly_review', 'report_cover', 'custom'] as const) {
      expect(pageSpecSchema.safeParse(spec({ template })).success).toBe(true)
    }
  })

  it('rejects unknown top-level keys — model-authored extras never reach storage (ADR10)', () => {
    const parsed = pageSpecSchema.safeParse(spec({ module: 'evil' }))
    expect(parsed.success).toBe(false)
  })

  it('rejects unknown section keys such as inline html', () => {
    const parsed = pageSpecSchema.safeParse(
      spec({ sections: [{ kind: 'text', text: 'ok', html: '<script/>' }] })
    )
    expect(parsed.success).toBe(false)
  })

  it('rejects a fifth template id', () => {
    expect(pageSpecSchema.safeParse(spec({ template: 'dashboard' })).success).toBe(false)
  })
  it('accepts a presentation pinned to its exact revision inside a Page', () => {
    expect(
      pageSpecSchema.safeParse(
        spec({
          sections: [
            {
              kind: 'presentation',
              artifact_ref: 'art_abcdefghjkmnpqrstuvwxy',
              revision_ref: REV_B,
            },
          ],
        })
      ).success
    ).toBe(true)
  })

  it('accepts an asset section only as its exact page.v1 artifact/revision pair', () => {
    const parsed = pageSpecSchema.safeParse(
      spec({
        template: 'custom',
        sections: [
          {
            kind: 'asset',
            artifact_ref: 'art_abcdefghjkmnpqrstuvwxy',
            revision_ref: REV_A,
          },
        ],
      })
    )

    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.sections).toEqual([
        {
          kind: 'asset',
          artifact_ref: 'art_abcdefghjkmnpqrstuvwxy',
          revision_ref: REV_A,
        },
      ])
    }
  })

  it('requires BOTH refs on every non-text section (no latest-links, no copied data)', () => {
    for (const section of [
      { kind: 'chart', artifact_ref: 'art_x' },
      { kind: 'chart', revision_ref: REV_A },
      { kind: 'asset' },
    ] as const) {
      expect(pageSpecSchema.safeParse(spec({ sections: [section] })).success).toBe(false)
    }
  })

  it('rejects a rev_-prefixed revision ref — revisions are addressed by uuid only', () => {
    const parsed = pageSpecSchema.safeParse(
      spec({
        sections: [{ kind: 'chart', artifact_ref: 'art_x', revision_ref: 'rev_abcdefghjkmnpqrstuvwxy' }],
      })
    )
    expect(parsed.success).toBe(false)
  })

  it('keeps text sections pure: text required, refs forbidden', () => {
    expect(pageSpecSchema.safeParse(spec({ sections: [{ kind: 'text' }] })).success).toBe(false)
    expect(
      pageSpecSchema.safeParse(
        spec({ sections: [{ kind: 'text', text: 'hi', artifact_ref: 'art_x', revision_ref: REV_A }] })
      ).success
    ).toBe(false)
  })

  it('parsePageSpec raises SOURCE_INVALID with bounded issues, never the raw payload', () => {
    try {
      parsePageSpec({ schema: 'page.v2', title: '', sections: [] })
      expect.unreachable('invalid spec must not parse')
    } catch (error) {
      expect(error).toBeInstanceOf(ArtifactError)
      const artifactError = error as ArtifactError
      expect(artifactError.code).toBe('SOURCE_INVALID')
      const issues = artifactError.details?.['issues']
      expect(Array.isArray(issues)).toBe(true)
      expect((issues as unknown[]).length).toBeLessThanOrEqual(5)
    }
  })

  it('bounds: empty and oversized section lists fail closed', () => {
    expect(pageSpecSchema.safeParse(spec({ sections: [] })).success).toBe(false)
    const many = Array.from({ length: 65 }, () => ({ kind: 'text', text: 'x' }))
    expect(pageSpecSchema.safeParse(spec({ sections: many })).success).toBe(false)
  })
})
