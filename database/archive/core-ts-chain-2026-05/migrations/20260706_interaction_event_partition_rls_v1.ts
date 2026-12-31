/**
 * Migration: Interaction Event Partition RLS
 *
 * Keeps future interaction_event partitions aligned with the parent table's
 * tenant-isolation posture.
 */

export const up = `
DO $interaction_event_partitions$
DECLARE
  target_table REGCLASS;
BEGIN
  FOR target_table IN
    SELECT c.oid::REGCLASS
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'r'
      AND c.relname LIKE 'interaction_event_y%'
    ORDER BY c.oid::REGCLASS::TEXT
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target_table);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', target_table);
    EXECUTE format('DROP POLICY IF EXISTS sara_app_tenant_isolation ON %s', target_table);
    EXECUTE format(
      'CREATE POLICY sara_app_tenant_isolation ON %s FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id)) WITH CHECK (public.app_can_access_tenant(tenant_id))',
      target_table
    );
  END LOOP;
END
$interaction_event_partitions$;
`

export const down = `
DO $interaction_event_partitions$
DECLARE
  target_table REGCLASS;
BEGIN
  FOR target_table IN
    SELECT c.oid::REGCLASS
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'r'
      AND c.relname LIKE 'interaction_event_y%'
    ORDER BY c.oid::REGCLASS::TEXT
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS sara_app_tenant_isolation ON %s', target_table);
  END LOOP;
END
$interaction_event_partitions$;
`
