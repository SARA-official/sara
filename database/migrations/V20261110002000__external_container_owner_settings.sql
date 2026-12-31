-- 10.83 S-01, planner E1: owner choices are separate from provider-owned sync data.
-- Existing table owner, grants, FORCE RLS and policies remain unchanged; no new grants.
SET LOCAL lock_timeout = '1s';
ALTER TABLE public.external_container
  ADD COLUMN owner_settings jsonb NOT NULL DEFAULT '{}'::jsonb;
