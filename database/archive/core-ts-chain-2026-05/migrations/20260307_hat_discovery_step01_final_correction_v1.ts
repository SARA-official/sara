/**
 * Final correction fields for Step 0 + Step 1 hat discovery.
 */

export const up = `
ALTER TABLE hat_discovery_bundle
  ADD COLUMN IF NOT EXISTS bundle_type TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS sender_reputation_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS infra_penalty_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS automation_ratio NUMERIC(8,4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS one_way_ratio NUMERIC(8,4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS template_similarity_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS domain_role_class TEXT NOT NULL DEFAULT 'ambiguous',
  ADD COLUMN IF NOT EXISTS sender_role_class TEXT NOT NULL DEFAULT 'ambiguous',
  ADD COLUMN IF NOT EXISTS outbound_partner_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS relationship_density_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS human_counterparty_count INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS replied_counterparty_count INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS recurring_counterparty_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS co_participant_density NUMERIC(8,4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS thread_reply_pair_count INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS retention_reasons_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS suspicion_flags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS likely_real_work_bundle BOOLEAN NULL,
  ADD COLUMN IF NOT EXISTS ai_bundle_adjudication_json JSONB NULL;

ALTER TABLE hat_discovery_candidate
  ADD COLUMN IF NOT EXISTS candidate_quality_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS relationship_coherence_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS anchor_stability_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS temporal_coherence_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS automation_contamination_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS existing_hat_alignment_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS ambiguity_level TEXT NOT NULL DEFAULT 'low',
  ADD COLUMN IF NOT EXISTS name_quality TEXT NOT NULL DEFAULT 'weak',
  ADD COLUMN IF NOT EXISTS naming_source TEXT NOT NULL DEFAULT 'fallback',
  ADD COLUMN IF NOT EXISTS genericity_warning BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS overlapping_existing_hat_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS residual_reason_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS communication_community_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS seed_type TEXT NOT NULL DEFAULT 'residual',
  ADD COLUMN IF NOT EXISTS primary_support_view TEXT NOT NULL DEFAULT 'graph',
  ADD COLUMN IF NOT EXISTS dominant_domain_ratio NUMERIC(8,4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS dominant_counterparty_ratio NUMERIC(8,4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS outbound_continuity_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS graph_node_count INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS graph_edge_count_proxy NUMERIC(8,4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS organizational_owner_candidate TEXT NULL,
  ADD COLUMN IF NOT EXISTS organizational_owner_confidence NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS suspicion_class TEXT NULL,
  ADD COLUMN IF NOT EXISTS shared_counterparty_overlap_score NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS multi_hat_support_notes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS ai_candidate_adjudication_json JSONB NULL,
  ADD COLUMN IF NOT EXISTS ai_owner_extraction_json JSONB NULL,
  ADD COLUMN IF NOT EXISTS suppression_notes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS contamination_notes_json JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_hat_discovery_bundle_type
  ON hat_discovery_bundle (run_id, bundle_type, retained_for_discovery);

CREATE INDEX IF NOT EXISTS idx_hat_discovery_bundle_relationship
  ON hat_discovery_bundle (run_id, relationship_density_score DESC, outbound_partner_score DESC);

CREATE INDEX IF NOT EXISTS idx_hat_discovery_bundle_suspicion
  ON hat_discovery_bundle (run_id, retained_for_discovery, likely_real_work_bundle);

CREATE INDEX IF NOT EXISTS idx_hat_discovery_candidate_quality
  ON hat_discovery_candidate (run_id, candidate_quality_score DESC, confidence_band);

CREATE INDEX IF NOT EXISTS idx_hat_discovery_candidate_community
  ON hat_discovery_candidate (run_id, communication_community_score DESC, candidate_quality_score DESC);

CREATE INDEX IF NOT EXISTS idx_hat_discovery_candidate_owner
  ON hat_discovery_candidate (run_id, organizational_owner_confidence DESC, candidate_quality_score DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_hat_discovery_candidate_owner;
DROP INDEX IF EXISTS idx_hat_discovery_candidate_community;
DROP INDEX IF EXISTS idx_hat_discovery_candidate_quality;
DROP INDEX IF EXISTS idx_hat_discovery_bundle_suspicion;
DROP INDEX IF EXISTS idx_hat_discovery_bundle_relationship;
DROP INDEX IF EXISTS idx_hat_discovery_bundle_type;

ALTER TABLE hat_discovery_candidate
  DROP COLUMN IF EXISTS ai_owner_extraction_json,
  DROP COLUMN IF EXISTS ai_candidate_adjudication_json,
  DROP COLUMN IF EXISTS multi_hat_support_notes_json,
  DROP COLUMN IF EXISTS shared_counterparty_overlap_score,
  DROP COLUMN IF EXISTS suspicion_class,
  DROP COLUMN IF EXISTS organizational_owner_confidence,
  DROP COLUMN IF EXISTS organizational_owner_candidate,
  DROP COLUMN IF EXISTS contamination_notes_json,
  DROP COLUMN IF EXISTS suppression_notes_json,
  DROP COLUMN IF EXISTS graph_edge_count_proxy,
  DROP COLUMN IF EXISTS graph_node_count,
  DROP COLUMN IF EXISTS outbound_continuity_score,
  DROP COLUMN IF EXISTS dominant_counterparty_ratio,
  DROP COLUMN IF EXISTS dominant_domain_ratio,
  DROP COLUMN IF EXISTS primary_support_view,
  DROP COLUMN IF EXISTS seed_type,
  DROP COLUMN IF EXISTS communication_community_score,
  DROP COLUMN IF EXISTS residual_reason_json,
  DROP COLUMN IF EXISTS overlapping_existing_hat_ids_json,
  DROP COLUMN IF EXISTS genericity_warning,
  DROP COLUMN IF EXISTS naming_source,
  DROP COLUMN IF EXISTS name_quality,
  DROP COLUMN IF EXISTS ambiguity_level,
  DROP COLUMN IF EXISTS existing_hat_alignment_score,
  DROP COLUMN IF EXISTS automation_contamination_score,
  DROP COLUMN IF EXISTS temporal_coherence_score,
  DROP COLUMN IF EXISTS anchor_stability_score,
  DROP COLUMN IF EXISTS relationship_coherence_score,
  DROP COLUMN IF EXISTS candidate_quality_score;

ALTER TABLE hat_discovery_bundle
  DROP COLUMN IF EXISTS ai_bundle_adjudication_json,
  DROP COLUMN IF EXISTS likely_real_work_bundle,
  DROP COLUMN IF EXISTS suspicion_flags_json,
  DROP COLUMN IF EXISTS retention_reasons_json,
  DROP COLUMN IF EXISTS thread_reply_pair_count,
  DROP COLUMN IF EXISTS co_participant_density,
  DROP COLUMN IF EXISTS recurring_counterparty_score,
  DROP COLUMN IF EXISTS replied_counterparty_count,
  DROP COLUMN IF EXISTS human_counterparty_count,
  DROP COLUMN IF EXISTS relationship_density_score,
  DROP COLUMN IF EXISTS outbound_partner_score,
  DROP COLUMN IF EXISTS sender_role_class,
  DROP COLUMN IF EXISTS domain_role_class,
  DROP COLUMN IF EXISTS template_similarity_score,
  DROP COLUMN IF EXISTS one_way_ratio,
  DROP COLUMN IF EXISTS automation_ratio,
  DROP COLUMN IF EXISTS infra_penalty_score,
  DROP COLUMN IF EXISTS sender_reputation_score,
  DROP COLUMN IF EXISTS bundle_type;
`
