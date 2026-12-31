-- Preserve the reason when an existing assertion supersedes another.
ALTER TABLE public.atomic_unit_transition ADD COLUMN IF NOT EXISTS reason_text text NULL;
