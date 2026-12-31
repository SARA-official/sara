-- Historical review state stays unknown, including for agent-created Tasks.
ALTER TABLE public.task
  ADD COLUMN review_state text,
  ADD COLUMN origin_kind text CHECK (origin_kind IN ('mail', 'conversation', 'call_notes', 'other')),
  ADD COLUMN origin_ref text,
  ADD COLUMN review_undo jsonb,
  ADD CONSTRAINT task_review_state_requires_origin CHECK (
    review_state IS NULL OR (
      review_state IN ('not_reviewed', 'reviewed') AND origin_kind IS NOT NULL
    )
  );
