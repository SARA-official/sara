-- The canonical representation writer persists the same owner in the binding and its chunk.
ALTER TABLE public.atomic_unit_representation_binding
  DROP CONSTRAINT atomic_unit_representation_binding_owner_shape_check,
  ADD CONSTRAINT atomic_unit_representation_binding_owner_shape_check CHECK (
      (
        owner_kind = 'stored_unit'
        AND owner_atomic_unit_id IS NOT NULL
        AND (
          (owner_head_key IS NULL AND owner_head_version IS NULL)
          OR (owner_head_key IS NOT NULL AND owner_head_version IS NOT NULL AND owner_head_version > 0)
        )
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

ALTER TABLE public.rag_chunk
  DROP CONSTRAINT rag_chunk_owner_shape_check,
  ADD CONSTRAINT rag_chunk_owner_shape_check CHECK (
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
        AND (
          (owner_head_key IS NULL AND owner_head_version IS NULL)
          OR (owner_head_key IS NOT NULL AND owner_head_version IS NOT NULL AND owner_head_version > 0)
        )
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
