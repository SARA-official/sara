-- Published connector definitions are immutable, versioned authority. Mutable
-- uconnector_recipe rows remain authoring input and are not executable pins.
CREATE TABLE public.connector_definition_revision (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_scope text NOT NULL,
  tenant_id uuid,
  connector_key text NOT NULL,
  version text NOT NULL,
  state text NOT NULL DEFAULT 'draft',
  manifest_json jsonb NOT NULL,
  content_hash text NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_by uuid,
  published_at timestamptz,
  CONSTRAINT connector_definition_revision_owner_scope_check
    CHECK (owner_scope IN ('platform', 'tenant')),
  CONSTRAINT connector_definition_revision_key_namespace_check
    CHECK (
      (owner_scope = 'platform'
        AND tenant_id IS NULL
        AND connector_key ~ '^[a-z][a-z0-9_.-]{0,127}$'
        AND left(connector_key, 7) <> 'custom.')
      OR
      (owner_scope = 'tenant'
        AND tenant_id IS NOT NULL
        AND left(connector_key, 7) = 'custom.'
        AND substring(connector_key FROM 8) ~ '^[a-z0-9][a-z0-9-]{0,62}$')
    ),
  CONSTRAINT connector_definition_revision_version_nonblank_check
    CHECK (version <> '' AND version = btrim(version)),
  CONSTRAINT connector_definition_revision_state_check
    CHECK (state IN ('draft', 'published', 'retired')),
  CONSTRAINT connector_definition_revision_manifest_object_check
    CHECK (jsonb_typeof(manifest_json) = 'object'),
  CONSTRAINT connector_definition_revision_hash_check
    CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT connector_definition_revision_publish_metadata_check
    CHECK (
      (state = 'draft' AND published_by IS NULL AND published_at IS NULL)
      OR (state IN ('published', 'retired') AND published_by IS NOT NULL AND published_at IS NOT NULL)
    ),
  CONSTRAINT connector_definition_revision_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE
);

ALTER TABLE public.connector_definition_revision OWNER TO sara_migration_admin;
ALTER TABLE public.connector_definition_revision ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.connector_definition_revision FORCE ROW LEVEL SECURITY;

-- Partial indexes give platform and tenant namespaces separate version keys;
-- the platform NULL tenant_id never weakens its uniqueness.
CREATE UNIQUE INDEX connector_definition_revision_platform_key_version_uq
  ON public.connector_definition_revision (connector_key, version)
  WHERE owner_scope = 'platform';

CREATE UNIQUE INDEX connector_definition_revision_tenant_key_version_uq
  ON public.connector_definition_revision (tenant_id, connector_key, version)
  WHERE owner_scope = 'tenant';

