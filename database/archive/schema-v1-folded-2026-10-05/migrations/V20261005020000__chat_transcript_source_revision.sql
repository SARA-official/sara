-- =============================================================================
-- AR04 chat transcript SourceRevision (migration intent chat_transcript_source_revision_v1).
-- Requested by lane ag_l01_work_completion, 2026-10-04 23:50Z; slot allocated by the Dev Master
-- 2026-10-04 23:52Z in the daytime train after AU8 V20261004073000 and contact-canonical-C
-- V20261005010000 / V20261005010100.
-- =============================================================================
--
-- One opaque, strictly positive, server-owned bigint per chat thread,
-- public.chat_threads.transcript_revision, that advances in the SAME transaction as every committed
-- change to the source the transcript reader projects:
--
--   * every INSERT, UPDATE and DELETE of a public.chat_messages row bumps its owning thread. An
--     UPDATE that moves a message between threads bumps both OLD.thread_id and NEW.thread_id, in
--     ascending uuid order so two concurrent moves between the same pair cannot deadlock on the
--     thread rows;
--   * a real change (IS DISTINCT FROM) of any projected thread head field -- title, current_mode,
--     is_archived, context_type, context_id, visibility -- bumps it once per row update. Technical
--     fields (agent_status*, last_agent_*, updated_at, ...) do not.
--
-- Transcript continuations bind the revision and are rejected once it moves. Revision 1 is the
-- backfilled starting point (column DEFAULT, no row rewrite) and makes no claim about any change
-- before this migration; already-issued unbound continuations are restarted by the service.
--
-- Server-owned counter. sara_app holds table UPDATE/INSERT on chat_threads, and CHECK (> 0) alone
-- would not stop a reset to an older positive value that makes a stale cursor look current again.
-- The BEFORE INSERT OR UPDATE guard on chat_threads therefore ignores any caller-supplied value:
-- INSERT always starts at 1; a direct UPDATE keeps OLD (plus exactly one when a projected head field
-- really changed). The only path that may set OLD + 1 without a head change is the message bump:
-- recognised as current_user = sara_migration_admin at pg_trigger_depth() > 1, i.e. an UPDATE
-- issued from inside a trigger by a function executing as the migration authority. No runtime role
-- can assume that identity, and no settable GUC is consulted. That path must write exactly OLD + 1
-- or the statement fails.
--
-- Runtime authority and security. The runtime writer is sara_app (table SELECT/INSERT/UPDATE/DELETE
-- on chat_messages and chat_threads, scoped by sara_app_tenant_isolation and
-- sara_app_indirect_tenant_isolation). `authenticated` holds no table grant on either table today,
-- so its policies grant no write. This migration widens no grant and no policy for any runtime role
-- (sara_app, authenticated, anon, service_role). The message bump is SECURITY DEFINER so that
-- every admitted message write bumps regardless of which thread policy the writer happens to hold,
-- and so that the guard above can tell the bump apart from a direct write. The definer is the
-- migration authority (sara_migration_admin, owner of both tables after the Schema V1 owner
-- transition), which is NOBYPASSRLS and meets chat_threads' FORCE ROW LEVEL SECURITY; it is
-- admitted by two policies TO sara_migration_admin only, holding only inside trigger execution
-- (pg_trigger_depth() > 0) -- the established house pattern, e.g.
-- memory_firewall_definer_object_ref_select and the board_query_epoch owner policies.
--
-- Both functions are trigger functions (RETURNS trigger), which PostgreSQL refuses to call outside
-- a trigger, and EXECUTE is revoked from every role but the owner, so there is no RPC entry point.
-- The bump writes only transcript_revision of the exact OLD/NEW thread uuid of the row operation.
--
-- Because the bump updates the thread row, the unchanged BEFORE UPDATE trigger
-- trigger_update_chat_threads_updated_at also advances chat_threads.updated_at on every message
-- change. That is intended for this slice and that trigger is not touched.
--
-- Locks. The bump is an immediate AFTER ROW trigger by design. A message write now also takes the
-- owning thread row lock (FOR NO KEY UPDATE) until commit, so writers of the same thread serialize;
-- that is expected and is what makes the revision atomic. Derived, not observed live: a single
-- statement that locks a message and then, from this trigger, its thread (ChatService
-- toggleMessageContext / deleteMessage) can form a cycle with a concurrent thread delete that locks
-- the thread and then cascades into its messages. DEFERRABLE INITIALLY DEFERRED would not fix that
-- -- it moves the thread lock to commit while the message lock is still held and imposes no global
-- order. If a bounded two-connection probe ever shows the cycle, the smallest fix is in the actual
-- producer owners (lock the parent thread first), not a deferred trigger or a counter registry.
--
-- Additive only: one column with a constant default, one CHECK, two functions, two triggers, two
-- migration-authority-only policies. No data rewrite, no grant to a runtime role.
--
-- Rollback. Leaving the counter inert (triggers dropped, column kept) is NOT safe: a versioned
-- reader would keep accepting continuations bound to an unchanged revision although messages and
-- head fields keep changing. Order:
--
--   1. Roll back the AR04 reader, or explicitly disable its versioned continuation path, so no
--      continuation is issued or accepted against transcript_revision.
--   2. Then drop the triggers:
--        DROP TRIGGER IF EXISTS chat_messages_transcript_revision_bump ON public.chat_messages;
--        DROP TRIGGER IF EXISTS chat_threads_transcript_revision_guard ON public.chat_threads;
--   3. Only once no active reader references the column, the full removal:
--        DROP FUNCTION IF EXISTS public.chat_transcript_revision_bump_trigger_v1();
--        DROP FUNCTION IF EXISTS public.chat_threads_transcript_revision_guard_v1();
--        DROP POLICY IF EXISTS chat_threads_transcript_revision_owner_select_v1 ON public.chat_threads;
--        DROP POLICY IF EXISTS chat_threads_transcript_revision_owner_update_v1 ON public.chat_threads;
--        ALTER TABLE public.chat_threads
--          DROP CONSTRAINT IF EXISTS chat_threads_transcript_revision_positive_check,
--          DROP COLUMN IF EXISTS transcript_revision;
-- =============================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

