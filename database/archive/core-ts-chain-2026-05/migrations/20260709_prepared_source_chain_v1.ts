/**
 * Migration: Prepared source chain and visual evidence foundation v1
 *
 * Adds tenant-scoped, rebuildable provenance projections. Canonical email,
 * attachment, DAM, storage, text, and derivative tables remain the owners of
 * their facts. A source-chain record never grants binary access by itself.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
CREATE TABLE IF NOT EXISTS public.prepared_source_chain (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  object_ref_id UUID NOT NULL REFERENCES public.object_ref(id) ON DELETE CASCADE,
  chain_version TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  completeness TEXT NOT NULL,
  root_ref TEXT NOT NULL,
  coverage_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  limitations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  prepared_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  invalidated_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT prepared_source_chain_status_check CHECK (
    status IN ('active', 'stale', 'blocked_by_policy', 'unavailable')
  ),
  CONSTRAINT prepared_source_chain_completeness_check CHECK (
    completeness IN ('complete', 'partial', 'metadata_only', 'visual_pending', 'unavailable')
  ),
  CONSTRAINT prepared_source_chain_coverage_object CHECK (jsonb_typeof(coverage_json) = 'object'),
  CONSTRAINT prepared_source_chain_limitations_array CHECK (jsonb_typeof(limitations_json) = 'array'),
  CONSTRAINT prepared_source_chain_current_unique UNIQUE (
    tenant_id,
    object_ref_id,
    chain_version
  )
);

CREATE INDEX IF NOT EXISTS idx_prepared_source_chain_object
  ON public.prepared_source_chain (tenant_id, object_ref_id, prepared_at DESC);

CREATE INDEX IF NOT EXISTS idx_prepared_source_chain_active
  ON public.prepared_source_chain (tenant_id, completeness, prepared_at DESC)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS public.prepared_source_chain_edge (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  source_chain_id UUID NOT NULL REFERENCES public.prepared_source_chain(id) ON DELETE CASCADE,
  edge_key TEXT NOT NULL,
  from_ref TEXT NOT NULL,
  to_ref TEXT NOT NULL,
  edge_type TEXT NOT NULL,
  resolution_method TEXT NOT NULL,
  confidence_kind TEXT NOT NULL,
  confidence_score DOUBLE PRECISION NULL,
  status TEXT NOT NULL DEFAULT 'active',
  evidence_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  coverage_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT prepared_source_chain_edge_confidence_kind_check CHECK (
    confidence_kind IN ('deterministic', 'probabilistic', 'derived_status')
  ),
  CONSTRAINT prepared_source_chain_edge_confidence_bounds CHECK (
    confidence_score IS NULL OR (confidence_score >= 0 AND confidence_score <= 1)
  ),
  CONSTRAINT prepared_source_chain_edge_status_check CHECK (
    status IN ('active', 'partial', 'blocked_by_policy')
  ),
  CONSTRAINT prepared_source_chain_edge_evidence_object CHECK (jsonb_typeof(evidence_json) = 'object'),
  CONSTRAINT prepared_source_chain_edge_coverage_object CHECK (jsonb_typeof(coverage_json) = 'object'),
  CONSTRAINT prepared_source_chain_edge_unique UNIQUE (source_chain_id, edge_key)
);

CREATE INDEX IF NOT EXISTS idx_prepared_source_chain_edge_chain
  ON public.prepared_source_chain_edge (tenant_id, source_chain_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_prepared_source_chain_edge_refs
  ON public.prepared_source_chain_edge (tenant_id, from_ref, to_ref);

CREATE TABLE IF NOT EXISTS public.prepared_visual_evidence_page (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  asset_id UUID NOT NULL REFERENCES public.assets(id) ON DELETE CASCADE,
  asset_version_id UUID NOT NULL REFERENCES public.asset_versions(id) ON DELETE CASCADE,
  page_number INTEGER NOT NULL,
  render_profile_version TEXT NOT NULL,
  status TEXT NOT NULL,
  derivative_id UUID NULL REFERENCES public.asset_derivatives(id) ON DELETE SET NULL,
  source_hash TEXT NOT NULL,
  reason_code TEXT NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  prepared_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  invalidated_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT prepared_visual_evidence_page_number_check CHECK (page_number >= 1),
  CONSTRAINT prepared_visual_evidence_page_status_check CHECK (
    status IN ('available', 'queued', 'failed', 'not_applicable', 'unavailable', 'blocked_by_policy')
  ),
  CONSTRAINT prepared_visual_evidence_page_metadata_object CHECK (jsonb_typeof(metadata_json) = 'object'),
  CONSTRAINT prepared_visual_evidence_page_current_unique UNIQUE (
    tenant_id,
    asset_version_id,
    page_number,
    render_profile_version
  )
);

CREATE INDEX IF NOT EXISTS idx_prepared_visual_evidence_page_version
  ON public.prepared_visual_evidence_page (tenant_id, asset_version_id, page_number);

CREATE INDEX IF NOT EXISTS idx_prepared_visual_evidence_page_pending
  ON public.prepared_visual_evidence_page (tenant_id, status, prepared_at ASC)
  WHERE status IN ('queued', 'unavailable');

CREATE OR REPLACE FUNCTION public.prepared_source_chain_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS prepared_source_chain_set_updated_at ON public.prepared_source_chain;
CREATE TRIGGER prepared_source_chain_set_updated_at
BEFORE UPDATE ON public.prepared_source_chain
FOR EACH ROW
EXECUTE FUNCTION public.prepared_source_chain_touch_updated_at();

DROP TRIGGER IF EXISTS prepared_source_chain_edge_set_updated_at ON public.prepared_source_chain_edge;
CREATE TRIGGER prepared_source_chain_edge_set_updated_at
BEFORE UPDATE ON public.prepared_source_chain_edge
FOR EACH ROW
EXECUTE FUNCTION public.prepared_source_chain_touch_updated_at();

DROP TRIGGER IF EXISTS prepared_visual_evidence_page_set_updated_at ON public.prepared_visual_evidence_page;
CREATE TRIGGER prepared_visual_evidence_page_set_updated_at
BEFORE UPDATE ON public.prepared_visual_evidence_page
FOR EACH ROW
EXECUTE FUNCTION public.prepared_source_chain_touch_updated_at();

ALTER TABLE public.prepared_source_chain ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_source_chain FORCE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_source_chain_edge ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_source_chain_edge FORCE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_visual_evidence_page ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_visual_evidence_page FORCE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.prepared_source_chain TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.prepared_source_chain_edge TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.prepared_visual_evidence_page TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_source_chain;
CREATE POLICY sara_app_tenant_isolation ON public.prepared_source_chain
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_source_chain_edge;
CREATE POLICY sara_app_tenant_isolation ON public.prepared_source_chain_edge
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_visual_evidence_page;
CREATE POLICY sara_app_tenant_isolation ON public.prepared_visual_evidence_page
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const rollbackSql = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_visual_evidence_page;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_source_chain_edge;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_source_chain;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.prepared_visual_evidence_page FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.prepared_source_chain_edge FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.prepared_source_chain FROM sara_app;
DROP TRIGGER IF EXISTS prepared_visual_evidence_page_set_updated_at ON public.prepared_visual_evidence_page;
DROP TRIGGER IF EXISTS prepared_source_chain_edge_set_updated_at ON public.prepared_source_chain_edge;
DROP TRIGGER IF EXISTS prepared_source_chain_set_updated_at ON public.prepared_source_chain;
DROP FUNCTION IF EXISTS public.prepared_source_chain_touch_updated_at();
DROP INDEX IF EXISTS public.idx_prepared_visual_evidence_page_pending;
DROP INDEX IF EXISTS public.idx_prepared_visual_evidence_page_version;
DROP INDEX IF EXISTS public.idx_prepared_source_chain_edge_refs;
DROP INDEX IF EXISTS public.idx_prepared_source_chain_edge_chain;
DROP INDEX IF EXISTS public.idx_prepared_source_chain_active;
DROP INDEX IF EXISTS public.idx_prepared_source_chain_object;
DROP TABLE IF EXISTS public.prepared_visual_evidence_page;
DROP TABLE IF EXISTS public.prepared_source_chain_edge;
DROP TABLE IF EXISTS public.prepared_source_chain;
`

export async function up(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(migrationSql).execute(trx)
  })
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(rollbackSql).execute(trx)
  })
}
