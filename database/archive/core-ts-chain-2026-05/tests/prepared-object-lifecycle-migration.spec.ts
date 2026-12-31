import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from '../migrations/20260712_prepared_object_lifecycle_v1'

describe('Prepared object lifecycle migration', () => {
  it('uses object_ref as the synchronous invalidation boundary', () => {
    expect(migrationSql).toMatch(/AFTER UPDATE OF source_hash, no_ai_usage, deleted_at/i)
    expect(migrationSql).toMatch(/UPDATE public\.prepared_object_requirement/i)
    expect(migrationSql).toMatch(/UPDATE public\.prepared_job/i)
    expect(migrationSql).toMatch(/status = 'cancelled'/i)
    expect(migrationSql).toMatch(/lease_owner = NULL/i)
    expect(migrationSql).toMatch(/SOURCE_HASH_CHANGED/i)
    expect(migrationSql).toMatch(/NO_AI_USAGE/i)
    expect(migrationSql).toMatch(/SOURCE_DELETED/i)
    expect(migrationSql).toMatch(/idx_prepared_job_lane_admission_v1/i)
    expect(migrationSql).toMatch(/idx_prepared_job_tenant_lane_admission_v1/i)
  })

  it('purges content-bearing prepared state for deletion and no-AI policy', () => {
    for (const table of [
      'verified_snippet',
      'source_text_segment',
      'prepared_object_evidence',
      'prepared_object_field',
      'prepared_object_item',
      'prepared_object_question',
      'prepared_object_projection',
      'prepared_object_metadata',
      'prepared_object_signal',
      'prepared_source_chain',
      'prepared_visual_evidence_page',
    ]) {
      expect(migrationSql).toContain(`DELETE FROM public.${table}`)
    }
    expect(migrationSql).toMatch(/DELETE FROM public\.asset_text/i)
  })

  it('synchronizes canonical source policy and deletion without scanning history', () => {
    expect(migrationSql).toMatch(/assets_sync_prepared_policy_v1/i)
    expect(migrationSql).toMatch(/email_message_sync_prepared_deletion_v1/i)
    expect(migrationSql).toMatch(/email_attachment_sync_prepared_deletion_v1/i)
    expect(migrationSql).not.toMatch(/UPDATE public\.object_ref\s+SET[\s\S]+WHERE.*IS NULL;/i)
    expect(migrationSql).toMatch(/SET LOCAL lock_timeout = '5s'/i)
    expect(migrationSql).toMatch(/SET LOCAL statement_timeout = '30s'/i)
  })

  it('removes only lifecycle triggers and functions on rollback', () => {
    expect(rollbackSql).toMatch(/DROP TRIGGER IF EXISTS object_ref_invalidate_prepared_state_v1/i)
    expect(rollbackSql).toMatch(/DROP FUNCTION IF EXISTS public\.invalidate_prepared_state/i)
    expect(rollbackSql).not.toMatch(/DROP TABLE/i)
  })
})
