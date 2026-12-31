-- Stored contact-overview branches. Reads return this projection without recomputing or
-- revalidating its source data; source-table triggers decide when it needs rebuilding.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5min';

DO $contact_overview_projection_preflight$
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'Contact overview projection requires sara_migration_admin, got %', current_user
      USING ERRCODE = '42501';
  END IF;
  IF to_regprocedure('public.app_can_access_tenant(uuid)') IS NULL
     OR to_regprocedure('public.app_current_tenant_id()') IS NULL
     OR to_regprocedure('public.app_current_user_id()') IS NULL
     OR to_regprocedure('public.app_current_tenant_role()') IS NULL THEN
    RAISE EXCEPTION 'Contact overview projection requires the canonical application scope functions'
      USING ERRCODE = '42883';
  END IF;
END
$contact_overview_projection_preflight$;

CREATE TABLE public.contact_overview_projection (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  principal_id uuid NOT NULL,
  contact_id uuid NOT NULL REFERENCES public.contact(id) ON DELETE CASCADE,
  account_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  addresses text[] NOT NULL DEFAULT '{}'::text[],
  scope_json jsonb,
  attention_json jsonb,
  traffic_json jsonb,
  state text NOT NULL DEFAULT 'pending',
  revision bigint NOT NULL DEFAULT 1,
  scheduled_revision bigint NOT NULL DEFAULT 0,
  requested_at timestamptz NOT NULL DEFAULT now(),
  generated_at timestamptz,
  next_refresh_at timestamptz,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT contact_overview_projection_scope_unique
    UNIQUE (tenant_id, principal_id, contact_id),
  CONSTRAINT contact_overview_projection_state_check
    CHECK (state IN ('pending', 'ready', 'rebuilding', 'failed')),
  CONSTRAINT contact_overview_projection_revision_check
    CHECK (revision > 0 AND scheduled_revision >= 0 AND scheduled_revision <= revision),
  CONSTRAINT contact_overview_projection_scope_json_check
    CHECK (scope_json IS NULL OR jsonb_typeof(scope_json) = 'object'),
  CONSTRAINT contact_overview_projection_pending_shape_check
    CHECK (state <> 'pending' OR (attention_json IS NULL AND traffic_json IS NULL)),
  CONSTRAINT contact_overview_projection_error_code_check
    CHECK (error_code IS NULL OR length(btrim(error_code)) > 0)
);

ALTER TABLE public.contact_overview_projection OWNER TO sara_migration_admin;
ALTER TABLE public.contact_overview_projection ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_overview_projection FORCE ROW LEVEL SECURITY;

CREATE INDEX contact_overview_projection_dirty_idx
  ON public.contact_overview_projection (tenant_id, requested_at, id)
  WHERE scheduled_revision < revision;
CREATE INDEX contact_overview_projection_next_refresh_idx
  ON public.contact_overview_projection (next_refresh_at, tenant_id, id)
  WHERE next_refresh_at IS NOT NULL;

-- Both Web requests and background workers use sara_app. The platform worker may discover dirty
-- rows across its admitted tenants; computation re-enters the exact principal context before
-- reading source data.
-- Ordinary reads prove that every mailbox captured in the stored page remains active and owned.
CREATE POLICY contact_overview_projection_select_v1
  ON public.contact_overview_projection FOR SELECT TO sara_app
  USING (
    public.app_can_access_tenant(tenant_id)
    AND EXISTS (
      SELECT 1 FROM public.contact person
      WHERE person.id = contact_id
        AND person.tenant_id = contact_overview_projection.tenant_id
        AND person.deleted_at IS NULL
    )
    AND (
      public.app_current_tenant_role() = 'worker'
      OR (
        public.app_current_tenant_role() = 'platform_worker'
        AND public.app_is_platform_admin()
      )
      OR (
        principal_id = public.app_current_user_id()
        AND NOT EXISTS (
          SELECT 1
          FROM unnest(account_ids) AS stored(account_id)
          WHERE NOT EXISTS (
            SELECT 1
            FROM public.integration_account account
            WHERE account.id = stored.account_id
              AND account.tenant_id = contact_overview_projection.tenant_id
              AND account.user_id = contact_overview_projection.principal_id
              AND account.status = 'active'
              AND account.provider::text IN ('google', 'microsoft', 'imap')
          )
        )
      )
    )
  );

