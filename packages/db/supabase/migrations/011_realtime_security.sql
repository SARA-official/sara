-- Configure Realtime Security Policies
-- This ensures that only authorized users can receive Realtime updates

-- Enable RLS on all core tables (should already be enabled, but ensuring)
ALTER TABLE tenant ENABLE ROW LEVEL SECURITY;
ALTER TABLE person ENABLE ROW LEVEL SECURITY;
ALTER TABLE company ENABLE ROW LEVEL SECURITY;
ALTER TABLE project ENABLE ROW LEVEL SECURITY;
ALTER TABLE interaction ENABLE ROW LEVEL SECURITY;
ALTER TABLE event ENABLE ROW LEVEL SECURITY;
ALTER TABLE interaction_participant ENABLE ROW LEVEL SECURITY;

-- Create function to check tenant access
CREATE OR REPLACE FUNCTION check_tenant_access(user_id uuid, table_tenant_id uuid)
RETURNS boolean AS $$
BEGIN
  RETURN user_id IS NOT NULL
    AND table_tenant_id IS NOT NULL
    AND user_id = table_tenant_id;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER;

-- Grant access to Supabase Realtime service
-- Use correct Supabase role names: anon, authenticated, service_role
GRANT SELECT ON tenant TO anon, authenticated, service_role;
GRANT SELECT ON person TO anon, authenticated, service_role;
GRANT SELECT ON company TO anon, authenticated, service_role;
GRANT SELECT ON project TO anon, authenticated, service_role;
GRANT SELECT ON interaction TO anon, authenticated, service_role;
GRANT SELECT ON event TO anon, authenticated, service_role;
GRANT SELECT ON interaction_participant TO anon, authenticated, service_role;

-- Ensure the publication works with RLS
ALTER PUBLICATION supabase_realtime SET (publish = 'insert, update, delete');

COMMENT ON FUNCTION check_tenant_access IS 'Security function to verify tenant access for Realtime subscriptions';
