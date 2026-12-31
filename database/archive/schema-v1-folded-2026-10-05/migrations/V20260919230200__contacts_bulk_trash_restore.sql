-- M1 (Contacts plan W04-A1, W06-A2, C032): bulk "move to trash" and "restore" as frozen-selection
-- jobs with a durable per-contact outcome, next to the label and favourite operations.
--
-- Core detects both constraints below at runtime (getContactBulkSchema in
-- apps/core/src/services/contacts/bulk/service.ts) by their names and keeps `trash`/`restore`
-- reported as `schema_pending` until they exist. Each target is then trashed or restored through
-- the same lifecycle code as the single-contact delete and restore (row lock, database clock,
-- 720 h deadline, tombstone, address suppression, audit), one outcome row per contact.
--
-- Nothing here changes an existing row: every current job is a label or favourite job and
-- satisfies the new shape constraint unchanged.

ALTER TABLE public.contact_bulk_job
  DROP CONSTRAINT contact_bulk_job_operation_check,
  DROP CONSTRAINT contact_bulk_job_check;

ALTER TABLE public.contact_bulk_job
  ADD CONSTRAINT contact_bulk_job_operation_check CHECK (
    operation IN ('label_add', 'label_remove', 'favourite_set', 'trash', 'restore')
  ),
  ADD CONSTRAINT contact_bulk_job_operation_shape_check CHECK (
    (operation = 'favourite_set' AND label_id IS NULL AND favourite_value IS NOT NULL)
    OR (operation IN ('label_add', 'label_remove') AND label_id IS NOT NULL
        AND favourite_value IS NULL)
    OR (operation IN ('trash', 'restore') AND label_id IS NULL AND favourite_value IS NULL)
  );
