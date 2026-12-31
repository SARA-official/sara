-- 10.79: the original backfill saw zero Boards under FORCE RLS. These transaction-
-- scoped migration-role policies let the existing reconciler enroll existing records.
-- Runtime policies, invoker functions and future-record hooks retain their authority.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

-- Discovery crosses tenants; every write below is restricted to the loop's tenant.
CREATE POLICY board_entity_scope_backfill_discover ON public.task_board
  FOR SELECT TO sara_migration_admin USING (true);
CREATE POLICY board_entity_scope_backfill_discover ON public.entity_type_definition
  FOR SELECT TO sara_migration_admin USING (true);
CREATE POLICY board_entity_scope_backfill_records ON public.custom_entity_record
  FOR SELECT TO sara_migration_admin
  USING (tenant_id = public.app_current_tenant_id());
CREATE POLICY board_entity_scope_backfill_write ON public.board_scope
  FOR ALL TO sara_migration_admin
  USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());
CREATE POLICY board_entity_scope_backfill_write ON public.board_membership
  FOR ALL TO sara_migration_admin
  USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());
CREATE POLICY board_entity_scope_backfill_write ON public.board_membership_origin
  FOR ALL TO sara_migration_admin
  USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());
-- object_ref already grants the migration role SELECT only for app_current_tenant_id().

DO $backfill$
DECLARE
  target_rec record;
  previous_tenant text := current_setting('app.tenant_id', true);
  managed_scope uuid;
BEGIN
  FOR target_rec IN
    SELECT tb.tenant_id, tb.id AS board_id
    FROM public.task_board tb
    JOIN public.entity_type_definition et
      ON et.tenant_id = tb.tenant_id AND et.id = tb.primary_entity_type_id
    WHERE et.entity_kind = 'custom' AND et.backing_type = 'generic_record'
      AND et.status = 'active' AND et.archived_at IS NULL AND tb.archived_at IS NULL
    ORDER BY tb.tenant_id, tb.primary_entity_type_id, tb.id
  LOOP
    PERFORM set_config('app.tenant_id', target_rec.tenant_id::text, true);
    PERFORM public.board_entity_scope_maintain_v1(target_rec.tenant_id, target_rec.board_id);
    SELECT bs.id INTO STRICT managed_scope FROM public.board_scope bs
      WHERE bs.tenant_id = target_rec.tenant_id AND bs.board_id = target_rec.board_id
        AND bs.scope_type = 'entity_type';
    -- The existing origin resolver preserves explicit include/exclude precedence.
    -- Assert origin coverage, rather than overriding a user's explicit exclusion.
    IF EXISTS (
      SELECT 1 FROM public.custom_entity_record rec
      JOIN public.object_ref ref ON ref.tenant_id = rec.tenant_id AND ref.object_id = rec.id
        AND ref.object_type = 'custom_entity_record' AND ref.deleted_at IS NULL
        AND ref.entity_type_definition_id = rec.entity_type_id
      JOIN public.board_scope bs ON bs.tenant_id = rec.tenant_id
        AND bs.entity_type_id = rec.entity_type_id AND bs.id = managed_scope
      WHERE rec.tenant_id = target_rec.tenant_id AND rec.archived_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM public.board_membership bm
          JOIN public.board_membership_origin origin
            ON origin.tenant_id = bm.tenant_id AND origin.membership_id = bm.id
            AND origin.board_id = bm.board_id AND origin.origin_kind = 'scope'
            AND origin.board_scope_id = managed_scope
          WHERE bm.tenant_id = rec.tenant_id AND bm.board_id = target_rec.board_id
            AND bm.object_ref_id = ref.id
        )
    ) THEN
      RAISE EXCEPTION 'Entity scope backfill left an eligible record without its canonical scope origin';
    END IF;
  END LOOP;
  PERFORM set_config('app.tenant_id', coalesce(previous_tenant, ''), true);
END;
$backfill$;

DROP POLICY board_entity_scope_backfill_write ON public.board_membership_origin;
DROP POLICY board_entity_scope_backfill_write ON public.board_membership;
DROP POLICY board_entity_scope_backfill_write ON public.board_scope;
DROP POLICY board_entity_scope_backfill_records ON public.custom_entity_record;
DROP POLICY board_entity_scope_backfill_discover ON public.entity_type_definition;
DROP POLICY board_entity_scope_backfill_discover ON public.task_board;
