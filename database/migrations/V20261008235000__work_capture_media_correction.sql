-- PROVISIONAL input filename only: the maintainer assigns the final version/filename.
-- Marker-derivation authority: owner rulings 2026-10-08 11:46Z and 11:50Z.
-- Depends on frozen V20261008210000 and V20261008220000. No shared apply by this lane.
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.assets DROP CONSTRAINT assets_work_capture_id_fkey;
ALTER TABLE public.assets ADD CONSTRAINT assets_work_capture_id_fkey
 FOREIGN KEY (work_capture_id) REFERENCES public.work_capture(id)
 ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION public.work_capture_manifest_valid_v1(value jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public AS $$
DECLARE entry jsonb; seen uuid[] := ARRAY[]::uuid[]; slot uuid;
BEGIN
 IF jsonb_typeof(value) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
 FOR entry IN SELECT * FROM jsonb_array_elements(value) LOOP
  IF jsonb_typeof(entry) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(entry)) <> 2
   OR jsonb_typeof(entry->'slot_id') IS DISTINCT FROM 'string'
   OR jsonb_typeof(entry->'kind') IS DISTINCT FROM 'string'
   OR entry->>'kind' NOT IN ('file','image','voice') THEN RETURN false; END IF;
  BEGIN slot := (entry->>'slot_id')::uuid; EXCEPTION WHEN invalid_text_representation THEN RETURN false; END;
  IF slot IS NULL OR slot = ANY(seen) THEN RETURN false; END IF;
  seen := array_append(seen, slot);
 END LOOP;
 RETURN true;
END $$;
ALTER TABLE public.work_capture ADD COLUMN media_manifest jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.work_capture ADD CONSTRAINT work_capture_media_manifest_check
 CHECK (public.work_capture_manifest_valid_v1(media_manifest)
  AND ((source_kind = 'text' AND jsonb_array_length(media_manifest) = 0)
   OR source_kind = 'media'));
-- Historical media with no declared inputs remains visibly incomplete but can still be trashed/restored.
-- The insert guard requires every new media capture to declare its full selected-input set.
GRANT INSERT (media_manifest) ON public.work_capture TO sara_app;
CREATE FUNCTION public.guard_work_capture_manifest_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
 IF TG_OP = 'INSERT' THEN
  IF NEW.source_kind = 'media' AND jsonb_array_length(NEW.media_manifest) = 0 THEN
   RAISE EXCEPTION 'Media capture requires selected inputs' USING ERRCODE = '23514';
  END IF;
 ELSIF NEW.media_manifest IS DISTINCT FROM OLD.media_manifest THEN
  RAISE EXCEPTION 'Capture selected inputs are immutable' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_work_capture_manifest_v1 BEFORE INSERT OR UPDATE ON public.work_capture
 FOR EACH ROW EXECUTE FUNCTION public.guard_work_capture_manifest_v1();
ALTER TABLE public.assets ADD COLUMN work_capture_slot_id uuid;
CREATE UNIQUE INDEX assets_work_capture_slot_unique ON public.assets (work_capture_id, work_capture_slot_id)
 WHERE work_capture_id IS NOT NULL;
ALTER TABLE public.assets ADD CONSTRAINT assets_capture_slot_check
 CHECK (work_capture_id IS NOT NULL OR work_capture_slot_id IS NULL);
-- Legacy unslotted attachments stay readable/trashable but cannot satisfy a new manifest.
-- Every new private attachment must pass the strict slot membership insert guard.

CREATE OR REPLACE FUNCTION public.guard_work_capture_asset_privacy_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE capture public.work_capture%ROWTYPE;
BEGIN
 IF TG_OP = 'UPDATE' THEN
  IF NEW.work_capture_id IS DISTINCT FROM OLD.work_capture_id
   OR NEW.work_capture_slot_id IS DISTINCT FROM OLD.work_capture_slot_id
   OR (OLD.work_capture_id IS NOT NULL AND
    (NEW.owner_id IS DISTINCT FROM OLD.owner_id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id)) THEN
   RAISE EXCEPTION 'Capture asset ownership and association are immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.processing_authorized_at IS DISTINCT FROM OLD.processing_authorized_at THEN
   IF NEW.owner_id IS DISTINCT FROM public.app_current_user_id()
    OR NEW.tenant_id IS DISTINCT FROM public.app_current_tenant_id()
    OR (NEW.processing_authorized_at IS NOT NULL AND (NEW.status = 'uploading' OR NEW.no_ai_usage)) THEN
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
 RETURN NEW;
END $$;

