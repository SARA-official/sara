-- An opaque revision of every mail field consumed by the index hash.
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.email_message ADD COLUMN email_index_source_revision uuid;
ALTER TABLE public.email_index_classification
  ADD COLUMN source_revision uuid,
  ADD COLUMN inquiry_version text,
  ADD COLUMN source_owner_address text;

CREATE FUNCTION public.email_message_set_index_source_revision_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.email_index_source_revision := gen_random_uuid();
  ELSIF ROW(NEW.subject, NEW.from_email_norm, NEW.from_name, NEW.to_addrs,
    NEW.has_attachments, NEW.received_at, NEW.sent_at, NEW.body_clean_text,
    NEW.body_text, NEW.body_html, NEW.snippet, NEW.is_auto_generated,
    NEW.raw_headers, NEW.raw) IS DISTINCT FROM
    ROW(OLD.subject, OLD.from_email_norm, OLD.from_name, OLD.to_addrs,
    OLD.has_attachments, OLD.received_at, OLD.sent_at, OLD.body_clean_text,
    OLD.body_text, OLD.body_html, OLD.snippet, OLD.is_auto_generated,
    OLD.raw_headers, OLD.raw) THEN
    NEW.email_index_source_revision := gen_random_uuid();
  END IF;
  RETURN NEW;
END;
$function$;
ALTER FUNCTION public.email_message_set_index_source_revision_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.email_message_set_index_source_revision_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.email_message_set_index_source_revision_v1() TO sara_app;
CREATE TRIGGER email_message_index_source_revision_v1
BEFORE INSERT OR UPDATE OF subject, from_email_norm, from_name, to_addrs, has_attachments,
  received_at, sent_at, body_clean_text, body_text, body_html, snippet, is_auto_generated,
  raw_headers, raw ON public.email_message FOR EACH ROW
EXECUTE FUNCTION public.email_message_set_index_source_revision_v1();

-- Installing a revision alone must not change the mail's business modification time.
CREATE FUNCTION public.email_message_preserve_index_revision_updated_at_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp AS $function$
BEGIN
  IF (to_jsonb(OLD) - ARRAY['email_index_source_revision','updated_at']) IS NOT DISTINCT FROM
     (to_jsonb(NEW) - ARRAY['email_index_source_revision','updated_at']) THEN
    NEW.updated_at := OLD.updated_at;
  END IF;
  RETURN NEW;
END;
$function$;
ALTER FUNCTION public.email_message_preserve_index_revision_updated_at_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.email_message_preserve_index_revision_updated_at_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.email_message_preserve_index_revision_updated_at_v1() TO sara_app;
CREATE TRIGGER zz_email_message_preserve_index_revision_updated_at_v1
BEFORE UPDATE OF email_index_source_revision ON public.email_message FOR EACH ROW
EXECUTE FUNCTION public.email_message_preserve_index_revision_updated_at_v1();
