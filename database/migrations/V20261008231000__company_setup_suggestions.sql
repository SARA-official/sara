-- Company Setup reuses the historical generic ai_suggestion store for field-level review.
-- The catalogue remains polymorphic; this migration adds only the exact new suggestion kind and
-- its company review access path.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.ai_suggestion
  DROP CONSTRAINT ai_suggestion_suggestion_type_check;

ALTER TABLE public.ai_suggestion
  ADD CONSTRAINT ai_suggestion_suggestion_type_check
  CHECK (suggestion_type = ANY (ARRAY[
    'association'::text,
    'task'::text,
    'follow_up'::text,
    'priority'::text,
    'status_change'::text,
    'company_field'::text
  ])) NOT VALID;

ALTER TABLE public.ai_suggestion
  VALIDATE CONSTRAINT ai_suggestion_suggestion_type_check;

CREATE INDEX ai_suggestion_company_field_review_idx
  ON public.ai_suggestion (tenant_id, target_entity_id, status, created_at DESC, id DESC)
  WHERE suggestion_type = 'company_field' AND target_entity_type = 'company';