-- Keep metadata owner-private; no-user processing additionally respects the canonical AI brake.
DROP POLICY assets_work_capture_private_v1 ON public.assets;
CREATE POLICY assets_work_capture_private_v1 ON public.assets AS RESTRICTIVE FOR ALL TO sara_app
 USING (work_capture_id IS NULL OR owner_id = public.app_current_user_id()
  OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL
   AND processing_authorized_at IS NOT NULL AND NOT no_ai_usage))
 WITH CHECK (work_capture_id IS NULL OR owner_id = public.app_current_user_id()
  OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL
   AND processing_authorized_at IS NOT NULL AND NOT no_ai_usage));

-- Trash retains bytes for the canonical 30-day boundary and revokes future processing.
-- Restore never silently regrants consent. Hard purge must release canonical assets first;
-- the deferred FK still refuses an orphan capture deletion at commit.
CREATE FUNCTION public.revoke_trashed_capture_processing_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
 IF NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL THEN
  UPDATE public.assets SET processing_authorized_at = NULL
   WHERE work_capture_id = NEW.id AND tenant_id = NEW.tenant_id AND processing_authorized_at IS NOT NULL;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER revoke_trashed_capture_processing_v1 AFTER UPDATE OF deleted_at ON public.work_capture
 FOR EACH ROW EXECUTE FUNCTION public.revoke_trashed_capture_processing_v1();

-- Marker is derived on every write, never trusted from a caller. Ordinary rows stay NULL.
-- Trigger-only definer stays owned by the actual migration role; no EXECUTE grants.
-- Owner rulings 11:46Z/11:50Z authorize only the two traversed parent SELECT policies.
CREATE POLICY assets_capture_marker_derivation_v1 ON public.assets
 AS PERMISSIVE FOR SELECT TO sara_migration_admin USING (true);
CREATE POLICY asset_versions_capture_marker_derivation_v1 ON public.asset_versions
 AS PERMISSIVE FOR SELECT TO sara_migration_admin USING (true);
CREATE FUNCTION public.derive_asset_capture_owner_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE parent_id uuid; capture_owner uuid; row_data jsonb := to_jsonb(NEW);
BEGIN
 NEW.work_capture_owner_id := NULL;
 IF TG_ARGV[0] = 'object' AND row_data->>'object_type' <> 'asset' THEN RETURN NEW; END IF;
 IF TG_ARGV[0] = 'chat' AND row_data->>'type' <> 'asset' THEN RETURN NEW; END IF;
 parent_id := (row_data->>TG_ARGV[1])::uuid;
 IF TG_ARGV[0] IN ('version','chat') THEN
  SELECT CASE WHEN a.work_capture_id IS NOT NULL THEN a.owner_id END INTO capture_owner
   FROM public.asset_versions v JOIN public.assets a ON a.id = v.asset_id
   WHERE v.id = parent_id;
 ELSE
  SELECT CASE WHEN a.work_capture_id IS NOT NULL THEN a.owner_id END INTO capture_owner
   FROM public.assets a WHERE a.id = parent_id;
 END IF;
 -- A genuinely absent parent (legacy object_ref) keeps NULL; invisible existing
 -- parents are still found by the operator-owned definer and retain their marker.
 NEW.work_capture_owner_id := capture_owner;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.derive_asset_capture_owner_v1() FROM PUBLIC;

ALTER TABLE public.asset_versions ADD COLUMN work_capture_owner_id uuid;
CREATE TRIGGER derive_asset_capture_owner_v1 BEFORE INSERT OR UPDATE OF asset_id, work_capture_owner_id ON public.asset_versions FOR EACH ROW EXECUTE FUNCTION public.derive_asset_capture_owner_v1('asset','asset_id');
ALTER TABLE public.asset_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.asset_versions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS asset_versions_work_capture_private_v1 ON public.asset_versions;
CREATE POLICY asset_versions_work_capture_private_v1 ON public.asset_versions AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_versions.asset_id) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_versions.asset_id) END);

ALTER TABLE public.asset_processing_jobs ADD COLUMN work_capture_owner_id uuid;
CREATE TRIGGER derive_asset_capture_owner_v1 BEFORE INSERT OR UPDATE OF asset_id, work_capture_owner_id ON public.asset_processing_jobs FOR EACH ROW EXECUTE FUNCTION public.derive_asset_capture_owner_v1('asset','asset_id');
ALTER TABLE public.asset_processing_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.asset_processing_jobs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS asset_processing_jobs_work_capture_private_v1 ON public.asset_processing_jobs;
CREATE POLICY asset_processing_jobs_work_capture_private_v1 ON public.asset_processing_jobs AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_processing_jobs.asset_id) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_processing_jobs.asset_id) END);

