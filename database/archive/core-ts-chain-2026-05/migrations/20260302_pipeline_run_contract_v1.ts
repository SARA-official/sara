/**
 * Migration: pipeline_run contract alignment (v1)
 *
 * Aligns existing environments with heartbeat contract expectations:
 * - one logical row per (tenant_id, idempotency_key)
 * - optional history/tool_schema_hash columns
 */

export const up = `
ALTER TABLE pipeline_run
  ADD COLUMN IF NOT EXISTS tool_schema_hash TEXT,
  ADD COLUMN IF NOT EXISTS history JSONB;

-- Deduplicate legacy rows before enforcing uniqueness.
WITH ranked AS (
  SELECT
    ctid,
    row_number() OVER (
      PARTITION BY tenant_id, idempotency_key
      ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST
    ) AS rn
  FROM pipeline_run
)
DELETE FROM pipeline_run p
USING ranked r
WHERE p.ctid = r.ctid
  AND r.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS uq_pipeline_run_tenant_key
  ON pipeline_run (tenant_id, idempotency_key);
`

export const down = `
DROP INDEX IF EXISTS uq_pipeline_run_tenant_key;

ALTER TABLE pipeline_run
  DROP COLUMN IF EXISTS history,
  DROP COLUMN IF EXISTS tool_schema_hash;
`
