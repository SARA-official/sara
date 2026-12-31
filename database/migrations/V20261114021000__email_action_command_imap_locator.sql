-- 8.43: freeze the verified stored IMAP identity at command acceptance; retain old command history.
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.email_action_command
  ADD COLUMN imap_locator jsonb;
ALTER TABLE public.email_action_command
  ADD CONSTRAINT email_action_command_imap_locator_check CHECK (
    imap_locator IS NULL OR (
      source_provider = 'imap'
      AND jsonb_typeof(imap_locator) = 'object'
      AND imap_locator ?& ARRAY['folder', 'uid', 'uidvalidity']
      AND jsonb_typeof(imap_locator->'folder') = 'string'
      AND length(imap_locator->>'folder') > 0
      AND jsonb_typeof(imap_locator->'uid') = 'number'
      AND (imap_locator->>'uid') ~ '^[1-9][0-9]{0,9}$'
      AND (imap_locator->>'uid')::numeric <= 4294967295
      AND jsonb_typeof(imap_locator->'uidvalidity') = 'string'
      AND (imap_locator->>'uidvalidity') ~ '^[1-9][0-9]{0,9}$'
      AND (imap_locator->>'uidvalidity')::numeric <= 4294967295
    )
  );
