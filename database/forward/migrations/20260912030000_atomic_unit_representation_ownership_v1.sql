-- Atomic Unit retrieval representations (AU-M05 / Control C9 plan-item:AU5.representations).
--
-- Two additive changes, both inert until a governed AU5 cell (`au5.representations.v1`)
-- admits a writer:
--
--   1. public.rag_chunk learns who owns a chunk. Existing rows are source chunks and stay
--      exactly what they were (`owner_kind = 'source'`, every owner column NULL). A stored
--      Atomic Unit or a virtual unit may now own a chunk; the discriminating columns mirror the
--      frozen owner contract in
--      apps/core/src/services/atomic-units/AtomicUnitRetrievalRepresentationTypes.ts and the
--      database admits exactly one owner shape per row.
--
--   2. public.atomic_unit_representation_binding is the fenced binding between an owner and
--      its canonical representation artifact: exposure state, binding version, owner generation
--      hash, representation revision, embedding revision, winning operation. `active` is
--      impossible without an artifact, an embedding revision, and a winning operation.
--
-- Nothing here changes source-object readiness: representation chunks keep the lineage
-- source as object_ref_id but carry the owner generation hash as source_hash, so every
-- existing join on object_ref.source_hash = rag_chunk.source_hash stays blind to them.
-- No retrieval branch, no consumer, no runtime writer is activated by this migration.
--
-- public.rag_chunk is still owned by postgres on the shared cluster (measured 2026-09-05), so
-- the reviewed registration adopts it into sara_migration_admin first, exactly like
-- 20260813000000_chat_messages_semantic did for public.chat_messages.

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.rag_chunk
  ADD COLUMN owner_kind TEXT NOT NULL DEFAULT 'source',
  ADD COLUMN owner_atomic_unit_id UUID,
  ADD COLUMN owner_head_key TEXT,
  ADD COLUMN owner_head_version INTEGER,
  ADD COLUMN owner_virtual_provider_id TEXT,
  ADD COLUMN owner_virtual_provider_version TEXT,
  ADD COLUMN owner_subject_object_ref_id UUID,
  ADD COLUMN owner_primary_scope_object_ref_id UUID,
  ADD COLUMN owner_source_object_ref_id UUID,
  ADD COLUMN owner_source_version INTEGER,
  ADD COLUMN owner_source_hash TEXT;

ALTER TABLE public.rag_chunk
  ADD CONSTRAINT rag_chunk_owner_kind_check
    CHECK (owner_kind = ANY (ARRAY['source'::text, 'stored_unit'::text, 'virtual_unit'::text]));

-- Exactly one owner shape per row: source rows carry no owner, stored-unit rows carry the
-- stored triple only, virtual-unit rows carry the virtual septuple only.
ALTER TABLE public.rag_chunk
  ADD CONSTRAINT rag_chunk_owner_shape_check
    CHECK (
      (
        owner_kind = 'source'
        AND owner_atomic_unit_id IS NULL
        AND owner_head_key IS NULL
        AND owner_head_version IS NULL
        AND owner_virtual_provider_id IS NULL
        AND owner_virtual_provider_version IS NULL
        AND owner_subject_object_ref_id IS NULL
        AND owner_primary_scope_object_ref_id IS NULL
        AND owner_source_object_ref_id IS NULL
        AND owner_source_version IS NULL
        AND owner_source_hash IS NULL
      )
      OR (
        owner_kind = 'stored_unit'
        AND owner_atomic_unit_id IS NOT NULL
        AND owner_head_key IS NOT NULL
        AND owner_head_version IS NOT NULL
        AND owner_head_version > 0
        AND owner_virtual_provider_id IS NULL
        AND owner_virtual_provider_version IS NULL
        AND owner_subject_object_ref_id IS NULL
        AND owner_primary_scope_object_ref_id IS NULL
        AND owner_source_object_ref_id IS NULL
        AND owner_source_version IS NULL
        AND owner_source_hash IS NULL
      )
      OR (
        owner_kind = 'virtual_unit'
        AND owner_atomic_unit_id IS NULL
        AND owner_head_key IS NULL
        AND owner_head_version IS NULL
        AND owner_virtual_provider_id IS NOT NULL
        AND owner_virtual_provider_version IS NOT NULL
        AND owner_subject_object_ref_id IS NOT NULL
        AND owner_primary_scope_object_ref_id IS NOT NULL
        AND owner_source_object_ref_id IS NOT NULL
        AND owner_source_version IS NOT NULL
        AND owner_source_version > 0
        AND owner_source_hash IS NOT NULL
      )
    );

