-- Derived per-user sections; source data remains authoritative.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5min';
DO $$ BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION 'Lagebild migration requires sara_migration_admin' USING ERRCODE='42501';
  END IF;
END $$;
CREATE TABLE public.lagebild_section (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  section text NOT NULL CHECK (section IN ('calendar','tasks','important_mail','weekly_priorities','completed')),
  as_of timestamptz,
  stale_since timestamptz DEFAULT now(),
  built_local_day date,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','ready','unavailable')),
  source_refs text[] NOT NULL DEFAULT '{}',
  payload jsonb,
  error_code text,
  dirty_version bigint NOT NULL DEFAULT 1,
  last_started_at timestamptz,
  lease_until timestamptz,
  UNIQUE (tenant_id,user_id,section)
);
ALTER TABLE public.lagebild_section OWNER TO sara_migration_admin;
ALTER TABLE public.lagebild_section ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lagebild_section FORCE ROW LEVEL SECURITY;
CREATE POLICY lagebild_section_select_v1 ON public.lagebild_section FOR SELECT TO sara_app
  USING (public.app_can_access_tenant(tenant_id) AND (
    user_id=public.app_current_user_id() OR public.app_current_tenant_role()='worker'
    OR (public.app_current_tenant_role()='platform_worker' AND public.app_is_platform_admin())));
CREATE POLICY lagebild_section_insert_v1 ON public.lagebild_section FOR INSERT TO sara_app
  WITH CHECK (public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id());
CREATE POLICY lagebild_section_update_v1 ON public.lagebild_section FOR UPDATE TO sara_app
  USING (public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id())
  WITH CHECK (public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id());
-- Same FORCE-RLS source-trigger scope as contact_overview_projection.
CREATE POLICY lagebild_section_trigger_v1 ON public.lagebild_section TO sara_migration_admin
  USING (pg_trigger_depth()>0 AND public.app_can_access_tenant(tenant_id))
  WITH CHECK (pg_trigger_depth()>0 AND public.app_can_access_tenant(tenant_id));
REVOKE ALL ON public.lagebild_section FROM PUBLIC,anon,authenticated,service_role,sara_migration_executor;
GRANT SELECT,INSERT,UPDATE ON public.lagebild_section TO sara_app;

