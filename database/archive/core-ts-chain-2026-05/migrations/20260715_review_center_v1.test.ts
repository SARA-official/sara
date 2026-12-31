import { describe, expect, it } from 'vitest'

import { migrationSql } from './20260715_review_center_v1'

describe('20260715_review_center_v1 migration', () => {
  it('creates tenant-scoped review persistence with forced RLS', () => {
    for (const table of [
      'review_batch',
      'review_item',
      'review_draft',
      'review_decision',
      'review_observation_form',
      'review_evaluation_handoff',
      'review_event',
      'review_reviewer_key_envelope',
      'review_reviewer_key_revocation',
      'review_bulk_preview',
      'review_bulk_preview_item',
      'review_bulk_confirmation',
    ]) {
      expect(migrationSql).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`)
      expect(migrationSql).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`)
      expect(migrationSql).toMatch(
        new RegExp(`CREATE POLICY sara_app_tenant_isolation\\s+ON public\\.${table}`, 'i')
      )
    }
  })

  it('keeps source bindings immutable and review events append-only', () => {
    expect(migrationSql).toContain('review_center_reject_source_binding_change_v1')
    expect(migrationSql).toContain('review_center_reject_append_only_change_v1')
    expect(migrationSql).toMatch(/BEFORE UPDATE ON public\.review_batch/i)
    expect(migrationSql).toMatch(/BEFORE UPDATE ON public\.review_item/i)
    expect(migrationSql).toContain('Finalized Review Center records are immutable.')
    expect(migrationSql).toMatch(/BEFORE UPDATE OR DELETE ON public\.review_event/i)
    expect(migrationSql).toMatch(/BEFORE UPDATE OR DELETE ON public\.review_decision/i)
    expect(migrationSql).toMatch(/BEFORE UPDATE OR DELETE ON public\.review_observation_form/i)
    expect(migrationSql).toMatch(
      /review_bulk_confirmation_preview_unique UNIQUE \(tenant_id, preview_id\)/i
    )
  })

  it('stores references and hashes without copying source evidence into batch or item rows', () => {
    const batchDefinition = migrationSql.match(
      /CREATE TABLE IF NOT EXISTS public\.review_batch \(([\s\S]*?)\n\);/
    )?.[1]
    const itemDefinition = migrationSql.match(
      /CREATE TABLE IF NOT EXISTS public\.review_item \(([\s\S]*?)\n\);/
    )?.[1]

    expect(batchDefinition).toContain('packet_source_ref')
    expect(batchDefinition).toContain('packet_hash')
    expect(batchDefinition).not.toMatch(/evidence_json|redacted_snapshot|packet_json/i)
    expect(itemDefinition).toContain('source_ref')
    expect(itemDefinition).toContain('source_hash')
    expect(itemDefinition).not.toMatch(/evidence_json|redacted_snapshot|source_json/i)
    expect(itemDefinition).toContain("'tool_broker'")
    expect(migrationSql).toContain('observation_input_json')
  })
})
