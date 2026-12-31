-- Semantic Memory F2 source-admission rule contract.
-- This migration creates inactive policy storage only. It activates no source adapter,
-- discovery loop, backfill, capability, workload, route, UI selector, or consumer.
-- Rollback is feature-off: this append-only store remains inert until a separately gated
-- release. Physical removal, if ever approved, belongs to a later guarded cleanup migration.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.semantic_source_admission_rule (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL
    REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL
    DEFAULT '00000000-0000-0000-0000-000000000000'::UUID,
  scope_kind TEXT NOT NULL,
  owner_user_id UUID,
  rule_key TEXT NOT NULL,
  revision INTEGER NOT NULL,
  is_current BOOLEAN NOT NULL,
  enabled BOOLEAN NOT NULL,
  source_family TEXT NOT NULL,
  source_object_ref_id UUID,
  source_account_id UUID,
  external_container_id UUID,
  party_role TEXT NOT NULL,
  party_match_type TEXT,
  party_match_value_norm TEXT,
  direction TEXT NOT NULL,
  admission_action TEXT NOT NULL,
  processing_policy TEXT NOT NULL,
  history_start_at TIMESTAMPTZ,
  history_end_at TIMESTAMPTZ,
  include_thread_context BOOLEAN,
  include_attachments BOOLEAN,
  attachment_mime_allowlist TEXT[],
  max_attachment_bytes BIGINT,
  priority INTEGER NOT NULL DEFAULT 0,
  selector_hash TEXT NOT NULL,
  supersedes_rule_id UUID,
  operation_id UUID NOT NULL,
  created_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp(),
  retired_at TIMESTAMPTZ,

  CONSTRAINT semantic_source_admission_rule_tenant_workspace_id_unique
    UNIQUE (tenant_id, workspace_key, id),
  CONSTRAINT semantic_source_admission_rule_operation_unique
    UNIQUE (tenant_id, operation_id),

  CONSTRAINT semantic_source_admission_rule_source_object_fkey
    FOREIGN KEY (tenant_id, source_object_ref_id)
    REFERENCES public.object_ref(tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT semantic_source_admission_rule_creator_tenant_fkey
    FOREIGN KEY (created_by, tenant_id)
    REFERENCES public.user_roles(user_id, tenant_id)
    ON DELETE RESTRICT,
  CONSTRAINT semantic_source_admission_rule_supersedes_fkey
    FOREIGN KEY (tenant_id, workspace_key, supersedes_rule_id)
    REFERENCES public.semantic_source_admission_rule(tenant_id, workspace_key, id)
    ON DELETE RESTRICT,

  CONSTRAINT semantic_source_admission_rule_scope_check CHECK (
    scope_kind = 'tenant'
    AND workspace_key = '00000000-0000-0000-0000-000000000000'::UUID
    AND owner_user_id IS NULL
  ),
  CONSTRAINT semantic_source_admission_rule_identity_check CHECK (
    rule_key ~ '^rule[.]sha256:[a-f0-9]{64}$'
    AND revision > 0
    AND selector_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT semantic_source_admission_rule_current_check CHECK (
    (is_current AND retired_at IS NULL)
    OR (NOT is_current AND retired_at IS NOT NULL)
  ),
  CONSTRAINT semantic_source_admission_rule_family_check CHECK (
    source_family IN ('chat', 'email_message', 'email_thread', 'email_attachment')
  ),
  CONSTRAINT semantic_source_admission_rule_party_role_check CHECK (
    party_role IN ('any', 'sender', 'recipient', 'counterparty')
  ),
  CONSTRAINT semantic_source_admission_rule_party_match_type_check CHECK (
    party_match_type IS NULL OR party_match_type IN ('exact_email', 'domain')
  ),
  CONSTRAINT semantic_source_admission_rule_party_shape_check CHECK (
    (
      party_role = 'any'
      AND party_match_type IS NULL
      AND party_match_value_norm IS NULL
    )
    OR (
      party_role <> 'any'
      AND party_match_type IS NOT NULL
      AND party_match_value_norm IS NOT NULL
      AND party_match_value_norm = lower(btrim(party_match_value_norm))
      AND char_length(party_match_value_norm) BETWEEN 1 AND 320
      AND (
        (party_match_type = 'exact_email' AND party_match_value_norm LIKE '%@%')
        OR (party_match_type = 'domain' AND party_match_value_norm NOT LIKE '%@%')
      )
    )
  ),
  CONSTRAINT semantic_source_admission_rule_exact_source_shape_check CHECK (
    source_object_ref_id IS NULL
    OR (
      source_account_id IS NOT NULL
      AND external_container_id IS NOT NULL
      AND party_role <> 'any'
      AND party_match_type = 'exact_email'
      AND party_match_value_norm IS NOT NULL
    )
  ),
  CONSTRAINT semantic_source_admission_rule_direction_check CHECK (
    direction IN ('any', 'inbound', 'outbound')
  ),
  CONSTRAINT semantic_source_admission_rule_action_check CHECK (
    admission_action IN ('include', 'exclude')
  ),
  CONSTRAINT semantic_source_admission_rule_processing_policy_check CHECK (
    processing_policy IN ('inherit', 'deterministic_only', 'local_only', 'remote_allowed')
  ),
  CONSTRAINT semantic_source_admission_rule_history_check CHECK (
    history_start_at IS NULL
    OR history_end_at IS NULL
    OR history_start_at <= history_end_at
  ),
  CONSTRAINT semantic_source_admission_rule_attachment_policy_check CHECK (
    (max_attachment_bytes IS NULL OR max_attachment_bytes > 0)
    AND (
      attachment_mime_allowlist IS NULL
      OR cardinality(attachment_mime_allowlist) BETWEEN 1 AND 100
    )
  ),
  CONSTRAINT semantic_source_admission_rule_priority_check CHECK (
    priority BETWEEN -100000 AND 100000
  ),
  CONSTRAINT semantic_source_admission_rule_revision_link_check CHECK (
    (revision = 1 AND supersedes_rule_id IS NULL)
    OR (revision > 1 AND supersedes_rule_id IS NOT NULL)
  )
);

ALTER TABLE public.semantic_source_admission_rule
  OWNER TO sara_migration_admin;

CREATE UNIQUE INDEX semantic_source_admission_rule_revision_unique
  ON public.semantic_source_admission_rule (
    tenant_id,
    workspace_key,
    owner_user_id,
    rule_key,
    revision
  ) NULLS NOT DISTINCT;

CREATE UNIQUE INDEX semantic_source_admission_rule_current_unique
  ON public.semantic_source_admission_rule (
    tenant_id,
    workspace_key,
    owner_user_id,
    rule_key
  ) NULLS NOT DISTINCT
  WHERE is_current;

CREATE INDEX idx_semantic_source_admission_rule_effective
  ON public.semantic_source_admission_rule (
    tenant_id,
    workspace_key,
    source_family,
    priority DESC,
    revision DESC
  )
  WHERE is_current AND enabled;

CREATE INDEX idx_semantic_source_admission_rule_source_object
  ON public.semantic_source_admission_rule (tenant_id, source_object_ref_id)
  WHERE source_object_ref_id IS NOT NULL AND is_current;

CREATE INDEX idx_semantic_source_admission_rule_account_container
  ON public.semantic_source_admission_rule (
    tenant_id,
    source_account_id,
    external_container_id
  )
  WHERE is_current;

CREATE FUNCTION public.semantic_source_admission_rule_guard_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  predecessor RECORD;
  source_account_tenant_id UUID;
  container_tenant_id UUID;
  container_account_id UUID;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Semantic source admission revisions cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - ARRAY['is_current', 'retired_at']) IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['is_current', 'retired_at']) THEN
      RAISE EXCEPTION 'Semantic source admission revision payload is immutable'
        USING ERRCODE = '55000';
    END IF;
    IF NOT OLD.is_current
       OR NEW.is_current
       OR OLD.retired_at IS NOT NULL
       OR NEW.retired_at IS NULL THEN
      RAISE EXCEPTION 'Semantic source admission lifecycle transition is invalid'
        USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;

  IF NOT NEW.is_current OR NEW.retired_at IS NOT NULL THEN
    RAISE EXCEPTION 'A new semantic source admission revision must be current'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.source_account_id IS NOT NULL THEN
    SELECT tenant_id
      INTO source_account_tenant_id
      FROM public.integration_account
     WHERE id = NEW.source_account_id;
    IF NOT FOUND OR source_account_tenant_id IS DISTINCT FROM NEW.tenant_id THEN
      RAISE EXCEPTION 'Semantic source admission account is outside the tenant boundary'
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
      RAISE EXCEPTION 'Semantic source admission container is outside the tenant/account boundary'
        USING ERRCODE = '23503';
    END IF;
  END IF;

  IF NEW.revision > 1 THEN
    SELECT rule_key, revision, is_current, retired_at
      INTO predecessor
      FROM public.semantic_source_admission_rule
     WHERE tenant_id = NEW.tenant_id
       AND workspace_key = NEW.workspace_key
       AND id = NEW.supersedes_rule_id;
    IF NOT FOUND
       OR predecessor.rule_key IS DISTINCT FROM NEW.rule_key
       OR predecessor.revision IS DISTINCT FROM NEW.revision - 1
       OR predecessor.is_current
       OR predecessor.retired_at IS NULL THEN
      RAISE EXCEPTION 'Semantic source admission predecessor is invalid'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END
$$;

ALTER FUNCTION public.semantic_source_admission_rule_guard_v1()
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.semantic_source_admission_rule_guard_v1()
  FROM PUBLIC, anon, authenticated, sara_app;

CREATE TRIGGER semantic_source_admission_rule_guard_v1
BEFORE INSERT OR UPDATE OR DELETE ON public.semantic_source_admission_rule
FOR EACH ROW EXECUTE FUNCTION public.semantic_source_admission_rule_guard_v1();

ALTER TABLE public.semantic_source_admission_rule ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.semantic_source_admission_rule FORCE ROW LEVEL SECURITY;

CREATE POLICY sara_app_tenant_isolation
  ON public.semantic_source_admission_rule
  TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

REVOKE ALL ON TABLE public.semantic_source_admission_rule
  FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT, INSERT, UPDATE
  ON TABLE public.semantic_source_admission_rule
  TO sara_app;
