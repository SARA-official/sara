/**
 * Activity Intelligence Foundation Phase 4-6
 *
 * Object graph, aggregate metrics, behavior profiles, heuristic scores,
 * sprint execution sessions, and task friction/support fields.
 */

export const up = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

ALTER TABLE initiative
  ADD COLUMN IF NOT EXISTS mission_title TEXT,
  ADD COLUMN IF NOT EXISTS mission_statement TEXT,
  ADD COLUMN IF NOT EXISTS mission_success_criteria JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS mission_support_mode TEXT,
  ADD COLUMN IF NOT EXISTS mission_energy_profile TEXT;

ALTER TABLE initiative_goal
  ADD COLUMN IF NOT EXISTS mission_title TEXT,
  ADD COLUMN IF NOT EXISTS mission_statement TEXT,
  ADD COLUMN IF NOT EXISTS mission_success_criteria JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS mission_next_move TEXT,
  ADD COLUMN IF NOT EXISTS mission_support_mode TEXT,
  ADD COLUMN IF NOT EXISTS mission_energy_profile TEXT;

ALTER TABLE task
  ADD COLUMN IF NOT EXISTS energy_required TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS cognitive_load TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS emotional_friction TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS support_level INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS support_source TEXT,
  ADD COLUMN IF NOT EXISTS friction_reason TEXT,
  ADD COLUMN IF NOT EXISTS friction_source TEXT,
  ADD COLUMN IF NOT EXISTS friction_reason_details TEXT,
  ADD COLUMN IF NOT EXISTS blocked_reason TEXT,
  ADD COLUMN IF NOT EXISTS blocked_by_text TEXT,
  ADD COLUMN IF NOT EXISTS waiting_for_object_type TEXT,
  ADD COLUMN IF NOT EXISTS waiting_for_object_id UUID,
  ADD COLUMN IF NOT EXISTS waiting_for_person_name TEXT,
  ADD COLUMN IF NOT EXISTS waiting_since TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS follow_up_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS definition_of_done TEXT,
  ADD COLUMN IF NOT EXISTS next_action TEXT,
  ADD COLUMN IF NOT EXISTS last_friction_check_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_support_offered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_support_accepted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_support_rejected_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'task_energy_required_check'
  ) THEN
    ALTER TABLE task ADD CONSTRAINT task_energy_required_check
      CHECK (energy_required IN ('low', 'medium', 'high', 'unknown'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'task_cognitive_load_check'
  ) THEN
    ALTER TABLE task ADD CONSTRAINT task_cognitive_load_check
      CHECK (cognitive_load IN ('low', 'medium', 'high', 'unknown'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'task_emotional_friction_check'
  ) THEN
    ALTER TABLE task ADD CONSTRAINT task_emotional_friction_check
      CHECK (emotional_friction IN ('none', 'low', 'medium', 'high', 'unknown'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'task_support_level_check'
  ) THEN
    ALTER TABLE task ADD CONSTRAINT task_support_level_check
      CHECK (support_level BETWEEN 0 AND 5);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'task_friction_source_check'
  ) THEN
    ALTER TABLE task ADD CONSTRAINT task_friction_source_check
      CHECK (friction_source IS NULL OR friction_source IN ('user_explicit', 'manual_admin', 'sara_inferred', 'system_rule'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'task_support_source_check'
  ) THEN
    ALTER TABLE task ADD CONSTRAINT task_support_source_check
      CHECK (support_source IS NULL OR support_source IN ('user_explicit', 'manual_admin', 'sara_inferred', 'system_rule'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS sprint (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID,
  hat_id UUID,
  initiative_id UUID REFERENCES initiative(id) ON DELETE SET NULL,
  goal_id UUID REFERENCES initiative_goal(id) ON DELETE SET NULL,
  milestone_id UUID REFERENCES initiative_deliverable(id) ON DELETE SET NULL,
  primary_object_type TEXT,
  primary_object_id UUID,
  title TEXT NOT NULL,
  sprint_type TEXT NOT NULL DEFAULT 'focus',
  status TEXT NOT NULL DEFAULT 'planned',
  planned_duration_minutes INTEGER,
  actual_duration_ms BIGINT,
  started_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  outcome TEXT,
  friction_reason TEXT,
  support_mode TEXT,
  energy_before TEXT,
  energy_after TEXT,
  created_by TEXT NOT NULL DEFAULT 'system',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ,
  CONSTRAINT sprint_status_check CHECK (status IN ('planned', 'active', 'paused', 'completed', 'abandoned', 'cancelled')),
  CONSTRAINT sprint_outcome_check CHECK (outcome IS NULL OR outcome IN ('completed', 'partially_completed', 'blocked', 'delegated', 'waiting_for_someone', 'no_progress', 'cancelled')),
  CONSTRAINT sprint_metadata_object CHECK (jsonb_typeof(metadata) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_sprint_tenant_user_time
  ON sprint (tenant_id, user_id, started_at DESC NULLS LAST, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sprint_primary_object
  ON sprint (tenant_id, primary_object_type, primary_object_id);
CREATE INDEX IF NOT EXISTS idx_sprint_context
  ON sprint (tenant_id, initiative_id, goal_id, milestone_id);

CREATE TABLE IF NOT EXISTS object_relationships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID,
  hat_id UUID,
  source_object_type TEXT NOT NULL,
  source_object_id UUID NOT NULL,
  relationship_type TEXT NOT NULL,
  target_object_type TEXT NOT NULL,
  target_object_id UUID NOT NULL,
  confidence NUMERIC(4,3) NOT NULL DEFAULT 1.000 CHECK (confidence >= 0 AND confidence <= 1),
  source TEXT NOT NULL,
  confirmed_by_user BOOLEAN NOT NULL DEFAULT false,
  created_by_actor_type TEXT NOT NULL,
  created_by_user_id UUID,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ,
  CONSTRAINT object_relationships_metadata_object CHECK (jsonb_typeof(metadata) = 'object'),
  CONSTRAINT object_relationships_no_self_reference CHECK (
    NOT (
      source_object_type = target_object_type
      AND source_object_id = target_object_id
      AND relationship_type <> 'references'
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_object_relationships_source
  ON object_relationships (tenant_id, workspace_id, source_object_type, source_object_id);
CREATE INDEX IF NOT EXISTS idx_object_relationships_target
  ON object_relationships (tenant_id, workspace_id, target_object_type, target_object_id);
CREATE INDEX IF NOT EXISTS idx_object_relationships_type
  ON object_relationships (tenant_id, workspace_id, relationship_type);
CREATE INDEX IF NOT EXISTS idx_object_relationships_user_time
  ON object_relationships (tenant_id, workspace_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_object_relationships_metadata_gin
  ON object_relationships USING GIN (metadata);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_active_object_relationship
  ON object_relationships (
    tenant_id,
    workspace_id,
    source_object_type,
    source_object_id,
    relationship_type,
    target_object_type,
    target_object_id
  )
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS daily_user_metrics (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  hat_id UUID,
  metric_date DATE NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  first_active_at TIMESTAMPTZ,
  last_active_at TIMESTAMPTZ,
  session_count INTEGER NOT NULL DEFAULT 0,
  total_duration_ms BIGINT NOT NULL DEFAULT 0,
  total_active_ms BIGINT NOT NULL DEFAULT 0,
  total_idle_ms BIGINT NOT NULL DEFAULT 0,
  surfaces_opened_count INTEGER NOT NULL DEFAULT 0,
  unique_surfaces_count INTEGER NOT NULL DEFAULT 0,
  unique_objects_touched_count INTEGER NOT NULL DEFAULT 0,
  todo_captured_count INTEGER NOT NULL DEFAULT 0,
  todo_converted_count INTEGER NOT NULL DEFAULT 0,
  todo_ignored_count INTEGER NOT NULL DEFAULT 0,
  task_created_count INTEGER NOT NULL DEFAULT 0,
  task_started_count INTEGER NOT NULL DEFAULT 0,
  task_completed_count INTEGER NOT NULL DEFAULT 0,
  task_postponed_count INTEGER NOT NULL DEFAULT 0,
  task_blocked_count INTEGER NOT NULL DEFAULT 0,
  task_unblocked_count INTEGER NOT NULL DEFAULT 0,
  task_reopened_count INTEGER NOT NULL DEFAULT 0,
  sprint_started_count INTEGER NOT NULL DEFAULT 0,
  sprint_completed_count INTEGER NOT NULL DEFAULT 0,
  sprint_abandoned_count INTEGER NOT NULL DEFAULT 0,
  sprint_total_planned_minutes INTEGER NOT NULL DEFAULT 0,
  sprint_total_actual_ms BIGINT NOT NULL DEFAULT 0,
  sara_suggestion_generated_count INTEGER NOT NULL DEFAULT 0,
  sara_suggestion_accepted_count INTEGER NOT NULL DEFAULT 0,
  sara_suggestion_rejected_count INTEGER NOT NULL DEFAULT 0,
  sara_suggestion_ignored_count INTEGER NOT NULL DEFAULT 0,
  permission_requested_count INTEGER NOT NULL DEFAULT 0,
  permission_approved_count INTEGER NOT NULL DEFAULT 0,
  permission_denied_count INTEGER NOT NULL DEFAULT 0,
  tool_execution_started_count INTEGER NOT NULL DEFAULT 0,
  tool_execution_completed_count INTEGER NOT NULL DEFAULT 0,
  tool_execution_failed_count INTEGER NOT NULL DEFAULT 0,
  open_task_count INTEGER NOT NULL DEFAULT 0,
  overdue_task_count INTEGER NOT NULL DEFAULT 0,
  blocked_task_count INTEGER NOT NULL DEFAULT 0,
  stale_task_count INTEGER NOT NULL DEFAULT 0,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  calculated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (tenant_id, workspace_id, user_id, hat_id, metric_date),
  CONSTRAINT daily_user_metrics_metadata_object CHECK (jsonb_typeof(metadata) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_daily_user_metrics_user_date
  ON daily_user_metrics (tenant_id, workspace_id, user_id, metric_date DESC);
CREATE INDEX IF NOT EXISTS idx_daily_user_metrics_workspace_date
  ON daily_user_metrics (tenant_id, workspace_id, metric_date DESC);
CREATE INDEX IF NOT EXISTS idx_daily_user_metrics_metadata_gin
  ON daily_user_metrics USING GIN (metadata);

CREATE TABLE IF NOT EXISTS object_behavior_profile (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID,
  hat_id UUID,
  object_type TEXT NOT NULL,
  object_id UUID NOT NULL,
  object_title TEXT,
  parent_object_type TEXT,
  parent_object_id UUID,
  first_seen_at TIMESTAMPTZ,
  last_touched_at TIMESTAMPTZ,
  last_state_change_at TIMESTAMPTZ,
  open_count INTEGER NOT NULL DEFAULT 0,
  view_count INTEGER NOT NULL DEFAULT 0,
  update_count INTEGER NOT NULL DEFAULT 0,
  total_view_duration_ms BIGINT NOT NULL DEFAULT 0,
  total_active_duration_ms BIGINT NOT NULL DEFAULT 0,
  total_idle_duration_ms BIGINT NOT NULL DEFAULT 0,
  completed_count INTEGER NOT NULL DEFAULT 0,
  postponed_count INTEGER NOT NULL DEFAULT 0,
  blocked_count INTEGER NOT NULL DEFAULT 0,
  unblocked_count INTEGER NOT NULL DEFAULT 0,
  reopened_count INTEGER NOT NULL DEFAULT 0,
  sprint_started_count INTEGER NOT NULL DEFAULT 0,
  sprint_completed_count INTEGER NOT NULL DEFAULT 0,
  sprint_abandoned_count INTEGER NOT NULL DEFAULT 0,
  sara_suggestion_count INTEGER NOT NULL DEFAULT 0,
  sara_suggestion_accepted_count INTEGER NOT NULL DEFAULT 0,
  sara_suggestion_rejected_count INTEGER NOT NULL DEFAULT 0,
  current_status TEXT,
  current_priority TEXT,
  current_category TEXT,
  known_friction_reason TEXT,
  recommended_support_level INTEGER,
  recommended_next_action TEXT,
  current_score_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  calculated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, workspace_id, object_type, object_id),
  CONSTRAINT object_behavior_profile_score_object CHECK (jsonb_typeof(current_score_summary) = 'object'),
  CONSTRAINT object_behavior_profile_metadata_object CHECK (jsonb_typeof(metadata) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_object_behavior_profile_object
  ON object_behavior_profile (tenant_id, workspace_id, object_type, object_id);
CREATE INDEX IF NOT EXISTS idx_object_behavior_profile_user_touched
  ON object_behavior_profile (tenant_id, workspace_id, user_id, last_touched_at DESC);
CREATE INDEX IF NOT EXISTS idx_object_behavior_profile_scores
  ON object_behavior_profile USING GIN (current_score_summary);
CREATE INDEX IF NOT EXISTS idx_object_behavior_profile_metadata_gin
  ON object_behavior_profile USING GIN (metadata);

CREATE TABLE IF NOT EXISTS object_behavior_scores (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  user_id UUID,
  hat_id UUID,
  object_type TEXT NOT NULL,
  object_id UUID NOT NULL,
  score_type TEXT NOT NULL,
  score_value NUMERIC(5,4) NOT NULL CHECK (score_value >= 0 AND score_value <= 1),
  score_version TEXT NOT NULL,
  score_evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  calculated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, workspace_id, object_type, object_id, score_type, score_version),
  CONSTRAINT object_behavior_scores_evidence_object CHECK (jsonb_typeof(score_evidence) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_object_behavior_scores_object
  ON object_behavior_scores (tenant_id, workspace_id, object_type, object_id);
CREATE INDEX IF NOT EXISTS idx_object_behavior_scores_type_value
  ON object_behavior_scores (tenant_id, workspace_id, score_type, score_value DESC);

CREATE TABLE IF NOT EXISTS aggregation_checkpoints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  worker_key TEXT NOT NULL,
  last_processed_event_created_at TIMESTAMPTZ,
  last_processed_event_id UUID,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, workspace_id, worker_key),
  CONSTRAINT aggregation_checkpoints_metadata_object CHECK (jsonb_typeof(metadata) = 'object')
);
`

export const down = `
DROP TABLE IF EXISTS aggregation_checkpoints;
DROP TABLE IF EXISTS object_behavior_scores;
DROP TABLE IF EXISTS object_behavior_profile;
DROP TABLE IF EXISTS daily_user_metrics;
DROP TABLE IF EXISTS object_relationships;
DROP TABLE IF EXISTS sprint;

ALTER TABLE task
  DROP COLUMN IF EXISTS last_support_rejected_at,
  DROP COLUMN IF EXISTS last_support_accepted_at,
  DROP COLUMN IF EXISTS last_support_offered_at,
  DROP COLUMN IF EXISTS last_friction_check_at,
  DROP COLUMN IF EXISTS next_action,
  DROP COLUMN IF EXISTS definition_of_done,
  DROP COLUMN IF EXISTS follow_up_at,
  DROP COLUMN IF EXISTS waiting_since,
  DROP COLUMN IF EXISTS waiting_for_person_name,
  DROP COLUMN IF EXISTS waiting_for_object_id,
  DROP COLUMN IF EXISTS waiting_for_object_type,
  DROP COLUMN IF EXISTS blocked_by_text,
  DROP COLUMN IF EXISTS blocked_reason,
  DROP COLUMN IF EXISTS friction_reason_details,
  DROP COLUMN IF EXISTS friction_source,
  DROP COLUMN IF EXISTS friction_reason,
  DROP COLUMN IF EXISTS support_source,
  DROP COLUMN IF EXISTS support_level,
  DROP COLUMN IF EXISTS emotional_friction,
  DROP COLUMN IF EXISTS cognitive_load,
  DROP COLUMN IF EXISTS energy_required;

ALTER TABLE initiative_goal
  DROP COLUMN IF EXISTS mission_energy_profile,
  DROP COLUMN IF EXISTS mission_support_mode,
  DROP COLUMN IF EXISTS mission_next_move,
  DROP COLUMN IF EXISTS mission_success_criteria,
  DROP COLUMN IF EXISTS mission_statement,
  DROP COLUMN IF EXISTS mission_title;

ALTER TABLE initiative
  DROP COLUMN IF EXISTS mission_energy_profile,
  DROP COLUMN IF EXISTS mission_support_mode,
  DROP COLUMN IF EXISTS mission_success_criteria,
  DROP COLUMN IF EXISTS mission_statement,
  DROP COLUMN IF EXISTS mission_title;
`
