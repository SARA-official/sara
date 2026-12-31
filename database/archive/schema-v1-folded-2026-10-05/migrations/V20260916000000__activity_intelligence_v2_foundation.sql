-- Activity Intelligence v2, M1: additive event identity/context and rebuildable engagement state.
-- Existing activity rows remain untouched; the four new event fields are intentionally nullable.

DO $activity_intelligence_v2_owner_preflight$
DECLARE
  unexpected_relations text;
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'activity intelligence v2 migration must run as sara_migration_admin, observed %',
      current_user;
  END IF;

  SELECT string_agg(format('%I(owner=%I)', relation.relname, owner_role.rolname), ', ' ORDER BY relation.relname)
  INTO unexpected_relations
  FROM pg_catalog.pg_class AS relation
  JOIN pg_catalog.pg_roles AS owner_role
    ON owner_role.oid = relation.relowner
  WHERE (
      relation.oid = 'public.activity_events'::regclass
      OR relation.oid IN (
        SELECT inheritance.inhrelid
        FROM pg_catalog.pg_inherits AS inheritance
        WHERE inheritance.inhparent = 'public.activity_events'::regclass
      )
    )
    AND owner_role.rolname <> 'sara_migration_admin';

  IF unexpected_relations IS NOT NULL THEN
    RAISE EXCEPTION
      'activity intelligence v2 owner-transition prerequisite is incomplete: %',
      unexpected_relations;
  END IF;
END
$activity_intelligence_v2_owner_preflight$;

ALTER TABLE public.activity_events
  ADD COLUMN client_event_id uuid,
  ADD COLUMN visit_id uuid,
  ADD COLUMN timezone text,
  ADD COLUMN destination_href text;

CREATE INDEX idx_activity_events_tenant_workspace_user_action_time
  ON public.activity_events (tenant_id, workspace_id, user_id, action, occurred_at DESC);

CREATE INDEX idx_activity_events_tenant_visit
  ON public.activity_events (tenant_id, visit_id)
  WHERE visit_id IS NOT NULL;

CREATE INDEX idx_activity_events_tenant_client_event
  ON public.activity_events (tenant_id, client_event_id)
  WHERE client_event_id IS NOT NULL;

CREATE TABLE public.activity_event_ingest_key (
  tenant_id uuid NOT NULL,
  client_event_id uuid NOT NULL,
  event_id uuid NOT NULL,
  event_received_at timestamp with time zone NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT activity_event_ingest_key_pkey PRIMARY KEY (tenant_id, client_event_id),
  CONSTRAINT activity_event_ingest_key_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE,
  CONSTRAINT activity_event_ingest_key_event_fkey
    FOREIGN KEY (event_received_at, event_id)
    REFERENCES public.activity_events(received_at, id)
    ON DELETE CASCADE
    DEFERRABLE INITIALLY DEFERRED
);

ALTER TABLE public.activity_event_ingest_key OWNER TO sara_migration_admin;
ALTER TABLE public.activity_event_ingest_key ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.activity_event_ingest_key FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.activity_event_ingest_key FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.activity_event_ingest_key TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.activity_event_ingest_key TO sara_app;

CREATE POLICY sara_app_tenant_isolation
  ON public.activity_event_ingest_key
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

-- Request-level quality attempts are append-only evidence. They are intentionally separate from
-- the immutable event ledger because rejected requests and idempotency replays do not create a
-- ledger row.
CREATE TABLE public.activity_event_quality_attempt (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  tenant_id uuid NOT NULL,
  attempt_kind text NOT NULL,
  client_event_id uuid,
  attempted_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT activity_event_quality_attempt_pkey PRIMARY KEY (id),
  CONSTRAINT activity_event_quality_attempt_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE,
  CONSTRAINT activity_event_quality_attempt_kind_check
    CHECK (attempt_kind IN ('invalid', 'duplicate'))
);

ALTER TABLE public.activity_event_quality_attempt OWNER TO sara_migration_admin;
CREATE INDEX idx_activity_event_quality_attempt_tenant_time_kind
  ON public.activity_event_quality_attempt (tenant_id, attempted_at, attempt_kind);
ALTER TABLE public.activity_event_quality_attempt ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.activity_event_quality_attempt FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.activity_event_quality_attempt FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.activity_event_quality_attempt TO service_role;
GRANT SELECT, INSERT ON TABLE public.activity_event_quality_attempt TO sara_app;

CREATE OR REPLACE FUNCTION public.reject_activity_event_quality_attempt_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $reject_activity_event_quality_attempt_mutation$
BEGIN
  RAISE EXCEPTION 'activity event quality attempts are append-only'
    USING ERRCODE = '55000';
END
$reject_activity_event_quality_attempt_mutation$;

ALTER FUNCTION public.reject_activity_event_quality_attempt_mutation()
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.reject_activity_event_quality_attempt_mutation()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