DO $chat_transcript_revision_preflight$
DECLARE
  source_table TEXT;
  actual_owner NAME;
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'Chat transcript revision preflight failed: executing role is %, expected sara_migration_admin',
      current_user
      USING ERRCODE = '42501';
  END IF;

  FOREACH source_table IN ARRAY ARRAY['chat_threads', 'chat_messages']
  LOOP
    IF to_regclass('public.' || source_table) IS NULL THEN
      RAISE EXCEPTION
        'Chat transcript revision preflight failed: required relation public.% is missing',
        source_table
        USING ERRCODE = '42P01';
    END IF;

    SELECT pg_catalog.pg_get_userbyid(relation.relowner)
    INTO actual_owner
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = ('public.' || source_table)::regclass;

    IF actual_owner IS DISTINCT FROM 'sara_migration_admin' THEN
      RAISE EXCEPTION
        'Chat transcript revision preflight failed: public.% is owned by %, expected sara_migration_admin',
        source_table, actual_owner
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute AS attribute
    WHERE attribute.attrelid = 'public.chat_messages'::regclass
      AND attribute.attname = 'thread_id'
      AND attribute.atttypid = 'uuid'::regtype
      AND attribute.attnotnull
      AND NOT attribute.attisdropped
  ) OR (
    SELECT count(*)
    FROM pg_catalog.pg_attribute AS attribute
    WHERE attribute.attrelid = 'public.chat_threads'::regclass
      AND attribute.attname IN (
        'title', 'current_mode', 'is_archived', 'context_type', 'context_id', 'visibility'
      )
      AND NOT attribute.attisdropped
  ) <> 6 THEN
    RAISE EXCEPTION
      'Chat transcript revision preflight failed: chat_messages.thread_id uuid NOT NULL or a projected chat_threads head column is missing'
      USING ERRCODE = '42703';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute AS attribute
    WHERE attribute.attrelid = 'public.chat_threads'::regclass
      AND attribute.attname = 'transcript_revision'
      AND NOT attribute.attisdropped
  ) THEN
    RAISE EXCEPTION
      'Chat transcript revision preflight failed: public.chat_threads.transcript_revision already exists'
      USING ERRCODE = '42701';
  END IF;
END
$chat_transcript_revision_preflight$;

-- Constant default: metadata-only add, no table rewrite. The CHECK validates existing rows (all 1)
-- under the same ACCESS EXCLUSIVE lock, bounded by lock_timeout above.
ALTER TABLE public.chat_threads
  ADD COLUMN transcript_revision BIGINT NOT NULL DEFAULT 1,
  ADD CONSTRAINT chat_threads_transcript_revision_positive_check CHECK (transcript_revision > 0);

