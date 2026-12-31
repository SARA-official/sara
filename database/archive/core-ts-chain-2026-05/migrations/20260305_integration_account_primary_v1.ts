/**
 * Migration: integration_account primary account support
 */

export const up = `
ALTER TABLE integration_account
  ADD COLUMN IF NOT EXISTS is_primary BOOLEAN NOT NULL DEFAULT FALSE;

CREATE UNIQUE INDEX IF NOT EXISTS uq_integration_account_primary_provider
  ON integration_account (tenant_id, user_id, provider)
  WHERE is_primary = TRUE AND status = 'active';

WITH ranked AS (
  SELECT
    id,
    tenant_id,
    user_id,
    provider,
    ROW_NUMBER() OVER (
      PARTITION BY tenant_id, user_id, provider
      ORDER BY created_at ASC, id ASC
    ) AS rn
  FROM integration_account
  WHERE status = 'active'
),
missing AS (
  SELECT r.tenant_id, r.user_id, r.provider
  FROM ranked r
  WHERE NOT EXISTS (
    SELECT 1
    FROM integration_account ia
    WHERE ia.tenant_id = r.tenant_id
      AND ia.user_id = r.user_id
      AND ia.provider = r.provider
      AND ia.status = 'active'
      AND ia.is_primary = TRUE
  )
  GROUP BY r.tenant_id, r.user_id, r.provider
)
UPDATE integration_account ia
SET
  is_primary = TRUE,
  updated_at = NOW()
FROM ranked r
JOIN missing m
  ON m.tenant_id = r.tenant_id
 AND m.user_id = r.user_id
 AND m.provider = r.provider
WHERE ia.id = r.id
  AND r.rn = 1;
`

export const down = `
DROP INDEX IF EXISTS uq_integration_account_primary_provider;

ALTER TABLE integration_account
  DROP COLUMN IF EXISTS is_primary;
`
