-- Store the independently editable start and planned effort of a task.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.task
  ADD COLUMN start_date timestamptz,
  ADD COLUMN effort_minutes integer;