-- UPDATE only, deliberately. This table declares
-- `FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE` thirty lines above,
-- so rejecting DELETE here makes the two statements contradict each other: the cascade issues
-- row deletes, this trigger refuses them, and deleting the tenant fails. The effect is that a
-- tenant becomes undeletable the moment it records its first quality attempt -- which the
-- ingestion integration test found by trying to clean up after itself.
--
-- Nothing is lost by narrowing it. `sara_app` is granted only SELECT and INSERT on this table,
-- so the application has no DELETE privilege to guard against in the first place; the DELETE
-- branch only ever fired on the cascade. What "append-only" has to protect is recorded history
-- being rewritten, and that is UPDATE. Erasing a tenant is the one legitimate reason for these
-- rows to disappear, and it has to keep working.
CREATE TRIGGER activity_event_quality_attempt_append_only
  BEFORE UPDATE ON public.activity_event_quality_attempt
  FOR EACH ROW EXECUTE FUNCTION public.reject_activity_event_quality_attempt_mutation();

CREATE POLICY sara_app_tenant_isolation
  ON public.activity_event_quality_attempt
  FOR SELECT TO sara_app
  USING (public.app_can_access_tenant(tenant_id));

CREATE POLICY sara_app_tenant_insert
  ON public.activity_event_quality_attempt
  FOR INSERT TO sara_app
  WITH CHECK (public.app_can_access_tenant(tenant_id));

CREATE TABLE public.user_object_engagement (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  tenant_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  user_id uuid NOT NULL,
  object_type text NOT NULL,
  object_id uuid NOT NULL,
  object_title text,
  destination_href text,
  first_opened_at timestamp with time zone,
  last_opened_at timestamp with time zone,
  last_closed_at timestamp with time zone,
  open_count integer DEFAULT 0 NOT NULL,
  session_count integer DEFAULT 0 NOT NULL,
  total_view_duration_ms bigint DEFAULT 0 NOT NULL,
  total_active_duration_ms bigint DEFAULT 0 NOT NULL,
  total_idle_duration_ms bigint DEFAULT 0 NOT NULL,
  last_view_duration_ms bigint,
  last_active_duration_ms bigint,
  last_idle_duration_ms bigint,
  last_surface text,
  last_visit_id uuid,
  last_hat_id uuid,
  calculated_at timestamp with time zone DEFAULT now() NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT user_object_engagement_pkey PRIMARY KEY (id),
  CONSTRAINT user_object_engagement_identity_unique
    UNIQUE (tenant_id, workspace_id, user_id, object_type, object_id),
  CONSTRAINT user_object_engagement_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE,
  CONSTRAINT user_object_engagement_workspace_id_fkey
    FOREIGN KEY (workspace_id) REFERENCES public.tenant(id) ON DELETE CASCADE,
  CONSTRAINT user_object_engagement_open_count_check CHECK (open_count >= 0),
  CONSTRAINT user_object_engagement_session_count_check CHECK (session_count >= 0),
  CONSTRAINT user_object_engagement_total_view_duration_check CHECK (total_view_duration_ms >= 0),
  CONSTRAINT user_object_engagement_total_active_duration_check CHECK (total_active_duration_ms >= 0),
  CONSTRAINT user_object_engagement_total_idle_duration_check CHECK (total_idle_duration_ms >= 0),
  CONSTRAINT user_object_engagement_last_view_duration_check
    CHECK (last_view_duration_ms IS NULL OR last_view_duration_ms >= 0),
  CONSTRAINT user_object_engagement_last_active_duration_check
    CHECK (last_active_duration_ms IS NULL OR last_active_duration_ms >= 0),
  CONSTRAINT user_object_engagement_last_idle_duration_check
    CHECK (last_idle_duration_ms IS NULL OR last_idle_duration_ms >= 0)
);

ALTER TABLE public.user_object_engagement OWNER TO sara_migration_admin;

CREATE INDEX idx_user_object_engagement_user_recent
  ON public.user_object_engagement (
    tenant_id,
    workspace_id,
    user_id,
    last_opened_at DESC
  );

CREATE INDEX idx_user_object_engagement_object
  ON public.user_object_engagement (tenant_id, workspace_id, object_type, object_id);

ALTER TABLE public.user_object_engagement ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_object_engagement FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.user_object_engagement FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.user_object_engagement TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_object_engagement TO sara_app;

CREATE POLICY sara_app_tenant_isolation
  ON public.user_object_engagement
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

-- Keep the immutable migration deterministic across fresh and adopted databases. Rolling
-- maintenance can append later partitions; this foundation reserves the next six month ranges.
CREATE TABLE public.activity_events_y2026m10
  PARTITION OF public.activity_events
  FOR VALUES FROM ('2026-10-01 00:00:00+00') TO ('2026-11-01 00:00:00+00');

CREATE TABLE public.activity_events_y2026m11
  PARTITION OF public.activity_events
  FOR VALUES FROM ('2026-11-01 00:00:00+00') TO ('2026-12-01 00:00:00+00');

CREATE TABLE public.activity_events_y2026m12
  PARTITION OF public.activity_events
  FOR VALUES FROM ('2026-12-01 00:00:00+00') TO ('2027-01-01 00:00:00+00');

