import { describe, expect, it } from 'vitest'
import {
  migrationSql,
  rollbackSql,
} from '../migrations/20260711_email_retrieval_sparse_candidate_page_v2'

describe('paged sparse email candidate lookup migration', () => {
  it('adds a tenant-fenced paged metadata-only lookup', () => {
    expect(migrationSql).toMatch(/sara_email_sparse_candidate_page_lookup/i)
    expect(migrationSql).toMatch(/v_context_tenant <> p_tenant_id/i)
    expect(migrationSql).toMatch(/p_candidate_offset INTEGER/i)
    expect(migrationSql).toMatch(/OFFSET v_offset/i)
    expect(migrationSql).toMatch(/LIMIT v_limit/i)
    expect(migrationSql).toMatch(/REVOKE ALL[\s\S]+FROM PUBLIC/i)
    expect(migrationSql).toMatch(/GRANT EXECUTE[\s\S]+TO sara_app/i)
    expect(migrationSql).not.toMatch(/body_text|body_html|body_clean_text/i)
  })

  it('drops only the v2 sibling function on rollback', () => {
    expect(rollbackSql).toMatch(
      /DROP FUNCTION IF EXISTS public\.sara_email_sparse_candidate_page_lookup/i
    )
    expect(rollbackSql).not.toMatch(
      /DROP FUNCTION IF EXISTS public\.sara_email_sparse_candidate_lookup\(/i
    )
  })
})
