-- 20.7 S1: remove only the 43 indexes in drop-list-S1-20261116.csv.
-- Source: internal notes
-- 19 unused btree indexes (148.3 MiB): 0 scans including all partitions.
-- Counting since at least 2026-10-22 12:17Z (22.10.2026 12:17Z), more than 14 days.
-- OID age boundary: 2543179 (2.543.179), atomic_unit_object_link_object, created
-- 2026-11-02 23:44Z; all 19 unused candidates have OID <= 1293514.
-- 24 duplicate non-unique btree indexes (14.8 MiB): their unique twins remain.
-- No primary, unique, constraint-backed or non-btree index is removed.
-- No row, function, policy or grant changes.
--
-- Before apply, the maintainer rechecks Q2 from the source RESULT.md: unused
-- candidates still have 0 scans across all partitions; duplicate twins exist.
-- Before the production release, repeat the read-only check on supabase_db_web.
-- The maintainer drops each ordinary index CONCURRENTLY before Flyway records
-- these IF EXISTS statements. idx_activity_events_type_time is partitioned:
-- DROP INDEX CONCURRENTLY is unsupported, so drop it with lock_timeout='2s'.
-- Flyway runs in a transaction; the timeout below bounds any remaining locks.
--
-- Rollback definitions from the CSV (pg_get_indexdef), as a new migration or
-- an operator pre-step outside Flyway when using CONCURRENTLY.
-- Partitioned idx_activity_events_type_time is the exception: its reference
-- definition below needs a non-concurrent parent CREATE and partition rebuild/
-- attachment; ON ONLY alone does not restore its partition indexes.
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS artifact_revision_recent_idx ON public.artifact_revision USING btree (tenant_id, artifact_id, revision_number DESC);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS artifact_output_revision_idx ON public.artifact_output USING btree (tenant_id, revision_id, format, role);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_account_deletion_requests_user_id ON public.account_deletion_requests USING btree (user_id);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_agent_steps_run_step ON public.agent_steps USING btree (run_id, step_number DESC);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_asset_versions_asset_created ON public.asset_versions USING btree (asset_id, version_number DESC);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_atomic_unit_governed_action_transition_latest ON public.atomic_unit_governed_action_transition USING btree (tenant_id, action_id, transition_sequence DESC);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_atomic_unit_legacy_retirement_latest ON public.atomic_unit_legacy_retirement_transition USING btree (tenant_id, scope_hash, revision DESC);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_board_view_board ON public.board_view USING btree (tenant_id, board_id, key);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_calendar_settings_user ON public.calendar_settings USING btree (tenant_id, user_id);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_hat_filter_profile_tenant_hat ON public.hat_filter_profile USING btree (tenant_id, hat_id);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_hat_research_stage_tenant_run ON public.hat_research_stage USING btree (tenant_id, automation_run_id, stage_key);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_integration_sync_profile_lookup ON public.integration_sync_profile USING btree (tenant_id, user_id, provider);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_note_versions_tenant_note ON public.note_versions USING btree (tenant_id, note_id, version_number DESC);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_object_behavior_profile_object ON public.object_behavior_profile USING btree (tenant_id, workspace_id, object_type, object_id);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_object_ref_tenant_type_object ON public.object_ref USING btree (tenant_id, object_type, object_id);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_prepared_calendar_series_scope ON public.prepared_calendar_series_brief USING btree (tenant_id, user_id, series_key);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_routing_workbench_skill_tenant_key ON public.routing_workbench_skill USING btree (tenant_id, key, version DESC);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_taskslab_policy_tenant_agent ON public.taskslab_policy USING btree (tenant_id, agent_id);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_taskslab_policy_version_policy_version ON public.taskslab_policy_version USING btree (taskslab_policy_id, version DESC);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tenant_name ON public.tenant USING btree (name);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tenant_invitations_token_hash ON public.tenant_invitations USING btree (token_hash);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_uconnector_resource_connection ON public.uconnector_resource USING btree (tenant_id, connection_id, resource_key);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_uconnector_resource_activation_connection ON public.uconnector_resource_activation USING btree (tenant_id, connection_id, resource_key);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_user_preferences_user_id ON public.user_preferences USING btree (user_id);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_activity_events_type_time ON ONLY public.activity_events USING btree (workspace_id, event_type, occurred_at DESC);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_object_ref_source_external ON public.object_ref USING btree (tenant_id, source_provider, source_external_id) WHERE (source_external_id IS NOT NULL);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_prepared_object_requirement_readiness ON public.prepared_object_requirement USING btree (tenant_id, readiness_status, priority_class, evaluated_at) WHERE ((is_current = true) AND (readiness_status <> 'ready'::text));
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ai_knowledge_evidence_tenant_source ON public.ai_knowledge_evidence USING btree (tenant_id, source_entity_type, source_entity_id);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_message_provider_thread_id ON public.email_message USING btree (provider_thread_id);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS source_text_segment_hash_idx ON public.source_text_segment USING btree (tenant_id, text_hash);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS prepared_object_field_value_text_idx ON public.prepared_object_field USING btree (tenant_id, field_key, value_text) WHERE (value_text IS NOT NULL);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS object_source_current_idx ON public.object_source USING btree (tenant_id, object_ref_id, is_current) WHERE (is_current = true);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS prepared_object_field_value_number_idx ON public.prepared_object_field USING btree (tenant_id, field_key, value_number) WHERE (value_number IS NOT NULL);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_message_rspamd_scanned_at ON public.email_message USING btree (tenant_id, rspamd_scanned_at DESC NULLS LAST) WHERE ((deleted_at IS NULL) AND (sync_state = 'active'::sync_state_enum));
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_prepared_source_chain_edge_refs ON public.prepared_source_chain_edge USING btree (tenant_id, from_ref, to_ref);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_hat_discovery_bundle_relationship ON public.hat_discovery_bundle USING btree (run_id, relationship_density_score DESC, outbound_partner_score DESC);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_hat_discovery_bundle_run_relevance ON public.hat_discovery_bundle USING btree (run_id, retained_for_discovery, bundle_relevance_score DESC);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS source_text_segment_page_idx ON public.source_text_segment USING btree (tenant_id, object_ref_id, page_number);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS prepared_object_field_value_datetime_idx ON public.prepared_object_field USING btree (tenant_id, field_key, value_datetime) WHERE (value_datetime IS NOT NULL);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_participant_graph_edge_tenant_last_interaction ON public.participant_graph_edge USING btree (tenant_id, last_interaction_at DESC);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_prepared_object_requirement_source_processing ON public.prepared_object_requirement USING btree (tenant_id, object_ref_id, source_version, processing_revision, generation_number DESC) WHERE (source_version IS NOT NULL);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_asset_versions_content_fingerprint ON public.asset_versions USING btree (checksum, size_bytes) INCLUDE (id, asset_id, version_number, mime, status) WHERE ((checksum IS NOT NULL) AND (deleted_at IS NULL));
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_hat_discovery_bundle_thread ON public.hat_discovery_bundle USING btree (thread_id);

