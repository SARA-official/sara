-- PPW-102 / Pages-Presentation Wave 1, migration train 13, slot 2 of 3 (100 s apart, precheck
-- history: a same-second version collision already happened once).
-- FINAL VERSION PENDING TRAIN 11-12 REBASE per dev-master condition.
--
-- Rendered-output binding and typed artifact relations. `artifact_output` binds one (format, role)
-- slot of one revision to an asset version and its byte digest; `artifact_relation` records typed,
-- dedupable edges (spec/05:53) between revisions and message parts / task results / revisions.
--
-- Strictly additive: creates only public.artifact_output and public.artifact_relation; nothing
-- existing is altered and no row is written. RLS/grant shape as in
-- V20260928180000__artifact_identity_instance_and_revision_v1.sql (which this migration requires to
-- have been applied) — deny-first, sara_app-only, owner-private, children authorized over the
-- parent chain (V20260918040000:93-101), FORCE RLS, owner sara_migration_admin.
--
-- WHY asset_version_id IS A WEAK REFERENCE HERE: assets/asset_versions are owned by postgres and
-- carry no (tenant_id, id) unique target (schema.sql:25806, 25822; ppw-102 mapping §2 "Output");
-- sara_migration_admin (NOBYPASSRLS, platform-and-roles.sql:161-166) holds no SELECT on them, so a
-- hard FK could not be RI-checked by the referencing owner. Tenant consistency is enforced in the
-- service over artifact_instance.owner_user_id (mapping §2 binding), and chat_message_attachments
-- is the direct precedent for an FK-less ref_id onto exactly these tables (schema.sql:13977-13993).
-- The upgrade path is the separately approved Change Request (additive UNIQUE(tenant_id,id) +
-- GRANT SELECT + follow-up composite FK), never this additive train.
--
-- The relation ends are weak references BY DESIGN: only an artifact_revision end can be anchored at
-- all today, so the table requires at least one revision end (structural CHECK + policy). The rows
-- carry NO GRANT SEMANTICS: they are provenance/dedup edges; sharing or visibility decisions read
-- artifact_instance ownership, never this table (see COMMENT).

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

DO $artifact_binding_preflight$
DECLARE
  expected_constraint TEXT;
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'Artifact binding preflight failed: executing role is %, expected sara_migration_admin',
      current_user
      USING ERRCODE = '42501';
  END IF;

  IF to_regprocedure('public.app_can_access_tenant(uuid)') IS NULL
    OR to_regprocedure('public.app_current_user_id()') IS NULL
  THEN
    RAISE EXCEPTION
      'Artifact binding preflight failed: the tenant/user security authority is missing'
      USING ERRCODE = '42883';
  END IF;

  IF to_regclass('public.artifact_instance') IS NULL OR to_regclass('public.artifact_revision') IS NULL THEN
    RAISE EXCEPTION
      'Artifact binding preflight failed: V20260928180000 has not been applied (artifact_instance/artifact_revision missing)'
      USING ERRCODE = '42P01';
  END IF;

  -- Measure the composite FK targets added one slot earlier (pattern V20260925000000:87-113).
  FOREACH expected_constraint IN ARRAY ARRAY[
    'artifact_instance_tenant_id_id_unique',
    'artifact_revision_tenant_id_id_unique',
    'artifact_revision_membership_unique'
  ]
  LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_constraint AS constraint_record
      WHERE constraint_record.conname = expected_constraint
        AND constraint_record.contype = 'u'
        AND constraint_record.convalidated
    ) THEN
      RAISE EXCEPTION
        'Artifact binding preflight failed: target unique % is missing or not validated',
        expected_constraint
        USING ERRCODE = '55000';
    END IF;
  END LOOP;

  IF (
    SELECT count(*)
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid IN ('public.artifact_instance'::regclass, 'public.artifact_revision'::regclass)
      AND pg_catalog.pg_get_userbyid(relation.relowner) = 'sara_migration_admin'
  ) <> 2 THEN
    RAISE EXCEPTION
      'Artifact binding preflight failed: an artifact parent is not owned by sara_migration_admin'
      USING ERRCODE = '42501';
  END IF;

  IF to_regclass('public.artifact_output') IS NOT NULL OR to_regclass('public.artifact_relation') IS NOT NULL THEN
    RAISE EXCEPTION
      'Artifact binding preflight failed: an artifact_output/artifact_relation already exists with an unexpected shape'
      USING ERRCODE = '55000';
  END IF;
