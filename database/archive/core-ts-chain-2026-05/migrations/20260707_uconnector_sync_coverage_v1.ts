/**
 * Migration: uConnector sync coverage and large pagination v1
 *
 * Keeps sync/profile state in the existing uConnector production tables while
 * allowing exhaustive provider backfills and cancellable sync runs.
 */

export const up = `
ALTER TABLE public.uconnector_sync_profile
  DROP CONSTRAINT IF EXISTS uconnector_sync_profile_max_pages_check;

ALTER TABLE public.uconnector_sync_profile
  ADD CONSTRAINT uconnector_sync_profile_max_pages_check
  CHECK (max_pages BETWEEN 1 AND 500);

ALTER TABLE public.uconnector_sync_run
  DROP CONSTRAINT IF EXISTS uconnector_sync_run_status_check;

ALTER TABLE public.uconnector_sync_run
  ADD CONSTRAINT uconnector_sync_run_status_check
  CHECK (status IN ('running', 'completed', 'failed', 'cancelled'));
`

export const down = `
UPDATE public.uconnector_sync_run
SET status = 'failed',
    error_json = jsonb_build_object('message', 'Rolled back from cancelled status')
WHERE status = 'cancelled';

UPDATE public.uconnector_sync_profile
SET max_pages = 25
WHERE max_pages > 25;

ALTER TABLE public.uconnector_sync_run
  DROP CONSTRAINT IF EXISTS uconnector_sync_run_status_check;

ALTER TABLE public.uconnector_sync_run
  ADD CONSTRAINT uconnector_sync_run_status_check
  CHECK (status IN ('running', 'completed', 'failed'));

ALTER TABLE public.uconnector_sync_profile
  DROP CONSTRAINT IF EXISTS uconnector_sync_profile_max_pages_check;

ALTER TABLE public.uconnector_sync_profile
  ADD CONSTRAINT uconnector_sync_profile_max_pages_check
  CHECK (max_pages BETWEEN 1 AND 25);
`
