CREATE TABLE public.sara_database_baseline (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  manifest_schema TEXT NOT NULL,
  manifest_version INTEGER NOT NULL CHECK (manifest_version = 1),
  manifest_sha256 TEXT NOT NULL UNIQUE CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  schema_source_revision TEXT NOT NULL CHECK (schema_source_revision ~ '^[0-9a-f]{40}$'),
  schema_source_sha256 TEXT NOT NULL CHECK (schema_source_sha256 ~ '^[0-9a-f]{64}$'),
  runner_version TEXT NOT NULL,
  installation_identity TEXT NOT NULL CHECK (installation_identity = 'fresh-isolated'),
  installed_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp()
);

CREATE TABLE public.sara_schema_migration (
  migration_id TEXT PRIMARY KEY CHECK (migration_id ~ '^[0-9]{14}_[a-z0-9][a-z0-9_]*$'),
  sql_sha256 TEXT NOT NULL CHECK (sql_sha256 ~ '^[0-9a-f]{64}$'),
  baseline_manifest_sha256 TEXT NOT NULL REFERENCES public.sara_database_baseline(manifest_sha256),
  transaction_policy TEXT NOT NULL CHECK (transaction_policy = 'transactional'),
  runner_version TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp()
);

ALTER TABLE public.sara_database_baseline OWNER TO sara_migration_admin;
ALTER TABLE public.sara_schema_migration OWNER TO sara_migration_admin;

REVOKE ALL ON TABLE public.sara_database_baseline
FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.sara_schema_migration
FROM PUBLIC, anon, authenticated, sara_app;

GRANT SELECT, INSERT ON TABLE public.sara_database_baseline TO sara_migration_admin;
GRANT SELECT, INSERT ON TABLE public.sara_schema_migration TO sara_migration_admin;

ALTER TABLE public.sara_database_baseline ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sara_database_baseline FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sara_schema_migration ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sara_schema_migration FORCE ROW LEVEL SECURITY;

CREATE POLICY sara_database_baseline_migration_admin
ON public.sara_database_baseline
FOR ALL
TO sara_migration_admin
USING (TRUE)
WITH CHECK (TRUE);

CREATE POLICY sara_schema_migration_migration_admin
ON public.sara_schema_migration
FOR ALL
TO sara_migration_admin
USING (TRUE)
WITH CHECK (TRUE);
