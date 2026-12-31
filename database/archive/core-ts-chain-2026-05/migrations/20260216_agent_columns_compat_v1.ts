/**
 * Migration: Agent columns compatibility v1
 * Ensures runtime-required legacy columns exist on agent table.
 */

export const up = `
ALTER TABLE agent
  ADD COLUMN IF NOT EXISTS default_role_id UUID,
  ADD COLUMN IF NOT EXISTS policy_id UUID,
  ADD COLUMN IF NOT EXISTS llm_profile_id UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'agent_policy_id_fkey'
  ) THEN
    ALTER TABLE agent
      ADD CONSTRAINT agent_policy_id_fkey
      FOREIGN KEY (policy_id) REFERENCES ai_policy(id)
      ON DELETE SET NULL;
  END IF;
END;
$$;
`

export const down = `
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'agent_policy_id_fkey'
  ) THEN
    ALTER TABLE agent DROP CONSTRAINT agent_policy_id_fkey;
  END IF;
END;
$$;

ALTER TABLE agent
  DROP COLUMN IF EXISTS llm_profile_id,
  DROP COLUMN IF EXISTS policy_id,
  DROP COLUMN IF EXISTS default_role_id;
`
