-- SARA's own worker keeps the prepared search material current for every active member.
-- Until now a script on one host did that. Its rules live here now, once, and the worker calls them:
--
--   triggers                      write down what changed (knowledge_search_change), append only
--   knowledge_search_pending      starts a run: writes down which entries one member has to look at, returns their number
--   knowledge_search_refresh      reads the next of them with the member's own rights and row security, returns a number
--   knowledge_search_next         hands them to knowledge_search_refresh. Core never gets these IDs
--   knowledge_search_store        writes the result, for the member of the connection and nobody else
--   knowledge_search_finish       remembers how far this member is
--   knowledge_search_without_vector, knowledge_search_vectors_requested
--                                 the entries found by words only, and for which embedding model they were queued
--   knowledge_search_add_material adds questions and passages somebody else prepared (operator only)
--
-- The projection stays an accelerator. Every reader still checks the original with its own rights.
SET LOCAL lock_timeout = '2s';
SET LOCAL ROLE sara_migration_admin;
SET LOCAL search_path = pg_catalog, public, pg_temp;

-- 1. What changed. A row is an entry, an object whose rights changed, or a member whose mailboxes changed. The transaction ID says who has seen
-- it: a member remembers the snapshot of its last run, so a transaction that commits late is never missed.
-- No key, no foreign key and no shared row, so writers never wait for each other here.
CREATE TABLE public.knowledge_search_change (
  tenant_id uuid NOT NULL,
  xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  unit_id uuid,
  object_ref_id uuid,
  actor_id uuid,
  CHECK (num_nonnulls(unit_id, object_ref_id, actor_id) = 1)
);
CREATE INDEX knowledge_search_change_order ON public.knowledge_search_change (tenant_id, xid);
ALTER TABLE public.knowledge_search_change ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_search_change FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.knowledge_search_change FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT, DELETE ON public.knowledge_search_change TO sara_app;
-- The platform login alone sees which workspaces have work, and removes what everybody has seen.
CREATE POLICY platform_queue ON public.knowledge_search_change TO sara_app USING ((SELECT public.app_is_platform_admin()));
CREATE POLICY member_queue ON public.knowledge_search_change FOR SELECT TO sara_migration_admin
  USING (tenant_id = (SELECT public.app_current_tenant_id()));

-- 2. How far each member is.
CREATE TABLE public.knowledge_search_member (
  tenant_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  role text NOT NULL,
  development boolean NOT NULL,
  -- Everything visible in this snapshot is in the projection. NULL: a complete pass is needed or running.
  seen pg_snapshot,
  checked_at timestamptz,
  -- An entry becomes valid or ends then, without any write.
  next_boundary timestamptz,
  -- NULL: no complete pass has ended yet, so the projection holds only a part. The search says so.
  complete_on date,
  -- The run in progress. Only the run that started last may finish.
  pass_id uuid,
  pass_seen pg_snapshot,
  pass_started_at timestamptz,
  -- What this run still has to look at: a list, or for a complete pass everything after this entry.
  pass_units uuid[],
  pass_after uuid,
  -- Entries without a vector were queued for this provider and model. NULL: look again as soon as there is one.
  embedding_runtime text,
  PRIMARY KEY (tenant_id, actor_id)
);
ALTER TABLE public.knowledge_search_member ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_search_member FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.knowledge_search_member FROM PUBLIC, anon, authenticated, service_role, sara_app;
-- Without the list of the run: it names entries the member may not be allowed to see. The position of a complete
-- pass is one ID. The search counts the entries behind it that this member can see and does not find yet.
GRANT SELECT (tenant_id, actor_id, role, development, seen, checked_at, next_boundary, complete_on, pass_id, pass_seen, pass_started_at,
  pass_after, embedding_runtime)
  ON public.knowledge_search_member TO sara_app;
GRANT DELETE ON public.knowledge_search_member TO sara_app;
CREATE POLICY platform_queue ON public.knowledge_search_member TO sara_app USING ((SELECT public.app_is_platform_admin()));
CREATE POLICY own_progress ON public.knowledge_search_member FOR SELECT TO sara_app
  USING (tenant_id = (SELECT public.app_current_tenant_id()) AND actor_id = (SELECT public.app_current_user_id()));
CREATE POLICY own_progress_write ON public.knowledge_search_member TO sara_migration_admin
  USING ((tenant_id, actor_id) IN (SELECT a.tenant_id, a.actor_id FROM public.knowledge_search_actor() a));

-- 3. The triggers. They run inside every write of knowledge, so each WHEN keeps the rows the search does not
-- use out before any function is called. Mail and file chunks never get past owner_kind.
GRANT SELECT (tenant_id, id, subject_object_ref_id, primary_scope_object_ref_id, value_object_ref_id) ON public.atomic_unit TO sara_rls_definer;
GRANT SELECT (tenant_id, unit_id, evidence_object_ref_id) ON public.atomic_unit_evidence TO sara_rls_definer;
GRANT SELECT (tenant_id, unit_id, source_object_ref_id) ON public.atomic_unit_derivation_source TO sara_rls_definer;
GRANT SELECT (tenant_id, id, object_type, object_id) ON public.object_ref TO sara_rls_definer;
GRANT SELECT (tenant_id, id, owner_kind, owner_atomic_unit_id) ON public.rag_chunk TO sara_rls_definer;
GRANT INSERT ON public.knowledge_search_change TO sara_rls_definer;

-- Owned by the role without row security, because writes come from every login and context. It only appends.
SET LOCAL ROLE sara_rls_definer;
CREATE FUNCTION public.knowledge_search_unit_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $changed$
DECLARE
  tenant uuid;
  before uuid;
  after uuid;
