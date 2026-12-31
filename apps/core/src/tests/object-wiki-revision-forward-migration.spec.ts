import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

const repositoryRoot = resolve(process.cwd(), '../..')
const migrationPath = 'database/forward/migrations/20260801010000_object_wiki_revision_v1.sql'
const migration = readFileSync(resolve(repositoryRoot, migrationPath), 'utf8')

describe('Object Wiki revision forward migration', () => {
  it('creates the exact tenant-wide revision owner without runtime activation', () => {
    expect(migration).toContain('CREATE TABLE public.object_wiki_revision')
    expect(migration).toContain(
      "workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::UUID"
    )
    expect(migration).toContain('CONSTRAINT object_wiki_revision_workspace_check')
    expect(migration).toContain("workspace_key = '00000000-0000-0000-0000-000000000000'::UUID")
    expect(migration).toContain('UNIQUE (tenant_id, client_revision_id)')
    expect(migration).toContain('UNIQUE (tenant_id, workspace_key, source_object_ref_id)')
    expect(migration).not.toMatch(/GRANT\s+\w+.*object_wiki_revision/i)
    expect(migration).not.toMatch(/DISABLE ROW LEVEL SECURITY/i)
    expect(migration).not.toContain('BYPASSRLS')
  })

  it('uses tenant-safe canonical references for target, source, projection, unit, editor, and revert', () => {
    for (const reference of [
      'REFERENCES public.object_ref(tenant_id, id)',
      'REFERENCES public.object_projection(tenant_id, workspace_key, id)',
      'REFERENCES public.atomic_unit(tenant_id, workspace_key, id)',
      'REFERENCES public.user_roles(user_id, tenant_id)',
      'REFERENCES public.object_wiki_revision(tenant_id, workspace_key, id)',
    ]) {
      expect(migration).toContain(reference)
    }
    expect(migration).not.toContain('REFERENCES auth.users(id)')
    expect(migration).toContain("source_ref.object_type IS DISTINCT FROM 'object_wiki_revision'")
    expect(migration).toContain('source_ref.object_id IS DISTINCT FROM NEW.id')
    expect(migration).toContain('source_ref.source_hash IS DISTINCT FROM NEW.source_hash')
    expect(migration).toContain('target_ref.object_type IS DISTINCT FROM NEW.object_type')
    expect(migration).toContain('target_ref.object_id IS DISTINCT FROM NEW.object_id')
    expect(migration).toContain('JOIN public.object_projection_head AS projection_head')
    expect(migration).toContain('projection_head.current_projection_id = projection.id')
    expect(migration).toContain("projection_head.exposure_state = 'current'")
    expect(migration).toContain('base_projection.object_ref_id IS DISTINCT FROM NEW.object_ref_id')
    expect(migration).toContain(
      'base_projection.unit_set_hash IS DISTINCT FROM NEW.base_unit_set_hash'
    )
    expect(migration).toContain(
      'base_projection.head_version IS DISTINCT FROM NEW.base_head_version'
    )
  })

  it('enforces complete lower-sensitivity or shared-keyring protected payload shapes', () => {
    for (const field of ['submitted', 'semantic_diff', 'result']) {
      expect(migration).toContain(`CONSTRAINT object_wiki_revision_${field}_bounds_check`)
      expect(migration).toContain(`CONSTRAINT object_wiki_revision_${field}_shape_check`)
    }
    expect(migration).toContain('octet_length(submitted_content_json::text) <= 262144')
    expect(migration).toContain('octet_length(submitted_ciphertext) <= 262144')
    expect(migration).toContain('octet_length(semantic_diff_json::text) <= 262144')
    expect(migration).toContain('octet_length(semantic_diff_ciphertext) <= 262144')
    expect(migration).toContain('octet_length(result_json::text) <= 262144')
    expect(migration).toContain('octet_length(result_ciphertext) <= 262144')
    expect(migration.match(/octet_length\(\w+_nonce\) = 12/g)).toHaveLength(3)
    expect(migration.match(/octet_length\(\w+_tag\) = 16/g)).toHaveLength(3)
    expect(migration.match(/\^\[A-Za-z0-9\]\[A-Za-z0-9\._-\]\{0,63\}\$/g)).toHaveLength(3)
    expect(migration).toContain("content_sensitivity IN ('sensitive', 'restricted')")
    expect(migration).not.toMatch(/INTEGER\s+NULL.*key_version/i)
    expect(migration).not.toMatch(/CREATE.*(?:wiki|semantic).*key/i)
  })

  it('keeps operational errors content-free and submitted meaning immutable', () => {
    expect(migration).toContain('CREATE FUNCTION public.sara_wiki_operational_metadata_v1(')
    expect(migration).toContain('public.sara_wiki_operational_metadata_v1(error_json)')
    expect(migration).toContain(
      '(message|content|text|description|detail|stack|payload|query|prompt|'
    )
    expect(migration).toContain('CREATE FUNCTION public.object_wiki_revision_guard_v1()')
    expect(migration).toContain('Wiki revision submitted meaning is immutable')
    expect(migration).toContain('BEFORE INSERT OR UPDATE ON public.object_wiki_revision')
    expect(migration).not.toContain('AFTER DELETE')
  })

  it('installs forced tenant RLS and exact history/status lookup indexes', () => {
    expect(migration).toContain('ALTER TABLE public.object_wiki_revision ENABLE ROW LEVEL SECURITY')
    expect(migration).toContain('ALTER TABLE public.object_wiki_revision FORCE ROW LEVEL SECURITY')
    expect(migration).toContain('CREATE POLICY sara_app_tenant_isolation')
    expect(migration).toContain('USING (public.app_can_access_tenant(tenant_id))')
    expect(migration).toContain('WITH CHECK (public.app_can_access_tenant(tenant_id))')
    for (const index of [
      'idx_object_wiki_revision_object_history',
      'idx_object_wiki_revision_status',
      'idx_object_wiki_revision_operation',
      'idx_object_wiki_revision_base_projection',
    ]) {
      expect(migration).toContain(`CREATE INDEX ${index}`)
    }
  })
})
