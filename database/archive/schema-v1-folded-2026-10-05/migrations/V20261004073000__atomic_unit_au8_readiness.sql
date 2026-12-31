-- AU8: immutable, tenant-scoped readiness observations tied to one retirement revision.
-- This first producer records only unverified evidence; it cannot authorize cleanup.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

DO $au8_preflight$
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION 'AU8 readiness migration requires sara_migration_admin'
      USING ERRCODE = '42501';
  END IF;
  IF to_regclass('public.atomic_unit_legacy_retirement_transition') IS NULL
     OR to_regprocedure('public.app_current_tenant_id()') IS NULL THEN
    RAISE EXCEPTION 'AU8 readiness requires retirement and tenant authority'
      USING ERRCODE = '42P01';
  END IF;
  IF to_regclass('public.atomic_unit_au8_readiness') IS NOT NULL THEN
    RAISE EXCEPTION 'AU8 readiness relation already exists' USING ERRCODE = '55000';
  END IF;
END
$au8_preflight$;

CREATE TABLE public.atomic_unit_au8_readiness (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  scope_hash text NOT NULL,
  retirement_revision bigint NOT NULL,
  request_id text NOT NULL,
  actor_id text NOT NULL,
  source_status text NOT NULL DEFAULT 'unknown',
  evidence_json jsonb NOT NULL,
  result_json jsonb NOT NULL,
  result_hash text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT atomic_unit_au8_readiness_retirement_fk
    FOREIGN KEY (tenant_id, scope_hash, retirement_revision)
    REFERENCES public.atomic_unit_legacy_retirement_transition (tenant_id, scope_hash, revision),
  CONSTRAINT atomic_unit_au8_readiness_request_unique UNIQUE (tenant_id, scope_hash, request_id),
  CONSTRAINT atomic_unit_au8_readiness_hash_check
    CHECK (scope_hash ~ '^[a-f0-9]{64}$' AND result_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT atomic_unit_au8_readiness_source_check CHECK (source_status = 'unknown'),
  CONSTRAINT atomic_unit_au8_readiness_evidence_check
    CHECK ((jsonb_typeof(evidence_json) = 'object'
      AND evidence_json ->> 'sourceStatus' = 'unknown'
      AND evidence_json ? 'observedAt'
      AND evidence_json ? 'retiredAt'
      AND evidence_json -> 'backupVerifiedAt' = 'null'::jsonb
      AND evidence_json -> 'restoreRehearsedAt' = 'null'::jsonb) IS TRUE),
  CONSTRAINT atomic_unit_au8_readiness_result_check
    CHECK ((jsonb_typeof(result_json) = 'object'
      AND result_json ->> 'ready' = 'false'
      AND jsonb_typeof(result_json -> 'reasons') = 'array'
      AND jsonb_typeof(result_json -> 'unknownChecks') = 'array') IS TRUE),
  CONSTRAINT atomic_unit_au8_readiness_request_check
    CHECK (length(request_id) BETWEEN 1 AND 200 AND length(actor_id) BETWEEN 1 AND 200)
);

ALTER TABLE public.atomic_unit_au8_readiness OWNER TO sara_migration_admin;
CREATE INDEX atomic_unit_au8_readiness_history_idx
  ON public.atomic_unit_au8_readiness (tenant_id, scope_hash, recorded_at DESC, id DESC);
ALTER TABLE public.atomic_unit_au8_readiness ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_au8_readiness FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.atomic_unit_au8_readiness
  FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;
GRANT SELECT, INSERT ON TABLE public.atomic_unit_au8_readiness TO sara_app;
CREATE POLICY atomic_unit_au8_readiness_tenant_select
  ON public.atomic_unit_au8_readiness FOR SELECT TO sara_app
  USING (tenant_id = public.app_current_tenant_id());
CREATE POLICY atomic_unit_au8_readiness_tenant_insert
  ON public.atomic_unit_au8_readiness FOR INSERT TO sara_app
  WITH CHECK (tenant_id = public.app_current_tenant_id());
