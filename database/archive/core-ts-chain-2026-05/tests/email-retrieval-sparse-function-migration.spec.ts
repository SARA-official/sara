import { describe, expect, it } from 'vitest'
import {
  migrationSql,
  rollbackSql,
} from '../migrations/20260710_email_retrieval_sparse_candidate_function_v1'

describe('email retrieval sparse candidate function migration', () => {
  it('adds a narrow tenant-context-checked security-definer read function', () => {
    expect(migrationSql).toMatch(
      /CREATE OR REPLACE FUNCTION public\.sara_email_sparse_candidate_lookup/i
    )
    expect(migrationSql).toMatch(
      /RETURNS TABLE[\s\S]*message_id UUID[\s\S]*sparse_score DOUBLE PRECISION/i
    )
    expect(migrationSql).toMatch(/SECURITY DEFINER/i)
    expect(migrationSql).toMatch(/SET search_path = public, pg_temp/i)
    expect(migrationSql).toMatch(/current_setting\('app\.tenant_id', true\)/i)
    expect(migrationSql).toMatch(/v_context_tenant <> p_tenant_id/i)
    expect(migrationSql).toMatch(/REVOKE ALL ON FUNCTION/i)
    expect(migrationSql).toMatch(/GRANT EXECUTE[\s\S]*TO sara_app/i)
    expect(rollbackSql).toMatch(
      /DROP FUNCTION IF EXISTS public\.sara_email_sparse_candidate_lookup/i
    )
  })
})
