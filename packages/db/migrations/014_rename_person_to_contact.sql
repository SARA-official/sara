-- Rename domain schema from person* to contact*
-- NOTE: This is a breaking migration and assumes application code is deployed
-- with contact-based table/column references.

BEGIN;

-- Tables
ALTER TABLE IF EXISTS person RENAME TO contact;
ALTER TABLE IF EXISTS person_relation RENAME TO contact_relation;
ALTER TABLE IF EXISTS person_company RENAME TO contact_company;
ALTER TABLE IF EXISTS person_project RENAME TO contact_project;
ALTER TABLE IF EXISTS person_snapshot RENAME TO contact_snapshot;
ALTER TABLE IF EXISTS person_hats RENAME TO contact_hats;

-- Common FK columns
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

-- Constraints and indexes with old names (drop/recreate selectively)
DO $$
BEGIN
  IF to_regclass('public.contact_relation') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE contact_relation DROP CONSTRAINT IF EXISTS person_relation_no_self_reference';
    EXECUTE 'ALTER TABLE contact_relation ADD CONSTRAINT contact_relation_no_self_reference CHECK (contact_id != related_contact_id)';
  END IF;
END$$;

DROP INDEX IF EXISTS idx_person_tenant_id;
DROP INDEX IF EXISTS idx_person_name;
DROP INDEX IF EXISTS idx_person_contacts;
DROP INDEX IF EXISTS idx_person_linkedin_url;
DROP INDEX IF EXISTS idx_person_tags;

CREATE INDEX IF NOT EXISTS idx_contact_tenant_id ON contact(tenant_id);
CREATE INDEX IF NOT EXISTS idx_contact_name ON contact(first_name, last_name);
CREATE INDEX IF NOT EXISTS idx_contact_contacts ON contact USING GIN (contacts);
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'contact' AND column_name = 'linkedin_url'
  ) THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_contact_linkedin_url ON contact(linkedin_url)';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'contact' AND column_name = 'tags'
  ) THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_contact_tags ON contact USING GIN (tags)';
  END IF;
END$$;

DROP INDEX IF EXISTS idx_person_relation_person_id;
DROP INDEX IF EXISTS idx_person_relation_related_person_id;
DROP INDEX IF EXISTS idx_person_relation_type;
DROP INDEX IF EXISTS idx_person_relation_tenant_id;
DROP INDEX IF EXISTS idx_person_relation_unique;

DO $$
BEGIN
  IF to_regclass('public.contact_relation') IS NOT NULL THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_contact_relation_contact_id ON contact_relation(contact_id)';
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_contact_relation_related_contact_id ON contact_relation(related_contact_id)';
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_contact_relation_type ON contact_relation(type)';
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_contact_relation_tenant_id ON contact_relation(tenant_id)';
    EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS idx_contact_relation_unique ON contact_relation(contact_id, related_contact_id, type)';
  END IF;
END$$;

DROP INDEX IF EXISTS idx_person_hats_person_id;
DROP INDEX IF EXISTS idx_person_hats_hat_id;
DO $$
BEGIN
  IF to_regclass('public.contact_hats') IS NOT NULL THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_contact_hats_contact_id ON contact_hats(contact_id)';
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_contact_hats_hat_id ON contact_hats(hat_id)';
  END IF;
END$$;

-- RLS policy names (safe replace)
DO $$
BEGIN
  IF to_regclass('public.contact') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS person_tenant_isolation ON contact';
    EXECUTE 'DROP POLICY IF EXISTS contact_tenant_isolation ON contact';
    EXECUTE 'CREATE POLICY contact_tenant_isolation ON contact FOR ALL USING (tenant_id IN (SELECT id FROM tenant WHERE id = current_setting(''app.tenant_id'')::UUID))';
  END IF;
END$$;

DO $$
BEGIN
  IF to_regclass('public.contact_relation') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS person_relation_tenant_isolation ON contact_relation';
    EXECUTE 'DROP POLICY IF EXISTS contact_relation_tenant_isolation ON contact_relation';
    EXECUTE 'CREATE POLICY contact_relation_tenant_isolation ON contact_relation FOR ALL USING (tenant_id IN (SELECT id FROM tenant WHERE id = current_setting(''app.tenant_id'')::UUID))';
  END IF;
END$$;

COMMIT;