ALTER TABLE public.asset_text ADD COLUMN work_capture_owner_id uuid;
CREATE TRIGGER derive_asset_capture_owner_v1 BEFORE INSERT OR UPDATE OF asset_version_id, work_capture_owner_id ON public.asset_text FOR EACH ROW EXECUTE FUNCTION public.derive_asset_capture_owner_v1('version','asset_version_id');
ALTER TABLE public.asset_text ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.asset_text FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS asset_text_work_capture_private_v1 ON public.asset_text;
CREATE POLICY asset_text_work_capture_private_v1 ON public.asset_text AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v WHERE v.id = asset_text.asset_version_id) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v WHERE v.id = asset_text.asset_version_id) END);

ALTER TABLE public.asset_derivatives ADD COLUMN work_capture_owner_id uuid;
CREATE TRIGGER derive_asset_capture_owner_v1 BEFORE INSERT OR UPDATE OF asset_version_id, work_capture_owner_id ON public.asset_derivatives FOR EACH ROW EXECUTE FUNCTION public.derive_asset_capture_owner_v1('version','asset_version_id');
ALTER TABLE public.asset_derivatives ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.asset_derivatives FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS asset_derivatives_work_capture_private_v1 ON public.asset_derivatives;
CREATE POLICY asset_derivatives_work_capture_private_v1 ON public.asset_derivatives AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v WHERE v.id = asset_derivatives.asset_version_id) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v WHERE v.id = asset_derivatives.asset_version_id) END);

ALTER TABLE public.asset_text_segment ADD COLUMN work_capture_owner_id uuid;
CREATE TRIGGER derive_asset_capture_owner_v1 BEFORE INSERT OR UPDATE OF asset_version_id, work_capture_owner_id ON public.asset_text_segment FOR EACH ROW EXECUTE FUNCTION public.derive_asset_capture_owner_v1('version','asset_version_id');
ALTER TABLE public.asset_text_segment ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.asset_text_segment FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS asset_text_segment_work_capture_private_v1 ON public.asset_text_segment;
CREATE POLICY asset_text_segment_work_capture_private_v1 ON public.asset_text_segment AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v WHERE v.id = asset_text_segment.asset_version_id) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v WHERE v.id = asset_text_segment.asset_version_id) END);

ALTER TABLE public.asset_text_extraction_attempt ADD COLUMN work_capture_owner_id uuid;
CREATE TRIGGER derive_asset_capture_owner_v1 BEFORE INSERT OR UPDATE OF asset_id, work_capture_owner_id ON public.asset_text_extraction_attempt FOR EACH ROW EXECUTE FUNCTION public.derive_asset_capture_owner_v1('asset','asset_id');
ALTER TABLE public.asset_text_extraction_attempt ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.asset_text_extraction_attempt FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS asset_text_attempt_work_capture_private_v1 ON public.asset_text_extraction_attempt;
CREATE POLICY asset_text_extraction_attempt_work_capture_private_v1 ON public.asset_text_extraction_attempt AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_text_extraction_attempt.asset_id) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_text_extraction_attempt.asset_id) END);

ALTER TABLE public.asset_audit_log ADD COLUMN work_capture_owner_id uuid;
CREATE TRIGGER derive_asset_capture_owner_v1 BEFORE INSERT OR UPDATE OF asset_id, work_capture_owner_id ON public.asset_audit_log FOR EACH ROW EXECUTE FUNCTION public.derive_asset_capture_owner_v1('asset','asset_id');
ALTER TABLE public.asset_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.asset_audit_log FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS asset_audit_log_work_capture_private_v1 ON public.asset_audit_log;
CREATE POLICY asset_audit_log_work_capture_private_v1 ON public.asset_audit_log AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_audit_log.asset_id) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_audit_log.asset_id) END);

ALTER TABLE public.asset_entity_links ADD COLUMN work_capture_owner_id uuid;
CREATE TRIGGER derive_asset_capture_owner_v1 BEFORE INSERT OR UPDATE OF asset_id, work_capture_owner_id ON public.asset_entity_links FOR EACH ROW EXECUTE FUNCTION public.derive_asset_capture_owner_v1('asset','asset_id');
ALTER TABLE public.asset_entity_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.asset_entity_links FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS asset_entity_links_work_capture_private_v1 ON public.asset_entity_links;
CREATE POLICY asset_entity_links_work_capture_private_v1 ON public.asset_entity_links AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_entity_links.asset_id) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_entity_links.asset_id) END);

