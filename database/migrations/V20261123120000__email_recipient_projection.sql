-- Existing rows retain NULL and are read from their original JSON.
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.email_message ADD COLUMN recipient_projection_complete boolean;

CREATE TABLE public.email_message_recipient_v1 (
  tenant_id uuid NOT NULL,
  message_id uuid NOT NULL REFERENCES public.email_message(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('to', 'cc', 'reply_to')),
  position bigint NOT NULL,
  address text,
  PRIMARY KEY (message_id, role, position)
);
CREATE INDEX email_message_recipient_tenant_address_v1 ON public.email_message_recipient_v1 (tenant_id, address);
CREATE INDEX email_message_recipient_tenant_message_v1 ON public.email_message_recipient_v1 (tenant_id, message_id);
ALTER TABLE public.email_message_recipient_v1 OWNER TO sara_migration_admin;
ALTER TABLE public.email_message_recipient_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_message_recipient_v1 FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.email_message_recipient_v1 FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT ON public.email_message_recipient_v1 TO sara_app, service_role;
CREATE POLICY email_recipient_read_v1 ON public.email_message_recipient_v1 FOR SELECT TO sara_app
  USING (public.app_can_access_tenant(tenant_id));
CREATE POLICY email_recipient_service_v1 ON public.email_message_recipient_v1 FOR SELECT TO service_role USING (true);
CREATE POLICY email_recipient_owner_v1 ON public.email_message_recipient_v1 FOR ALL TO sara_migration_admin
  USING (true) WITH CHECK (true);

CREATE FUNCTION public.email_message_recipient_mark_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $fn$
BEGIN
  NEW.recipient_projection_complete := true;
  IF NEW.list_mail IS NULL THEN
    NEW.list_mail := COALESCE(NEW.raw_headers @? '$[*] ? ((@.name like_regex "^list-id$" flag "i") || (@.name like_regex "^precedence$" flag "i" && @.value like_regex "^ *list *$" flag "i"))'::jsonpath, false);
  END IF;
  RETURN NEW;
END $fn$;

CREATE FUNCTION public.email_message_recipient_project_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
BEGIN
  DELETE FROM public.email_message_recipient_v1 WHERE message_id = NEW.id;
  INSERT INTO public.email_message_recipient_v1 (tenant_id, message_id, user_id, role, position, address)
  SELECT NEW.tenant_id, NEW.id, NEW.user_id, src.role, entry.ordinality,
         lower(btrim(entry.value ->> 'email'))
    FROM (VALUES ('to', NEW.to_addrs), ('cc', NEW.cc_addrs), ('reply_to', NEW.reply_to_addrs)) AS src(role, items)
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(src.items) = 'array' THEN src.items ELSE '[]'::jsonb END
    ) WITH ORDINALITY AS entry(value, ordinality)
   WHERE jsonb_typeof(entry.value) = 'object';
  RETURN NULL;
END $fn$;
ALTER FUNCTION public.email_message_recipient_project_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.email_message_recipient_project_v1() FROM PUBLIC;
CREATE TRIGGER email_message_recipient_mark_v1 BEFORE INSERT OR UPDATE OF tenant_id, user_id, to_addrs, cc_addrs, reply_to_addrs, recipient_projection_complete ON public.email_message
  FOR EACH ROW EXECUTE FUNCTION public.email_message_recipient_mark_v1();
CREATE TRIGGER email_message_recipient_project_v1 AFTER INSERT OR UPDATE OF tenant_id, user_id, to_addrs, cc_addrs, reply_to_addrs, recipient_projection_complete ON public.email_message
  FOR EACH ROW EXECUTE FUNCTION public.email_message_recipient_project_v1();

-- A tenant's cursor advances in the same transaction as its bounded batch.
CREATE TABLE public.email_recipient_backfill_checkpoint_v1 (
  tenant_id uuid PRIMARY KEY,
  cursor_id uuid,
  completed_at timestamptz
);
ALTER TABLE public.email_recipient_backfill_checkpoint_v1 OWNER TO sara_migration_admin;
ALTER TABLE public.email_recipient_backfill_checkpoint_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_recipient_backfill_checkpoint_v1 FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.email_recipient_backfill_checkpoint_v1 FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT, INSERT, UPDATE ON public.email_recipient_backfill_checkpoint_v1 TO sara_app;
CREATE POLICY email_recipient_backfill_tenant_v1 ON public.email_recipient_backfill_checkpoint_v1 TO sara_app
  USING (public.app_can_access_tenant(tenant_id)) WITH CHECK (public.app_can_access_tenant(tenant_id));

-- Backfilling a derived marker must not make the source mail look edited.
CREATE FUNCTION public.email_message_preserve_recipient_updated_at_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $fn$
BEGIN
  IF (to_jsonb(OLD) - ARRAY['recipient_projection_complete', 'list_mail', 'updated_at']) IS NOT DISTINCT FROM
     (to_jsonb(NEW) - ARRAY['recipient_projection_complete', 'list_mail', 'updated_at']) THEN
    NEW.updated_at := OLD.updated_at;
  END IF;
  RETURN NEW;
END $fn$;
CREATE TRIGGER zz_email_message_preserve_recipient_updated_at_v1
BEFORE UPDATE OF recipient_projection_complete ON public.email_message
FOR EACH ROW EXECUTE FUNCTION public.email_message_preserve_recipient_updated_at_v1();
