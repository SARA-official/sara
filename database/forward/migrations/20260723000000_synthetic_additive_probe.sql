CREATE TABLE public.sara_isolated_forward_migration_probe (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  applied_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp()
);

ALTER TABLE public.sara_isolated_forward_migration_probe
  OWNER TO sara_migration_admin;

REVOKE ALL ON TABLE public.sara_isolated_forward_migration_probe
FROM PUBLIC, anon, authenticated, sara_app;

ALTER TABLE public.sara_isolated_forward_migration_probe
  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sara_isolated_forward_migration_probe
  FORCE ROW LEVEL SECURITY;
