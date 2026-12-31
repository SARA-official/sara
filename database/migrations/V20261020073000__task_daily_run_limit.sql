-- Store the owner-configured daily admission limit used by the canonical task runtime.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.task
  ADD COLUMN runs_per_day_limit integer NOT NULL DEFAULT 10,
  ADD CONSTRAINT task_runs_per_day_limit_positive CHECK (runs_per_day_limit > 0);
