-- Supabase migration mirror for person* -> contact* rename
BEGIN;

ALTER TABLE IF EXISTS person RENAME TO contact;
ALTER TABLE IF EXISTS person_relation RENAME TO contact_relation;
ALTER TABLE IF EXISTS person_company RENAME TO contact_company;
ALTER TABLE IF EXISTS person_project RENAME TO contact_project;
ALTER TABLE IF EXISTS person_snapshot RENAME TO contact_snapshot;
ALTER TABLE IF EXISTS person_hats RENAME TO contact_hats;

ALTER TABLE IF EXISTS contact_relation RENAME COLUMN person_id TO contact_id;
ALTER TABLE IF EXISTS contact_relation RENAME COLUMN related_person_id TO related_contact_id;
ALTER TABLE IF EXISTS contact_company RENAME COLUMN person_id TO contact_id;
ALTER TABLE IF EXISTS contact_project RENAME COLUMN person_id TO contact_id;
ALTER TABLE IF EXISTS contact_snapshot RENAME COLUMN person_id TO contact_id;
ALTER TABLE IF EXISTS contact_hats RENAME COLUMN person_id TO contact_id;
ALTER TABLE IF EXISTS interaction RENAME COLUMN person_id TO contact_id;
ALTER TABLE IF EXISTS timeline_event RENAME COLUMN person_id TO contact_id;
ALTER TABLE IF EXISTS timeline_event RENAME COLUMN actor_person_id TO actor_contact_id;
ALTER TABLE IF EXISTS task RENAME COLUMN person_id TO contact_id;
ALTER TABLE IF EXISTS ai_proposal RENAME COLUMN person_id TO contact_id;
ALTER TABLE IF EXISTS hat_snippet_applied RENAME COLUMN person_id TO contact_id;
ALTER TABLE IF EXISTS calendar_events RENAME COLUMN person_id TO contact_id;
ALTER TABLE IF EXISTS calendar_attendees RENAME COLUMN person_id TO contact_id;
ALTER TABLE IF EXISTS interaction_participant RENAME COLUMN person_id TO contact_id;

COMMIT;
