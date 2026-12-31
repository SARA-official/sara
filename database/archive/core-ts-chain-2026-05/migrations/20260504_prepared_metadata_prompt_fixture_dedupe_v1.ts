/**
 * Dedupe prepared metadata prompt test cases.
 *
 * Keeps one fixture per tenant/runtime/recipe key, moves existing eval runs to
 * the kept fixture, deletes duplicates, and prevents new duplicates.
 */

export const up = `
WITH ranked AS (
  SELECT
    id,
    tenant_id,
    runtime_key,
    recipe_key,
    ROW_NUMBER() OVER (
      PARTITION BY tenant_id, runtime_key, recipe_key
      ORDER BY updated_at DESC, created_at DESC, id DESC
    ) AS rn,
    FIRST_VALUE(id) OVER (
      PARTITION BY tenant_id, runtime_key, recipe_key
      ORDER BY updated_at DESC, created_at DESC, id DESC
    ) AS keep_id
  FROM prepared_metadata_prompt_fixture
),
dupes AS (
  SELECT id, keep_id
  FROM ranked
  WHERE rn > 1
)
UPDATE prepared_metadata_prompt_eval_run run
SET fixture_id = dupes.keep_id
FROM dupes
WHERE run.fixture_id = dupes.id;

WITH ranked AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY tenant_id, runtime_key, recipe_key
      ORDER BY updated_at DESC, created_at DESC, id DESC
    ) AS rn
  FROM prepared_metadata_prompt_fixture
)
DELETE FROM prepared_metadata_prompt_fixture fixture
USING ranked
WHERE fixture.id = ranked.id
  AND ranked.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_prepared_metadata_prompt_fixture_unique_recipe
  ON prepared_metadata_prompt_fixture (tenant_id, runtime_key, recipe_key);
`

export const down = `
DROP INDEX IF EXISTS idx_prepared_metadata_prompt_fixture_unique_recipe;
`
