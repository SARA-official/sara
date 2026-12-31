/**
 * Migration: Create Hats/Context Management Tables
 *
 * This migration creates the database schema for the Hats/Context system,
 * which allows users to segment their professional life into different roles/identities.
 *
 * Created: 2026-02-01
 */

export const up = `
-- ============================================================
-- Hats Table (Core)
-- ============================================================

CREATE TABLE IF NOT EXISTS hats (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT,
    icon TEXT DEFAULT 'Briefcase',
    color TEXT DEFAULT 'blue',
    sort_order INTEGER DEFAULT 0,
    prompt_fragment TEXT,
    is_default BOOLEAN DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexes for hats
CREATE INDEX IF NOT EXISTS idx_hats_tenant_id ON hats(tenant_id);
CREATE INDEX IF NOT EXISTS idx_hats_sort_order ON hats(tenant_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_hats_is_default ON hats(tenant_id, is_default) WHERE is_default = true;

-- ============================================================
-- Junction Tables (Many-to-Many)
-- ============================================================

-- Person-to-Hat associations
CREATE TABLE IF NOT EXISTS contact_hats (
    contact_id UUID NOT NULL REFERENCES person(id) ON DELETE CASCADE,
    hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
    role_in_context TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (contact_id, hat_id)
);

CREATE INDEX IF NOT EXISTS idx_contact_hats_contact_id ON contact_hats(contact_id);
CREATE INDEX IF NOT EXISTS idx_contact_hats_hat_id ON contact_hats(hat_id);

-- Company-to-Hat associations
CREATE TABLE IF NOT EXISTS company_hats (
    company_id UUID NOT NULL REFERENCES company(id) ON DELETE CASCADE,
    hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (company_id, hat_id)
);

CREATE INDEX IF NOT EXISTS idx_company_hats_company_id ON company_hats(company_id);
CREATE INDEX IF NOT EXISTS idx_company_hats_hat_id ON company_hats(hat_id);

-- ============================================================
-- Add hat_id to Existing Tables (with error handling)
-- ============================================================

-- Projects can belong to a Hat
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'project' AND table_schema = 'public') THEN
    ALTER TABLE project ADD COLUMN IF NOT EXISTS hat_id UUID REFERENCES hats(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS idx_project_hat_id ON project(hat_id);
  ELSE
    RAISE NOTICE 'project table does not exist, skipping hat_id column';
  END IF;
END $$;

-- Tasks can have a Hat (or inherit from Project)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'task' AND table_schema = 'public') THEN
    ALTER TABLE task ADD COLUMN IF NOT EXISTS hat_id UUID REFERENCES hats(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS idx_task_hat_id ON task(hat_id);
  ELSE
    RAISE NOTICE 'task table does not exist, skipping hat_id column';
  END IF;
END $$;

-- ============================================================
-- Triggers for updated_at
-- ============================================================

CREATE OR REPLACE FUNCTION update_hats_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_update_hats_updated_at ON hats;
CREATE TRIGGER trigger_update_hats_updated_at
    BEFORE UPDATE ON hats
    FOR EACH ROW
    EXECUTE FUNCTION update_hats_updated_at();
`

export const down = `
-- Drop triggers
DROP TRIGGER IF EXISTS trigger_update_hats_updated_at ON hats;
DROP FUNCTION IF EXISTS update_hats_updated_at();

-- Drop indexes
DROP INDEX IF EXISTS idx_task_hat_id;
DROP INDEX IF EXISTS idx_project_hat_id;
DROP INDEX IF EXISTS idx_company_hats_hat_id;
DROP INDEX IF EXISTS idx_company_hats_company_id;
DROP INDEX IF EXISTS idx_contact_hats_hat_id;
DROP INDEX IF EXISTS idx_contact_hats_contact_id;
DROP INDEX IF EXISTS idx_hats_is_default;
DROP INDEX IF EXISTS idx_hats_sort_order;
DROP INDEX IF EXISTS idx_hats_tenant_id;

-- Remove hat_id from existing tables (with error handling)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'task' AND table_schema = 'public') THEN
    ALTER TABLE task DROP COLUMN IF EXISTS hat_id;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'project' AND table_schema = 'public') THEN
    ALTER TABLE project DROP COLUMN IF EXISTS hat_id;
  END IF;
END $$;

-- Drop junction tables
DROP TABLE IF EXISTS company_hats;
DROP TABLE IF EXISTS contact_hats;

-- Drop main table
DROP TABLE IF EXISTS hats;
`