-- A cold user read may request materialization, but column grants below prevent it from supplying
-- projection state or payload. The WITH CHECK repeats the default shape so future broader grants
-- cannot turn this into a payload write path.
CREATE POLICY contact_overview_projection_cold_insert_v1
  ON public.contact_overview_projection FOR INSERT TO sara_app
  WITH CHECK (
    public.app_can_access_tenant(tenant_id)
    AND public.app_current_tenant_role() <> 'worker'
    AND principal_id = public.app_current_user_id()
    AND EXISTS (
      SELECT 1 FROM public.contact person
      WHERE person.id = contact_id
        AND person.tenant_id = contact_overview_projection.tenant_id
        AND person.deleted_at IS NULL
    )
    AND account_ids = '{}'::uuid[]
    AND addresses = '{}'::text[]
    AND scope_json IS NULL
    AND attention_json IS NULL
    AND traffic_json IS NULL
    AND state = 'pending'
    AND revision = 1
    AND scheduled_revision = 0
    AND generated_at IS NULL
    AND next_refresh_at IS NULL
    AND error_code IS NULL
  );

CREATE POLICY contact_overview_projection_worker_update_v1
  ON public.contact_overview_projection FOR UPDATE TO sara_app
  USING (
    public.app_can_access_tenant(tenant_id)
    AND (
      public.app_current_tenant_role() = 'worker'
      OR (
        public.app_current_tenant_role() = 'platform_worker'
        AND public.app_is_platform_admin()
      )
    )
  )
  WITH CHECK (
    public.app_can_access_tenant(tenant_id)
    AND (
      public.app_current_tenant_role() = 'worker'
      OR (
        public.app_current_tenant_role() = 'platform_worker'
        AND public.app_is_platform_admin()
      )
    )
    AND EXISTS (
      SELECT 1 FROM public.contact person
      WHERE person.id = contact_id
        AND person.tenant_id = contact_overview_projection.tenant_id
        AND person.deleted_at IS NULL
    )
  );

-- Trigger-owned invalidation remains subject to FORCE RLS and is admitted only while a source
-- trigger is actually running.
CREATE POLICY contact_overview_projection_trigger_select_v1
  ON public.contact_overview_projection FOR SELECT TO sara_migration_admin
  USING (pg_trigger_depth() > 0 AND public.app_can_access_tenant(tenant_id));
CREATE POLICY contact_overview_projection_trigger_update_v1
  ON public.contact_overview_projection FOR UPDATE TO sara_migration_admin
  USING (pg_trigger_depth() > 0 AND public.app_can_access_tenant(tenant_id))
  WITH CHECK (pg_trigger_depth() > 0 AND public.app_can_access_tenant(tenant_id));

GRANT SELECT ON public.contact_overview_projection TO sara_app;
GRANT UPDATE (
  account_ids, addresses, scope_json, attention_json, traffic_json, state, revision,
  scheduled_revision, requested_at, generated_at, next_refresh_at, error_code, updated_at
) ON public.contact_overview_projection TO sara_app;
GRANT INSERT (tenant_id, principal_id, contact_id)
  ON public.contact_overview_projection TO sara_app;

-- Invalidate one exact scope, all principals of a contact, or all contacts of a principal. The
-- transaction-local key prevents a provider sync with thousands of rows from rewriting the same
-- projection thousands of times. Clearing is keyed separately and therefore always wins over an
-- earlier ordinary rebuild request in the same transaction.
CREATE FUNCTION public.contact_overview_projection_invalidate_v1(
  p_tenant_id uuid,
  p_principal_id uuid DEFAULT NULL,
  p_contact_id uuid DEFAULT NULL,
  p_clear_payload boolean DEFAULT false
) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
DECLARE
  guard_name text;
  changed integer;
