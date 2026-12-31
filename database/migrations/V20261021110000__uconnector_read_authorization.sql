-- Preserve existing read access; connections created after this migration require an opt-in.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.uconnector_connection
  ADD COLUMN reads_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN read_authorization_revision integer NOT NULL DEFAULT 0
    CHECK (read_authorization_revision >= 0);

ALTER TABLE public.uconnector_connection
  ALTER COLUMN reads_enabled SET DEFAULT false;

COMMENT ON COLUMN public.uconnector_connection.reads_enabled IS
  'Explicit connection read permission. Existing connections retain read access; new connections default off.';
COMMENT ON COLUMN public.uconnector_connection.read_authorization_revision IS
  'Compare-and-set revision for connection read permission.';
