import { describe, expect, it } from 'vitest'
import {
  BoardManifestDryRunRequestSchema,
  BoardManifestDryRunResponseSchema,
} from './manifest-dry-run'

describe('Board manifest dry-run contract', () => {
  it('accepts both explicit target modes and rejects client tenant authority', () => {
    const manifest = { schema: 'board-manifest.v1' }
    expect(
      BoardManifestDryRunRequestSchema.safeParse({ target: { mode: 'new' }, manifest }).success
    ).toBe(true)
    expect(
      BoardManifestDryRunRequestSchema.safeParse({
        target: { mode: 'existing', board_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        manifest,
      }).success
    ).toBe(true)
    expect(
      BoardManifestDryRunRequestSchema.safeParse({
        tenant_id: '11111111-1111-4111-8111-111111111111',
        target: { mode: 'new' },
        manifest,
      }).success
    ).toBe(false)
  })

  it('keeps source/hash findings in a typed response without an apply token', () => {
    const response = {
      contract: 'board-manifest-dry-run.v1',
      status: 'unavailable',
      target: {
        mode: 'existing',
        board_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        name: 'QA template',
        primary_entity_type_id: null,
      },
      manifest: {
        board_key: 'qa_template',
        name: 'QA template',
        primary_entity_type_key: 'qa_item',
        manifest_hash: 'a'.repeat(64),
        source: 'sara.template.qa',
        revision: 'r1',
        counts: {
          entity_types: 1,
          fields: 1,
          views: 0,
          relations: 0,
          formulas: 0,
          templates: 0,
          seed_records: 0,
        },
      },
      diagnostics: [
        {
          kind: 'unavailable',
          code: 'source_authority_untracked',
          path: ['sync'],
          message: 'No current source binding is stored.',
        },
      ],
    }
    expect(BoardManifestDryRunResponseSchema.safeParse(response).success).toBe(true)
    expect(
      BoardManifestDryRunResponseSchema.safeParse({ ...response, apply_token: 'x' }).success
    ).toBe(false)
    expect(BoardManifestDryRunRequestSchema.safeParse({ target: { mode: 'new' } }).success).toBe(
      false
    )
  })

  it('accepts only canonical install binding compare-and-set metadata', () => {
    const response = {
      contract: 'board-manifest-dry-run.v1',
      status: 'ready',
      target: null,
      manifest: null,
      diagnostics: [],
    }

    expect(BoardManifestDryRunResponseSchema.safeParse(response).success).toBe(true)
    expect(
      BoardManifestDryRunResponseSchema.safeParse({
        ...response,
        install_binding: { state: 'unbound' },
      }).success
    ).toBe(true)
    expect(
      BoardManifestDryRunResponseSchema.safeParse({
        ...response,
        install_binding: {
          state: 'bound',
          board_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          current_hash: 'b'.repeat(64),
        },
      }).success
    ).toBe(true)
    expect(
      BoardManifestDryRunResponseSchema.safeParse({
        ...response,
        install_binding: { state: 'unavailable' },
      }).success
    ).toBe(true)
    expect(
      BoardManifestDryRunResponseSchema.safeParse({
        ...response,
        install_binding: {
          state: 'bound',
          board_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          current_hash: 'not-a-hash',
        },
      }).success
    ).toBe(false)
  })
})
