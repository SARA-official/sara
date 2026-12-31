-- Signing out ends the session. Core (sara_app) has no access to schema auth and gets none.
-- It may ask three narrow questions about auth.sessions:
--
--   auth_session_exists_v1      does this session of this person still exist? Only yes or no.
--   auth_own_sessions_v1        the sign-ins of the calling person, automatic accesses as one row
--   auth_own_sessions_end_v1    ends sign-ins of the calling person, as Auth does it: the row goes, and
--                               its refresh tokens with it
--
-- Listing and ending work only for the person in app.user_id, and only while the session that is passed
-- in belongs to that person and still exists. Another person's sessions are never named or touched.
--
-- The functions belong to `postgres`, which already has the auth.* rights (as confirm_invited_auth_user_email,
-- see V20261025000500). So nothing is granted on schema auth. The migration role cannot create functions for
-- `postgres`: an administrator runs this file once, before the release. scripts/db-v1/cli.mjs
-- (convergeOwnSignIns) does that for `fresh` and `adopt-v1`, and names the command for `migrate`. After that
-- the migration role finds the functions and only checks them. Can be repeated.
--
-- Takes no lock on auth.sessions and reads no row. Until it ran, Core accepts tokens by signature, as before.
SET LOCAL lock_timeout = '2s';

DO $migration$
DECLARE
  target text;
  targets constant text[] := ARRAY[
    'public.auth_session_exists_v1(uuid,uuid)',
    'public.auth_own_sessions_v1(uuid)',
    'public.auth_own_sessions_end_v1(uuid,text,uuid)'
  ];
BEGIN
  IF pg_catalog.pg_has_role(current_user, 'postgres', 'USAGE') THEN
    -- plpgsql: a new installation runs this before Auth has created auth.sessions.
    EXECUTE $sql$
      CREATE OR REPLACE FUNCTION public.auth_session_exists_v1(p_session_id uuid, p_user_id uuid)
      RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
      AS $body$
      BEGIN
        RETURN EXISTS (SELECT 1 FROM auth.sessions AS s WHERE s.id = p_session_id AND s.user_id = p_user_id);
      END
      $body$
    $sql$;

    -- A browser calls itself Mozilla. Everything else, and a browser without a window, is a program.
    EXECUTE $sql$
      CREATE OR REPLACE FUNCTION public.auth_own_sessions_v1(p_current_session_id uuid)
      RETURNS TABLE (session_id uuid, is_current boolean, user_agent text, last_active_at timestamptz, session_count bigint)
      LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
      AS $body$
      DECLARE
        caller uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM auth.sessions AS s WHERE s.id = p_current_session_id AND s.user_id = caller) THEN
          RETURN;
        END IF;
        RETURN QUERY
          WITH own AS (
            SELECT s.id, s.id = p_current_session_id AS here, s.user_agent AS agent,
                   COALESCE(s.refreshed_at AT TIME ZONE 'UTC', s.created_at) AS seen,
                   s.id <> p_current_session_id
                     AND (COALESCE(s.user_agent, '') NOT LIKE 'Mozilla/%' OR s.user_agent LIKE '%Headless%') AS automatic
              FROM auth.sessions AS s
             WHERE s.user_id = caller
          )
          SELECT own.id, own.here, own.agent, own.seen, 1::bigint FROM own WHERE NOT own.automatic
          UNION ALL
          SELECT NULL::uuid, false, NULL::text, max(own.seen), count(*) FROM own WHERE own.automatic HAVING count(*) > 0
          ORDER BY 2 DESC, 4 DESC;
      END
      $body$
    $sql$;

    EXECUTE $sql$
      CREATE OR REPLACE FUNCTION public.auth_own_sessions_end_v1(p_current_session_id uuid, p_which text, p_session_id uuid)
      RETURNS bigint LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
      AS $body$
      DECLARE
        caller uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
        ended bigint;
      BEGIN
        IF p_which NOT IN ('one', 'other_devices', 'automatic') OR p_which IS NULL THEN
          RAISE EXCEPTION 'unknown choice of sessions' USING ERRCODE = '22023';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM auth.sessions AS s WHERE s.id = p_current_session_id AND s.user_id = caller) THEN
          RETURN 0;
        END IF;
        DELETE FROM auth.sessions AS s
         WHERE s.user_id = caller
           AND CASE p_which
                 WHEN 'one' THEN s.id = p_session_id
                 ELSE s.id <> p_current_session_id
                   AND (p_which = 'automatic')
                     = (COALESCE(s.user_agent, '') NOT LIKE 'Mozilla/%' OR s.user_agent LIKE '%Headless%')
               END;
        GET DIAGNOSTICS ended = ROW_COUNT;
        RETURN ended;
      END
      $body$
    $sql$;

    FOREACH target IN ARRAY targets LOOP
      EXECUTE pg_catalog.format('ALTER FUNCTION %s OWNER TO postgres', target);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', target);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO sara_app', target);
    END LOOP;
  END IF;

  FOREACH target IN ARRAY targets LOOP
    IF pg_catalog.to_regprocedure(target) IS NULL THEN
      RAISE EXCEPTION '% is missing and % cannot create it for postgres; an administrator runs this file once, see its header',
        target, current_user USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS routine
       WHERE routine.oid = pg_catalog.to_regprocedure(target)
         AND routine.prosecdef
         AND routine.proowner = 'postgres'::pg_catalog.regrole
         AND routine.proconfig = ARRAY['search_path=pg_catalog, pg_temp']
    ) OR NOT pg_catalog.has_function_privilege('sara_app', target, 'EXECUTE')
      OR pg_catalog.has_function_privilege('anon', target, 'EXECUTE')
      OR pg_catalog.has_function_privilege('authenticated', target, 'EXECUTE')
      OR pg_catalog.has_function_privilege('service_role', target, 'EXECUTE') THEN
      RAISE EXCEPTION '% does not have the owner or the rights this file gives it', target;
    END IF;
  END LOOP;
END
$migration$;