CREATE TABLE public.activity_events_y2027m01
  PARTITION OF public.activity_events
  FOR VALUES FROM ('2027-01-01 00:00:00+00') TO ('2027-02-01 00:00:00+00');

CREATE TABLE public.activity_events_y2027m02
  PARTITION OF public.activity_events
  FOR VALUES FROM ('2027-02-01 00:00:00+00') TO ('2027-03-01 00:00:00+00');

CREATE TABLE public.activity_events_y2027m03
  PARTITION OF public.activity_events
  FOR VALUES FROM ('2027-03-01 00:00:00+00') TO ('2027-04-01 00:00:00+00');

DO $activity_intelligence_v2_partition_security$
DECLARE
  partition_name text;
BEGIN
  FOREACH partition_name IN ARRAY ARRAY[
    'activity_events_y2026m10',
    'activity_events_y2026m11',
    'activity_events_y2026m12',
    'activity_events_y2027m01',
    'activity_events_y2027m02',
    'activity_events_y2027m03'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', partition_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', partition_name);
    EXECUTE format(
      'CREATE POLICY sara_app_tenant_isolation ON public.%I FOR ALL TO sara_app '
      'USING (public.app_can_access_tenant(tenant_id)) '
      'WITH CHECK (public.app_can_access_tenant(tenant_id))',
      partition_name
    );
    EXECUTE format(
      'REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated',
      partition_name
    );
    EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', partition_name);
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO sara_app',
      partition_name
    );
  END LOOP;
END
$activity_intelligence_v2_partition_security$;

-- Keep the default partition as a safety net while the heartbeat extends the fixed monthly
-- horizon. The function is deliberately bounded and owns all DDL required to create a secure
-- child because sara_app must not receive direct table-definition privileges.
CREATE OR REPLACE FUNCTION public.ensure_activity_event_partitions(
  future_months integer DEFAULT 6
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET timezone = 'UTC'
AS $ensure_activity_event_partitions$
DECLARE
  month_offset integer;
  start_ts timestamptz;
  end_ts timestamptz;
  partition_name text;
  partition_oid oid;
  created_count integer := 0;
BEGIN
  IF future_months < 3 OR future_months > 18 THEN
    RAISE EXCEPTION 'future_months must be between 3 and 18'
      USING ERRCODE = '22023';
  END IF;

  FOR month_offset IN 0..future_months LOOP
    start_ts := (
      pg_catalog.date_trunc('month', CURRENT_DATE)::date
      + pg_catalog.make_interval(months => month_offset)
    )::timestamptz;
    end_ts := start_ts + INTERVAL '1 month';
    partition_name := pg_catalog.format(
      'activity_events_y%sm%s',
      pg_catalog.to_char(start_ts, 'YYYY'),
      pg_catalog.to_char(start_ts, 'MM')
    );

    SELECT relation.oid
    INTO partition_oid
    FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS namespace_record
      ON namespace_record.oid = relation.relnamespace
    JOIN pg_catalog.pg_inherits AS inheritance
      ON inheritance.inhrelid = relation.oid
     AND inheritance.inhparent = 'public.activity_events'::regclass
    WHERE namespace_record.nspname = 'public'
      AND relation.relname = partition_name;

    IF partition_oid IS NULL THEN
      EXECUTE pg_catalog.format(
        'CREATE TABLE public.%I PARTITION OF public.activity_events FOR VALUES FROM (%L) TO (%L)',
        partition_name,
        start_ts,
        end_ts
      );
      created_count := created_count + 1;
      partition_oid := pg_catalog.to_regclass('public.' || partition_name);
    END IF;

    EXECUTE pg_catalog.format(
      'ALTER TABLE public.%I OWNER TO sara_migration_admin',
      partition_name
    );
    EXECUTE pg_catalog.format(
      'ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',
      partition_name
    );
    EXECUTE pg_catalog.format(
      'ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',
      partition_name
    );
    EXECUTE pg_catalog.format(
      'REVOKE ALL PRIVILEGES ON TABLE public.%I FROM PUBLIC, anon, authenticated',
      partition_name
    );

    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policy AS policy_record
      WHERE policy_record.polrelid = partition_oid
        AND policy_record.polname = 'sara_app_tenant_isolation'
    ) THEN
      EXECUTE pg_catalog.format(
        'CREATE POLICY sara_app_tenant_isolation ON public.%I FOR ALL TO sara_app '
        'USING (public.app_can_access_tenant(tenant_id)) '
        'WITH CHECK (public.app_can_access_tenant(tenant_id))',
        partition_name
      );
    END IF;

    EXECUTE pg_catalog.format(
      'GRANT ALL ON TABLE public.%I TO service_role',
      partition_name
    );
    EXECUTE pg_catalog.format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO sara_app',
      partition_name
    );
  END LOOP;

  RETURN created_count;
END
$ensure_activity_event_partitions$;

ALTER FUNCTION public.ensure_activity_event_partitions(integer)
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.ensure_activity_event_partitions(integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_activity_event_partitions(integer)
  TO sara_app;
