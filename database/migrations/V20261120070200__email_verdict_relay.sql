SET LOCAL lock_timeout = '2s';

-- Relay identities belong to the existing per-message verdict; non-relay mail stays NULL.
ALTER TABLE public.email_index_classification
  ADD COLUMN relay_sender text,
  ADD COLUMN relay_name text;
