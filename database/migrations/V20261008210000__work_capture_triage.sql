-- PROVISIONAL version: the maintainer assigns the final version before applying the train.
-- Triage stays on the existing owner-private capture row and never creates a tenant proposal.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.work_capture
  ADD COLUMN source_kind text NOT NULL DEFAULT 'text',
  ADD COLUMN triage_status text NOT NULL DEFAULT 'not_requested',
  ADD COLUMN triage_request_id uuid,
  ADD COLUMN triage_requested_at timestamptz,
  ADD COLUMN triage_result jsonb,
  ADD COLUMN triage_error_code text,
  ADD COLUMN triage_decision_at timestamptz;

ALTER TABLE public.work_capture
  DROP CONSTRAINT work_capture_raw_text_check,
  ADD CONSTRAINT work_capture_source_kind_check
    CHECK (source_kind IN ('text', 'media')),
  ADD CONSTRAINT work_capture_raw_text_check
    CHECK (
      octet_length(raw_text) <= 10485760
      AND (source_kind = 'media' OR length(btrim(raw_text)) > 0)
    ),
  ADD CONSTRAINT work_capture_triage_check
    CHECK (
      COALESCE(
        triage_status IN ('not_requested', 'processing', 'proposed', 'deferred', 'failed')
        AND (
          (
            triage_status = 'not_requested'
            AND triage_request_id IS NULL
            AND triage_requested_at IS NULL
            AND triage_result IS NULL
            AND triage_error_code IS NULL
            AND triage_decision_at IS NULL
          )
          OR
          (
            triage_status = 'processing'
            AND triage_request_id IS NOT NULL
            AND triage_requested_at IS NOT NULL
            AND triage_result IS NULL
            AND triage_error_code IS NULL
            AND triage_decision_at IS NULL
          )
          OR
          (
            triage_status = 'proposed'
            AND triage_request_id IS NOT NULL
            AND triage_requested_at IS NOT NULL
            AND triage_result IS NOT NULL
            AND jsonb_typeof(triage_result) = 'object'
            AND triage_result ? 'schema_version'
            AND triage_result ->> 'schema_version' = '1'
            AND triage_error_code IS NULL
            AND triage_decision_at IS NULL
          )
          OR
          (
            triage_status = 'deferred'
            AND triage_request_id IS NOT NULL
            AND triage_requested_at IS NOT NULL
            AND triage_result IS NOT NULL
            AND jsonb_typeof(triage_result) = 'object'
            AND triage_result ? 'schema_version'
            AND triage_result ->> 'schema_version' = '1'
            AND triage_error_code IS NULL
            AND triage_decision_at IS NOT NULL
          )
          OR
          (
            triage_status = 'failed'
            AND triage_request_id IS NOT NULL
            AND triage_requested_at IS NOT NULL
            AND triage_result IS NULL
            AND triage_error_code IS NOT NULL
            AND triage_error_code IN (
              'input_unsupported',
              'media_unavailable',
              'content_incomplete',
              'budget_unavailable',
              'provider_unavailable',
              'invalid_result',
              'analysis_failed'
            )
            AND triage_decision_at IS NULL
          )
        ),
        false
      )
    );

GRANT INSERT (source_kind) ON TABLE public.work_capture TO sara_app;
GRANT UPDATE (
  triage_status,
  triage_request_id,
  triage_requested_at,
  triage_result,
  triage_error_code,
  triage_decision_at
)
  ON TABLE public.work_capture TO sara_app;

COMMENT ON COLUMN public.work_capture.source_kind IS
  'Whether owner-entered text or owner-private canonical asset attachments supply this capture; filenames are metadata, not captured content.';
COMMENT ON COLUMN public.work_capture.triage_request_id IS
  'Identity of the explicit on-demand triage request and immutable proposal revision.';
COMMENT ON COLUMN public.work_capture.triage_result IS
  'Strictly validated versioned private triage result; never copied to tenant-wide proposal storage.';
COMMENT ON COLUMN public.work_capture.triage_error_code IS
  'Allowlisted non-sensitive analysis failure code; provider error text is never persisted.';
