-- Semantic Memory F2 checkpoint extension.
-- The existing checkpoint remains the sole discovery/coverage cursor owner. This migration
-- preserves the accepted explicit-chat path, creates no work ledger and activates no new source.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.semantic_source_admission_checkpoint
  ADD COLUMN id UUID NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN workspace_key UUID NOT NULL
    DEFAULT '00000000-0000-0000-0000-000000000000'::UUID,
  ADD COLUMN scope_kind TEXT NOT NULL DEFAULT 'tenant',
  ADD COLUMN owner_user_id UUID,
  ADD COLUMN source_account_id UUID,
  ADD COLUMN external_container_id UUID,
  ADD COLUMN admission_policy_revision TEXT,
  ADD COLUMN admission_policy_hash TEXT,
  ADD COLUMN history_start_at TIMESTAMPTZ,
  ADD COLUMN history_end_at TIMESTAMPTZ,
  ADD COLUMN cursor_occurred_at TIMESTAMPTZ
    GENERATED ALWAYS AS (cursor_completed_at) STORED,
  ADD COLUMN coverage_state TEXT NOT NULL DEFAULT 'idle',
  ADD COLUMN policy_change_kind TEXT NOT NULL DEFAULT 'none',
  ADD COLUMN control_state TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN discovered_count BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN eligible_count BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN terminal_count BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN zero_unit_count BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN partial_count BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN blocked_count BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN failed_count BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN gap_count BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN gap_codes TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN provider_pages_seen BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN provider_has_more BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN provider_cursor_state TEXT NOT NULL DEFAULT 'not_applicable',
  ADD COLUMN provider_last_page_item_count INTEGER,
  ADD COLUMN lease_owner TEXT,
  ADD COLUMN lease_generation BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN lease_expires_at TIMESTAMPTZ,
  ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN next_retry_at TIMESTAMPTZ,
  ADD COLUMN last_error_code TEXT,
  ADD COLUMN last_error_retryable BOOLEAN,
  ADD COLUMN last_successful_discovery_at TIMESTAMPTZ;

-- The checkpoint table already has FORCE RLS. Its runtime policy intentionally names only
-- sara_app, so the non-BYPASSRLS migration owner cannot see pre-existing rows even though it owns
-- the table. Grant only the two operations needed by this reviewed backfill, and remove both
-- policies in the same transaction before the runtime schema becomes visible.
CREATE POLICY sara_migration_admin_checkpoint_backfill_select_v1
ON public.semantic_source_admission_checkpoint
FOR SELECT
TO sara_migration_admin
USING (
  (
    admission_policy_revision IS NULL
    AND admission_policy_hash IS NULL
  )
  OR (
    admission_policy_revision = 'chat-explicit-user-only.v1'
    AND admission_policy_hash = '0674407106a63ef37d4711ddf1105e6af85dc2530b5892745fdcf34711e99985'
  )
);

CREATE POLICY sara_migration_admin_checkpoint_backfill_update_v1
ON public.semantic_source_admission_checkpoint
FOR UPDATE
TO sara_migration_admin
USING (
  admission_policy_revision IS NULL
  AND admission_policy_hash IS NULL
)
WITH CHECK (
  admission_policy_revision = 'chat-explicit-user-only.v1'
  AND admission_policy_hash = '0674407106a63ef37d4711ddf1105e6af85dc2530b5892745fdcf34711e99985'
  AND coverage_state = CASE WHEN last_scanned_at IS NULL THEN 'idle' ELSE 'current' END
  AND last_successful_discovery_at IS NOT DISTINCT FROM last_scanned_at
);

UPDATE public.semantic_source_admission_checkpoint
SET
  admission_policy_revision = 'chat-explicit-user-only.v1',
  admission_policy_hash = '0674407106a63ef37d4711ddf1105e6af85dc2530b5892745fdcf34711e99985',
  coverage_state = CASE WHEN last_scanned_at IS NULL THEN 'idle' ELSE 'current' END,
  last_successful_discovery_at = last_scanned_at;

DROP POLICY sara_migration_admin_checkpoint_backfill_update_v1
  ON public.semantic_source_admission_checkpoint;
DROP POLICY sara_migration_admin_checkpoint_backfill_select_v1
  ON public.semantic_source_admission_checkpoint;

