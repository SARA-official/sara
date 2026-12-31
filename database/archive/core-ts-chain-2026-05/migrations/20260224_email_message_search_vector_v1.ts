/**
 * Migration: Email message lexical search vector
 *
 * Adds deterministic lexical indexing for inbox triage and feed transparency.
 * The search vector is built from sender + subject + snippet + body text.
 */

export const up = `
CREATE EXTENSION IF NOT EXISTS unaccent;

ALTER TABLE email_message
  ADD COLUMN IF NOT EXISTS search_vector tsvector NOT NULL DEFAULT ''::tsvector;

CREATE OR REPLACE FUNCTION email_message_set_search_vector()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.search_vector :=
      setweight(to_tsvector('simple', unaccent(COALESCE(NEW.subject, ''))), 'A')
    || setweight(to_tsvector('simple', unaccent(COALESCE(NEW.snippet, ''))), 'B')
    || setweight(to_tsvector('simple', unaccent(COALESCE(NEW.body_text, ''))), 'C')
    || setweight(to_tsvector('simple', unaccent(COALESCE(NEW.from_addr::text, ''))), 'A');
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS email_message_search_vector_trg ON email_message;
CREATE TRIGGER email_message_search_vector_trg
BEFORE INSERT OR UPDATE OF subject, snippet, body_text, from_addr
ON email_message
FOR EACH ROW
EXECUTE FUNCTION email_message_set_search_vector();

UPDATE email_message
SET search_vector =
      setweight(to_tsvector('simple', unaccent(COALESCE(subject, ''))), 'A')
    || setweight(to_tsvector('simple', unaccent(COALESCE(snippet, ''))), 'B')
    || setweight(to_tsvector('simple', unaccent(COALESCE(body_text, ''))), 'C')
    || setweight(to_tsvector('simple', unaccent(COALESCE(from_addr::text, ''))), 'A')
WHERE TRUE;

CREATE INDEX IF NOT EXISTS idx_email_message_search_vector
  ON email_message USING GIN (search_vector);
`

export const down = `
DROP INDEX IF EXISTS idx_email_message_search_vector;
DROP TRIGGER IF EXISTS email_message_search_vector_trg ON email_message;
DROP FUNCTION IF EXISTS email_message_set_search_vector();
ALTER TABLE email_message
  DROP COLUMN IF EXISTS search_vector;
`
