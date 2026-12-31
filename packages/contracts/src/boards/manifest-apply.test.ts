import { describe, expect, it } from 'vitest'
import {
  BOARD_MANIFEST_APPLY_MAX_DIAGNOSTICS,
  BoardManifestApplyConfirmedRequestSchema,
  BoardManifestApplyRequestSchema,
  BoardManifestApplyResponseSchema,
  type BoardManifestApplyDiagnostic,
} from './manifest-apply'

const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const otherBoardId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const manifestHash = 'a'.repeat(64)

const manifest = { schema: 'board-manifest.v1' }

const manifestSummary = {
  board_key: 'qa_template',
  name: 'Manifest name',
  primary_entity_type_key: 'qa_item',
  manifest_hash: manifestHash,
  source: 'sara.template.qa',
  revision: null,
  counts: {
    entity_types: 1,
    fields: 1,
    views: 1,
    relations: 0,
    formulas: 0,
    templates: 0,
    seed_records: 0,
  },
}

const diagnostic: BoardManifestApplyDiagnostic = {
  kind: 'conflict',
  code: 'expected_hash_mismatch',
  path: ['expected_current_hash'],
  message: 'The current install hash no longer matches the confirmed value.',
}

describe('Board manifest Apply contract', () => {
  it('requires explicit target, manifest, and expected hash without accepting tenant authority', () => {
    expect(
      BoardManifestApplyRequestSchema.safeParse({
        target: { mode: 'new' },
        manifest,
        expected_current_hash: null,
      }).success
    ).toBe(true)
    expect(
      BoardManifestApplyRequestSchema.safeParse({
        target: { mode: 'new' },
        manifest,
        expected_current_hash: manifestHash,
      }).success
    ).toBe(true)
    expect(
      BoardManifestApplyRequestSchema.safeParse({
        target: { mode: 'existing', board_id: boardId },
        manifest,
        expected_current_hash: null,
      }).success
    ).toBe(true)
    expect(
      BoardManifestApplyRequestSchema.safeParse({
        target: { mode: 'existing', board_id: boardId },
        manifest,
        expected_current_hash: manifestHash,
      }).success
    ).toBe(true)

    for (const invalid of [
      { target: { mode: 'new' }, manifest },
      { target: { mode: 'new' }, expected_current_hash: null },
      { target: { mode: 'new' }, manifest: undefined, expected_current_hash: null },
      { target: { mode: 'new' }, manifest, expected_current_hash: 'not-a-hash' },
      {
        target: { mode: 'existing', board_id: 'not-a-uuid' },
        manifest,
        expected_current_hash: null,
      },
      {
        target: { mode: 'existing', board_id: boardId },
        manifest,
        expected_current_hash: `sha256:${manifestHash}`,
      },
      {
        target: { mode: 'existing', board_id: boardId },
        manifest,
        expected_current_hash: undefined,
      },
      { target: { mode: 'new' }, manifest, expected_current_hash: null, tenant_id: boardId },
    ]) {
      expect(BoardManifestApplyRequestSchema.safeParse(invalid).success).toBe(false)
    }

    const confirmed = {
      target: { mode: 'new' as const },
      manifest,
      expected_current_hash: null,
      confirmed: true as const,
    }
    expect(BoardManifestApplyConfirmedRequestSchema.safeParse(confirmed).success).toBe(true)
    expect(
      BoardManifestApplyConfirmedRequestSchema.safeParse({ ...confirmed, confirmed: false }).success
    ).toBe(false)
    expect(
      BoardManifestApplyConfirmedRequestSchema.safeParse({ ...confirmed, tenant_id: boardId })
        .success
    ).toBe(false)
  })

  it('requires actual Board identity and canonical normalized hash for success', () => {
    const applied = {
      contract: 'board-manifest-apply.v1',
      status: 'applied',
      target: { mode: 'new', board_id: boardId, name: 'Actual Board name' },
      manifest: manifestSummary,
      diagnostics: [],
    }
    const noOp = {
      ...applied,
      status: 'no_op',
      target: { mode: 'existing', board_id: otherBoardId, name: 'Existing Board name' },
    }

    expect(BoardManifestApplyResponseSchema.safeParse(applied).success).toBe(true)
    expect(BoardManifestApplyResponseSchema.safeParse(noOp).success).toBe(true)
    for (const status of ['applied', 'no_op'] as const) {
      for (const kind of ['conflict', 'unavailable'] as const) {
        expect(
          BoardManifestApplyResponseSchema.safeParse({
            ...applied,
            status,
            diagnostics: [{ ...diagnostic, kind }],
          }).success
        ).toBe(false)
      }
    }
    expect(
      BoardManifestApplyResponseSchema.safeParse({
        ...applied,
        target: { mode: 'new', name: 'Missing ID' },
      }).success
    ).toBe(false)
    expect(
      BoardManifestApplyResponseSchema.safeParse({
        ...applied,
        manifest: { ...manifestSummary, manifest_hash: `sha256:${manifestHash}` },
      }).success
    ).toBe(false)
    expect(
      BoardManifestApplyResponseSchema.safeParse({ ...applied, tenant_id: boardId }).success
    ).toBe(false)
  })

  it('requires bounded typed diagnostics for conflict and unavailable outcomes', () => {
    const conflict = {
      contract: 'board-manifest-apply.v1',
      status: 'conflict',
      target: { mode: 'existing', board_id: boardId, name: 'Existing Board' },
      manifest: manifestSummary,
      diagnostics: [diagnostic],
    }
    const unavailable = {
      contract: 'board-manifest-apply.v1',
      status: 'unavailable',
      target: null,
      manifest: null,
      diagnostics: [{ ...diagnostic, kind: 'unavailable', code: 'install_binding_unavailable' }],
    }

    expect(BoardManifestApplyResponseSchema.safeParse(conflict).success).toBe(true)
    expect(BoardManifestApplyResponseSchema.safeParse(unavailable).success).toBe(true)
    expect(
      BoardManifestApplyResponseSchema.safeParse({ ...conflict, diagnostics: [] }).success
    ).toBe(false)
    expect(
      BoardManifestApplyResponseSchema.safeParse({
        ...unavailable,
        diagnostics: Array.from(
          { length: BOARD_MANIFEST_APPLY_MAX_DIAGNOSTICS + 1 },
          () => unavailable.diagnostics[0]
        ),
      }).success
    ).toBe(false)
    expect(
      BoardManifestApplyResponseSchema.safeParse({
        ...conflict,
        diagnostics: [{ ...diagnostic, kind: 'unknown' }],
      }).success
    ).toBe(false)
  })
})
