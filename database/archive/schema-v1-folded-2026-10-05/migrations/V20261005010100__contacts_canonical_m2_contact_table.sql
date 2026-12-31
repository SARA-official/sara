-- Contact canonical, step M2: public.contact becomes the physical table; public.person the view.
--
-- Until now public.person was the table and public.contact a security-invoker view over it, pinned
-- as a postgres-owned view by database/schema-v1/verify.sql. Decision E7b (ii), ledger event
-- evt_3dd59e702bb846ca92e25efbcd0a0b5d: once this version is in the Flyway history, the
-- registered-phase verifier replaces verify.sql's runtime boundary block with
-- scripts/db-v1/verify-runtime-boundary-contact-table.sql (scripts/db-v1/lib.mjs); verify.sql and
-- the rest of the baseline package stay byte-identical.
--
-- Precondition, converged by scripts/db-v1/cli.mjs before Flyway starts: public.contact is owned
-- by sara_migration_admin. Only an owner may drop a view, and the baseline ownership transfer
-- leaves this one with postgres on purpose. migrate refuses (CONTACT_VIEW_OWNER_REQUIRED) and names
-- the one statement an administrator runs if it is not; the preflight below re-checks it.
--
--   * DROP VIEW public.contact; RENAME public.person TO contact. RENAME keeps the OID, so RLS, FORCE
--     RLS, both policies, the record-version and updated_at triggers, every index and constraint,
--     all 27 foreign keys that point at it, contact_identity_v2 (which selects from it) and every
--     table- and column-level grant move with it. No table REVOKE is issued.
--   * CREATE public.person again as a security_invoker view over every column, so code and the
--     eight plpgsql guard functions that still say public.person (late-bound) keep working,
--     including INSERT/UPDATE/DELETE, ON CONFLICT and RETURNING. RLS applies for the invoker.
--   * The view gets exactly the table's ACL; the table gets back whatever the dropped view granted.
--
-- No row is written, deleted or rewritten.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

DO $contacts_canonical_m2_preflight$
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION 'contacts canonical M2: executing role is %, expected sara_migration_admin',
      current_user USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS relation
     WHERE relation.oid = pg_catalog.to_regclass('public.person')
       AND relation.relkind = 'r' AND relation.relrowsecurity AND relation.relforcerowsecurity
       AND pg_catalog.pg_get_userbyid(relation.relowner) = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'contacts canonical M2: public.person is not the sara_migration_admin-owned table with RLS and FORCE RLS this migration expects';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS relation
     WHERE relation.oid = pg_catalog.to_regclass('public.contact')
       AND relation.relkind = 'v'
       AND pg_catalog.pg_get_userbyid(relation.relowner) = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'contacts canonical M2: public.contact must be a view owned by sara_migration_admin; run, once, as an administrator: ALTER VIEW public.contact OWNER TO sara_migration_admin;'
      USING ERRCODE = '42501';
  END IF;
  -- The compatibility view below lists the columns by name. A cluster whose table has drifted from
  -- the migrated shape must stop here rather than lose a column behind the old name.
  IF (
    SELECT pg_catalog.array_agg(attribute.attname::TEXT ORDER BY attribute.attname)
      FROM pg_catalog.pg_attribute AS attribute
     WHERE attribute.attrelid = 'public.person'::pg_catalog.regclass
       AND attribute.attnum > 0 AND NOT attribute.attisdropped
  ) IS DISTINCT FROM ARRAY[
    'avatar_content_type', 'avatar_storage_bucket', 'avatar_storage_path', 'avatar_uploaded_at',
    'avatar_url', 'contacts', 'created_at', 'deleted_at', 'deleted_by', 'first_name', 'formality',
    'gender', 'id', 'last_name', 'linkedin_url', 'metadata', 'nickname', 'notes',
    'preferred_language', 'purge_at', 'purge_attempts', 'purge_claim_owner', 'purge_claim_until',
    'purge_last_error', 'purge_retry_at', 'record_version', 'tags', 'tenant_id', 'title_after',
    'title_before', 'updated_at'
  ]::TEXT[] THEN
    RAISE EXCEPTION 'contacts canonical M2: public.person columns differ from the migrated shape';
  END IF;
END
$contacts_canonical_m2_preflight$;

CREATE TEMPORARY TABLE contacts_canonical_m2_view_acl ON COMMIT DROP AS
SELECT grantee_role.rolname::TEXT AS grantee_name,
       privilege.privilege_type::TEXT AS privilege_type
  FROM pg_catalog.pg_class AS relation
  CROSS JOIN LATERAL pg_catalog.aclexplode(
    COALESCE(relation.relacl, pg_catalog.acldefault('r', relation.relowner))
  ) AS privilege
  JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
 WHERE relation.oid = 'public.contact'::pg_catalog.regclass
   AND privilege.grantee <> relation.relowner;

