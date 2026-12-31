-- Find model-created units in the tenant's Today window.
-- The fingerprint index orders by fingerprint before time, so it must visit
-- unrelated keys even when Today reads a short window. Include the subject and
-- label used by the Today query and the existing owner visibility policy.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_atomic_unit_today_learning_window
  ON public.atomic_unit (tenant_id, workspace_key, created_at DESC, id DESC)
  INCLUDE (subject_object_ref_id, label_key)
  WHERE creation_origin_kind = 'model';
