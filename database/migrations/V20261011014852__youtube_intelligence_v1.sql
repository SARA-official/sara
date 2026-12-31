-- YouTube Intelligence: additive Schema V1 migration.
-- The Core runtime uses sara_app; API and worker queries additionally scope rows by requester.
SET LOCAL lock_timeout = '2s';

CREATE TABLE public.youtube_source_revision (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  video_id text NOT NULL CHECK (video_id ~ '^[A-Za-z0-9_-]{11}$'),
  identity_hash text NOT NULL CHECK (identity_hash ~ '^[a-f0-9]{64}$'),
  preferences_hash text NOT NULL CHECK (preferences_hash ~ '^[a-f0-9]{64}$'),
  source_json jsonb NOT NULL CHECK (jsonb_typeof(source_json) = 'object'),
  text_asset_id uuid NOT NULL REFERENCES public.assets(id) ON DELETE CASCADE,
  text_asset_version_id uuid NOT NULL REFERENCES public.asset_versions(id) ON DELETE CASCADE,
  original_asset_id uuid NOT NULL REFERENCES public.assets(id) ON DELETE CASCADE,
  original_asset_version_id uuid NOT NULL REFERENCES public.asset_versions(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT youtube_source_revision_tenant_fkey
    FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE,
  CONSTRAINT youtube_source_revision_owner_fkey
    FOREIGN KEY (tenant_id, owner_user_id)
    REFERENCES public.user_profiles(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT youtube_source_revision_identity_unique
    UNIQUE (tenant_id, owner_user_id, identity_hash),
  CONSTRAINT youtube_source_revision_owner_id_unique
    UNIQUE (tenant_id, owner_user_id, id)
);

CREATE INDEX youtube_source_cache_idx ON public.youtube_source_revision
  (tenant_id, owner_user_id, video_id, preferences_hash, created_at DESC);

COMMENT ON TABLE public.youtube_source_revision IS
  'Immutable acquired caption and ASR revisions. Delete through retention workflow; never overwrite a source revision.';

CREATE TABLE public.youtube_batch (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 256),
  request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  request_json jsonb NOT NULL CHECK (jsonb_typeof(request_json) = 'object'),
  settings_json jsonb NOT NULL CHECK (jsonb_typeof(settings_json) = 'object'),
  workplanner_run_id uuid UNIQUE REFERENCES public.workplanner_run(id) ON DELETE CASCADE,
  agent_session_run_id uuid,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'importing', 'analyzing', 'publishing', 'complete', 'partial', 'failed', 'cancelled')),
  result_json jsonb,
  artifact_receipts jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(artifact_receipts) = 'array'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT youtube_batch_tenant_fkey
    FOREIGN KEY (tenant_id) REFERENCES public.tenant(id) ON DELETE CASCADE,
  CONSTRAINT youtube_batch_owner_fkey
    FOREIGN KEY (tenant_id, owner_user_id)
    REFERENCES public.user_profiles(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT youtube_batch_idempotency_unique
    UNIQUE (tenant_id, owner_user_id, idempotency_key),
  CONSTRAINT youtube_batch_owner_id_unique
    UNIQUE (tenant_id, owner_user_id, id)
);

CREATE INDEX youtube_batch_owner_idx ON public.youtube_batch
  (tenant_id, owner_user_id, created_at DESC, id);

CREATE TABLE public.youtube_batch_item (
  tenant_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  item_index integer NOT NULL CHECK (item_index >= 0),
  video_id text NOT NULL CHECK (video_id ~ '^[A-Za-z0-9_-]{11}$'),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'imported', 'partial', 'failed', 'cancelled')),
  source_revision_id uuid,
  audio_receipt_json jsonb,
  error_json jsonb,
  cache_hit boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT youtube_batch_item_pkey PRIMARY KEY (batch_id, item_index),
  CONSTRAINT youtube_batch_item_video_unique UNIQUE (batch_id, video_id),
  CONSTRAINT youtube_batch_item_batch_fkey
    FOREIGN KEY (tenant_id, owner_user_id, batch_id)
    REFERENCES public.youtube_batch(tenant_id, owner_user_id, id) ON DELETE CASCADE,
  CONSTRAINT youtube_batch_item_source_fkey
    FOREIGN KEY (tenant_id, owner_user_id, source_revision_id)
    REFERENCES public.youtube_source_revision(tenant_id, owner_user_id, id)
    ON DELETE SET NULL (source_revision_id)
);

CREATE INDEX youtube_item_owner_idx ON public.youtube_batch_item
  (tenant_id, owner_user_id, batch_id, item_index);

CREATE TABLE public.youtube_analysis_piece (
  tenant_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  piece_key text NOT NULL CHECK (length(piece_key) BETWEEN 1 AND 200),
  piece_kind text NOT NULL CHECK (piece_kind IN ('map', 'reduce')),
  input_hash text NOT NULL CHECK (input_hash ~ '^[a-f0-9]{64}$'),
  result_json jsonb NOT NULL CHECK (jsonb_typeof(result_json) = 'object'),
  usage_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(usage_json) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT youtube_analysis_piece_pkey PRIMARY KEY (batch_id, piece_key),
  CONSTRAINT youtube_analysis_piece_batch_fkey
    FOREIGN KEY (tenant_id, owner_user_id, batch_id)
    REFERENCES public.youtube_batch(tenant_id, owner_user_id, id) ON DELETE CASCADE
);

ALTER TABLE public.youtube_source_revision OWNER TO sara_migration_admin;
ALTER TABLE public.youtube_batch OWNER TO sara_migration_admin;
ALTER TABLE public.youtube_batch_item OWNER TO sara_migration_admin;
ALTER TABLE public.youtube_analysis_piece OWNER TO sara_migration_admin;

ALTER TABLE public.youtube_source_revision ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.youtube_source_revision FORCE ROW LEVEL SECURITY;
ALTER TABLE public.youtube_batch ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.youtube_batch FORCE ROW LEVEL SECURITY;
ALTER TABLE public.youtube_batch_item ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.youtube_batch_item FORCE ROW LEVEL SECURITY;
ALTER TABLE public.youtube_analysis_piece ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.youtube_analysis_piece FORCE ROW LEVEL SECURITY;

CREATE POLICY sara_app_tenant_isolation ON public.youtube_source_revision
  TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
CREATE POLICY sara_app_tenant_isolation ON public.youtube_batch
  TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
CREATE POLICY sara_app_tenant_isolation ON public.youtube_batch_item
  TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
CREATE POLICY sara_app_tenant_isolation ON public.youtube_analysis_piece
  TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

GRANT SELECT, INSERT ON TABLE public.youtube_source_revision TO sara_app;
GRANT SELECT, INSERT ON TABLE public.youtube_batch TO sara_app;
GRANT UPDATE (workplanner_run_id, status, result_json, artifact_receipts, updated_at)
  ON TABLE public.youtube_batch TO sara_app;
GRANT SELECT, INSERT ON TABLE public.youtube_batch_item TO sara_app;
GRANT UPDATE (status, source_revision_id, audio_receipt_json, error_json, cache_hit, updated_at)
  ON TABLE public.youtube_batch_item TO sara_app;
GRANT SELECT, INSERT ON TABLE public.youtube_analysis_piece TO sara_app;
