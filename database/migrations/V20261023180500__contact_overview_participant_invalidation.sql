-- Refresh only source participants. Keep the existing clock-driven next_refresh_at path.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = pg_catalog, public;
DO $$ BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION 'Contact projection migration requires sara_migration_admin' USING ERRCODE='42501';
  END IF;
END $$;

-- Same strings/arrays/value|email|address|raw shapes as AuthorizedContactScope.addressesFrom.
-- emailAddress also admits the provider attendee representation; no recursive unrelated keys.
CREATE FUNCTION public.contact_overview_projection_addresses_v1(p_values jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path=pg_catalog,public AS $$
  WITH RECURSIVE entries(value) AS (
    SELECT p_values
    UNION ALL
    SELECT child.value FROM entries entry CROSS JOIN LATERAL (
      SELECT value FROM jsonb_array_elements(CASE WHEN jsonb_typeof(entry.value)='array'
        THEN entry.value ELSE '[]'::jsonb END)
      UNION ALL
      SELECT COALESCE(NULLIF(entry.value->'value','null'::jsonb),
        NULLIF(entry.value->'email','null'::jsonb),NULLIF(entry.value->'address','null'::jsonb),
        NULLIF(entry.value->'raw','null'::jsonb),NULLIF(entry.value->'emailAddress','null'::jsonb))
      WHERE jsonb_typeof(entry.value)='object'
    ) child WHERE child.value IS NOT NULL AND child.value <> 'null'::jsonb
  )
  SELECT COALESCE(array_agg(DISTINCT lower(btrim(value #>> '{}'))),'{}'::text[])
  FROM entries WHERE jsonb_typeof(value)='string'
    AND btrim(value #>> '{}') ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
$$;
REVOKE ALL ON FUNCTION public.contact_overview_projection_addresses_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.contact_overview_projection_addresses_v1(jsonb) TO sara_app,service_role;

-- Resolve through canonical links AND legacy contact addresses (including cold/cleared pages).
-- No NULL-contact fallback. The existing definer invalidator retains its RLS and tx dedupe.
CREATE FUNCTION public.contact_overview_projection_invalidate_participants_v1(
  p_tenant_id uuid,p_principal_id uuid,p_contact_ids uuid[],p_addresses text[],p_clear boolean
) RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE target uuid; changed integer := 0; normalized text[];
BEGIN
  IF p_tenant_id IS NULL OR pg_trigger_depth()=0
     OR public.app_can_access_tenant(p_tenant_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'Contact participant invalidation requires a tenant-scoped source trigger'
      USING ERRCODE='42501';
  END IF;
  normalized := public.contact_overview_projection_addresses_v1(to_jsonb(p_addresses));
  FOR target IN
    SELECT person.id FROM public.contact person
    WHERE person.tenant_id=p_tenant_id AND person.deleted_at IS NULL AND (
      person.id=ANY(COALESCE(p_contact_ids,'{}'::uuid[]))
      OR public.contact_overview_projection_addresses_v1(
        jsonb_build_array(person.contacts->'email',person.contacts->'emails')) && normalized
      OR EXISTS (SELECT 1 FROM public.contact_channel_link link
        JOIN public.contact_point point ON point.id=link.contact_point_id
          AND point.tenant_id=link.tenant_id AND point.type='email'
        WHERE link.tenant_id=p_tenant_id AND link.person_id=person.id AND link.type='email'
          AND lower(btrim(point.value_norm))=ANY(normalized))
    )
  LOOP
    changed := changed + public.contact_overview_projection_invalidate_v1(
      p_tenant_id,p_principal_id,target,p_clear);
  END LOOP;
  RETURN changed;
END $$;
REVOKE ALL ON FUNCTION public.contact_overview_projection_invalidate_participants_v1(uuid,uuid,uuid[],text[],boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.contact_overview_projection_invalidate_participants_v1(uuid,uuid,uuid[],text[],boolean) TO sara_app,service_role;

CREATE OR REPLACE FUNCTION public.contact_overview_projection_email_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE contacts uuid[];
BEGIN
  IF TG_OP <> 'INSERT' THEN
    SELECT array_agg(DISTINCT contact_id) INTO contacts FROM public.email_contact_link
      WHERE tenant_id=OLD.tenant_id AND email_message_id=OLD.id;
    PERFORM public.contact_overview_projection_invalidate_participants_v1(
      OLD.tenant_id,OLD.user_id,contacts,
      public.contact_overview_projection_addresses_v1(jsonb_build_array(
        OLD.from_email_norm,OLD.to_emails_norm,OLD.cc_emails_norm,OLD.bcc_emails_norm,
        OLD.from_addr,OLD.to_addrs,OLD.cc_addrs,OLD.bcc_addrs)),
      TG_OP='DELETE' OR (TG_OP='UPDATE' AND (
        (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
        OR (OLD.tenant_id,OLD.user_id,OLD.source_account_id)
          IS DISTINCT FROM (NEW.tenant_id,NEW.user_id,NEW.source_account_id))));
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.deleted_at IS NULL THEN
    SELECT array_agg(DISTINCT contact_id) INTO contacts FROM public.email_contact_link
      WHERE tenant_id=NEW.tenant_id AND email_message_id=NEW.id;
    PERFORM public.contact_overview_projection_invalidate_participants_v1(
      NEW.tenant_id,NEW.user_id,contacts,
      public.contact_overview_projection_addresses_v1(jsonb_build_array(
        NEW.from_email_norm,NEW.to_emails_norm,NEW.cc_emails_norm,NEW.bcc_emails_norm,
        NEW.from_addr,NEW.to_addrs,NEW.cc_addrs,NEW.bcc_addrs)),false);
  END IF;
  RETURN NULL;
END $$;

-- Cascaded link deletions can run after their parent vanished. The OLD link still identifies
-- one exact contact and tenant; clearing that contact across principals is safe and complete.
CREATE OR REPLACE FUNCTION public.contact_overview_projection_email_link_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE message_row record;
BEGIN
  IF TG_OP='UPDATE' AND to_jsonb(OLD) IS NOT DISTINCT FROM to_jsonb(NEW) THEN RETURN NULL; END IF;
  IF TG_OP <> 'INSERT' THEN
    SELECT tenant_id,user_id INTO message_row FROM public.email_message
      WHERE id=OLD.email_message_id AND tenant_id=OLD.tenant_id;
    PERFORM public.contact_overview_projection_invalidate_v1(
      OLD.tenant_id,CASE WHEN FOUND THEN message_row.user_id ELSE NULL END,OLD.contact_id,
      TG_OP='DELETE' OR NOT FOUND OR (TG_OP='UPDATE' AND
        (OLD.tenant_id,OLD.email_message_id,OLD.contact_id)
          IS DISTINCT FROM (NEW.tenant_id,NEW.email_message_id,NEW.contact_id)));
  END IF;
  IF TG_OP <> 'DELETE' THEN
    SELECT tenant_id,user_id INTO message_row FROM public.email_message
      WHERE id=NEW.email_message_id AND tenant_id=NEW.tenant_id;
    IF FOUND THEN
      PERFORM public.contact_overview_projection_invalidate_v1(
        NEW.tenant_id,message_row.user_id,NEW.contact_id,false);
    END IF;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION public.contact_overview_projection_thread_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE contacts uuid[]; addresses text[];
BEGIN
  IF TG_OP='UPDATE' AND (to_jsonb(OLD)-ARRAY['updated_at','ingested_at','source_etag','source_last_modified_at'])
      IS NOT DISTINCT FROM (to_jsonb(NEW)-ARRAY['updated_at','ingested_at','source_etag','source_last_modified_at'])
    THEN RETURN NULL; END IF;
  IF TG_OP <> 'INSERT' THEN
    SELECT array_agg(DISTINCT participant.contact_id),array_agg(DISTINCT participant.email_norm)
      INTO contacts,addresses FROM (
        SELECT contact_id,email_norm FROM public.thread_participant WHERE thread_id=OLD.id
        UNION ALL
        SELECT link.contact_id,NULL::text FROM public.email_contact_link link
          JOIN public.email_message message ON message.id=link.email_message_id
            AND message.tenant_id=link.tenant_id
          WHERE message.tenant_id=OLD.tenant_id AND message.user_id=OLD.user_id AND message.thread_id=OLD.id
      ) participant;
    PERFORM public.contact_overview_projection_invalidate_participants_v1(
      OLD.tenant_id,OLD.user_id,contacts,addresses,TG_OP='DELETE' OR (TG_OP='UPDATE' AND (
        (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
        OR (OLD.tenant_id,OLD.user_id,OLD.source_account_id)
          IS DISTINCT FROM (NEW.tenant_id,NEW.user_id,NEW.source_account_id))));
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.deleted_at IS NULL THEN
    SELECT array_agg(DISTINCT participant.contact_id),array_agg(DISTINCT participant.email_norm)
      INTO contacts,addresses FROM (
        SELECT contact_id,email_norm FROM public.thread_participant WHERE thread_id=NEW.id
        UNION ALL
        SELECT link.contact_id,NULL::text FROM public.email_contact_link link
          JOIN public.email_message message ON message.id=link.email_message_id
            AND message.tenant_id=link.tenant_id
          WHERE message.tenant_id=NEW.tenant_id AND message.user_id=NEW.user_id AND message.thread_id=NEW.id
      ) participant;
    PERFORM public.contact_overview_projection_invalidate_participants_v1(
      NEW.tenant_id,NEW.user_id,contacts,addresses,false);
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NULL;
END $$;
DROP TRIGGER contact_overview_projection_thread_change ON public.email_thread;
CREATE CONSTRAINT TRIGGER contact_overview_projection_thread_change
  AFTER INSERT OR UPDATE OF tenant_id,user_id,source_account_id,last_sender,updated_at,deleted_at
  ON public.email_thread DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_thread_change_v1();
CREATE TRIGGER contact_overview_projection_thread_delete BEFORE DELETE ON public.email_thread
  FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_thread_change_v1();

CREATE FUNCTION public.contact_overview_projection_participant_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE thread_row record;
BEGIN
  IF TG_OP='UPDATE' AND (OLD.thread_id,OLD.contact_id,OLD.email_norm,OLD.role)
      IS NOT DISTINCT FROM (NEW.thread_id,NEW.contact_id,NEW.email_norm,NEW.role) THEN RETURN NULL; END IF;
  IF TG_OP <> 'INSERT' THEN
    SELECT tenant_id,user_id INTO thread_row FROM public.email_thread WHERE id=OLD.thread_id;
    IF FOUND THEN
      PERFORM public.contact_overview_projection_invalidate_participants_v1(
        thread_row.tenant_id,thread_row.user_id,ARRAY[OLD.contact_id],ARRAY[OLD.email_norm],
        TG_OP='DELETE' OR (TG_OP='UPDATE' AND (OLD.thread_id,OLD.contact_id,OLD.email_norm)
          IS DISTINCT FROM (NEW.thread_id,NEW.contact_id,NEW.email_norm)));
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    SELECT tenant_id,user_id INTO thread_row FROM public.email_thread WHERE id=NEW.thread_id;
    IF FOUND THEN
      PERFORM public.contact_overview_projection_invalidate_participants_v1(
        thread_row.tenant_id,thread_row.user_id,ARRAY[NEW.contact_id],ARRAY[NEW.email_norm],false);
    END IF;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.contact_overview_projection_participant_change_v1() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER contact_overview_projection_participant_change
  AFTER INSERT OR DELETE OR UPDATE OF thread_id,contact_id,email_norm,role ON public.thread_participant
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION public.contact_overview_projection_participant_change_v1();

CREATE OR REPLACE FUNCTION public.contact_overview_projection_calendar_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE addresses text[];
BEGIN
  IF TG_OP <> 'INSERT' THEN
    SELECT public.contact_overview_projection_addresses_v1(jsonb_build_array(
      jsonb_agg(attendee.email),OLD.raw->'attendees',OLD.raw->'organizer'->'email',
      OLD.raw->'organizer'->'emailAddress'->'address')) INTO addresses
      FROM public.calendar_attendee attendee WHERE attendee.calendar_event_id=OLD.id;
    PERFORM public.contact_overview_projection_invalidate_participants_v1(
      OLD.tenant_id,OLD.user_id,'{}'::uuid[],addresses,TG_OP='DELETE' OR (TG_OP='UPDATE' AND (
        (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
        OR (OLD.tenant_id,OLD.user_id,OLD.source_account_id)
          IS DISTINCT FROM (NEW.tenant_id,NEW.user_id,NEW.source_account_id))));
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.deleted_at IS NULL THEN
    SELECT public.contact_overview_projection_addresses_v1(jsonb_build_array(
      jsonb_agg(attendee.email),NEW.raw->'attendees',NEW.raw->'organizer'->'email',
      NEW.raw->'organizer'->'emailAddress'->'address')) INTO addresses
      FROM public.calendar_attendee attendee WHERE attendee.calendar_event_id=NEW.id;
    PERFORM public.contact_overview_projection_invalidate_participants_v1(
      NEW.tenant_id,NEW.user_id,'{}'::uuid[],addresses,false);
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NULL;
END $$;
DROP TRIGGER contact_overview_projection_calendar_change ON public.calendar_event;
CREATE CONSTRAINT TRIGGER contact_overview_projection_calendar_change
  AFTER INSERT ON public.calendar_event DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_calendar_change_v1();
CREATE TRIGGER contact_overview_projection_calendar_delete BEFORE DELETE ON public.calendar_event
  FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_calendar_change_v1();
DROP TRIGGER contact_overview_projection_calendar_change_update ON public.calendar_event;
CREATE CONSTRAINT TRIGGER contact_overview_projection_calendar_change_update
  AFTER UPDATE ON public.calendar_event DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN ((to_jsonb(OLD)-ARRAY['updated_at','last_synced_at','source_etag','source_last_modified_at','raw'])
    IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['updated_at','last_synced_at','source_etag','source_last_modified_at','raw'])
    OR (OLD.raw->'organizer',OLD.raw->'attendees') IS DISTINCT FROM (NEW.raw->'organizer',NEW.raw->'attendees'))
  EXECUTE FUNCTION public.contact_overview_projection_calendar_change_v1();

CREATE OR REPLACE FUNCTION public.contact_overview_projection_attendee_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE event_row record; addresses text[];
BEGIN
  IF TG_OP='UPDATE' AND to_jsonb(OLD) IS NOT DISTINCT FROM to_jsonb(NEW) THEN RETURN NULL; END IF;
  IF TG_OP <> 'INSERT' THEN
    SELECT tenant_id,user_id,raw INTO event_row FROM public.calendar_event WHERE id=OLD.calendar_event_id;
    IF FOUND THEN
      SELECT public.contact_overview_projection_addresses_v1(jsonb_build_array(
        OLD.email,jsonb_agg(attendee.email),event_row.raw->'attendees',
        event_row.raw->'organizer'->'email',event_row.raw->'organizer'->'emailAddress'->'address'))
        INTO addresses FROM public.calendar_attendee attendee WHERE attendee.calendar_event_id=OLD.calendar_event_id;
      PERFORM public.contact_overview_projection_invalidate_participants_v1(
        event_row.tenant_id,event_row.user_id,'{}'::uuid[],addresses,TG_OP='DELETE'
          OR (TG_OP='UPDATE' AND (OLD.calendar_event_id,OLD.email) IS DISTINCT FROM (NEW.calendar_event_id,NEW.email)));
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    SELECT tenant_id,user_id,raw INTO event_row FROM public.calendar_event WHERE id=NEW.calendar_event_id;
    IF FOUND THEN
      SELECT public.contact_overview_projection_addresses_v1(jsonb_build_array(
        NEW.email,jsonb_agg(attendee.email),event_row.raw->'attendees',
        event_row.raw->'organizer'->'email',event_row.raw->'organizer'->'emailAddress'->'address'))
        INTO addresses FROM public.calendar_attendee attendee WHERE attendee.calendar_event_id=NEW.calendar_event_id;
      PERFORM public.contact_overview_projection_invalidate_participants_v1(
        event_row.tenant_id,event_row.user_id,'{}'::uuid[],addresses,false);
    END IF;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION public.contact_overview_projection_account_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
BEGIN
  IF TG_OP='UPDATE' AND (OLD.tenant_id,OLD.user_id,OLD.status,OLD.provider)
      IS NOT DISTINCT FROM (NEW.tenant_id,NEW.user_id,NEW.status,NEW.provider) THEN RETURN NULL; END IF;
  IF TG_OP <> 'INSERT' THEN
    PERFORM public.contact_overview_projection_invalidate_v1(OLD.tenant_id,OLD.user_id,NULL,true);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    PERFORM public.contact_overview_projection_invalidate_v1(NEW.tenant_id,NEW.user_id,NULL,TG_OP='UPDATE');
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER contact_overview_projection_account_change ON public.integration_account;
CREATE CONSTRAINT TRIGGER contact_overview_projection_account_change
  AFTER INSERT OR DELETE OR UPDATE OF tenant_id,user_id,status,provider ON public.integration_account
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION public.contact_overview_projection_account_change_v1();

-- Existing source writers must be able to read every participant/link relation used above.
-- These roles already hold these SELECT grants on the current Schema V1 catalog.
GRANT SELECT ON public.contact,public.contact_channel_link,public.contact_point,
  public.email_contact_link,public.email_message,public.email_thread,public.thread_participant,
  public.calendar_event,public.calendar_attendee TO sara_app,service_role;