ALTER TABLE public.asset_folder_map ADD COLUMN work_capture_owner_id uuid;
CREATE TRIGGER derive_asset_capture_owner_v1 BEFORE INSERT OR UPDATE OF asset_id, work_capture_owner_id ON public.asset_folder_map FOR EACH ROW EXECUTE FUNCTION public.derive_asset_capture_owner_v1('asset','asset_id');
ALTER TABLE public.asset_folder_map ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.asset_folder_map FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS asset_folder_map_work_capture_private_v1 ON public.asset_folder_map;
CREATE POLICY asset_folder_map_work_capture_private_v1 ON public.asset_folder_map AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_folder_map.asset_id) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_folder_map.asset_id) END);

ALTER TABLE public.asset_sources ADD COLUMN work_capture_owner_id uuid;
CREATE TRIGGER derive_asset_capture_owner_v1 BEFORE INSERT OR UPDATE OF asset_id, work_capture_owner_id ON public.asset_sources FOR EACH ROW EXECUTE FUNCTION public.derive_asset_capture_owner_v1('asset','asset_id');
ALTER TABLE public.asset_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.asset_sources FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS asset_sources_work_capture_private_v1 ON public.asset_sources;
CREATE POLICY asset_sources_work_capture_private_v1 ON public.asset_sources AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_sources.asset_id) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_sources.asset_id) END);

ALTER TABLE public.asset_tag_map ADD COLUMN work_capture_owner_id uuid;
CREATE TRIGGER derive_asset_capture_owner_v1 BEFORE INSERT OR UPDATE OF asset_id, work_capture_owner_id ON public.asset_tag_map FOR EACH ROW EXECUTE FUNCTION public.derive_asset_capture_owner_v1('asset','asset_id');
ALTER TABLE public.asset_tag_map ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.asset_tag_map FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS asset_tag_map_work_capture_private_v1 ON public.asset_tag_map;
CREATE POLICY asset_tag_map_work_capture_private_v1 ON public.asset_tag_map AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_tag_map.asset_id) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_tag_map.asset_id) END);

ALTER TABLE public.prepared_visual_evidence_page ADD COLUMN work_capture_owner_id uuid;
CREATE TRIGGER derive_asset_capture_owner_v1 BEFORE INSERT OR UPDATE OF asset_id, work_capture_owner_id ON public.prepared_visual_evidence_page FOR EACH ROW EXECUTE FUNCTION public.derive_asset_capture_owner_v1('asset','asset_id');
ALTER TABLE public.prepared_visual_evidence_page ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_visual_evidence_page FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS prepared_visual_evidence_page_work_capture_private_v1 ON public.prepared_visual_evidence_page;
CREATE POLICY prepared_visual_evidence_page_work_capture_private_v1 ON public.prepared_visual_evidence_page AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = prepared_visual_evidence_page.asset_id) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = prepared_visual_evidence_page.asset_id) END);

ALTER TABLE public.chat_message_attachments ADD COLUMN work_capture_owner_id uuid;
CREATE TRIGGER derive_asset_capture_owner_v1 BEFORE INSERT OR UPDATE OF asset_version_id, work_capture_owner_id, type ON public.chat_message_attachments FOR EACH ROW EXECUTE FUNCTION public.derive_asset_capture_owner_v1('chat','asset_version_id');
ALTER TABLE public.chat_message_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_message_attachments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS chat_message_attachments_work_capture_private_v1 ON public.chat_message_attachments;
CREATE POLICY chat_message_attachments_work_capture_private_v1 ON public.chat_message_attachments AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v WHERE v.id = chat_message_attachments.asset_version_id) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v WHERE v.id = chat_message_attachments.asset_version_id) END);

ALTER TABLE public.object_ref ADD COLUMN work_capture_owner_id uuid;
CREATE TRIGGER derive_asset_capture_owner_v1 BEFORE INSERT OR UPDATE OF object_id, work_capture_owner_id, object_type ON public.object_ref FOR EACH ROW EXECUTE FUNCTION public.derive_asset_capture_owner_v1('object','object_id');
ALTER TABLE public.object_ref ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.object_ref FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS object_ref_work_capture_private_v1 ON public.object_ref;
CREATE POLICY object_ref_work_capture_private_v1 ON public.object_ref AS RESTRICTIVE FOR ALL TO sara_app USING (work_capture_owner_id IS NULL) WITH CHECK (work_capture_owner_id IS NULL);

