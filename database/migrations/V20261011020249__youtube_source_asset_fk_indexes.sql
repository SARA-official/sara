-- Index the four referencing-side YouTube asset/version foreign keys so asset deletion cascades
-- can locate source revisions without scanning the full table.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE INDEX youtube_source_revision_text_asset_id_idx
  ON public.youtube_source_revision (text_asset_id);

CREATE INDEX youtube_source_revision_text_asset_version_id_idx
  ON public.youtube_source_revision (text_asset_version_id);

CREATE INDEX youtube_source_revision_original_asset_id_idx
  ON public.youtube_source_revision (original_asset_id);

CREATE INDEX youtube_source_revision_original_asset_version_id_idx
  ON public.youtube_source_revision (original_asset_version_id);