COMMENT ON COLUMN public.chat_threads.transcript_revision IS
  'AR04 transcript SourceRevision: strictly positive, advanced in the writing transaction by every chat_messages INSERT/UPDATE/DELETE of this thread and by a real change of title, current_mode, is_archived, context_type, context_id or visibility. Server-owned: caller-supplied values are ignored. Opaque to clients; read as int8 (decimal string in node-postgres).';

CREATE FUNCTION public.chat_transcript_revision_bump_trigger_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $chat_transcript_revision_bump$
DECLARE
  first_thread_id UUID;
  second_thread_id UUID;
BEGIN
  IF TG_OP = 'INSERT' THEN
    first_thread_id := NEW.thread_id;
  ELSIF TG_OP = 'DELETE' THEN
    first_thread_id := OLD.thread_id;
  ELSIF OLD.thread_id IS NOT DISTINCT FROM NEW.thread_id THEN
    first_thread_id := NEW.thread_id;
  ELSE
    -- A move: both source owners, in stable ascending order.
    first_thread_id := LEAST(OLD.thread_id, NEW.thread_id);
    second_thread_id := GREATEST(OLD.thread_id, NEW.thread_id);
  END IF;

  IF first_thread_id IS NOT NULL THEN
    UPDATE public.chat_threads
    SET transcript_revision = transcript_revision + 1
    WHERE id = first_thread_id;
  END IF;

  IF second_thread_id IS NOT NULL AND second_thread_id IS DISTINCT FROM first_thread_id THEN
    UPDATE public.chat_threads
    SET transcript_revision = transcript_revision + 1
    WHERE id = second_thread_id;
  END IF;

  RETURN NULL;
END;
$chat_transcript_revision_bump$;

CREATE FUNCTION public.chat_threads_transcript_revision_guard_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $chat_threads_transcript_revision_guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- A new thread always starts at 1; a caller-supplied value never decides it.
    NEW.transcript_revision := 1;
    RETURN NEW;
  END IF;

  -- The message bump: an UPDATE issued from inside a trigger by a function executing as the
  -- migration authority that changes the counter. It must write exactly OLD + 1. A trigger-context
  -- UPDATE as the owner that leaves the counter alone (e.g. a referential ON DELETE SET NULL action,
  -- which runs as the table owner) falls through to the ordinary rule below.
  IF current_user = 'sara_migration_admin'
     AND pg_catalog.pg_trigger_depth() > 1
     AND NEW.transcript_revision IS DISTINCT FROM OLD.transcript_revision
  THEN
    IF NEW.transcript_revision IS DISTINCT FROM OLD.transcript_revision + 1 THEN
      RAISE EXCEPTION
        'chat_threads.transcript_revision internal bump must be exactly OLD + 1 (thread %)', OLD.id
        USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;

  -- Every other UPDATE: the caller's value is ignored; a real projected head change bumps once.
  IF (NEW.title, NEW.current_mode, NEW.is_archived, NEW.context_type, NEW.context_id, NEW.visibility)
     IS DISTINCT FROM
     (OLD.title, OLD.current_mode, OLD.is_archived, OLD.context_type, OLD.context_id, OLD.visibility)
  THEN
    NEW.transcript_revision := OLD.transcript_revision + 1;
  ELSE
    NEW.transcript_revision := OLD.transcript_revision;
  END IF;

  RETURN NEW;
END;
$chat_threads_transcript_revision_guard$;

ALTER FUNCTION public.chat_transcript_revision_bump_trigger_v1() OWNER TO sara_migration_admin;
ALTER FUNCTION public.chat_threads_transcript_revision_guard_v1() OWNER TO sara_migration_admin;

REVOKE ALL ON FUNCTION public.chat_transcript_revision_bump_trigger_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;
REVOKE ALL ON FUNCTION public.chat_threads_transcript_revision_guard_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

-- Migration-authority-only admission for the definer bump under FORCE ROW LEVEL SECURITY. Both
-- hold only inside trigger execution; runtime roles are not named and gain nothing.
CREATE POLICY chat_threads_transcript_revision_owner_select_v1 ON public.chat_threads
  FOR SELECT TO sara_migration_admin
  USING (pg_catalog.pg_trigger_depth() > 0);

CREATE POLICY chat_threads_transcript_revision_owner_update_v1 ON public.chat_threads
  FOR UPDATE TO sara_migration_admin
  USING (pg_catalog.pg_trigger_depth() > 0)
  WITH CHECK (pg_catalog.pg_trigger_depth() > 0);

