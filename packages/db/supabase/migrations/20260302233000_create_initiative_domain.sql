-- Initiative domain canonicalization:
-- - adds initiative table
-- - adds task.initiative_id relation
-- - backfills initiative/task links from legacy project

BEGIN;

CREATE TABLE IF NOT EXISTS initiative (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  definition TEXT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  type TEXT NOT NULL DEFAULT 'standard',
  start_date DATE NULL,
  end_date DATE NULL,
  budget_external NUMERIC(14,2) NULL,
  budget_internal NUMERIC(14,2) NULL,
  budget_tokens NUMERIC(14,2) NULL,
  kpi_json JSONB NULL,
  risk_level TEXT NULL,
  priority INTEGER NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  archived_at TIMESTAMPTZ NULL
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'initiative_status_check'
  ) THEN
    ALTER TABLE initiative
      ADD CONSTRAINT initiative_status_check
      CHECK (status IN ('active','paused','completed','archived'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'initiative_type_check'
  ) THEN
    ALTER TABLE initiative
      ADD CONSTRAINT initiative_type_check
      CHECK (type IN ('standard','ongoing','campaign','transformation','experiment'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_initiative_id_tenant
  ON initiative (id, tenant_id);
CREATE INDEX IF NOT EXISTS idx_initiative_tenant_hat
  ON initiative (tenant_id, hat_id);
CREATE INDEX IF NOT EXISTS idx_initiative_status
  ON initiative (status);
CREATE INDEX IF NOT EXISTS idx_initiative_archived
  ON initiative (archived_at);
CREATE INDEX IF NOT EXISTS idx_initiative_tenant_hat_updated_at
  ON initiative (tenant_id, hat_id, updated_at DESC);

DO $$
BEGIN
  IF to_regclass('public.task') IS NOT NULL THEN
    ALTER TABLE task ADD COLUMN IF NOT EXISTS initiative_id UUID NULL;
    CREATE INDEX IF NOT EXISTS idx_task_initiative
      ON task(initiative_id)
      WHERE initiative_id IS NOT NULL;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint
      WHERE conname = 'fk_task_initiative_tenant'
        AND conrelid = 'task'::regclass
    ) THEN
      ALTER TABLE task
        ADD CONSTRAINT fk_task_initiative_tenant
        FOREIGN KEY (initiative_id, tenant_id)
        REFERENCES initiative(id, tenant_id)
        NOT VALID;
    END IF;
  END IF;
END $$;

INSERT INTO initiative (
  id,
  tenant_id,
  hat_id,
  name,
  definition,
  status,
  type,
  start_date,
  end_date,
  budget_external,
  budget_internal,
  budget_tokens,
  kpi_json,
  risk_level,
  priority,
  created_at,
  updated_at,
  archived_at
)
SELECT
  p.id,
  p.tenant_id,
  p.hat_id,
  p.name,
  COALESCE(NULLIF(p.description, ''), NULLIF(p.goal, '')),
  CASE
    WHEN p.status IN ('paused', 'on_hold') THEN 'paused'
    WHEN p.status = 'completed' THEN 'completed'
    WHEN p.status IN ('cancelled', 'archived') THEN 'archived'
    ELSE 'active'
  END,
  'standard',
  NULL,
  NULL,
  NULL,
  NULL,
  NULL,
  NULL,
  CASE
    WHEN jsonb_typeof(p.metadata) = 'object' THEN p.metadata->>'risk_level'
    ELSE NULL
  END,
  CASE p.priority
    WHEN 'low' THEN 25
    WHEN 'medium' THEN 50
    WHEN 'high' THEN 75
    WHEN 'critical' THEN 100
    ELSE NULL
  END,
  p.created_at,
  p.updated_at,
  CASE
    WHEN p.status IN ('cancelled', 'archived') THEN COALESCE(p.updated_at, NOW())
    ELSE NULL
  END
FROM project p
WHERE NOT EXISTS (
  SELECT 1
  FROM initiative i
  WHERE i.id = p.id
);

DO $$
BEGIN
  IF to_regclass('public.task') IS NOT NULL THEN
    UPDATE task t
    SET initiative_id = t.project_id
    WHERE t.project_id IS NOT NULL
      AND t.initiative_id IS NULL
      AND EXISTS (
        SELECT 1
        FROM initiative i
        WHERE i.id = t.project_id
          AND i.tenant_id = t.tenant_id
      );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION enforce_task_initiative_hat_consistency()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  initiative_hat_id UUID;
BEGIN
  IF NEW.initiative_id IS NOT NULL THEN
    SELECT i.hat_id
      INTO initiative_hat_id
    FROM initiative i
    WHERE i.id = NEW.initiative_id
      AND i.tenant_id = NEW.tenant_id;

    IF initiative_hat_id IS NULL THEN
      RAISE EXCEPTION 'Initiative % has no hat_id for tenant %', NEW.initiative_id, NEW.tenant_id;
    END IF;

    NEW.hat_id := initiative_hat_id;
  END IF;

  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF to_regclass('public.task') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_task_initiative_hat_consistency ON task;
    CREATE TRIGGER trg_task_initiative_hat_consistency
    BEFORE INSERT OR UPDATE OF initiative_id, hat_id ON task
    FOR EACH ROW
    EXECUTE FUNCTION enforce_task_initiative_hat_consistency();
  END IF;
END $$;

CREATE OR REPLACE FUNCTION sync_task_hat_ids_from_initiative()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.hat_id IS DISTINCT FROM OLD.hat_id THEN
    UPDATE task
    SET hat_id = NEW.hat_id,
        updated_at = NOW()
    WHERE initiative_id = NEW.id
      AND tenant_id = NEW.tenant_id
      AND hat_id IS DISTINCT FROM NEW.hat_id;
  END IF;

  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF to_regclass('public.task') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_sync_task_hats_from_initiative ON initiative;
    CREATE TRIGGER trg_sync_task_hats_from_initiative
    AFTER UPDATE OF hat_id ON initiative
    FOR EACH ROW
    EXECUTE FUNCTION sync_task_hat_ids_from_initiative();
  END IF;
END $$;

ALTER TABLE initiative ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  has_auth_jwt BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'auth'
      AND p.proname = 'jwt'
  ) INTO has_auth_jwt;

  IF has_auth_jwt THEN
    DROP POLICY IF EXISTS initiative_tenant_rls ON initiative;
    CREATE POLICY initiative_tenant_rls ON initiative
    FOR ALL
    USING (
      tenant_id::text = COALESCE(
        auth.jwt()->'app_metadata'->>'tenant_id',
        auth.jwt()->'user_metadata'->>'tenant_id'
      )
    )
    WITH CHECK (
      tenant_id::text = COALESCE(
        auth.jwt()->'app_metadata'->>'tenant_id',
        auth.jwt()->'user_metadata'->>'tenant_id'
      )
    );
  END IF;
END
$$;

COMMIT;
