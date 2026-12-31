/**
 * Migration: add contact title fields (title_before/title_after)
 * and expose them via compatibility view `contact`.
 */

export const up = `
ALTER TABLE person
  ADD COLUMN IF NOT EXISTS title_before TEXT,
  ADD COLUMN IF NOT EXISTS title_after TEXT;

DROP VIEW IF EXISTS contact;

CREATE VIEW contact AS
 SELECT
    id,
    tenant_id,
    title_before,
    first_name,
    last_name,
    title_after,
    gender,
    formality,
    nickname,
    avatar_url,
    contacts,
    notes,
    metadata,
    linkedin_url,
    preferred_language,
    tags,
    created_at,
    updated_at
  FROM person;
`

export const down = `
DROP VIEW IF EXISTS contact;

CREATE VIEW contact AS
 SELECT
    id,
    tenant_id,
    first_name,
    last_name,
    gender,
    formality,
    nickname,
    avatar_url,
    contacts,
    notes,
    metadata,
    linkedin_url,
    preferred_language,
    tags,
    created_at,
    updated_at
  FROM person;

ALTER TABLE person
  DROP COLUMN IF EXISTS title_after,
  DROP COLUMN IF EXISTS title_before;
`
