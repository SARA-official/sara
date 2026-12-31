-- AG rev0005 / AR13-DELEGATE / P17: immutable accountable employee-delegation contract.
-- Version assigned by the Dev Master: V20260930010000.
-- This is one new relation plus indexes and tenant policies. Existing tables, indexes, functions,
-- roles and the Schema V1 baseline are not altered. sara_app can read/insert tenant rows only;
-- UPDATE and DELETE are intentionally absent so the accountability contract is append-only.
-- Rollback: do not DROP this relation after application. Keep it inert if the feature is retired;
-- any later destructive removal requires a separate owner decision and backup/restore proof.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

DO $employee_work_delegation_preflight$
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'employee work delegation migration requires sara_migration_admin, observed %', current_user
      USING ERRCODE = '42501';
  END IF;

  IF to_regclass('public.tenant') IS NULL
    OR to_regclass('public.agent') IS NULL
    OR to_regclass('public.hats') IS NULL
    OR to_regclass('public.agent_session') IS NULL
    OR to_regclass('public.agent_session_run') IS NULL
    OR to_regclass('public.agent_session_step') IS NULL
    OR to_regclass('public.action_log') IS NULL
    OR to_regprocedure('public.app_current_tenant_id()') IS NULL
  THEN
    RAISE EXCEPTION
      'employee work delegation migration requires the Schema V1 tenant and canonical runtime relations'
      USING ERRCODE = '42P01';
  END IF;

  IF to_regclass('public.agent_work_delegation') IS NOT NULL THEN
    RAISE EXCEPTION 'agent_work_delegation already exists' USING ERRCODE = '55000';
  END IF;

  -- These tenant-scoped target identities already exist in the immutable Schema V1 baseline.
  -- Verify the exact live keys; do not create indexes on or otherwise alter existing relations.
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_index AS i
       JOIN pg_catalog.pg_class AS idx ON idx.oid = i.indexrelid
       WHERE i.indrelid = 'public.agent'::regclass
         AND idx.relname = 'agent_tenant_id_id_uq'
         AND i.indisunique AND i.indisvalid AND i.indpred IS NULL
         AND pg_catalog.pg_get_indexdef(i.indexrelid) LIKE '% USING btree (tenant_id, id)'
     ) OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_index AS i
       JOIN pg_catalog.pg_class AS idx ON idx.oid = i.indexrelid
       WHERE i.indrelid = 'public.hats'::regclass
         AND idx.relname = 'uq_hats_tenant_id_id'
         AND i.indisunique AND i.indisvalid AND i.indpred IS NULL
         AND pg_catalog.pg_get_indexdef(i.indexrelid) LIKE '% USING btree (tenant_id, id)'
     ) OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_index AS i
       JOIN pg_catalog.pg_class AS idx ON idx.oid = i.indexrelid
       WHERE i.indrelid = 'public.agent_session'::regclass
         AND idx.relname = 'agent_session_tenant_id_id_uq'
         AND i.indisunique AND i.indisvalid AND i.indpred IS NULL
         AND pg_catalog.pg_get_indexdef(i.indexrelid) LIKE '% USING btree (tenant_id, id)'
     ) OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_index AS i
       JOIN pg_catalog.pg_class AS idx ON idx.oid = i.indexrelid
       WHERE i.indrelid = 'public.agent_session_run'::regclass
         AND idx.relname = 'agent_session_run_tenant_session_id_id_uq'
         AND i.indisunique AND i.indisvalid AND i.indpred IS NULL
         AND pg_catalog.pg_get_indexdef(i.indexrelid) LIKE '% USING btree (tenant_id, session_id, id)'
     ) OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_index AS i
       JOIN pg_catalog.pg_class AS idx ON idx.oid = i.indexrelid
       WHERE i.indrelid = 'public.agent_session_step'::regclass
         AND idx.relname = 'agent_session_step_tenant_run_id_id_uq'
         AND i.indisunique AND i.indisvalid AND i.indpred IS NULL
         AND pg_catalog.pg_get_indexdef(i.indexrelid) LIKE '% USING btree (tenant_id, run_id, id)'
     ) OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_index AS i
       JOIN pg_catalog.pg_class AS idx ON idx.oid = i.indexrelid
       WHERE i.indrelid = 'public.action_log'::regclass
         AND idx.relname = 'uq_action_log_tenant_id_id'
         AND i.indisunique AND i.indisvalid AND i.indpred IS NULL
         AND pg_catalog.pg_get_indexdef(i.indexrelid) LIKE '% USING btree (tenant_id, id)'
     )
  THEN
    RAISE EXCEPTION
      'employee work delegation migration requires the measured Schema V1 tenant-scoped runtime identities'
      USING ERRCODE = '55000';
  END IF;