-- Published and retired revisions keep their content and identity unchanged.
-- A draft may be edited; publication freezes its manifest/hash and identity.
CREATE FUNCTION public.guard_connector_definition_revision_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
AS $function$
BEGIN
  IF (NEW.id, NEW.owner_scope, NEW.tenant_id, NEW.connector_key, NEW.version,
      NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.owner_scope, OLD.tenant_id, OLD.connector_key, OLD.version,
      OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'connector definition revision identity is immutable';
  END IF;

  IF OLD.state = 'retired' THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'retired connector definition revisions are immutable';
  END IF;

  IF OLD.state = 'published' THEN
    IF (NEW.manifest_json, NEW.content_hash, NEW.published_by, NEW.published_at)
       IS DISTINCT FROM
       (OLD.manifest_json, OLD.content_hash, OLD.published_by, OLD.published_at)
       OR NEW.state NOT IN ('published', 'retired') THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'published connector definition content is immutable';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.state = 'draft' AND NEW.state = 'draft'
     AND NEW.published_by IS NULL AND NEW.published_at IS NULL THEN
    RETURN NEW;
  END IF;

  IF OLD.state = 'draft' AND NEW.state = 'published'
     AND NEW.published_by IS NOT NULL AND NEW.published_at IS NOT NULL THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION USING ERRCODE = '23514',
    MESSAGE = 'connector definition revision lifecycle transition is invalid';
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_connector_definition_revision_update() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.guard_connector_definition_revision_update() TO sara_app;

CREATE TRIGGER connector_definition_revision_update_guard
BEFORE UPDATE ON public.connector_definition_revision
FOR EACH ROW EXECUTE FUNCTION public.guard_connector_definition_revision_update();

-- Resolve pins using the caller's tenant RLS context. A foreign tenant's
-- private revision is invisible here and therefore cannot be pinned.
CREATE FUNCTION public.guard_integration_account_definition_pin()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
AS $function$
DECLARE
  revision_owner_scope text;
  revision_tenant_id uuid;
  revision_state text;
  revision_connector_key text;
BEGIN
  IF NEW.connector_definition_revision_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND OLD.connector_definition_revision_id IS NOT DISTINCT FROM NEW.connector_definition_revision_id
     AND OLD.connector_key IS NOT DISTINCT FROM NEW.connector_key
     AND OLD.tenant_id = NEW.tenant_id THEN
    RETURN NEW;
  END IF;

  SELECT owner_scope, tenant_id, state, connector_key
    INTO revision_owner_scope, revision_tenant_id, revision_state, revision_connector_key
    FROM public.connector_definition_revision
    WHERE id = NEW.connector_definition_revision_id;

  IF NOT FOUND OR revision_state <> 'published' THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'integration account requires a visible published connector definition';
  END IF;

  IF revision_owner_scope = 'tenant'
     AND revision_tenant_id IS DISTINCT FROM NEW.tenant_id THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'tenant connector definition must match the integration account tenant';
  END IF;

  IF NEW.connector_key IS DISTINCT FROM revision_connector_key THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'integration account connector key must match its pinned definition';
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_integration_account_definition_pin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.guard_integration_account_definition_pin() TO sara_app;

ALTER TABLE public.integration_account
  ADD CONSTRAINT integration_account_definition_revision_fkey
  FOREIGN KEY (connector_definition_revision_id)
  REFERENCES public.connector_definition_revision(id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TRIGGER integration_account_definition_pin_guard
BEFORE INSERT OR UPDATE OF tenant_id, connector_key, connector_definition_revision_id
ON public.integration_account
FOR EACH ROW EXECUTE FUNCTION public.guard_integration_account_definition_pin();

-- Runtime can read platform releases and same-tenant definitions. Tenant
-- publishers can manage only their own rows; sara_app never writes platform
-- rows, regardless of its platform-admin GUC. The migration owner has a
-- separate platform-only policy and remains subject to FORCE RLS.
CREATE POLICY connector_definition_revision_sara_app_select
  ON public.connector_definition_revision FOR SELECT TO sara_app
  USING (
    (owner_scope = 'platform' AND (state IN ('published', 'retired') OR public.app_is_platform_admin()))
    OR (owner_scope = 'tenant' AND tenant_id = public.app_current_tenant_id())
  );

CREATE POLICY connector_definition_revision_sara_app_insert
  ON public.connector_definition_revision FOR INSERT TO sara_app
  WITH CHECK (
    owner_scope = 'tenant'
    AND tenant_id = public.app_current_tenant_id()
    AND (public.app_current_tenant_role() = 'admin' OR public.app_is_platform_admin())
  );

CREATE POLICY connector_definition_revision_sara_app_update
  ON public.connector_definition_revision FOR UPDATE TO sara_app
  USING (
    owner_scope = 'tenant'
    AND tenant_id = public.app_current_tenant_id()
    AND (public.app_current_tenant_role() = 'admin' OR public.app_is_platform_admin())
  )
  WITH CHECK (
    owner_scope = 'tenant'
    AND tenant_id = public.app_current_tenant_id()
    AND (public.app_current_tenant_role() = 'admin' OR public.app_is_platform_admin())
  );

CREATE POLICY connector_definition_revision_migration_platform
  ON public.connector_definition_revision FOR ALL TO sara_migration_admin
  USING (owner_scope = 'platform')
  WITH CHECK (owner_scope = 'platform');

GRANT SELECT, INSERT, UPDATE ON TABLE public.connector_definition_revision TO sara_app;
REVOKE ALL ON TABLE public.connector_definition_revision FROM PUBLIC;