-- Derive source ownership under the existing caller policies; only the narrow invalidation
-- update needs definer authority, as in contact_overview_projection_invalidate_v1.
CREATE FUNCTION public.lagebild_invalidate_v1(p_tenant uuid,p_user uuid,p_sections text[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF pg_trigger_depth()=0 THEN
    RAISE EXCEPTION 'Lagebild invalidation requires a tenant-scoped source trigger' USING ERRCODE='42501';
  END IF;
  -- Source writes without application context remain valid; the age refresh catches them.
  IF public.app_can_access_tenant(p_tenant) IS NOT TRUE THEN RETURN; END IF;
  UPDATE public.lagebild_section SET stale_since=coalesce(stale_since,clock_timestamp()),dirty_version=dirty_version+1
    WHERE tenant_id=p_tenant AND user_id=p_user AND section=ANY(p_sections);
END $$;
ALTER FUNCTION public.lagebild_invalidate_v1(uuid,uuid,text[]) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.lagebild_invalidate_v1(uuid,uuid,text[]) FROM PUBLIC,anon,authenticated,service_role,sara_migration_executor;
GRANT EXECUTE ON FUNCTION public.lagebild_invalidate_v1(uuid,uuid,text[]) TO sara_app;

-- Transition tables avoid rewriting a user's section once for every imported source row.
-- UPDATE compares the same meaningful columns as the source readers, joining old/new on id.
CREATE FUNCTION public.lagebild_source_dirty_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE
  scope_columns text[];
  meaning_columns text[];
  new_scope text;
  old_scope text;
  new_meaning text;
  old_meaning text;
  changed_rows text;
  scope_query text;
  affected record;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'task' THEN
      scope_columns := ARRAY['tenant_id','assignee_user_profile_id'];
      meaning_columns := ARRAY['tenant_id','assignee_user_profile_id','title','status','due_date','priority','created_at','completed_at','deleted_at','next_action','blocked_reason','waiting_for_person_name','waiting_for_object_id','follow_up_at','board_id','project_id','hat_id','company_id'];
    WHEN 'atomic_unit_head' THEN
      scope_columns := ARRAY['tenant_id','subject_object_ref_id','label_key'];
    WHEN 'email_lane_d_result' THEN
      scope_columns := ARRAY['tenant_id','email_id'];
    ELSE
      scope_columns := ARRAY['tenant_id','user_id'];
  END CASE;
  IF TG_TABLE_NAME='calendar_event' THEN
    meaning_columns := ARRAY['tenant_id','user_id','title','description','location','is_all_day','start_time','end_time','start_date','end_date','status','deleted_at','sync_state','ical_uid','calendar_container_id','is_cancelled_instance','series_master_source_object_id','recurrence_id','original_start_time'];
  ELSIF TG_TABLE_NAME='email_message' THEN
    meaning_columns := ARRAY['tenant_id','user_id','thread_id','direction','from_email_norm','subject','received_at','sent_at','deleted_at','sync_state','source_account_id','body_hash'];
  END IF;
  SELECT string_agg(format('n.%I', col), ', '),string_agg(format('o.%I', col), ', ')
    INTO new_scope,old_scope FROM unnest(scope_columns) col;
  IF meaning_columns IS NULL THEN
    new_meaning := 'n';
    old_meaning := 'o';
  ELSE
    SELECT string_agg(format('n.%I', col), ', '),string_agg(format('o.%I', col), ', ')
      INTO new_meaning,old_meaning FROM unnest(meaning_columns) col;
    IF TG_TABLE_NAME='calendar_event' THEN
      new_meaning := new_meaning || ',n.raw->''showAs'',n.raw->''transparency'',n.raw->''attendees'',n.raw->''isAllDay''';
      old_meaning := old_meaning || ',o.raw->''showAs'',o.raw->''transparency'',o.raw->''attendees'',o.raw->''isAllDay''';
    ELSIF TG_TABLE_NAME='email_message' THEN
      new_meaning := new_meaning || ',n.flags->''draft'',n.flags->''isDraft'',n.flags->''labels''';
      old_meaning := old_meaning || ',o.flags->''draft'',o.flags->''isDraft'',o.flags->''labels''';
    END IF;
    new_meaning := 'ROW(' || new_meaning || ')';
    old_meaning := 'ROW(' || old_meaning || ')';
  END IF;
  IF TG_OP='INSERT' THEN
    changed_rows := format('SELECT %s FROM lagebild_new n',new_scope);
  ELSIF TG_OP='DELETE' THEN
    changed_rows := format('SELECT %s FROM lagebild_old o',old_scope);
  ELSE
    changed_rows := format(
      'SELECT %s FROM lagebild_new n JOIN lagebild_old o USING(id) WHERE %s IS DISTINCT FROM %s
       UNION ALL
       SELECT %s FROM lagebild_old o JOIN lagebild_new n USING(id) WHERE %s IS DISTINCT FROM %s',
      new_scope,new_meaning,old_meaning,old_scope,new_meaning,old_meaning);
  END IF;
  IF TG_TABLE_NAME='task' THEN
    scope_query := 'SELECT source.tenant_id,profile.user_id,section
      FROM changed source JOIN public.user_profiles profile
        ON profile.tenant_id=source.tenant_id AND profile.id=source.assignee_user_profile_id
      CROSS JOIN unnest(ARRAY[''tasks'',''completed'']) section';
  ELSIF TG_TABLE_NAME='atomic_unit_head' THEN
    scope_query := 'SELECT source.tenant_id,ref.object_id AS user_id,''weekly_priorities''::text AS section
      FROM changed source JOIN public.object_ref ref
        ON ref.tenant_id=source.tenant_id AND ref.id=source.subject_object_ref_id AND ref.object_type=''user''
      WHERE source.label_key=''user.weekly_priority''';
  ELSIF TG_TABLE_NAME='email_lane_d_result' THEN
    scope_query := 'SELECT source.tenant_id,message.user_id,''important_mail''::text AS section
      FROM changed source JOIN public.email_message message
        ON message.tenant_id=source.tenant_id AND message.id=source.email_id';
  ELSE
    scope_query := format('SELECT source.tenant_id,source.user_id,%L::text AS section FROM changed source',TG_ARGV[0]);
  END IF;
  FOR affected IN EXECUTE 'WITH changed AS (' || changed_rows || '),scopes AS (' || scope_query || ')
    SELECT DISTINCT tenant_id,user_id,section FROM scopes
    WHERE user_id IS NOT NULL AND public.app_can_access_tenant(tenant_id)' LOOP
    PERFORM public.lagebild_invalidate_v1(affected.tenant_id,affected.user_id,ARRAY[affected.section]);
  END LOOP;
  RETURN NULL;
END $$;
ALTER FUNCTION public.lagebild_source_dirty_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.lagebild_source_dirty_v1() FROM PUBLIC,anon,authenticated,service_role,sara_app,sara_migration_executor;

-- PostgreSQL transition relations require a separate trigger for each event.
DO $$
DECLARE source record;
BEGIN
  FOR source IN SELECT * FROM (VALUES
    ('calendar_event','calendar'),('task','tasks'),('email_message','important_mail'),
    ('email_lane_d_result','important_mail'),('email_lane_e_result','important_mail'),
    ('email_classification_correction','important_mail'),('email_classification_rule','important_mail'),
    ('atomic_unit_head','weekly_priorities')
  ) AS sources(table_name,section) LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT ON public.%I REFERENCING NEW TABLE AS lagebild_new
      FOR EACH STATEMENT EXECUTE FUNCTION public.lagebild_source_dirty_v1(%L)',
      'lagebild_' || source.table_name || '_insert_v1',source.table_name,source.section);
    EXECUTE format('CREATE TRIGGER %I AFTER UPDATE ON public.%I REFERENCING OLD TABLE AS lagebild_old NEW TABLE AS lagebild_new
      FOR EACH STATEMENT EXECUTE FUNCTION public.lagebild_source_dirty_v1(%L)',
      'lagebild_' || source.table_name || '_update_v1',source.table_name,source.section);
    EXECUTE format('CREATE TRIGGER %I AFTER DELETE ON public.%I REFERENCING OLD TABLE AS lagebild_old
      FOR EACH STATEMENT EXECUTE FUNCTION public.lagebild_source_dirty_v1(%L)',
      'lagebild_' || source.table_name || '_delete_v1',source.table_name,source.section);
  END LOOP;
END $$;

-- Revocation clears each affected stored section once, even when many source refs are revoked.
CREATE FUNCTION public.lagebild_source_privacy_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE revoked_rows text;
BEGIN
  IF TG_OP='INSERT' THEN
    revoked_rows := 'SELECT n.tenant_id,n.object_type,n.object_id FROM lagebild_new n
      WHERE n.no_ai_usage OR n.deleted_at IS NOT NULL';
  ELSE
    revoked_rows := 'SELECT n.tenant_id,n.object_type,n.object_id FROM lagebild_new n JOIN lagebild_old o USING(id)
      WHERE (n.no_ai_usage OR n.deleted_at IS NOT NULL)
        AND (n.no_ai_usage IS DISTINCT FROM o.no_ai_usage OR n.deleted_at IS DISTINCT FROM o.deleted_at)';
  END IF;
  EXECUTE 'WITH revoked AS (' || revoked_rows || ')
    UPDATE public.lagebild_section section SET payload=NULL,source_refs=''{}'',state=''pending'',
      error_code=NULL,stale_since=coalesce(stale_since,clock_timestamp()),dirty_version=dirty_version+1
      WHERE public.app_can_access_tenant(section.tenant_id) AND EXISTS (
        SELECT 1 FROM revoked WHERE revoked.tenant_id=section.tenant_id
          AND section.source_refs @> ARRAY[revoked.object_type || '':'' || revoked.object_id::text])';
  RETURN NULL;
END $$;
ALTER FUNCTION public.lagebild_source_privacy_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.lagebild_source_privacy_v1() FROM PUBLIC,anon,authenticated,service_role,sara_app,sara_migration_executor;
CREATE TRIGGER lagebild_source_privacy_insert_v1 AFTER INSERT ON public.object_ref
  REFERENCING NEW TABLE AS lagebild_new
  FOR EACH STATEMENT EXECUTE FUNCTION public.lagebild_source_privacy_v1();
CREATE TRIGGER lagebild_source_privacy_update_v1 AFTER UPDATE ON public.object_ref
  REFERENCING OLD TABLE AS lagebild_old NEW TABLE AS lagebild_new
  FOR EACH STATEMENT EXECUTE FUNCTION public.lagebild_source_privacy_v1();
