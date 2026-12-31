-- Reissued after the immutable Database v2 adoption root; the pre-cut file is audit-only.
-- Semantic Memory F1 object Wiki revision schema contract.
-- This migration creates inactive append-only storage only. It activates no Wiki service,
-- capability, route, UI, runtime writer, or runtime reader.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE FUNCTION public.sara_wiki_operational_metadata_v1(
  payload JSONB,
  depth INTEGER DEFAULT 0
)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog, public
AS $$
DECLARE
  entry RECORD;
BEGIN
  IF payload IS NULL
     OR jsonb_typeof(payload) <> 'object'
     OR depth > 8
     OR octet_length(payload::text) > 16384 THEN
    RETURN FALSE;
  END IF;

  FOR entry IN SELECT key, value FROM jsonb_each(payload)
  LOOP
    IF entry.key !~ '^[a-z][a-z0-9_]{0,63}$'
       OR entry.key ~* (
         '(^|_)(message|content|text|description|detail|stack|payload|query|prompt|' ||
         'request|response|body|headers?|token|secret|credential)(_|$)'
       ) THEN
      RETURN FALSE;
    END IF;

    IF jsonb_typeof(entry.value) = 'object' THEN
      IF NOT public.sara_wiki_operational_metadata_v1(entry.value, depth + 1) THEN
        RETURN FALSE;
      END IF;
    ELSIF jsonb_typeof(entry.value) = 'array' THEN
      IF EXISTS (
        SELECT 1
        FROM jsonb_array_elements(entry.value) AS element(value)
        WHERE jsonb_typeof(element.value) NOT IN ('boolean', 'number', 'null')
          AND (
            jsonb_typeof(element.value) <> 'string'
            OR element.value #>> '{}' !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$'
          )
      ) THEN
        RETURN FALSE;
      END IF;
    ELSIF jsonb_typeof(entry.value) = 'string'
      AND entry.value #>> '{}' !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$' THEN
      RETURN FALSE;
    END IF;
  END LOOP;

  RETURN TRUE;
END
$$;

ALTER FUNCTION public.sara_wiki_operational_metadata_v1(JSONB, INTEGER)
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.sara_wiki_operational_metadata_v1(JSONB, INTEGER)
  FROM PUBLIC, anon, authenticated, sara_app;

