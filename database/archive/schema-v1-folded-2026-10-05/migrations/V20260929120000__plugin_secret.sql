-- Migration version assigned by the Dev Master: V20260929120000.
--
-- PLG-L02 / PLAT-106 M4: per-installation plugin secrets. One row per (installation, declared
-- secret key) holding ONLY ciphertext produced by Core's general EncryptionService (pgcrypto,
-- versioned `sara-general:v1:<keyVersion>:` envelope or the legacy base64 payload). The database
-- never sees a key, so neither sara_app nor any reader of this table can recover a plaintext.
--
-- Mirrors PLAT-106 (V20260925010000__plugin_grants_epoch_settings.sql): fixed-plane public.plugin_*
-- relation owned by sara_migration_admin, ENABLE + FORCE RLS, direct tenant predicates without any
-- platform-admin or app_can_access_tenant bypass, deny-first ACLs followed by explicit sara_app
-- grants, ON DELETE RESTRICT foreign key, and public.plugin_audit as the only audit sink. Audit
-- names the key, never the ciphertext or a value.
--
-- Additive only: one new table, one trigger function, one trigger. Nothing existing changes.
--
-- Least privilege for sara_app:
--   * SELECT: members of the owning tenant (the runtime resolves a secret for an invocation of
--     that tenant's installation; the row is ciphertext only).
--   * INSERT / UPDATE (ciphertext, updated_by_actor_id, updated_at) / DELETE: the owning tenant's
--     admin role only. The key, tenant and installation of a row never change.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $plugin_secret_preflight$
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'plugin secret migration must run as sara_migration_admin, observed %',
      current_user
      USING ERRCODE = '42501';
  END IF;

  IF to_regprocedure('public.app_current_tenant_id()') IS NULL
    OR to_regprocedure('public.app_current_tenant_role()') IS NULL
    OR to_regclass('public.plugin_installation') IS NULL
    OR to_regclass('public.plugin_audit') IS NULL
    OR to_regclass('public.plugin_setting') IS NULL
  THEN
    RAISE EXCEPTION
      'plugin secret migration requires the W1-B control plane and PLAT-106 settings'
      USING ERRCODE = '42P01';
  END IF;
END
$plugin_secret_preflight$;

CREATE TABLE public.plugin_secret (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  secret_key text NOT NULL,
  ciphertext text NOT NULL,
  created_by_actor_id text NOT NULL,
  updated_by_actor_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plugin_secret_installation_fkey
    FOREIGN KEY (tenant_id, installation_id)
    REFERENCES public.plugin_installation(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT plugin_secret_key_unique UNIQUE (tenant_id, installation_id, secret_key),
  -- Same shape as the manifest's secret declaration key.
  CONSTRAINT plugin_secret_key_check
    CHECK (secret_key ~ '^[A-Z][A-Z0-9_]+$' AND char_length(secret_key) <= 160),
  -- Ciphertext shape only: the versioned general envelope or a bare base64 pgcrypto payload.
  -- A pgp_sym_encrypt payload is never shorter than 40 base64 characters.
  CONSTRAINT plugin_secret_ciphertext_check
    CHECK (
      char_length(ciphertext) BETWEEN 40 AND 32768
      AND ciphertext ~ '^(sara-general:v1:[A-Za-z0-9][A-Za-z0-9._-]{0,63}:)?[A-Za-z0-9+/]+={0,2}$'
    ),
  CONSTRAINT plugin_secret_created_actor_check
    CHECK (char_length(created_by_actor_id) BETWEEN 1 AND 200),
  CONSTRAINT plugin_secret_updated_actor_check
    CHECK (char_length(updated_by_actor_id) BETWEEN 1 AND 200)
);

ALTER TABLE public.plugin_secret OWNER TO sara_migration_admin;

ALTER TABLE public.plugin_secret ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plugin_secret FORCE ROW LEVEL SECURITY;

-- Deny first. Table-level revokes remove column grants too, so every positive grant follows them.
REVOKE ALL ON TABLE public.plugin_secret
FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;

GRANT SELECT, INSERT, DELETE ON TABLE public.plugin_secret TO sara_app;
GRANT UPDATE (ciphertext, updated_by_actor_id, updated_at)
  ON TABLE public.plugin_secret TO sara_app;

CREATE POLICY sara_app_plugin_secret_select ON public.plugin_secret
  FOR SELECT TO sara_app
  USING (tenant_id = public.app_current_tenant_id());
CREATE POLICY sara_app_plugin_secret_insert ON public.plugin_secret
  FOR INSERT TO sara_app
  WITH CHECK (
    tenant_id = public.app_current_tenant_id()
    AND public.app_current_tenant_role() = 'admin'
  );
CREATE POLICY sara_app_plugin_secret_update ON public.plugin_secret
  FOR UPDATE TO sara_app
  USING (
    tenant_id = public.app_current_tenant_id()
    AND public.app_current_tenant_role() = 'admin'
  )
  WITH CHECK (
    tenant_id = public.app_current_tenant_id()
    AND public.app_current_tenant_role() = 'admin'
  );
CREATE POLICY sara_app_plugin_secret_delete ON public.plugin_secret
  FOR DELETE TO sara_app
  USING (
    tenant_id = public.app_current_tenant_id()
    AND public.app_current_tenant_role() = 'admin'
  );

-- SECURITY INVOKER on purpose (as PLAT-106): the audit insert runs under the caller's own tenant
-- policies. The row names the key only; ciphertext is never copied into audit.
CREATE FUNCTION public.plugin_secret_record()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $plugin_secret_record$
DECLARE
  subject public.plugin_secret%ROWTYPE;
  installation_plugin_id uuid;
  audit_operation text;
  audit_actor text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    subject := OLD;
    audit_operation := 'secret.delete';
    audit_actor := COALESCE(NULLIF(current_setting('app.actor_id', true), ''), OLD.updated_by_actor_id);
  ELSE
    subject := NEW;
    audit_operation := 'secret.set';
    audit_actor := NEW.updated_by_actor_id;
  END IF;

  SELECT installation.plugin_id
    INTO installation_plugin_id
    FROM public.plugin_installation AS installation
   WHERE installation.tenant_id = subject.tenant_id
     AND installation.id = subject.installation_id;

  INSERT INTO public.plugin_audit
    (tenant_id, installation_id, plugin_id, operation, result, actor_type, actor_id,
     subject_type, subject_id, correlation_id, request_id, after_json)
  VALUES
    (subject.tenant_id, subject.installation_id, installation_plugin_id, audit_operation,
     'succeeded', 'user', audit_actor, 'plugin_secret', subject.id::text,
     COALESCE(NULLIF(current_setting('app.correlation_id', true), '')::uuid, gen_random_uuid()),
     NULLIF(current_setting('app.request_id', true), ''),
     jsonb_build_object('key', subject.secret_key, 'replaced', TG_OP = 'UPDATE'));
  RETURN NULL;
END
$plugin_secret_record$;

ALTER FUNCTION public.plugin_secret_record() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.plugin_secret_record()
FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;

CREATE TRIGGER plugin_secret_record
  AFTER INSERT OR UPDATE OR DELETE ON public.plugin_secret
  FOR EACH ROW EXECUTE FUNCTION public.plugin_secret_record();
