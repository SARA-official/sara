/**
 * Migration: sent-contact intelligence foreign keys reference contact table.
 */

export const up = `
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'contact_candidate'
      AND c.relkind IN ('r', 'p')
  ) AND EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'contact'
      AND c.relkind IN ('r', 'p')
  ) THEN
    IF EXISTS (
      SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public'
        AND t.relname = 'contact_candidate'
        AND c.conname = 'contact_candidate_suggested_contact_id_fkey'
    ) THEN
      ALTER TABLE contact_candidate
        DROP CONSTRAINT contact_candidate_suggested_contact_id_fkey;
    END IF;

    ALTER TABLE contact_candidate
      ADD CONSTRAINT contact_candidate_suggested_contact_id_fkey
      FOREIGN KEY (suggested_contact_id) REFERENCES contact(id) ON DELETE SET NULL;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'email_contact_link'
      AND c.relkind IN ('r', 'p')
  ) AND EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'contact'
      AND c.relkind IN ('r', 'p')
  ) THEN
    IF EXISTS (
      SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public'
        AND t.relname = 'email_contact_link'
        AND c.conname = 'email_contact_link_contact_id_fkey'
    ) THEN
      ALTER TABLE email_contact_link
        DROP CONSTRAINT email_contact_link_contact_id_fkey;
    END IF;

    ALTER TABLE email_contact_link
      ADD CONSTRAINT email_contact_link_contact_id_fkey
      FOREIGN KEY (contact_id) REFERENCES contact(id) ON DELETE CASCADE;
  END IF;
END $$;
`

export const down = `
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'contact_candidate'
      AND c.relkind IN ('r', 'p')
  ) AND EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'person'
      AND c.relkind IN ('r', 'p')
  ) THEN
    IF EXISTS (
      SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public'
        AND t.relname = 'contact_candidate'
        AND c.conname = 'contact_candidate_suggested_contact_id_fkey'
    ) THEN
      ALTER TABLE contact_candidate
        DROP CONSTRAINT contact_candidate_suggested_contact_id_fkey;
    END IF;

    ALTER TABLE contact_candidate
      ADD CONSTRAINT contact_candidate_suggested_contact_id_fkey
      FOREIGN KEY (suggested_contact_id) REFERENCES person(id) ON DELETE SET NULL;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'email_contact_link'
      AND c.relkind IN ('r', 'p')
  ) AND EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'person'
      AND c.relkind IN ('r', 'p')
  ) THEN
    IF EXISTS (
      SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public'
        AND t.relname = 'email_contact_link'
        AND c.conname = 'email_contact_link_contact_id_fkey'
    ) THEN
      ALTER TABLE email_contact_link
        DROP CONSTRAINT email_contact_link_contact_id_fkey;
    END IF;

    ALTER TABLE email_contact_link
      ADD CONSTRAINT email_contact_link_contact_id_fkey
      FOREIGN KEY (contact_id) REFERENCES person(id) ON DELETE CASCADE;
  END IF;
END $$;
`
