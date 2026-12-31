-- Store each Board's task inactivity threshold.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.task_board
  ADD COLUMN inactivity_days bigint NOT NULL DEFAULT 3,
  ADD CONSTRAINT task_board_inactivity_days_positive CHECK (inactivity_days > 0);
