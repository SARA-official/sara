-- Enable Row Level Security
ALTER TABLE tenant ENABLE ROW LEVEL SECURITY;
ALTER TABLE person ENABLE ROW LEVEL SECURITY;
ALTER TABLE company ENABLE ROW LEVEL SECURITY;
ALTER TABLE project ENABLE ROW LEVEL SECURITY;

-- Tenant isolation policies (simplified - in production use app-specific tenant_id)
CREATE POLICY tenant_isolation ON person
  USING (tenant_id IN (SELECT id FROM tenant WHERE status = 'active'));

CREATE POLICY tenant_isolation ON company
  USING (tenant_id IN (SELECT id FROM tenant WHERE status = 'active'));

CREATE POLICY tenant_isolation ON project
  USING (tenant_id IN (SELECT id FROM tenant WHERE status = 'active'));

-- Allow all for now (tighten in production)
ALTER TABLE tenant FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_all ON tenant FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY person_all ON person FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY company_all ON company FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY project_all ON project FOR ALL USING (true) WITH CHECK (true);
