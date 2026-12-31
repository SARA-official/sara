SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- AR10-DRAIN: append-only evidence observed after cancellation has already won.
--
-- This relation is deliberately separate from agent_subprocess_result. The latter has one
-- immutable terminal row per subprocess; this ledger preserves later output without reopening,
-- replacing, delivering, or otherwise changing that terminal winner.

DO $agent_subprocess_late_result_preflight$
DECLARE
  required_relation text;
  actual_owner name;
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'agent subprocess late-result migration must run as sara_migration_admin, observed %',
      current_user
      USING ERRCODE = '42501';
  END IF;

  FOREACH required_relation IN ARRAY ARRAY[
    'public.agent_subprocess_dispatch',
    'public.agent_subprocess_result'
  ]
  LOOP
    IF to_regclass(required_relation) IS NULL THEN
      RAISE EXCEPTION
        'agent subprocess late-result preflight failed: required relation % is missing',
        required_relation
        USING ERRCODE = '42P01';
    END IF;

    SELECT pg_catalog.pg_get_userbyid(relation.relowner)
    INTO actual_owner
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = required_relation::regclass;

    IF actual_owner IS DISTINCT FROM 'sara_migration_admin' THEN
      RAISE EXCEPTION
        'agent subprocess late-result preflight failed: % must be owned by sara_migration_admin, observed %',
        required_relation,
        actual_owner
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  IF to_regprocedure('public.app_current_tenant_id()') IS NULL THEN
    RAISE EXCEPTION
      'agent subprocess late-result preflight failed: app_current_tenant_id() is missing'
      USING ERRCODE = '42883';
  END IF;
END
$agent_subprocess_late_result_preflight$;

-- This key lets the new relation bind tenant, subprocess, and the immutable cancelled terminal
-- winner through one native foreign key: an append is only possible while the referenced row is the
-- tenant's `cancelled` result for that subprocess. `terminal_status` is already immutable
-- (agent_subprocess_result_payload_immutable_v1), so the binding cannot drift after the append.
-- It does not change or widen access to the existing relation.
CREATE UNIQUE INDEX agent_subprocess_result_tenant_subprocess_result_status_uq
  ON public.agent_subprocess_result (tenant_id, subprocess_id, id, terminal_status);

