-- B-39 / Spec 5a §4.2. Existing event automations keep their behaviour.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

ALTER TABLE public.automation_trigger
  ADD COLUMN cadence jsonb,
  ADD COLUMN next_run_at timestamptz,
  ADD COLUMN prepare_before_minutes integer,
  ADD COLUMN overlap_policy text NOT NULL DEFAULT 'zusammengeführt',
  ADD COLUMN misfire_policy text NOT NULL DEFAULT 'auto';

CREATE INDEX automation_trigger_next_run_at_idx
  ON public.automation_trigger (next_run_at) WHERE next_run_at IS NOT NULL;

ALTER TABLE public.automation
  ADD COLUMN holder_agent_id uuid,
  ADD COLUMN signoff_user_id uuid,
  ADD COLUMN report_failures boolean NOT NULL DEFAULT true,
  ADD COLUMN origin text;

ALTER TABLE public.automation_run
  ADD COLUMN planned_at timestamptz,
  ADD COLUMN run_kind text NOT NULL DEFAULT 'main';

-- Historical/manual runs have no planned_at and remain unrestricted.
CREATE UNIQUE INDEX automation_run_planned_kind_uidx
  ON public.automation_run (automation_id, planned_at, run_kind)
  WHERE planned_at IS NOT NULL;
