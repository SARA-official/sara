import { createHash } from 'node:crypto'
import type { QueryResult, QueryResultRow } from 'pg'

export const BOARD_CORE_REHEARSAL_FIXTURE_IDS = {
  tenantA: '10000000-0000-4000-8000-000000000001',
  tenantB: '20000000-0000-4000-8000-000000000001',
  hatA1: '11000000-0000-4000-8000-000000000001',
  hatA2: '11000000-0000-4000-8000-000000000002',
  hatB1: '21000000-0000-4000-8000-000000000001',
  hatB2: '21000000-0000-4000-8000-000000000002',
  initiativeA1: '12000000-0000-4000-8000-000000000001',
  initiativeA2: '12000000-0000-4000-8000-000000000002',
  initiativeB1: '22000000-0000-4000-8000-000000000001',
  initiativeB2: '22000000-0000-4000-8000-000000000002',
  metricA1: '19000000-0000-4000-8000-000000000001',
  metricB1: '29000000-0000-4000-8000-000000000001',
  goalA1: '13000000-0000-4000-8000-000000000001',
  goalB1: '23000000-0000-4000-8000-000000000001',
  boardAUnowned: '14000000-0000-4000-8000-000000000001',
  boardAInitiative: '14000000-0000-4000-8000-000000000002',
  boardAGoal: '14000000-0000-4000-8000-000000000003',
  boardAArchived: '14000000-0000-4000-8000-000000000004',
  boardBUnowned: '24000000-0000-4000-8000-000000000001',
  boardBInitiative: '24000000-0000-4000-8000-000000000002',
  boardBGoal: '24000000-0000-4000-8000-000000000003',
  boardBArchived: '24000000-0000-4000-8000-000000000004',
  taskAAssigned: '15000000-0000-4000-8000-000000000001',
  taskAGoal: '15000000-0000-4000-8000-000000000002',
  taskAUnassignedMissingRef: '15000000-0000-4000-8000-000000000003',
  taskBAssigned: '25000000-0000-4000-8000-000000000001',
  taskBGoal: '25000000-0000-4000-8000-000000000002',
  taskBUnassigned: '25000000-0000-4000-8000-000000000003',
  staleTaskObjectId: '35000000-0000-4000-8000-000000000001',
  projectA: '16000000-0000-4000-8000-000000000001',
  projectB: '26000000-0000-4000-8000-000000000001',
  refInitiativeA1: '17000000-0000-4000-8000-000000000001',
  refInitiativeA2: '17000000-0000-4000-8000-000000000002',
  refGoalA1: '17000000-0000-4000-8000-000000000003',
  refInitiativeB1: '27000000-0000-4000-8000-000000000001',
  refInitiativeB2: '27000000-0000-4000-8000-000000000002',
  refGoalB1: '27000000-0000-4000-8000-000000000003',
  refTaskAAssigned: '18000000-0000-4000-8000-000000000001',
  refTaskAGoal: '18000000-0000-4000-8000-000000000002',
  refTaskBAssigned: '28000000-0000-4000-8000-000000000001',
  refTaskBGoal: '28000000-0000-4000-8000-000000000002',
  refTaskBUnassigned: '28000000-0000-4000-8000-000000000003',
  refStaleTask: '38000000-0000-4000-8000-000000000001',
} as const

export const BOARD_CORE_LEGACY_CONSTRAINT_NAMES = [
  'fk_task_board_goal_tenant',
  'fk_task_board_initiative_tenant',
  'fk_task_board_tenant',
  'fk_task_goal_tenant',
] as const

export interface BoardCoreRehearsalQueryExecutor {
  query<Row extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<Row>>
}

interface BoardSnapshotRow extends QueryResultRow {
  id: string
  tenant_id: string
  name: string
  description: string | null
  owner_type: string
  initiative_id: string | null
  goal_id: string | null
  hat_id: string | null
  archived: boolean
  archived_at: string | null
  created_at: string
  updated_at: string
}

interface TaskContextSnapshotRow extends QueryResultRow {
  id: string
  tenant_id: string
  board_id: string | null
  project_id: string | null
  initiative_id: string | null
  goal_id: string | null
  hat_id: string
}

interface TimelineEventSnapshotRow extends QueryResultRow {
  id: string
  tenant_id: string
  hat_id: string
  occurred_at: string
  event_type: string
  company_id: string | null
  project_id: string | null
  task_id: string | null
  interaction_id: string | null
  calendar_event_id: string | null
  payload: unknown
  created_at: string
}

interface ObjectRefSnapshotRow extends QueryResultRow {
  id: string
  tenant_id: string
  object_type: string
  object_id: string
  source_hash: string
  active: boolean
}

interface CountSnapshotRow extends QueryResultRow {
  tenant_id: string
  active_boards: number
  archived_boards: number
  assigned_tasks: number
  unassigned_tasks: number
}