CREATE TABLE public.agent_subprocess_late_result (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  dispatch_id uuid NOT NULL,
  subprocess_id uuid NOT NULL,
  cancelled_result_id uuid NOT NULL,
  authoritative_terminal_status text NOT NULL DEFAULT 'cancelled',
  late_result_id uuid NOT NULL,
  schema_version text NOT NULL,
  late_result_json jsonb NOT NULL,
  cancellation_idempotency_key text NOT NULL,
  cancellation_correlation_id text NOT NULL,
  dispatch_correlation_id text NOT NULL,
  observed_at timestamptz NOT NULL,
  observation_source text NOT NULL,
  runtime_run_id uuid NOT NULL,
  runtime_step_id uuid NOT NULL,
  producer_attempt integer NOT NULL,
  late_result_identity_sha256 text NOT NULL,
  content_sha256 text NOT NULL,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  CONSTRAINT agent_subprocess_late_result_dispatch_identity_ck
    CHECK (dispatch_id = subprocess_id),
  CONSTRAINT agent_subprocess_late_result_schema_version_ck
    CHECK (schema_version = 'sara.subprocess-late-result-ledger.v1'),
  CONSTRAINT agent_subprocess_late_result_authority_ck
    CHECK (authoritative_terminal_status = 'cancelled'),
  CONSTRAINT agent_subprocess_late_result_json_ck
    CHECK (
      jsonb_typeof(late_result_json) = 'object'
      AND late_result_json ? 'id'
      AND jsonb_typeof(late_result_json -> 'id') = 'string'
      AND late_result_json ->> 'id' = late_result_id::text
      AND late_result_json ? 'tenant_id'
      AND jsonb_typeof(late_result_json -> 'tenant_id') = 'string'
      AND late_result_json ->> 'tenant_id' = tenant_id::text
      AND late_result_json ? 'subprocess_id'
      AND jsonb_typeof(late_result_json -> 'subprocess_id') = 'string'
      AND late_result_json ->> 'subprocess_id' = subprocess_id::text
      AND late_result_json ? 'terminal_status'
      AND jsonb_typeof(late_result_json -> 'terminal_status') = 'string'
      AND late_result_json ->> 'terminal_status' <> 'cancelled'
    ),
  CONSTRAINT agent_subprocess_late_result_cancellation_idempotency_key_ck
    CHECK (
      char_length(cancellation_idempotency_key) BETWEEN 1 AND 256
      AND cancellation_idempotency_key = btrim(cancellation_idempotency_key)
    ),
  -- Same bound as the cancellation authority's journaled correlationId (1024): the id embeds the
  -- run, step, tool-call and subprocess ids, so a valid cancellation must always be recordable.
  CONSTRAINT agent_subprocess_late_result_cancellation_correlation_id_ck
    CHECK (
      char_length(cancellation_correlation_id) BETWEEN 1 AND 1024
      AND cancellation_correlation_id = btrim(cancellation_correlation_id)
    ),
  CONSTRAINT agent_subprocess_late_result_dispatch_correlation_id_ck
    CHECK (
      char_length(dispatch_correlation_id) BETWEEN 1 AND 256
      AND dispatch_correlation_id = btrim(dispatch_correlation_id)
    ),
  CONSTRAINT agent_subprocess_late_result_observation_source_ck
    CHECK (observation_source = 'internal_subprocess_runtime'),
  CONSTRAINT agent_subprocess_late_result_producer_attempt_ck
    CHECK (producer_attempt BETWEEN 1 AND 1000000),
  CONSTRAINT agent_subprocess_late_result_identity_sha256_ck
    CHECK (late_result_identity_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT agent_subprocess_late_result_content_sha256_ck
    CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT agent_subprocess_late_result_idempotency_key_ck
    CHECK (
      char_length(idempotency_key) BETWEEN 1 AND 256
      AND idempotency_key = btrim(idempotency_key)
    ),
  CONSTRAINT agent_subprocess_late_result_dispatch_fk
    FOREIGN KEY (tenant_id, dispatch_id)
    REFERENCES public.agent_subprocess_dispatch(tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT agent_subprocess_late_result_cancelled_winner_fk
    FOREIGN KEY (
      tenant_id,
      subprocess_id,
      cancelled_result_id,
      authoritative_terminal_status
    )
    REFERENCES public.agent_subprocess_result(tenant_id, subprocess_id, id, terminal_status)
    ON DELETE RESTRICT,
  CONSTRAINT agent_subprocess_late_result_tenant_result_uq
    UNIQUE (tenant_id, late_result_id),
  CONSTRAINT agent_subprocess_late_result_tenant_identity_uq
    UNIQUE (tenant_id, late_result_identity_sha256),
  CONSTRAINT agent_subprocess_late_result_tenant_idempotency_uq
    UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX agent_subprocess_late_result_cancelled_winner_idx
  ON public.agent_subprocess_late_result (tenant_id, cancelled_result_id, created_at, id);

ALTER TABLE public.agent_subprocess_late_result OWNER TO sara_migration_admin;
ALTER TABLE public.agent_subprocess_late_result ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_subprocess_late_result FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.agent_subprocess_late_result FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.agent_subprocess_late_result TO sara_app;

CREATE POLICY agent_subprocess_late_result_tenant_select_v1
  ON public.agent_subprocess_late_result
  FOR SELECT
  TO sara_app
  USING (tenant_id = public.app_current_tenant_id());

CREATE POLICY agent_subprocess_late_result_tenant_insert_v1
  ON public.agent_subprocess_late_result
  FOR INSERT
  TO sara_app
  WITH CHECK (tenant_id = public.app_current_tenant_id());

CREATE FUNCTION public.reject_agent_subprocess_late_result_mutation_v1()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $agent_subprocess_late_result_immutable$
BEGIN
  RAISE EXCEPTION 'agent_subprocess_late_result is immutable'
    USING ERRCODE = '55000';
END
$agent_subprocess_late_result_immutable$;

ALTER FUNCTION public.reject_agent_subprocess_late_result_mutation_v1()
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.reject_agent_subprocess_late_result_mutation_v1()
  FROM PUBLIC, anon, authenticated, sara_app;

CREATE TRIGGER agent_subprocess_late_result_immutable_v1
  BEFORE UPDATE OR DELETE ON public.agent_subprocess_late_result
  FOR EACH ROW
  EXECUTE FUNCTION public.reject_agent_subprocess_late_result_mutation_v1();

COMMENT ON TABLE public.agent_subprocess_late_result IS
  'Append-only evidence observed after an immutable cancelled subprocess result; never a completion or delivery path.';
