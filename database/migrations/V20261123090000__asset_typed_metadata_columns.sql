-- Derived columns remain synchronized for all writers, including SQL functions.
ALTER TABLE public.asset_processing_jobs ADD COLUMN last_error_code text;
ALTER TABLE public.asset_versions
  ADD COLUMN metadata_schema text,
  ADD COLUMN metadata_source text,
  ADD COLUMN internal_kind text,
  ADD COLUMN internal_only boolean;

CREATE FUNCTION public.asset_processing_job_error_columns_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  NEW.last_error_code := NEW.last_error ->> 'code';
  RETURN NEW;
END $$;
CREATE TRIGGER asset_processing_job_error_columns_v1
BEFORE INSERT OR UPDATE ON public.asset_processing_jobs
FOR EACH ROW EXECUTE FUNCTION public.asset_processing_job_error_columns_v1();

CREATE FUNCTION public.asset_version_metadata_columns_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  NEW.metadata_schema := NEW.metadata ->> 'schema';
  NEW.metadata_source := NEW.metadata ->> 'source';
  NEW.internal_kind := NEW.metadata ->> 'internal_kind';
  NEW.internal_only := CASE NEW.metadata ->> 'internal_only'
    WHEN 'true' THEN true WHEN 'false' THEN false ELSE NULL END;
  RETURN NEW;
END $$;
CREATE TRIGGER asset_version_metadata_columns_v1
BEFORE INSERT OR UPDATE ON public.asset_versions
FOR EACH ROW EXECUTE FUNCTION public.asset_version_metadata_columns_v1();

-- The existing update triggers change updated_at. Backfill only derived state,
-- preserving the original business timestamp and leaving source JSON untouched.
CREATE FUNCTION public.asset_metadata_backfill_preserve_timestamp_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  NEW.updated_at := OLD.updated_at;
  RETURN NEW;
END $$;
CREATE TRIGGER zz_asset_metadata_backfill_preserve_timestamp_v1
BEFORE UPDATE ON public.asset_processing_jobs
FOR EACH ROW EXECUTE FUNCTION public.asset_metadata_backfill_preserve_timestamp_v1();
CREATE TRIGGER zz_asset_metadata_backfill_preserve_timestamp_v1
BEFORE UPDATE ON public.asset_versions
FOR EACH ROW EXECUTE FUNCTION public.asset_metadata_backfill_preserve_timestamp_v1();

UPDATE public.asset_processing_jobs SET last_error = last_error
WHERE last_error ->> 'code' IS NOT NULL;
UPDATE public.asset_versions SET metadata = metadata
WHERE metadata ->> 'schema' IS NOT NULL OR metadata ->> 'source' IS NOT NULL
   OR metadata ->> 'internal_kind' IS NOT NULL
   OR metadata ->> 'internal_only' IN ('true', 'false');

DROP TRIGGER zz_asset_metadata_backfill_preserve_timestamp_v1 ON public.asset_processing_jobs;
DROP TRIGGER zz_asset_metadata_backfill_preserve_timestamp_v1 ON public.asset_versions;
DROP FUNCTION public.asset_metadata_backfill_preserve_timestamp_v1();
