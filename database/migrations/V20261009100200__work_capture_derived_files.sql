-- Files derived from a Work capture recording (transcript file, cut pieces of audio, each piece's
-- transcript) become assets of the SAME capture, so they inherit its privacy without any policy
-- change.
--
-- Why this shape. A capture's privacy hangs on `assets.work_capture_id`: the restrictive policies
-- on `assets`, the `work_capture_owner_id` marker that `derive_asset_capture_owner_v1` stamps on
-- seventeen child tables, the purge functions and Core's lookups all key on it. An asset that
-- carries the capture's id is therefore owner-private everywhere, is never shared by a handover
-- (`guard_work_capture_attachment_grant_v1` accepts only an asset WITH a slot), survives trash and
-- restore with the capture, and is removed by `prepare/finish_work_capture_purge_v1` together
-- with it (they select by `work_capture_id`). No policy, no purge function and no child trigger
-- is touched here.
--
-- What stood in the way was only the insert guard: it admits an asset into a capture solely for a
-- declared media slot of an in-box capture. This migration adds the second, narrow way in:
--   * new nullable column `work_capture_derived_from_asset_id` — the recording a file was derived
--     from. NULL for every attachment (all existing rows);
--   * a derived file has NO slot (so it can never be taken for an attachment, never occupies or
--     collides with a slot, and `assets_work_capture_slot_unique` does not apply: NULLs are
--     distinct), must point at an attachment of the same capture, owner and tenant that the owner
--     has released for processing, and can only be written in the owner's own database context;
--   * the link is immutable, and a derived file can never be given a processing consent of its
--     own — no background reader ever picks it up.
--
-- A slot-less capture asset WITHOUT the link stays impossible, exactly as before (the slot
-- membership check fails for a NULL slot).
--
-- Derived files deliberately get NO `asset_sources` row: both purge functions treat provenance
-- rows of a capture's assets as a retryable blocker, so a capture with such rows would never be
-- purged. Core finds a capture's derived files through the new column instead.
--
-- Additive: one nullable column, one check that every existing row satisfies (the column is NULL
-- everywhere), one partial index, one replaced trigger function body. No row is rewritten, no
-- grant changes (`sara_app` holds table-level SELECT/INSERT/UPDATE/DELETE on `assets`).

SET LOCAL lock_timeout = '2s';

ALTER TABLE public.assets
  ADD COLUMN work_capture_derived_from_asset_id uuid REFERENCES public.assets(id);

ALTER TABLE public.assets ADD CONSTRAINT assets_capture_derived_check
  CHECK (work_capture_derived_from_asset_id IS NULL
    OR (work_capture_id IS NOT NULL
      AND work_capture_slot_id IS NULL
      AND work_capture_derived_from_asset_id <> id));

-- Lookups "derived files of this recording", and the referencing side of the new foreign key
-- (without it every asset delete would scan `assets`).
CREATE INDEX assets_work_capture_derived_from_idx
  ON public.assets (work_capture_derived_from_asset_id)
  WHERE work_capture_derived_from_asset_id IS NOT NULL;

COMMENT ON COLUMN public.assets.work_capture_derived_from_asset_id IS
  'The capture recording this file was derived from (transcript file, audio piece, piece transcript). NULL for attachments. A derived file belongs to the same capture, has no slot, is never shared and never carries processing consent.';