BEGIN
  -- The argument names the column with the entry. A branch that is not taken is never resolved.
  IF TG_OP <> 'INSERT' THEN
    tenant := OLD.tenant_id;
    IF TG_ARGV[0] = 'unit_id' THEN before := OLD.unit_id;
    ELSIF TG_ARGV[0] = 'current_unit_id' THEN before := OLD.current_unit_id;
    ELSIF TG_ARGV[0] = 'owner_atomic_unit_id' THEN before := OLD.owner_atomic_unit_id;
    ELSE before := OLD.id; END IF;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    tenant := NEW.tenant_id;
    IF TG_ARGV[0] = 'unit_id' THEN after := NEW.unit_id;
    ELSIF TG_ARGV[0] = 'current_unit_id' THEN after := NEW.current_unit_id;
    ELSIF TG_ARGV[0] = 'owner_atomic_unit_id' THEN after := NEW.owner_atomic_unit_id;
    ELSE after := NEW.id; END IF;
  END IF;
  IF after IS NOT NULL THEN
    INSERT INTO public.knowledge_search_change (tenant_id, unit_id) VALUES (tenant, after);
  END IF;
  IF before IS DISTINCT FROM after AND before IS NOT NULL THEN
    INSERT INTO public.knowledge_search_change (tenant_id, unit_id) VALUES (tenant, before);
  END IF;
  RETURN NULL;
END
$changed$;

CREATE FUNCTION public.knowledge_search_vector_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $changed$
BEGIN
  INSERT INTO public.knowledge_search_change (tenant_id, unit_id)
  SELECT c.tenant_id, c.owner_atomic_unit_id FROM public.rag_chunk c
  WHERE c.tenant_id = OLD.tenant_id AND c.id = OLD.rag_chunk_id AND c.owner_kind = 'stored_unit' AND c.owner_atomic_unit_id IS NOT NULL;
  RETURN NULL;
END
$changed$;

-- Rights, NoAI, deletion or a new version of an object. Changed rights are always written down: an entry that is
-- being stored from this object right now is not visible here yet. New versions are many, and most objects carry
-- no knowledge: leave those out.
CREATE FUNCTION public.knowledge_search_object_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $changed$
BEGIN
  IF (OLD.no_ai_usage, OLD.deleted_at, OLD.visibility_scope, OLD.owner_user_id, OLD.work_capture_owner_id)
      IS DISTINCT FROM (NEW.no_ai_usage, NEW.deleted_at, NEW.visibility_scope, NEW.owner_user_id, NEW.work_capture_owner_id)
    OR EXISTS (SELECT FROM public.atomic_unit_derivation_source d WHERE d.tenant_id = NEW.tenant_id AND d.source_object_ref_id = NEW.id)
    OR EXISTS (SELECT FROM public.atomic_unit_evidence e WHERE e.tenant_id = NEW.tenant_id AND e.evidence_object_ref_id = NEW.id)
    OR EXISTS (SELECT FROM public.atomic_unit u WHERE u.tenant_id = NEW.tenant_id AND u.subject_object_ref_id = NEW.id)
    OR EXISTS (SELECT FROM public.atomic_unit u WHERE u.tenant_id = NEW.tenant_id AND u.primary_scope_object_ref_id = NEW.id)
    OR EXISTS (SELECT FROM public.atomic_unit u WHERE u.tenant_id = NEW.tenant_id AND u.value_object_ref_id = NEW.id) THEN
    INSERT INTO public.knowledge_search_change (tenant_id, object_ref_id) VALUES (NEW.tenant_id, NEW.id);
  END IF;
  RETURN NULL;
END
$changed$;

-- SARA's notes about a chat belong to its owner and rest while it is archived.
CREATE FUNCTION public.knowledge_search_chat_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $changed$
BEGIN
  INSERT INTO public.knowledge_search_change (tenant_id, object_ref_id)
  SELECT r.tenant_id, r.id FROM public.object_ref r
  WHERE r.tenant_id = NEW.tenant_id AND r.object_type = 'chat_thread' AND r.object_id = NEW.id;
  RETURN NULL;
END
$changed$;

-- Entries from mail belong to the mailbox. Connected again, disconnected or removed: its owner needs a complete pass.
CREATE FUNCTION public.knowledge_search_mailbox_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $changed$
BEGIN
  INSERT INTO public.knowledge_search_change (tenant_id, actor_id)
  SELECT NEW.tenant_id, member FROM (VALUES (OLD.user_id), (NEW.user_id)) owners(member) WHERE member IS NOT NULL GROUP BY member;
  RETURN NULL;
END
$changed$;
REVOKE ALL ON FUNCTION public.knowledge_search_unit_changed(), public.knowledge_search_vector_changed(),
  public.knowledge_search_object_changed(), public.knowledge_search_chat_changed(), public.knowledge_search_mailbox_changed()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT EXECUTE ON FUNCTION public.knowledge_search_unit_changed(), public.knowledge_search_vector_changed(),
  public.knowledge_search_object_changed(), public.knowledge_search_chat_changed(), public.knowledge_search_mailbox_changed() TO sara_migration_admin;
SET LOCAL ROLE sara_migration_admin;

-- An entry with a head changes through its head. A dated development record has none.
CREATE TRIGGER knowledge_search_unit_insert AFTER INSERT ON public.atomic_unit FOR EACH ROW
  WHEN (NEW.label_key LIKE 'dev.%') EXECUTE FUNCTION public.knowledge_search_unit_changed('id');
CREATE TRIGGER knowledge_search_unit_update AFTER UPDATE ON public.atomic_unit FOR EACH ROW
  EXECUTE FUNCTION public.knowledge_search_unit_changed('id');
CREATE TRIGGER knowledge_search_head AFTER INSERT OR UPDATE OR DELETE ON public.atomic_unit_head FOR EACH ROW
  EXECUTE FUNCTION public.knowledge_search_unit_changed('current_unit_id');
CREATE TRIGGER knowledge_search_transition AFTER INSERT ON public.atomic_unit_transition FOR EACH ROW
  WHEN (NEW.affected_head_key IS NULL) EXECUTE FUNCTION public.knowledge_search_unit_changed('unit_id');
