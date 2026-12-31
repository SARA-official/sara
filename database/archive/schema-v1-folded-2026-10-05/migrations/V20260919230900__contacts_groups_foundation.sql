-- F-3 / M6: maintained contact groups (owner decision D5, 2026-09-19).
--
-- A group is a small, deliberately hand-maintained list of contacts: tenant-wide, with a named
-- owner, no smart filters and no derived membership. Nothing here computes a membership; every row
-- in `contact_group_membership` was put there by a person, and `added_by`/`added_at` record who and
-- when. Archiving a group keeps its membership as history; only a delete removes it.
--
-- Strictly additive: no existing table, column, policy, grant or index is changed. The RLS and
-- grant shape follows `V20260917180000__contacts_labels_preferences_foundation.sql` exactly —
-- tenant-scoped `sara_app` policies, owner `sara_migration_admin`, no access for PUBLIC/anon/
-- authenticated. Both tables are tenant-wide (not per user), so both take the plain tenant policy
-- that `contact_label` and `contact_label_membership` take.

CREATE TABLE public.contact_group (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  name_norm text NOT NULL CHECK (name_norm = lower(btrim(name))),
  description text CHECK (description IS NULL OR length(description) <= 2000),
  -- The person who maintains the list. Kept even after the group is archived, so a restore knows
  -- who owned it; an admin may hand a group to someone else.
  owner_user_id uuid NOT NULL,
  archived_at timestamptz,
  record_version integer NOT NULL DEFAULT 1 CHECK (record_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
-- One active group per name in a tenant; an archived group frees its name again.
CREATE UNIQUE INDEX contact_group_active_name_key ON public.contact_group (tenant_id, name_norm)
  WHERE archived_at IS NULL;
CREATE INDEX contact_group_order_idx ON public.contact_group (tenant_id, archived_at, name_norm, id);

CREATE TABLE public.contact_group_membership (
  tenant_id uuid NOT NULL,
  group_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  added_by uuid NOT NULL,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, group_id, contact_id),
  -- A foreign key is not row-security: both references carry the tenant, so a contact or a group
  -- of another tenant can never be named here.
  FOREIGN KEY (contact_id, tenant_id) REFERENCES public.person(id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, group_id) REFERENCES public.contact_group(tenant_id, id) ON DELETE CASCADE
);
-- "Which groups is this contact in" is the contact detail read; the primary key already serves
-- "who is in this group".
CREATE INDEX contact_group_membership_contact_idx
  ON public.contact_group_membership (tenant_id, contact_id, group_id);

ALTER TABLE public.contact_group OWNER TO sara_migration_admin;
ALTER TABLE public.contact_group_membership OWNER TO sara_migration_admin;

DO $$
DECLARE relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY['contact_group', 'contact_group_membership'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', relation_name);
    EXECUTE format('CREATE POLICY sara_app_tenant_isolation ON public.%I FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id)) WITH CHECK (public.app_can_access_tenant(tenant_id))', relation_name);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO sara_app, service_role', relation_name);
  END LOOP;
END $$;
