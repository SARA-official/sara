/**
 * Migration: BRD2 Task object-reference integrity v1.
 *
 * Repairs the canonical `(tenant_id, 'task', task.id)` identity bridge before
 * Board membership can depend on it, classifies stale active Task references by
 * tombstoning them, and validates the four historical Board/Task foreign keys.
 *
 * The repair and constraint validation are forward-only integrity work. The
 * down migration intentionally retains both; reconstructing missing/stale
 * identity state or making a validated constraint NOT VALID would be unsafe.
 */

import { CompiledQuery, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL row_security = off;

DO $brd2_task_ref_required_tables$
BEGIN
  IF to_regclass('public.task') IS NULL
    OR to_regclass('public.task_board') IS NULL
    OR to_regclass('public.initiative') IS NULL
    OR to_regclass('public.initiative_goal') IS NULL
    OR to_regclass('public.object_ref') IS NULL
  THEN
    RAISE EXCEPTION
      'BRD2 Task identity preflight failed: required BRD1/Task tables are missing'
      USING ERRCODE = '42P01';
  END IF;
END
$brd2_task_ref_required_tables$;

-- Hold one deterministic, bounded source snapshot through repair, postcheck,
-- and FK validation. SHARE blocks concurrent source writes while allowing
-- normal readers; lock_timeout makes contention fail closed.
LOCK TABLE
  public.initiative,
  public.initiative_goal,
  public.task_board,
  public.task,
  public.object_ref
IN SHARE MODE;

DO $brd2_task_ref_preflight$
DECLARE
  missing_constraint_names TEXT[];
BEGIN
  IF to_regclass('public.task') IS NULL
    OR to_regclass('public.task_board') IS NULL
    OR to_regclass('public.initiative') IS NULL
    OR to_regclass('public.initiative_goal') IS NULL
    OR to_regclass('public.object_ref') IS NULL
  THEN
    RAISE EXCEPTION
      'BRD2 Task identity preflight failed: required BRD1/Task tables are missing'
      USING ERRCODE = '42P01';
  END IF;

  SELECT array_agg(required.name ORDER BY required.name)
  INTO missing_constraint_names
  FROM (
    VALUES
      ('public.task_board'::regclass, 'fk_task_board_goal_tenant'),
      ('public.task_board'::regclass, 'fk_task_board_initiative_tenant'),
      ('public.task'::regclass, 'fk_task_board_tenant'),
      ('public.task'::regclass, 'fk_task_goal_tenant')
  ) AS required(table_oid, name)
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS constraint_record
    WHERE constraint_record.conrelid = required.table_oid
      AND constraint_record.conname = required.name
      AND constraint_record.contype = 'f'
  );

  IF missing_constraint_names IS NOT NULL THEN
    RAISE EXCEPTION
      'BRD2 Task identity preflight failed: required foreign keys are missing: %',
      array_to_string(missing_constraint_names, ', ')
      USING ERRCODE = '42704';
  END IF;

  -- VALIDATE CONSTRAINT scans every physical row. These guards deliberately do
  -- the same: soft-deleted Tasks and archived Boards are not excluded.
  IF EXISTS (
    SELECT 1
    FROM public.task_board AS board
    WHERE board.initiative_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM public.initiative AS initiative
        WHERE initiative.id = board.initiative_id
          AND initiative.tenant_id = board.tenant_id
      )
  ) THEN
    RAISE EXCEPTION
      'BRD2 Task identity preflight failed: task_board has an invalid tenant-qualified initiative reference'
      USING ERRCODE = '23503';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.task_board AS board
    WHERE board.goal_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM public.initiative_goal AS goal
        WHERE goal.id = board.goal_id
          AND goal.tenant_id = board.tenant_id
      )
  ) THEN
    RAISE EXCEPTION
      'BRD2 Task identity preflight failed: task_board has an invalid tenant-qualified goal reference'
      USING ERRCODE = '23503';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.task AS task_record
    WHERE task_record.board_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM public.task_board AS board
        WHERE board.id = task_record.board_id
          AND board.tenant_id = task_record.tenant_id
      )
  ) THEN
    RAISE EXCEPTION
      'BRD2 Task identity preflight failed: task has an invalid tenant-qualified Board reference'
      USING ERRCODE = '23503';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.task AS task_record
    WHERE task_record.goal_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM public.initiative_goal AS goal
        WHERE goal.id = task_record.goal_id
          AND goal.tenant_id = task_record.tenant_id
      )
  ) THEN
    RAISE EXCEPTION
      'BRD2 Task identity preflight failed: task has an invalid tenant-qualified goal reference'
      USING ERRCODE = '23503';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.object_ref AS first_ref
    INNER JOIN public.object_ref AS duplicate_ref
      ON duplicate_ref.tenant_id = first_ref.tenant_id
     AND duplicate_ref.object_type = first_ref.object_type
     AND duplicate_ref.object_id = first_ref.object_id
     AND duplicate_ref.id <> first_ref.id
    WHERE first_ref.object_type = 'task'
  ) THEN
    RAISE EXCEPTION
      'BRD2 Task identity preflight failed: duplicate tenant-qualified Task object_ref rows exist'
      USING ERRCODE = '23505';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_index AS index_record
    WHERE index_record.indrelid = 'public.object_ref'::regclass
      AND index_record.indisunique
      AND index_record.indisvalid
      AND index_record.indpred IS NULL
      AND (
        SELECT array_agg(attribute_record.attname ORDER BY key_record.ordinality)
        FROM unnest(index_record.indkey) WITH ORDINALITY AS key_record(attribute_number, ordinality)
        INNER JOIN pg_attribute AS attribute_record
          ON attribute_record.attrelid = index_record.indrelid
         AND attribute_record.attnum = key_record.attribute_number
      ) = ARRAY['tenant_id', 'object_type', 'object_id']::name[]
  ) THEN
    RAISE EXCEPTION
      'BRD2 Task identity preflight failed: object_ref canonical identity is not uniquely constrained'
      USING ERRCODE = '42704';
  END IF;