CREATE TRIGGER knowledge_search_evidence AFTER INSERT OR UPDATE OR DELETE ON public.atomic_unit_evidence FOR EACH ROW
  EXECUTE FUNCTION public.knowledge_search_unit_changed('unit_id');
CREATE TRIGGER knowledge_search_source AFTER INSERT OR UPDATE OR DELETE ON public.atomic_unit_derivation_source FOR EACH ROW
  EXECUTE FUNCTION public.knowledge_search_unit_changed('unit_id');
CREATE TRIGGER knowledge_search_trash AFTER INSERT OR UPDATE OR DELETE ON public.atomic_unit_trash FOR EACH ROW
  EXECUTE FUNCTION public.knowledge_search_unit_changed('unit_id');
CREATE TRIGGER knowledge_search_hidden AFTER INSERT OR DELETE ON public.atomic_unit_sara_hidden_v1 FOR EACH ROW
  EXECUTE FUNCTION public.knowledge_search_unit_changed('unit_id');
-- The text of an entry and its vector. The binding becomes active in the transaction after the vector is stored.
CREATE TRIGGER knowledge_search_chunk_insert AFTER INSERT ON public.rag_chunk FOR EACH ROW
  WHEN (NEW.owner_kind = 'stored_unit') EXECUTE FUNCTION public.knowledge_search_unit_changed('owner_atomic_unit_id');
CREATE TRIGGER knowledge_search_chunk_update AFTER UPDATE ON public.rag_chunk FOR EACH ROW
  WHEN (NEW.owner_kind = 'stored_unit' AND (OLD.is_current, OLD.invalidated_at, OLD.source_hash, OLD.chunk_hash, OLD.owner_head_version, OLD.owner_head_key)
    IS DISTINCT FROM (NEW.is_current, NEW.invalidated_at, NEW.source_hash, NEW.chunk_hash, NEW.owner_head_version, NEW.owner_head_key))
  EXECUTE FUNCTION public.knowledge_search_unit_changed('owner_atomic_unit_id');
CREATE TRIGGER knowledge_search_chunk_delete AFTER DELETE ON public.rag_chunk FOR EACH ROW
  WHEN (OLD.owner_kind = 'stored_unit') EXECUTE FUNCTION public.knowledge_search_unit_changed('owner_atomic_unit_id');
CREATE TRIGGER knowledge_search_binding AFTER INSERT OR UPDATE ON public.atomic_unit_representation_binding FOR EACH ROW
  WHEN (NEW.owner_kind = 'stored_unit' AND NEW.exposure_state = 'active')
  EXECUTE FUNCTION public.knowledge_search_unit_changed('owner_atomic_unit_id');
CREATE TRIGGER knowledge_search_vector_retired AFTER UPDATE ON public.prepared_chunk_embedding FOR EACH ROW
  WHEN (OLD.is_current AND NOT NEW.is_current) EXECUTE FUNCTION public.knowledge_search_vector_changed();
CREATE TRIGGER knowledge_search_vector_deleted AFTER DELETE ON public.prepared_chunk_embedding FOR EACH ROW
  WHEN (OLD.is_current) EXECUTE FUNCTION public.knowledge_search_vector_changed();
-- A new object is not used by any entry yet.
CREATE TRIGGER knowledge_search_object AFTER UPDATE ON public.object_ref FOR EACH ROW
  WHEN ((OLD.no_ai_usage, OLD.deleted_at, OLD.visibility_scope, OLD.owner_user_id, OLD.work_capture_owner_id, OLD.source_hash, OLD.source_version)
    IS DISTINCT FROM (NEW.no_ai_usage, NEW.deleted_at, NEW.visibility_scope, NEW.owner_user_id, NEW.work_capture_owner_id, NEW.source_hash, NEW.source_version))
  EXECUTE FUNCTION public.knowledge_search_object_changed();
CREATE TRIGGER knowledge_search_chat AFTER UPDATE ON public.chat_threads FOR EACH ROW
  WHEN ((OLD.owner_user_id, OLD.is_archived) IS DISTINCT FROM (NEW.owner_user_id, NEW.is_archived))
  EXECUTE FUNCTION public.knowledge_search_chat_changed();
-- A new mailbox has no entries yet, and the entries of a deleted one lose their mails.
CREATE TRIGGER knowledge_search_mailbox AFTER UPDATE ON public.integration_account FOR EACH ROW
  WHEN ((OLD.user_id, OLD.status = 'active', OLD.capabilities ? 'mail_archive')
    IS DISTINCT FROM (NEW.user_id, NEW.status = 'active', NEW.capabilities ? 'mail_archive'))
  EXECUTE FUNCTION public.knowledge_search_mailbox_changed();

