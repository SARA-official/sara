-- Forward migration: trusted runtime environment and worker provenance.
DO $migration$
DECLARE
  target_table TEXT;
BEGIN
  FOREACH target_table IN ARRAY ARRAY['chat_turn', 'agent_session_run', 'tool_broker_run']
  LOOP
    EXECUTE format(
      'ALTER TABLE public.%I
         ADD COLUMN IF NOT EXISTS ingress_environment TEXT,
         ADD COLUMN IF NOT EXISTS ingress_release_sha TEXT,
         ADD COLUMN IF NOT EXISTS last_worker_environment TEXT,
         ADD COLUMN IF NOT EXISTS last_worker_release_sha TEXT',
      target_table
    );

    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint
      WHERE conrelid = format('public.%I', target_table)::regclass
        AND conname = target_table || '_ingress_environment_check'
    ) THEN
      EXECUTE format(
        'ALTER TABLE public.%I
           ADD CONSTRAINT %I
           CHECK (ingress_environment IS NULL OR ingress_environment IN (''production'', ''dev''))',
        target_table,
        target_table || '_ingress_environment_check'
      );
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint
      WHERE conrelid = format('public.%I', target_table)::regclass
        AND conname = target_table || '_last_worker_environment_check'
    ) THEN
      EXECUTE format(
        'ALTER TABLE public.%I
           ADD CONSTRAINT %I
           CHECK (last_worker_environment IS NULL OR last_worker_environment IN (''production'', ''dev''))',
        target_table,
        target_table || '_last_worker_environment_check'
      );
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint
      WHERE conrelid = format('public.%I', target_table)::regclass
        AND conname = target_table || '_ingress_release_sha_check'
    ) THEN
      EXECUTE format(
        'ALTER TABLE public.%I
           ADD CONSTRAINT %I
           CHECK (ingress_release_sha IS NULL OR ingress_release_sha ~ ''^[0-9a-f]{40}$'')',
        target_table,
        target_table || '_ingress_release_sha_check'
      );
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint
      WHERE conrelid = format('public.%I', target_table)::regclass
        AND conname = target_table || '_last_worker_release_sha_check'
    ) THEN
      EXECUTE format(
        'ALTER TABLE public.%I
           ADD CONSTRAINT %I
           CHECK (last_worker_release_sha IS NULL OR last_worker_release_sha ~ ''^[0-9a-f]{40}$'')',
        target_table,
        target_table || '_last_worker_release_sha_check'
      );
    END IF;
  END LOOP;
END
$migration$;
