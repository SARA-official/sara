-- W06-A1 expand: the physical person row owns lifecycle state. The historical
-- public.contact view is pinned by Schema V1 and is deliberately untouched.
ALTER TABLE public.person
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by uuid,
  ADD COLUMN purge_at timestamptz,
  ADD COLUMN purge_claim_owner text,
  ADD COLUMN purge_claim_until timestamptz,
  ADD COLUMN purge_retry_at timestamptz,
  ADD COLUMN purge_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN purge_last_error text,
  ADD CONSTRAINT person_lifecycle_pair CHECK (
    (deleted_at IS NULL AND deleted_by IS NULL AND purge_at IS NULL)
    OR (deleted_at IS NOT NULL AND deleted_by IS NOT NULL
        AND purge_at = deleted_at + interval '720 hours')
  ),
  ADD CONSTRAINT person_purge_attempts_nonnegative CHECK (purge_attempts >= 0);

CREATE INDEX person_lifecycle_due_idx
  ON public.person (purge_retry_at, purge_at, tenant_id, id)
  WHERE deleted_at IS NOT NULL;

-- The tombstone has no person FK: it survives physical purge. The fingerprint
-- is tenant-bound and contains no cleartext address. A restored contact removes
-- only its own fingerprints; purge keeps them for import suppression.
CREATE TABLE public.contact_lifecycle_tombstone (
  tenant_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  deleted_at timestamptz NOT NULL,
  purged_at timestamptz,
  PRIMARY KEY (tenant_id, contact_id),
  FOREIGN KEY (tenant_id) REFERENCES public.tenant(id)
);
CREATE TABLE public.contact_lifecycle_suppression (
  tenant_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  email_fingerprint text NOT NULL CHECK (email_fingerprint ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (tenant_id, contact_id, email_fingerprint),
  FOREIGN KEY (tenant_id, contact_id)
    REFERENCES public.contact_lifecycle_tombstone(tenant_id, contact_id) ON DELETE CASCADE
);
CREATE INDEX contact_lifecycle_tombstone_email_idx
  ON public.contact_lifecycle_suppression (tenant_id, email_fingerprint);
ALTER TABLE public.contact_lifecycle_tombstone OWNER TO sara_migration_admin;
ALTER TABLE public.contact_lifecycle_suppression OWNER TO sara_migration_admin;
ALTER TABLE public.contact_lifecycle_tombstone ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_lifecycle_tombstone FORCE ROW LEVEL SECURITY;
ALTER TABLE public.contact_lifecycle_suppression ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_lifecycle_suppression FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.contact_lifecycle_tombstone FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.contact_lifecycle_suppression FROM PUBLIC, anon, authenticated;
CREATE POLICY sara_app_tenant_isolation ON public.contact_lifecycle_tombstone
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
CREATE POLICY sara_app_tenant_isolation ON public.contact_lifecycle_suppression
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
GRANT SELECT, INSERT, UPDATE, DELETE ON public.contact_lifecycle_tombstone TO sara_app, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.contact_lifecycle_suppression TO sara_app, service_role;

-- The existing Heartbeat tick may arrive more often than hourly. This
-- singleton keeps the purge sweep cadence and lease durable across restarts.
CREATE TABLE public.contact_retention_schedule (
  id text PRIMARY KEY CHECK (id = 'contacts.purge'),
  next_due_at timestamptz NOT NULL,
  lease_owner text,
  lease_until timestamptz,
  last_success_at timestamptz,
  last_failed_at timestamptz
);
INSERT INTO public.contact_retention_schedule (id, next_due_at)
VALUES ('contacts.purge', now());
ALTER TABLE public.contact_retention_schedule OWNER TO sara_migration_admin;
ALTER TABLE public.contact_retention_schedule ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_retention_schedule FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.contact_retention_schedule FROM PUBLIC, anon, authenticated;
CREATE POLICY sara_app_platform_worker ON public.contact_retention_schedule
  FOR ALL TO sara_app
  USING (public.app_is_platform_admin())
  WITH CHECK (public.app_is_platform_admin());
GRANT SELECT, UPDATE ON public.contact_retention_schedule TO sara_app, service_role;

-- A task is an independent workspace record. The old cascade would erase the
-- whole task when a contact is purged. Detach its optional person reference.
ALTER TABLE public.task DROP CONSTRAINT task_person_id_fkey;
ALTER TABLE public.task ADD CONSTRAINT task_person_id_fkey
  FOREIGN KEY (person_id) REFERENCES public.person(id) ON DELETE SET NULL;

-- Immutable merge/review receipts may outlive a person. Their UUIDs resolve
-- against a tombstone after purge; retaining a physical FK would block purge.
ALTER TABLE public.contact_duplicate_decision
  DROP CONSTRAINT contact_duplicate_decision_source_id_fkey,
  DROP CONSTRAINT contact_duplicate_decision_target_id_fkey;
ALTER TABLE public.contact_merge_redirect
  DROP CONSTRAINT contact_merge_redirect_source_id_fkey,
  DROP CONSTRAINT contact_merge_redirect_target_id_fkey;
