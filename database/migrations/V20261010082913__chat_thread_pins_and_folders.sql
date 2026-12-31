-- Per-reader pin and folder state for chat threads (SPEC §2 window sidebar, lane U2).
-- A conversation visible to the tenant (chat_threads.visibility = 'tenant') can be pinned or
-- filed differently by EACH member, so neither flag may live on chat_threads: the state is keyed
-- (tenant_id, user_id, thread_id). The per-(tenant,user) reader-state shape, the composite
-- natural primary key, the RLS predicate and the grant pair follow
-- V20261008235800__company_favourite.sql, the newest per-reader table in this chain.
-- Folders are per-member too (owner_user_id): one member's folders are not another's.
-- A reader can file a conversation only into a folder of his own: the folder reference is the
-- composite (tenant_id, user_id, folder_id) -> chat_thread_folder (tenant_id, owner_user_id, id).
-- A plain reference to the folder id would be checked without row-level security and would let a
-- member point at another member's folder.
-- Additive only: two new tables, three indexes, no change to any existing relation.
-- Verification after apply (run as a role that can read pg_catalog):
--   SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
--     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
--    WHERE n.nspname = 'public' AND c.relname IN ('chat_thread_folder','chat_thread_reader_state');
--   -- expect both rows: relrowsecurity = t, relforcerowsecurity = t
--   SELECT polname, polroles::regrole[]::text[] FROM pg_policy
--    WHERE polrelid IN ('public.chat_thread_folder'::regclass,'public.chat_thread_reader_state'::regclass);
--   -- expect one sara_app_tenant_isolation policy per table, role {sara_app}
--   SELECT grantee, privilege_type FROM information_schema.role_table_grants
--    WHERE table_name IN ('chat_thread_folder','chat_thread_reader_state') ORDER BY 1,2;
--   -- expect sara_app and service_role with SELECT/INSERT/UPDATE/DELETE, and no REVOKE ran
SET LOCAL lock_timeout = '2s';

CREATE TABLE public.chat_thread_folder (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  name text NOT NULL,
  position integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  deleted_by uuid,
  CONSTRAINT chat_thread_folder_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES public.tenant(id),
  CONSTRAINT chat_thread_folder_owner_key UNIQUE (tenant_id, owner_user_id, id),
  CONSTRAINT chat_thread_folder_position_check CHECK (position > 0),
  CONSTRAINT chat_thread_folder_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT chat_thread_folder_deleted_check CHECK ((deleted_at IS NULL) OR (deleted_by IS NOT NULL))
);

CREATE INDEX chat_thread_folder_owner_idx
  ON public.chat_thread_folder (tenant_id, owner_user_id, position)
  WHERE deleted_at IS NULL;

CREATE TABLE public.chat_thread_reader_state (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  thread_id uuid NOT NULL,
  pinned_at timestamptz,
  folder_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chat_thread_reader_state_pkey PRIMARY KEY (tenant_id, user_id, thread_id),
  CONSTRAINT chat_thread_reader_state_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES public.tenant(id),
  CONSTRAINT chat_thread_reader_state_thread_id_fkey
    FOREIGN KEY (thread_id) REFERENCES public.chat_threads(id) ON DELETE CASCADE,
  CONSTRAINT chat_thread_reader_state_folder_id_fkey
    FOREIGN KEY (tenant_id, user_id, folder_id)
    REFERENCES public.chat_thread_folder(tenant_id, owner_user_id, id)
    ON DELETE SET NULL (folder_id)
);

CREATE INDEX chat_thread_reader_state_folder_idx
  ON public.chat_thread_reader_state (tenant_id, user_id, folder_id)
  WHERE folder_id IS NOT NULL;

-- Referencing side of the thread foreign key: deleting a conversation removes its reader state
-- without scanning this table.
CREATE INDEX chat_thread_reader_state_thread_idx
  ON public.chat_thread_reader_state (thread_id);

ALTER TABLE public.chat_thread_folder OWNER TO sara_migration_admin;
ALTER TABLE public.chat_thread_reader_state OWNER TO sara_migration_admin;

ALTER TABLE public.chat_thread_folder ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_thread_folder FORCE ROW LEVEL SECURITY;
ALTER TABLE public.chat_thread_reader_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_thread_reader_state FORCE ROW LEVEL SECURITY;

CREATE POLICY sara_app_tenant_isolation ON public.chat_thread_folder
  TO sara_app
  USING (public.app_can_access_tenant(tenant_id) AND owner_user_id = public.app_current_user_id())
  WITH CHECK (public.app_can_access_tenant(tenant_id) AND owner_user_id = public.app_current_user_id());

CREATE POLICY sara_app_tenant_isolation ON public.chat_thread_reader_state
  TO sara_app
  USING (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id())
  WITH CHECK (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.chat_thread_folder TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.chat_thread_folder TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.chat_thread_reader_state TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.chat_thread_reader_state TO service_role;