ALTER TABLE public.semantic_source_admission_checkpoint
  ALTER COLUMN admission_policy_revision SET NOT NULL,
  ALTER COLUMN admission_policy_hash SET NOT NULL,
  DROP CONSTRAINT semantic_source_admission_checkpoint_pkey,
  DROP CONSTRAINT semantic_source_admission_checkpoint_family_check,
  ADD CONSTRAINT semantic_source_admission_checkpoint_pkey PRIMARY KEY (id),
  ADD CONSTRAINT semantic_source_admission_checkpoint_partition_unique
    UNIQUE NULLS NOT DISTINCT (
      tenant_id,
      workspace_key,
      owner_user_id,
      source_family,
      source_account_id,
      external_container_id
    ),
  ADD CONSTRAINT semantic_source_admission_checkpoint_owner_tenant_fkey
    FOREIGN KEY (owner_user_id, tenant_id)
    REFERENCES public.user_roles(user_id, tenant_id)
    ON DELETE RESTRICT,
  ADD CONSTRAINT semantic_source_admission_checkpoint_scope_check CHECK (
    scope_kind = 'tenant'
    AND workspace_key = '00000000-0000-0000-0000-000000000000'::UUID
    AND owner_user_id IS NULL
  ),
  ADD CONSTRAINT semantic_source_admission_checkpoint_family_check CHECK (
    source_family IN ('chat', 'email_message', 'email_thread', 'email_attachment')
  ),
  ADD CONSTRAINT semantic_source_admission_checkpoint_partition_shape_check CHECK (
    (source_family <> 'chat' OR (source_account_id IS NULL AND external_container_id IS NULL))
    AND (external_container_id IS NULL OR source_account_id IS NOT NULL)
  ),
  ADD CONSTRAINT semantic_source_admission_checkpoint_policy_identity_check CHECK (
    char_length(admission_policy_revision) BETWEEN 1 AND 200
    AND admission_policy_revision ~ '^[a-z0-9][a-z0-9._:-]*$'
    AND admission_policy_hash ~ '^[a-f0-9]{64}$'
  ),
  ADD CONSTRAINT semantic_source_admission_checkpoint_history_check CHECK (
    history_start_at IS NULL
    OR history_end_at IS NULL
    OR history_start_at <= history_end_at
  ),
  ADD CONSTRAINT semantic_source_admission_checkpoint_coverage_state_check CHECK (
    coverage_state IN (
      'idle', 'scanning', 'current', 'coverage_expanding', 'stale_reprocess_required',
      'partial', 'blocked', 'failed', 'invalidating', 'paused', 'cancelled'
    )
  ),
  ADD CONSTRAINT semantic_source_admission_checkpoint_policy_change_check CHECK (
    policy_change_kind IN ('none', 'contraction', 'expansion', 'profile_change')
  ),
  ADD CONSTRAINT semantic_source_admission_checkpoint_control_state_check CHECK (
    control_state IN ('active', 'paused', 'cancel_requested')
  ),
  ADD CONSTRAINT semantic_source_admission_checkpoint_counter_check CHECK (
    discovered_count >= 0
    AND eligible_count >= 0
    AND terminal_count >= 0
    AND zero_unit_count >= 0
    AND partial_count >= 0
    AND blocked_count >= 0
    AND failed_count >= 0
    AND eligible_count <= discovered_count
    AND terminal_count <= eligible_count
    AND zero_unit_count <= terminal_count
    AND partial_count <= terminal_count
  ),
  ADD CONSTRAINT semantic_source_admission_checkpoint_gap_check CHECK (
    gap_count >= 0
    AND cardinality(gap_codes) <= 50
    AND (
      (gap_count = 0 AND cardinality(gap_codes) = 0)
      OR (gap_count > 0 AND cardinality(gap_codes) > 0)
    )
  ),
  ADD CONSTRAINT semantic_source_admission_checkpoint_provider_check CHECK (
    provider_pages_seen >= 0
    AND (provider_last_page_item_count IS NULL OR provider_last_page_item_count >= 0)
    AND provider_cursor_state IN ('not_applicable', 'available', 'exhausted', 'blocked')
    AND (
      provider_cursor_state <> 'not_applicable'
      OR (
        provider_pages_seen = 0
        AND NOT provider_has_more
        AND provider_last_page_item_count IS NULL
      )
    )
  ),
  ADD CONSTRAINT semantic_source_admission_checkpoint_lease_check CHECK (
    lease_generation >= 0
    AND (
      (lease_owner IS NULL AND lease_expires_at IS NULL)
      OR (
        lease_owner IS NOT NULL
        AND char_length(lease_owner) BETWEEN 1 AND 200
        AND lease_expires_at IS NOT NULL
      )
    )
  ),
  ADD CONSTRAINT semantic_source_admission_checkpoint_retry_check CHECK (
    retry_count >= 0
    AND (
      (last_error_code IS NULL AND last_error_retryable IS NULL AND next_retry_at IS NULL)
      OR (
        last_error_code IS NOT NULL
        AND last_error_retryable IS NOT NULL
        AND (next_retry_at IS NULL OR last_error_retryable)
      )
    )
  ),
  ADD CONSTRAINT semantic_source_admission_checkpoint_current_check CHECK (
    coverage_state <> 'current' OR last_successful_discovery_at IS NOT NULL
  );

CREATE INDEX idx_semantic_source_admission_checkpoint_discovery
  ON public.semantic_source_admission_checkpoint (
    tenant_id,
    workspace_key,
    control_state,
    coverage_state,
    next_retry_at,
    updated_at
  );