CREATE TABLE public.object_wiki_revision (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL
    REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::UUID,
  object_ref_id UUID NOT NULL,
  source_object_ref_id UUID NOT NULL,
  object_type TEXT NOT NULL,
  object_id UUID NOT NULL,
  client_revision_id TEXT NOT NULL,
  base_projection_id UUID NOT NULL,
  base_head_version TEXT NOT NULL,
  base_unit_set_hash TEXT NOT NULL,
  editor_user_id UUID NOT NULL,
  operation_kind TEXT NOT NULL,
  content_sensitivity TEXT NOT NULL,
  item_key TEXT NOT NULL,
  atomic_unit_id UUID,
  domain_binding_json JSONB,
  edit_mode TEXT NOT NULL,
  submitted_content_json JSONB,
  submitted_markdown TEXT,
  submitted_ciphertext BYTEA,
  submitted_nonce BYTEA,
  submitted_tag BYTEA,
  submitted_key_version TEXT,
  semantic_diff_json JSONB,
  semantic_diff_ciphertext BYTEA,
  semantic_diff_nonce BYTEA,
  semantic_diff_tag BYTEA,
  semantic_diff_key_version TEXT,
  operation_id UUID,
  status TEXT NOT NULL,
  result_json JSONB,
  result_ciphertext BYTEA,
  result_nonce BYTEA,
  result_tag BYTEA,
  result_key_version TEXT,
  error_json JSONB NOT NULL DEFAULT '{}'::JSONB,
  source_hash TEXT NOT NULL,
  reverts_revision_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp(),
  applied_at TIMESTAMPTZ,

  CONSTRAINT object_wiki_revision_tenant_workspace_id_unique
    UNIQUE (tenant_id, workspace_key, id),
  CONSTRAINT object_wiki_revision_client_revision_unique
    UNIQUE (tenant_id, client_revision_id),
  CONSTRAINT object_wiki_revision_source_object_unique
    UNIQUE (tenant_id, workspace_key, source_object_ref_id),

  CONSTRAINT object_wiki_revision_target_object_fkey
    FOREIGN KEY (tenant_id, object_ref_id)
    REFERENCES public.object_ref(tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT object_wiki_revision_source_object_fkey
    FOREIGN KEY (tenant_id, source_object_ref_id)
    REFERENCES public.object_ref(tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT object_wiki_revision_base_projection_fkey
    FOREIGN KEY (tenant_id, workspace_key, base_projection_id)
    REFERENCES public.object_projection(tenant_id, workspace_key, id)
    ON DELETE RESTRICT,
  CONSTRAINT object_wiki_revision_atomic_unit_fkey
    FOREIGN KEY (tenant_id, workspace_key, atomic_unit_id)
    REFERENCES public.atomic_unit(tenant_id, workspace_key, id)
    ON DELETE RESTRICT,
  CONSTRAINT object_wiki_revision_editor_tenant_fkey
    FOREIGN KEY (editor_user_id, tenant_id)
    REFERENCES public.user_roles(user_id, tenant_id)
    ON DELETE RESTRICT,
  CONSTRAINT object_wiki_revision_reverts_fkey
    FOREIGN KEY (tenant_id, workspace_key, reverts_revision_id)
    REFERENCES public.object_wiki_revision(tenant_id, workspace_key, id)
    ON DELETE RESTRICT,

  CONSTRAINT object_wiki_revision_workspace_check CHECK (
    workspace_key = '00000000-0000-0000-0000-000000000000'::UUID
  ),
  CONSTRAINT object_wiki_revision_identity_bounds_check CHECK (
    char_length(object_type) BETWEEN 1 AND 160
    AND char_length(client_revision_id) BETWEEN 1 AND 128
    AND client_revision_id ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$'
    AND char_length(base_head_version) BETWEEN 1 AND 200
    AND base_head_version ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$'
    AND base_unit_set_hash ~ '^[a-f0-9]{64}$'
    AND char_length(item_key) BETWEEN 1 AND 512
    AND source_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT object_wiki_revision_operation_kind_check CHECK (
    operation_kind IN ('semantic_item', 'canonical_domain_binding')
  ),
  CONSTRAINT object_wiki_revision_operation_shape_check CHECK (
    (
      operation_kind = 'semantic_item'
      AND domain_binding_json IS NULL
    )
    OR (
      operation_kind = 'canonical_domain_binding'
      AND atomic_unit_id IS NULL
      AND domain_binding_json IS NOT NULL
      AND jsonb_typeof(domain_binding_json) = 'object'
      AND octet_length(domain_binding_json::text) <= 262144
    )
  ),
  CONSTRAINT object_wiki_revision_content_sensitivity_check CHECK (
    content_sensitivity IN ('public', 'internal', 'confidential', 'sensitive', 'restricted')
  ),
  CONSTRAINT object_wiki_revision_edit_mode_check CHECK (
    edit_mode IN ('structured', 'narrative', 'revert')
  ),
  CONSTRAINT object_wiki_revision_revert_shape_check CHECK (
    (edit_mode = 'revert' AND reverts_revision_id IS NOT NULL)
    OR (edit_mode <> 'revert' AND reverts_revision_id IS NULL)
  ),
  CONSTRAINT object_wiki_revision_status_check CHECK (
    status IN ('interpreting', 'applying', 'applied', 'rejected', 'conflicted', 'failed')
  ),
  CONSTRAINT object_wiki_revision_applied_at_check CHECK (
    (status = 'applied' AND applied_at IS NOT NULL)
    OR (status <> 'applied' AND applied_at IS NULL)
  ),
  CONSTRAINT object_wiki_revision_submitted_bounds_check CHECK (
    (
      submitted_content_json IS NULL
      OR octet_length(submitted_content_json::text) <= 262144
    )
    AND (
      submitted_markdown IS NULL
      OR octet_length(convert_to(submitted_markdown, 'UTF8')) <= 262144
    )
    AND (
      submitted_ciphertext IS NULL
      OR octet_length(submitted_ciphertext) <= 262144
    )
    AND (submitted_nonce IS NULL OR octet_length(submitted_nonce) = 12)
    AND (submitted_tag IS NULL OR octet_length(submitted_tag) = 16)
    AND (
      submitted_key_version IS NULL
      OR (
        char_length(submitted_key_version) BETWEEN 1 AND 64
        AND submitted_key_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'
      )
    )
  ),
  CONSTRAINT object_wiki_revision_submitted_shape_check CHECK (
    (
      content_sensitivity IN ('public', 'internal', 'confidential')
      AND (submitted_content_json IS NOT NULL OR submitted_markdown IS NOT NULL)
      AND submitted_ciphertext IS NULL
      AND submitted_nonce IS NULL
      AND submitted_tag IS NULL
      AND submitted_key_version IS NULL
    )
    OR (
      content_sensitivity IN ('sensitive', 'restricted')
      AND submitted_content_json IS NULL
      AND submitted_markdown IS NULL
      AND submitted_ciphertext IS NOT NULL
      AND submitted_nonce IS NOT NULL
      AND submitted_tag IS NOT NULL
      AND submitted_key_version IS NOT NULL
    )
  ),
  CONSTRAINT object_wiki_revision_semantic_diff_bounds_check CHECK (
    (
      semantic_diff_json IS NULL
      OR octet_length(semantic_diff_json::text) <= 262144
    )
    AND (
      semantic_diff_ciphertext IS NULL
      OR octet_length(semantic_diff_ciphertext) <= 262144
    )
    AND (semantic_diff_nonce IS NULL OR octet_length(semantic_diff_nonce) = 12)
    AND (semantic_diff_tag IS NULL OR octet_length(semantic_diff_tag) = 16)
    AND (
      semantic_diff_key_version IS NULL
      OR (
        char_length(semantic_diff_key_version) BETWEEN 1 AND 64
        AND semantic_diff_key_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'
      )
    )
  ),
  CONSTRAINT object_wiki_revision_semantic_diff_shape_check CHECK (
    (
      semantic_diff_json IS NULL
      AND semantic_diff_ciphertext IS NULL
      AND semantic_diff_nonce IS NULL
      AND semantic_diff_tag IS NULL
      AND semantic_diff_key_version IS NULL
    )
    OR (
      content_sensitivity IN ('public', 'internal', 'confidential')
      AND semantic_diff_json IS NOT NULL
      AND semantic_diff_ciphertext IS NULL
      AND semantic_diff_nonce IS NULL
      AND semantic_diff_tag IS NULL
      AND semantic_diff_key_version IS NULL
    )
    OR (
      content_sensitivity IN ('sensitive', 'restricted')
      AND semantic_diff_json IS NULL
      AND semantic_diff_ciphertext IS NOT NULL
      AND semantic_diff_nonce IS NOT NULL
      AND semantic_diff_tag IS NOT NULL
      AND semantic_diff_key_version IS NOT NULL
    )
  ),
  CONSTRAINT object_wiki_revision_result_bounds_check CHECK (
    (result_json IS NULL OR octet_length(result_json::text) <= 262144)
    AND (result_ciphertext IS NULL OR octet_length(result_ciphertext) <= 262144)
    AND (result_nonce IS NULL OR octet_length(result_nonce) = 12)
    AND (result_tag IS NULL OR octet_length(result_tag) = 16)
    AND (
      result_key_version IS NULL
      OR (
        char_length(result_key_version) BETWEEN 1 AND 64
        AND result_key_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'
      )
    )
  ),
  CONSTRAINT object_wiki_revision_result_shape_check CHECK (
    (
      result_json IS NULL
      AND result_ciphertext IS NULL
      AND result_nonce IS NULL
      AND result_tag IS NULL
      AND result_key_version IS NULL
    )
    OR (
      content_sensitivity IN ('public', 'internal', 'confidential')
      AND result_json IS NOT NULL
      AND result_ciphertext IS NULL
      AND result_nonce IS NULL
      AND result_tag IS NULL
      AND result_key_version IS NULL
    )
    OR (
      content_sensitivity IN ('sensitive', 'restricted')
      AND result_json IS NULL
      AND result_ciphertext IS NOT NULL
      AND result_nonce IS NOT NULL
      AND result_tag IS NOT NULL
      AND result_key_version IS NOT NULL
    )
  ),
  CONSTRAINT object_wiki_revision_error_json_check CHECK (
    public.sara_wiki_operational_metadata_v1(error_json)
  )
);

ALTER TABLE public.object_wiki_revision OWNER TO sara_migration_admin;

CREATE INDEX idx_object_wiki_revision_object_history
  ON public.object_wiki_revision (
    tenant_id,
    workspace_key,
    object_ref_id,
    item_key,
    created_at DESC,
    id DESC
  );

CREATE INDEX idx_object_wiki_revision_status
  ON public.object_wiki_revision (
    tenant_id,
    workspace_key,
    status,
    created_at,
    id
  );

CREATE INDEX idx_object_wiki_revision_operation
  ON public.object_wiki_revision (tenant_id, workspace_key, operation_id)
  WHERE operation_id IS NOT NULL;

CREATE INDEX idx_object_wiki_revision_base_projection
  ON public.object_wiki_revision (tenant_id, workspace_key, base_projection_id);

ALTER TABLE public.object_wiki_revision ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.object_wiki_revision FORCE ROW LEVEL SECURITY;

CREATE POLICY sara_app_tenant_isolation
  ON public.object_wiki_revision
  TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

REVOKE ALL ON TABLE public.object_wiki_revision
  FROM PUBLIC, anon, authenticated, sara_app;

-- The trigger enforces structural target/revision registration and immutable source meaning.
-- It does not implement the future Wiki service's status-transition graph.
CREATE FUNCTION public.object_wiki_revision_guard_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  target_ref RECORD;
  source_ref RECORD;
  base_projection RECORD;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - ARRAY[
      'operation_id',
      'status',
      'semantic_diff_json',
      'semantic_diff_ciphertext',
      'semantic_diff_nonce',
      'semantic_diff_tag',
      'semantic_diff_key_version',
      'result_json',
      'result_ciphertext',
      'result_nonce',
      'result_tag',
      'result_key_version',
      'error_json',
      'applied_at'
    ]) IS DISTINCT FROM (
      to_jsonb(OLD) - ARRAY[
        'operation_id',
        'status',
        'semantic_diff_json',
        'semantic_diff_ciphertext',
        'semantic_diff_nonce',
        'semantic_diff_tag',
        'semantic_diff_key_version',
        'result_json',
        'result_ciphertext',
        'result_nonce',
        'result_tag',
        'result_key_version',
        'error_json',
        'applied_at'
      ]
    ) THEN
      RAISE EXCEPTION 'Wiki revision submitted meaning is immutable'
        USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;

  SELECT ref.object_type, ref.object_id
  INTO target_ref
  FROM public.object_ref AS ref
  WHERE ref.tenant_id = NEW.tenant_id
    AND ref.id = NEW.object_ref_id;

  IF NOT FOUND
     OR target_ref.object_type IS DISTINCT FROM NEW.object_type
     OR target_ref.object_id IS DISTINCT FROM NEW.object_id THEN
    RAISE EXCEPTION 'Wiki revision target reference does not match its structural identity'
      USING ERRCODE = '23514';
  END IF;

  SELECT ref.object_type, ref.object_id, ref.source_hash
  INTO source_ref
  FROM public.object_ref AS ref
  WHERE ref.tenant_id = NEW.tenant_id
    AND ref.id = NEW.source_object_ref_id;

  IF NOT FOUND
     OR source_ref.object_type IS DISTINCT FROM 'object_wiki_revision'
     OR source_ref.object_id IS DISTINCT FROM NEW.id
     OR source_ref.source_hash IS DISTINCT FROM NEW.source_hash THEN
    RAISE EXCEPTION 'Wiki revision source reference is not registered correctly'
      USING ERRCODE = '23514';
  END IF;

  SELECT
    projection.object_ref_id,
    encode(projection.unit_set_hash, 'hex') AS unit_set_hash,
    projection_head.head_version::TEXT AS head_version
  INTO base_projection
  FROM public.object_projection AS projection
  JOIN public.object_projection_head AS projection_head
    ON projection_head.tenant_id = projection.tenant_id
   AND projection_head.workspace_key = projection.workspace_key
   AND projection_head.object_ref_id = projection.object_ref_id
   AND projection_head.projection_type = projection.projection_type
   AND projection_head.language = projection.language
   AND projection_head.current_projection_id = projection.id
   AND projection_head.exposure_state = 'current'
  WHERE projection.tenant_id = NEW.tenant_id
    AND projection.workspace_key = NEW.workspace_key
    AND projection.id = NEW.base_projection_id;

  IF NOT FOUND
     OR base_projection.object_ref_id IS DISTINCT FROM NEW.object_ref_id
     OR base_projection.unit_set_hash IS DISTINCT FROM NEW.base_unit_set_hash
     OR base_projection.head_version IS DISTINCT FROM NEW.base_head_version THEN
    RAISE EXCEPTION 'Wiki revision base projection fence does not match its target'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END
$$;

ALTER FUNCTION public.object_wiki_revision_guard_v1()
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.object_wiki_revision_guard_v1()
  FROM PUBLIC, anon, authenticated, sara_app;

CREATE TRIGGER object_wiki_revision_guard_v1
BEFORE INSERT OR UPDATE ON public.object_wiki_revision
FOR EACH ROW EXECUTE FUNCTION public.object_wiki_revision_guard_v1();
