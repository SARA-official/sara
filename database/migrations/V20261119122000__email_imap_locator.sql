-- Typed IMAP identities avoid fetching TOASTed raw messages on each flag refresh.
-- Unrepresentable or incomplete values remain NULL and use the original raw path.
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.email_message ADD COLUMN imap_folder text;
ALTER TABLE public.email_message ADD COLUMN imap_uid bigint;
ALTER TABLE public.email_message ADD COLUMN imap_uidvalidity text;

CREATE FUNCTION public.email_imap_locator_v1(p_raw jsonb)
RETURNS TABLE(folder text, uid bigint, uidvalidity text)
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public AS $$
DECLARE u text;
BEGIN
  -- Accept only a subset with identical JavaScript conversions. Everything else
  -- deliberately falls back to Number/String in the existing reader.
  IF jsonb_typeof(p_raw->'folder') <> 'string'
     OR jsonb_typeof(p_raw->'uidvalidity') <> 'string'
     OR coalesce(p_raw->>'uidvalidity', '') = ''
     OR jsonb_typeof(p_raw->'uid') NOT IN ('string', 'number') THEN
    RETURN NEXT; RETURN;
  END IF;
  u := p_raw->>'uid';
  IF u IS NULL OR u !~ '^[1-9][0-9]{0,15}$'
     OR length(u) = 16 AND u > '9007199254740991' THEN
    RETURN NEXT; RETURN;
  END IF;
  folder := p_raw->>'folder'; uid := u::bigint; uidvalidity := p_raw->>'uidvalidity';
  RETURN NEXT;
END $$;

CREATE FUNCTION public.email_message_set_imap_locator_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  NEW.imap_folder := NULL; NEW.imap_uid := NULL; NEW.imap_uidvalidity := NULL;
  IF NEW.source_provider = 'imap' THEN
    SELECT folder, uid, uidvalidity INTO NEW.imap_folder, NEW.imap_uid, NEW.imap_uidvalidity
      FROM public.email_imap_locator_v1(NEW.raw);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER email_message_set_imap_locator_v1
BEFORE INSERT OR UPDATE OF raw, source_provider ON public.email_message
FOR EACH ROW EXECUTE FUNCTION public.email_message_set_imap_locator_v1();

-- A derived-only backfill must not masquerade as a changed email in discovery.
-- This fires after email_message_set_updated_at, and only for locator writes.
CREATE FUNCTION public.email_message_preserve_imap_locator_updated_at_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF (to_jsonb(OLD) - ARRAY['imap_folder','imap_uid','imap_uidvalidity','updated_at'])
     IS NOT DISTINCT FROM
     (to_jsonb(NEW) - ARRAY['imap_folder','imap_uid','imap_uidvalidity','updated_at']) THEN
    NEW.updated_at := OLD.updated_at;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER zz_email_message_preserve_imap_locator_updated_at_v1
BEFORE UPDATE OF imap_folder, imap_uid, imap_uidvalidity ON public.email_message
FOR EACH ROW EXECUTE FUNCTION public.email_message_preserve_imap_locator_updated_at_v1();
