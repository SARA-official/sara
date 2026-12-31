-- M2 (Contacts plan W11-A1-T04, W11-A2, C082): cancel before the send claim, durable human
-- reconciliation of an ambiguous delivery, and one send per frozen draft version.
--
-- Core detects every object below at runtime (apps/core/src/services/outbound/schema/
-- outboundDeliverySchema.ts) and keeps cancel, reconciliation, retry-after-unknown and reopen
-- reported as `schema_pending` until all of them exist. Nothing here changes an existing row.
--
-- `ALTER TYPE ... ADD VALUE` runs inside Flyway's transaction (PostgreSQL >= 12). A label added in
-- a transaction cannot be used before that transaction commits, so no statement below uses the new
-- label as an enum literal; the consistency CHECK compares `send_status::text` instead.

ALTER TYPE public.outbound_send_status_enum ADD VALUE IF NOT EXISTS 'cancelled';

ALTER TABLE public.outbound_send
  ADD COLUMN cancelled_at timestamptz,
  ADD COLUMN reconciliation_evidence jsonb,
  ADD CONSTRAINT outbound_send_cancelled_pair CHECK (
    (send_status::text = 'cancelled') = (cancelled_at IS NOT NULL)
  ),
  ADD CONSTRAINT outbound_send_reconciliation_evidence_object CHECK (
    reconciliation_evidence IS NULL OR jsonb_typeof(reconciliation_evidence) = 'object'
  );

-- A cancelled or terminally failed send may hand its draft back for editing; the edited draft is
-- then sent as a new draft version. The database guard therefore moves from "one send per draft"
-- to "one send per frozen draft version": submitting the same version twice stays impossible.
-- The primary guard is unchanged: OutboundDraftService.send locks the draft row, requires
-- state = 'draft' and the expected version, and moves the draft to 'queued' in the same
-- transaction; a caller retry with the same request ID returns the stored receipt.
CREATE UNIQUE INDEX outbound_send_draft_version_once_idx
  ON public.outbound_send (draft_id, draft_version) WHERE draft_id IS NOT NULL;
DROP INDEX public.outbound_send_draft_once_idx;