DROP VIEW public.contact;
ALTER TABLE public.person RENAME TO contact;
CREATE VIEW public.person WITH (security_invoker = 'true') AS
SELECT id,
       tenant_id,
       first_name,
       last_name,
       gender,
       formality,
       nickname,
       avatar_url,
       contacts,
       notes,
       metadata,
       created_at,
       updated_at,
       linkedin_url,
       tags,
       preferred_language,
       title_before,
       title_after,
       avatar_storage_bucket,
       avatar_storage_path,
       avatar_content_type,
       avatar_uploaded_at,
       record_version,
       deleted_at,
       deleted_by,
       purge_at,
       purge_claim_owner,
       purge_claim_until,
       purge_retry_at,
       purge_attempts,
       purge_last_error
  FROM public.contact;

-- The new view, never the table: no column grant can be lost here.
REVOKE ALL ON TABLE public.person FROM PUBLIC, anon, authenticated;

DO $contacts_canonical_m2_grants$
DECLARE
  grant_row RECORD;
BEGIN
  FOR grant_row IN
    SELECT grantee_role.rolname AS grantee_name, privilege.privilege_type
      FROM pg_catalog.pg_class AS relation
      CROSS JOIN LATERAL pg_catalog.aclexplode(
        COALESCE(relation.relacl, pg_catalog.acldefault('r', relation.relowner))
      ) AS privilege
      JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
     WHERE relation.oid = 'public.contact'::pg_catalog.regclass
       AND privilege.grantee <> relation.relowner
  LOOP
    EXECUTE pg_catalog.format('GRANT %s ON TABLE public.person TO %I',
      grant_row.privilege_type, grant_row.grantee_name);
  END LOOP;

  FOR grant_row IN SELECT carried.grantee_name, carried.privilege_type
                     FROM contacts_canonical_m2_view_acl AS carried
  LOOP
    EXECUTE pg_catalog.format('GRANT %s ON TABLE public.contact TO %I',
      grant_row.privilege_type, grant_row.grantee_name);
  END LOOP;
END
$contacts_canonical_m2_grants$;

DO $contacts_canonical_m2_postcondition$
DECLARE
  offender TEXT;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS relation
     WHERE relation.oid = pg_catalog.to_regclass('public.contact')
       AND relation.relkind = 'r' AND relation.relrowsecurity AND relation.relforcerowsecurity
       AND (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS policy
             WHERE policy.polrelid = relation.oid) >= 1
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS relation
     WHERE relation.oid = pg_catalog.to_regclass('public.person')
       AND relation.relkind = 'v'
       AND relation.reloptions @> ARRAY['security_invoker=true']
       AND pg_catalog.pg_get_userbyid(relation.relowner) = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'contacts canonical M2: contact / person did not reach the canonical shape';
  END IF;

  WITH acl AS (
    SELECT relation.relname::TEXT AS relation_name, grantee_role.rolname::TEXT AS grantee_name,
           privilege.privilege_type::TEXT AS privilege_type
      FROM pg_catalog.pg_class AS relation
      CROSS JOIN LATERAL pg_catalog.aclexplode(
        COALESCE(relation.relacl, pg_catalog.acldefault('r', relation.relowner))
      ) AS privilege
      JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
     WHERE relation.oid IN ('public.contact'::pg_catalog.regclass, 'public.person'::pg_catalog.regclass)
       AND privilege.grantee <> relation.relowner
  ), table_acl AS (
    SELECT grantee_name, privilege_type FROM acl WHERE relation_name = 'contact'
  ), view_acl AS (
    SELECT grantee_name, privilege_type FROM acl WHERE relation_name = 'person'
  )
  SELECT pg_catalog.string_agg(COALESCE(t.grantee_name, v.grantee_name) || ':' ||
                               COALESCE(t.privilege_type, v.privilege_type), ', ')
    INTO offender
    FROM table_acl AS t FULL JOIN view_acl AS v USING (grantee_name, privilege_type)
   WHERE t.grantee_name IS NULL OR v.grantee_name IS NULL
      OR COALESCE(t.grantee_name, v.grantee_name) IN ('anon', 'authenticated');
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION 'contacts canonical M2: ACL of contact and person differ or admit a browser role: %',
      offender;
  END IF;
END
$contacts_canonical_m2_postcondition$;