END
$brd2_task_ref_preflight$;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Retained shared tenant identity. It may already be owned by an earlier
-- foundation and is never removed by this migration's down path.
CREATE UNIQUE INDEX IF NOT EXISTS idx_object_ref_tenant_id_id_unique
  ON public.object_ref (tenant_id, id);

-- Insert missing live Task identities and deliberately reactivate a tombstoned
-- identity for a live Task. The hash is a stable database-side projection used
-- only to seed repaired rows; normal registration may advance source_version
-- when its canonical application projection next runs.
WITH live_task_identity AS (
  SELECT
    task_record.tenant_id,
    task_record.id AS object_id,
    CASE
      WHEN task_record.created_by_agent_id IS NOT NULL THEN 'agent_created'
      WHEN task_record.created_by_user_profile_id IS NOT NULL THEN 'user_created'
      ELSE 'system_created'
    END AS source_kind,
    task_record.hat_id AS active_hat_id,
    encode(
      digest(
        convert_to(
          jsonb_build_object(
            'agent_loop_version', task_record.agent_loop_version,
            'assigned_agent_id', task_record.assigned_agent_id,
            'assignee_user_profile_id', task_record.assignee_user_profile_id,
            'board_id', task_record.board_id,
            'company_id', task_record.company_id,
            'person_id', task_record.person_id,
            'description', task_record.description,
            'due_date', task_record.due_date,
            'goal_id', task_record.goal_id,
            'hat_id', task_record.hat_id,
            'initiative_id', task_record.initiative_id,
            'priority', task_record.priority,
            'project_id', task_record.project_id,
            'status', task_record.status,
            'title', task_record.title
          )::text,
          'UTF8'
        ),
        'sha256'
      ),
      'hex'
    ) AS source_hash
  FROM public.task AS task_record
  WHERE task_record.deleted_at IS NULL
)
INSERT INTO public.object_ref (
  id,
  tenant_id,
  object_type,
  object_id,
  source_kind,
  source_provider,
  active_hat_id,
  source_hash,
  source_version,
  visibility_scope,
  privacy_flags,
  no_ai_usage,
  ai_enrichment_state,
  deleted_at,
  created_at,
  updated_at
)
SELECT
  gen_random_uuid(),
  live_task.tenant_id,
  'task',
  live_task.object_id,
  live_task.source_kind,
  'sara',
  live_task.active_hat_id,
  live_task.source_hash,
  1,
  'tenant',
  '{}'::jsonb,
  FALSE,
  'pending',
  NULL,
  NOW(),
  NOW()
