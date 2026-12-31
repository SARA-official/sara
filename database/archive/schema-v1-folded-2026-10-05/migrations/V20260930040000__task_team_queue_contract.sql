-- AG rev0005 / AR13: additive fields on the canonical Task row for team-queue discovery.
-- Existing Task ownership and forced tenant RLS remain unchanged; defaults make legacy rows
-- explicitly owned rather than inventing queue eligibility or an assignment history.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

DO $task_team_queue_preflight$
DECLARE
  task_owner text;
  task_rls boolean;
  task_force_rls boolean;
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'Task team-queue migration requires sara_migration_admin, observed %', current_user
      USING ERRCODE = '42501';
  END IF;

  SELECT pg_catalog.pg_get_userbyid(relation.relowner), relation.relrowsecurity,
         relation.relforcerowsecurity
    INTO task_owner, task_rls, task_force_rls
  FROM pg_catalog.pg_class AS relation
  WHERE relation.oid = pg_catalog.to_regclass('public.task')
    AND relation.relkind = 'r';

  IF task_owner IS DISTINCT FROM 'sara_migration_admin'
     OR task_rls IS DISTINCT FROM TRUE
     OR task_force_rls IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION
      'Task owner or forced tenant RLS differs from the reviewed Schema V1 contract'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute AS attribute
    WHERE attribute.attrelid = 'public.task'::regclass
      AND attribute.attname = ANY (ARRAY[
        'ai_assignment_mode', 'ai_routing_keys', 'ai_assignment_source', 'ai_assignment_version'
      ])
      AND NOT attribute.attisdropped
  ) OR pg_catalog.to_regprocedure('public.task_ai_routing_keys_valid_v1(text[])') IS NOT NULL
    OR pg_catalog.to_regprocedure('public.bump_task_ai_assignment_version_v1()') IS NOT NULL
    OR pg_catalog.to_regclass('public.task_team_queue_discovery_idx') IS NOT NULL
    OR EXISTS (
      SELECT 1
      FROM pg_catalog.pg_trigger AS trigger_record
      WHERE trigger_record.tgrelid = 'public.task'::regclass
        AND trigger_record.tgname = 'task_ai_assignment_version_v1'
        AND NOT trigger_record.tgisinternal
    ) THEN
    RAISE EXCEPTION 'Task team-queue contract objects already exist'
      USING ERRCODE = '55000';
  END IF;
END
$task_team_queue_preflight$;

CREATE FUNCTION public.task_ai_routing_keys_valid_v1(value text[])
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public
AS $$
  SELECT cardinality(value) <= 32
    AND NOT EXISTS (
      SELECT 1
      FROM unnest(value) AS routing_key(key)
      WHERE routing_key.key IS NULL
        OR length(btrim(routing_key.key)) < 1
        OR length(routing_key.key) > 128
        OR routing_key.key <> btrim(routing_key.key)
    )
    AND cardinality(value) = (
      SELECT count(DISTINCT routing_key.key)
      FROM unnest(value) AS routing_key(key)
    );
$$;