BEGIN
  IF p_tenant_id IS NULL
     OR pg_trigger_depth() = 0
     OR public.app_can_access_tenant(p_tenant_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'contact overview invalidation requires a tenant-scoped source trigger'
      USING ERRCODE = '42501';
  END IF;
  guard_name := 'sara_contact_overview.k_' || md5(concat_ws(':',
    p_tenant_id::text, COALESCE(p_principal_id::text, '*'),
    COALESCE(p_contact_id::text, '*'), p_clear_payload::text));
  IF current_setting(guard_name, true) = '1' THEN RETURN 0; END IF;

  UPDATE public.contact_overview_projection projection
  SET account_ids = CASE WHEN p_clear_payload THEN '{}'::uuid[] ELSE projection.account_ids END,
      addresses = CASE WHEN p_clear_payload THEN '{}'::text[] ELSE projection.addresses END,
      scope_json = CASE WHEN p_clear_payload THEN NULL ELSE projection.scope_json END,
      attention_json = CASE WHEN p_clear_payload THEN NULL ELSE projection.attention_json END,
      traffic_json = CASE WHEN p_clear_payload THEN NULL ELSE projection.traffic_json END,
      state = CASE
        WHEN p_clear_payload
          OR (projection.attention_json IS NULL AND projection.traffic_json IS NULL) THEN 'pending'
        ELSE 'rebuilding'
      END,
      revision = projection.revision + 1,
      requested_at = clock_timestamp(),
      generated_at = CASE WHEN p_clear_payload THEN NULL ELSE projection.generated_at END,
      next_refresh_at = CASE WHEN p_clear_payload THEN NULL ELSE projection.next_refresh_at END,
      error_code = NULL,
      updated_at = clock_timestamp()
  WHERE projection.tenant_id = p_tenant_id
    AND (p_principal_id IS NULL OR projection.principal_id = p_principal_id)
    AND (p_contact_id IS NULL OR projection.contact_id = p_contact_id);
  GET DIAGNOSTICS changed = ROW_COUNT;
  PERFORM set_config(guard_name, '1', true);
  RETURN changed;
END
$$;
ALTER FUNCTION public.contact_overview_projection_invalidate_v1(uuid, uuid, uuid, boolean)
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.contact_overview_projection_invalidate_v1(uuid, uuid, uuid, boolean)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.contact_overview_projection_invalidate_v1(uuid, uuid, uuid, boolean)
  TO sara_app, service_role, authenticated;

CREATE FUNCTION public.contact_overview_projection_email_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public AS $$
DECLARE old_row public.email_message%ROWTYPE; new_row public.email_message%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' THEN old_row := OLD; END IF;
  IF TG_OP <> 'DELETE' THEN new_row := NEW; END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND new_row.deleted_at IS NOT NULL
      AND old_row.deleted_at IS DISTINCT FROM new_row.deleted_at) THEN
    PERFORM public.contact_overview_projection_invalidate_v1(
      old_row.tenant_id, old_row.user_id, NULL, true);
  ELSIF TG_OP = 'UPDATE' AND (old_row.tenant_id, old_row.user_id, old_row.source_account_id)
      IS DISTINCT FROM (new_row.tenant_id, new_row.user_id, new_row.source_account_id) THEN
    PERFORM public.contact_overview_projection_invalidate_v1(
      old_row.tenant_id, old_row.user_id, NULL, true);
    PERFORM public.contact_overview_projection_invalidate_v1(
      new_row.tenant_id, new_row.user_id, NULL, false);
  ELSE
    PERFORM public.contact_overview_projection_invalidate_v1(
      new_row.tenant_id, new_row.user_id, NULL, false);
  END IF;
  RETURN NULL;
END
$$;
ALTER FUNCTION public.contact_overview_projection_email_change_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.contact_overview_projection_email_change_v1() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER contact_overview_projection_email_change
  AFTER INSERT OR DELETE OR UPDATE OF tenant_id, user_id, thread_id, source_account_id,
    sent_at, received_at, direction, deleted_at, internet_message_id, from_addr, to_addrs,
    cc_addrs, bcc_addrs, from_email_norm, to_emails_norm, cc_emails_norm, bcc_emails_norm,
    is_auto_generated
  ON public.email_message DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_email_change_v1();

