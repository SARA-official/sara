/**
 * Initiative V2 foundation schema.
 *
 * Adds V2 initiative columns and structured initiative domain tables
 * (tags, themes, metrics, goals, deliverables, stakeholders, dependencies).
 */

export const up = `
ALTER TABLE initiative
  ADD COLUMN IF NOT EXISTS code TEXT,
  ADD COLUMN IF NOT EXISTS owner_person_id UUID NULL REFERENCES person(id),
  ADD COLUMN IF NOT EXISTS lead_agent_id UUID NULL REFERENCES agent(id),
  ADD COLUMN IF NOT EXISTS strategic_theme_id UUID NULL,
  ADD COLUMN IF NOT EXISTS target_date DATE NULL,
  ADD COLUMN IF NOT EXISTS estimated_weeks INTEGER NULL,
  ADD COLUMN IF NOT EXISTS notes TEXT NULL,
  ADD COLUMN IF NOT EXISTS budget_planned NUMERIC(14,2) NULL,
  ADD COLUMN IF NOT EXISTS resource_alloc_pct NUMERIC(5,2) NULL,
  ADD COLUMN IF NOT EXISTS kpi_snapshot_json JSONB NULL;

UPDATE initiative
SET target_date = end_date
WHERE target_date IS NULL
  AND end_date IS NOT NULL;

CREATE TABLE IF NOT EXISTS strategy_theme (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_strategy_theme_tenant_name'
  ) THEN
    ALTER TABLE strategy_theme
      ADD CONSTRAINT uq_strategy_theme_tenant_name UNIQUE (tenant_id, name);
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'initiative_strategic_theme_fkey'
  ) THEN
    ALTER TABLE initiative
      ADD CONSTRAINT initiative_strategic_theme_fkey
      FOREIGN KEY (strategic_theme_id) REFERENCES strategy_theme(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS tag (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_tag_tenant_name_lower
  ON tag (tenant_id, lower(name));

CREATE TABLE IF NOT EXISTS initiative_tag (
  initiative_id UUID NOT NULL REFERENCES initiative(id) ON DELETE CASCADE,
  tag_id UUID NOT NULL REFERENCES tag(id) ON DELETE CASCADE,
  PRIMARY KEY (initiative_id, tag_id)
);

CREATE INDEX IF NOT EXISTS idx_initiative_tag_tag
  ON initiative_tag (tag_id);
CREATE INDEX IF NOT EXISTS idx_initiative_tag_initiative
  ON initiative_tag (initiative_id);

CREATE TABLE IF NOT EXISTS metric_registry (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  label TEXT NOT NULL,
  unit TEXT NULL,
  value_type TEXT NOT NULL,
  source TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_metric_registry_tenant_key'
  ) THEN
    ALTER TABLE metric_registry
      ADD CONSTRAINT uq_metric_registry_tenant_key UNIQUE (tenant_id, key);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS initiative_goal (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  initiative_id UUID NOT NULL REFERENCES initiative(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  priority INTEGER NULL,
  start_date DATE NULL,
  end_date DATE NULL,
  metric_id UUID NOT NULL REFERENCES metric_registry(id) ON DELETE RESTRICT,
  target_value NUMERIC(14,4) NOT NULL,
  notes TEXT NULL,
  archived_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT initiative_goal_status_check CHECK (status IN ('active','paused','completed','archived')),
  CONSTRAINT initiative_goal_target_value_check CHECK (target_value >= 0)
);

CREATE INDEX IF NOT EXISTS idx_goal_initiative
  ON initiative_goal (initiative_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_goal_metric
  ON initiative_goal (tenant_id, metric_id);
CREATE INDEX IF NOT EXISTS idx_goal_status
  ON initiative_goal (tenant_id, status);

CREATE TABLE IF NOT EXISTS initiative_goal_current (
  goal_id UUID PRIMARY KEY REFERENCES initiative_goal(id) ON DELETE CASCADE,
  current_value NUMERIC(14,4) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by UUID NULL
);

CREATE TABLE IF NOT EXISTS initiative_deliverable (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  initiative_id UUID NOT NULL REFERENCES initiative(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NULL,
  status TEXT NOT NULL DEFAULT 'planned',
  due_date DATE NULL,
  owner_person_id UUID NULL REFERENCES person(id) ON DELETE SET NULL,
  owner_agent_id UUID NULL REFERENCES agent(id) ON DELETE SET NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT initiative_deliverable_status_check CHECK (status IN ('planned','in_progress','done','blocked'))
);

CREATE INDEX IF NOT EXISTS idx_deliverable_initiative
  ON initiative_deliverable (initiative_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_deliverable_status
  ON initiative_deliverable (tenant_id, status);

CREATE TABLE IF NOT EXISTS initiative_stakeholder (
  initiative_id UUID NOT NULL REFERENCES initiative(id) ON DELETE CASCADE,
  person_id UUID NULL REFERENCES person(id) ON DELETE CASCADE,
  agent_id UUID NULL REFERENCES agent(id) ON DELETE CASCADE,
  role TEXT NULL,
  influence INTEGER NULL,
  note TEXT NULL,
  CONSTRAINT initiative_stakeholder_xor_check CHECK (
    (person_id IS NOT NULL AND agent_id IS NULL)
    OR (person_id IS NULL AND agent_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_initiative_stakeholder_person
  ON initiative_stakeholder (initiative_id, person_id)
  WHERE person_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_initiative_stakeholder_agent
  ON initiative_stakeholder (initiative_id, agent_id)
  WHERE agent_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_stakeholder_person
  ON initiative_stakeholder (person_id);
CREATE INDEX IF NOT EXISTS idx_stakeholder_agent
  ON initiative_stakeholder (agent_id);

CREATE TABLE IF NOT EXISTS initiative_dependency (
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  initiative_id UUID NOT NULL REFERENCES initiative(id) ON DELETE CASCADE,
  depends_on_initiative_id UUID NOT NULL REFERENCES initiative(id) ON DELETE RESTRICT,
  dependency_type TEXT NOT NULL DEFAULT 'blocks',
  note TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (initiative_id, depends_on_initiative_id),
  CONSTRAINT initiative_dependency_not_self CHECK (initiative_id <> depends_on_initiative_id),
  CONSTRAINT initiative_dependency_type_check CHECK (dependency_type IN ('blocks','related','requires'))
);

CREATE INDEX IF NOT EXISTS idx_dependency_depends_on
  ON initiative_dependency (depends_on_initiative_id);

CREATE INDEX IF NOT EXISTS idx_initiative_status_tenant
  ON initiative (tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_initiative_owner
  ON initiative (tenant_id, owner_person_id);
CREATE INDEX IF NOT EXISTS idx_initiative_lead_agent
  ON initiative (tenant_id, lead_agent_id);
CREATE INDEX IF NOT EXISTS idx_initiative_updated
  ON initiative (tenant_id, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_initiative_tenant_hat_code
  ON initiative (tenant_id, hat_id, code)
  WHERE code IS NOT NULL;
`