-- 4. What the member of this connection has to look at. Starts a run.
CREATE FUNCTION public.knowledge_search_pending(p_development boolean)
RETURNS TABLE (pass_id uuid, waiting integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $pending$
DECLARE
  actor record;
  progress public.knowledge_search_member;
  -- Read before the changes: what commits in between is looked at twice, never missed.
  visible pg_snapshot := pg_current_snapshot();
  pass uuid := gen_random_uuid();
  whole boolean;
  units uuid[];
BEGIN
  SELECT * INTO actor FROM public.knowledge_search_actor();
  IF NOT FOUND THEN RAISE EXCEPTION 'No active search membership' USING ERRCODE = '42501'; END IF;
  SELECT * INTO progress FROM public.knowledge_search_member m WHERE m.tenant_id = actor.tenant_id AND m.actor_id = actor.actor_id;
  whole := NOT FOUND OR progress.seen IS NULL OR progress.role <> public.app_current_tenant_role()
    OR progress.development <> p_development
    -- Once a day everything, as a backstop.
    OR progress.complete_on <> (statement_timestamp() AT TIME ZONE 'UTC')::date
    -- A restored database counts its transactions anew.
    OR pg_snapshot_xmax(progress.seen) > pg_snapshot_xmax(visible);
  -- After a long standstill the complete pass is cheaper than the list. A mailbox can be behind thousands of entries.
  IF NOT whole THEN
    whole := EXISTS (SELECT FROM public.knowledge_search_change c
      WHERE c.tenant_id = actor.tenant_id AND c.xid >= pg_snapshot_xmin(progress.seen) AND c.actor_id = actor.actor_id
        AND NOT pg_visible_in_snapshot(c.xid, progress.seen)) OR (SELECT count(*) > 50000 FROM (SELECT FROM public.knowledge_search_change c
      WHERE c.tenant_id = actor.tenant_id AND c.xid >= pg_snapshot_xmin(progress.seen) LIMIT 50001) waiting);
  END IF;
  IF NOT whole THEN
    WITH changed AS MATERIALIZED (
      SELECT DISTINCT c.unit_id, c.object_ref_id FROM public.knowledge_search_change c
      WHERE c.tenant_id = actor.tenant_id AND c.xid >= pg_snapshot_xmin(progress.seen)
        AND NOT pg_visible_in_snapshot(c.xid, progress.seen)
    ), objects AS MATERIALIZED (
      SELECT c.object_ref_id AS id FROM changed c WHERE c.object_ref_id IS NOT NULL
    ), found AS (
      SELECT c.unit_id AS id FROM changed c WHERE c.unit_id IS NOT NULL
      UNION SELECT u.id FROM objects o JOIN public.atomic_unit u ON u.tenant_id = actor.tenant_id AND u.subject_object_ref_id = o.id
      UNION SELECT u.id FROM objects o JOIN public.atomic_unit u ON u.tenant_id = actor.tenant_id AND u.primary_scope_object_ref_id = o.id
      UNION SELECT u.id FROM objects o JOIN public.atomic_unit u ON u.tenant_id = actor.tenant_id AND u.value_object_ref_id = o.id
      UNION SELECT e.unit_id FROM objects o JOIN public.atomic_unit_evidence e ON e.tenant_id = actor.tenant_id AND e.evidence_object_ref_id = o.id
      UNION SELECT d.unit_id FROM objects o JOIN public.atomic_unit_derivation_source d ON d.tenant_id = actor.tenant_id AND d.source_object_ref_id = o.id
      UNION SELECT u.id FROM public.atomic_unit u WHERE u.tenant_id = actor.tenant_id AND u.workspace_key = actor.workspace_key
        AND u.valid_from > progress.checked_at AND u.valid_from <= statement_timestamp()
      UNION SELECT u.id FROM public.atomic_unit u WHERE u.tenant_id = actor.tenant_id AND u.workspace_key = actor.workspace_key
        AND u.valid_until > progress.checked_at AND u.valid_until <= statement_timestamp()
    )
    SELECT coalesce(array_agg(found.id ORDER BY found.id), '{}') INTO units FROM found;
  END IF;
  INSERT INTO public.knowledge_search_member AS m
    (tenant_id, actor_id, role, development, pass_id, pass_seen, pass_started_at, pass_units, pass_after)
  VALUES (actor.tenant_id, actor.actor_id, public.app_current_tenant_role(), p_development, pass, visible, statement_timestamp(),
    units, CASE WHEN whole THEN '00000000-0000-0000-0000-000000000000'::uuid END)
  ON CONFLICT (tenant_id, actor_id) DO UPDATE SET role = excluded.role, development = excluded.development,
    seen = CASE WHEN whole THEN NULL ELSE m.seen END, pass_id = excluded.pass_id, pass_seen = excluded.pass_seen,
    pass_started_at = excluded.pass_started_at, pass_units = excluded.pass_units, pass_after = excluded.pass_after;
  -- NULL: a complete pass, its size is not known.
  RETURN QUERY SELECT pass, cardinality(units);
END
$pending$;

-- The next entries of this run, whether the member may see them or not: what he may not see, or no longer, has
-- to be removed. Only knowledge_search_refresh uses it. It moves on in the same transaction, so a page that
-- fails is looked at again.
CREATE FUNCTION public.knowledge_search_next(p_pass uuid, p_size integer) RETURNS uuid[]
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $next$
DECLARE
  progress public.knowledge_search_member;
  page uuid[];
BEGIN
  SELECT m.* INTO progress FROM public.knowledge_search_actor() a
  JOIN public.knowledge_search_member m ON m.tenant_id = a.tenant_id AND m.actor_id = a.actor_id
  WHERE m.pass_id = p_pass FOR UPDATE OF m;
  IF NOT FOUND THEN RAISE EXCEPTION 'This search pass was replaced' USING ERRCODE = '40001'; END IF;
  IF progress.pass_after IS NULL THEN
    page := progress.pass_units[1:p_size];
    UPDATE public.knowledge_search_member m SET pass_units = m.pass_units[p_size + 1:] WHERE m.pass_id = p_pass;
    RETURN page;
  END IF;
  SELECT coalesce(array_agg(found.id ORDER BY found.id), '{}') INTO page FROM (
    SELECT u.id FROM public.atomic_unit u
    WHERE u.tenant_id = progress.tenant_id AND u.workspace_key = '00000000-0000-0000-0000-000000000000' AND u.id > progress.pass_after
      AND (progress.development OR u.label_key NOT LIKE 'dev.%' OR EXISTS (SELECT FROM public.knowledge_search_projection p
        WHERE (p.tenant_id, p.workspace_key, p.actor_id, p.unit_id) = (u.tenant_id, u.workspace_key, progress.actor_id, u.id)))
    ORDER BY u.id LIMIT p_size
  ) found;
  UPDATE public.knowledge_search_member m SET pass_after = page[cardinality(page)] WHERE m.pass_id = p_pass AND cardinality(page) > 0;
  RETURN page;
END
$next$;

-- 5. Writes for the member of the connection, never for one that is named. The rows come from
-- knowledge_search_refresh. The reader checks each original again.
CREATE FUNCTION public.knowledge_search_store(p_units uuid[], p_rows public.knowledge_search_projection[]) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $store$
DECLARE
  actor record;
  stored integer;
BEGIN
  SELECT * INTO actor FROM public.knowledge_search_actor();
  IF NOT FOUND THEN RAISE EXCEPTION 'No active search membership' USING ERRCODE = '42501'; END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended('knowledge-search/' || actor.tenant_id || '/' || actor.actor_id, 0)) THEN
    RAISE EXCEPTION 'Concurrent projection refresh' USING ERRCODE = '55P03';
  END IF;
  -- Prepared questions and passages stay while the text they were made for stays.
  DELETE FROM public.knowledge_search_projection p
  WHERE p.tenant_id = actor.tenant_id AND p.workspace_key = actor.workspace_key AND p.actor_id = actor.actor_id
    AND p.unit_id = ANY(p_units)
    AND NOT EXISTS (SELECT FROM unnest(p_rows) r WHERE r.unit_id = p.unit_id AND (p.kind = 'text'
      OR (r.chunk_id IS NOT NULL AND r.development = p.development AND r.body_digest = p.body_digest)));
  INSERT INTO public.knowledge_search_projection AS p
    (tenant_id, workspace_key, actor_id, unit_id, development, label_key, run_note, source_hash,
     head_id, head_version, chunk_id, embedding_id, body_digest, kind, ordinal, terms, term_count, embedding)
  SELECT actor.tenant_id, actor.workspace_key, actor.actor_id, r.unit_id, r.development, r.label_key, r.run_note, r.source_hash,
    r.head_id, r.head_version, r.chunk_id, r.embedding_id, r.body_digest, 'text', 0, r.terms, r.term_count, r.embedding
  FROM unnest(p_rows) r WHERE r.unit_id = ANY(p_units)
  ON CONFLICT (tenant_id, workspace_key, actor_id, unit_id, kind, ordinal) DO UPDATE SET
    (development, label_key, run_note, source_hash, head_id, head_version, chunk_id, embedding_id,
     body_digest, terms, term_count, embedding, prepared_at) =
    (excluded.development, excluded.label_key, excluded.run_note, excluded.source_hash, excluded.head_id,
     excluded.head_version, excluded.chunk_id, excluded.embedding_id, excluded.body_digest, excluded.terms,
     excluded.term_count, excluded.embedding, transaction_timestamp())
  WHERE (p.source_hash, p.head_id, p.head_version, p.chunk_id, p.embedding_id, p.body_digest, p.terms, p.embedding, p.label_key, p.run_note)
    IS DISTINCT FROM (excluded.source_hash, excluded.head_id, excluded.head_version, excluded.chunk_id,
      excluded.embedding_id, excluded.body_digest, excluded.terms, excluded.embedding, excluded.label_key, excluded.run_note);
  GET DIAGNOSTICS stored = ROW_COUNT;
  UPDATE public.knowledge_search_projection p SET
    (label_key, run_note, source_hash, head_id, head_version, chunk_id, embedding_id, prepared_at) =
    (r.label_key, r.run_note, r.source_hash, r.head_id, r.head_version, r.chunk_id, r.embedding_id, transaction_timestamp())
  FROM unnest(p_rows) r
  WHERE p.tenant_id = actor.tenant_id AND p.workspace_key = actor.workspace_key AND p.actor_id = actor.actor_id
    AND p.unit_id = r.unit_id AND p.unit_id = ANY(p_units) AND p.kind <> 'text'
    AND (p.source_hash, p.head_id, p.head_version, p.chunk_id, p.embedding_id, p.label_key, p.run_note)
      IS DISTINCT FROM (r.source_hash, r.head_id, r.head_version, r.chunk_id, r.embedding_id, r.label_key, r.run_note);
  RETURN stored;
