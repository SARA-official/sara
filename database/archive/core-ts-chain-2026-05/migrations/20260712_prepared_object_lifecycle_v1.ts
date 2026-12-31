/**
 * Migration: Prepared object lifecycle enforcement v1
 *
 * Canonical sources remain the owners of source content. These triggers make
 * object_ref the synchronous invalidation boundary for rebuildable prepared
 * state, regardless of which application service updates the source. They do
 * not delete immutable history or queue replacement work.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE INDEX IF NOT EXISTS idx_prepared_job_lane_admission_v1
  ON public.prepared_job (
    lane_registry_hash,
    lane,
    status,
    priority_class,
    run_after,
    created_at,
    id
  )
  WHERE requirement_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_prepared_job_tenant_lane_admission_v1
  ON public.prepared_job (
    tenant_id,
    lane_registry_hash,
    lane,
    status,
    priority_class,
    run_after,
    created_at,
    id
  )
  WHERE requirement_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.invalidate_prepared_state_on_object_ref_change_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  lifecycle_code TEXT;
  requirement_state TEXT;
  requirement_readiness TEXT;
  requirement_policy TEXT;
  derived_status TEXT;
  projection_status TEXT;
BEGIN
  IF NOT (
    OLD.source_hash IS DISTINCT FROM NEW.source_hash
    OR OLD.no_ai_usage IS DISTINCT FROM NEW.no_ai_usage
    OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
  ) THEN
    RETURN NEW;
  END IF;

  IF NEW.deleted_at IS NOT NULL THEN
    lifecycle_code := 'SOURCE_DELETED';
    requirement_state := 'tombstoned';
    requirement_readiness := 'tombstoned';
    requirement_policy := 'blocked_deleted';
    derived_status := 'blocked_by_policy';
    projection_status := 'disabled';
  ELSIF NEW.no_ai_usage THEN
    lifecycle_code := 'NO_AI_USAGE';
    requirement_state := 'blocked_policy';
    requirement_readiness := 'blocked';
    requirement_policy := 'blocked_no_ai_usage';
    derived_status := 'blocked_by_policy';
    projection_status := 'disabled';
  ELSIF OLD.no_ai_usage IS DISTINCT FROM NEW.no_ai_usage THEN
    lifecycle_code := 'POLICY_CHANGED';
    requirement_state := 'stale';
    requirement_readiness := 'stale';
    requirement_policy := 'allowed';
    derived_status := 'stale';
    projection_status := 'stale';
  ELSE
    lifecycle_code := 'SOURCE_HASH_CHANGED';
    requirement_state := 'stale';
    requirement_readiness := 'stale';
    requirement_policy := 'allowed';
    derived_status := 'stale';
    projection_status := 'stale';
  END IF;

  UPDATE public.prepared_object_requirement
  SET
    is_current = FALSE,
    state = requirement_state,
    freshness_status = 'stale',
    dependency_status = CASE
      WHEN requirement_state IN ('blocked_policy', 'tombstoned') THEN 'blocked'
      ELSE dependency_status
    END,
    policy_status = requirement_policy,
    retry_status = 'not_applicable',
    readiness_status = requirement_readiness,
    blocker_code = lifecycle_code,
    invalidated_at = NOW(),
    superseded_at = NOW(),
    tombstoned_at = CASE WHEN requirement_state = 'tombstoned' THEN NOW() ELSE tombstoned_at END,
    evaluated_at = NOW(),
    updated_at = NOW()
  WHERE tenant_id = NEW.tenant_id
    AND object_ref_id = NEW.id
    AND is_current = TRUE;

  UPDATE public.prepared_job
  SET
    status = 'cancelled',
    lease_owner = NULL,
    lease_until = NULL,
    error_json = jsonb_build_object(
      'code', lifecycle_code,
      'object_ref_id', NEW.id,
      'invalidated_at', NOW()
    ),
    updated_at = NOW()
  WHERE tenant_id = NEW.tenant_id
    AND object_ref_id = NEW.id
    AND status IN ('pending', 'retry_scheduled', 'running');

  IF NEW.deleted_at IS NOT NULL OR NEW.no_ai_usage THEN
    DELETE FROM public.verified_snippet
    WHERE tenant_id = NEW.tenant_id AND object_ref_id = NEW.id;

    DELETE FROM public.source_text_segment
    WHERE tenant_id = NEW.tenant_id AND object_ref_id = NEW.id;

    DELETE FROM public.prepared_object_evidence
    WHERE tenant_id = NEW.tenant_id AND object_ref_id = NEW.id;

    DELETE FROM public.prepared_object_field
    WHERE tenant_id = NEW.tenant_id AND object_ref_id = NEW.id;

    DELETE FROM public.prepared_object_item
    WHERE tenant_id = NEW.tenant_id AND object_ref_id = NEW.id;

    DELETE FROM public.prepared_object_question
    WHERE tenant_id = NEW.tenant_id AND object_ref_id = NEW.id;

    DELETE FROM public.prepared_object_dependency
    WHERE tenant_id = NEW.tenant_id AND object_ref_id = NEW.id;

    DELETE FROM public.prepared_object_projection
    WHERE tenant_id = NEW.tenant_id AND object_ref_id = NEW.id;

    DELETE FROM public.prepared_object_metadata
    WHERE tenant_id = NEW.tenant_id AND object_ref_id = NEW.id;

    DELETE FROM public.prepared_object_signal
    WHERE tenant_id = NEW.tenant_id AND object_ref_id = NEW.id;

    DELETE FROM public.prepared_source_chain
    WHERE tenant_id = NEW.tenant_id AND object_ref_id = NEW.id;
  END IF;

  UPDATE public.prepared_object_metadata
  SET
    processing_status = CASE
      WHEN derived_status = 'blocked_by_policy' THEN 'blocked_by_policy'
      ELSE 'stale'
    END,
    updated_at = NOW()
  WHERE tenant_id = NEW.tenant_id
    AND object_ref_id = NEW.id
    AND (
      derived_status = 'blocked_by_policy'
      OR source_hash IS DISTINCT FROM NEW.source_hash
      OR lifecycle_code = 'POLICY_CHANGED'
    );

  UPDATE public.prepared_object_projection
  SET status = projection_status, updated_at = NOW()
  WHERE tenant_id = NEW.tenant_id
    AND object_ref_id = NEW.id
    AND status IS DISTINCT FROM projection_status;

  UPDATE public.prepared_object_signal
  SET
    status = derived_status,
    invalidated_at = NOW(),
    updated_at = NOW()
  WHERE tenant_id = NEW.tenant_id
    AND object_ref_id = NEW.id
    AND status = 'active';

  UPDATE public.prepared_source_chain
  SET
    status = CASE
      WHEN derived_status = 'blocked_by_policy' THEN 'blocked_by_policy'
      ELSE 'stale'
    END,
    invalidated_at = NOW(),
    updated_at = NOW()
  WHERE tenant_id = NEW.tenant_id
    AND object_ref_id = NEW.id
    AND status = 'active';

  UPDATE public.prepared_source_chain_edge AS edge
  SET
    status = CASE
      WHEN derived_status = 'blocked_by_policy' THEN 'blocked_by_policy'
      ELSE 'partial'
    END,
    updated_at = NOW()
  FROM public.prepared_source_chain AS chain
  WHERE chain.id = edge.source_chain_id
    AND chain.tenant_id = edge.tenant_id
    AND chain.tenant_id = NEW.tenant_id
    AND chain.object_ref_id = NEW.id;

  IF NEW.object_type = 'asset'
    AND NEW.object_id::text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  THEN
    IF NEW.deleted_at IS NOT NULL OR NEW.no_ai_usage THEN
      DELETE FROM public.prepared_visual_evidence_page
      WHERE tenant_id = NEW.tenant_id
        AND asset_id = NEW.object_id::uuid;
    ELSE
      UPDATE public.prepared_visual_evidence_page
      SET
        status = 'unavailable',
        reason_code = lifecycle_code,
        invalidated_at = NOW(),
        updated_at = NOW()
      WHERE tenant_id = NEW.tenant_id
        AND asset_id = NEW.object_id::uuid
        AND invalidated_at IS NULL;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.invalidate_prepared_state_on_object_ref_change_v1() FROM PUBLIC;

DROP TRIGGER IF EXISTS object_ref_invalidate_prepared_state_v1 ON public.object_ref;
CREATE TRIGGER object_ref_invalidate_prepared_state_v1
AFTER UPDATE OF source_hash, no_ai_usage, deleted_at ON public.object_ref
FOR EACH ROW
EXECUTE FUNCTION public.invalidate_prepared_state_on_object_ref_change_v1();

CREATE OR REPLACE FUNCTION public.sync_asset_policy_to_object_ref_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.no_ai_usage IS DISTINCT FROM NEW.no_ai_usage
    OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
  THEN
    IF NEW.no_ai_usage OR NEW.deleted_at IS NOT NULL THEN
      DELETE FROM public.asset_text AS text
      USING public.asset_versions AS version
      WHERE text.asset_version_id = version.id
        AND version.asset_id = NEW.id;
    END IF;

    UPDATE public.object_ref
    SET
      no_ai_usage = NEW.no_ai_usage,
      deleted_at = NEW.deleted_at,
      ai_enrichment_state = CASE
        WHEN NEW.deleted_at IS NOT NULL THEN 'blocked_by_policy'
        WHEN NEW.no_ai_usage THEN 'blocked_by_policy'
        ELSE 'stale'
      END,
      updated_at = NOW()
    WHERE tenant_id = NEW.tenant_id
      AND object_type = 'asset'
      AND object_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_asset_policy_to_object_ref_v1() FROM PUBLIC;

DROP TRIGGER IF EXISTS assets_sync_prepared_policy_v1 ON public.assets;
CREATE TRIGGER assets_sync_prepared_policy_v1
AFTER UPDATE OF no_ai_usage, deleted_at ON public.assets
FOR EACH ROW
EXECUTE FUNCTION public.sync_asset_policy_to_object_ref_v1();

CREATE OR REPLACE FUNCTION public.sync_source_deletion_to_object_ref_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  source_type TEXT := TG_ARGV[0];
BEGIN
  IF OLD.deleted_at IS DISTINCT FROM NEW.deleted_at THEN
    UPDATE public.object_ref
    SET
      deleted_at = NEW.deleted_at,
      ai_enrichment_state = CASE WHEN NEW.deleted_at IS NULL THEN 'stale' ELSE 'blocked_by_policy' END,
      updated_at = NOW()
    WHERE tenant_id = NEW.tenant_id
      AND object_type = source_type
      AND object_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_source_deletion_to_object_ref_v1() FROM PUBLIC;

DROP TRIGGER IF EXISTS email_message_sync_prepared_deletion_v1 ON public.email_message;
CREATE TRIGGER email_message_sync_prepared_deletion_v1
AFTER UPDATE OF deleted_at ON public.email_message
FOR EACH ROW
EXECUTE FUNCTION public.sync_source_deletion_to_object_ref_v1('email_message');

DROP TRIGGER IF EXISTS email_attachment_sync_prepared_deletion_v1 ON public.email_attachment;
CREATE TRIGGER email_attachment_sync_prepared_deletion_v1
AFTER UPDATE OF deleted_at ON public.email_attachment
FOR EACH ROW
EXECUTE FUNCTION public.sync_source_deletion_to_object_ref_v1('email_attachment');
`

export const rollbackSql = `
DROP TRIGGER IF EXISTS email_attachment_sync_prepared_deletion_v1 ON public.email_attachment;
DROP TRIGGER IF EXISTS email_message_sync_prepared_deletion_v1 ON public.email_message;
DROP FUNCTION IF EXISTS public.sync_source_deletion_to_object_ref_v1();
DROP TRIGGER IF EXISTS assets_sync_prepared_policy_v1 ON public.assets;
DROP FUNCTION IF EXISTS public.sync_asset_policy_to_object_ref_v1();
DROP TRIGGER IF EXISTS object_ref_invalidate_prepared_state_v1 ON public.object_ref;
DROP FUNCTION IF EXISTS public.invalidate_prepared_state_on_object_ref_change_v1();
DROP INDEX IF EXISTS public.idx_prepared_job_tenant_lane_admission_v1;
DROP INDEX IF EXISTS public.idx_prepared_job_lane_admission_v1;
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