-- The canonical link can arrive after the message row. Its own trigger closes that ordering gap;
-- deletion clears the old page because it may still expose an evidence reference to that mail.
CREATE FUNCTION public.contact_overview_projection_email_link_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public AS $$
DECLARE message_row record;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    SELECT message.tenant_id, message.user_id INTO message_row
    FROM public.email_message message WHERE message.id = OLD.email_message_id;
    IF FOUND THEN
      PERFORM public.contact_overview_projection_invalidate_v1(
        message_row.tenant_id, message_row.user_id, OLD.contact_id,
        TG_OP = 'DELETE'
          OR (TG_OP = 'UPDATE' AND (OLD.email_message_id, OLD.contact_id)
            IS DISTINCT FROM (NEW.email_message_id, NEW.contact_id)));
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    SELECT message.tenant_id, message.user_id INTO message_row
    FROM public.email_message message WHERE message.id = NEW.email_message_id;
    IF FOUND THEN
      PERFORM public.contact_overview_projection_invalidate_v1(
        message_row.tenant_id, message_row.user_id, NEW.contact_id, false);
    END IF;
  END IF;
  RETURN NULL;
END
$$;
ALTER FUNCTION public.contact_overview_projection_email_link_change_v1()
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.contact_overview_projection_email_link_change_v1() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER contact_overview_projection_email_link_change
  AFTER INSERT OR DELETE OR UPDATE ON public.email_contact_link
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_email_link_change_v1();

CREATE FUNCTION public.contact_overview_projection_thread_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND NEW.deleted_at IS NOT NULL
      AND OLD.deleted_at IS DISTINCT FROM NEW.deleted_at) THEN
    PERFORM public.contact_overview_projection_invalidate_v1(
      OLD.tenant_id, OLD.user_id, NULL, true);
  ELSIF TG_OP = 'UPDATE' AND (OLD.tenant_id, OLD.user_id, OLD.source_account_id)
      IS DISTINCT FROM (NEW.tenant_id, NEW.user_id, NEW.source_account_id) THEN
    PERFORM public.contact_overview_projection_invalidate_v1(
      OLD.tenant_id, OLD.user_id, NULL, true);
    PERFORM public.contact_overview_projection_invalidate_v1(
      NEW.tenant_id, NEW.user_id, NULL, false);
  ELSE
    PERFORM public.contact_overview_projection_invalidate_v1(
      NEW.tenant_id, NEW.user_id, NULL, false);
  END IF;
  RETURN NULL;
END
$$;
ALTER FUNCTION public.contact_overview_projection_thread_change_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.contact_overview_projection_thread_change_v1() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER contact_overview_projection_thread_change
  AFTER INSERT OR DELETE OR UPDATE OF tenant_id, user_id, source_account_id, updated_at, deleted_at
  ON public.email_thread DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_thread_change_v1();

CREATE FUNCTION public.contact_overview_projection_account_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.contact_overview_projection_invalidate_v1(
      OLD.tenant_id, OLD.user_id, NULL, true);
  ELSIF TG_OP = 'UPDATE' AND (OLD.tenant_id, OLD.user_id, OLD.status, OLD.provider)
      IS DISTINCT FROM (NEW.tenant_id, NEW.user_id, NEW.status, NEW.provider) THEN
    PERFORM public.contact_overview_projection_invalidate_v1(
      OLD.tenant_id, OLD.user_id, NULL, true);
    PERFORM public.contact_overview_projection_invalidate_v1(
      NEW.tenant_id, NEW.user_id, NULL, true);
  ELSE
    PERFORM public.contact_overview_projection_invalidate_v1(
      NEW.tenant_id, NEW.user_id, NULL, false);
  END IF;
  RETURN NULL;
END
$$;
ALTER FUNCTION public.contact_overview_projection_account_change_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.contact_overview_projection_account_change_v1() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER contact_overview_projection_account_change
  AFTER INSERT OR DELETE OR UPDATE OF tenant_id, user_id, status, provider,
    last_full_sync_at, last_delta_sync_at
  ON public.integration_account DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_account_change_v1();

CREATE FUNCTION public.contact_overview_projection_contact_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    PERFORM public.contact_overview_projection_invalidate_v1(
      OLD.tenant_id, NULL, OLD.id, true);
    IF (OLD.tenant_id, OLD.id) IS DISTINCT FROM (NEW.tenant_id, NEW.id) THEN
      PERFORM public.contact_overview_projection_invalidate_v1(
        NEW.tenant_id, NULL, NEW.id, true);
    END IF;
  END IF;
  RETURN NULL;
