-- Register the additional read-only Task query fields for existing tenants.
-- Keep these descriptors aligned with BOARD_NATIVE_TASK_QUERY_FIELDS_V1.
SET LOCAL search_path = pg_catalog, public, pg_temp;

-- The registry owner has no tenant RLS policy. Follow the Contact seed: the locks
-- acquired here keep both tables private until FORCE is restored before commit.
ALTER TABLE public.entity_type_definition NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.entity_field_definition NO FORCE ROW LEVEL SECURITY;

INSERT INTO public.entity_field_definition (
  tenant_id, entity_type_id, board_id, key, name, description, field_type, scope,
  is_system, native_column, sort_order, introduced_in_schema_version
)
SELECT task_type.tenant_id, task_type.id, NULL, field.key, field.name,
       format('Adapter-projected native field public.task.%s.', field.key),
       field.field_type, 'object', TRUE, field.key, field.sort_order, 1
FROM public.entity_type_definition AS task_type
CROSS JOIN (VALUES
  ('assignee_id', 'Assignee', 'select', 6),
  ('status_group', 'Status group', 'select', 7),
  ('status_id', 'Board status', 'status', 8),
  ('area_id', 'Area', 'select', 9),
  ('milestone_id', 'Milestone', 'select', 10),
  ('category_id', 'Category', 'select', 11),
  ('board_id', 'Board', 'select', 12),
  ('tag_ids', 'Tags', 'multi_select', 13),
  ('start_date', 'Start date', 'datetime', 14),
  ('created_at', 'Created at', 'datetime', 15),
  ('updated_at', 'Updated at', 'datetime', 16),
  ('effort_minutes', 'Effort (minutes)', 'number', 17),
  ('with_agent', 'With a SARA employee', 'checkbox', 18),
  ('needs_me', 'Needs me', 'checkbox', 19),
  ('waits_on_my_decision', 'Waits on my decision', 'checkbox', 20),
  ('acceptance_without_evidence', 'Acceptance without evidence', 'checkbox', 21),
  ('not_moving', 'Not moving', 'checkbox', 22),
  ('overdue', 'Overdue', 'checkbox', 23),
  ('due_in_7_days', 'Due in the next 7 days', 'checkbox', 24),
  ('not_reviewed', 'Not reviewed', 'checkbox', 25)
) AS field(key, name, field_type, sort_order)
WHERE task_type.key = 'task'
  AND task_type.entity_kind = 'system'
  AND task_type.backing_type = 'native_table'
  AND task_type.backing_object_type = 'task'
  AND task_type.backing_table = 'task'
  AND task_type.status = 'active'
  AND task_type.archived_at IS NULL
ON CONFLICT DO NOTHING;

SET CONSTRAINTS ALL IMMEDIATE;
ALTER TABLE public.entity_field_definition FORCE ROW LEVEL SECURITY;
ALTER TABLE public.entity_type_definition FORCE ROW LEVEL SECURITY;
