-- An internal task rollback: restore the original Demo policy expressions.
BEGIN;
SET LOCAL search_path TO pg_catalog, public, pg_temp;

ALTER POLICY sara_app_tenant_isolation ON public.action_log
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.activity_event_ingest_key
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_insert ON public.activity_event_quality_attempt
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.activity_event_quality_attempt
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.activity_events
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.activity_events_default
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.activity_events_y2026m04
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.activity_events_y2026m05
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.activity_events_y2026m06
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.activity_events_y2026m07
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.activity_events_y2026m08
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.activity_events_y2026m09
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.activity_events_y2026m10
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.activity_events_y2026m11
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.activity_events_y2026m12
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.activity_events_y2027m01
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.activity_events_y2027m02
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.activity_events_y2027m03
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.activity_events_y2027m04
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.activity_events_y2027m05
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.activity_events_y2027m06
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.agent
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.agent_coordination_message
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.agent_coordination_message_reply_wait
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.agent_events
  USING ((EXISTS ( SELECT 1
   FROM agent_runs parent
  WHERE ((parent.id = agent_events.run_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM agent_runs parent
  WHERE ((parent.id = agent_events.run_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.agent_model_config
  USING ((EXISTS ( SELECT 1
   FROM agent parent
  WHERE ((parent.id = agent_model_config.agent_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM agent parent
  WHERE ((parent.id = agent_model_config.agent_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.agent_runs
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.agent_session
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.agent_session_ask
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.agent_session_context_block
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.agent_session_context_block_archive
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.agent_session_event
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.agent_session_pending_event
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY agent_session_progress_event_sara_app_insert ON public.agent_session_progress_event
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY agent_session_progress_event_sara_app_select ON public.agent_session_progress_event
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY agent_session_progress_event_archive_sara_app_select ON public.agent_session_progress_event_archive
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.agent_session_run
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.agent_session_step
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.agent_session_wait
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.agent_steps
  USING ((EXISTS ( SELECT 1
   FROM agent_runs parent
  WHERE ((parent.id = agent_steps.run_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM agent_runs parent
  WHERE ((parent.id = agent_steps.run_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.agent_team_membership
  USING ((EXISTS ( SELECT 1
   FROM team_config parent
  WHERE ((parent.id = agent_team_membership.team_config_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM team_config parent
  WHERE ((parent.id = agent_team_membership.team_config_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.agent_todos
  USING ((EXISTS ( SELECT 1
   FROM agent_runs parent
  WHERE ((parent.id = agent_todos.run_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM agent_runs parent
  WHERE ((parent.id = agent_todos.run_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.agent_tool_mutation_repair
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.agent_user_override
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.aggregation_checkpoints
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.ai_call_trace
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.ai_embedding_registry
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.ai_employee_task_trigger
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.ai_knowledge_embedding
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.ai_knowledge_embedding_batch
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.ai_knowledge_embedding_batch_item
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.ai_knowledge_embedding_batch_segment
  USING ((EXISTS ( SELECT 1
   FROM ai_knowledge_embedding_batch parent
  WHERE ((parent.id = ai_knowledge_embedding_batch_segment.embedding_batch_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM ai_knowledge_embedding_batch parent
  WHERE ((parent.id = ai_knowledge_embedding_batch_segment.embedding_batch_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.ai_knowledge_evidence
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.ai_knowledge_job
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY ai_knowledge_job_archive_sara_app_select ON public.ai_knowledge_job_archive
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.ai_knowledge_link
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.ai_knowledge_record
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.ai_policy
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.ai_proposal
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.ai_retrieval_trace
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.ai_runtime_profile
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.ai_runtime_profile_binding
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.ai_suggestion
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.ai_tool_call_trace
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.artifact_instance
  USING ((app_can_access_tenant(tenant_id) AND (owner_user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (owner_user_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.artifact_output
  USING ((EXISTS ( SELECT 1
   FROM (artifact_revision parent_revision
     JOIN artifact_instance parent_instance ON (((parent_instance.tenant_id = parent_revision.tenant_id) AND (parent_instance.id = parent_revision.artifact_id))))
  WHERE ((parent_revision.tenant_id = artifact_output.tenant_id) AND (parent_revision.id = artifact_output.revision_id) AND app_can_access_tenant(parent_instance.tenant_id) AND (parent_instance.owner_user_id = app_current_user_id())))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM (artifact_revision parent_revision
     JOIN artifact_instance parent_instance ON (((parent_instance.tenant_id = parent_revision.tenant_id) AND (parent_instance.id = parent_revision.artifact_id))))
  WHERE ((parent_revision.tenant_id = artifact_output.tenant_id) AND (parent_revision.id = artifact_output.revision_id) AND app_can_access_tenant(parent_instance.tenant_id) AND (parent_instance.owner_user_id = app_current_user_id())))));

ALTER POLICY sara_app_tenant_isolation ON public.artifact_relation
  USING ((((from_kind <> 'artifact_revision'::text) OR (EXISTS ( SELECT 1
   FROM (artifact_revision anchor_revision
     JOIN artifact_instance anchor_instance ON (((anchor_instance.tenant_id = anchor_revision.tenant_id) AND (anchor_instance.id = anchor_revision.artifact_id))))
  WHERE ((anchor_revision.tenant_id = artifact_relation.tenant_id) AND (anchor_revision.id = artifact_relation.from_id) AND app_can_access_tenant(anchor_instance.tenant_id) AND (anchor_instance.owner_user_id = app_current_user_id()))))) AND ((to_kind <> 'artifact_revision'::text) OR (EXISTS ( SELECT 1
   FROM (artifact_revision anchor_revision
     JOIN artifact_instance anchor_instance ON (((anchor_instance.tenant_id = anchor_revision.tenant_id) AND (anchor_instance.id = anchor_revision.artifact_id))))
  WHERE ((anchor_revision.tenant_id = artifact_relation.tenant_id) AND (anchor_revision.id = artifact_relation.to_id) AND app_can_access_tenant(anchor_instance.tenant_id) AND (anchor_instance.owner_user_id = app_current_user_id())))))))
  WITH CHECK ((((from_kind <> 'artifact_revision'::text) OR (EXISTS ( SELECT 1
   FROM (artifact_revision anchor_revision
     JOIN artifact_instance anchor_instance ON (((anchor_instance.tenant_id = anchor_revision.tenant_id) AND (anchor_instance.id = anchor_revision.artifact_id))))
  WHERE ((anchor_revision.tenant_id = artifact_relation.tenant_id) AND (anchor_revision.id = artifact_relation.from_id) AND app_can_access_tenant(anchor_instance.tenant_id) AND (anchor_instance.owner_user_id = app_current_user_id()))))) AND ((to_kind <> 'artifact_revision'::text) OR (EXISTS ( SELECT 1
   FROM (artifact_revision anchor_revision
     JOIN artifact_instance anchor_instance ON (((anchor_instance.tenant_id = anchor_revision.tenant_id) AND (anchor_instance.id = anchor_revision.artifact_id))))
  WHERE ((anchor_revision.tenant_id = artifact_relation.tenant_id) AND (anchor_revision.id = artifact_relation.to_id) AND app_can_access_tenant(anchor_instance.tenant_id) AND (anchor_instance.owner_user_id = app_current_user_id())))))));

ALTER POLICY sara_app_tenant_isolation ON public.artifact_render_operation
  USING ((EXISTS ( SELECT 1
   FROM artifact_instance parent_instance
  WHERE ((parent_instance.tenant_id = artifact_render_operation.tenant_id) AND (parent_instance.id = artifact_render_operation.artifact_id) AND app_can_access_tenant(parent_instance.tenant_id) AND (parent_instance.owner_user_id = app_current_user_id())))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM artifact_instance parent_instance
  WHERE ((parent_instance.tenant_id = artifact_render_operation.tenant_id) AND (parent_instance.id = artifact_render_operation.artifact_id) AND app_can_access_tenant(parent_instance.tenant_id) AND (parent_instance.owner_user_id = app_current_user_id())))));

ALTER POLICY sara_app_tenant_isolation ON public.artifact_revision
  USING ((EXISTS ( SELECT 1
   FROM artifact_instance parent_instance
  WHERE ((parent_instance.tenant_id = artifact_revision.tenant_id) AND (parent_instance.id = artifact_revision.artifact_id) AND app_can_access_tenant(parent_instance.tenant_id) AND (parent_instance.owner_user_id = app_current_user_id())))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM artifact_instance parent_instance
  WHERE ((parent_instance.tenant_id = artifact_revision.tenant_id) AND (parent_instance.id = artifact_revision.artifact_id) AND app_can_access_tenant(parent_instance.tenant_id) AND (parent_instance.owner_user_id = app_current_user_id())))));

ALTER POLICY sara_app_tenant_isolation ON public.artifact_template
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.asset_audit_log
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.asset_derivatives
  USING ((EXISTS ( SELECT 1
   FROM (asset_versions version
     JOIN assets parent ON ((parent.id = version.asset_id)))
  WHERE ((version.id = asset_derivatives.asset_version_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM (asset_versions version
     JOIN assets parent ON ((parent.id = version.asset_id)))
  WHERE ((version.id = asset_derivatives.asset_version_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.asset_entity_links
  USING ((EXISTS ( SELECT 1
   FROM assets parent
  WHERE ((parent.id = asset_entity_links.asset_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM assets parent
  WHERE ((parent.id = asset_entity_links.asset_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.asset_folder_map
  USING ((EXISTS ( SELECT 1
   FROM (assets a
     JOIN asset_folders f ON ((f.id = asset_folder_map.folder_id)))
  WHERE ((a.id = asset_folder_map.asset_id) AND (a.tenant_id = f.tenant_id) AND app_can_access_tenant(a.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM (assets a
     JOIN asset_folders f ON ((f.id = asset_folder_map.folder_id)))
  WHERE ((a.id = asset_folder_map.asset_id) AND (a.tenant_id = f.tenant_id) AND app_can_access_tenant(a.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.asset_folders
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.asset_processing_jobs
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY asset_processing_jobs_archive_sara_app_select ON public.asset_processing_jobs_archive
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.asset_sources
  USING ((EXISTS ( SELECT 1
   FROM assets parent
  WHERE ((parent.id = asset_sources.asset_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM assets parent
  WHERE ((parent.id = asset_sources.asset_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.asset_tag_map
  USING ((EXISTS ( SELECT 1
   FROM (assets a
     JOIN asset_tags t ON ((t.id = asset_tag_map.tag_id)))
  WHERE ((a.id = asset_tag_map.asset_id) AND (a.tenant_id = t.tenant_id) AND app_can_access_tenant(a.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM (assets a
     JOIN asset_tags t ON ((t.id = asset_tag_map.tag_id)))
  WHERE ((a.id = asset_tag_map.asset_id) AND (a.tenant_id = t.tenant_id) AND app_can_access_tenant(a.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.asset_tags
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.asset_text
  USING ((EXISTS ( SELECT 1
   FROM (asset_versions version
     JOIN assets parent ON ((parent.id = version.asset_id)))
  WHERE ((version.id = asset_text.asset_version_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM (asset_versions version
     JOIN assets parent ON ((parent.id = version.asset_id)))
  WHERE ((version.id = asset_text.asset_version_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.asset_text_extraction_attempt
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.asset_text_segment
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.asset_versions
  USING ((EXISTS ( SELECT 1
   FROM assets parent
  WHERE ((parent.id = asset_versions.asset_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM assets parent
  WHERE ((parent.id = asset_versions.asset_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.assets
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.association_rule
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.atomic_unit_au7_governance_decision
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.atomic_unit_governed_action
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.atomic_unit_governed_action_transition
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.atomic_unit_legacy_retirement_transition
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.atomic_unit_memory_lineage
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY atomic_unit_object_link_append ON public.atomic_unit_object_link
  WITH CHECK (((app_current_tenant_id() = tenant_id) AND app_can_access_tenant(tenant_id) AND atomic_unit_visible_v1(tenant_id, workspace_key, unit_id) AND ((object_ref_id IS NULL) OR atomic_unit_object_ref_visible_v1(tenant_id, object_ref_id))));

ALTER POLICY atomic_unit_object_link_read ON public.atomic_unit_object_link
  USING (((app_current_tenant_id() = tenant_id) AND app_can_access_tenant(tenant_id) AND (NOT (EXISTS ( SELECT 1
   FROM atomic_unit_blocked_ref_use_v1 blocked
  WHERE ((blocked.tenant_id = atomic_unit_object_link.tenant_id) AND (blocked.workspace_key = atomic_unit_object_link.workspace_key) AND (blocked.unit_id = atomic_unit_object_link.unit_id))
 OFFSET 0))) AND ((object_ref_id IS NULL) OR (EXISTS ( SELECT 1
   FROM object_ref target_ref
  WHERE ((target_ref.tenant_id = atomic_unit_object_link.tenant_id) AND (target_ref.id = atomic_unit_object_link.object_ref_id) AND (target_ref.no_ai_usage = false)))))));

ALTER POLICY sara_app_tenant_isolation ON public.atomic_unit_relation_candidate
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.atomic_unit_representation_binding
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.atomic_unit_trash
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2026m02
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2026m03
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2026m04
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2026m05
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2026m06
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2026m07
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2026m08
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2026m09
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2026m10
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2026m11
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2026m12
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2027m01
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2027m02
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2027m03
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2027m04
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2027m05
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2027m06
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2027m07
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2027m08
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2027m09
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2027m10
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2027m11
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2027m12
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2028m01
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2028m02
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2028m03
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2028m04
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2028m05
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2028m06
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2028m07
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2028m08
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2028m09
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2028m10
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2028m11
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_activity_y2028m12
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2026m02
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2026m03
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2026m04
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2026m05
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2026m06
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2026m07
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2026m08
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2026m09
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2026m10
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2026m11
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2026m12
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2027m01
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2027m02
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2027m03
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2027m04
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2027m05
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2027m06
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2027m07
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2027m08
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2027m09
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2027m10
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2027m11
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2027m12
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2028m01
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2028m02
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2028m03
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2028m04
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2028m05
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2028m06
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2028m07
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2028m08
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2028m09
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2028m10
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2028m11
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.audit_revisions_y2028m12
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.automation
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.automation_action
  USING ((EXISTS ( SELECT 1
   FROM automation parent
  WHERE ((parent.id = automation_action.automation_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM automation parent
  WHERE ((parent.id = automation_action.automation_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.automation_aggregation
  USING ((EXISTS ( SELECT 1
   FROM automation parent
  WHERE ((parent.id = automation_aggregation.automation_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM automation parent
  WHERE ((parent.id = automation_aggregation.automation_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.automation_compiled
  USING ((EXISTS ( SELECT 1
   FROM automation parent
  WHERE ((parent.id = automation_compiled.automation_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM automation parent
  WHERE ((parent.id = automation_compiled.automation_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.automation_dedup
  USING ((EXISTS ( SELECT 1
   FROM automation parent
  WHERE ((parent.id = automation_dedup.automation_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM automation parent
  WHERE ((parent.id = automation_dedup.automation_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.automation_destination
  USING ((EXISTS ( SELECT 1
   FROM automation parent
  WHERE ((parent.id = automation_destination.automation_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM automation parent
  WHERE ((parent.id = automation_destination.automation_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.automation_filter
  USING ((EXISTS ( SELECT 1
   FROM automation parent
  WHERE ((parent.id = automation_filter.automation_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM automation parent
  WHERE ((parent.id = automation_filter.automation_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.automation_graph
  USING ((EXISTS ( SELECT 1
   FROM automation parent
  WHERE ((parent.id = automation_graph.automation_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM automation parent
  WHERE ((parent.id = automation_graph.automation_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.automation_guard
  USING ((EXISTS ( SELECT 1
   FROM automation parent
  WHERE ((parent.id = automation_guard.automation_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM automation parent
  WHERE ((parent.id = automation_guard.automation_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.automation_run
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.automation_run_item
  USING ((EXISTS ( SELECT 1
   FROM automation_run parent
  WHERE ((parent.id = automation_run_item.automation_run_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM automation_run parent
  WHERE ((parent.id = automation_run_item.automation_run_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.automation_run_result_snapshot
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.automation_trace_event
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.automation_trigger
  USING ((EXISTS ( SELECT 1
   FROM automation parent
  WHERE ((parent.id = automation_trigger.automation_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM automation parent
  WHERE ((parent.id = automation_trigger.automation_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY b_result_owner_insert ON public.b_result
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY b_result_owner_read ON public.b_result
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY b_result_owner_update ON public.b_result
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY b_result_evidence_owner_insert ON public.b_result_evidence
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id()) AND (EXISTS ( SELECT 1
   FROM b_result_statement statement
  WHERE ((statement.id = b_result_evidence.statement_id) AND (statement.result_id = b_result_evidence.result_id) AND (statement.tenant_id = b_result_evidence.tenant_id) AND (statement.user_id = b_result_evidence.user_id))))));

ALTER POLICY b_result_evidence_owner_read ON public.b_result_evidence
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY b_result_statement_owner_insert ON public.b_result_statement
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id()) AND (EXISTS ( SELECT 1
   FROM b_result result
  WHERE ((result.id = b_result_statement.result_id) AND (result.tenant_id = b_result_statement.tenant_id) AND (result.user_id = b_result_statement.user_id))))));

ALTER POLICY b_result_statement_owner_read ON public.b_result_statement
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY b_result_statement_check_owner_insert ON public.b_result_statement_check
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id()) AND (EXISTS ( SELECT 1
   FROM b_result_statement statement
  WHERE ((statement.id = b_result_statement_check.statement_id) AND (statement.result_id = b_result_statement_check.result_id) AND (statement.tenant_id = b_result_statement_check.tenant_id) AND (statement.user_id = b_result_statement_check.user_id))))));

ALTER POLICY b_result_statement_check_owner_read ON public.b_result_statement_check
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY b_result_subject_owner_insert ON public.b_result_subject
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id()) AND (EXISTS ( SELECT 1
   FROM b_result result
  WHERE ((result.id = b_result_subject.result_id) AND (result.tenant_id = b_result_subject.tenant_id) AND (result.user_id = b_result_subject.user_id))))));

ALTER POLICY b_result_subject_owner_read ON public.b_result_subject
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.board_membership
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.board_membership_field_value
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.board_membership_field_value_option
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.board_membership_origin
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY board_query_epoch_owner_insert_v1 ON public.board_query_epoch
  WITH CHECK (((pg_trigger_depth() > 0) OR app_can_access_tenant(tenant_id)));

ALTER POLICY board_query_epoch_owner_select_v1 ON public.board_query_epoch
  USING (((pg_trigger_depth() > 0) OR app_can_access_tenant(tenant_id)));

ALTER POLICY board_query_epoch_owner_update_v1 ON public.board_query_epoch
  USING (((pg_trigger_depth() > 0) OR app_can_access_tenant(tenant_id)))
  WITH CHECK (((pg_trigger_depth() > 0) OR app_can_access_tenant(tenant_id)));

ALTER POLICY board_query_epoch_tenant_select_v1 ON public.board_query_epoch
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY board_query_epoch_writer_owner_v1 ON public.board_query_epoch_writer_counter
  USING (((pg_trigger_depth() > 0) OR app_can_access_tenant(tenant_id)))
  WITH CHECK (((pg_trigger_depth() > 0) OR app_can_access_tenant(tenant_id)));

ALTER POLICY board_query_epoch_writer_tenant_select_v1 ON public.board_query_epoch_writer_counter
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.board_scope
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.board_view
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.board_view_config
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.board_view_item_position
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.calendar_attendee
  USING ((EXISTS ( SELECT 1
   FROM calendar_event parent
  WHERE ((parent.id = calendar_attendee.calendar_event_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM calendar_event parent
  WHERE ((parent.id = calendar_attendee.calendar_event_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.calendar_attendee_response_clock
  USING ((EXISTS ( SELECT 1
   FROM calendar_event e
  WHERE ((e.id = calendar_attendee_response_clock.calendar_event_id) AND app_can_access_tenant(e.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM calendar_event e
  WHERE ((e.id = calendar_attendee_response_clock.calendar_event_id) AND app_can_access_tenant(e.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.calendar_enrichment_run
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.calendar_event
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.calendar_event_reminders
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.calendar_settings
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.capabilities
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.capability_artifacts
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.capability_attempts
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.capability_builder_settings
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.capability_demands
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.capability_evaluations
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.capability_promotions
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.capability_tests
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.capability_usages
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.capability_versions
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY chat_fixed_rule_number_owner ON public.chat_fixed_rule_number
  USING (((tenant_id = app_current_tenant_id()) AND app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK (((tenant_id = app_current_tenant_id()) AND app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id()) AND atomic_unit_visible_v1(tenant_id, workspace_key, unit_id)));

ALTER POLICY sara_app_tenant_isolation ON public.chat_message_attachments
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.chat_messages
  USING ((EXISTS ( SELECT 1
   FROM chat_threads parent
  WHERE ((parent.id = chat_messages.thread_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM chat_threads parent
  WHERE ((parent.id = chat_messages.thread_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY chat_runtime_bookkeeping_outbox_select ON public.chat_runtime_bookkeeping_outbox
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.chat_thread_folder
  USING ((app_can_access_tenant(tenant_id) AND (owner_user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (owner_user_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.chat_thread_reader_state
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.chat_threads
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.chat_transcript_part
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.chat_turn
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.chat_turn_decision
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.chat_upload_draft
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.communication_cohort
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.communication_rebuild_job
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.communication_workstream
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.company
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY company_assignee_sara_app_tenant ON public.company_assignee
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY company_channel_link_sara_app_tenant ON public.company_channel_link
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.company_favourite
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.company_hats
  USING ((EXISTS ( SELECT 1
   FROM (company parent
     JOIN hats other ON ((other.tenant_id = parent.tenant_id)))
  WHERE ((parent.id = company_hats.company_id) AND (other.id = company_hats.hat_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM (company parent
     JOIN hats other ON ((other.tenant_id = parent.tenant_id)))
  WHERE ((parent.id = company_hats.company_id) AND (other.id = company_hats.hat_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.company_label_membership
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY company_news_finding_sara_app_insert ON public.company_news_finding
  WITH CHECK ((app_can_access_tenant(tenant_id) AND ((source_kind = 'web'::text) OR ((source_kind = 'communication'::text) AND (source_user_profile_id IS NOT NULL) AND (source_account_id IS NOT NULL) AND (EXISTS ( SELECT 1
   FROM (user_profiles source_profile
     JOIN integration_account source_account ON (((source_account.tenant_id = source_profile.tenant_id) AND (source_account.user_id = source_profile.user_id))))
  WHERE ((source_profile.tenant_id = company_news_finding.tenant_id) AND (source_profile.id = company_news_finding.source_user_profile_id) AND (source_profile.user_id = app_current_user_id()) AND (source_account.id = company_news_finding.source_account_id) AND (source_account.status = 'active'::text))))))));

ALTER POLICY company_news_finding_sara_app_select ON public.company_news_finding
  USING ((app_can_access_tenant(tenant_id) AND ((source_kind = 'web'::text) OR ((source_kind = 'communication'::text) AND (source_user_profile_id IS NOT NULL) AND (source_account_id IS NOT NULL) AND (EXISTS ( SELECT 1
   FROM (user_profiles source_profile
     JOIN integration_account source_account ON (((source_account.tenant_id = source_profile.tenant_id) AND (source_account.user_id = source_profile.user_id))))
  WHERE ((source_profile.tenant_id = company_news_finding.tenant_id) AND (source_profile.id = company_news_finding.source_user_profile_id) AND (source_profile.user_id = app_current_user_id()) AND (source_account.id = company_news_finding.source_account_id) AND (source_account.status = 'active'::text))))))));

ALTER POLICY company_news_finding_disposition_sara_app_tenant ON public.company_news_finding_disposition
  USING ((app_can_access_tenant(tenant_id) AND (EXISTS ( SELECT 1
   FROM user_profiles profile
  WHERE ((profile.tenant_id = company_news_finding_disposition.tenant_id) AND (profile.id = company_news_finding_disposition.user_profile_id) AND (profile.user_id = app_current_user_id()))))))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (EXISTS ( SELECT 1
   FROM user_profiles profile
  WHERE ((profile.tenant_id = company_news_finding_disposition.tenant_id) AND (profile.id = company_news_finding_disposition.user_profile_id) AND (profile.user_id = app_current_user_id()))))));

ALTER POLICY company_postal_address_sara_app_tenant ON public.company_postal_address
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY company_watch_rule_sara_app_tenant ON public.company_watch_rule
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_bulk_job
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.contact_bulk_outcome
  USING ((app_can_access_tenant(tenant_id) AND (EXISTS ( SELECT 1
   FROM contact_bulk_job j
  WHERE ((j.tenant_id = contact_bulk_outcome.tenant_id) AND (j.id = contact_bulk_outcome.job_id) AND (j.user_id = app_current_user_id()))))))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (EXISTS ( SELECT 1
   FROM contact_bulk_job j
  WHERE ((j.tenant_id = contact_bulk_outcome.tenant_id) AND (j.id = contact_bulk_outcome.job_id) AND (j.user_id = app_current_user_id()))))));

ALTER POLICY sara_app_tenant_isolation ON public.contact_candidate
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_candidate_decision
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_candidate_import_job
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_candidate_review
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_candidate_suppression
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_channel_backfill_checkpoint
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_channel_link
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_company
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_duplicate_decision
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_email_import_candidate
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_favourite
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.contact_field_observation
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_group
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_group_membership
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_hats
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_label
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_label_membership
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_lifecycle_suppression
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_lifecycle_tombstone
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_merge_operation
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_merge_redirect
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY contact_overview_projection_cold_insert_v1 ON public.contact_overview_projection
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (app_current_tenant_role() <> 'worker'::text) AND (principal_id = app_current_user_id()) AND (EXISTS ( SELECT 1
   FROM contact person
  WHERE ((person.id = contact_overview_projection.contact_id) AND (person.tenant_id = contact_overview_projection.tenant_id) AND (person.deleted_at IS NULL)))) AND (account_ids = '{}'::uuid[]) AND (addresses = '{}'::text[]) AND (scope_json IS NULL) AND (attention_json IS NULL) AND (traffic_json IS NULL) AND (state = 'pending'::text) AND (revision = 1) AND (scheduled_revision = 0) AND (generated_at IS NULL) AND (next_refresh_at IS NULL) AND (error_code IS NULL)));

ALTER POLICY contact_overview_projection_select_v1 ON public.contact_overview_projection
  USING ((app_can_access_tenant(tenant_id) AND (EXISTS ( SELECT 1
   FROM contact person
  WHERE ((person.id = contact_overview_projection.contact_id) AND (person.tenant_id = contact_overview_projection.tenant_id) AND (person.deleted_at IS NULL)))) AND ((app_current_tenant_role() = 'worker'::text) OR ((app_current_tenant_role() = 'platform_worker'::text) AND app_is_platform_admin()) OR ((principal_id = app_current_user_id()) AND (NOT (EXISTS ( SELECT 1
   FROM unnest(contact_overview_projection.account_ids) stored(account_id)
  WHERE (NOT (EXISTS ( SELECT 1
           FROM integration_account account
          WHERE ((account.id = stored.account_id) AND (account.tenant_id = contact_overview_projection.tenant_id) AND (account.user_id = contact_overview_projection.principal_id) AND (account.status = 'active'::text) AND (account.provider = ANY (ARRAY['google'::text, 'microsoft'::text, 'imap'::text])))))))))))));

ALTER POLICY contact_overview_projection_trigger_select_v1 ON public.contact_overview_projection
  USING (((pg_trigger_depth() > 0) AND app_can_access_tenant(tenant_id)));

ALTER POLICY contact_overview_projection_trigger_update_v1 ON public.contact_overview_projection
  USING (((pg_trigger_depth() > 0) AND app_can_access_tenant(tenant_id)))
  WITH CHECK (((pg_trigger_depth() > 0) AND app_can_access_tenant(tenant_id)));

ALTER POLICY contact_overview_projection_worker_update_v1 ON public.contact_overview_projection
  USING ((app_can_access_tenant(tenant_id) AND ((app_current_tenant_role() = 'worker'::text) OR ((app_current_tenant_role() = 'platform_worker'::text) AND app_is_platform_admin()))))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND ((app_current_tenant_role() = 'worker'::text) OR ((app_current_tenant_role() = 'platform_worker'::text) AND app_is_platform_admin())) AND (EXISTS ( SELECT 1
   FROM contact person
  WHERE ((person.id = contact_overview_projection.contact_id) AND (person.tenant_id = contact_overview_projection.tenant_id) AND (person.deleted_at IS NULL))))));

ALTER POLICY sara_app_tenant_isolation ON public.contact_point
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_postal_address
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_project
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_relation
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_selection_snapshot
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.contact_selection_target
  USING ((app_can_access_tenant(tenant_id) AND (EXISTS ( SELECT 1
   FROM contact_selection_snapshot s
  WHERE ((s.tenant_id = contact_selection_target.tenant_id) AND (s.id = contact_selection_target.snapshot_id) AND (s.user_id = app_current_user_id()))))))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (EXISTS ( SELECT 1
   FROM contact_selection_snapshot s
  WHERE ((s.tenant_id = contact_selection_target.tenant_id) AND (s.id = contact_selection_target.snapshot_id) AND (s.user_id = app_current_user_id()))))));

ALTER POLICY sara_app_tenant_isolation ON public.contact_snapshot
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_source_link
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.contact_view_preference
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.contact_waiting_assessment
  USING ((app_can_access_tenant(tenant_id) AND (principal_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (principal_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.contact_waiting_assessment_run
  USING ((app_can_access_tenant(tenant_id) AND (principal_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (principal_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.contacts_identity_request
  USING ((app_can_access_tenant(tenant_id) AND (principal_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (principal_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.custom_entity_record
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.daily_user_metrics
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY data_change_field_observation_append ON public.data_change_field_observation
  WITH CHECK ((app_can_access_tenant(tenant_id) AND ((user_id = app_current_user_id()) OR ((user_id IS NULL) AND (app_current_tenant_role() = 'worker'::text))) AND (EXISTS ( SELECT 1
   FROM (agent_session_run run
     JOIN agent_session session ON (((session.id = run.session_id) AND (session.tenant_id = run.tenant_id))))
  WHERE ((run.id = data_change_field_observation.run_id) AND (run.tenant_id = data_change_field_observation.tenant_id) AND (session.agent_id = data_change_field_observation.agent_id) AND ((run.chat_turn_id IS NULL) OR (EXISTS ( SELECT 1
           FROM chat_turn turn
          WHERE ((turn.id = run.chat_turn_id) AND (turn.tenant_id = data_change_field_observation.tenant_id) AND (turn.agent_id = data_change_field_observation.agent_id) AND (turn.requested_by_user_id = data_change_field_observation.user_id)))))))) AND (EXISTS ( SELECT 1
   FROM agent_session_step step
  WHERE ((step.id = data_change_field_observation.step_id) AND (step.run_id = data_change_field_observation.run_id) AND (step.tenant_id = data_change_field_observation.tenant_id))))));

ALTER POLICY data_change_field_observation_read ON public.data_change_field_observation
  USING ((app_can_access_tenant(tenant_id) AND ((user_id = app_current_user_id()) OR ((user_id IS NULL) AND (app_current_tenant_role() = 'worker'::text)))));

ALTER POLICY sara_app_tenant_isolation ON public.decision_observation
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY decision_option_set_owner ON public.decision_option_set
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id()) AND (EXISTS ( SELECT 1
   FROM outbound_draft d
  WHERE ((d.id = decision_option_set.target_id) AND (d.tenant_id = decision_option_set.tenant_id) AND (d.user_id = decision_option_set.user_id) AND (d.version = decision_option_set.target_version))))));

ALTER POLICY delivery_acceptance_decision_sara_app_tenant ON public.delivery_acceptance_decision
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY delivery_acceptance_evidence_sara_app_tenant ON public.delivery_acceptance_evidence
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY email_action_command_owner_scope ON public.email_action_command
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id()) AND (EXISTS ( SELECT 1
   FROM (email_message m
     JOIN integration_account a ON (((a.id = m.source_account_id) AND (a.tenant_id = m.tenant_id) AND (a.user_id = m.user_id))))
  WHERE ((m.id = email_action_command.message_id) AND (m.tenant_id = email_action_command.tenant_id) AND (m.user_id = email_action_command.user_id) AND (m.source_account_id = email_action_command.source_account_id) AND ((m.source_provider)::text = email_action_command.source_provider))))));

ALTER POLICY sara_app_tenant_isolation ON public.email_attachment
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.email_attachment_source
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.email_classification_correction
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.email_classification_reason
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.email_classification_rule
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.email_contact_link
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY email_index_classification_worker_read ON public.email_index_classification
  USING ((app_can_access_tenant(tenant_id) AND (((current_setting('app.tenant_role'::text, true) = 'platform_worker'::text) AND app_is_platform_admin_role_v1()) OR ((current_setting('app.tenant_role'::text, true) = 'worker'::text) AND (NULLIF(current_setting('app.user_id'::text, true), ''::text) IS NULL) AND ((NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid = tenant_id)))));

ALTER POLICY sara_app_owner_isolation ON public.email_index_classification
  USING ((app_can_access_tenant(tenant_id) AND (user_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid) AND (EXISTS ( SELECT 1
   FROM email_message owner_mail
  WHERE ((owner_mail.tenant_id = email_index_classification.tenant_id) AND (owner_mail.id = email_index_classification.email_message_id) AND (owner_mail.user_id = email_index_classification.user_id))))))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid) AND (EXISTS ( SELECT 1
   FROM email_message owner_mail
  WHERE ((owner_mail.tenant_id = email_index_classification.tenant_id) AND (owner_mail.id = email_index_classification.email_message_id) AND (owner_mail.user_id = email_index_classification.user_id))))));

ALTER POLICY email_index_release_owner ON public.email_index_release
  USING ((app_can_access_tenant(tenant_id) AND (user_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid)))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid) AND (EXISTS ( SELECT 1
   FROM email_message owner_mail
  WHERE ((owner_mail.tenant_id = email_index_release.tenant_id) AND (owner_mail.id = email_index_release.email_message_id) AND (owner_mail.user_id = email_index_release.user_id))))));

ALTER POLICY email_index_release_worker_read ON public.email_index_release
  USING ((app_can_access_tenant(tenant_id) AND (((current_setting('app.tenant_role'::text, true) = 'platform_worker'::text) AND app_is_platform_admin_role_v1()) OR ((current_setting('app.tenant_role'::text, true) = 'worker'::text) AND (NULLIF(current_setting('app.user_id'::text, true), ''::text) IS NULL) AND ((NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid = tenant_id)))));

ALTER POLICY email_index_release_day_owner ON public.email_index_release_day
  USING ((app_can_access_tenant(tenant_id) AND (user_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid)))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid)));

ALTER POLICY sara_app_tenant_isolation ON public.email_lane_d_result
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.email_lane_e_result
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY email_message_raw_backfill_select ON public.email_message
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY email_message_raw_backfill_update ON public.email_message
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.email_message
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY email_counter_read ON public.email_message_account_counter
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.email_message_assessment
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.email_message_container
  USING ((EXISTS ( SELECT 1
   FROM email_message parent
  WHERE ((parent.id = email_message_container.email_message_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM email_message parent
  WHERE ((parent.id = email_message_container.email_message_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY email_message_raw_scoped_admin ON public.email_message_raw
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.email_message_raw
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY email_recipient_read_v1 ON public.email_message_recipient_v1
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_owner_scope ON public.email_message_remote_images
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.email_message_segment
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.email_message_speaker_view
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.email_open_thread_judgment
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.email_payment_fact
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.email_qualification
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY email_recipient_backfill_tenant_v1 ON public.email_recipient_backfill_checkpoint_v1
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.email_reply_judgment
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.email_semantic
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.email_sender_domain_policy
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.email_sender_policy
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.email_sender_policy_suggestion
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.email_thread
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.email_workspace_search_document
  USING ((EXISTS ( SELECT 1
   FROM email_message m
  WHERE ((m.id = email_workspace_search_document.message_id) AND app_can_access_tenant(m.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM email_message m
  WHERE ((m.id = email_workspace_search_document.message_id) AND app_can_access_tenant(m.tenant_id)))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.email_workspace_visible_document
  USING ((EXISTS ( SELECT 1
   FROM email_message m
  WHERE ((m.id = email_workspace_visible_document.message_id) AND app_can_access_tenant(m.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM email_message m
  WHERE ((m.id = email_workspace_visible_document.message_id) AND app_can_access_tenant(m.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.entity_association
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.entity_field_definition
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.entity_field_option
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.entity_field_value
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.entity_field_value_option
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.entity_type_definition
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.event
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.evidence_dossier
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.evidence_dossier_chain
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.evidence_dossier_claim
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.evidence_dossier_false_positive
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.evidence_dossier_file
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.evidence_dossier_limitation
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.evidence_dossier_person
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.evidence_dossier_reproduction_step
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.evidence_research_candidate
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.evidence_research_candidate_archive
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.evidence_research_event
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.evidence_research_finding
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.evidence_research_finding_archive
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.evidence_research_run
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.external_contact
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.external_contact_point_link
  USING ((EXISTS ( SELECT 1
   FROM (external_contact parent
     JOIN contact_point other ON ((other.tenant_id = parent.tenant_id)))
  WHERE ((parent.id = external_contact_point_link.external_contact_id) AND (other.id = external_contact_point_link.contact_point_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM (external_contact parent
     JOIN contact_point other ON ((other.tenant_id = parent.tenant_id)))
  WHERE ((parent.id = external_contact_point_link.external_contact_id) AND (other.id = external_contact_point_link.contact_point_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.external_container
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.external_container_state
  USING ((EXISTS ( SELECT 1
   FROM external_container parent
  WHERE ((parent.id = external_container_state.external_container_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM external_container parent
  WHERE ((parent.id = external_container_state.external_container_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.feed_item_feedback
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.feed_item_score_override
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.feed_learning_profile
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.forum_category
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.forum_post
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.forum_reaction
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.forum_thread
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_agent_overlay
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_definition_version
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_discovery_bundle
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_discovery_candidate
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_discovery_run
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_enrichment_proposal
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_filter_profile
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_injection_cache
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_links
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_mail_suggestion_candidate
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_mail_suggestion_run
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_meta
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_prototype_embedding
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_research_evidence
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_research_feedback
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_research_report
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_research_stage
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_runtime_cache
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_snippet_applied
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_snippet_candidate
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hat_snippet_decision
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.hats
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.initiative
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.initiative_context_note
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.initiative_deliverable
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.initiative_dependency
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.initiative_goal
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.initiative_goal_current
  USING ((EXISTS ( SELECT 1
   FROM initiative_goal parent
  WHERE ((parent.id = initiative_goal_current.goal_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM initiative_goal parent
  WHERE ((parent.id = initiative_goal_current.goal_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.initiative_stakeholder
  USING ((EXISTS ( SELECT 1
   FROM initiative parent
  WHERE ((parent.id = initiative_stakeholder.initiative_id) AND app_can_access_tenant(parent.tenant_id) AND ((initiative_stakeholder.person_id IS NULL) OR (EXISTS ( SELECT 1
           FROM contact member
          WHERE ((member.id = initiative_stakeholder.person_id) AND (member.tenant_id = parent.tenant_id))))) AND ((initiative_stakeholder.agent_id IS NULL) OR (EXISTS ( SELECT 1
           FROM agent member
          WHERE ((member.id = initiative_stakeholder.agent_id) AND (member.tenant_id = parent.tenant_id)))))))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM initiative parent
  WHERE ((parent.id = initiative_stakeholder.initiative_id) AND app_can_access_tenant(parent.tenant_id) AND ((initiative_stakeholder.person_id IS NULL) OR (EXISTS ( SELECT 1
           FROM contact member
          WHERE ((member.id = initiative_stakeholder.person_id) AND (member.tenant_id = parent.tenant_id))))) AND ((initiative_stakeholder.agent_id IS NULL) OR (EXISTS ( SELECT 1
           FROM agent member
          WHERE ((member.id = initiative_stakeholder.agent_id) AND (member.tenant_id = parent.tenant_id)))))))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.initiative_tag
  USING ((EXISTS ( SELECT 1
   FROM (initiative parent
     JOIN tag other ON ((other.tenant_id = parent.tenant_id)))
  WHERE ((parent.id = initiative_tag.initiative_id) AND (other.id = initiative_tag.tag_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM (initiative parent
     JOIN tag other ON ((other.tenant_id = parent.tenant_id)))
  WHERE ((parent.id = initiative_tag.initiative_id) AND (other.id = initiative_tag.tag_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.integration_account
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.integration_connect_intent
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.integration_secret
  USING ((EXISTS ( SELECT 1
   FROM integration_account parent
  WHERE ((parent.id = integration_secret.integration_account_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM integration_account parent
  WHERE ((parent.id = integration_secret.integration_account_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.integration_sync_profile
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.integration_telegram_chat_map
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.integration_telegram_updates
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.integration_telegram_verified_contact
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2026m02
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2026m03
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2026m04
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2026m05
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2026m06
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2026m07
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2026m08
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2026m09
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2026m10
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2026m11
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2026m12
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2027m01
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2027m02
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2027m03
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2027m04
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2027m05
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2027m06
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2027m07
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2027m08
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2027m09
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2027m10
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2027m11
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2027m12
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2028m01
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2028m02
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2028m03
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2028m04
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2028m05
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2028m06
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2028m07
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2028m08
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2028m09
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2028m10
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2028m11
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_debug_y2028m12
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2026m02
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2026m03
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2026m04
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2026m05
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2026m06
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2026m07
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2026m08
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2026m09
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2026m10
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2026m11
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2026m12
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2027m01
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2027m02
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2027m03
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2027m04
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2027m05
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2027m06
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2027m07
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2027m08
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2027m09
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2027m10
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2027m11
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2027m12
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2028m01
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2028m02
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2028m03
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2028m04
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2028m05
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2028m06
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2028m07
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2028m08
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2028m09
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2028m10
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2028m11
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2028m12
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.interaction_participant
  USING ((EXISTS ( SELECT 1
   FROM (interaction parent
     JOIN contact other ON ((other.tenant_id = parent.tenant_id)))
  WHERE ((parent.id = interaction_participant.interaction_id) AND (other.id = interaction_participant.person_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM (interaction parent
     JOIN contact other ON ((other.tenant_id = parent.tenant_id)))
  WHERE ((parent.id = interaction_participant.interaction_id) AND (other.id = interaction_participant.person_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_session
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.knowledge_fragment
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.knowledge_recipe
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.knowledge_source_recipe
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY lagebild_hint_judgment_read ON public.lagebild_hint_judgment
  USING ((app_can_access_tenant(tenant_id) AND ((user_id = app_current_user_id()) OR (app_current_tenant_role() = 'worker'::text) OR ((app_current_tenant_role() = 'platform_worker'::text) AND app_is_platform_admin()))));

ALTER POLICY lagebild_hint_judgment_update ON public.lagebild_hint_judgment
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY lagebild_hint_judgment_write ON public.lagebild_hint_judgment
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY lagebild_section_insert_v1 ON public.lagebild_section
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY lagebild_section_select_v1 ON public.lagebild_section
  USING ((app_can_access_tenant(tenant_id) AND ((user_id = app_current_user_id()) OR (app_current_tenant_role() = 'worker'::text) OR ((app_current_tenant_role() = 'platform_worker'::text) AND app_is_platform_admin()))));

ALTER POLICY lagebild_section_trigger_v1 ON public.lagebild_section
  USING (((pg_trigger_depth() > 0) AND app_can_access_tenant(tenant_id)))
  WITH CHECK (((pg_trigger_depth() > 0) AND app_can_access_tenant(tenant_id)));

ALTER POLICY lagebild_section_update_v1 ON public.lagebild_section
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.learning_event
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.mail_inquiry_proposal
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.mailbox_identity_profile
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.memory_firewall_job
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY memory_inspection_object_cache_actor ON public.memory_inspection_object_cache
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY memory_inspection_object_cache_source_trigger ON public.memory_inspection_object_cache
  USING (((pg_trigger_depth() > 0) AND app_can_access_tenant(tenant_id)))
  WITH CHECK (((pg_trigger_depth() > 0) AND app_can_access_tenant(tenant_id)));

ALTER POLICY memory_inspection_object_dirty_actor ON public.memory_inspection_object_dirty
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY memory_inspection_object_dirty_source_trigger ON public.memory_inspection_object_dirty
  WITH CHECK (((pg_trigger_depth() > 0) AND app_can_access_tenant(tenant_id)));

ALTER POLICY memory_inspection_overview_cache_actor ON public.memory_inspection_overview_cache
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY memory_inspection_overview_cache_source_trigger ON public.memory_inspection_overview_cache
  USING (((pg_trigger_depth() > 0) AND app_can_access_tenant(tenant_id)))
  WITH CHECK (((pg_trigger_depth() > 0) AND app_can_access_tenant(tenant_id)));

ALTER POLICY memory_inspection_overview_dirty_actor ON public.memory_inspection_overview_dirty
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY memory_inspection_overview_dirty_source_trigger ON public.memory_inspection_overview_dirty
  WITH CHECK (((pg_trigger_depth() > 0) AND app_can_access_tenant(tenant_id)));

ALTER POLICY sara_app_tenant_isolation ON public.metric_registry
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY model_capability_observation_tenant ON public.model_capability_observation
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.note_folder
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.note_links
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.note_versions
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.notes
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.object_behavior_profile
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.object_behavior_scores
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.object_enrichment_job
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.object_identity_rejection
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.object_prompt_processing_ledger
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.object_prompt_run
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.object_ref
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.object_relationship
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.object_relationships
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.object_source
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.object_wiki_revision
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.outbound_draft
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.outbound_draft_request
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.outbound_hard_gate_setting
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.outbound_hard_gate_setting_audit
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.outbound_send
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.outbound_send_attempt
  USING ((EXISTS ( SELECT 1
   FROM outbound_send s
  WHERE ((s.id = outbound_send_attempt.send_id) AND app_can_access_tenant(s.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM outbound_send s
  WHERE ((s.id = outbound_send_attempt.send_id) AND app_can_access_tenant(s.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.participant_graph_edge
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.pipeline_run
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.pipeline_run_archive
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY pipeline_run_counter_tenant_read ON public.pipeline_run_counter
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.policy_assignment
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_calendar_series_brief
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_candidate_review_event
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_chunk_embedding
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_email_brief
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_email_coverage_state
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY prepared_email_paid_result_append ON public.prepared_email_paid_result
  WITH CHECK (((tenant_id = app_current_tenant_id()) AND app_can_access_tenant(tenant_id) AND (EXISTS ( SELECT 1
   FROM prepared_job j
  WHERE ((j.tenant_id = prepared_email_paid_result.tenant_id) AND (j.id = prepared_email_paid_result.prepared_job_id) AND (j.object_ref_id = prepared_email_paid_result.source_ref_id) AND (j.source_hash = prepared_email_paid_result.source_hash) AND (j.source_version = prepared_email_paid_result.source_version) AND (j.processing_revision = prepared_email_paid_result.processing_revision)))) AND (EXISTS ( SELECT 1
   FROM ai_provider_attempt a
  WHERE ((a.tenant_id = prepared_email_paid_result.tenant_id) AND (a.id = prepared_email_paid_result.provider_attempt_id) AND (a.job_id = (prepared_email_paid_result.prepared_job_id)::text))))));

ALTER POLICY prepared_email_paid_result_consume ON public.prepared_email_paid_result
  USING (((tenant_id = app_current_tenant_id()) AND app_can_access_tenant(tenant_id)))
  WITH CHECK (((tenant_id = app_current_tenant_id()) AND app_can_access_tenant(tenant_id)));

ALTER POLICY prepared_email_paid_result_read ON public.prepared_email_paid_result
  USING (((tenant_id = app_current_tenant_id()) AND app_can_access_tenant(tenant_id)));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_feed_item
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_item_user_state
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_job
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_job_archive
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_memory_candidate
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_metadata_prompt_eval_run
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_metadata_prompt_fixture
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_metadata_prompt_revision
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_object_dependency
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_object_evidence
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_object_field
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_object_item
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_object_metadata
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_object_projection
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_object_question
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_object_relation_candidate
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_object_requirement
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_object_requirement_archive
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_object_signal
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_retrieval_index_state
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_schedule_brief
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY prepared_skip_reason_state_app ON public.prepared_skip_reason_repair_state
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_source_chain
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_source_chain_edge
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_visual_evidence_page
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.proactive_wake_detail
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (EXISTS ( SELECT 1
   FROM agent_session_pending_event wake
  WHERE ((wake.id = proactive_wake_detail.wake_id) AND (wake.tenant_id = proactive_wake_detail.tenant_id) AND (wake.event_type = 'proactive.wakeup'::text))))));

ALTER POLICY sara_app_tenant_isolation ON public.process_queue
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.project
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.rag_chunk
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.review_batch
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.review_bulk_confirmation
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.review_bulk_preview
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.review_bulk_preview_item
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.review_decision
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.review_draft
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.review_evaluation_handoff
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.review_event
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.review_item
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.review_observation_form
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.review_reviewer_key_envelope
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.review_reviewer_key_revocation
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.router_logs
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.routing_workbench_run
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.routing_workbench_skill
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.semantic_interpretation_log
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.semantic_source_admission_checkpoint
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.semantic_source_admission_rule
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY semantic_source_outcome_append ON public.semantic_source_outcome
  WITH CHECK (((app_current_tenant_id() = tenant_id) AND app_can_access_tenant(tenant_id)));

ALTER POLICY semantic_source_outcome_read ON public.semantic_source_outcome
  USING (((app_current_tenant_id() = tenant_id) AND app_can_access_tenant(tenant_id)));

ALTER POLICY sara_app_tenant_isolation ON public.source_entity_link
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.source_text_segment
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.source_topic_link
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.sprint
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.strategy_theme
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY structure_handoff_owner_insert ON public.structure_handoff
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id()) AND (EXISTS ( SELECT 1
   FROM b_result result
  WHERE ((result.id = structure_handoff.b_result_id) AND (result.tenant_id = structure_handoff.tenant_id) AND (result.user_id = structure_handoff.user_id))))));

ALTER POLICY structure_handoff_owner_read ON public.structure_handoff
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY structure_handoff_owner_update ON public.structure_handoff
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id()) AND ((consumed_by IS NULL) OR (EXISTS ( SELECT 1
   FROM (chat_messages message
     JOIN chat_threads thread ON ((thread.id = message.thread_id)))
  WHERE ((message.id = structure_handoff.consumed_by) AND (thread.tenant_id = structure_handoff.tenant_id) AND (thread.owner_user_id = structure_handoff.user_id)))))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.sync_item
  USING ((EXISTS ( SELECT 1
   FROM sync_run parent
  WHERE ((parent.id = sync_item.sync_run_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM sync_run parent
  WHERE ((parent.id = sync_item.sync_run_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.sync_jobs
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.sync_run
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sync_counter_read ON public.sync_run_counter
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tag
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY capture_attachment_authority_v1 ON public.task
  USING ((app_can_access_tenant(tenant_id) AND (assigned_agent_id IS NULL) AND (EXISTS ( SELECT 1
   FROM user_profiles u
  WHERE ((u.id = task.assignee_user_profile_id) AND (u.tenant_id = task.tenant_id) AND (u.user_id = app_current_user_id()))))));

ALTER POLICY sara_app_tenant_isolation ON public.task
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.task_board
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.task_comment
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.task_comment_mention
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.task_prompt_revision
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.task_result
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.task_subtask
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.taskslab_policy
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.taskslab_policy_version
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.team_config
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.team_routing
  USING ((EXISTS ( SELECT 1
   FROM team_config parent
  WHERE ((parent.id = team_routing.team_config_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM team_config parent
  WHERE ((parent.id = team_routing.team_config_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.telemetry_daily
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tenant_api_keys
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tenant_invitations
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tenant_settings
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY test_object_marker_tenant_read ON public.test_object_marker
  USING (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.thread_participant
  USING ((EXISTS ( SELECT 1
   FROM email_thread parent
  WHERE ((parent.id = thread_participant.thread_id) AND app_can_access_tenant(parent.tenant_id)))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM email_thread parent
  WHERE ((parent.id = thread_participant.thread_id) AND app_can_access_tenant(parent.tenant_id)))));

ALTER POLICY sara_app_tenant_isolation ON public.timeline_event
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY today_system_c_run_owner_insert ON public.today_system_c_run
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY today_system_c_run_owner_read ON public.today_system_c_run
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY today_system_c_run_owner_update ON public.today_system_c_run
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.tool_argument_repair_log
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (EXISTS ( SELECT 1
   FROM agent_session_run r
  WHERE ((r.id = tool_argument_repair_log.run_id) AND (r.tenant_id = tool_argument_repair_log.tenant_id)))) AND ((step_id IS NULL) OR (EXISTS ( SELECT 1
   FROM agent_session_step s
  WHERE ((s.id = tool_argument_repair_log.step_id) AND (s.run_id = tool_argument_repair_log.run_id) AND (s.tenant_id = tool_argument_repair_log.tenant_id)))))));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_capability_graph_edge
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_capability_graph_head
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_capability_graph_node
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_capability_graph_snapshot
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_capability_rollout_decision
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_capability_scorecard
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_eval_case_result
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_eval_fixture
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_eval_run
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_evaluation_artifact
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_fallback_retirement_decision
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_progress_event
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_run
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_run_replay_artifact
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_session
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_session_event
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_shadow_diff
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_write_audit
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_write_command
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_write_proposal
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tool_catalog_delete ON public.tool_catalog
  USING ((app_can_access_tenant(tenant_id) OR (app_is_platform_admin() AND (tenant_id IS NULL) AND (owner_scope = 'system_global'::text))));

ALTER POLICY sara_app_tool_catalog_insert ON public.tool_catalog
  WITH CHECK ((app_can_access_tenant(tenant_id) OR (app_is_platform_admin() AND (tenant_id IS NULL) AND (owner_scope = 'system_global'::text))));

ALTER POLICY sara_app_tool_catalog_select ON public.tool_catalog
  USING ((app_can_access_tenant(tenant_id) OR ((tenant_id IS NULL) AND (owner_scope = 'system_global'::text))));

ALTER POLICY sara_app_tool_catalog_update ON public.tool_catalog
  USING ((app_can_access_tenant(tenant_id) OR (app_is_platform_admin() AND (tenant_id IS NULL) AND (owner_scope = 'system_global'::text))))
  WITH CHECK ((app_can_access_tenant(tenant_id) OR (app_is_platform_admin() AND (tenant_id IS NULL) AND (owner_scope = 'system_global'::text))));

ALTER POLICY sara_app_tenant_isolation ON public.tool_health
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.topic_cluster
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.topic_cohort_pack
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.topic_model_version
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.uconnector_connection
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.uconnector_discovery_run
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.uconnector_field_map
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.uconnector_hat_assignment
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.uconnector_operation_binding
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.uconnector_recipe
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.uconnector_record
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.uconnector_record_field_index
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.uconnector_record_version
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.uconnector_resource
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.uconnector_resource_activation
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.uconnector_setup_run
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.uconnector_sync_profile
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.uconnector_sync_run
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.uconnector_write_request
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.user_api_keys
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.user_notification
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.user_object_engagement
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY capture_attachment_authority_v1 ON public.user_profiles
  USING ((app_can_access_tenant(tenant_id) AND (user_id = app_current_user_id())));

ALTER POLICY sara_app_membership_select ON public.user_profiles
  USING (((app_current_user_id() = user_id) OR app_can_access_tenant(tenant_id)));

ALTER POLICY sara_app_tenant_isolation ON public.user_profiles
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_membership_select ON public.user_roles
  USING (((app_current_user_id() = user_id) OR app_can_access_tenant(tenant_id)));

ALTER POLICY sara_app_tenant_isolation ON public.user_roles
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.user_semantic_vocabulary
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.user_settings
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.verified_snippet
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY capture_attachment_authority_v1 ON public.work_capture
  USING ((app_can_access_tenant(tenant_id) AND (EXISTS ( SELECT 1
   FROM work_capture_attachment_grant g
  WHERE ((g.capture_id = work_capture.id) AND (g.tenant_id = work_capture.tenant_id) AND (g.recipient_user_id = app_current_user_id()) AND (g.revoked_at IS NULL))))));

ALTER POLICY capture_attachment_definer_v1 ON public.work_capture_attachment_grant
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY capture_attachment_owner_insert_v1 ON public.work_capture_attachment_grant
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (owner_user_id = app_current_user_id())));

ALTER POLICY capture_attachment_owner_revoke_v1 ON public.work_capture_attachment_grant
  USING ((app_can_access_tenant(tenant_id) AND (owner_user_id = app_current_user_id())))
  WITH CHECK ((app_can_access_tenant(tenant_id) AND (owner_user_id = app_current_user_id())));

ALTER POLICY capture_attachment_owner_select_v1 ON public.work_capture_attachment_grant
  USING ((app_can_access_tenant(tenant_id) AND ((owner_user_id = app_current_user_id()) OR ((recipient_user_id = app_current_user_id()) AND (revoked_at IS NULL)))));

ALTER POLICY sara_app_tenant_isolation ON public.workflow_result_artifact
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.workplanner_event
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.workplanner_node
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.workplanner_run
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.youtube_analysis_piece
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.youtube_batch
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.youtube_batch_item
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

ALTER POLICY sara_app_tenant_isolation ON public.youtube_source_revision
  USING (app_can_access_tenant(tenant_id))
  WITH CHECK (app_can_access_tenant(tenant_id));

COMMIT;
