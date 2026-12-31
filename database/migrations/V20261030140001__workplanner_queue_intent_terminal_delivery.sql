SET lock_timeout = '2s';

ALTER TABLE public.workplanner_queue_intent
  ADD COLUMN max_delivery_attempts integer NOT NULL DEFAULT 3,
  ADD COLUMN terminal_reason text,
  ADD COLUMN finished_at timestamptz,
  ADD COLUMN delivery_lease_token uuid,
  ADD COLUMN delivery_lease_until timestamptz;

-- Preserve every existing identity/code/count constraint and add the terminal outcome.
ALTER TABLE public.workplanner_queue_intent
  DROP CONSTRAINT workplanner_queue_intent_shape_check,
  ADD CONSTRAINT workplanner_queue_intent_shape_check CHECK (
    char_length(intent_key) BETWEEN 1 AND 128
    AND intent_key ~ '^[a-zA-Z0-9._:/-]+$'
    AND char_length(queue_name) BETWEEN 1 AND 256
    AND queue_name ~ '^[a-zA-Z0-9._:/-]+$'
    AND trigger IN ('start', 'recover')
    AND status IN ('pending_dependency', 'pending', 'delivering', 'delivered', 'skipped')
    AND delivery_attempts BETWEEN 0 AND 1000000
    AND (last_error_code IS NULL OR (
      char_length(last_error_code) BETWEEN 1 AND 128
      AND last_error_code ~ '^[A-Z0-9_:-]+$'
    ))
  ) NOT VALID,
  ADD CONSTRAINT workplanner_queue_intent_delivery_limit_check
    CHECK (max_delivery_attempts BETWEEN 1 AND 10) NOT VALID,
  ADD CONSTRAINT workplanner_queue_intent_terminal_reason_check
    CHECK (status <> 'skipped' OR (
      NULLIF(btrim(terminal_reason), '') IS NOT NULL AND finished_at IS NOT NULL
    )) NOT VALID,
  ADD CONSTRAINT workplanner_queue_intent_delivery_lease_check CHECK (
    (status='delivering' AND delivery_lease_token IS NOT NULL AND delivery_lease_until IS NOT NULL)
    OR (status<>'delivering' AND delivery_lease_token IS NULL AND delivery_lease_until IS NULL)
  ) NOT VALID;

ALTER TABLE public.workplanner_queue_intent
  VALIDATE CONSTRAINT workplanner_queue_intent_shape_check,
  VALIDATE CONSTRAINT workplanner_queue_intent_delivery_limit_check,
  VALIDATE CONSTRAINT workplanner_queue_intent_terminal_reason_check,
  VALIDATE CONSTRAINT workplanner_queue_intent_delivery_lease_check;
