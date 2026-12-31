/**
 * Object Layer finalization hardening.
 *
 * Keeps deployed DB-INT-07 installs aligned with the final object-layer
 * replacement candidate without changing Prompt 1/2 live execution.
 */

export const up = `
INSERT INTO relationship_type_definition (
  relationship_type,
  label,
  inverse_relationship_type,
  allowed_source_types,
  allowed_target_types,
  description,
  auto_confirm_policy,
  is_active
) VALUES
  (
    'attached_to',
    'Attached to',
    'attachment_of',
    ARRAY['email_message']::TEXT[],
    ARRAY['asset']::TEXT[],
    'Email message has an attached asset.',
    'deterministic_only',
    TRUE
  ),
  (
    'attachment_of',
    'Attachment of',
    'attached_to',
    ARRAY['asset']::TEXT[],
    ARRAY['email_message']::TEXT[],
    'Asset is an attachment of an email message.',
    'deterministic_only',
    TRUE
  ),
  (
    'has_attachment',
    'Has attachment',
    'attachment_of',
    ARRAY['email_message']::TEXT[],
    ARRAY['asset']::TEXT[],
    'Compatibility alias for email-to-asset attachment relationships.',
    'deterministic_only',
    TRUE
  ),
  (
    'linked_to',
    'Linked to',
    'linked_to',
    ARRAY[]::TEXT[],
    ARRAY[]::TEXT[],
    'Explicit linked object relationship.',
    'deterministic_only',
    TRUE
  ),
  (
    'has_attendee',
    'Has attendee',
    NULL,
    ARRAY['calendar_event']::TEXT[],
    ARRAY['contact']::TEXT[],
    'Calendar event has exact contact attendee.',
    'deterministic_only',
    TRUE
  )
ON CONFLICT (relationship_type) DO UPDATE SET
  label = EXCLUDED.label,
  inverse_relationship_type = EXCLUDED.inverse_relationship_type,
  allowed_source_types = EXCLUDED.allowed_source_types,
  allowed_target_types = EXCLUDED.allowed_target_types,
  description = EXCLUDED.description,
  auto_confirm_policy = EXCLUDED.auto_confirm_policy,
  is_active = EXCLUDED.is_active,
  updated_at = NOW();

INSERT INTO context_pack_recipe (
  recipe_key,
  purpose,
  allowed_object_types,
  allowed_schema_profiles,
  include_projection,
  include_fields,
  include_items,
  include_verified_snippets,
  include_evidence,
  include_relationships,
  include_relation_candidates,
  include_memory_candidates,
  include_source_map,
  include_full_source_text,
  max_related_objects,
  max_snippets,
  max_segments,
  source_policy,
  field_filter,
  runtime_defaults,
  is_active
) VALUES
  (
    'prompt_1_compiler_pack',
    'Prompt 1 object-local compiler input without cross-object tools or full raw source by default.',
    ARRAY[]::TEXT[],
    ARRAY[]::TEXT[],
    TRUE,
    TRUE,
    TRUE,
    TRUE,
    TRUE,
    FALSE,
    TRUE,
    FALSE,
    TRUE,
    FALSE,
    0,
    20,
    40,
    '{"raw_source_default":false,"prompt_1_no_tools":true,"mode":"compiler_mode"}'::jsonb,
    '{}'::jsonb,
    '{"runtime":"prompt_1","mode":"compiler_mode"}'::jsonb,
    TRUE
  )
ON CONFLICT (recipe_key) DO UPDATE SET
  purpose = EXCLUDED.purpose,
  allowed_object_types = EXCLUDED.allowed_object_types,
  allowed_schema_profiles = EXCLUDED.allowed_schema_profiles,
  include_projection = EXCLUDED.include_projection,
  include_fields = EXCLUDED.include_fields,
  include_items = EXCLUDED.include_items,
  include_verified_snippets = EXCLUDED.include_verified_snippets,
  include_evidence = EXCLUDED.include_evidence,
  include_relationships = EXCLUDED.include_relationships,
  include_relation_candidates = EXCLUDED.include_relation_candidates,
  include_memory_candidates = EXCLUDED.include_memory_candidates,
  include_source_map = EXCLUDED.include_source_map,
  include_full_source_text = EXCLUDED.include_full_source_text,
  max_related_objects = EXCLUDED.max_related_objects,
  max_snippets = EXCLUDED.max_snippets,
  max_segments = EXCLUDED.max_segments,
  source_policy = EXCLUDED.source_policy,
  field_filter = EXCLUDED.field_filter,
  runtime_defaults = EXCLUDED.runtime_defaults,
  is_active = EXCLUDED.is_active,
  updated_at = NOW();
`

export const down = `
DELETE FROM context_pack_recipe
WHERE recipe_key = 'prompt_1_compiler_pack';
`
