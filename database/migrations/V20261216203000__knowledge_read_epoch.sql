-- Server-generated HMACs bind the authorized view and request.
-- Only technical keys and progress counts are stored here. Publication is transactional.
SET LOCAL ROLE sara_migration_admin;
SET LOCAL search_path = pg_catalog, public, pg_temp;
CREATE TABLE public.knowledge_read_epoch_v1 (
  epoch uuid PRIMARY KEY, tenant_id uuid NOT NULL, workspace_key uuid NOT NULL,
  actor_id uuid NOT NULL, tenant_role text NOT NULL, scope_digest bytea NOT NULL CHECK(octet_length(scope_digest)=32),
  source_revision bigint NOT NULL, policy_revision bigint NOT NULL, format_version int NOT NULL,
  next_boundary timestamptz, ready boolean NOT NULL DEFAULT false,
  UNIQUE (tenant_id,workspace_key,actor_id,tenant_role,scope_digest,source_revision,policy_revision,format_version)
);
ALTER TABLE public.knowledge_read_epoch_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_read_epoch_v1 FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.knowledge_read_epoch_v1 FROM PUBLIC, anon, authenticated, service_role, sara_app;
CREATE POLICY writer ON public.knowledge_read_epoch_v1 TO sara_migration_admin USING (true) WITH CHECK(true);
CREATE POLICY reader ON public.knowledge_read_epoch_v1 FOR SELECT TO sara_app USING (
  ready AND tenant_id=(SELECT public.app_current_tenant_id())
  AND actor_id=(SELECT public.app_current_user_id())
  AND tenant_role=(SELECT public.app_current_tenant_role())
  AND NOT (SELECT public.app_is_platform_admin())
  AND encode(scope_digest,'hex')=current_setting('app.knowledge_scope_hash',true)
  AND (next_boundary IS NULL OR next_boundary>statement_timestamp())
  AND EXISTS (SELECT FROM public.user_roles u JOIN public.user_profiles p USING(tenant_id,user_id)
    WHERE u.tenant_id=knowledge_read_epoch_v1.tenant_id AND u.user_id=knowledge_read_epoch_v1.actor_id
      AND u.role=knowledge_read_epoch_v1.tenant_role AND p.is_active)
  AND EXISTS (SELECT FROM public.knowledge_delivery_revision r
    WHERE r.tenant_id=knowledge_read_epoch_v1.tenant_id AND r.workspace_key=knowledge_read_epoch_v1.workspace_key
      AND r.source_revision=knowledge_read_epoch_v1.source_revision AND r.index_revision=r.source_revision
      AND r.policy_revision=knowledge_read_epoch_v1.policy_revision AND r.format_version=knowledge_read_epoch_v1.format_version
      AND r.next_validity_change_at IS NOT DISTINCT FROM knowledge_read_epoch_v1.next_boundary)
);
GRANT SELECT ON public.knowledge_read_epoch_v1 TO sara_app;

CREATE TABLE public.knowledge_read_request_v1 (
  epoch uuid NOT NULL REFERENCES public.knowledge_read_epoch_v1(epoch) ON DELETE CASCADE,
  request_digest bytea NOT NULL CHECK (octet_length(request_digest) = 32),
  branch text NOT NULL,
  phase text NOT NULL,
  last_processed_input bytea,
  last_persisted_ordinal bigint NOT NULL DEFAULT 0 CHECK (last_persisted_ordinal >= 0),
  exact_total bigint CHECK (exact_total >= 0),
  checked_group_counts jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(checked_group_counts) = 'object'),
  complete boolean NOT NULL DEFAULT false,
  PRIMARY KEY (epoch, request_digest, branch),
  CHECK (NOT complete OR exact_total IS NOT NULL),
  CHECK (exact_total IS NULL OR last_persisted_ordinal <= exact_total)
);
ALTER TABLE public.knowledge_read_request_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_read_request_v1 FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.knowledge_read_request_v1 FROM PUBLIC, anon, authenticated, service_role, sara_app;
CREATE POLICY writer ON public.knowledge_read_request_v1 TO sara_migration_admin
  USING (true) WITH CHECK (true);
CREATE POLICY reader ON public.knowledge_read_request_v1 FOR SELECT TO sara_app USING (
  epoch IN (SELECT e.epoch FROM public.knowledge_read_epoch_v1 e)
  AND encode(request_digest, 'hex') = current_setting('app.knowledge_request_hash', true)
);
GRANT SELECT ON public.knowledge_read_request_v1 TO sara_app;

CREATE TABLE public.knowledge_read_order_v1 (
  epoch uuid NOT NULL REFERENCES public.knowledge_read_epoch_v1(epoch) ON DELETE CASCADE,
  request_digest bytea NOT NULL CHECK(octet_length(request_digest)=32),
  branch text NOT NULL, ordinal bigint NOT NULL CHECK(ordinal>0),
  row_key bigint NOT NULL, version_digest bytea NOT NULL CHECK(octet_length(version_digest)=32),
  PRIMARY KEY(epoch,request_digest,branch,ordinal),
  FOREIGN KEY (epoch, request_digest, branch)
    REFERENCES public.knowledge_read_request_v1(epoch, request_digest, branch) ON DELETE CASCADE,
  UNIQUE(epoch,request_digest,branch,row_key,version_digest)
);
ALTER TABLE public.knowledge_read_order_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_read_order_v1 FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.knowledge_read_order_v1 FROM PUBLIC, anon, authenticated, service_role, sara_app;
CREATE POLICY writer ON public.knowledge_read_order_v1 TO sara_migration_admin USING(true) WITH CHECK(true);
CREATE POLICY reader ON public.knowledge_read_order_v1 FOR SELECT TO sara_app USING (
  EXISTS (SELECT FROM public.knowledge_read_request_v1 r
    WHERE r.epoch = knowledge_read_order_v1.epoch
      AND r.request_digest = knowledge_read_order_v1.request_digest
      AND r.branch = knowledge_read_order_v1.branch AND r.complete)
);
GRANT SELECT ON public.knowledge_read_order_v1 TO sara_app;
