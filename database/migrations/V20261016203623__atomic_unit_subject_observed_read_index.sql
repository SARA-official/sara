SET LOCAL lock_timeout = '2s';

-- Participant knowledge reads ask EXISTS/MAX(observed_at) per subject across workspaces.
-- The existing tenant/workspace/subject/created_at index cannot supply observed-time order.
-- Keep every workspace and every unit; RLS still filters each candidate before EXISTS/MAX.
CREATE INDEX idx_atomic_unit_tenant_subject_observed_read
  ON public.atomic_unit (tenant_id, subject_object_ref_id, observed_at DESC);