CREATE INDEX idx_semantic_source_admission_checkpoint_policy
  ON public.semantic_source_admission_checkpoint (
    tenant_id,
    workspace_key,
    admission_policy_revision,
    admission_policy_hash
  );

CREATE FUNCTION public.semantic_source_admission_checkpoint_guard_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  gap_code TEXT;
  normalized_gap_codes TEXT[];
  source_account_tenant_id UUID;
  container_tenant_id UUID;
  container_account_id UUID;
BEGIN
  SELECT COALESCE(array_agg(DISTINCT value ORDER BY value), ARRAY[]::TEXT[])
    INTO normalized_gap_codes
    FROM unnest(NEW.gap_codes) AS gap(value);

  IF NEW.gap_codes IS DISTINCT FROM normalized_gap_codes THEN
    RAISE EXCEPTION 'Semantic source checkpoint gap codes must be unique and sorted'
      USING ERRCODE = '23514';
  END IF;

  FOREACH gap_code IN ARRAY NEW.gap_codes LOOP
    IF gap_code !~ '^[a-z0-9][a-z0-9._:-]{0,127}$' THEN
      RAISE EXCEPTION 'Semantic source checkpoint gap code is invalid'
        USING ERRCODE = '23514';
    END IF;
  END LOOP;

  IF NEW.last_error_code IS NOT NULL
     AND NEW.last_error_code !~ '^[A-Z0-9][A-Z0-9_]{0,127}$' THEN
    RAISE EXCEPTION 'Semantic source checkpoint error code is invalid'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.source_account_id IS NOT NULL THEN
    SELECT tenant_id
      INTO source_account_tenant_id
      FROM public.integration_account
     WHERE id = NEW.source_account_id;
    IF NOT FOUND OR source_account_tenant_id IS DISTINCT FROM NEW.tenant_id THEN
      RAISE EXCEPTION 'Semantic source checkpoint account is outside the tenant boundary'
        USING ERRCODE = '23503';
    END IF;
  END IF;

  IF NEW.external_container_id IS NOT NULL THEN
    SELECT tenant_id, source_account_id
      INTO container_tenant_id, container_account_id
      FROM public.external_container
     WHERE id = NEW.external_container_id;
    IF NOT FOUND
       OR container_tenant_id IS DISTINCT FROM NEW.tenant_id
       OR (
         NEW.source_account_id IS NOT NULL
         AND container_account_id IS DISTINCT FROM NEW.source_account_id
       ) THEN
      RAISE EXCEPTION 'Semantic source checkpoint container is outside the tenant/account boundary'
        USING ERRCODE = '23503';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF (
      NEW.tenant_id,
      NEW.workspace_key,
      NEW.owner_user_id,
      NEW.source_family,
      NEW.source_account_id,
      NEW.external_container_id
    ) IS DISTINCT FROM (
      OLD.tenant_id,
      OLD.workspace_key,
      OLD.owner_user_id,
      OLD.source_family,
      OLD.source_account_id,
      OLD.external_container_id
    ) THEN
      RAISE EXCEPTION 'Semantic source checkpoint partition identity is immutable'
        USING ERRCODE = '55000';
    END IF;

    IF NEW.lease_generation < OLD.lease_generation THEN
      RAISE EXCEPTION 'Semantic source checkpoint lease generation cannot decrease'
        USING ERRCODE = '55000';
    END IF;

    IF (
      NEW.admission_policy_revision IS DISTINCT FROM OLD.admission_policy_revision
      OR NEW.admission_policy_hash IS DISTINCT FROM OLD.admission_policy_hash
    ) AND NEW.policy_change_kind = 'none' THEN
      RAISE EXCEPTION 'Semantic source checkpoint policy change kind is required'
        USING ERRCODE = '55000';
    END IF;

    IF NEW.admission_policy_revision = OLD.admission_policy_revision
       AND NEW.admission_policy_hash = OLD.admission_policy_hash
       AND (
         NEW.discovered_count < OLD.discovered_count
         OR NEW.eligible_count < OLD.eligible_count
         OR NEW.terminal_count < OLD.terminal_count
         OR NEW.zero_unit_count < OLD.zero_unit_count
         OR NEW.partial_count < OLD.partial_count
         OR NEW.blocked_count < OLD.blocked_count
         OR NEW.failed_count < OLD.failed_count
       ) THEN
      RAISE EXCEPTION 'Semantic source checkpoint counters cannot decrease within a policy generation'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN NEW;
END
$$;

ALTER FUNCTION public.semantic_source_admission_checkpoint_guard_v1()
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.semantic_source_admission_checkpoint_guard_v1()
  FROM PUBLIC, anon, authenticated, sara_app;

CREATE TRIGGER semantic_source_admission_checkpoint_guard_v1
BEFORE INSERT OR UPDATE ON public.semantic_source_admission_checkpoint
FOR EACH ROW EXECUTE FUNCTION public.semantic_source_admission_checkpoint_guard_v1();
