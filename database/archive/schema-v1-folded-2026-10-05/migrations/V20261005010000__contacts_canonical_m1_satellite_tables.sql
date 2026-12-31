-- Contact canonical, step M1: the four contact satellite tables take the canonical name.
--
-- Owner, 2026-10-04: the word person leaves the schema. Until now the physical tables
-- were person_company / person_hats / person_project / person_relation and the canonical
-- contact_* names were security-invoker views over them. This migration inverts that, for the
-- satellites only (public.person itself is M2, V20261005010100):
--
--   * DROP the contact_* view, RENAME the person_* table to contact_*, and RENAME its person_id
--     column to contact_id (person_relation.related_person_id to related_contact_id).
--     RENAME keeps the relation OID, so RLS, FORCE RLS, both policies per table, every trigger,
--     index, constraint, foreign key in and out, and every table- and column-level grant move with
--     it unchanged. No table REVOKE is issued anywhere (a table REVOKE also deletes column grants).
--   * CREATE the person_* name again as a security_invoker view with the old column names, so code
--     that still says person_company.person_id keeps reading and writing exactly as before. The
--     views are simple single-table views and therefore automatically updatable (INSERT, UPDATE,
--     DELETE, ON CONFLICT, RETURNING); RLS is enforced on the table for the invoking role.
--   * Every compatibility view gets the table's own ACL, and the grants the dropped contact_* view
--     carried are re-applied to the contact_* table (additive GRANTs only), so no role loses access
--     through either name. Both are asserted at the end.
--
-- No row is written, deleted or rewritten. Index, constraint and trigger NAMES still say person;
-- they are cosmetic and follow in a later step. Ledger event evt_3dd59e702bb846ca92e25efbcd0a0b5d.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

DO $contacts_canonical_m1_preflight$
DECLARE
  pair TEXT[];
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION 'contacts canonical M1: executing role is %, expected sara_migration_admin',
      current_user USING ERRCODE = '42501';
  END IF;
  FOREACH pair SLICE 1 IN ARRAY ARRAY[
    ARRAY['person_company', 'contact_company'],
    ARRAY['person_hats', 'contact_hats'],
    ARRAY['person_project', 'contact_project'],
    ARRAY['person_relation', 'contact_relation']
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS relation
       WHERE relation.oid = pg_catalog.to_regclass('public.' || pair[1])
         AND relation.relkind = 'r'
         AND relation.relrowsecurity AND relation.relforcerowsecurity
         AND pg_catalog.pg_get_userbyid(relation.relowner) = 'sara_migration_admin'
    ) THEN
      RAISE EXCEPTION 'contacts canonical M1: public.% is not the sara_migration_admin-owned table with RLS and FORCE RLS this migration expects',
        pair[1];
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS relation
       WHERE relation.oid = pg_catalog.to_regclass('public.' || pair[2])
         AND relation.relkind = 'v'
         AND pg_catalog.pg_get_userbyid(relation.relowner) = 'sara_migration_admin'
    ) THEN
      RAISE EXCEPTION 'contacts canonical M1: public.% is not the sara_migration_admin-owned view this migration expects',
        pair[2];
    END IF;
  END LOOP;
END
$contacts_canonical_m1_preflight$;

-- The grants each dropped contact_* view carried, re-applied to the table after the rename.
CREATE TEMPORARY TABLE contacts_canonical_m1_view_acl ON COMMIT DROP AS
SELECT relation.relname::TEXT AS view_name,
       grantee_role.rolname::TEXT AS grantee_name,
       privilege.privilege_type::TEXT AS privilege_type
  FROM pg_catalog.pg_class AS relation
  CROSS JOIN LATERAL pg_catalog.aclexplode(
    COALESCE(relation.relacl, pg_catalog.acldefault('r', relation.relowner))
  ) AS privilege
  JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
 WHERE relation.relnamespace = 'public'::pg_catalog.regnamespace
   AND relation.relname IN ('contact_company', 'contact_hats', 'contact_project', 'contact_relation')
   AND privilege.grantee <> relation.relowner;

-- contact_company -----------------------------------------------------------------------------
DROP VIEW public.contact_company;
ALTER TABLE public.person_company RENAME TO contact_company;
ALTER TABLE public.contact_company RENAME COLUMN person_id TO contact_id;
CREATE VIEW public.person_company WITH (security_invoker = 'true') AS
SELECT id,
       contact_id AS person_id,
       company_id,
       role_title,
       department,
       email,
       phone,
       is_primary,
       is_current,
       started_at,
       ended_at,
       tenant_id,
       created_at,
       updated_at,
       is_company_primary_contact
  FROM public.contact_company;

-- contact_hats --------------------------------------------------------------------------------
DROP VIEW public.contact_hats;
ALTER TABLE public.person_hats RENAME TO contact_hats;
ALTER TABLE public.contact_hats RENAME COLUMN person_id TO contact_id;
CREATE VIEW public.person_hats WITH (security_invoker = 'true') AS
SELECT contact_id AS person_id,
       hat_id,
       role_in_context,
       created_at,
       tenant_id,
       is_primary,
       is_active
  FROM public.contact_hats;

-- contact_project -----------------------------------------------------------------------------
DROP VIEW public.contact_project;
ALTER TABLE public.person_project RENAME TO contact_project;
ALTER TABLE public.contact_project RENAME COLUMN person_id TO contact_id;
CREATE VIEW public.person_project WITH (security_invoker = 'true') AS
SELECT id,
       contact_id AS person_id,
       project_id,
       role,
       involvement,
       tenant_id,
       created_at
  FROM public.contact_project;

