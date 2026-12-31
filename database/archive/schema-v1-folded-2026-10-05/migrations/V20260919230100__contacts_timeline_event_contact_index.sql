-- Contacts plan M4 (C057): the contact timeline reads `timeline_event` by contact, newest first.
--
-- `GET /api/contacts/:id/timeline` (apps/core/src/services/contacts/activity/timeline-reader.ts)
-- filters `tenant_id` and `contact_id` and orders by `occurred_at DESC, id DESC`. Only tenant /
-- hat / event_type indexes exist, so today every contact's timeline scans the tenant's events
-- (8,100 rows for the owner tenant on 2026-09-19, 11 of them linked to a contact). The read is
-- correct without this index; the index only serves it.
--
-- Strictly additive: one partial index over the rows that carry a contact. No column, constraint,
-- default or row is changed. Plain CREATE INDEX (no CONCURRENTLY) because Flyway runs each
-- versioned migration in a transaction; at this table size the build lock is brief.

CREATE INDEX idx_timeline_event_tenant_contact_occurred_at
  ON public.timeline_event (tenant_id, contact_id, occurred_at DESC, id DESC)
  WHERE contact_id IS NOT NULL;
