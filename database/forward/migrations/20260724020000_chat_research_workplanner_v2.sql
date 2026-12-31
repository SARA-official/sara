-- Forward migration: resumable WorkPlanner v2 and Evidence Research persistence.
CREATE FUNCTION public.sara_safe_bounded_metadata_json(
  payload JSONB,
  max_bytes INTEGER,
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
  safe_policy_flag BOOLEAN;
BEGIN
  IF payload IS NULL THEN
    RETURN TRUE;
  END IF;
  IF max_bytes < 2 OR depth > 12 OR octet_length(payload::text) > max_bytes THEN
    RETURN FALSE;
  END IF;

  IF jsonb_typeof(payload) = 'object' THEN
    FOR entry IN SELECT key, value FROM jsonb_each(payload)
    LOOP
      safe_policy_flag :=
        entry.key IN (
          'raw_source_inspected',
          'raw_bodies_included',
          'raw_headers_included',
          'file_bytes_accessed'
        )
        AND jsonb_typeof(entry.value) = 'boolean';
      IF NOT safe_policy_flag AND entry.key ~* (
        '(^|_)(raw_(body|bodies|headers?|payload|request|response)|provider_payload|' ||
        'access_token|refresh_token|api_key|authorization|cookie|file_bytes)(_|$)'
      ) THEN
        RETURN FALSE;
      END IF;
      IF NOT public.sara_safe_bounded_metadata_json(entry.value, max_bytes, depth + 1) THEN
        RETURN FALSE;
      END IF;
    END LOOP;
  ELSIF jsonb_typeof(payload) = 'array' THEN
    FOR entry IN SELECT value FROM jsonb_array_elements(payload)
    LOOP
      IF NOT public.sara_safe_bounded_metadata_json(entry.value, max_bytes, depth + 1) THEN
        RETURN FALSE;
      END IF;
    END LOOP;
  END IF;
  RETURN TRUE;
END;
$$;

ALTER FUNCTION public.sara_safe_bounded_metadata_json(JSONB, INTEGER, INTEGER)
  OWNER TO sara_migration_admin;

ALTER TABLE public.workplanner_run
  ADD COLUMN ingress_environment TEXT,
  ADD COLUMN ingress_release_sha TEXT,
  ADD COLUMN last_worker_environment TEXT,
  ADD COLUMN last_worker_release_sha TEXT,
  ADD COLUMN operation_deadline_at TIMESTAMPTZ,
  ADD COLUMN last_checkpoint_at TIMESTAMPTZ;

ALTER TABLE public.workplanner_run
  ADD CONSTRAINT workplanner_run_ingress_environment_check
    CHECK (
      ingress_environment IS NULL
      OR ingress_environment IN ('production', 'dev')
    ),
  ADD CONSTRAINT workplanner_run_worker_environment_check
    CHECK (
      last_worker_environment IS NULL
      OR last_worker_environment IN ('production', 'dev')
    ),
  ADD CONSTRAINT workplanner_run_ingress_release_sha_check
    CHECK (
      ingress_release_sha IS NULL
      OR ingress_release_sha ~ '^[0-9a-f]{40}$'
    ),
  ADD CONSTRAINT workplanner_run_worker_release_sha_check
    CHECK (
      last_worker_release_sha IS NULL
      OR last_worker_release_sha ~ '^[0-9a-f]{40}$'
    );

ALTER TABLE public.workplanner_node
  ADD COLUMN parent_node_id UUID,
  ADD COLUMN expansion_key TEXT,
  ADD COLUMN execution_pool TEXT NOT NULL DEFAULT 'coordinator',
  ADD COLUMN checkpoint_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN progress_fingerprint TEXT,
  ADD COLUMN consecutive_no_progress_slices INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN dispatched_at TIMESTAMPTZ;

ALTER TABLE public.workplanner_node
  DROP CONSTRAINT workplanner_node_status_check;

ALTER TABLE public.workplanner_node
  ADD CONSTRAINT workplanner_node_status_check CHECK (
    status IN (
      'queued',
      'dispatched',
      'running',
      'retry_scheduled',
      'waiting_for_background',
      'waiting_for_user',
      'completed',
      'failed',
      'cancelled',
      'skipped'
    )
  ),
  ADD CONSTRAINT workplanner_node_execution_pool_check CHECK (
    execution_pool IN ('coordinator', 'database', 'preparation', 'model')
  ),
  ADD CONSTRAINT workplanner_node_checkpoint_object_check CHECK (
    jsonb_typeof(checkpoint_json) = 'object'
    AND public.sara_safe_bounded_metadata_json(checkpoint_json, 65536)
  ),
  ADD CONSTRAINT workplanner_node_progress_fingerprint_check CHECK (
    progress_fingerprint IS NULL
    OR (
      char_length(progress_fingerprint) BETWEEN 1 AND 256
      AND progress_fingerprint !~ '[[:cntrl:]]'
    )
  ),
  ADD CONSTRAINT workplanner_node_no_progress_slices_check CHECK (
    consecutive_no_progress_slices BETWEEN 0 AND 3
  ),
  ADD CONSTRAINT workplanner_node_expansion_shape_check CHECK (
    (parent_node_id IS NULL AND expansion_key IS NULL)
    OR (
      parent_node_id IS NOT NULL
      AND expansion_key IS NOT NULL
      AND char_length(expansion_key) BETWEEN 1 AND 256
      AND expansion_key ~ '^[a-zA-Z0-9._:/-]+$'
    )
  ),
  ADD CONSTRAINT workplanner_node_tenant_run_id_unique UNIQUE (tenant_id, run_id, id),
  ADD CONSTRAINT workplanner_node_parent_run_tenant_fkey
    FOREIGN KEY (tenant_id, run_id, parent_node_id)
    REFERENCES public.workplanner_node (tenant_id, run_id, id)
    ON DELETE CASCADE;

CREATE UNIQUE INDEX idx_workplanner_node_expansion_identity
  ON public.workplanner_node (tenant_id, run_id, parent_node_id, expansion_key)
  WHERE parent_node_id IS NOT NULL;

CREATE INDEX idx_workplanner_node_dispatch_pool
  ON public.workplanner_node (
    tenant_id,
    execution_pool,
    status,
    priority DESC,
    run_after,
    created_at
  )
  WHERE status IN ('queued', 'retry_scheduled', 'dispatched');

CREATE INDEX idx_workplanner_node_parent
  ON public.workplanner_node (tenant_id, run_id, parent_node_id, created_at)
  WHERE parent_node_id IS NOT NULL;

ALTER TABLE public.evidence_research_run
  ADD COLUMN tool_broker_run_id UUID,
  ADD COLUMN workplanner_run_id UUID,
  ADD COLUMN chat_turn_id UUID,
  ADD COLUMN coverage_goal TEXT,
  ADD COLUMN execution_strategy TEXT,
  ADD COLUMN coverage_status TEXT,
  ADD COLUMN interim_result_json JSONB,
  ADD COLUMN coverage_json JSONB,
  ADD COLUMN next_cursor_json JSONB;

ALTER TABLE public.evidence_research_run
  ADD CONSTRAINT evidence_research_run_tenant_id_unique UNIQUE (tenant_id, id),
  ADD CONSTRAINT evidence_research_run_coverage_goal_check CHECK (
    coverage_goal IS NULL OR coverage_goal IN ('targeted', 'sufficient', 'exhaustive')
  ),
  ADD CONSTRAINT evidence_research_run_execution_strategy_check CHECK (
    execution_strategy IS NULL OR execution_strategy IN ('legacy_inline', 'workplanner_v2')
  ),
  ADD CONSTRAINT evidence_research_run_coverage_status_check CHECK (
    coverage_status IS NULL
    OR coverage_status IN (
      'not_started',
      'in_progress',
      'sufficient',
      'complete',
      'partial',
      'blocked'
    )
  ),
  ADD CONSTRAINT evidence_research_run_interim_result_check CHECK (
    interim_result_json IS NULL
    OR (
      jsonb_typeof(interim_result_json) = 'object'
      AND public.sara_safe_bounded_metadata_json(interim_result_json, 262144)
    )
  ),
  ADD CONSTRAINT evidence_research_run_coverage_json_check CHECK (
    coverage_json IS NULL
    OR (
      jsonb_typeof(coverage_json) = 'object'
      AND public.sara_safe_bounded_metadata_json(coverage_json, 131072)
    )
  ),
  ADD CONSTRAINT evidence_research_run_next_cursor_check CHECK (
    next_cursor_json IS NULL
    OR (
      jsonb_typeof(next_cursor_json) = 'object'
      AND public.sara_safe_bounded_metadata_json(next_cursor_json, 65536)
    )
  ),
  ADD CONSTRAINT evidence_research_run_tool_broker_tenant_fkey
    FOREIGN KEY (tenant_id, tool_broker_run_id)
    REFERENCES public.tool_broker_run (tenant_id, id)
    ON DELETE SET NULL (tool_broker_run_id),
  ADD CONSTRAINT evidence_research_run_workplanner_tenant_fkey
    FOREIGN KEY (tenant_id, workplanner_run_id)
    REFERENCES public.workplanner_run (tenant_id, id)
    ON DELETE SET NULL (workplanner_run_id);

ALTER TABLE public.chat_turn
  ADD CONSTRAINT chat_turn_tenant_id_unique UNIQUE (tenant_id, id);

ALTER TABLE public.evidence_research_run
  ADD CONSTRAINT evidence_research_run_chat_turn_tenant_fkey
    FOREIGN KEY (tenant_id, chat_turn_id)
    REFERENCES public.chat_turn (tenant_id, id)
    ON DELETE SET NULL (chat_turn_id);

CREATE TABLE public.evidence_research_candidate (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  run_id UUID NOT NULL,
  candidate_key TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  partition_key TEXT,
  ordinal INTEGER,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp(),
  CONSTRAINT evidence_research_candidate_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT evidence_research_candidate_key_unique UNIQUE (tenant_id, run_id, candidate_key),
  CONSTRAINT evidence_research_candidate_run_tenant_fkey
    FOREIGN KEY (tenant_id, run_id)
    REFERENCES public.evidence_research_run (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT evidence_research_candidate_key_check CHECK (
    char_length(candidate_key) BETWEEN 1 AND 256
    AND candidate_key ~ '^[a-zA-Z0-9._:/-]+$'
  ),
  CONSTRAINT evidence_research_candidate_source_kind_check CHECK (
    source_kind IN ('email_message', 'attachment', 'asset', 'document', 'document_segment')
  ),
  CONSTRAINT evidence_research_candidate_source_ref_check CHECK (
    char_length(source_ref) BETWEEN 1 AND 1024
    AND source_ref !~ '[[:cntrl:]]'
  ),
  CONSTRAINT evidence_research_candidate_partition_key_check CHECK (
    partition_key IS NULL
    OR (
      char_length(partition_key) BETWEEN 1 AND 256
      AND partition_key !~ '[[:cntrl:]]'
    )
  ),
  CONSTRAINT evidence_research_candidate_ordinal_check CHECK (
    ordinal IS NULL OR ordinal >= 0
  ),
  CONSTRAINT evidence_research_candidate_metadata_check CHECK (
    jsonb_typeof(metadata_json) = 'object'
    AND public.sara_safe_bounded_metadata_json(metadata_json, 32768)
  )
);

CREATE TABLE public.evidence_research_finding (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  run_id UUID NOT NULL,
  candidate_id UUID,
  finding_key TEXT NOT NULL,
  finding_kind TEXT NOT NULL,
  claim_status TEXT,
  summary_text TEXT,
  source_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp(),
  CONSTRAINT evidence_research_finding_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT evidence_research_finding_key_unique UNIQUE (tenant_id, run_id, finding_key),
  CONSTRAINT evidence_research_finding_run_tenant_fkey
    FOREIGN KEY (tenant_id, run_id)
    REFERENCES public.evidence_research_run (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT evidence_research_finding_candidate_tenant_fkey
    FOREIGN KEY (tenant_id, candidate_id)
    REFERENCES public.evidence_research_candidate (tenant_id, id)
    ON DELETE SET NULL (candidate_id),
  CONSTRAINT evidence_research_finding_key_check CHECK (
    char_length(finding_key) BETWEEN 1 AND 256
    AND finding_key ~ '^[a-zA-Z0-9._:/-]+$'
  ),
  CONSTRAINT evidence_research_finding_kind_check CHECK (
    finding_kind IN ('fact', 'claim', 'limitation', 'contradiction', 'coverage')
  ),
  CONSTRAINT evidence_research_finding_claim_status_check CHECK (
    claim_status IS NULL
    OR claim_status IN ('supported', 'partially_supported', 'unknown', 'contradicted')
  ),
  CONSTRAINT evidence_research_finding_summary_check CHECK (
    summary_text IS NULL
    OR (
      char_length(summary_text) BETWEEN 1 AND 4000
      AND summary_text !~ '[[:cntrl:]]'
    )
  ),
  CONSTRAINT evidence_research_finding_source_refs_check CHECK (
    jsonb_typeof(source_refs_json) = 'array'
    AND jsonb_array_length(source_refs_json) <= 256
    AND public.sara_safe_bounded_metadata_json(source_refs_json, 65536)
  ),
  CONSTRAINT evidence_research_finding_metadata_check CHECK (
    jsonb_typeof(metadata_json) = 'object'
    AND public.sara_safe_bounded_metadata_json(metadata_json, 32768)
  )
);

ALTER TABLE public.evidence_research_candidate
  OWNER TO sara_migration_admin;
ALTER TABLE public.evidence_research_finding
  OWNER TO sara_migration_admin;

CREATE INDEX idx_evidence_research_run_workplanner
  ON public.evidence_research_run (tenant_id, workplanner_run_id, created_at DESC)
  WHERE workplanner_run_id IS NOT NULL;

CREATE INDEX idx_evidence_research_run_chat_turn
  ON public.evidence_research_run (tenant_id, chat_turn_id, created_at DESC)
  WHERE chat_turn_id IS NOT NULL;

CREATE INDEX idx_evidence_research_candidate_run_source
  ON public.evidence_research_candidate (
    tenant_id,
    run_id,
    source_kind,
    partition_key,
    ordinal,
    created_at
  );

CREATE INDEX idx_evidence_research_finding_run_kind
  ON public.evidence_research_finding (
    tenant_id,
    run_id,
    finding_kind,
    created_at
  );

CREATE INDEX idx_evidence_research_finding_candidate
  ON public.evidence_research_finding (tenant_id, candidate_id, created_at)
  WHERE candidate_id IS NOT NULL;

ALTER TABLE public.evidence_research_candidate
  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_research_candidate
  FORCE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_research_finding
  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_research_finding
  FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.evidence_research_candidate
FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.evidence_research_finding
FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE
ON TABLE public.evidence_research_candidate
TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE
ON TABLE public.evidence_research_finding
TO sara_app;

CREATE POLICY sara_app_tenant_isolation
ON public.evidence_research_candidate
FOR ALL
TO sara_app
USING (public.app_can_access_tenant(tenant_id))
WITH CHECK (public.app_can_access_tenant(tenant_id));

CREATE POLICY sara_app_tenant_isolation
ON public.evidence_research_finding
FOR ALL
TO sara_app
USING (public.app_can_access_tenant(tenant_id))
WITH CHECK (public.app_can_access_tenant(tenant_id));
