-- Register Contact on the existing Board entity-type and object-ref bridge.
-- public.contact is the security-invoker view over public.person. The object
-- identity remains object_type = contact; the view supplies the native fields.
-- BRD3's applied seed migrations are immutable, so this is an additive delta.

DO $contact_precheck$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_class AS relation
    JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'public' AND relation.relname = 'contact'
      AND relation.relkind = 'v'
      AND 'security_invoker=true' = ANY (relation.reloptions)
  ) THEN
    RAISE EXCEPTION 'Contact Board registration requires public.contact security-invoker view'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT required.column_name
    FROM (VALUES
      ('tenant_id', 'uuid'::regtype), ('id', 'uuid'::regtype),
      ('title_before', 'text'::regtype), ('first_name', 'text'::regtype),
      ('last_name', 'text'::regtype), ('title_after', 'text'::regtype)
    ) AS required(column_name, column_type)
    LEFT JOIN pg_catalog.pg_attribute AS attribute
      ON attribute.attrelid = 'public.contact'::regclass
     AND attribute.attname = required.column_name
     AND attribute.attnum > 0
     AND NOT attribute.attisdropped
     AND attribute.atttypid = required.column_type
    WHERE attribute.attnum IS NULL
  ) THEN
    RAISE EXCEPTION 'Contact Board registration requires the reviewed contact view columns and types'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1 FROM (VALUES ('tenant'), ('entity_type_definition'),
                          ('entity_field_definition')) AS required(relation_name)
    JOIN pg_class AS relation ON relation.oid = to_regclass(format('public.%I', required.relation_name))
    WHERE pg_get_userbyid(relation.relowner) <> 'sara_migration_admin'
       OR NOT relation.relrowsecurity OR NOT relation.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'Contact Board registration requires owned, forced-RLS registry tables'
      USING ERRCODE = '55000';
  END IF;
END
$contact_precheck$;

-- The migration authority owns these forced-RLS tables but has no tenant
-- policy. Lift FORCE only for this transaction's administrative seed, as BRD3
-- does, and restore it immediately after the inserts.
ALTER TABLE public.tenant NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.entity_type_definition NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.entity_field_definition NO FORCE ROW LEVEL SECURITY;

DO $contact_seed$
BEGIN
  INSERT INTO public.entity_type_definition (
    tenant_id, key, name_singular, name_plural, description, entity_kind,
    backing_type, backing_object_type, backing_table, schema_version, status
  )
  SELECT tenant_row.id, 'contact', 'Contact', 'Contacts',
         'Native Contact entity, projected read-only from public.contact.',
         'system', 'native_table', 'contact', 'contact', 1, 'active'
  FROM public.tenant AS tenant_row
  WHERE TRUE
  ON CONFLICT (tenant_id, key) DO NOTHING;

  -- A tenant-owned custom key is never rewritten. Existing system Contact rows
  -- are used only when their native identity agrees with this registration.
  IF EXISTS (
    SELECT 1 FROM public.entity_type_definition
    WHERE key = 'contact' AND entity_kind = 'system'
      AND (backing_type IS DISTINCT FROM 'native_table'
           OR backing_object_type IS DISTINCT FROM 'contact'
           OR backing_table IS DISTINCT FROM 'contact'
           OR status IS DISTINCT FROM 'active')
  ) THEN
    RAISE EXCEPTION 'Existing system Contact registry identity differs from reviewed native identity'
      USING ERRCODE = '55000';
  END IF;

  INSERT INTO public.entity_field_definition (
    tenant_id, entity_type_id, board_id, key, name, description, field_type,
    scope, is_system, native_column, sort_order, introduced_in_schema_version
  )
  SELECT entity_type.tenant_id, entity_type.id, NULL, field.native_column,
         field.name,
         format('Adapter-projected native field public.contact.%s.', field.native_column),
         'text', 'object', TRUE, field.native_column, field.sort_order, 1
  FROM public.entity_type_definition AS entity_type
  CROSS JOIN (VALUES
    ('title_before', 'Title before', 0),
    ('first_name', 'First name', 1),
    ('last_name', 'Last name', 2),
    ('title_after', 'Title after', 3)
  ) AS field(native_column, name, sort_order)
  WHERE entity_type.key = 'contact' AND entity_type.entity_kind = 'system'
    AND entity_type.status = 'active'
  ON CONFLICT (tenant_id, entity_type_id, key) WHERE board_id IS NULL DO NOTHING;

  UPDATE public.entity_type_definition AS entity_type
  SET title_field_id = title_field.id, updated_at = NOW()
  FROM public.entity_field_definition AS title_field
  WHERE entity_type.key = 'contact' AND entity_type.entity_kind = 'system'
    AND entity_type.tenant_id = title_field.tenant_id
    AND entity_type.id = title_field.entity_type_id
    AND title_field.key = 'first_name' AND title_field.is_system
    AND entity_type.title_field_id IS NULL;

  IF EXISTS (
    SELECT 1 FROM public.entity_type_definition AS entity_type
    CROSS JOIN (VALUES ('title_before'), ('first_name'), ('last_name'),
                       ('title_after')) AS required(native_column)
    LEFT JOIN public.entity_field_definition AS field
      ON field.tenant_id = entity_type.tenant_id
     AND field.entity_type_id = entity_type.id
     AND field.key = required.native_column
     AND field.board_id IS NULL
    WHERE entity_type.key = 'contact' AND entity_type.entity_kind = 'system'
      AND (field.id IS NULL OR NOT field.is_system OR field.scope <> 'object'
           OR field.field_type <> 'text'
           OR field.native_column IS DISTINCT FROM required.native_column)
  ) THEN
    RAISE EXCEPTION 'System Contact registry must have the four reviewed native text fields'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.entity_type_definition AS entity_type
    LEFT JOIN public.entity_field_definition AS title_field
      ON title_field.tenant_id = entity_type.tenant_id
     AND title_field.id = entity_type.title_field_id
    WHERE entity_type.key = 'contact' AND entity_type.entity_kind = 'system'
      AND (title_field.key IS DISTINCT FROM 'first_name'
           OR title_field.entity_type_id IS DISTINCT FROM entity_type.id)
  ) THEN
    RAISE EXCEPTION 'System Contact title field must be its native first_name field'
      USING ERRCODE = '55000';
  END IF;
END
$contact_seed$;

-- Existing tenants generate deferred constraint trigger events during the
-- registry inserts. Drain them before the FORCE DDL; PostgreSQL refuses to
-- ALTER a table while its own pending trigger events remain in this transaction.
SET CONSTRAINTS ALL IMMEDIATE;

ALTER TABLE public.entity_field_definition FORCE ROW LEVEL SECURITY;
ALTER TABLE public.entity_type_definition FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tenant FORCE ROW LEVEL SECURITY;