SET LOCAL lock_timeout='2s';

-- Duplicate copies; the unique twins remain.
DROP INDEX IF EXISTS public.artifact_revision_recent_idx;
DROP INDEX IF EXISTS public.artifact_output_revision_idx;
DROP INDEX IF EXISTS public.idx_account_deletion_requests_user_id;
DROP INDEX IF EXISTS public.idx_agent_steps_run_step;
DROP INDEX IF EXISTS public.idx_asset_versions_asset_created;
DROP INDEX IF EXISTS public.idx_atomic_unit_governed_action_transition_latest;
DROP INDEX IF EXISTS public.idx_atomic_unit_legacy_retirement_latest;
DROP INDEX IF EXISTS public.idx_board_view_board;
DROP INDEX IF EXISTS public.idx_calendar_settings_user;
DROP INDEX IF EXISTS public.idx_hat_filter_profile_tenant_hat;
DROP INDEX IF EXISTS public.idx_hat_research_stage_tenant_run;
DROP INDEX IF EXISTS public.idx_integration_sync_profile_lookup;
DROP INDEX IF EXISTS public.idx_note_versions_tenant_note;
DROP INDEX IF EXISTS public.idx_object_behavior_profile_object;
DROP INDEX IF EXISTS public.idx_object_ref_tenant_type_object;
DROP INDEX IF EXISTS public.idx_prepared_calendar_series_scope;
DROP INDEX IF EXISTS public.idx_routing_workbench_skill_tenant_key;
DROP INDEX IF EXISTS public.idx_taskslab_policy_tenant_agent;
DROP INDEX IF EXISTS public.idx_taskslab_policy_version_policy_version;
DROP INDEX IF EXISTS public.idx_tenant_name;
DROP INDEX IF EXISTS public.idx_tenant_invitations_token_hash;
DROP INDEX IF EXISTS public.idx_uconnector_resource_connection;
DROP INDEX IF EXISTS public.idx_uconnector_resource_activation_connection;
DROP INDEX IF EXISTS public.idx_user_preferences_user_id;

-- Unused for more than 14 days, including partition scans.
DROP INDEX IF EXISTS public.idx_activity_events_type_time;
DROP INDEX IF EXISTS public.idx_object_ref_source_external;
DROP INDEX IF EXISTS public.idx_prepared_object_requirement_readiness;
DROP INDEX IF EXISTS public.idx_ai_knowledge_evidence_tenant_source;
DROP INDEX IF EXISTS public.idx_email_message_provider_thread_id;
DROP INDEX IF EXISTS public.source_text_segment_hash_idx;
DROP INDEX IF EXISTS public.prepared_object_field_value_text_idx;
DROP INDEX IF EXISTS public.object_source_current_idx;
DROP INDEX IF EXISTS public.prepared_object_field_value_number_idx;
DROP INDEX IF EXISTS public.idx_email_message_rspamd_scanned_at;
DROP INDEX IF EXISTS public.idx_prepared_source_chain_edge_refs;
DROP INDEX IF EXISTS public.idx_hat_discovery_bundle_relationship;
DROP INDEX IF EXISTS public.idx_hat_discovery_bundle_run_relevance;
DROP INDEX IF EXISTS public.source_text_segment_page_idx;
DROP INDEX IF EXISTS public.prepared_object_field_value_datetime_idx;
DROP INDEX IF EXISTS public.idx_participant_graph_edge_tenant_last_interaction;
DROP INDEX IF EXISTS public.idx_prepared_object_requirement_source_processing;
DROP INDEX IF EXISTS public.idx_asset_versions_content_fingerprint;
DROP INDEX IF EXISTS public.idx_hat_discovery_bundle_thread;
