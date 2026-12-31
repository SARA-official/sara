-- (SPEC-1.119-Epoch-Live.md Abschnitt S26, decided 17.12.2026 21:31 Vienna:
-- "Wir brauchen eine finale Loesung dafuer. Danach aufpassen, dass andere Karten das
-- nicht wieder brechen.").
-- publish_knowledge_read_order is called from the read transaction
-- (KnowledgeAtomicReadGateway, REPEATABLE READ). The row lock of S25 on the revision row
-- (FOR SHARE OF r) therefore turns every revision bump between snapshot and call into
-- "could not serialize access due to concurrent update": on Demo 38 of 56 publications
-- failed at 1.25 bumps per second. The check itself stays: it runs inside the snapshot of
-- the reading, where the epoch row and the revision row were written together by the same
-- trigger, and the order is a function of the immutable members of the epoch. Fresh set and
-- continuation stay as in S25 (reader policy, chain fence, built_at cut).
-- Unchanged: fence conditions, insert, count checks, grants. No lock clause any more.
SET LOCAL ROLE sara_migration_admin;
SET LOCAL search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION public.publish_knowledge_read_order(
  target uuid, request_key bytea, channel text, positions bigint[], primary_count bigint,
  other_count bigint, inactive_count bigint, searched bigint, unembedded bigint
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $order$
DECLARE
  n bigint := cardinality(positions);
  written bigint;
BEGIN
  IF NOT EXISTS (
    SELECT FROM public.knowledge_read_epoch_v1 e
    JOIN public.knowledge_delivery_revision r USING(tenant_id,workspace_key)
    JOIN public.user_roles u ON u.tenant_id=e.tenant_id AND u.user_id=e.actor_id AND u.role=e.tenant_role
    JOIN public.user_profiles p ON p.tenant_id=u.tenant_id AND p.user_id=u.user_id
    WHERE e.epoch=target AND e.ready AND p.is_active
      AND e.tenant_id=public.app_current_tenant_id() AND e.actor_id=public.app_current_user_id()
      AND e.tenant_role=public.app_current_tenant_role() AND NOT public.app_is_platform_admin()
      AND encode(e.scope_digest,'hex')=current_setting('app.knowledge_scope_hash',true)
      AND encode(request_key,'hex')=current_setting('app.knowledge_request_hash',true)
      AND r.source_revision=e.tracked_revision AND r.index_revision=r.source_revision
      AND r.format_version=e.format_version
      AND r.next_validity_change_at IS NOT DISTINCT FROM e.next_boundary
      AND (e.next_boundary IS NULL OR e.next_boundary>clock_timestamp())
      AND n=primary_count+other_count+inactive_count AND primary_count>=0 AND other_count>=0
      AND inactive_count>=0 AND searched>=n AND unembedded BETWEEN 0 AND searched
  ) THEN RETURN false; END IF;

  INSERT INTO public.knowledge_read_request_v1(epoch,request_digest,branch,phase,
    last_persisted_ordinal,exact_total,checked_group_counts,complete)
  VALUES(target,request_key,channel,'ranked',n,n,jsonb_build_object('primary',primary_count,
    'other',other_count,'inactive',inactive_count,'searched',searched,'withoutVector',unembedded),true)
  ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.knowledge_read_order_v1(epoch,request_digest,branch,ordinal,row_key,version_digest)
    SELECT target,request_key,channel,i.ordinal,m.d,m.version_digest
    FROM unnest(positions) WITH ORDINALITY i(d,ordinal)
    JOIN public.knowledge_read_member_v1 m ON m.epoch=target AND m.d=i.d;
  GET DIAGNOSTICS written = ROW_COUNT;
  IF written<>n THEN RAISE EXCEPTION 'KNOWLEDGE_ORDER_MEMBER_MISSING'; END IF;
  RETURN true;
END
$order$;
REVOKE ALL ON FUNCTION public.publish_knowledge_read_order(uuid,bytea,text,bigint[],bigint,bigint,bigint,bigint,bigint)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.publish_knowledge_read_order(uuid,bytea,text,bigint[],bigint,bigint,bigint,bigint,bigint)
  TO sara_app;