FROM live_task_identity AS live_task
ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE
SET
  source_kind = EXCLUDED.source_kind,
  source_provider = EXCLUDED.source_provider,
  active_hat_id = EXCLUDED.active_hat_id,
  source_hash = EXCLUDED.source_hash,
  source_version = CASE
    WHEN object_ref.source_hash IS DISTINCT FROM EXCLUDED.source_hash
      THEN object_ref.source_version + 1
    ELSE object_ref.source_version
  END,
  ai_enrichment_state = CASE
    WHEN object_ref.no_ai_usage THEN 'blocked_by_policy'
    ELSE 'pending'
  END,
  next_enrichment_after = NULL,
  enrichment_error = NULL,
  deleted_at = NULL,
  updated_at = NOW()
WHERE object_ref.deleted_at IS NOT NULL;

-- A Task ref without a live Task is stale. Preserve its identity and dependent
-- prepared evidence while removing it from active membership eligibility.
UPDATE public.object_ref AS ref
SET
  ai_enrichment_state = 'stale',
  next_enrichment_after = NULL,
  deleted_at = NOW(),
  updated_at = NOW()
WHERE ref.object_type = 'task'
  AND ref.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM public.task AS task_record
    WHERE task_record.tenant_id = ref.tenant_id
      AND task_record.id = ref.object_id
      AND task_record.deleted_at IS NULL
  );

DO $brd2_task_ref_postcheck$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.task AS task_record
    LEFT JOIN public.object_ref AS ref
      ON ref.tenant_id = task_record.tenant_id
     AND ref.object_type = 'task'
     AND ref.object_id = task_record.id
     AND ref.deleted_at IS NULL
    WHERE task_record.deleted_at IS NULL
      AND ref.id IS NULL
  ) THEN
    RAISE EXCEPTION
      'BRD2 Task identity repair failed: a live Task still lacks an active canonical object_ref'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.object_ref AS ref
    WHERE ref.object_type = 'task'
      AND ref.deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM public.task AS task_record
        WHERE task_record.tenant_id = ref.tenant_id
          AND task_record.id = ref.object_id
          AND task_record.deleted_at IS NULL
      )
  ) THEN
    RAISE EXCEPTION
      'BRD2 Task identity repair failed: a stale Task object_ref remains active'
      USING ERRCODE = '23514';
  END IF;
END
$brd2_task_ref_postcheck$;

DO $brd2_validate_legacy_constraints$
DECLARE
  required RECORD;
  is_validated BOOLEAN;
BEGIN
  FOR required IN
    SELECT *
    FROM (
      VALUES
        ('public.task_board'::regclass, 'public.task_board', 'fk_task_board_goal_tenant'),
        ('public.task_board'::regclass, 'public.task_board', 'fk_task_board_initiative_tenant'),
        ('public.task'::regclass, 'public.task', 'fk_task_board_tenant'),
        ('public.task'::regclass, 'public.task', 'fk_task_goal_tenant')
    ) AS required_constraints(table_oid, table_name, constraint_name)
  LOOP
    SELECT constraint_record.convalidated
    INTO is_validated
    FROM pg_constraint AS constraint_record
    WHERE constraint_record.conrelid = required.table_oid
      AND constraint_record.conname = required.constraint_name
      AND constraint_record.contype = 'f';

    IF is_validated IS DISTINCT FROM TRUE THEN
      EXECUTE format(
        'ALTER TABLE %s VALIDATE CONSTRAINT %I',
        required.table_name,
        required.constraint_name
      );
    END IF;
  END LOOP;
END
$brd2_validate_legacy_constraints$;
`

export const rollbackSql = `
SET LOCAL row_security = off;

-- BRD2 Task object-ref repair and legacy constraint validation are intentional
-- forward integrity improvements. Down retains them and performs no mutation.
DO $brd2_task_ref_integrity_down$
BEGIN
  RAISE NOTICE
    'BRD2 Task object-ref integrity down retained repaired refs and validated foreign keys';
END
$brd2_task_ref_integrity_down$;
`

export async function up(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await trx.executeQuery(CompiledQuery.raw(migrationSql))
  })
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await trx.executeQuery(CompiledQuery.raw(rollbackSql))
  })
}
