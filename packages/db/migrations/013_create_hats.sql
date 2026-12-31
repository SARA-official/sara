-- Hats (Roles/Contexts) table
CREATE TABLE IF NOT EXISTS hats (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  icon TEXT NOT NULL DEFAULT 'Briefcase',
  color TEXT NOT NULL DEFAULT 'blue',
  sort_order INTEGER NOT NULL DEFAULT 0,
  prompt_fragment TEXT,
  is_default BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_hats_tenant_id ON hats(tenant_id);
CREATE INDEX idx_hats_sort_order ON hats(tenant_id, sort_order);
CREATE INDEX idx_hats_is_default ON hats(tenant_id, is_default);

-- Person-Hats junction table (many-to-many)
CREATE TABLE IF NOT EXISTS person_hats (
  person_id UUID NOT NULL REFERENCES person(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  role_in_context TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (person_id, hat_id)
);

CREATE INDEX idx_person_hats_person_id ON person_hats(person_id);
CREATE INDEX idx_person_hats_hat_id ON person_hats(hat_id);

-- Company-Hats junction table (many-to-many)
CREATE TABLE IF NOT EXISTS company_hats (
  company_id UUID NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, hat_id)
);

CREATE INDEX idx_company_hats_company_id ON company_hats(company_id);
CREATE INDEX idx_company_hats_hat_id ON company_hats(hat_id);

-- Add hat_id to project table (if not exists)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'project' AND column_name = 'hat_id'
  ) THEN
    ALTER TABLE project ADD COLUMN hat_id UUID REFERENCES hats(id) ON DELETE SET NULL;
    CREATE INDEX idx_project_hat_id ON project(hat_id);
  END IF;
END
$$;

-- Add hat_id to task table (if not exists)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'task' AND column_name = 'hat_id'
  ) THEN
    ALTER TABLE task ADD COLUMN hat_id UUID REFERENCES hats(id) ON DELETE SET NULL;
    CREATE INDEX idx_task_hat_id ON task(hat_id);
  END IF;
END
$$;

-- Trigger to update updated_at timestamp
CREATE TRIGGER update_hats_updated_at BEFORE UPDATE ON hats
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