CREATE TRIGGER chat_messages_transcript_revision_bump
  AFTER INSERT OR UPDATE OR DELETE ON public.chat_messages
  FOR EACH ROW
  EXECUTE FUNCTION public.chat_transcript_revision_bump_trigger_v1();

CREATE TRIGGER chat_threads_transcript_revision_guard
  BEFORE INSERT OR UPDATE ON public.chat_threads
  FOR EACH ROW
  EXECUTE FUNCTION public.chat_threads_transcript_revision_guard_v1();

DO $chat_transcript_revision_postcheck$
DECLARE
  observed INTEGER;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute AS attribute
    JOIN pg_catalog.pg_attrdef AS def
      ON def.adrelid = attribute.attrelid AND def.adnum = attribute.attnum
    WHERE attribute.attrelid = 'public.chat_threads'::regclass
      AND attribute.attname = 'transcript_revision'
      AND attribute.atttypid = 'bigint'::regtype
      AND attribute.attnotnull
      AND NOT attribute.attisdropped
      AND pg_catalog.pg_get_expr(def.adbin, def.adrelid) = '1'
  ) OR NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint AS constraint_row
    WHERE constraint_row.conrelid = 'public.chat_threads'::regclass
      AND constraint_row.conname = 'chat_threads_transcript_revision_positive_check'
      AND constraint_row.contype = 'c'
      AND constraint_row.convalidated
  ) THEN
    RAISE EXCEPTION 'Chat transcript revision postcheck failed: column or CHECK differs'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = 'public.chat_threads'::regclass
      AND relation.relrowsecurity
      AND relation.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'Chat transcript revision postcheck failed: chat_threads lost forced RLS'
      USING ERRCODE = '55000';
  END IF;

  -- Owner, security mode and fixed search_path of both functions.
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_proc AS routine
  WHERE pg_catalog.pg_get_userbyid(routine.proowner) = 'sara_migration_admin'
    AND routine.proconfig = ARRAY['search_path=pg_catalog, public']
    AND (
      (routine.oid = 'public.chat_transcript_revision_bump_trigger_v1()'::regprocedure
        AND routine.prosecdef)
      OR (routine.oid = 'public.chat_threads_transcript_revision_guard_v1()'::regprocedure
        AND NOT routine.prosecdef)
    );

  IF observed <> 2 THEN
    RAISE EXCEPTION 'Chat transcript revision postcheck failed: function owner, security or search_path differs'
      USING ERRCODE = '55000';
  END IF;

  -- No EXECUTE for anyone but the owner.
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_proc AS routine
  CROSS JOIN LATERAL pg_catalog.aclexplode(
    COALESCE(routine.proacl, pg_catalog.acldefault('f', routine.proowner))
  ) AS privilege
  WHERE routine.oid IN (
      'public.chat_transcript_revision_bump_trigger_v1()'::regprocedure,
      'public.chat_threads_transcript_revision_guard_v1()'::regprocedure
    )
    AND privilege.grantee <> routine.proowner;

  IF observed <> 0 THEN
    RAISE EXCEPTION 'Chat transcript revision postcheck failed: % non-owner EXECUTE grants remain', observed
      USING ERRCODE = '55000';
  END IF;

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_trigger AS trigger_row
  WHERE NOT trigger_row.tgisinternal
    AND trigger_row.tgenabled = 'O'
    AND (
      (trigger_row.tgrelid = 'public.chat_messages'::regclass
        AND trigger_row.tgname = 'chat_messages_transcript_revision_bump'
        AND trigger_row.tgfoid = 'public.chat_transcript_revision_bump_trigger_v1()'::regprocedure)
      OR (trigger_row.tgrelid = 'public.chat_threads'::regclass
        AND trigger_row.tgname = 'chat_threads_transcript_revision_guard'
        AND trigger_row.tgfoid = 'public.chat_threads_transcript_revision_guard_v1()'::regprocedure)
    );

  IF observed <> 2 THEN
    RAISE EXCEPTION 'Chat transcript revision postcheck failed: trigger set differs'
      USING ERRCODE = '55000';
  END IF;

  -- Exactly the two new policies name sara_migration_admin on chat_threads.
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_policy AS policy
  WHERE policy.polrelid = 'public.chat_threads'::regclass
    AND (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'sara_migration_admin') = ANY (policy.polroles);

  IF observed <> 2 THEN
    RAISE EXCEPTION 'Chat transcript revision postcheck failed: % migration-authority policies on chat_threads, expected 2', observed
      USING ERRCODE = '55000';
  END IF;
END
$chat_transcript_revision_postcheck$;
