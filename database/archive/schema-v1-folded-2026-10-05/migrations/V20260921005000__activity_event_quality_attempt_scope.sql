-- Persist only the bounded diagnostic dimensions needed to scope rejected activity attempts.
-- Existing rows intentionally remain NULL: there is no trustworthy source for a backfill.

DO $activity_event_quality_attempt_scope_owner_preflight$
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'activity event quality attempt scope migration must run as sara_migration_admin, observed %',
      current_user;
  END IF;

  IF (
    SELECT owner_role.rolname
    FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_roles AS owner_role
      ON owner_role.oid = relation.relowner
    WHERE relation.oid = 'public.activity_event_quality_attempt'::regclass
  ) IS DISTINCT FROM 'sara_migration_admin' THEN
    RAISE EXCEPTION 'activity_event_quality_attempt must be owned by sara_migration_admin';
  END IF;
END
$activity_event_quality_attempt_scope_owner_preflight$;

ALTER TABLE public.activity_event_quality_attempt
  ADD COLUMN workspace_id uuid,
  ADD COLUMN user_id uuid,
  ADD COLUMN event_type text,
  ADD COLUMN object_type text,
  ADD COLUMN object_id uuid,
  ADD COLUMN session_id uuid,
  ADD COLUMN surface text,
  ADD CONSTRAINT activity_event_quality_attempt_workspace_id_fkey
    FOREIGN KEY (workspace_id) REFERENCES public.tenant(id) ON DELETE CASCADE,
  ADD CONSTRAINT activity_event_quality_attempt_event_type_length_check
    CHECK (event_type IS NULL OR char_length(event_type) BETWEEN 1 AND 120),
  ADD CONSTRAINT activity_event_quality_attempt_object_type_length_check
    CHECK (object_type IS NULL OR char_length(object_type) BETWEEN 1 AND 80),
  ADD CONSTRAINT activity_event_quality_attempt_surface_length_check
    CHECK (surface IS NULL OR char_length(surface) BETWEEN 1 AND 120);

CREATE INDEX idx_activity_event_quality_attempt_scope
  ON public.activity_event_quality_attempt (
    tenant_id,
    workspace_id,
    user_id,
    attempted_at DESC
  )
  WHERE workspace_id IS NOT NULL;