END
$store$;

-- 6. Reads the entries with the rights of the calling member. This is the one place that decides what is
-- searchable. Dated development records never own a head (historical_event in AtomicLabelRegistry); they stay
-- valid until a transition ends them. Any other entry without a head is not current.
-- Returns how many it looked at. 0: this run is through.
CREATE FUNCTION public.knowledge_search_refresh(p_pass uuid, p_size integer) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $refresh$
DECLARE
  units uuid[];
  with_development boolean;
  mailboxes uuid[];
  ready public.knowledge_search_projection[];
BEGIN
  IF current_user <> 'sara_app' OR NOT row_security_active('public.atomic_unit'::regclass)
    OR NOT row_security_active('public.atomic_unit_head'::regclass)
    OR NOT row_security_active('public.object_ref'::regclass) THEN
    RAISE EXCEPTION 'Source preparation requires invoker RLS' USING ERRCODE = '42501';
  END IF;
  units := public.knowledge_search_next(p_pass, p_size);
  IF cardinality(units) = 0 THEN RETURN 0; END IF;
  SELECT m.development INTO with_development FROM public.knowledge_search_member m WHERE m.pass_id = p_pass;
  PERFORM set_config('app.knowledge_edge_scope', '', true), set_config('app.knowledge_candidate_ids', '', true),
    set_config('app.atomic_unit_visibility_mode', CASE WHEN cardinality(units) > 100 THEN 'bulk' ELSE 'point' END, true);
  -- What came from mail is for the owner of the mailbox, while it is connected and not removed. This is
  -- mailboxReadAccountPredicate (MailboxReadAccess.ts) without read grants: the check of the original
  -- (readActorEmailSourceAccess) does not accept those either, so such an entry could never be shown.
  SELECT coalesce(array_agg(a.id), '{}') INTO mailboxes FROM public.integration_account a
  WHERE a.tenant_id = (SELECT public.app_current_tenant_id()) AND a.user_id = (SELECT public.app_current_user_id())
    AND a.status = 'active' AND NOT a.capabilities ? 'mail_archive';
  WITH changed AS MATERIALIZED (
    SELECT DISTINCT unit_id FROM unnest(units) t(unit_id)
  ), chunks AS MATERIALIZED (
    SELECT c.tenant_id, c.id, c.owner_atomic_unit_id, c.owner_head_key, c.owner_head_version, c.source_hash, c.updated_at,
      sha256(convert_to(c.chunk_text, 'UTF8')) AS body_digest,
      left(c.chunk_text, 160) ~ 'note [^[:space:]]+ (ready|fragen|status|stop|blocked|kopfplan|delivered)-' AS run_note
    FROM changed x
    JOIN public.atomic_unit_representation_binding b ON b.tenant_id = (SELECT public.app_current_tenant_id())
      AND b.workspace_key = '00000000-0000-0000-0000-000000000000' AND b.owner_kind = 'stored_unit' AND b.owner_atomic_unit_id = x.unit_id
    JOIN public.rag_chunk c ON c.tenant_id = b.tenant_id AND c.id = b.artifact_rag_chunk_id AND c.owner_atomic_unit_id = x.unit_id
    WHERE c.owner_kind = 'stored_unit' AND c.chunk_index = 0 AND c.is_current AND c.invalidated_at IS NULL
  ), sources AS MATERIALIZED (
    SELECT DISTINCT ON (u.id) u.tenant_id, u.workspace_key, (SELECT public.app_current_user_id()) AS actor_id, u.id AS unit_id,
      u.label_key LIKE 'dev.%' AS development, u.label_key, coalesce(c.run_note, false) AS run_note,
      u.canonical_meaning_hash AS source_hash,
      -- A record without a head is its own fixed version.
      coalesce(h.id, u.id) AS head_id, coalesce(h.head_version, 0) AS head_version, c.id AS chunk_id,
      e.id AS embedding_id, c.body_digest,
      coalesce(u.search_tsv, ''::tsvector) AS terms, coalesce(length(u.search_tsv), 0) AS term_count,
      e.vector_data::public.halfvec(1536) AS embedding,
      ARRAY[u.subject_object_ref_id, u.primary_scope_object_ref_id, u.value_object_ref_id] AS about
    FROM changed x
    JOIN public.atomic_unit u ON u.id = x.unit_id
    LEFT JOIN public.atomic_unit_head h ON (h.tenant_id, h.workspace_key, h.current_unit_id) = (u.tenant_id, u.workspace_key, u.id)
    JOIN public.object_ref subject ON subject.tenant_id = u.tenant_id AND subject.id = u.subject_object_ref_id
    JOIN public.object_ref scope ON scope.tenant_id = u.tenant_id AND scope.id = u.primary_scope_object_ref_id
    LEFT JOIN chunks c ON c.tenant_id = u.tenant_id AND c.owner_atomic_unit_id = u.id
      AND CASE WHEN h.id IS NULL THEN c.owner_head_key IS NULL
        ELSE c.owner_head_key = encode(h.head_key_hash, 'hex') AND c.owner_head_version = h.head_version END
    LEFT JOIN public.prepared_chunk_embedding e ON e.tenant_id = c.tenant_id AND e.rag_chunk_id = c.id
      AND e.source_hash = c.source_hash AND e.status = 'ready' AND e.is_current AND e.invalidated_at IS NULL
      AND e.embedding_provider = 'openai' AND e.embedding_model = 'text-embedding-3-small'
      AND e.embedding_dim = 1536 AND e.embedding_version = 1
    WHERE u.tenant_id = (SELECT public.app_current_tenant_id())
      AND u.workspace_key = '00000000-0000-0000-0000-000000000000'
      AND (h.exposure_state = 'active' OR (h.id IS NULL AND u.label_key IN ('dev.owner_statement', 'dev.decision', 'dev.finding') AND (
        SELECT t.next_state = 'active' AND t.effective_at <= now() FROM public.atomic_unit_transition t
        WHERE (t.tenant_id, t.workspace_key, t.unit_id) = (u.tenant_id, u.workspace_key, u.id)
        ORDER BY t.unit_sequence DESC LIMIT 1)))
      AND (u.valid_from IS NULL OR u.valid_from <= now()) AND (u.valid_until IS NULL OR u.valid_until > now())
      AND (u.label_key NOT LIKE 'dev.%' OR (with_development AND u.qualifiers_json#>>'{fields,is_test}' = 'false'))
      AND NOT subject.no_ai_usage AND subject.deleted_at IS NULL
      AND NOT scope.no_ai_usage AND scope.deleted_at IS NULL
      AND (subject.visibility_scope = 'tenant' OR subject.owner_user_id = (SELECT public.app_current_user_id()))
      AND (scope.visibility_scope = 'tenant' OR scope.owner_user_id = (SELECT public.app_current_user_id()))
      AND EXISTS (SELECT FROM public.user_roles r JOIN public.user_profiles p USING (tenant_id, user_id)
        WHERE r.tenant_id = (SELECT public.app_current_tenant_id()) AND r.user_id = (SELECT public.app_current_user_id())
          AND r.role::text = (SELECT public.app_current_tenant_role()) AND p.is_active)
      AND NOT EXISTS (SELECT FROM public.atomic_unit_sara_hidden_v1 sh
        WHERE (sh.tenant_id, sh.workspace_key, sh.unit_id) = (u.tenant_id, u.workspace_key, u.id))
      AND NOT EXISTS (SELECT FROM public.atomic_unit_trash t
        WHERE (t.tenant_id, t.workspace_key, t.unit_id) = (u.tenant_id, u.workspace_key, u.id) AND t.deleted_at IS NOT NULL)
      AND (u.value_object_ref_id IS NULL OR EXISTS (SELECT FROM public.object_ref v
        WHERE v.tenant_id = u.tenant_id AND v.id = u.value_object_ref_id AND NOT v.no_ai_usage AND v.deleted_at IS NULL
          AND (v.visibility_scope = 'tenant' OR v.owner_user_id = (SELECT public.app_current_user_id()))))
      AND NOT EXISTS (SELECT FROM public.atomic_unit_evidence ev
        LEFT JOIN public.object_ref r ON r.tenant_id = ev.tenant_id AND r.id = ev.evidence_object_ref_id
        WHERE (ev.tenant_id, ev.workspace_key, ev.unit_id) = (u.tenant_id, u.workspace_key, u.id)
          AND (r.id IS NULL OR r.no_ai_usage OR r.deleted_at IS NOT NULL
            OR (r.visibility_scope <> 'tenant' AND r.owner_user_id IS DISTINCT FROM (SELECT public.app_current_user_id()))))
      AND NOT EXISTS (SELECT FROM public.atomic_unit_derivation_source d
        LEFT JOIN public.object_ref r ON r.tenant_id = d.tenant_id AND r.id = d.source_object_ref_id
        WHERE (d.tenant_id, d.workspace_key, d.unit_id) = (u.tenant_id, u.workspace_key, u.id)
          AND (r.id IS NULL OR r.no_ai_usage OR r.deleted_at IS NOT NULL
            OR (r.visibility_scope <> 'tenant' AND r.owner_user_id IS DISTINCT FROM (SELECT public.app_current_user_id()))
            OR r.source_hash IS DISTINCT FROM encode(d.source_hash, 'hex')
            OR r.source_version::text IS DISTINCT FROM d.source_version))
    ORDER BY u.id, (c.id IS NULL), h.updated_at DESC, h.id DESC, c.updated_at DESC, c.id DESC
  ), mail AS MATERIALIZED (
    -- Everything an entry of this page is about or comes from that is a mail, or a file and so perhaps an attachment.
    SELECT DISTINCT l.unit_id, r.object_type, r.object_id FROM (
      SELECT s.unit_id, about.id FROM sources s CROSS JOIN LATERAL unnest(s.about) about(id) WHERE about.id IS NOT NULL
      UNION ALL SELECT s.unit_id, ev.evidence_object_ref_id FROM sources s JOIN public.atomic_unit_evidence ev
        ON (ev.tenant_id, ev.workspace_key, ev.unit_id) = (s.tenant_id, s.workspace_key, s.unit_id)
      UNION ALL SELECT s.unit_id, d.source_object_ref_id FROM sources s JOIN public.atomic_unit_derivation_source d
        ON (d.tenant_id, d.workspace_key, d.unit_id) = (s.tenant_id, s.workspace_key, s.unit_id)
    ) l JOIN public.object_ref r ON r.tenant_id = (SELECT public.app_current_tenant_id()) AND r.id = l.id
    WHERE r.object_type IN ('email_message', 'email_thread', 'email_attachment', 'asset', 'asset_version')
  ), other_mailbox AS MATERIALIZED (
    SELECT DISTINCT m.unit_id FROM mail m WHERE NOT CASE m.object_type
      WHEN 'email_message' THEN EXISTS (SELECT FROM public.email_message x WHERE x.id = m.object_id
        AND x.tenant_id = (SELECT public.app_current_tenant_id()) AND x.user_id = (SELECT public.app_current_user_id()) AND x.source_account_id = ANY(mailboxes))
      WHEN 'email_thread' THEN EXISTS (SELECT FROM public.email_thread x WHERE x.id = m.object_id
        AND x.tenant_id = (SELECT public.app_current_tenant_id()) AND x.user_id = (SELECT public.app_current_user_id()) AND x.source_account_id = ANY(mailboxes))
      WHEN 'email_attachment' THEN EXISTS (SELECT FROM public.email_attachment x WHERE x.id = m.object_id
        AND x.tenant_id = (SELECT public.app_current_tenant_id()) AND x.user_id = (SELECT public.app_current_user_id()) AND x.source_account_id = ANY(mailboxes))
      -- A file: free when it did not come with a mail, otherwise one of its mails has to be in an own mailbox.
      ELSE EXISTS (SELECT FROM public.assets f
        LEFT JOIN LATERAL (
          SELECT count(*) AS links, coalesce(bool_or(x.id IS NOT NULL), false) AS own FROM (
            SELECT t.email_message_id AS id FROM public.email_attachment t WHERE t.tenant_id = f.tenant_id AND t.asset_id = f.id
            UNION ALL SELECT p.source_parent_id FROM public.asset_sources p WHERE p.asset_id = f.id AND p.source_parent_type = 'email_message'
            UNION ALL SELECT t.email_message_id FROM public.asset_sources p LEFT JOIN public.email_attachment t
              ON t.tenant_id = f.tenant_id AND t.id = p.source_parent_id WHERE p.asset_id = f.id AND p.source_parent_type = 'email_attachment'
          ) came_with LEFT JOIN public.email_message x ON x.id = came_with.id
            AND x.tenant_id = f.tenant_id AND x.user_id = (SELECT public.app_current_user_id()) AND x.source_account_id = ANY(mailboxes)
        ) mails ON true
        WHERE f.tenant_id = (SELECT public.app_current_tenant_id()) AND (mails.links = 0 OR mails.own)
          AND f.id = CASE m.object_type WHEN 'asset' THEN m.object_id
            ELSE (SELECT v.asset_id FROM public.asset_versions v WHERE v.id = m.object_id) END)
    END
  )
  SELECT coalesce(array_agg(ROW(s.tenant_id, s.workspace_key, s.actor_id, s.unit_id, 'text', 0, s.development, s.label_key,
      s.run_note, s.source_hash, s.head_id, s.head_version, s.chunk_id, s.embedding_id, s.body_digest, s.terms, s.term_count,
      s.embedding, NULL, now())::public.knowledge_search_projection), '{}')
    INTO ready FROM sources s WHERE NOT EXISTS (SELECT FROM other_mailbox o WHERE o.unit_id = s.unit_id);
  PERFORM public.knowledge_search_store(units, ready);
  RETURN cardinality(units);
END
$refresh$;

-- 7. False when a later run has started: that one looks at everything this one saw.
CREATE FUNCTION public.knowledge_search_finish(p_pass uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $finish$
BEGIN
  UPDATE public.knowledge_search_member m SET
    complete_on = CASE WHEN m.seen IS NULL THEN (m.pass_started_at AT TIME ZONE 'UTC')::date ELSE m.complete_on END,
    embedding_runtime = CASE WHEN m.seen IS NULL THEN NULL ELSE m.embedding_runtime END,
    seen = m.pass_seen, checked_at = m.pass_started_at, pass_id = NULL, pass_seen = NULL, pass_started_at = NULL, pass_units = NULL, pass_after = NULL,
    next_boundary = least(
      (SELECT u.valid_from FROM public.atomic_unit u WHERE u.tenant_id = m.tenant_id
        AND u.workspace_key = '00000000-0000-0000-0000-000000000000' AND u.valid_from > m.pass_started_at ORDER BY u.valid_from LIMIT 1),
      (SELECT u.valid_until FROM public.atomic_unit u WHERE u.tenant_id = m.tenant_id
        AND u.workspace_key = '00000000-0000-0000-0000-000000000000' AND u.valid_until > m.pass_started_at ORDER BY u.valid_until LIMIT 1))
  WHERE m.pass_id = p_pass;
  RETURN FOUND;
END
$finish$;

-- 8. The meaning of an entry needs a vector, a vector needs a key. Entries stored before there was one wait here.
CREATE FUNCTION public.knowledge_search_without_vector(p_after uuid, p_size integer) RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $waiting$
  SELECT coalesce(array_agg(page.unit_id ORDER BY page.unit_id), '{}') FROM (
    SELECT p.unit_id FROM public.knowledge_search_actor() a
    JOIN public.knowledge_search_projection p ON (p.tenant_id, p.workspace_key, p.actor_id) = (a.tenant_id, a.workspace_key, a.actor_id)
    WHERE p.kind = 'text' AND p.embedding IS NULL AND NOT p.development
      AND p.unit_id > coalesce(p_after, '00000000-0000-0000-0000-000000000000')
    ORDER BY p.unit_id LIMIT p_size
  ) page;
$waiting$;
CREATE FUNCTION public.knowledge_search_vectors_requested(p_runtime text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $requested$
  UPDATE public.knowledge_search_member m SET embedding_runtime = p_runtime
  FROM public.knowledge_search_actor() a WHERE m.tenant_id = a.tenant_id AND m.actor_id = a.actor_id;
$requested$;

-- 9. Questions and passages that an operator prepared for texts this member already has. A changed text or a
-- missing right drops them. Not for the application.
CREATE FUNCTION public.knowledge_search_add_material(
  p_units uuid[], p_kinds text[], p_ordinals integer[], p_digests text[], p_embeddings public.halfvec[]
) RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $material$
  WITH added AS (
    INSERT INTO public.knowledge_search_projection AS p
      (tenant_id, workspace_key, actor_id, unit_id, development, label_key, run_note, source_hash,
       head_id, head_version, chunk_id, embedding_id, body_digest, kind, ordinal, embedding)
    SELECT t.tenant_id, t.workspace_key, t.actor_id, t.unit_id, t.development, t.label_key, t.run_note, t.source_hash,
      t.head_id, t.head_version, t.chunk_id, t.embedding_id, t.body_digest, i.kind, i.ordinal, i.embedding
    FROM unnest(p_units, p_kinds, p_ordinals, p_digests, p_embeddings) i(unit_id, kind, ordinal, digest, embedding)
    JOIN public.knowledge_search_actor() a ON true
    JOIN public.knowledge_search_projection t ON (t.tenant_id, t.workspace_key, t.actor_id, t.unit_id, t.kind, t.ordinal)
      = (a.tenant_id, a.workspace_key, a.actor_id, i.unit_id, 'text', 0)
    WHERE i.kind IN ('part', 'question') AND t.chunk_id IS NOT NULL AND i.digest = encode(t.body_digest, 'hex')
    ON CONFLICT (tenant_id, workspace_key, actor_id, unit_id, kind, ordinal) DO UPDATE SET
      (body_digest, embedding, prepared_at) = (excluded.body_digest, excluded.embedding, transaction_timestamp())
    WHERE (p.body_digest, p.embedding) IS DISTINCT FROM (excluded.body_digest, excluded.embedding)
    RETURNING 1
  ) SELECT count(*)::integer FROM added;
$material$;

REVOKE ALL ON FUNCTION public.knowledge_search_pending(boolean), public.knowledge_search_next(uuid, integer),
  public.knowledge_search_store(uuid[], public.knowledge_search_projection[]), public.knowledge_search_refresh(uuid, integer),
  public.knowledge_search_finish(uuid), public.knowledge_search_without_vector(uuid, integer),
  public.knowledge_search_vectors_requested(text),
  public.knowledge_search_add_material(uuid[], text[], integer[], text[], public.halfvec[])
  FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT EXECUTE ON FUNCTION public.knowledge_search_pending(boolean), public.knowledge_search_next(uuid, integer),
  public.knowledge_search_store(uuid[], public.knowledge_search_projection[]), public.knowledge_search_refresh(uuid, integer),
  public.knowledge_search_finish(uuid), public.knowledge_search_without_vector(uuid, integer),
  public.knowledge_search_vectors_requested(text) TO sara_app;

-- 10. Members a script prepared until now. Their material is complete up to its last change, so it is not a first
-- fill. Everything is looked at once more: without a role that fits, the next run is a complete pass.
ALTER TABLE public.knowledge_search_projection NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_search_member NO FORCE ROW LEVEL SECURITY;
INSERT INTO public.knowledge_search_member (tenant_id, actor_id, role, development, checked_at, complete_on)
SELECT p.tenant_id, p.actor_id, '', bool_or(p.development), max(p.prepared_at), (max(p.prepared_at) AT TIME ZONE 'UTC')::date
FROM public.knowledge_search_projection p WHERE p.kind = 'text' GROUP BY p.tenant_id, p.actor_id;
ALTER TABLE public.knowledge_search_member FORCE ROW LEVEL SECURITY;
ALTER TABLE public.knowledge_search_projection FORCE ROW LEVEL SECURITY;
