-- A draft cannot serve a dictionary read. Its partial word/suffix counts
-- were discarded by finish, but each append scanned the growing epoch again.
-- Keep the complete aggregate once, after seal assigns the final tie values
-- and before the revision lock. The existing final fence thus checks expiry
-- after the expensive work. The complete marker and ready flip still commit
-- together. In-place delta maintenance is independent and stays unchanged.
SET LOCAL ROLE sara_migration_admin;
SET LOCAL search_path = pg_catalog, public, pg_temp;

DO $migration$
DECLARE
  publisher constant regprocedure :=
    'public.publish_knowledge_read_epoch(uuid,bigint,bigint,integer,timestamptz,text,jsonb)'::regprocedure;
  original text;
  previous_acl aclitem[];
  patched text;
  append_start integer;
  append_end integer;
  stats_start integer;
  stats_end integer;
  aggregate_sql text;
  draft_guard constant text := 'AND e.format_version=expected_format AND e.tracked_revision>=expected_source)';
  seal constant text := '  PERFORM public.knowledge_read_epoch_seal(target);';
  preflight constant text := $check$  -- Avoid sealing a broken chain. Pending keys remain on the live overlay.
  -- This unlocked check only refuses work. The locked check below publishes.
  IF NOT EXISTS (
    SELECT FROM public.knowledge_read_epoch_v1 e
    JOIN public.knowledge_delivery_revision r
      ON r.tenant_id=e.tenant_id AND r.workspace_key=e.workspace_key AND r.format_version=e.format_version
    WHERE e.epoch=target AND NOT e.ready AND e.tenant_id=tenant AND e.workspace_key=workspace
      AND e.actor_id=actor AND e.tenant_role=audience AND e.scope_digest=scope
      AND e.format_version=expected_format AND e.tracked_revision>=r.source_revision
      AND r.source_revision=r.index_revision AND e.next_boundary IS NOT DISTINCT FROM r.next_validity_change_at
      AND (e.next_boundary IS NULL OR e.next_boundary>clock_timestamp())
  ) THEN RETURN NULL; END IF;
$check$;
BEGIN
  -- V20261219002000. Refuse an unknown body or security context before
  -- modifying a SECURITY DEFINER function. Retain its exact header and ACL.
  SELECT pg_get_functiondef(p.oid), p.proacl INTO STRICT original, previous_acl
    FROM pg_proc p
    WHERE p.oid=publisher AND p.proowner=current_user::regrole AND p.prosecdef
      AND p.proconfig=ARRAY['search_path=pg_catalog, pg_temp']
      AND md5(p.prosrc)='acedce213b6defc754aeb17e6aa6546c';

  append_start := strpos(original, '    -- Stats for new symbols only.');
  append_end := strpos(original, '    RETURN jsonb_array_length(batch->''members'');');
  stats_start := strpos(original, '  -- Compute full stats and mark complete in the same transaction as the ready flip.');
  stats_end := strpos(original, '  INSERT INTO public.knowledge_read_symbol_stats_epoch_v1 (epoch, complete)' || chr(10) ||
                                '    VALUES (target, true)');
  IF NOT (append_start > 0 AND append_end > append_start AND stats_start > append_end AND stats_end > stats_start
          AND strpos(original, draft_guard) > 0 AND strpos(original, seal) > 0) THEN
    RAISE EXCEPTION 'Unexpected knowledge epoch publisher layout';
  END IF;

  -- Lift the original DELETE/INSERT unchanged. Keep DELETE for inherited
  -- stats and drafts begun by an earlier release.
  aggregate_sql := substr(original, stats_start, stats_end - stats_start);
  patched := substr(original, 1, append_start - 1)
          || substr(original, append_end, stats_start - append_end)
          || substr(original, stats_end);
  patched := replace(patched, seal, preflight || seal || chr(10) || aggregate_sql);

  -- Use the live draft boundary. A tracked boundary refresh may already
  -- have advanced it since start. An expired draft returns the existing
  -- refusal result before another block or seal. Abandon remains available.
  patched := replace(patched, draft_guard,
    'AND e.format_version=expected_format AND e.tracked_revision>=expected_source' || chr(10) ||
    '      AND (e.next_boundary IS NULL OR e.next_boundary>clock_timestamp()))');
  EXECUTE patched;

  IF NOT EXISTS (
    SELECT FROM pg_proc p WHERE p.oid=publisher AND p.proowner=current_user::regrole AND p.prosecdef
      AND p.proconfig=ARRAY['search_path=pg_catalog, pg_temp']
      AND p.proacl IS NOT DISTINCT FROM previous_acl
  ) THEN
    RAISE EXCEPTION 'Knowledge epoch publisher identity or permissions changed';
  END IF;
END
$migration$;
