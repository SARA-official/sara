-- Extend the existing durable command ledger; keep owner RLS and grants.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.email_action_command
  DROP CONSTRAINT email_action_command_action_check,
  ALTER COLUMN desired_is_read DROP NOT NULL,
  ADD COLUMN params jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD CONSTRAINT email_action_command_action_check CHECK (
    action IN ('set_read', 'archive', 'trash', 'restore', 'move', 'set_flag', 'label_add', 'label_remove')
  ),
  ADD CONSTRAINT email_action_command_read_value_check CHECK (
    action <> 'set_read' OR desired_is_read IS NOT NULL
  ),
  ADD CONSTRAINT email_action_command_params_check CHECK (jsonb_typeof(params) = 'object');
