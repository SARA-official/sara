-- Restore the terminal bulk-mail state overwritten by enrich lease release.
UPDATE public.email_message
SET ai_processing_state = 'skipped'
WHERE ai_processing_state = 'completed'
  AND feed_state = 'skipped'
  AND flags->'triage_step_status'->>'skipped_reason' = 'bulk_band';