interface ObjectRefClassificationRow extends QueryResultRow {
  missing_live_task_refs: number
  deleted_live_task_refs: number
  stale_active_task_refs: number
}

interface ConstraintSnapshotRow extends QueryResultRow {
  name: string
  table_name: string
  validated: boolean
}

interface ColumnSnapshotRow extends QueryResultRow {
  table_name: string
  column_name: string
  ordinal_position: number
}

interface PrivilegeSnapshotRow extends QueryResultRow {
  table_name: string
  can_select: boolean
  can_insert: boolean
  can_update: boolean
  can_delete: boolean
}

export interface BoardCoreBaselineCanonical {
  boards: BoardSnapshotRow[]
  tasks: TaskContextSnapshotRow[]
  timeline_events: TimelineEventSnapshotRow[]
  counts: CountSnapshotRow[]
  object_refs: ObjectRefSnapshotRow[]
  object_ref_classification: ObjectRefClassificationRow
  legacy_constraints: ConstraintSnapshotRow[]
  legacy_columns: ColumnSnapshotRow[]
  legacy_privileges: PrivilegeSnapshotRow[]
}

export interface BoardCoreBaselineSnapshot {
  canonical: BoardCoreBaselineCanonical
  hash: string
  component_hashes: {
    boards: string
    tasks: string
    timeline_events: string
    counts: string
    object_refs: string
    object_ref_classification: string
    legacy_constraints: string
    legacy_columns: string
    legacy_privileges: string
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`

  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`
}

export function boardCoreStableHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

const ids = BOARD_CORE_REHEARSAL_FIXTURE_IDS

const baselineSchemaSql = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $role_preflight$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sara_app') THEN
    RAISE EXCEPTION 'BRD1 rehearsal requires the pre-provisioned restricted sara_app role';
  END IF;
END
$role_preflight$;

CREATE TABLE public.tenant (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL,
  settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE public.hats (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NULL,
  icon TEXT NOT NULL DEFAULT 'Briefcase',
  color TEXT NOT NULL DEFAULT 'slate',
  sort_order INTEGER NOT NULL DEFAULT 0,
  prompt_fragment TEXT NULL,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  is_system BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_hats_id_tenant UNIQUE (id, tenant_id)
);

CREATE TABLE public.initiative (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  archived_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_initiative_id_tenant UNIQUE (id, tenant_id),
  CONSTRAINT fk_initiative_hat_tenant FOREIGN KEY (hat_id, tenant_id)
    REFERENCES public.hats(id, tenant_id)
);

CREATE TABLE public.initiative_goal (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  initiative_id UUID NOT NULL,
  hat_id UUID NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  archived_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_initiative_goal_id_tenant UNIQUE (id, tenant_id),
  CONSTRAINT fk_goal_initiative_tenant FOREIGN KEY (initiative_id, tenant_id)
    REFERENCES public.initiative(id, tenant_id),
  CONSTRAINT fk_goal_hat_tenant FOREIGN KEY (hat_id, tenant_id)
    REFERENCES public.hats(id, tenant_id)
);

CREATE TABLE public.object_ref (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  object_type TEXT NOT NULL,
  object_id UUID NOT NULL,
  source_hash TEXT NOT NULL,
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX idx_object_ref_tenant_id_id_unique
  ON public.object_ref (tenant_id, id);

CREATE TABLE public.task_board (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NULL,
  owner_type TEXT NOT NULL DEFAULT 'none',
  initiative_id UUID NULL,
  goal_id UUID NULL,
  hat_id UUID NULL,
  archived_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT task_board_name_not_blank CHECK (btrim(name) <> ''),
  CONSTRAINT task_board_owner_type_check CHECK (owner_type IN ('none', 'initiative', 'goal')),
  CONSTRAINT task_board_owner_shape_check CHECK (
    (owner_type = 'none' AND initiative_id IS NULL AND goal_id IS NULL)
    OR (owner_type = 'initiative' AND initiative_id IS NOT NULL AND goal_id IS NULL)
    OR (owner_type = 'goal' AND initiative_id IS NOT NULL AND goal_id IS NOT NULL)
  )
);
CREATE UNIQUE INDEX uq_task_board_id_tenant ON public.task_board (id, tenant_id);

CREATE TABLE public.task (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  parent_task_id UUID NULL,
  contact_id UUID NULL,
  company_id UUID NULL,
  board_id UUID NULL,
  project_id UUID NULL,
  initiative_id UUID NULL,
  goal_id UUID NULL,
  hat_id UUID NOT NULL,
  assignee_user_profile_id UUID NULL,
  assigned_agent_id UUID NULL,
  created_by_user_profile_id UUID NULL,
  created_by_agent_id UUID NULL,
  origin_proposal_id UUID NULL,
  agent_loop_version TEXT NOT NULL DEFAULT 'board-rehearsal-v1',
  title TEXT NOT NULL,
  description TEXT NULL,
  status TEXT NOT NULL DEFAULT 'todo',
  control_state TEXT NOT NULL DEFAULT 'active',
  paused_at TIMESTAMPTZ NULL,
  stopped_at TIMESTAMPTZ NULL,
  due_date TIMESTAMPTZ NULL,
  priority TEXT NOT NULL DEFAULT 'medium',
  completed_at TIMESTAMPTZ NULL,
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- TaskService response-enrichment dependencies. These tables deliberately contain
-- no fixture rows; their presence makes every create/update response query execute
-- against this disposable target rather than accepting a missing-table shortcut.
CREATE TABLE public.task_comment (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  task_id UUID NOT NULL,
  deleted_at TIMESTAMPTZ NULL
);

CREATE TABLE public.task_subtask (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  task_id UUID NOT NULL,
  completed BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE public.agent_session (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  source_entity_type TEXT NOT NULL,
  source_entity_id UUID NOT NULL,
  status TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE public.user_profiles (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  user_id UUID NOT NULL,
  display_name TEXT NULL,
  full_name TEXT NULL,
  email TEXT NULL,
  avatar_url TEXT NULL
);

CREATE TABLE public.agent (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  name TEXT NULL,
  display_name TEXT NULL,
  role TEXT NULL,
  role_name TEXT NULL,
  avatar_url TEXT NULL
);

CREATE TABLE public.agent_user_override (
  agent_id UUID PRIMARY KEY,
  avatar_override TEXT NULL
);

CREATE TABLE public.timeline_event (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  hat_id UUID NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  event_type TEXT NOT NULL,
  company_id UUID NULL,
  project_id UUID NULL,
  task_id UUID NULL,
  interaction_id UUID NULL,
  calendar_event_id UUID NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE OR REPLACE FUNCTION public.app_can_access_tenant(requested_tenant_id UUID)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SET search_path = public, pg_temp
AS $access$
  SELECT CASE
    WHEN COALESCE(NULLIF(current_setting('app.is_platform_admin', TRUE), ''), 'false') = 'true'
      THEN TRUE
    ELSE NULLIF(current_setting('app.tenant_id', TRUE), '')::uuid = requested_tenant_id
  END
$access$;
REVOKE ALL ON FUNCTION public.app_can_access_tenant(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_can_access_tenant(UUID) TO sara_app;

ALTER TABLE public.task_board ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.task_board;
CREATE POLICY sara_app_tenant_isolation ON public.task_board
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

ALTER TABLE public.object_ref ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.object_ref;
CREATE POLICY sara_app_tenant_isolation ON public.object_ref
  FOR SELECT TO sara_app
  USING (public.app_can_access_tenant(tenant_id));

ALTER TABLE public.hats ENABLE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.hats
  FOR SELECT TO sara_app
  USING (public.app_can_access_tenant(tenant_id));
ALTER TABLE public.initiative ENABLE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.initiative
  FOR SELECT TO sara_app
  USING (public.app_can_access_tenant(tenant_id));
ALTER TABLE public.initiative_goal ENABLE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.initiative_goal
  FOR SELECT TO sara_app
  USING (public.app_can_access_tenant(tenant_id));
ALTER TABLE public.task ENABLE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.task
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

REVOKE ALL ON TABLE public.task_board FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.task_board TO sara_app;
REVOKE ALL ON TABLE public.object_ref FROM PUBLIC;
GRANT SELECT ON TABLE public.object_ref TO sara_app;
GRANT SELECT ON TABLE public.hats, public.initiative, public.initiative_goal TO sara_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.task TO sara_app;
GRANT SELECT ON TABLE
  public.task_comment,
  public.task_subtask,
  public.agent_session,
  public.user_profiles,
  public.agent,
  public.agent_user_override
TO sara_app;
GRANT INSERT ON TABLE public.timeline_event TO sara_app;
GRANT USAGE ON SCHEMA public TO sara_app;

INSERT INTO public.tenant (id, name) VALUES
  ('${ids.tenantA}', 'BRD1 Tenant A'),
  ('${ids.tenantB}', 'BRD1 Tenant B');

INSERT INTO public.hats (id, tenant_id, name, is_default) VALUES
  ('${ids.hatA1}', '${ids.tenantA}', 'Tenant A Delivery', TRUE),
  ('${ids.hatA2}', '${ids.tenantA}', 'Tenant A Strategy', FALSE),
  ('${ids.hatB1}', '${ids.tenantB}', 'Tenant B Delivery', TRUE),
  ('${ids.hatB2}', '${ids.tenantB}', 'Tenant B Strategy', FALSE);

INSERT INTO public.initiative (id, tenant_id, hat_id, name) VALUES
  ('${ids.initiativeA1}', '${ids.tenantA}', '${ids.hatA1}', 'Tenant A Initiative One'),
  ('${ids.initiativeA2}', '${ids.tenantA}', '${ids.hatA2}', 'Tenant A Initiative Two'),
  ('${ids.initiativeB1}', '${ids.tenantB}', '${ids.hatB1}', 'Tenant B Initiative One'),
  ('${ids.initiativeB2}', '${ids.tenantB}', '${ids.hatB2}', 'Tenant B Initiative Two');

INSERT INTO public.initiative_goal (id, tenant_id, initiative_id, hat_id, title) VALUES
  ('${ids.goalA1}', '${ids.tenantA}', '${ids.initiativeA1}', '${ids.hatA1}', 'Tenant A Goal'),
  ('${ids.goalB1}', '${ids.tenantB}', '${ids.initiativeB1}', '${ids.hatB1}', 'Tenant B Goal');

INSERT INTO public.object_ref (id, tenant_id, object_type, object_id, source_hash) VALUES
  ('${ids.refInitiativeA1}', '${ids.tenantA}', 'initiative', '${ids.initiativeA1}', 'initiative-a1-v1'),
  ('${ids.refInitiativeA2}', '${ids.tenantA}', 'initiative', '${ids.initiativeA2}', 'initiative-a2-v1'),
  ('${ids.refGoalA1}', '${ids.tenantA}', 'initiative_goal', '${ids.goalA1}', 'goal-a1-v1'),
  ('${ids.refInitiativeB1}', '${ids.tenantB}', 'initiative', '${ids.initiativeB1}', 'initiative-b1-v1'),
  ('${ids.refInitiativeB2}', '${ids.tenantB}', 'initiative', '${ids.initiativeB2}', 'initiative-b2-v1'),
  ('${ids.refGoalB1}', '${ids.tenantB}', 'initiative_goal', '${ids.goalB1}', 'goal-b1-v1');

INSERT INTO public.task_board (
  id, tenant_id, name, owner_type, initiative_id, goal_id, hat_id, archived_at
) VALUES
  ('${ids.boardAUnowned}', '${ids.tenantA}', 'A Unowned', 'none', NULL, NULL, NULL, NULL),
  ('${ids.boardAInitiative}', '${ids.tenantA}', 'A Initiative', 'initiative', '${ids.initiativeA1}', NULL, '${ids.hatA1}', NULL),
  ('${ids.boardAGoal}', '${ids.tenantA}', 'A Goal', 'goal', '${ids.initiativeA1}', '${ids.goalA1}', '${ids.hatA1}', NULL),
  ('${ids.boardAArchived}', '${ids.tenantA}', 'A Archived', 'none', NULL, NULL, NULL, '2026-07-01T00:00:00Z'),
  ('${ids.boardBUnowned}', '${ids.tenantB}', 'B Unowned', 'none', NULL, NULL, NULL, NULL),
  ('${ids.boardBInitiative}', '${ids.tenantB}', 'B Initiative', 'initiative', '${ids.initiativeB1}', NULL, '${ids.hatB1}', NULL),
  ('${ids.boardBGoal}', '${ids.tenantB}', 'B Goal', 'goal', '${ids.initiativeB1}', '${ids.goalB1}', '${ids.hatB1}', NULL),
  ('${ids.boardBArchived}', '${ids.tenantB}', 'B Archived', 'none', NULL, NULL, NULL, '2026-07-01T00:00:00Z');

INSERT INTO public.task (
  id, tenant_id, board_id, project_id, initiative_id, goal_id, hat_id, title
) VALUES
  ('${ids.taskAAssigned}', '${ids.tenantA}', '${ids.boardAUnowned}', '${ids.projectA}', '${ids.initiativeA2}', NULL, '${ids.hatA2}', 'A assigned distinct context'),
  ('${ids.taskAGoal}', '${ids.tenantA}', '${ids.boardAGoal}', NULL, '${ids.initiativeA1}', '${ids.goalA1}', '${ids.hatA1}', 'A goal task'),
  ('${ids.taskAUnassignedMissingRef}', '${ids.tenantA}', NULL, NULL, NULL, NULL, '${ids.hatA1}', 'A missing ref task'),
  ('${ids.taskBAssigned}', '${ids.tenantB}', '${ids.boardBInitiative}', '${ids.projectB}', '${ids.initiativeB1}', NULL, '${ids.hatB1}', 'B assigned task'),
  ('${ids.taskBGoal}', '${ids.tenantB}', '${ids.boardBGoal}', NULL, '${ids.initiativeB1}', '${ids.goalB1}', '${ids.hatB1}', 'B goal task'),
  ('${ids.taskBUnassigned}', '${ids.tenantB}', NULL, NULL, '${ids.initiativeB2}', NULL, '${ids.hatB2}', 'B unassigned distinct context');

INSERT INTO public.object_ref (id, tenant_id, object_type, object_id, source_hash) VALUES
  ('${ids.refTaskAAssigned}', '${ids.tenantA}', 'task', '${ids.taskAAssigned}', 'task-a-assigned-v1'),
  ('${ids.refTaskAGoal}', '${ids.tenantA}', 'task', '${ids.taskAGoal}', 'task-a-goal-v1'),
  ('${ids.refTaskBAssigned}', '${ids.tenantB}', 'task', '${ids.taskBAssigned}', 'task-b-assigned-v1'),
  ('${ids.refTaskBGoal}', '${ids.tenantB}', 'task', '${ids.taskBGoal}', 'task-b-goal-v1'),
  ('${ids.refTaskBUnassigned}', '${ids.tenantB}', 'task', '${ids.taskBUnassigned}', 'task-b-unassigned-v1'),
  ('${ids.refStaleTask}', '${ids.tenantA}', 'task', '${ids.staleTaskObjectId}', 'stale-task-ref-v1');

ALTER TABLE public.task_board
  ADD CONSTRAINT fk_task_board_initiative_tenant
  FOREIGN KEY (initiative_id, tenant_id)
  REFERENCES public.initiative(id, tenant_id)
  NOT VALID;
ALTER TABLE public.task_board
  ADD CONSTRAINT fk_task_board_goal_tenant
  FOREIGN KEY (goal_id, tenant_id)
  REFERENCES public.initiative_goal(id, tenant_id)
  NOT VALID;
ALTER TABLE public.task
  ADD CONSTRAINT fk_task_board_tenant
  FOREIGN KEY (board_id, tenant_id)
  REFERENCES public.task_board(id, tenant_id)
  NOT VALID;
ALTER TABLE public.task
  ADD CONSTRAINT fk_task_goal_tenant
  FOREIGN KEY (goal_id, tenant_id)
  REFERENCES public.initiative_goal(id, tenant_id)
  NOT VALID;
`

export const BOARD_CORE_REHEARSAL_FIXTURE_HASH = boardCoreStableHash(baselineSchemaSql)

/** Data-only equivalent of the historical fixture for a canonical current Schema V1 database. */
const currentV1DataSql = `
INSERT INTO public.tenant (id, name) VALUES
  ('${ids.tenantA}', 'BRD1 Tenant A'),
  ('${ids.tenantB}', 'BRD1 Tenant B');

INSERT INTO public.hats (id, tenant_id, name, is_default) VALUES
  ('${ids.hatA1}', '${ids.tenantA}', 'Tenant A Delivery', TRUE),
  ('${ids.hatA2}', '${ids.tenantA}', 'Tenant A Strategy', FALSE),
  ('${ids.hatB1}', '${ids.tenantB}', 'Tenant B Delivery', TRUE),
  ('${ids.hatB2}', '${ids.tenantB}', 'Tenant B Strategy', FALSE);

INSERT INTO public.initiative (id, tenant_id, hat_id, name) VALUES
  ('${ids.initiativeA1}', '${ids.tenantA}', '${ids.hatA1}', 'Tenant A Initiative One'),
  ('${ids.initiativeA2}', '${ids.tenantA}', '${ids.hatA2}', 'Tenant A Initiative Two'),
  ('${ids.initiativeB1}', '${ids.tenantB}', '${ids.hatB1}', 'Tenant B Initiative One'),
  ('${ids.initiativeB2}', '${ids.tenantB}', '${ids.hatB2}', 'Tenant B Initiative Two');

INSERT INTO public.project (id, tenant_id, hat_id, name) VALUES
  ('${ids.projectA}', '${ids.tenantA}', '${ids.hatA2}', 'Tenant A Project'),
  ('${ids.projectB}', '${ids.tenantB}', '${ids.hatB1}', 'Tenant B Project');

INSERT INTO public.metric_registry (
  id, tenant_id, key, label, value_type
) VALUES
  ('${ids.metricA1}', '${ids.tenantA}', 'brd1-a', 'BRD1 Tenant A Metric', 'number'),
  ('${ids.metricB1}', '${ids.tenantB}', 'brd1-b', 'BRD1 Tenant B Metric', 'number');

INSERT INTO public.initiative_goal (
  id, tenant_id, initiative_id, hat_id, title, metric_id, target_value
) VALUES
  ('${ids.goalA1}', '${ids.tenantA}', '${ids.initiativeA1}', '${ids.hatA1}', 'Tenant A Goal', '${ids.metricA1}', 1),
  ('${ids.goalB1}', '${ids.tenantB}', '${ids.initiativeB1}', '${ids.hatB1}', 'Tenant B Goal', '${ids.metricB1}', 1);

INSERT INTO public.object_ref (id, tenant_id, object_type, object_id, source_hash) VALUES
  ('${ids.refInitiativeA1}', '${ids.tenantA}', 'initiative', '${ids.initiativeA1}', 'initiative-a1-v1'),
  ('${ids.refInitiativeA2}', '${ids.tenantA}', 'initiative', '${ids.initiativeA2}', 'initiative-a2-v1'),
  ('${ids.refGoalA1}', '${ids.tenantA}', 'initiative_goal', '${ids.goalA1}', 'goal-a1-v1'),
  ('${ids.refInitiativeB1}', '${ids.tenantB}', 'initiative', '${ids.initiativeB1}', 'initiative-b1-v1'),
  ('${ids.refInitiativeB2}', '${ids.tenantB}', 'initiative', '${ids.initiativeB2}', 'initiative-b2-v1'),
  ('${ids.refGoalB1}', '${ids.tenantB}', 'initiative_goal', '${ids.goalB1}', 'goal-b1-v1');

INSERT INTO public.task_board (
  id, tenant_id, name, owner_type, initiative_id, goal_id, hat_id, archived_at
) VALUES
  ('${ids.boardAUnowned}', '${ids.tenantA}', 'A Unowned', 'none', NULL, NULL, NULL, NULL),
  ('${ids.boardAInitiative}', '${ids.tenantA}', 'A Initiative', 'initiative', '${ids.initiativeA1}', NULL, '${ids.hatA1}', NULL),
  ('${ids.boardAGoal}', '${ids.tenantA}', 'A Goal', 'goal', '${ids.initiativeA1}', '${ids.goalA1}', '${ids.hatA1}', NULL),
  ('${ids.boardAArchived}', '${ids.tenantA}', 'A Archived', 'none', NULL, NULL, NULL, '2026-07-01T00:00:00Z'),
  ('${ids.boardBUnowned}', '${ids.tenantB}', 'B Unowned', 'none', NULL, NULL, NULL, NULL),
  ('${ids.boardBInitiative}', '${ids.tenantB}', 'B Initiative', 'initiative', '${ids.initiativeB1}', NULL, '${ids.hatB1}', NULL),
  ('${ids.boardBGoal}', '${ids.tenantB}', 'B Goal', 'goal', '${ids.initiativeB1}', '${ids.goalB1}', '${ids.hatB1}', NULL),
  ('${ids.boardBArchived}', '${ids.tenantB}', 'B Archived', 'none', NULL, NULL, NULL, '2026-07-01T00:00:00Z');

INSERT INTO public.board_scope (
  tenant_id, board_id, scope_type, mode, scope_object_ref_id,
  include_descendants, is_default_creation_context, sort_order
) VALUES
  ('${ids.tenantA}', '${ids.boardAInitiative}', 'initiative', 'include', '${ids.refInitiativeA1}', FALSE, TRUE, 0),
  ('${ids.tenantA}', '${ids.boardAGoal}', 'goal', 'include', '${ids.refGoalA1}', FALSE, TRUE, 0),
  ('${ids.tenantB}', '${ids.boardBInitiative}', 'initiative', 'include', '${ids.refInitiativeB1}', FALSE, TRUE, 0),
  ('${ids.tenantB}', '${ids.boardBGoal}', 'goal', 'include', '${ids.refGoalB1}', FALSE, TRUE, 0);

INSERT INTO public.task (
  id, tenant_id, board_id, project_id, initiative_id, goal_id, hat_id, title
) VALUES
  ('${ids.taskAAssigned}', '${ids.tenantA}', '${ids.boardAUnowned}', '${ids.projectA}', '${ids.initiativeA2}', NULL, '${ids.hatA2}', 'A assigned distinct context'),
  ('${ids.taskAGoal}', '${ids.tenantA}', '${ids.boardAGoal}', NULL, '${ids.initiativeA1}', '${ids.goalA1}', '${ids.hatA1}', 'A goal task'),
  ('${ids.taskAUnassignedMissingRef}', '${ids.tenantA}', NULL, NULL, NULL, NULL, '${ids.hatA1}', 'A missing ref task'),
  ('${ids.taskBAssigned}', '${ids.tenantB}', '${ids.boardBInitiative}', '${ids.projectB}', '${ids.initiativeB1}', NULL, '${ids.hatB1}', 'B assigned task'),
  ('${ids.taskBGoal}', '${ids.tenantB}', '${ids.boardBGoal}', NULL, '${ids.initiativeB1}', '${ids.goalB1}', '${ids.hatB1}', 'B goal task'),
  ('${ids.taskBUnassigned}', '${ids.tenantB}', NULL, NULL, '${ids.initiativeB2}', NULL, '${ids.hatB2}', 'B unassigned distinct context');

INSERT INTO public.object_ref (id, tenant_id, object_type, object_id, source_hash) VALUES
  ('${ids.refTaskAAssigned}', '${ids.tenantA}', 'task', '${ids.taskAAssigned}', 'task-a-assigned-v1'),
  ('${ids.refTaskAGoal}', '${ids.tenantA}', 'task', '${ids.taskAGoal}', 'task-a-goal-v1'),
  ('${ids.refTaskBAssigned}', '${ids.tenantB}', 'task', '${ids.taskBAssigned}', 'task-b-assigned-v1'),
  ('${ids.refTaskBGoal}', '${ids.tenantB}', 'task', '${ids.taskBGoal}', 'task-b-goal-v1'),
  ('${ids.refTaskBUnassigned}', '${ids.tenantB}', 'task', '${ids.taskBUnassigned}', 'task-b-unassigned-v1'),
  ('${ids.refStaleTask}', '${ids.tenantA}', 'task', '${ids.staleTaskObjectId}', 'stale-task-ref-v1');
`

export async function seedBoardCoreRehearsalFixture(
  client: BoardCoreRehearsalQueryExecutor
): Promise<void> {
  await client.query('BEGIN')
  try {
    await client.query(baselineSchemaSql)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}

export async function seedBoardCoreRehearsalData(
  client: BoardCoreRehearsalQueryExecutor
): Promise<void> {
  await client.query('BEGIN')
  try {
    await client.query(currentV1DataSql)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}

export async function captureBoardCoreBaseline(
  client: BoardCoreRehearsalQueryExecutor
): Promise<BoardCoreBaselineSnapshot> {
  const boards = await client.query<BoardSnapshotRow>(`
    SELECT
      id::text,
      tenant_id::text,
      name,
      description,
      owner_type,
      initiative_id::text,
      goal_id::text,
      hat_id::text,
      (archived_at IS NOT NULL) AS archived,
      archived_at::text,
      created_at::text,
      updated_at::text
    FROM public.task_board
    ORDER BY tenant_id, id
  `)
  const tasks = await client.query<TaskContextSnapshotRow>(`
    SELECT
      id::text,
      tenant_id::text,
      board_id::text,
      project_id::text,
      initiative_id::text,
      goal_id::text,
      hat_id::text
    FROM public.task
    WHERE deleted_at IS NULL
    ORDER BY tenant_id, id
  `)
  const timelineEvents = await client.query<TimelineEventSnapshotRow>(`
    SELECT
      id::text,
      tenant_id::text,
      hat_id::text,
      occurred_at::text,
      event_type,
      company_id::text,
      project_id::text,
      task_id::text,
      interaction_id::text,
      calendar_event_id::text,
      payload,
      created_at::text
    FROM public.timeline_event
    ORDER BY tenant_id, occurred_at, id
  `)
  const counts = await client.query<CountSnapshotRow>(`
    SELECT
      tenant.id::text AS tenant_id,
      count(DISTINCT board.id) FILTER (WHERE board.archived_at IS NULL)::integer AS active_boards,
      count(DISTINCT board.id) FILTER (WHERE board.archived_at IS NOT NULL)::integer AS archived_boards,
      count(DISTINCT task.id) FILTER (
        WHERE task.deleted_at IS NULL AND task.board_id IS NOT NULL
      )::integer AS assigned_tasks,
      count(DISTINCT task.id) FILTER (
        WHERE task.deleted_at IS NULL AND task.board_id IS NULL
      )::integer AS unassigned_tasks
    FROM public.tenant AS tenant
    LEFT JOIN public.task_board AS board ON board.tenant_id = tenant.id
    LEFT JOIN public.task AS task ON task.tenant_id = tenant.id
    GROUP BY tenant.id
    ORDER BY tenant.id
  `)
  const objectRefs = await client.query<ObjectRefSnapshotRow>(`
    SELECT
      id::text,
      tenant_id::text,
      object_type,
      object_id::text,
      source_hash,
      (deleted_at IS NULL) AS active
    FROM public.object_ref
    ORDER BY tenant_id, object_type, object_id, id
  `)
  const classifications = await client.query<ObjectRefClassificationRow>(`
    WITH live_task_ref_state AS (
      SELECT
        task.id,
        bool_or(ref.id IS NOT NULL) AS has_ref,
        bool_or(ref.id IS NOT NULL AND ref.deleted_at IS NOT NULL) AS has_deleted_ref
      FROM public.task AS task
      LEFT JOIN public.object_ref AS ref
        ON ref.tenant_id = task.tenant_id
       AND ref.object_type = 'task'
       AND ref.object_id = task.id
      WHERE task.deleted_at IS NULL
      GROUP BY task.id
    ), stale_refs AS (
      SELECT count(*)::integer AS count
      FROM public.object_ref AS ref
      LEFT JOIN public.task AS task
        ON task.tenant_id = ref.tenant_id
       AND task.id = ref.object_id
      WHERE ref.object_type = 'task'
        AND ref.deleted_at IS NULL
        AND (task.id IS NULL OR task.deleted_at IS NOT NULL)
    )
    SELECT
      count(*) FILTER (WHERE NOT has_ref)::integer AS missing_live_task_refs,
      count(*) FILTER (WHERE has_deleted_ref)::integer AS deleted_live_task_refs,
      (SELECT count FROM stale_refs)::integer AS stale_active_task_refs
    FROM live_task_ref_state
  `)
  const constraints = await client.query<ConstraintSnapshotRow>(
    `
      SELECT
        constraint_record.conname AS name,
        constraint_record.conrelid::regclass::text AS table_name,
        constraint_record.convalidated AS validated
      FROM pg_constraint AS constraint_record
      WHERE constraint_record.conname = ANY($1::text[])
      ORDER BY constraint_record.conname
    `,
    [[...BOARD_CORE_LEGACY_CONSTRAINT_NAMES]]
  )
  const columns = await client.query<ColumnSnapshotRow>(`
    SELECT table_name, column_name, ordinal_position
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name IN ('task_board', 'task')
    ORDER BY table_name, ordinal_position
  `)
  const privileges = await client.query<PrivilegeSnapshotRow>(`
    SELECT
      target.table_name,
      has_table_privilege('sara_app', 'public.' || target.table_name, 'SELECT') AS can_select,
      has_table_privilege('sara_app', 'public.' || target.table_name, 'INSERT') AS can_insert,
      has_table_privilege('sara_app', 'public.' || target.table_name, 'UPDATE') AS can_update,
      has_table_privilege('sara_app', 'public.' || target.table_name, 'DELETE') AS can_delete
    FROM unnest(ARRAY['object_ref', 'task', 'task_board']::text[]) AS target(table_name)
    ORDER BY target.table_name
  `)

  const canonical: BoardCoreBaselineCanonical = {
    boards: boards.rows,
    tasks: tasks.rows,
    timeline_events: timelineEvents.rows,
    counts: counts.rows,
    object_refs: objectRefs.rows,
    object_ref_classification: classifications.rows[0]!,
    legacy_constraints: constraints.rows,
    legacy_columns: columns.rows,
    legacy_privileges: privileges.rows,
  }
  return {
    canonical,
    hash: boardCoreStableHash(canonical),
    component_hashes: {
      boards: boardCoreStableHash(canonical.boards),
      tasks: boardCoreStableHash(canonical.tasks),
      timeline_events: boardCoreStableHash(canonical.timeline_events),
      counts: boardCoreStableHash(canonical.counts),
      object_refs: boardCoreStableHash(canonical.object_refs),
      object_ref_classification: boardCoreStableHash(canonical.object_ref_classification),
      legacy_constraints: boardCoreStableHash(canonical.legacy_constraints),
      legacy_columns: boardCoreStableHash(canonical.legacy_columns),
      legacy_privileges: boardCoreStableHash(canonical.legacy_privileges),
    },
  }
}

/**
 * Restore every mutable legacy Board column, including its original timestamps.
 *
 * BoardService correctly advances updated_at for every mutation. The rehearsal
 * intentionally rewinds those fixture rows before each exact-baseline assertion
 * so timestamp drift cannot be hidden by the API-level timestamp normalization.
 */
export async function restoreBoardCoreBoardRows(
  client: BoardCoreRehearsalQueryExecutor,
  baseline: BoardCoreBaselineSnapshot
): Promise<void> {
  const trigger = await client.query<{ enabled: string }>(`
    SELECT tgenabled AS enabled
    FROM pg_trigger
    WHERE tgrelid = 'public.task_board'::regclass
      AND tgname = 'trg_task_board_updated_at'
      AND NOT tgisinternal
  `)
  const disableTouchTrigger = trigger.rows[0]?.enabled === 'O'
  if (disableTouchTrigger) {
    await client.query('ALTER TABLE public.task_board DISABLE TRIGGER trg_task_board_updated_at')
  }
  try {
    await client.query('BEGIN')
    try {
      for (const board of baseline.canonical.boards) {
        await client.query(
          `
        UPDATE public.task_board
        SET
          name = $3,
          description = $4,
          owner_type = $5,
          initiative_id = $6::uuid,
          goal_id = $7::uuid,
          hat_id = $8::uuid,
          archived_at = $9::timestamptz,
          created_at = $10::timestamptz,
          updated_at = $11::timestamptz
        WHERE id = $1::uuid
          AND tenant_id = $2::uuid
          `,
          [
            board.id,
            board.tenant_id,
            board.name,
            board.description,
            board.owner_type,
            board.initiative_id,
            board.goal_id,
            board.hat_id,
            board.archived_at,
            board.created_at,
            board.updated_at,
          ]
        )
      }
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    }
  } finally {
    if (disableTouchTrigger) {
      await client.query('ALTER TABLE public.task_board ENABLE TRIGGER trg_task_board_updated_at')
    }
  }
}