-- Body = the current function (V20261008235500) plus: the immutable link, the consent refusal
-- for derived files, and the derived-file branch of the insert guard.
CREATE OR REPLACE FUNCTION public.guard_work_capture_asset_privacy_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE capture public.work_capture%ROWTYPE;
BEGIN
 IF TG_OP = 'UPDATE' THEN
  IF NEW.work_capture_id IS DISTINCT FROM OLD.work_capture_id
   OR NEW.work_capture_slot_id IS DISTINCT FROM OLD.work_capture_slot_id
   OR NEW.work_capture_derived_from_asset_id IS DISTINCT FROM OLD.work_capture_derived_from_asset_id
   OR (OLD.work_capture_id IS NOT NULL AND
    (NEW.owner_id IS DISTINCT FROM OLD.owner_id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id)) THEN
   RAISE EXCEPTION 'Capture asset ownership and association are immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.processing_authorized_at IS DISTINCT FROM OLD.processing_authorized_at THEN
   IF NEW.work_capture_derived_from_asset_id IS NOT NULL AND NEW.processing_authorized_at IS NOT NULL THEN
    RAISE EXCEPTION 'A file derived from a capture recording carries no processing consent' USING ERRCODE = '23514';
   END IF;
   IF NOT (NEW.processing_authorized_at IS NULL AND current_user = 'sara_migration_admin'
    AND EXISTS (SELECT 1 FROM public.work_capture c WHERE c.id = NEW.work_capture_id
     AND c.tenant_id = NEW.tenant_id AND c.owner_user_id = NEW.owner_id
     AND c.deleted_at IS NOT NULL AND c.state = 'in_box' AND c.purge_at <= clock_timestamp()))
    AND (NEW.owner_id IS DISTINCT FROM public.app_current_user_id()
     OR NEW.tenant_id IS DISTINCT FROM public.app_current_tenant_id()
     OR (NEW.processing_authorized_at IS NOT NULL AND (NEW.status = 'uploading' OR NEW.no_ai_usage))) THEN
    RAISE EXCEPTION 'Only the owner may grant or withdraw processing consent' USING ERRCODE = '23514';
   END IF;
   IF NEW.processing_authorized_at IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.work_capture c WHERE c.id = NEW.work_capture_id
     AND c.tenant_id = NEW.tenant_id AND c.owner_user_id = NEW.owner_id AND c.deleted_at IS NULL
   ) THEN RAISE EXCEPTION 'Trashed capture cannot authorize processing' USING ERRCODE = '23514'; END IF;
  END IF;
 ELSIF NEW.processing_authorized_at IS NOT NULL THEN
  RAISE EXCEPTION 'New capture assets must be unread' USING ERRCODE = '23514';
 END IF;
 IF TG_OP = 'INSERT' AND NEW.work_capture_id IS NOT NULL THEN
  IF NEW.work_capture_derived_from_asset_id IS NOT NULL THEN
   -- A derived file: the owner's own capture (any state, not in the trash), written in the
   -- owner's context, from an attachment of that capture the owner has released for processing.
   -- Same capture-before-asset lock order as every other capture mutation.
   SELECT * INTO capture FROM public.work_capture c WHERE c.id = NEW.work_capture_id
    AND c.tenant_id = NEW.tenant_id AND c.owner_user_id = NEW.owner_id
    AND c.deleted_at IS NULL
    AND c.owner_user_id = public.app_current_user_id() AND c.tenant_id = public.app_current_tenant_id()
    FOR UPDATE;
   IF NOT FOUND OR NEW.work_capture_slot_id IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM public.assets p WHERE p.id = NEW.work_capture_derived_from_asset_id
     AND p.tenant_id = NEW.tenant_id AND p.owner_id = NEW.owner_id
     AND p.work_capture_id = NEW.work_capture_id
     AND p.work_capture_slot_id IS NOT NULL
     AND p.work_capture_derived_from_asset_id IS NULL
     AND p.deleted_at IS NULL
     AND p.processing_authorized_at IS NOT NULL AND NOT p.no_ai_usage
   ) THEN
    RAISE EXCEPTION 'Owner capture recording unavailable' USING ERRCODE = '23514';
   END IF;
  ELSE
   SELECT * INTO capture FROM public.work_capture c WHERE c.id = NEW.work_capture_id
    AND c.tenant_id = NEW.tenant_id AND c.owner_user_id = NEW.owner_id
    AND c.deleted_at IS NULL AND c.state = 'in_box'
    AND c.owner_user_id = public.app_current_user_id() AND c.tenant_id = public.app_current_tenant_id()
    FOR UPDATE;
   IF NOT FOUND OR capture.source_kind <> 'media' OR capture.triage_status NOT IN ('not_requested','failed')
    OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(capture.media_manifest) m
     WHERE (m->>'slot_id')::uuid = NEW.work_capture_slot_id) THEN
    RAISE EXCEPTION 'Owner capture slot unavailable' USING ERRCODE = '23514';
   END IF;
  END IF;
 END IF;
 RETURN NEW;
END $$;