-- contact_relation ----------------------------------------------------------------------------
DROP VIEW public.contact_relation;
ALTER TABLE public.person_relation RENAME TO contact_relation;
ALTER TABLE public.contact_relation RENAME COLUMN person_id TO contact_id;
ALTER TABLE public.contact_relation RENAME COLUMN related_person_id TO related_contact_id;
CREATE VIEW public.person_relation WITH (security_invoker = 'true') AS
SELECT id,
       contact_id AS person_id,
       related_contact_id AS related_person_id,
       type,
       weight,
       source_interaction_id,
       notes,
       tenant_id,
       created_at,
       updated_at
  FROM public.contact_relation;

-- Grants. The new views start owner-only; strip anything a default privilege may have added (these
-- are the new views, never a table, so no column grant can be lost), then give each compatibility
-- view exactly the table's ACL, and give each table back whatever its dropped view granted.
REVOKE ALL ON TABLE public.person_company FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.person_hats FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.person_project FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.person_relation FROM PUBLIC, anon, authenticated;

DO $contacts_canonical_m1_grants$
DECLARE
  pair TEXT[];
  grant_row RECORD;
BEGIN
  FOREACH pair SLICE 1 IN ARRAY ARRAY[
    ARRAY['contact_company', 'person_company'],
    ARRAY['contact_hats', 'person_hats'],
    ARRAY['contact_project', 'person_project'],
    ARRAY['contact_relation', 'person_relation']
  ] LOOP
    FOR grant_row IN
      SELECT grantee_role.rolname AS grantee_name, privilege.privilege_type
        FROM pg_catalog.pg_class AS relation
        CROSS JOIN LATERAL pg_catalog.aclexplode(
          COALESCE(relation.relacl, pg_catalog.acldefault('r', relation.relowner))
        ) AS privilege
        JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
       WHERE relation.oid = pg_catalog.to_regclass('public.' || pair[1])
         AND privilege.grantee <> relation.relowner
    LOOP
      EXECUTE pg_catalog.format('GRANT %s ON TABLE public.%I TO %I',
        grant_row.privilege_type, pair[2], grant_row.grantee_name);
    END LOOP;

    FOR grant_row IN
      SELECT carried.grantee_name, carried.privilege_type
        FROM contacts_canonical_m1_view_acl AS carried
       WHERE carried.view_name = pair[1]
    LOOP
      EXECUTE pg_catalog.format('GRANT %s ON TABLE public.%I TO %I',
        grant_row.privilege_type, pair[1], grant_row.grantee_name);
    END LOOP;
  END LOOP;
END
$contacts_canonical_m1_grants$;

-- Postconditions: canonical names are the RLS-forced tables, legacy names are security-invoker
-- views owned by the migration authority, and every non-owner grant on a table is also held on its
-- view (and nothing more), with no browser-role or PUBLIC access to either.
DO $contacts_canonical_m1_postcondition$
DECLARE
  pair TEXT[];
  offender TEXT;
BEGIN
  FOREACH pair SLICE 1 IN ARRAY ARRAY[
    ARRAY['contact_company', 'person_company'],
    ARRAY['contact_hats', 'person_hats'],
    ARRAY['contact_project', 'person_project'],
    ARRAY['contact_relation', 'person_relation']
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS relation
       WHERE relation.oid = pg_catalog.to_regclass('public.' || pair[1])
         AND relation.relkind = 'r' AND relation.relrowsecurity AND relation.relforcerowsecurity
         AND (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS policy
               WHERE policy.polrelid = relation.oid) >= 1
    ) OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS relation
       WHERE relation.oid = pg_catalog.to_regclass('public.' || pair[2])
         AND relation.relkind = 'v'
         AND relation.reloptions @> ARRAY['security_invoker=true']
         AND pg_catalog.pg_get_userbyid(relation.relowner) = 'sara_migration_admin'
    ) THEN
      RAISE EXCEPTION 'contacts canonical M1: % / % did not reach the canonical shape', pair[1], pair[2];
    END IF;

    WITH acl AS (
      SELECT relation.relname::TEXT AS relation_name, grantee_role.rolname::TEXT AS grantee_name,
             privilege.privilege_type::TEXT AS privilege_type
        FROM pg_catalog.pg_class AS relation
        CROSS JOIN LATERAL pg_catalog.aclexplode(
          COALESCE(relation.relacl, pg_catalog.acldefault('r', relation.relowner))
        ) AS privilege
        JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
       WHERE relation.oid IN (pg_catalog.to_regclass('public.' || pair[1]),
                              pg_catalog.to_regclass('public.' || pair[2]))
         AND privilege.grantee <> relation.relowner
    ), table_acl AS (
      SELECT grantee_name, privilege_type FROM acl WHERE relation_name = pair[1]
    ), view_acl AS (
      SELECT grantee_name, privilege_type FROM acl WHERE relation_name = pair[2]
    )
    SELECT pg_catalog.string_agg(COALESCE(t.grantee_name, v.grantee_name) || ':' ||
                                 COALESCE(t.privilege_type, v.privilege_type), ', ')
      INTO offender
      FROM table_acl AS t FULL JOIN view_acl AS v USING (grantee_name, privilege_type)
     WHERE t.grantee_name IS NULL OR v.grantee_name IS NULL
        OR COALESCE(t.grantee_name, v.grantee_name) IN ('anon', 'authenticated');
    IF offender IS NOT NULL THEN
      RAISE EXCEPTION 'contacts canonical M1: ACL of % and % differ or admit a browser role: %',
        pair[1], pair[2], offender;
    END IF;
  END LOOP;
END
$contacts_canonical_m1_postcondition$;