END
$$;
ALTER FUNCTION public.contact_overview_projection_contact_change_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.contact_overview_projection_contact_change_v1() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER contact_overview_projection_contact_change
  AFTER UPDATE OF tenant_id, contacts, deleted_at ON public.contact
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_contact_change_v1();

CREATE FUNCTION public.contact_overview_projection_channel_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.type = 'email' THEN
    PERFORM public.contact_overview_projection_invalidate_v1(
      OLD.tenant_id, NULL, OLD.person_id, true);
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.type = 'email' THEN
    PERFORM public.contact_overview_projection_invalidate_v1(
      NEW.tenant_id, NULL, NEW.person_id, true);
  END IF;
  RETURN NULL;
END
$$;
ALTER FUNCTION public.contact_overview_projection_channel_change_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.contact_overview_projection_channel_change_v1() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER contact_overview_projection_channel_change
  AFTER INSERT OR DELETE OR UPDATE ON public.contact_channel_link
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_channel_change_v1();

CREATE FUNCTION public.contact_overview_projection_point_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public AS $$
DECLARE linked record;
BEGIN
  IF OLD.type <> 'email' AND NEW.type <> 'email' THEN RETURN NULL; END IF;
  FOR linked IN
    SELECT link.tenant_id, link.person_id
    FROM public.contact_channel_link link
    WHERE link.contact_point_id = NEW.id
  LOOP
    PERFORM public.contact_overview_projection_invalidate_v1(
      linked.tenant_id, NULL, linked.person_id, true);
  END LOOP;
  RETURN NULL;
END
$$;
ALTER FUNCTION public.contact_overview_projection_point_change_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.contact_overview_projection_point_change_v1() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER contact_overview_projection_point_change
  AFTER UPDATE OF tenant_id, type, value_norm ON public.contact_point
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_point_change_v1();

