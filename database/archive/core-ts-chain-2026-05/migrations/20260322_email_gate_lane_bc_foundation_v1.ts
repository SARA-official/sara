/**
 * Migration: Email Gate Parallel Build - Lane B and Lane C foundation (v1)
 *
 * Upgrades the placeholder semantic/topic tables to the richer Lane B / Lane C
 * contract without touching Lane A data.
 */

export const up = `
ALTER TABLE email_semantic
  DROP CONSTRAINT IF EXISTS email_semantic_semantic_status_check,
  DROP CONSTRAINT IF EXISTS email_semantic_cluster_status_check;

ALTER TABLE topic_model_version
  DROP CONSTRAINT IF EXISTS topic_model_version_status_check;

ALTER TABLE topic_cluster
  DROP CONSTRAINT IF EXISTS topic_cluster_cluster_status_check;

ALTER TABLE hat_definition_version
  DROP CONSTRAINT IF EXISTS hat_definition_version_status_check;

ALTER TABLE email_semantic
  ADD COLUMN IF NOT EXISTS embedding_version TEXT,
  ADD COLUMN IF NOT EXISTS semantic_relevance_formula_version TEXT,
  ADD COLUMN IF NOT EXISTS semantic_relevance_components_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS hat_scores_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS semantic_tags_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS assigned_cluster_uuid TEXT,
  ADD COLUMN IF NOT EXISTS cluster_similarity DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS threshold_used DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS topic_model_version_id UUID REFERENCES topic_model_version(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS route_decision TEXT,
  ADD COLUMN IF NOT EXISTS promoted_to_knowledge BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE topic_model_version
  ADD COLUMN IF NOT EXISTS readiness_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS validation_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS corpus_stats_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS thresholds_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_job_id TEXT,
  ADD COLUMN IF NOT EXISTS error_json JSONB;

ALTER TABLE topic_cluster
  ADD COLUMN IF NOT EXISTS cluster_uuid TEXT,
  ADD COLUMN IF NOT EXISTS keywords_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS thresholds_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS similarity_p10 DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS similarity_p50 DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS similarity_p90 DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ;

ALTER TABLE hat_definition_version
  ADD COLUMN IF NOT EXISTS text_projection TEXT,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS activated_at TIMESTAMPTZ;

ALTER TABLE hat_prototype_embedding
  ADD COLUMN IF NOT EXISTS provider_version TEXT,
  ADD COLUMN IF NOT EXISTS source_text TEXT,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS activated_at TIMESTAMPTZ;

UPDATE email_semantic
SET semantic_status = CASE semantic_status
  WHEN 'completed' THEN 'complete'
  WHEN 'failed' THEN 'unavailable'
  WHEN 'processing' THEN 'pending_retry'
  ELSE semantic_status
END
WHERE semantic_status IN ('completed', 'failed', 'processing');

UPDATE email_semantic
SET cluster_status = CASE cluster_status
  WHEN 'clustered' THEN 'assigned'
  WHEN 'unclustered' THEN 'unknown'
  WHEN 'failed' THEN 'unavailable'
  WHEN 'pending' THEN 'uninitialized'
  ELSE cluster_status
END
WHERE cluster_status IN ('clustered', 'unclustered', 'failed', 'pending');

UPDATE topic_model_version
SET status = CASE status
  WHEN 'active' THEN 'published'
  ELSE status
END
WHERE status IN ('active', 'draft', 'archived');

UPDATE topic_cluster
SET cluster_status = CASE cluster_status
  WHEN 'active' THEN 'published'
  ELSE cluster_status
END
WHERE cluster_status IN ('draft', 'active', 'archived');

UPDATE hat_definition_version
SET status = CASE status
  WHEN 'active' THEN 'published'
  ELSE status
END
WHERE status IN ('draft', 'active', 'archived');

ALTER TABLE email_semantic
  ALTER COLUMN semantic_status SET DEFAULT 'pending',
  ALTER COLUMN cluster_status SET DEFAULT 'uninitialized';

ALTER TABLE email_semantic
  ADD CONSTRAINT email_semantic_semantic_status_check
  CHECK (semantic_status IN ('pending', 'complete', 'pending_retry', 'unavailable', 'skipped'));

ALTER TABLE email_semantic
  ADD CONSTRAINT email_semantic_cluster_status_check
  CHECK (cluster_status IN ('uninitialized', 'assigned', 'unknown', 'unavailable', 'skipped'));

ALTER TABLE topic_model_version
  ALTER COLUMN status SET DEFAULT 'draft';

ALTER TABLE topic_model_version
  ADD CONSTRAINT topic_model_version_status_check
  CHECK (status IN ('draft', 'validating', 'published', 'archived', 'failed'));

ALTER TABLE topic_cluster
  ALTER COLUMN cluster_status SET DEFAULT 'draft';

ALTER TABLE topic_cluster
  ADD CONSTRAINT topic_cluster_cluster_status_check
  CHECK (cluster_status IN ('draft', 'published', 'archived'));

ALTER TABLE hat_definition_version
  ALTER COLUMN status SET DEFAULT 'draft';

ALTER TABLE hat_definition_version
  ADD CONSTRAINT hat_definition_version_status_check
  CHECK (status IN ('draft', 'published', 'archived'));

CREATE INDEX IF NOT EXISTS idx_email_semantic_tenant_processed
  ON email_semantic (tenant_id, processed_at DESC);

CREATE INDEX IF NOT EXISTS idx_email_semantic_tenant_route
  ON email_semantic (tenant_id, route_decision, processed_at DESC);

CREATE INDEX IF NOT EXISTS idx_email_semantic_tenant_status
  ON email_semantic (tenant_id, semantic_status, cluster_status, processed_at DESC);

CREATE INDEX IF NOT EXISTS idx_topic_model_version_tenant_status
  ON topic_model_version (tenant_id, status, published_at DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_topic_cluster_tenant_model
  ON topic_cluster (tenant_id, topic_model_version_id, cluster_status);

CREATE INDEX IF NOT EXISTS idx_hat_definition_version_tenant_hat_active
  ON hat_definition_version (tenant_id, hat_id, is_active, activated_at DESC);

CREATE INDEX IF NOT EXISTS idx_hat_prototype_embedding_tenant_hat_active
  ON hat_prototype_embedding (tenant_id, hat_id, is_active, activated_at DESC, created_at DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_hat_prototype_embedding_tenant_hat_active;
DROP INDEX IF EXISTS idx_hat_definition_version_tenant_hat_active;
DROP INDEX IF EXISTS idx_topic_cluster_tenant_model;
DROP INDEX IF EXISTS idx_topic_model_version_tenant_status;
DROP INDEX IF EXISTS idx_email_semantic_tenant_status;
DROP INDEX IF EXISTS idx_email_semantic_tenant_route;
DROP INDEX IF EXISTS idx_email_semantic_tenant_processed;

ALTER TABLE hat_definition_version DROP CONSTRAINT IF EXISTS hat_definition_version_status_check;
ALTER TABLE topic_cluster DROP CONSTRAINT IF EXISTS topic_cluster_cluster_status_check;
ALTER TABLE topic_model_version DROP CONSTRAINT IF EXISTS topic_model_version_status_check;
ALTER TABLE email_semantic DROP CONSTRAINT IF EXISTS email_semantic_cluster_status_check;
ALTER TABLE email_semantic DROP CONSTRAINT IF EXISTS email_semantic_semantic_status_check;

ALTER TABLE hat_prototype_embedding
  DROP COLUMN IF EXISTS activated_at,
  DROP COLUMN IF EXISTS is_active,
  DROP COLUMN IF EXISTS source_text,
  DROP COLUMN IF EXISTS provider_version;

ALTER TABLE hat_definition_version
  DROP COLUMN IF EXISTS activated_at,
  DROP COLUMN IF EXISTS is_active,
  DROP COLUMN IF EXISTS text_projection;

ALTER TABLE topic_cluster
  DROP COLUMN IF EXISTS published_at,
  DROP COLUMN IF EXISTS similarity_p90,
  DROP COLUMN IF EXISTS similarity_p50,
  DROP COLUMN IF EXISTS similarity_p10,
  DROP COLUMN IF EXISTS thresholds_json,
  DROP COLUMN IF EXISTS keywords_json,
  DROP COLUMN IF EXISTS cluster_uuid;

ALTER TABLE topic_model_version
  DROP COLUMN IF EXISTS error_json,
  DROP COLUMN IF EXISTS last_job_id,
  DROP COLUMN IF EXISTS archived_at,
  DROP COLUMN IF EXISTS published_at,
  DROP COLUMN IF EXISTS thresholds_json,
  DROP COLUMN IF EXISTS corpus_stats_json,
  DROP COLUMN IF EXISTS validation_json,
  DROP COLUMN IF EXISTS readiness_json;

ALTER TABLE email_semantic
  DROP COLUMN IF EXISTS promoted_to_knowledge,
  DROP COLUMN IF EXISTS route_decision,
  DROP COLUMN IF EXISTS topic_model_version_id,
  DROP COLUMN IF EXISTS threshold_used,
  DROP COLUMN IF EXISTS cluster_similarity,
  DROP COLUMN IF EXISTS assigned_cluster_uuid,
  DROP COLUMN IF EXISTS semantic_tags_json,
  DROP COLUMN IF EXISTS hat_scores_json,
  DROP COLUMN IF EXISTS semantic_relevance_components_json,
  DROP COLUMN IF EXISTS semantic_relevance_formula_version,
  DROP COLUMN IF EXISTS embedding_version;

ALTER TABLE email_semantic
  ALTER COLUMN semantic_status SET DEFAULT 'pending',
  ALTER COLUMN cluster_status SET DEFAULT 'pending';

ALTER TABLE email_semantic
  ADD CONSTRAINT email_semantic_semantic_status_check
  CHECK (semantic_status IN ('pending', 'processing', 'completed', 'failed', 'skipped'));

ALTER TABLE email_semantic
  ADD CONSTRAINT email_semantic_cluster_status_check
  CHECK (cluster_status IN ('pending', 'clustered', 'unclustered', 'failed', 'skipped'));

ALTER TABLE topic_model_version
  ALTER COLUMN status SET DEFAULT 'draft';

ALTER TABLE topic_model_version
  ADD CONSTRAINT topic_model_version_status_check
  CHECK (status IN ('draft', 'active', 'archived'));

ALTER TABLE topic_cluster
  ALTER COLUMN cluster_status SET DEFAULT 'draft';

ALTER TABLE topic_cluster
  ADD CONSTRAINT topic_cluster_cluster_status_check
  CHECK (cluster_status IN ('draft', 'active', 'archived'));

ALTER TABLE hat_definition_version
  ALTER COLUMN status SET DEFAULT 'draft';

ALTER TABLE hat_definition_version
  ADD CONSTRAINT hat_definition_version_status_check
  CHECK (status IN ('draft', 'active', 'archived'));
`
