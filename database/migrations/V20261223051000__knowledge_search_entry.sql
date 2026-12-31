-- Search material is an actor-scoped accelerator. Candidate membership never
-- authorizes a disclosure. Readers still check lineage and the original source.
SET LOCAL ROLE sara_migration_admin;
SET LOCAL search_path = pg_catalog, public, pg_temp;

CREATE TABLE public.knowledge_search_projection (
  tenant_id uuid NOT NULL,
  workspace_key uuid NOT NULL,
  actor_id uuid NOT NULL,
  unit_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('text','part','question')),
  ordinal integer NOT NULL CHECK (ordinal >= 0 AND (kind <> 'text' OR ordinal = 0)),
  development boolean NOT NULL,
  label_key text NOT NULL,
  run_note boolean NOT NULL,
  source_hash bytea NOT NULL,
  head_id uuid NOT NULL,
  head_version bigint NOT NULL,
  chunk_id uuid,
  embedding_id uuid,
  body_digest bytea,
  terms tsvector,
  term_count integer,
  embedding public.halfvec(1536),
  coarse public.halfvec(512) GENERATED ALWAYS AS
    (public.subvector(embedding, 1, 512)::public.halfvec(512)) STORED,
  prepared_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id,workspace_key,actor_id,unit_id,kind,ordinal),
  FOREIGN KEY (tenant_id,workspace_key,unit_id)
    REFERENCES public.atomic_unit(tenant_id,workspace_key,id) ON DELETE CASCADE,
  CHECK ((kind='text' AND terms IS NOT NULL AND term_count IS NOT NULL)
    OR (kind<>'text' AND terms IS NULL AND term_count IS NULL AND embedding IS NOT NULL))
);
ALTER TABLE public.knowledge_search_projection ALTER COLUMN coarse SET STORAGE PLAIN;
ALTER TABLE public.knowledge_search_projection ALTER COLUMN embedding SET STORAGE EXTERNAL;
CREATE INDEX knowledge_search_projection_terms ON public.knowledge_search_projection USING gin(terms) WHERE kind='text';
CREATE INDEX knowledge_search_projection_unit ON public.knowledge_search_projection(tenant_id,workspace_key,unit_id);
ALTER TABLE public.knowledge_search_projection ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_search_projection FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.knowledge_search_projection FROM PUBLIC,anon,authenticated,service_role,sara_app;

-- Only the offline maintenance role and the scoring functions can touch the
-- projection. Resolve the effective actor from the transaction on every call.
CREATE FUNCTION public.knowledge_search_actor()
RETURNS TABLE(tenant_id uuid,workspace_key uuid,actor_id uuid)
LANGUAGE sql STABLE PARALLEL SAFE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $actor$
  SELECT r.tenant_id,'00000000-0000-0000-0000-000000000000'::uuid,r.user_id
  FROM public.user_roles r JOIN public.user_profiles p USING(tenant_id,user_id)
  WHERE r.tenant_id=(SELECT public.app_current_tenant_id())
    AND r.user_id=(SELECT public.app_current_user_id())
    AND r.role::text=(SELECT public.app_current_tenant_role())
    AND p.is_active AND NOT (SELECT public.app_is_platform_admin())
$actor$;
REVOKE ALL ON FUNCTION public.knowledge_search_actor() FROM PUBLIC,anon,authenticated,service_role,sara_app;
CREATE POLICY scoped_search ON public.knowledge_search_projection TO sara_migration_admin USING (
  (tenant_id,workspace_key,actor_id) IN (SELECT * FROM public.knowledge_search_actor())
);
