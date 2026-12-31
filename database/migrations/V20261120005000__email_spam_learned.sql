-- Track successful user-signal learning independently from spam classification.
ALTER TABLE public.email_message ADD COLUMN IF NOT EXISTS rspamd_ham_learned_at timestamptz;
