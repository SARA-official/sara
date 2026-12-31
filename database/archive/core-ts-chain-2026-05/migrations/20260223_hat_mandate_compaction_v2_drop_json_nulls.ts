/**
 * Migration: Hat Mandate Compaction v2 (drop json nulls)
 *
 * Updates the compaction function to remove JSON null tokens and re-compacts
 * all mandate.* hat_meta rows.
 */

export const up = `
CREATE OR REPLACE FUNCTION sara_jsonb_compact(input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  result jsonb;
  entry RECORD;
  compacted jsonb;
  raw_text text;
BEGIN
  IF input IS NULL THEN
    RETURN NULL;
  END IF;

  CASE jsonb_typeof(input)
    WHEN 'null' THEN
      RETURN NULL;

    WHEN 'object' THEN
      result := '{}'::jsonb;
      FOR entry IN SELECT key, value FROM jsonb_each(input)
      LOOP
        compacted := sara_jsonb_compact(entry.value);
        IF compacted IS NULL THEN
          CONTINUE;
        END IF;
        IF jsonb_typeof(compacted) = 'object' AND compacted = '{}'::jsonb THEN
          CONTINUE;
        END IF;
        IF jsonb_typeof(compacted) = 'array' AND jsonb_array_length(compacted) = 0 THEN
          CONTINUE;
        END IF;
        result := result || jsonb_build_object(entry.key, compacted);
      END LOOP;
      RETURN result;

    WHEN 'array' THEN
      result := '[]'::jsonb;
      FOR entry IN SELECT value FROM jsonb_array_elements(input)
      LOOP
        compacted := sara_jsonb_compact(entry.value);
        IF compacted IS NULL THEN
          CONTINUE;
        END IF;
        IF jsonb_typeof(compacted) = 'object' AND compacted = '{}'::jsonb THEN
          CONTINUE;
        END IF;
        IF jsonb_typeof(compacted) = 'array' AND jsonb_array_length(compacted) = 0 THEN
          CONTINUE;
        END IF;
        result := result || jsonb_build_array(compacted);
      END LOOP;
      RETURN result;

    WHEN 'string' THEN
      raw_text := btrim(input #>> '{}');
      IF raw_text = '' THEN
        RETURN NULL;
      END IF;
      RETURN to_jsonb(raw_text);

    ELSE
      RETURN input;
  END CASE;
END;
$$;

UPDATE hat_meta
SET value_json = COALESCE(sara_jsonb_compact(value_json), '{}'::jsonb)
WHERE key IN (
  'mandate.identity',
  'mandate.goals',
  'mandate.constraints',
  'mandate.operating_model',
  'mandate.sources'
);
`

export const down = `
-- Keep the function in place; no-op rollback for data compaction.
`