END
$employee_work_delegation_preflight$;

CREATE TABLE public.agent_work_delegation (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  parent_work_type text NOT NULL CHECK (parent_work_type IN ('task', 'ai_chore')),
  parent_work_id uuid NOT NULL,
  delegated_work_type text NOT NULL CHECK (delegated_work_type IN ('task', 'ai_chore')),
  delegated_work_id uuid NOT NULL,
  requester_employee_id uuid NOT NULL,
  responsible_employee_id uuid NOT NULL,
  response_owner_employee_id uuid NOT NULL,
  reviewer_employee_id uuid,
  objective text NOT NULL CHECK (length(btrim(objective)) BETWEEN 1 AND 8000),
  definition_of_done_json jsonb NOT NULL
    CHECK (
      CASE WHEN jsonb_typeof(definition_of_done_json) = 'array'
        THEN jsonb_array_length(definition_of_done_json) BETWEEN 1 AND 32
        ELSE FALSE
      END
    ),
  expected_output_schema_json jsonb NOT NULL
    CHECK (
      jsonb_typeof(expected_output_schema_json) = 'object'
      AND pg_column_size(expected_output_schema_json) <= 65536
    ),
  context_refs_json jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (
      CASE WHEN jsonb_typeof(context_refs_json) = 'array'
        THEN jsonb_array_length(context_refs_json) <= 128
        ELSE FALSE
      END
    ),
  evidence_refs_json jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (
      CASE WHEN jsonb_typeof(evidence_refs_json) = 'array'
        THEN jsonb_array_length(evidence_refs_json) <= 128
        ELSE FALSE
      END
    ),
  mandate_scopes_json jsonb NOT NULL
    CHECK (
      CASE WHEN jsonb_typeof(mandate_scopes_json) = 'array'
        THEN jsonb_array_length(mandate_scopes_json) <= 128
        ELSE FALSE
      END
    ),
  allowed_tools_json jsonb NOT NULL
    CHECK (
      CASE WHEN jsonb_typeof(allowed_tools_json) = 'array'
        THEN jsonb_array_length(allowed_tools_json) <= 128
        ELSE FALSE
      END
    ),
  denied_tools_json jsonb NOT NULL
    CHECK (
      CASE WHEN jsonb_typeof(denied_tools_json) = 'array'
        THEN jsonb_array_length(denied_tools_json) <= 128
        ELSE FALSE
      END
    ),
  data_scopes_json jsonb NOT NULL
    CHECK (
      CASE WHEN jsonb_typeof(data_scopes_json) = 'array'
        THEN jsonb_array_length(data_scopes_json) <= 128
        ELSE FALSE
      END
    ),
  write_scopes_json jsonb NOT NULL
    CHECK (
      CASE WHEN jsonb_typeof(write_scopes_json) = 'array'
        THEN jsonb_array_length(write_scopes_json) <= 128
        ELSE FALSE
      END
    ),
  budget_json jsonb NOT NULL
    CHECK (
      CASE WHEN jsonb_typeof(budget_json) = 'object'
        THEN budget_json ?& ARRAY['inputTokens', 'outputTokens', 'toolCalls', 'costMicros']
          AND budget_json - 'inputTokens' - 'outputTokens' - 'toolCalls' - 'costMicros' = '{}'::jsonb
          AND budget_json ->> 'inputTokens' ~ '^(0|[1-9][0-9]*)$'
          AND budget_json ->> 'outputTokens' ~ '^(0|[1-9][0-9]*)$'
          AND budget_json ->> 'toolCalls' ~ '^(0|[1-9][0-9]*)$'
          AND budget_json ->> 'costMicros' ~ '^(0|[1-9][0-9]*)$'
          AND (budget_json ->> 'inputTokens')::numeric <= 9007199254740991
          AND (budget_json ->> 'outputTokens')::numeric <= 9007199254740991
          AND (budget_json ->> 'toolCalls')::numeric <= 9007199254740991
          AND (budget_json ->> 'costMicros')::numeric <= 9007199254740991
        ELSE FALSE
      END
    ),
  deadline_at timestamptz NOT NULL,
  root_delegation_id uuid NOT NULL,
  parent_delegation_id uuid,
  delegation_depth integer NOT NULL CHECK (delegation_depth >= 1),
  idempotency_key text NOT NULL CHECK (length(btrim(idempotency_key)) BETWEEN 1 AND 256),
  correlation_id text NOT NULL CHECK (length(btrim(correlation_id)) BETWEEN 1 AND 768),
  action_log_id uuid NOT NULL,
  origin_hat_id uuid NOT NULL,
  origin_session_id uuid NOT NULL,
  origin_run_id uuid NOT NULL,
  origin_step_id uuid NOT NULL,
  origin_tool_call_id text NOT NULL CHECK (length(btrim(origin_tool_call_id)) BETWEEN 1 AND 256),
  policy_evidence_json jsonb NOT NULL
    CHECK (
      jsonb_typeof(policy_evidence_json) = 'object'
      AND pg_column_size(policy_evidence_json) <= 65536
    ),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  CONSTRAINT agent_work_delegation_tenant_id_id_uq UNIQUE (tenant_id, id),
  CONSTRAINT agent_work_delegation_work_uq
    UNIQUE (tenant_id, delegated_work_type, delegated_work_id),
  CONSTRAINT agent_work_delegation_idempotency_uq
    UNIQUE (tenant_id, requester_employee_id, idempotency_key),
  CONSTRAINT agent_work_delegation_work_shape_ck
    CHECK (delegated_work_type <> 'task' OR parent_work_type = 'task'),
  CONSTRAINT agent_work_delegation_root_shape_ck
    CHECK (
      (delegation_depth = 1 AND parent_delegation_id IS NULL AND root_delegation_id = id)
      OR
      (delegation_depth > 1 AND parent_delegation_id IS NOT NULL AND root_delegation_id <> id)
    ),
  CONSTRAINT agent_work_delegation_tenant_fk
    FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE,
  CONSTRAINT agent_work_delegation_requester_fk
    FOREIGN KEY (tenant_id, requester_employee_id)
    REFERENCES public.agent(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_work_delegation_responsible_fk
    FOREIGN KEY (tenant_id, responsible_employee_id)
    REFERENCES public.agent(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_work_delegation_response_owner_fk
    FOREIGN KEY (tenant_id, response_owner_employee_id)
    REFERENCES public.agent(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_work_delegation_reviewer_fk
    FOREIGN KEY (tenant_id, reviewer_employee_id)
    REFERENCES public.agent(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_work_delegation_origin_hat_fk
    FOREIGN KEY (tenant_id, origin_hat_id)
    REFERENCES public.hats(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_work_delegation_origin_session_fk
    FOREIGN KEY (tenant_id, origin_session_id)
    REFERENCES public.agent_session(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_work_delegation_origin_run_fk
    FOREIGN KEY (tenant_id, origin_session_id, origin_run_id)
    REFERENCES public.agent_session_run(tenant_id, session_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_work_delegation_origin_step_fk
    FOREIGN KEY (tenant_id, origin_run_id, origin_step_id)
    REFERENCES public.agent_session_step(tenant_id, run_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_work_delegation_action_log_fk
    FOREIGN KEY (tenant_id, action_log_id)
    REFERENCES public.action_log(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_work_delegation_root_fk
    FOREIGN KEY (tenant_id, root_delegation_id)
    REFERENCES public.agent_work_delegation(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_work_delegation_parent_fk
    FOREIGN KEY (tenant_id, parent_delegation_id)
    REFERENCES public.agent_work_delegation(tenant_id, id) ON DELETE RESTRICT
);

ALTER TABLE public.agent_work_delegation OWNER TO sara_migration_admin;

CREATE INDEX agent_work_delegation_root_depth_idx
  ON public.agent_work_delegation (tenant_id, root_delegation_id, delegation_depth, created_at, id);
CREATE INDEX agent_work_delegation_parent_idx
  ON public.agent_work_delegation (tenant_id, parent_delegation_id, created_at, id)
  WHERE parent_delegation_id IS NOT NULL;
CREATE INDEX agent_work_delegation_responsible_idx
  ON public.agent_work_delegation (tenant_id, responsible_employee_id, created_at, id);

ALTER TABLE public.agent_work_delegation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_work_delegation FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.agent_work_delegation
  FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;
GRANT SELECT, INSERT ON TABLE public.agent_work_delegation TO sara_app;

CREATE POLICY agent_work_delegation_tenant_select_v1
  ON public.agent_work_delegation FOR SELECT TO sara_app
  USING (tenant_id = public.app_current_tenant_id());
CREATE POLICY agent_work_delegation_tenant_insert_v1
  ON public.agent_work_delegation FOR INSERT TO sara_app
  WITH CHECK (tenant_id = public.app_current_tenant_id());

COMMENT ON TABLE public.agent_work_delegation IS
  'Immutable tenant-scoped accountability contract for organizational employee delegation.';
