-- M08: allow canonical task_comment rows to belong to a custom Board record.
-- Existing Task comments keep task_id populated and continue through the existing Task adapter.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

DO $board_record_comments_precheck$
DECLARE
  task_comment_owner text;
  custom_record_owner text;
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION 'Board record comments migration requires sara_migration_admin, got %', current_user
      USING ERRCODE = '42501';
  END IF;

  SELECT pg_catalog.pg_get_userbyid(relation.relowner)
    INTO task_comment_owner
  FROM pg_catalog.pg_class AS relation
  WHERE relation.oid = 'public.task_comment'::regclass
    AND relation.relkind = 'r';

  IF task_comment_owner IS DISTINCT FROM 'sara_migration_admin'
     OR NOT (SELECT relation.relrowsecurity AND relation.relforcerowsecurity
             FROM pg_catalog.pg_class AS relation
             WHERE relation.oid = 'public.task_comment'::regclass) THEN
    RAISE EXCEPTION 'task_comment owner or forced RLS differs from the reviewed Schema V1 contract'
      USING ERRCODE = '55000';
  END IF;

  SELECT pg_catalog.pg_get_userbyid(relation.relowner)
    INTO custom_record_owner
  FROM pg_catalog.pg_class AS relation
  WHERE relation.oid = 'public.custom_entity_record'::regclass
    AND relation.relkind = 'r';

  IF custom_record_owner IS DISTINCT FROM 'sara_migration_admin'
     OR NOT (SELECT relation.relrowsecurity AND relation.relforcerowsecurity
             FROM pg_catalog.pg_class AS relation
             WHERE relation.oid = 'public.custom_entity_record'::regclass) THEN
    RAISE EXCEPTION 'custom_entity_record owner or forced RLS differs from the reviewed Schema V1 contract'
      USING ERRCODE = '55000';
  END IF;

  IF NOT (
    pg_catalog.has_table_privilege('sara_app', 'public.task_comment', 'SELECT')
    AND pg_catalog.has_table_privilege('sara_app', 'public.task_comment', 'INSERT')
    AND pg_catalog.has_table_privilege('sara_app', 'public.task_comment', 'UPDATE')
    AND pg_catalog.has_table_privilege('sara_app', 'public.task_comment', 'DELETE')
  ) THEN
    RAISE EXCEPTION 'sara_app task_comment privileges differ from the reviewed Schema V1 contract'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint AS constraint_record
    WHERE constraint_record.conrelid = 'public.custom_entity_record'::regclass
      AND constraint_record.conname = 'custom_entity_record_tenant_id_unique'
      AND constraint_record.contype = 'u'
      AND constraint_record.convalidated
  ) THEN
    RAISE EXCEPTION 'custom_entity_record tenant/id unique key is absent or unvalidated'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute AS attribute
    WHERE attribute.attrelid = 'public.task_comment'::regclass
      AND attribute.attname = 'custom_record_id'
      AND NOT attribute.attisdropped
  ) THEN
    RAISE EXCEPTION 'task_comment.custom_record_id already exists'
      USING ERRCODE = '55000';
  END IF;
END
$board_record_comments_precheck$;

ALTER TABLE public.task_comment
  ADD COLUMN custom_record_id uuid,
  ALTER COLUMN task_id DROP NOT NULL,
  ADD CONSTRAINT task_comment_exactly_one_parent
    CHECK ((task_id IS NOT NULL) <> (custom_record_id IS NOT NULL)),
  ADD CONSTRAINT task_comment_custom_record_tenant_id_fkey
    FOREIGN KEY (tenant_id, custom_record_id)
    REFERENCES public.custom_entity_record (tenant_id, id)
    ON DELETE CASCADE;

COMMENT ON COLUMN public.task_comment.custom_record_id IS
  'Custom Board record owner for a comment; exactly one of task_id or custom_record_id is populated.';

CREATE INDEX idx_task_comment_tenant_custom_record_created
  ON public.task_comment USING btree (tenant_id, custom_record_id, created_at)
  WHERE custom_record_id IS NOT NULL;

DO $board_record_comments_postcheck$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute AS attribute
    WHERE attribute.attrelid = 'public.task_comment'::regclass
      AND attribute.attname = 'custom_record_id'
      AND attribute.atttypid = 'pg_catalog.uuid'::regtype
      AND NOT attribute.attnotnull
      AND NOT attribute.attisdropped
  ) THEN
    RAISE EXCEPTION 'task_comment.custom_record_id is not nullable UUID'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute AS attribute
    WHERE attribute.attrelid = 'public.task_comment'::regclass
      AND attribute.attname = 'task_id'
      AND attribute.attnotnull
      AND NOT attribute.attisdropped
  ) THEN
    RAISE EXCEPTION 'task_comment.task_id remains NOT NULL'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint AS constraint_record
    WHERE constraint_record.conrelid = 'public.task_comment'::regclass
      AND constraint_record.conname = 'task_comment_exactly_one_parent'
      AND constraint_record.contype = 'c'
      AND constraint_record.convalidated
  ) THEN
    RAISE EXCEPTION 'task_comment exact-parent check is absent or unvalidated'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint AS constraint_record
    WHERE constraint_record.conrelid = 'public.task_comment'::regclass
      AND constraint_record.conname = 'task_comment_custom_record_tenant_id_fkey'
      AND constraint_record.contype = 'f'
      AND constraint_record.convalidated
  ) THEN
    RAISE EXCEPTION 'task_comment custom-record tenant foreign key is absent or unvalidated'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index AS index_record
    WHERE index_record.indexrelid = 'public.idx_task_comment_tenant_custom_record_created'::regclass
      AND index_record.indisvalid
      AND pg_catalog.pg_get_expr(index_record.indpred, index_record.indrelid)
          = '(custom_record_id IS NOT NULL)'
  ) THEN
    RAISE EXCEPTION 'task_comment custom-record lookup index is absent or has an unexpected predicate'
      USING ERRCODE = '55000';
  END IF;
END
$board_record_comments_postcheck$;