END
$artifact_binding_preflight$;

CREATE TABLE public.artifact_output (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  format text NOT NULL,
  -- Open slot vocabulary within one revision+format pair (e.g. primary, thumbnail, preview);
  -- service-owned label, like board_view_config visibility is Core-owned.
  role text NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  -- Weak reference, see header: asset_versions has no tenant composite target in this train.
  asset_version_id uuid,
  byte_sha256 text,
  mime text,
  size_bytes bigint,
  evidence_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT artifact_output_pkey PRIMARY KEY (id),
  CONSTRAINT artifact_output_tenant_id_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT artifact_output_revision_slot_unique UNIQUE (tenant_id, revision_id, format, role),
  CONSTRAINT artifact_output_revision_tenant_fkey
    FOREIGN KEY (tenant_id, revision_id)
    REFERENCES public.artifact_revision (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT artifact_output_format_check
    CHECK (format IN ('svg', 'png', 'pdf', 'docx', 'pptx')),
  CONSTRAINT artifact_output_role_check
    CHECK (role = btrim(role) AND length(role) BETWEEN 1 AND 80),
  CONSTRAINT artifact_output_state_check
    CHECK (state IN ('pending', 'ready', 'failed', 'retired')),
  CONSTRAINT artifact_output_byte_sha256_check
    CHECK (byte_sha256 IS NULL OR byte_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT artifact_output_mime_check
    CHECK (mime IS NULL OR (mime = btrim(mime) AND length(mime) BETWEEN 1 AND 200)),
  CONSTRAINT artifact_output_size_check
    CHECK (size_bytes IS NULL OR size_bytes > 0),
  CONSTRAINT artifact_output_evidence_object_check
    CHECK (jsonb_typeof(evidence_json) = 'object'),
  CONSTRAINT artifact_output_state_shape_check
    CHECK ((state = 'ready' AND asset_version_id IS NOT NULL AND byte_sha256 IS NOT NULL
              AND mime IS NOT NULL AND size_bytes IS NOT NULL)
      OR (state IN ('pending', 'failed') AND asset_version_id IS NULL AND byte_sha256 IS NULL
            AND mime IS NULL AND size_bytes IS NULL)
      OR (state = 'retired' AND asset_version_id IS NOT NULL AND byte_sha256 IS NOT NULL))
);

CREATE INDEX artifact_output_revision_idx
  ON public.artifact_output (tenant_id, revision_id, format, role);

CREATE TABLE public.artifact_relation (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  from_kind text NOT NULL,
  from_id uuid NOT NULL,
  to_kind text NOT NULL,
  to_id uuid NOT NULL,
  -- PPW-101 review finding (C): the contract's dedupe identity is (message/turn, tool_call,
  -- artifact_revision) (spec/05:53). Edges that carry a message_part end MUST persist the
  -- causative tool_call id so the triple is provable, not inferred from id encoding.
  causative_tool_call_id uuid NULL,
  -- Open relation vocabulary owned by the PPW-102 contract: renders_from, attached_to,
  -- deduplicates, supersedes, ...; no CHECK list so the vocabulary does not become a live-table
  -- DROP+ADD decision later.
  relation_type text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT artifact_relation_pkey PRIMARY KEY (id),
  CONSTRAINT artifact_relation_tenant_id_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT artifact_relation_edge_unique
    UNIQUE (tenant_id, from_kind, from_id, to_kind, to_id, causative_tool_call_id),
  CONSTRAINT artifact_relation_from_kind_check
    CHECK (from_kind IN ('artifact_revision', 'message_part', 'task_result')),
  CONSTRAINT artifact_relation_to_kind_check
    CHECK (to_kind IN ('artifact_revision', 'message_part', 'task_result')),
  -- At least one end is an artifact_revision: that is the only end this train can anchor in a
  -- tenant-owned parent, so the owner policy below is total — every visible edge has a provable
  -- owner. The other end is a weak reference (chat_message_attachments.ref_id precedent,
  -- schema.sql:13982).
  CONSTRAINT artifact_relation_revision_anchored_check
    CHECK (from_kind = 'artifact_revision' OR to_kind = 'artifact_revision'),
  CONSTRAINT artifact_relation_message_part_tool_call_check
    CHECK (
      (from_kind = 'message_part' OR to_kind = 'message_part')
        = (causative_tool_call_id IS NOT NULL)
    ),
  CONSTRAINT artifact_relation_no_self_loop_check
    CHECK (NOT (from_kind = to_kind AND from_id = to_id)),
  CONSTRAINT artifact_relation_type_check
    CHECK (relation_type = btrim(relation_type) AND length(relation_type) BETWEEN 1 AND 80)
);

CREATE INDEX artifact_relation_reverse_idx
  ON public.artifact_relation (tenant_id, to_kind, to_id, from_kind, from_id);

ALTER TABLE public.artifact_output OWNER TO sara_migration_admin;
ALTER TABLE public.artifact_relation OWNER TO sara_migration_admin;

COMMENT ON TABLE public.artifact_output IS
  'PPW-102: (format, role) output slot of one artifact revision; bytes live in assets/asset_versions (no second byte layer); asset_version_id is a documented weak reference until the composite-unique CR lands; append-only identity, status-only runtime updates.';
COMMENT ON TABLE public.artifact_relation IS
  'PPW-102 dedup/provenance edges between an artifact revision and message parts, task results or another revision. These rows carry NO grant semantics: an edge never shares, publishes or authorizes anything; visibility always resolves through artifact_instance.owner_user_id.';
COMMENT ON COLUMN public.artifact_output.asset_version_id IS
  'Weak reference to public.asset_versions(id): tenant consistency is enforced in the service over the instance owner (ppw-102 mapping §2); hard FK is the follow-up of the separately approved CR, not this train.';

DO $artifact_binding_rls$
DECLARE
  relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY['artifact_output', 'artifact_relation'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', relation_name);
    EXECUTE format(
      'REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated, service_role, sara_app',
      relation_name
    );
  END LOOP;
END
$artifact_binding_rls$;

-- Output: child of a child; reach the owner over revision -> instance in one correlated EXISTS.
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.artifact_output;
CREATE POLICY sara_app_tenant_isolation ON public.artifact_output
  FOR ALL TO sara_app
  USING (EXISTS (
    SELECT 1
    FROM public.artifact_revision parent_revision
    JOIN public.artifact_instance parent_instance
      ON parent_instance.tenant_id = parent_revision.tenant_id
     AND parent_instance.id = parent_revision.artifact_id
    WHERE parent_revision.tenant_id = artifact_output.tenant_id
      AND parent_revision.id = artifact_output.revision_id
      AND public.app_can_access_tenant(parent_instance.tenant_id)
      AND parent_instance.owner_user_id = public.app_current_user_id()
  ))
  WITH CHECK (EXISTS (
    SELECT 1
    FROM public.artifact_revision parent_revision
    JOIN public.artifact_instance parent_instance
      ON parent_instance.tenant_id = parent_revision.tenant_id
     AND parent_instance.id = parent_revision.artifact_id
    WHERE parent_revision.tenant_id = artifact_output.tenant_id
      AND parent_revision.id = artifact_output.revision_id
      AND public.app_can_access_tenant(parent_instance.tenant_id)
      AND parent_instance.owner_user_id = public.app_current_user_id()
  ));

-- Relation: every revision end named by the row must belong to an instance the caller owns, so an
-- edge can never cross owners even though its ends are weak references.
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.artifact_relation;
CREATE POLICY sara_app_tenant_isolation ON public.artifact_relation
  FOR ALL TO sara_app
  USING ((
    from_kind <> 'artifact_revision' OR EXISTS (
      SELECT 1
      FROM public.artifact_revision anchor_revision
      JOIN public.artifact_instance anchor_instance
        ON anchor_instance.tenant_id = anchor_revision.tenant_id
       AND anchor_instance.id = anchor_revision.artifact_id
      WHERE anchor_revision.tenant_id = artifact_relation.tenant_id
        AND anchor_revision.id = artifact_relation.from_id
        AND public.app_can_access_tenant(anchor_instance.tenant_id)
        AND anchor_instance.owner_user_id = public.app_current_user_id()
    )
  ) AND (
    to_kind <> 'artifact_revision' OR EXISTS (
      SELECT 1
      FROM public.artifact_revision anchor_revision
      JOIN public.artifact_instance anchor_instance
        ON anchor_instance.tenant_id = anchor_revision.tenant_id
       AND anchor_instance.id = anchor_revision.artifact_id
      WHERE anchor_revision.tenant_id = artifact_relation.tenant_id
        AND anchor_revision.id = artifact_relation.to_id
        AND public.app_can_access_tenant(anchor_instance.tenant_id)
        AND anchor_instance.owner_user_id = public.app_current_user_id()
    )
  ))
  WITH CHECK ((
    from_kind <> 'artifact_revision' OR EXISTS (
      SELECT 1
      FROM public.artifact_revision anchor_revision
      JOIN public.artifact_instance anchor_instance
        ON anchor_instance.tenant_id = anchor_revision.tenant_id
       AND anchor_instance.id = anchor_revision.artifact_id
      WHERE anchor_revision.tenant_id = artifact_relation.tenant_id
        AND anchor_revision.id = artifact_relation.from_id
        AND public.app_can_access_tenant(anchor_instance.tenant_id)
        AND anchor_instance.owner_user_id = public.app_current_user_id()
    )
  ) AND (
    to_kind <> 'artifact_revision' OR EXISTS (
      SELECT 1
      FROM public.artifact_revision anchor_revision
      JOIN public.artifact_instance anchor_instance
        ON anchor_instance.tenant_id = anchor_revision.tenant_id
       AND anchor_instance.id = anchor_revision.artifact_id
      WHERE anchor_revision.tenant_id = artifact_relation.tenant_id
        AND anchor_revision.id = artifact_relation.to_id
        AND public.app_can_access_tenant(anchor_instance.tenant_id)
        AND anchor_instance.owner_user_id = public.app_current_user_id()
    )
  ));

-- Output: append-only INSERT + SELECT (V20260925010000:193-199) plus UPDATE restricted to the
-- status/binding columns — identity (id, tenant_id, revision_id, format, role, created_at) is not
-- grantable and therefore not writable. A byte swap retires -> re-binds the SAME slot row.
GRANT SELECT, INSERT ON TABLE public.artifact_output TO sara_app;
GRANT UPDATE (state, asset_version_id, byte_sha256, mime, size_bytes, evidence_json, updated_at)
  ON TABLE public.artifact_output TO sara_app;
-- Relation rows are mutable edges (a wrongly typed edge is corrected in place), tenant-scoped only
-- by the owner policy above.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.artifact_relation TO sara_app;

DO $artifact_binding_postcheck$
DECLARE
  observed INTEGER;
BEGIN
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_class AS relation
  WHERE relation.oid IN ('public.artifact_output'::regclass, 'public.artifact_relation'::regclass)
    AND relation.relrowsecurity
    AND relation.relforcerowsecurity
    AND pg_catalog.pg_get_userbyid(relation.relowner) = 'sara_migration_admin';
  IF observed <> 2 THEN
    RAISE EXCEPTION 'Artifact binding postcheck failed: % of 2 tables are owner-and-forced', observed
      USING ERRCODE = '55000';
  END IF;

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_policy AS policy
  WHERE policy.polrelid IN ('public.artifact_output'::regclass, 'public.artifact_relation'::regclass)
    AND policy.polname = 'sara_app_tenant_isolation';
  IF observed <> 2 THEN
    RAISE EXCEPTION 'Artifact binding postcheck failed: % isolation policies, expected 2', observed
      USING ERRCODE = '55000';
  END IF;

  -- Append-only identity on output; no asset_versions FK was created (weak reference is the reviewed
  -- deviation until the CR path).
  IF NOT pg_catalog.has_table_privilege('sara_app', 'public.artifact_output', 'INSERT')
    OR pg_catalog.has_table_privilege('sara_app', 'public.artifact_output', 'DELETE')
    OR NOT pg_catalog.has_column_privilege('sara_app', 'public.artifact_output', 'state', 'UPDATE')
    OR pg_catalog.has_column_privilege('sara_app', 'public.artifact_output', 'revision_id', 'UPDATE')
    OR pg_catalog.has_column_privilege('sara_app', 'public.artifact_output', 'format', 'UPDATE')
    OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint
      WHERE conrelid = 'public.artifact_output'::regclass AND contype = 'f'
        AND confrelid = 'public.asset_versions'::regclass
    )
  THEN
    RAISE EXCEPTION 'Artifact binding postcheck failed: output grants or FK shape differ from the reviewed design'
      USING ERRCODE = '55000';
  END IF;
END
$artifact_binding_postcheck$;