CREATE INDEX idx_rag_chunk_owner_current
  ON public.rag_chunk (tenant_id, owner_kind, object_ref_id)
  WHERE owner_kind <> 'source' AND is_current = TRUE;

CREATE TABLE public.atomic_unit_representation_binding (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::UUID,
  -- Stable owner identity across generations (sha256 hex, computed by the store).
  owner_key TEXT NOT NULL,
  owner_kind TEXT NOT NULL,
  owner_atomic_unit_id UUID,
  owner_head_key TEXT,
  owner_head_version INTEGER,
  owner_virtual_provider_id TEXT,
  owner_virtual_provider_version TEXT,
  owner_subject_object_ref_id UUID,
  owner_primary_scope_object_ref_id UUID,
  owner_source_object_ref_id UUID,
  owner_source_version INTEGER,
  owner_source_hash TEXT,
  semantic_fingerprint TEXT NOT NULL,
  canonical_meaning_hash TEXT NOT NULL,
  -- Shared evidence lineage: the source object the representation chunk hangs off.
  lineage_object_ref_id UUID NOT NULL,
  representation_kind TEXT NOT NULL DEFAULT 'canonical',
  language TEXT NOT NULL,
  artifact_rag_chunk_id UUID,
  exposure_state TEXT NOT NULL DEFAULT 'pending',
  binding_version INTEGER NOT NULL DEFAULT 1,
  owner_generation_hash TEXT NOT NULL,
  representation_contract TEXT NOT NULL,
  renderer TEXT NOT NULL,
  embedding_provider TEXT,
  embedding_model TEXT,
  embedding_runtime TEXT,
  embedding_dimensions INTEGER,
  embedding_index_contract TEXT,
  winning_operation_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT atomic_unit_representation_binding_owner_kind_check
    CHECK (owner_kind = ANY (ARRAY['stored_unit'::text, 'virtual_unit'::text])),
  CONSTRAINT atomic_unit_representation_binding_kind_check
    CHECK (representation_kind = 'canonical'),
  CONSTRAINT atomic_unit_representation_binding_state_check
    CHECK (
      exposure_state = ANY (
        ARRAY['pending'::text, 'active'::text, 'stale'::text, 'blocked'::text, 'hidden'::text]
      )
    ),
  CONSTRAINT atomic_unit_representation_binding_version_check
    CHECK (binding_version > 0),
  CONSTRAINT atomic_unit_representation_binding_owner_key_check
    CHECK (owner_key ~ '^[a-f0-9]{64}$'),
  CONSTRAINT atomic_unit_representation_binding_generation_hash_check
    CHECK (owner_generation_hash ~ '^[a-f0-9]{64}$'),
  -- Exactly one owner shape per binding.
  CONSTRAINT atomic_unit_representation_binding_owner_shape_check
    CHECK (
      (
        owner_kind = 'stored_unit'
        AND owner_atomic_unit_id IS NOT NULL
        AND owner_head_key IS NOT NULL
        AND owner_head_version IS NOT NULL
        AND owner_head_version > 0
        AND owner_virtual_provider_id IS NULL
        AND owner_virtual_provider_version IS NULL
        AND owner_subject_object_ref_id IS NULL
        AND owner_primary_scope_object_ref_id IS NULL
        AND owner_source_object_ref_id IS NULL
        AND owner_source_version IS NULL
        AND owner_source_hash IS NULL
      )
      OR (
        owner_kind = 'virtual_unit'
        AND owner_atomic_unit_id IS NULL
        AND owner_head_key IS NULL
        AND owner_head_version IS NULL
        AND owner_virtual_provider_id IS NOT NULL
        AND owner_virtual_provider_version IS NOT NULL
        AND owner_subject_object_ref_id IS NOT NULL
        AND owner_primary_scope_object_ref_id IS NOT NULL
        AND owner_source_object_ref_id IS NOT NULL
        AND owner_source_version IS NOT NULL
        AND owner_source_version > 0
        AND owner_source_hash IS NOT NULL
      )
    ),
  -- The embedding revision is either absent or complete.
  CONSTRAINT atomic_unit_representation_binding_embedding_shape_check
    CHECK (
      (
        embedding_provider IS NULL
        AND embedding_model IS NULL
        AND embedding_runtime IS NULL
        AND embedding_dimensions IS NULL
        AND embedding_index_contract IS NULL
      )
      OR (
        embedding_provider IS NOT NULL
        AND embedding_model IS NOT NULL
        AND embedding_runtime IS NOT NULL
        AND embedding_dimensions IS NOT NULL
        AND embedding_dimensions > 0
        AND embedding_index_contract IS NOT NULL
      )
    ),
  -- `active` needs an artifact, a complete embedding revision, and a winning operation.
  CONSTRAINT atomic_unit_representation_binding_active_check
    CHECK (
      exposure_state <> 'active'
      OR (
        artifact_rag_chunk_id IS NOT NULL
        AND embedding_provider IS NOT NULL
        AND winning_operation_id IS NOT NULL
      )
    ),
  CONSTRAINT atomic_unit_representation_binding_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT atomic_unit_representation_binding_owner_language_unique
    UNIQUE (tenant_id, workspace_key, owner_key, representation_kind, language),
  -- object_ref and rag_chunk expose single-column primary keys only (measured live); tenant
  -- agreement is fenced by forced RLS on all three tables and re-checked by the store.
  CONSTRAINT atomic_unit_representation_binding_lineage_fkey
    FOREIGN KEY (lineage_object_ref_id)
    REFERENCES public.object_ref(id) ON DELETE CASCADE,
  -- Source erasure cascades through rag_chunk (lifecycle trigger deletes the chunk) and
  -- takes the binding with it, so a governed deletion never leaves an active binding behind.
  CONSTRAINT atomic_unit_representation_binding_artifact_fkey
    FOREIGN KEY (artifact_rag_chunk_id)
    REFERENCES public.rag_chunk(id) ON DELETE CASCADE
);

ALTER TABLE public.atomic_unit_representation_binding OWNER TO sara_migration_admin;

CREATE INDEX idx_atomic_unit_representation_binding_lineage
  ON public.atomic_unit_representation_binding (tenant_id, workspace_key, lineage_object_ref_id);

CREATE INDEX idx_atomic_unit_representation_binding_state
  ON public.atomic_unit_representation_binding (tenant_id, workspace_key, exposure_state, updated_at);

CREATE INDEX idx_atomic_unit_representation_binding_stored_owner
  ON public.atomic_unit_representation_binding (tenant_id, workspace_key, owner_atomic_unit_id)
  WHERE owner_kind = 'stored_unit';

ALTER TABLE public.atomic_unit_representation_binding ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_representation_binding FORCE ROW LEVEL SECURITY;

CREATE POLICY sara_app_tenant_isolation
  ON public.atomic_unit_representation_binding
  TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

-- Inactive storage: the runtime role receives no grant until the AU5 representation cell is
-- activated by its own reviewed migration, mirroring object_wiki_revision_v1.
REVOKE ALL ON TABLE public.atomic_unit_representation_binding
  FROM PUBLIC, anon, authenticated, sara_app;