CREATE FUNCTION public.contact_overview_projection_contact_source_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public AS $$
DECLARE clear_payload boolean := TG_OP = 'DELETE';
BEGIN
  IF TG_TABLE_NAME = 'task' THEN
    IF TG_OP <> 'INSERT' AND OLD.person_id IS NOT NULL THEN
      PERFORM public.contact_overview_projection_invalidate_v1(
        OLD.tenant_id, NULL, OLD.person_id,
        clear_payload OR (TG_OP = 'UPDATE' AND NEW.deleted_at IS NOT NULL
          AND OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
          OR (TG_OP = 'UPDATE' AND
            (OLD.tenant_id, OLD.person_id, OLD.assignee_user_profile_id)
              IS DISTINCT FROM
            (NEW.tenant_id, NEW.person_id, NEW.assignee_user_profile_id)));
    END IF;
    IF TG_OP <> 'DELETE' AND NEW.person_id IS NOT NULL THEN
      PERFORM public.contact_overview_projection_invalidate_v1(
        NEW.tenant_id, NULL, NEW.person_id, false);
    END IF;
  ELSIF TG_TABLE_NAME = 'ai_proposal' THEN
    IF TG_OP <> 'INSERT' AND OLD.person_id IS NOT NULL THEN
      PERFORM public.contact_overview_projection_invalidate_v1(
        OLD.tenant_id, NULL, OLD.person_id, clear_payload);
    END IF;
    IF TG_OP <> 'DELETE' AND NEW.person_id IS NOT NULL THEN
      PERFORM public.contact_overview_projection_invalidate_v1(
        NEW.tenant_id, NULL, NEW.person_id, false);
    END IF;
  END IF;
  RETURN NULL;
END
$$;
ALTER FUNCTION public.contact_overview_projection_contact_source_change_v1()
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.contact_overview_projection_contact_source_change_v1() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER contact_overview_projection_task_change
  AFTER INSERT OR DELETE OR UPDATE OF tenant_id, person_id, status, due_date,
    assignee_user_profile_id, deleted_at, updated_at
  ON public.task DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_contact_source_change_v1();

-- Task ownership is resolved through user_profiles. Moving or removing that mapping can remove a
-- due item from one principal and expose it to another, so old pages are cleared at change time.
CREATE FUNCTION public.contact_overview_projection_user_profile_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    PERFORM public.contact_overview_projection_invalidate_v1(
      OLD.tenant_id, OLD.user_id, NULL, true);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    PERFORM public.contact_overview_projection_invalidate_v1(
      NEW.tenant_id, NEW.user_id, NULL, TG_OP = 'UPDATE');
  END IF;
  RETURN NULL;
END
$$;
ALTER FUNCTION public.contact_overview_projection_user_profile_change_v1()
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.contact_overview_projection_user_profile_change_v1() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER contact_overview_projection_user_profile_change
  AFTER INSERT OR DELETE OR UPDATE OF tenant_id, user_id ON public.user_profiles
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_user_profile_change_v1();

CREATE CONSTRAINT TRIGGER contact_overview_projection_proposal_change
  AFTER INSERT OR DELETE OR UPDATE ON public.ai_proposal
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_contact_source_change_v1();

CREATE FUNCTION public.contact_overview_projection_waiting_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    PERFORM public.contact_overview_projection_invalidate_v1(
      OLD.tenant_id, OLD.principal_id, OLD.contact_id,
      TG_OP = 'DELETE'
        OR (TG_OP = 'UPDATE' AND (OLD.tenant_id, OLD.principal_id, OLD.contact_id)
          IS DISTINCT FROM (NEW.tenant_id, NEW.principal_id, NEW.contact_id)));
  END IF;
  IF TG_OP <> 'DELETE' THEN
    PERFORM public.contact_overview_projection_invalidate_v1(
      NEW.tenant_id, NEW.principal_id, NEW.contact_id, false);
  END IF;
  RETURN NULL;
END
$$;
ALTER FUNCTION public.contact_overview_projection_waiting_change_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.contact_overview_projection_waiting_change_v1() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER contact_overview_projection_waiting_change
  AFTER INSERT OR DELETE OR UPDATE ON public.contact_waiting_assessment
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_waiting_change_v1();

CREATE FUNCTION public.contact_overview_projection_calendar_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    PERFORM public.contact_overview_projection_invalidate_v1(
      OLD.tenant_id, OLD.user_id, NULL, TG_OP = 'DELETE'
        OR (TG_OP = 'UPDATE' AND NEW.deleted_at IS NOT NULL
          AND OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
        OR (TG_OP = 'UPDATE' AND (OLD.tenant_id, OLD.user_id)
          IS DISTINCT FROM (NEW.tenant_id, NEW.user_id)));
  END IF;
  IF TG_OP <> 'DELETE' THEN
    PERFORM public.contact_overview_projection_invalidate_v1(
      NEW.tenant_id, NEW.user_id, NULL, false);
  END IF;
  RETURN NULL;
END
$$;
ALTER FUNCTION public.contact_overview_projection_calendar_change_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.contact_overview_projection_calendar_change_v1() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER contact_overview_projection_calendar_change
  AFTER INSERT OR DELETE OR UPDATE ON public.calendar_event
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_calendar_change_v1();

CREATE FUNCTION public.contact_overview_projection_attendee_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public AS $$
DECLARE event_row record;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    SELECT event.tenant_id, event.user_id INTO event_row
    FROM public.calendar_event event WHERE event.id = OLD.calendar_event_id;
    IF FOUND THEN
      PERFORM public.contact_overview_projection_invalidate_v1(
        event_row.tenant_id, event_row.user_id, NULL,
        TG_OP = 'DELETE'
          OR (TG_OP = 'UPDATE' AND OLD.calendar_event_id
            IS DISTINCT FROM NEW.calendar_event_id));
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    SELECT event.tenant_id, event.user_id INTO event_row
    FROM public.calendar_event event WHERE event.id = NEW.calendar_event_id;
    IF FOUND THEN
      PERFORM public.contact_overview_projection_invalidate_v1(
        event_row.tenant_id, event_row.user_id, NULL, false);
    END IF;
  END IF;
  RETURN NULL;
END
$$;
ALTER FUNCTION public.contact_overview_projection_attendee_change_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.contact_overview_projection_attendee_change_v1() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER contact_overview_projection_attendee_change
  AFTER INSERT OR DELETE OR UPDATE ON public.calendar_attendee
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_attendee_change_v1();