ALTER FUNCTION public.task_ai_routing_keys_valid_v1(text[])
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.task_ai_routing_keys_valid_v1(text[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.task_ai_routing_keys_valid_v1(text[])
  TO sara_app;

ALTER TABLE public.task
  ADD COLUMN ai_assignment_mode text NOT NULL DEFAULT 'explicit',
  ADD COLUMN ai_routing_keys text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN ai_assignment_source text NOT NULL DEFAULT 'explicit',
  ADD COLUMN ai_assignment_version bigint NOT NULL DEFAULT 0;

ALTER TABLE public.task
  ADD CONSTRAINT task_ai_assignment_mode_ck
    CHECK (ai_assignment_mode IN ('explicit', 'team_queue')),
  ADD CONSTRAINT task_ai_assignment_source_ck
    CHECK (ai_assignment_source IN ('explicit', 'delegated', 'self_claim')),
  ADD CONSTRAINT task_ai_assignment_version_ck
    CHECK (ai_assignment_version >= 0),
  ADD CONSTRAINT task_ai_routing_keys_ck
    CHECK (public.task_ai_routing_keys_valid_v1(ai_routing_keys)),
  ADD CONSTRAINT task_ai_assignment_shape_ck
    CHECK (
      (assigned_agent_id IS NOT NULL OR ai_assignment_source = 'explicit')
      AND (
        ai_assignment_source <> 'self_claim'
        OR (ai_assignment_mode = 'team_queue' AND assignee_user_profile_id IS NULL)
      )
    );

CREATE FUNCTION public.bump_task_ai_assignment_version_v1()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.ai_assignment_version <> 0 THEN
      RAISE EXCEPTION 'task.ai_assignment_version is trigger-owned on insert';
    END IF;
    RETURN NEW;
  END IF;

  IF ROW(
    NEW.assignee_user_profile_id,
    NEW.assigned_agent_id,
    NEW.ai_assignment_mode,
    NEW.ai_routing_keys,
    NEW.ai_assignment_source
  ) IS DISTINCT FROM ROW(
    OLD.assignee_user_profile_id,
    OLD.assigned_agent_id,
    OLD.ai_assignment_mode,
    OLD.ai_routing_keys,
    OLD.ai_assignment_source
  ) THEN
    NEW.ai_assignment_version := OLD.ai_assignment_version + 1;
    NEW.updated_at := GREATEST(
      clock_timestamp(),
      COALESCE(OLD.updated_at, '-infinity'::timestamptz) + INTERVAL '1 microsecond'
    );
  ELSIF NEW.ai_assignment_version IS DISTINCT FROM OLD.ai_assignment_version THEN
    RAISE EXCEPTION 'task.ai_assignment_version is trigger-owned';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.bump_task_ai_assignment_version_v1()
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.bump_task_ai_assignment_version_v1()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bump_task_ai_assignment_version_v1()
  TO sara_app;

CREATE TRIGGER task_ai_assignment_version_v1
  BEFORE INSERT OR UPDATE OF assignee_user_profile_id, assigned_agent_id,
    ai_assignment_mode, ai_routing_keys, ai_assignment_source, ai_assignment_version
  ON public.task
  FOR EACH ROW
  EXECUTE FUNCTION public.bump_task_ai_assignment_version_v1();

CREATE INDEX task_team_queue_discovery_idx
  ON public.task (tenant_id, status, priority, due_date, updated_at, id)
  WHERE ai_assignment_mode = 'team_queue'
    AND assigned_agent_id IS NULL
    AND assignee_user_profile_id IS NULL
    AND deleted_at IS NULL;

COMMENT ON COLUMN public.task.ai_assignment_mode IS
  'Task AI discovery mode: explicit ownership or team-queue eligibility.';
COMMENT ON COLUMN public.task.ai_routing_keys IS
  'Bounded deterministic Team Registry routing keys; an empty list uses the publishing team scope.';
COMMENT ON COLUMN public.task.ai_assignment_source IS
  'Source of the current AI assignment: explicit, delegated, or a self-claim from team queue.';
COMMENT ON COLUMN public.task.ai_assignment_version IS
  'Trigger-owned optimistic-concurrency fence for Task assignment and routing changes.';

DO $task_team_queue_postcheck$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = 'public.task'::regclass
      AND pg_catalog.pg_get_userbyid(relation.relowner) = 'sara_migration_admin'
      AND relation.relrowsecurity
      AND relation.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'Task owner or forced tenant RLS changed unexpectedly'
      USING ERRCODE = '55000';
  END IF;

  IF (
    SELECT count(*)
    FROM pg_catalog.pg_attribute AS attribute
    WHERE attribute.attrelid = 'public.task'::regclass
      AND attribute.attname = ANY (ARRAY[
        'ai_assignment_mode', 'ai_routing_keys', 'ai_assignment_source', 'ai_assignment_version'
      ])
      AND NOT attribute.attisdropped
      AND attribute.attnotnull
  ) <> 4 THEN
    RAISE EXCEPTION 'Task team-queue contract columns are incomplete or nullable'
      USING ERRCODE = '55000';
  END IF;
END
$task_team_queue_postcheck$;
