-- Integration adds the columns, then creates these indexes CONCURRENTLY
-- before applying this migration. The fallback indexes cover rows awaiting backfill.
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_speaker_header_norm_v1 ON public.email_message (tenant_id, speaker_header_id_norm);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_speaker_internet_norm_v1 ON public.email_message (tenant_id, speaker_internet_id_norm);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_speaker_header_pending_v1 ON public.email_message (tenant_id) WHERE speaker_header_id_norm IS NULL AND message_id_header IS NOT NULL;
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_speaker_internet_pending_v1 ON public.email_message (tenant_id) WHERE speaker_internet_id_norm IS NULL AND internet_message_id IS NOT NULL;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.email_message ADD COLUMN IF NOT EXISTS speaker_header_id_norm text;
ALTER TABLE public.email_message ADD COLUMN IF NOT EXISTS speaker_internet_id_norm text;

CREATE FUNCTION public.email_speaker_id_projection_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  NEW.speaker_header_id_norm := lower(btrim(NEW.message_id_header, ' <>'));
  NEW.speaker_internet_id_norm := lower(btrim(NEW.internet_message_id, ' <>'));
  RETURN NEW;
END;
$$;
CREATE TRIGGER email_speaker_id_projection_v1
  BEFORE INSERT OR UPDATE ON public.email_message
  FOR EACH ROW EXECUTE FUNCTION public.email_speaker_id_projection_v1();

CREATE FUNCTION public.email_speaker_id_preserve_updated_at_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF (to_jsonb(OLD) - ARRAY['speaker_header_id_norm', 'speaker_internet_id_norm', 'updated_at']) IS NOT DISTINCT FROM
     (to_jsonb(NEW) - ARRAY['speaker_header_id_norm', 'speaker_internet_id_norm', 'updated_at']) THEN
    NEW.updated_at := OLD.updated_at;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER zz_email_speaker_id_preserve_updated_at_v1
  BEFORE UPDATE OF speaker_header_id_norm, speaker_internet_id_norm ON public.email_message
  FOR EACH ROW EXECUTE FUNCTION public.email_speaker_id_preserve_updated_at_v1();

CREATE INDEX IF NOT EXISTS idx_email_speaker_header_norm_v1 ON public.email_message (tenant_id, speaker_header_id_norm);
CREATE INDEX IF NOT EXISTS idx_email_speaker_internet_norm_v1 ON public.email_message (tenant_id, speaker_internet_id_norm);
CREATE INDEX IF NOT EXISTS idx_email_speaker_header_pending_v1 ON public.email_message (tenant_id) WHERE speaker_header_id_norm IS NULL AND message_id_header IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_email_speaker_internet_pending_v1 ON public.email_message (tenant_id) WHERE speaker_internet_id_norm IS NULL AND internet_message_id IS NOT NULL;
