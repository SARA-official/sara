-- 10.35 / B-55: archiving preserves the capture and all of its destinations/media metadata.
-- Deferred triage belongs to a proposal, so archive location is orthogonal to triage/state.
SET LOCAL lock_timeout='2s';
ALTER TABLE public.work_capture ADD COLUMN archived_at timestamptz;
GRANT UPDATE (archived_at) ON public.work_capture TO sara_app;
