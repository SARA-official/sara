-- Guest access: an account of its own for an AI employee with an external program (Astra, Claude,
-- DeepSeek, Qwen), later also for a person. The account acts under its own name; whose data it
-- works with and what it may do for the main user is said here.
-- Additive. The running older release never reads or writes this table.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

CREATE TABLE public.guest_access (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant (id) ON DELETE CASCADE,
  account_user_id uuid NOT NULL UNIQUE,
  main_user_id uuid NOT NULL,
  agent_id uuid,
  name text NOT NULL CHECK (name ~ '[^[:space:]]'),
  active boolean NOT NULL DEFAULT true,
  sees text NOT NULL DEFAULT 'shared' CHECK (sees IN ('main_user', 'shared')),
  send_mail text NOT NULL DEFAULT 'never' CHECK (send_mail IN ('never', 'own_addresses', 'all')),
  decide boolean NOT NULL DEFAULT false,
  external_login boolean NOT NULL DEFAULT false,
  key_sha256 text UNIQUE CHECK (key_sha256 ~ '^[0-9a-f]{64}$'),
  key_created_at timestamptz,
  sessions_valid_from timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT guest_access_agent_uq UNIQUE (tenant_id, agent_id),
  CONSTRAINT guest_access_not_himself_check CHECK (account_user_id <> main_user_id),
  -- Without the employee the account stays a guest; it never becomes an ordinary member.
  CONSTRAINT guest_access_agent_fk FOREIGN KEY (tenant_id, agent_id)
    REFERENCES public.agent (tenant_id, id) ON DELETE SET NULL (agent_id)
);
COMMENT ON TABLE public.guest_access IS 'Accounts that act for somebody else, and what they may do. agent_id NULL: a person.';
COMMENT ON COLUMN public.guest_access.account_user_id IS 'The account of the guest at the auth server; it says who acts.';
COMMENT ON COLUMN public.guest_access.main_user_id IS 'The user who gave the access and alone changes it.';
COMMENT ON COLUMN public.guest_access.sees IS 'main_user: works with the data of the main user; shared: only what the workspace shares.';
COMMENT ON COLUMN public.guest_access.external_login IS 'The key also opens SARA from outside the server; otherwise only on the server itself.';
COMMENT ON COLUMN public.guest_access.key_sha256 IS 'Hash of the access key. The key itself is shown once and stored nowhere.';
COMMENT ON COLUMN public.guest_access.sessions_valid_from IS 'Sessions from before are over: new key, key revoked, access or outside use switched off.';

-- Every exchange of a key for a session: when and from where.
CREATE TABLE public.guest_sign_in (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant (id) ON DELETE CASCADE,
  guest_access_id uuid NOT NULL REFERENCES public.guest_access (id) ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT now(),
  origin text NOT NULL CHECK (origin IN ('server', 'outside')),
  address text,
  user_agent text
);
CREATE INDEX guest_sign_in_latest_idx ON public.guest_sign_in (guest_access_id, at DESC);
CREATE INDEX guest_sign_in_tenant_idx ON public.guest_sign_in (tenant_id);

ALTER TABLE public.guest_access OWNER TO sara_migration_admin;
ALTER TABLE public.guest_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.guest_access FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.guest_access FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT, INSERT, UPDATE ON public.guest_access TO sara_app;
ALTER TABLE public.guest_sign_in OWNER TO sara_migration_admin;
ALTER TABLE public.guest_sign_in ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.guest_sign_in FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.guest_sign_in FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT, INSERT ON public.guest_sign_in TO sara_app;
CREATE POLICY guest_sign_in_tenant ON public.guest_sign_in TO sara_app
  USING (tenant_id = (SELECT public.app_current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT public.app_current_tenant_id()));
CREATE POLICY guest_access_tenant ON public.guest_access TO sara_app
  USING (tenant_id = (SELECT public.app_current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT public.app_current_tenant_id()));
-- The sign-in check reads the row before a tenant is chosen.
CREATE POLICY guest_access_self ON public.guest_access FOR SELECT TO sara_app
  USING (account_user_id = (SELECT public.app_current_user_id()));

-- A key names its guest before any tenant is known. Only the exact hash finds a row.
CREATE POLICY guest_access_key_lookup ON public.guest_access FOR SELECT TO sara_migration_admin USING (true);
CREATE FUNCTION public.guest_access_by_key_v1(p_key_sha256 text)
RETURNS TABLE (id uuid, tenant_id uuid, account_user_id uuid, main_user_id uuid, agent_id uuid, name text, external_login boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $key$
  SELECT g.id, g.tenant_id, g.account_user_id, g.main_user_id, g.agent_id, g.name, g.external_login
  FROM public.guest_access g WHERE g.key_sha256 = p_key_sha256 AND g.active
$key$;
ALTER FUNCTION public.guest_access_by_key_v1(text) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.guest_access_by_key_v1(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.guest_access_by_key_v1(text) TO sara_app;

-- Core keeps the access facts of a user for some seconds in every process. A change here drops
-- them everywhere at once.
CREATE FUNCTION public.guest_access_changed_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $changed$
BEGIN
  PERFORM pg_catalog.pg_notify('sara_guest_access_changed', NEW.account_user_id::text);
  RETURN NULL;
END
$changed$;
ALTER FUNCTION public.guest_access_changed_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.guest_access_changed_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER guest_access_changed AFTER INSERT OR UPDATE ON public.guest_access
  FOR EACH ROW EXECUTE FUNCTION public.guest_access_changed_v1();
