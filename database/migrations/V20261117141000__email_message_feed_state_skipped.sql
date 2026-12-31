SET LOCAL lock_timeout = '2s';

-- Non-inbound mail has no feed work; retain it with an explicit terminal state.
-- Existing owner, grants, RLS and policies remain unchanged.
ALTER TABLE public.email_message
  DROP CONSTRAINT email_message_feed_state_check;
ALTER TABLE public.email_message
  ADD CONSTRAINT email_message_feed_state_check
  CHECK (feed_state IN ('pending', 'processing', 'done', 'error', 'skipped')) NOT VALID;
ALTER TABLE public.email_message
  VALIDATE CONSTRAINT email_message_feed_state_check;