export const down = `
DROP INDEX IF EXISTS uq_initiative_tenant_hat_code;
DROP INDEX IF EXISTS idx_initiative_updated;
DROP INDEX IF EXISTS idx_initiative_lead_agent;
DROP INDEX IF EXISTS idx_initiative_owner;
DROP INDEX IF EXISTS idx_initiative_status_tenant;
DROP INDEX IF EXISTS idx_dependency_depends_on;
DROP TABLE IF EXISTS initiative_dependency;
DROP INDEX IF EXISTS idx_stakeholder_agent;
DROP INDEX IF EXISTS idx_stakeholder_person;
DROP INDEX IF EXISTS uq_initiative_stakeholder_agent;
DROP INDEX IF EXISTS uq_initiative_stakeholder_person;
DROP TABLE IF EXISTS initiative_stakeholder;
DROP INDEX IF EXISTS idx_deliverable_status;
DROP INDEX IF EXISTS idx_deliverable_initiative;
DROP TABLE IF EXISTS initiative_deliverable;
DROP TABLE IF EXISTS initiative_goal_current;
DROP INDEX IF EXISTS idx_goal_status;
DROP INDEX IF EXISTS idx_goal_metric;
DROP INDEX IF EXISTS idx_goal_initiative;
DROP TABLE IF EXISTS initiative_goal;
ALTER TABLE metric_registry DROP CONSTRAINT IF EXISTS uq_metric_registry_tenant_key;
DROP TABLE IF EXISTS metric_registry;
DROP INDEX IF EXISTS idx_initiative_tag_initiative;
DROP INDEX IF EXISTS idx_initiative_tag_tag;
DROP TABLE IF EXISTS initiative_tag;
DROP INDEX IF EXISTS uq_tag_tenant_name_lower;
DROP TABLE IF EXISTS tag;
ALTER TABLE initiative DROP CONSTRAINT IF EXISTS initiative_strategic_theme_fkey;
ALTER TABLE strategy_theme DROP CONSTRAINT IF EXISTS uq_strategy_theme_tenant_name;
DROP TABLE IF EXISTS strategy_theme;
ALTER TABLE initiative
  DROP COLUMN IF EXISTS kpi_snapshot_json,
  DROP COLUMN IF EXISTS resource_alloc_pct,
  DROP COLUMN IF EXISTS budget_planned,
  DROP COLUMN IF EXISTS notes,
  DROP COLUMN IF EXISTS estimated_weeks,
  DROP COLUMN IF EXISTS target_date,
  DROP COLUMN IF EXISTS strategic_theme_id,
  DROP COLUMN IF EXISTS lead_agent_id,
  DROP COLUMN IF EXISTS owner_person_id,
  DROP COLUMN IF EXISTS code;
`
