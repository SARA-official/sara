/**
 * Database Configuration
 *
 * Kysely database client setup for PostgreSQL (Supabase)
 * Provides type-safe SQL queries
 */

import type { ColumnType, Generated } from 'kysely'
import type { ChatOverrides } from '../ai-runtime/profiles/chatSettings'
import type { RoutineCadence } from '../services/workflow/routineSchedule'
import type {
  BoardViewConfig,
  BoardEntityBackingType,
  BoardEntityFieldType,
  BoardEntityKind,
  BoardEntityTypeStatus,
  BoardFieldScope,
  BoardQueryFilter,
  BoardRecordCreatedByType,
  ChatMessageSemanticType,
  TaskOrigin,
  TaskStatusGroupKey,
  TaskWorkflowStatusKey,
} from '@sara/contracts'

/**
 * Database interface - will be auto-generated from schema
 * For now, using a basic interface that matches our schema
 */
export interface LagebildSectionTable {
  id: Generated<string>
  tenant_id: string
  user_id: string
  section: import('../services/lagebild/types').LagebildBuildSection
  as_of: Generated<Date | null>
  stale_since: Generated<Date | null>
  built_local_day: Generated<string | null>
  state: Generated<'pending' | 'ready' | 'unavailable'>
  source_refs: Generated<string[]>
  payload: Generated<Record<string, any> | null>
  error_code: Generated<string | null>
  dirty_version: Generated<string>
  last_started_at: Generated<Date | null>
  lease_until: Generated<Date | null>
}

export interface DecisionOptionSetTable {
  id: Generated<string>
  tenant_id: string
  user_id: string
  target_type: 'outbound_draft'
  target_id: string
  target_version: number
  alternatives: import('@sara/contracts').DecisionAlternative[]
  rejection_reasons: string[]
  producer: 'chat' | 'background'
  prompt_id: string
  trace_id: string | null
  model: string
  created_at: Generated<Date>
}

export interface Database {
  decision_option_set: DecisionOptionSetTable
  lagebild_section: LagebildSectionTable
  // Core tables
  user_roles: UserRolesTable
  user_profiles: UserProfilesTable
  tenant: TenantTable
  tenant_bootstrap_operation: TenantBootstrapOperationTable
  tenant_bootstrap_operation_event: TenantBootstrapOperationEventTable
  platform_tenant_deletion_event: PlatformTenantDeletionEventTable
  credential_reencryption_run: CredentialReencryptionRunTable
  credential_reencryption_quarantine: CredentialReencryptionQuarantineTable
  // The canonical contact tables (V20261005010000/V20261005010100). The legacy `person*` names
  // are compatibility views on the database only; Core never reads them.
  contact: ContactTable
  contacts_identity_request: ContactsIdentityRequestTable
  contact_relation: ContactRelationTable
  contact_company: ContactCompanyTable
  contact_project: ContactProjectTable
  company: CompanyTable
  company_postal_address: CompanyPostalAddressTable
  company_channel_link: CompanyChannelLinkTable
  company_assignee: CompanyAssigneeTable
  artifact_template: ArtifactTemplateTable
  project: ProjectTable
  // InitiativeTable doubles as the plain row type of InitiativeService; the order columns are added here.
  initiative: InitiativeTable & InitiativeOrderColumns
  service: ServiceTable
  object_identity_candidate: ObjectIdentityCandidateTable
  object_ref_alias: ObjectRefAliasTable
  tag: TagTable
  initiative_tag: InitiativeTagTable
  initiative_deliverable_tag: InitiativeDeliverableTagTable
  strategy_theme: StrategyThemeTable
  metric_registry: MetricRegistryTable
  initiative_goal: InitiativeGoalTable
  initiative_goal_current: InitiativeGoalCurrentTable
  initiative_deliverable: InitiativeDeliverableTable
  initiative_stakeholder: InitiativeStakeholderTable
  initiative_dependency: InitiativeDependencyTable
  initiative_context_note: InitiativeContextNoteTable
  interaction: InteractionTable
  timeline_event: TimelineEventTable
  attachment: AttachmentTable
  event: EventTable
  audit_activity: AuditActivityTable
  audit_revisions: AuditRevisionTable
  interaction_session: InteractionSessionTable
  interaction_event: InteractionEventTable
  interaction_debug: InteractionDebugTable
  telemetry_daily: TelemetryDailyTable
  activity_events: ActivityEventsTable
  activity_event_ingest_key: ActivityEventIngestKeyTable
  activity_event_quality_attempt: ActivityEventQualityAttemptTable
  user_object_engagement: UserObjectEngagementTable
  decision_observation: DecisionObservationTable
  object_relationships: ObjectRelationshipsTable
  sprint: SprintTable
  daily_user_metrics: DailyUserMetricsTable
  object_behavior_profile: ObjectBehaviorProfileTable
  object_behavior_scores: ObjectBehaviorScoresTable
  object_ref: ObjectRefTable
  atomic_unit_tenant_fingerprint_key: AtomicUnitTenantFingerprintKeyTable
  atomic_unit_candidate_key_registry: AtomicUnitCandidateKeyRegistryTable
  atomic_unit_candidate: AtomicUnitCandidateTable
  atomic_unit_candidate_source: AtomicUnitCandidateSourceTable
  atomic_unit_candidate_evidence: AtomicUnitCandidateEvidenceTable
  atomic_unit: AtomicUnitTable
  knowledge_delivery_revision: {
    tenant_id: ColumnType<string, never, never>
    workspace_key: ColumnType<string, never, never>
    source_revision: ColumnType<string, never, never>
    policy_revision: ColumnType<string, never, never>
    index_revision: ColumnType<string, never, never>
    format_version: ColumnType<number, never, never>
    next_validity_change_at: ColumnType<Date | null, never, never>
  }
  chat_fixed_rule_number: ChatFixedRuleNumberTable
  atomic_unit_trash: AtomicUnitTrashTable
  atomic_unit_object_link: AtomicUnitObjectLinkTable
  atomic_unit_derivation_source: AtomicUnitDerivationSourceTable
  atomic_unit_evidence: AtomicUnitEvidenceTable
  atomic_unit_assessment: AtomicUnitAssessmentTable
  atomic_unit_transition: AtomicUnitTransitionTable
  atomic_unit_materialization_operation: AtomicUnitMaterializationOperationTable
  atomic_unit_memory_promotion_link: AtomicUnitMemoryPromotionLinkTable
  atomic_unit_outbox: AtomicUnitOutboxTable
  atomic_unit_head: AtomicUnitHeadTable
  object_enrichment_recipe: ObjectEnrichmentRecipeTable
  object_enrichment_job: ObjectEnrichmentJobTable
  prepared_job: PreparedJobTable
  prepared_object_requirement: PreparedObjectRequirementTable
  semantic_source_admission_checkpoint: SemanticSourceAdmissionCheckpointTable
  rag_chunk: RagChunkTable
  atomic_unit_representation_binding: AtomicUnitRepresentationBindingTable
  prepared_chunk_embedding: PreparedChunkEmbeddingTable
  prepared_retrieval_index_state: PreparedRetrievalIndexStateTable
  object_source: ObjectSourceTable
  source_text_segment: SourceTextSegmentTable
  verified_snippet: VerifiedSnippetTable
  object_field_definition: ObjectFieldDefinitionTable
  object_schema_profile: ObjectSchemaProfileTable
  prepared_object_metadata: PreparedObjectMetadataTable
  prepared_object_question: PreparedObjectQuestionTable
  prepared_object_evidence: PreparedObjectEvidenceTable
  prepared_object_item: PreparedObjectItemTable
  prepared_object_field: PreparedObjectFieldTable
  prepared_object_dependency: PreparedObjectDependencyTable
  prepared_object_relation_candidate: PreparedObjectRelationCandidateTable
  prepared_memory_candidate: PreparedMemoryCandidateTable
  prepared_candidate_review_event: PreparedCandidateReviewEventTable
  object_identity_rejection: ObjectIdentityRejectionTable
  memory_firewall_job: MemoryFirewallJobTable
  prepared_object_projection: PreparedObjectProjectionTable
  prepared_object_signal: PreparedObjectSignalTable
  prepared_source_chain: PreparedSourceChainTable
  prepared_source_chain_edge: PreparedSourceChainEdgeTable
  prepared_visual_evidence_page: PreparedVisualEvidencePageTable
  relationship_type_definition: RelationshipTypeDefinitionTable
  object_relationship: ObjectRelationshipTable
  context_pack_recipe: ContextPackRecipeTable
  prepared_metadata_prompt_revision: PreparedMetadataPromptRevisionTable
  prepared_metadata_prompt_fixture: PreparedMetadataPromptFixtureTable
  prepared_metadata_prompt_eval_run: PreparedMetadataPromptEvalRunTable
  object_prompt_run: ObjectPromptRunTable
  object_prompt_processing_ledger: ObjectPromptProcessingLedgerTable
  aggregation_checkpoints: AggregationCheckpointsTable
  action_log: ActionLogTable
  tool_catalog: ToolCatalogTable
  tool_health: ToolHealthTable
  router_logs: RouterLogTable
  capability_demands: CapabilityDemandsTable
  capabilities: CapabilitiesTable
  capability_versions: CapabilityVersionsTable
  capability_attempts: CapabilityAttemptsTable
  capability_artifacts: CapabilityArtifactsTable
  capability_tests: CapabilityTestsTable
  capability_evaluations: CapabilityEvaluationsTable
  capability_usages: CapabilityUsagesTable
  capability_promotions: CapabilityPromotionsTable
  capability_builder_settings: CapabilityBuilderSettingsTable

  // Memory & State tables
  contact_snapshot: ContactSnapshotTable
  project_snapshot: ProjectSnapshotTable

  // RAG Infrastructure
  knowledge_fragment: KnowledgeFragmentTable

  // Agency tables
  task_board: TaskBoardTable
  task_board_summary: TaskBoardSummaryTable
  task_board_status: TaskBoardStatusTable
  task_board_phase: TaskBoardPhaseTable
  task_board_area: TaskBoardAreaTable
  task_board_category: TaskBoardCategoryTable
  task_tag: TaskTagTable
  board_scope: BoardScopeTable
  board_membership: BoardMembershipTable
  board_membership_origin: BoardMembershipOriginTable
  board_view: BoardViewTable
  board_view_config: BoardViewConfigTable
  board_view_item_position: BoardViewItemPositionTable
  board_query_epoch: BoardQueryEpochTable
  board_query_epoch_current: Pick<BoardQueryEpochTable, 'tenant_id' | 'epoch'>

  // BRD3 entity and typed-field storage — docs/plans/boards/BRD3-entity-and-field-contract.md.
  // Type surface only: the three forward migrations have not been written, so none of these
  // relations exists in any database yet.
  entity_type_definition: EntityTypeDefinitionTable
  custom_entity_record: CustomEntityRecordTable
  entity_field_definition: EntityFieldDefinitionTable
  entity_field_option: EntityFieldOptionTable
  entity_field_value: EntityFieldValueTable
  entity_field_value_option: EntityFieldValueOptionTable
  board_membership_field_value: BoardMembershipFieldValueTable
  board_membership_field_value_option: BoardMembershipFieldValueOptionTable
  task: TaskTable
  work_capture_attachment_grant: WorkCaptureAttachmentGrantTable
  work_capture: WorkCaptureTable
  task_responsibility_mandate: TaskResponsibilityMandateTable
  task_subtask: TaskSubtaskTable
  task_result: TaskResultTable
  task_acceptance_criterion: TaskAcceptanceCriterionTable
  task_link: TaskLinkTable
  work_topic: WorkTopicTable
  work_topic_link: WorkTopicLinkTable
  work_topic_stand: WorkTopicStandTable
  work_topic_tag: WorkTopicTagTable
  agent_harness_session: AgentHarnessSessionTable
  agent_harness_command: AgentHarnessCommandTable
  delivery_acceptance_decision: DeliveryAcceptanceDecisionTable
  delivery_acceptance_evidence: DeliveryAcceptanceEvidenceTable
  task_comment: TaskCommentTable
  task_comment_mention: TaskCommentMentionTable
  ai_chore: AiChoreTable
  ai_proposal: AIProposalTable
  // AgentTable doubles as the plain row type of AgentService, so the defaulted column is added here.
  agent: AgentTable & { harness: Generated<'sara' | ExternalHarness> }
  automation: AutomationTable
  automation_trigger: AutomationTriggerTable
  automation_filter: AutomationFilterTable
  automation_aggregation: AutomationAggregationTable
  automation_action: AutomationActionTable
  automation_destination: AutomationDestinationTable
  automation_guard: AutomationGuardTable
  automation_run: AutomationRunTable
  automation_run_result_snapshot: AutomationRunResultSnapshotTable
  automation_run_item: AutomationRunItemTable
  automation_dedup: AutomationDedupTable
  automation_graph: AutomationGraphTable
  automation_compiled: AutomationCompiledTable
  automation_trace_event: AutomationTraceEventTable
  routing_workbench_skill: RoutingWorkbenchSkillTable
  routing_workbench_run: RoutingWorkbenchRunTable
  taskslab_policy: TaskslabPolicyTable
  taskslab_policy_version: TaskslabPolicyVersionTable
  task_prompt_revision: TaskPromptRevisionTable
  agent_session: AgentSessionTable
  agent_session_event: AgentSessionEventTable
  agent_session_pending_event: AgentSessionPendingEventTable
  proactive_wake_detail: ProactiveWakeDetailTable
  agent_session_progress_event: AgentSessionProgressEventTable
  chat_transcript_part: { tenant_id: string; sha256: string; body_text: string }
  agent_session_context_block: AgentSessionContextBlockTable
  agent_session_ask: AgentSessionAskTable
  agent_session_run: AgentSessionRunTable
  agent_session_step: AgentSessionStepTable
  agent_session_wait: AgentSessionWaitTable
  agent_subprocess_budget_policy: AgentSubprocessBudgetPolicyTable
  agent_subprocess_dispatch: AgentSubprocessDispatchTable
  agent_subprocess_result: AgentSubprocessResultTable
  agent_coordination_message: AgentCoordinationMessageTable
  agent_coordination_message_reply_wait: AgentCoordinationMessageReplyWaitTable
  agent_tool_mutation_repair: AgentToolMutationRepairTable
  ai_employee_task_trigger: AiEmployeeTaskTriggerTable

  // PPW-102 artifact identity + render pipeline (train 13: V20260928180000, V20260928180140,
  // V20260928180320). Column-for-column mirrors of the reviewed DDL.
  artifact_instance: ArtifactInstanceTable
  artifact_revision: ArtifactRevisionTable
  artifact_output: ArtifactOutputTable
  artifact_relation: ArtifactRelationTable
  artifact_render_operation: ArtifactRenderOperationTable

  // AI-Employee tables
  ai_role: AIRoleTable
  ai_policy: AIPolicyTable
  ai_skill: AISkillTable
  agent_skill: AgentSkillTable
  ai_llm_profile: AILLMProfileTable
  ai_work_item: AIWorkItemTable
  ai_approval_request: AIApprovalRequestTable
  team_config: TeamConfigTable
  agent_team_membership: AgentTeamMembershipTable
  policy_assignment: PolicyAssignmentTable
  agent_model_config: AgentModelConfigTable
  ai_runtime_profile: AIRuntimeProfileTable
  ai_runtime_profile_binding: AIRuntimeProfileBindingTable
  ai_call_trace: AICallTraceTable
  ai_tool_call_trace: AIToolCallTraceTable
  ai_provider_attempt: AIProviderAttemptTable
  ai_provider_attempt_outcome: AIProviderAttemptOutcomeTable
  ai_pricing_version: AIPriceVersionTable
  ai_usage_cost_event: AIUsageCostEventTable
  ai_usage_reconciliation_batch: AIUsageReconciliationBatchTable
  ai_usage_reconciliation_item: AIUsageReconciliationItemTable
  ai_usage_reconciliation_event: AIUsageReconciliationEventTable
  ai_usage_reconciliation_current_v1: AIUsageReconciliationCurrentView
  ai_usage_cost_projection_v1: AIUsageCostProjectionView
  ai_usage_attempt_projection_v1: AIUsageAttemptProjectionView
  ai_budget_policy_version: AIBudgetPolicyVersionTable
  ai_budget_reservation: AIBudgetReservationTable
  ai_budget_reservation_event: AIBudgetReservationEventTable
  ai_budget_reservation_current_v1: AIBudgetReservationCurrentView
  ai_workload_resolution_event: AIWorkloadResolutionEventTable
  team_routing: TeamRoutingTable
  agent_user_override: AgentUserOverrideTable
  hat_agent_overlay: HatAgentOverlayTable
  hat_injection_cache: HatInjectionCacheTable
  agent_runs: AgentRunsTable
  agent_todos: AgentTodosTable
  agent_steps: AgentStepsTable
  agent_events: AgentEventsTable
  process_queue: ProcessQueueTable
  hat_runtime_cache: HatRuntimeCacheTable

  // Hats/Context tables
  hats: HatTable
  contact_hats: ContactHatTable
  company_hats: CompanyHatTable
  hat_links: HatLinkTable
  hat_meta: HatMetaTable
  hat_enrichment_proposal: HatEnrichmentProposalTable
  workflow_result_artifact: WorkflowResultArtifactTable
  hat_research_stage: HatResearchStageTable
  hat_research_report: HatResearchReportTable
  hat_research_evidence: HatResearchEvidenceTable
  hat_research_feedback: HatResearchFeedbackTable
  hat_snippet_candidate: HatSnippetCandidateTable
  hat_snippet_decision: HatSnippetDecisionTable
  hat_snippet_applied: HatSnippetAppliedTable
  hat_mail_suggestion_run: HatMailSuggestionRunTable
  hat_mail_suggestion_candidate: HatMailSuggestionCandidateTable
  hat_discovery_run: HatDiscoveryRunTable
  hat_discovery_bundle: HatDiscoveryBundleTable
  hat_discovery_candidate: HatDiscoveryCandidateTable
  hat_filter_profile: HatFilterProfileTable

  // Chat tables
  chat_threads: ChatThreadTable
  chat_delegate_session: ChatDelegateSessionTable
  guest_access: GuestAccessTable
  guest_sign_in: GuestSignInTable
  chat_messages: ChatMessageTable
  subject_last_contact: {
    tenant_id: string
    user_id: string
    object_ref_id: string
    last_turn_id: string
    last_contact_at: Date
    delivered_state: { built_at?: string; versions?: Record<string, string> }
    is_test: boolean
  }
  chat_turn: ChatTurnTable
  chat_user_approval: ChatUserApprovalTable
  chat_message_attachments: ChatMessageAttachmentTable
  chat_thread_folder: ChatThreadFolderTable
  chat_thread_reader_state: ChatThreadReaderStateTable
  chat_upload_draft: ChatUploadDraftTable
  evidence_research_run: EvidenceResearchRunTable
  evidence_research_event: EvidenceResearchEventTable
  evidence_research_candidate: EvidenceResearchCandidateTable
  evidence_research_finding: EvidenceResearchFindingTable
  chat_turn_decision: ChatTurnDecisionTable
  chat_source_space_registry: ChatSourceSpaceRegistryTable

  // Forum tables
  forum_category: ForumCategoryTable
  forum_thread: ForumThreadTable
  forum_post: ForumPostTable
  forum_reaction: ForumReactionTable

  // User Settings & Integrations
  user_settings: UserSettingsTable
  user_preferences: UserPreferencesTable
  tenant_settings: TenantSettingsTable
  platform_runtime_settings: PlatformRuntimeSettingsTable
  model_capability_observation: ModelCapabilityObservationTable
  tenant_api_keys: TenantApiKeysTable
  uconnector_connection: UconnectorConnectionTable
  uconnector_hat_assignment: UconnectorHatAssignmentTable
  uconnector_discovery_run: UconnectorDiscoveryRunTable
  uconnector_resource: UconnectorResourceTable
  uconnector_resource_activation: UconnectorResourceActivationTable
  uconnector_operation_binding: UconnectorOperationBindingTable
  uconnector_field_map: UconnectorFieldMapTable
  uconnector_sync_profile: UconnectorSyncProfileTable
  uconnector_sync_run: UconnectorSyncRunTable
  uconnector_record: UconnectorRecordTable
  uconnector_record_field_index: UconnectorRecordFieldIndexTable
  uconnector_record_version: UconnectorRecordVersionTable
  uconnector_write_request: UconnectorWriteRequestTable
  tool_broker_run: ToolBrokerRunTable
  tool_broker_run_replay_artifact: ToolBrokerRunReplayArtifactTable
  tool_broker_progress_event: ToolBrokerProgressEventTable
  tool_broker_session: ToolBrokerSessionTable
  tool_broker_session_event: ToolBrokerSessionEventTable
  tool_broker_capability_graph_snapshot: ToolBrokerCapabilityGraphSnapshotTable
  tool_broker_capability_graph_node: ToolBrokerCapabilityGraphNodeTable
  tool_broker_capability_graph_edge: ToolBrokerCapabilityGraphEdgeTable
  tool_broker_capability_graph_head: ToolBrokerCapabilityGraphHeadTable
  tool_broker_eval_fixture: ToolBrokerEvalFixtureTable
  tool_broker_eval_run: ToolBrokerEvalRunTable
  tool_broker_eval_case_result: ToolBrokerEvalCaseResultTable
  tool_broker_shadow_diff: ToolBrokerShadowDiffTable
  tool_broker_capability_scorecard: ToolBrokerCapabilityScorecardTable
  tool_broker_evaluation_artifact: ToolBrokerEvaluationArtifactTable
  tool_broker_capability_rollout_decision: ToolBrokerCapabilityRolloutDecisionTable
  tool_broker_write_proposal: ToolBrokerWriteProposalTable
  tool_broker_write_command: ToolBrokerWriteCommandTable
  tool_broker_write_audit: ToolBrokerWriteAuditTable
  review_batch: ReviewBatchTable
  review_item: ReviewItemTable
  review_draft: ReviewDraftTable
  review_decision: ReviewDecisionTable
  review_observation_form: ReviewObservationFormTable
  review_evaluation_handoff: ReviewEvaluationHandoffTable
  review_event: ReviewEventTable
  review_reviewer_key_envelope: ReviewReviewerKeyEnvelopeTable
  review_reviewer_key_revocation: ReviewReviewerKeyRevocationTable
  review_bulk_preview: ReviewBulkPreviewTable
  review_bulk_preview_item: ReviewBulkPreviewItemTable
  review_bulk_confirmation: ReviewBulkConfirmationTable
  workplanner_run: WorkPlannerRunTable
  workplanner_node: WorkPlannerNodeTable
  workplanner_event: WorkPlannerEventTable
  workplanner_queue_intent: WorkPlannerQueueIntentTable
  evidence_dossier: EvidenceDossierTable
  evidence_dossier_claim: EvidenceDossierClaimTable
  evidence_dossier_chain: EvidenceDossierChainTable
  evidence_dossier_file: EvidenceDossierFileTable
  evidence_dossier_person: EvidenceDossierContactTable
  evidence_dossier_false_positive: EvidenceDossierFalsePositiveTable
  evidence_dossier_limitation: EvidenceDossierLimitationTable
  evidence_dossier_reproduction_step: EvidenceDossierReproductionStepTable
  user_notification: UserNotificationTable
  integration_credentials: IntegrationCredentialsTable
  calendar_settings: CalendarSettingsTable
  calendar_events: CalendarEventsTable
  calendar_attendees: CalendarAttendeesTable
  sync_jobs: SyncJobsTable

  // Integrations schema v2
  integration_account: IntegrationAccountTable
  connector_definition_revision: ConnectorDefinitionRevisionTable
  mailbox_identity_profile: MailboxIdentityProfileTable
  integration_secret: IntegrationSecretTable
  integration_sync_profile: IntegrationSyncProfileTable
  integration_connect_intent: IntegrationConnectIntentTable
  integration_oauth_client_config: IntegrationOAuthClientConfigTable
  external_container: ExternalContainerTable
  external_container_state: ExternalContainerStateTable
  sync_run: SyncRunTable
  sync_item: SyncItemTable
  email_thread: EmailThreadTable
  email_message_speaker_view: EmailMessageSpeakerViewTable
  email_message_segment: EmailMessageSegmentTable
  email_action_command: EmailActionCommandTable
  email_message: EmailMessageTable
  email_message_raw: EmailMessageRawTable
  thread_participant: ThreadParticipantTable
  participant_graph_edge: ParticipantGraphEdgeTable
  communication_cohort: CommunicationCohortTable
  communication_workstream: CommunicationWorkstreamTable
  communication_rebuild_job: CommunicationRebuildJobTable
  email_sender_policy: EmailSenderPolicyTable
  email_sender_domain_policy: EmailSenderDomainPolicyTable
  email_sender_policy_suggestion: EmailSenderPolicySuggestionTable
  email_qualification: EmailQualificationTable
  email_semantic: EmailSemanticTable
  email_lane_d_result: EmailLaneDResultTable
  email_classification_reason: EmailClassificationReasonTable
  email_classification_correction: EmailClassificationCorrectionTable
  email_classification_rule: EmailClassificationRuleTable
  email_message_remote_images: EmailMessageRemoteImagesTable
  topic_model_version: TopicModelVersionTable
  topic_cluster: TopicClusterTable
  hat_definition_version: HatDefinitionVersionTable
  hat_prototype_embedding: HatPrototypeEmbeddingTable
  email_message_container: EmailMessageContainerTable
  email_attachment: EmailAttachmentTable
  email_attachment_source: EmailAttachmentSourceTable
  assets: AssetTable
  asset_versions: AssetVersionTable
  asset_text: AssetTextTable
  asset_text_segment: AssetTextSegmentTable
  asset_text_extraction_attempt: AssetTextExtractionAttemptTable
  asset_folders: AssetFolderTable
  asset_folder_map: AssetFolderMapTable
  asset_tags: AssetTagTable
  asset_tag_map: AssetTagMapTable
  asset_entity_links: AssetEntityLinkTable
  asset_audit_log: AssetAuditLogTable
  asset_sources: AssetSourceTable
  asset_processing_jobs: AssetProcessingJobTable
  asset_derivatives: AssetDerivativeTable
  note_folder: NoteFolderTable
  notes: NotesTable
  note_links: NoteLinksTable
  note_versions: NoteVersionsTable
  outbound_send: OutboundSendTable
  external_contact: ExternalContactTable
  contact_point: ContactPointTable
  external_contact_point_link: ExternalContactPointLinkTable
  contact_candidate: ContactCandidateTable
  contact_email_import_candidate: ContactEmailImportCandidateTable
  email_contact_link: EmailContactLinkTable
  calendar_event: CalendarEventV2Table
  calendar_event_reminders: CalendarEventReminderTable
  calendar_attendee: CalendarAttendeeV2Table
  ai_knowledge_record: AIKnowledgeRecordTable
  ai_knowledge_link: AIKnowledgeLinkTable
  ai_knowledge_evidence: AIKnowledgeEvidenceTable
  ai_knowledge_embedding: AIKnowledgeEmbeddingTable
  ai_knowledge_job: AIKnowledgeJobTable
  knowledge_recipe: KnowledgeRecipeTable
  knowledge_source_recipe: KnowledgeSourceRecipeTable
  ai_knowledge_embedding_batch: AIKnowledgeEmbeddingBatchTable
  ai_knowledge_embedding_batch_segment: AIKnowledgeEmbeddingBatchSegmentTable
  ai_knowledge_embedding_batch_item: AIKnowledgeEmbeddingBatchItemTable
  ai_retrieval_trace: AIRetrievalTraceTable
  entity_association: EntityAssociationTable
  ai_embedding_registry: AIEmbeddingRegistryTable
  ai_suggestion: AISuggestionTable
  association_rule: AssociationRuleTable

  // Heartbeat Runtime Tables
  pipeline_run: PipelineRunTable
  heartbeat_tick_health: HeartbeatTickHealthTable
  runtime_instance_heartbeat: RuntimeInstanceHeartbeatTable
  prepared_email_brief: PreparedEmailBriefTable
  prepared_schedule_brief: PreparedScheduleBriefTable
  prepared_calendar_series_brief: PreparedCalendarSeriesBriefTable
  calendar_enrichment_run: CalendarEnrichmentRunTable
  user_semantic_vocabulary: UserSemanticVocabularyTable
  semantic_interpretation_log: SemanticInterpretationLogTable
  source_entity_link: SourceEntityLinkTable
  source_topic_link: SourceTopicLinkTable
  topic_cohort_pack: TopicCohortPackTable
  prepared_feed_item: PreparedFeedItemTable
  prepared_item_user_state: PreparedItemUserStateTable
  feed_item_feedback: FeedItemFeedbackTable
  feed_item_score_override: FeedItemScoreOverrideTable
  learning_event: LearningEventTable
  feed_learning_profile: FeedLearningProfileTable
}

// Type definitions for each table
export interface TenantTable {
  id: Generated<string>
  name: string
  status: Generated<'provisioning' | 'active' | 'suspended' | 'cancelled'>
  settings: Generated<any>
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface TenantBootstrapOperationTable {
  id: Generated<string>
  idempotency_key: string
  request_hash: string
  actor_user_id: string
  reason: string
  request_id: string
  tenant_id: string | null
  tenant_name: string
  owner_email: string
  owner_role: 'admin'
  status: Generated<'running' | 'succeeded' | 'partial' | 'failed'>
  current_step:
    | 'tenant'
    | 'policy'
    | 'search_defaults'
    | 'standard_team'
    | 'runtime_profiles'
    | 'prepared_metadata'
    | 'sara_prompt_defaults'
    | 'invitation_activation'
    | 'complete'
  steps_json: Generated<Record<string, unknown>>
  error_code: string | null
  error_message: string | null
  invitation_id: string | null
  invitation_token_ciphertext: string | null
  invitation_claimed_at: Date | null
  invitation_claimed_by: string | null
  invitation_expires_at: Date | null
  created_at: Generated<Date>
  updated_at: Generated<Date>
  completed_at: Date | null
}

export interface TenantBootstrapOperationEventTable {
  id: Generated<string>
  operation_id: string
  actor_user_id: string | null
  event_type: string
  step_key: string | null
  status: string
  reason: string | null
  request_id: string
  idempotency_key: Generated<string | null>
  detail: Generated<Record<string, unknown>>
  created_at: Generated<Date>
}

export interface PlatformTenantDeletionEventTable {
  id: Generated<string>
  idempotency_key: string
  tenant_id: string
  tenant_name: string
  actor_user_id: string
  reason: string
  internal_note: string | null
  request_id: string
  deleted_row_summary: Generated<Record<string, unknown>>
  created_at: Generated<Date>
}

export interface CredentialReencryptionRunTable {
  id: Generated<string>
  domain: 'api_key' | 'general'
  store_key: string
  tenant_id: string | null
  source_key_version: string
  target_key_version: string
  change_ref: string
  status: Generated<'planned' | 'running' | 'paused' | 'succeeded' | 'failed' | 'cancelled'>
  cursor_json: Generated<Record<string, unknown>>
  discovered_count: Generated<number>
  migrated_count: Generated<number>
  newly_written_count: Generated<number>
  inactive_skipped_count: Generated<number>
  quarantined_count: Generated<number>
  failed_count: Generated<number>
  inventory_checksum: string | null
  last_error_code: string | null
  lease_token: string | null
  lease_expires_at: Date | null
  started_at: Date | null
  completed_at: Date | null
  created_by: string | null
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface CredentialReencryptionQuarantineTable {
  id: Generated<string>
  run_id: string
  tenant_id: string | null
  record_id: string
  error_code: string
  attempt_count: Generated<number>
  first_seen_at: Generated<Date>
  last_seen_at: Generated<Date>
  resolved_at: Date | null
}

export interface ContactTable {
  id: string
  is_active: Generated<boolean>
  tenant_id: string
  record_version: Generated<number>
  title_before?: string | null
  first_name: string
  last_name: string
  title_after?: string | null
  gender?: 'male' | 'female' | 'non-binary' | 'other' | 'unknown' | null
  formality: 'du' | 'Sie' | 'unknown' | null
  nickname?: string | null
  avatar_url?: string | null
  avatar_storage_bucket?: string | null
  avatar_storage_path?: string | null
  avatar_content_type?: string | null
  avatar_uploaded_at?: Date | null
  contacts?: {
    email?: string | null
    phone?: string | null
    role?: string | null
    [key: string]: any // Allow additional contact fields
  }
  notes?: string | null
  metadata?: Record<string, any>
  linkedin_url?: string | null
  preferred_language?: 'de' | 'en' | 'fr' | 'es' | 'it' | 'unknown' | null
  tags?: Record<string, string[]> // JSONB field for tags
  created_at: Date
  updated_at: Date
}

export interface ContactsIdentityRequestTable {
  tenant_id: string
  principal_id: string
  operation: 'create' | 'patch'
  idempotency_key: string
  payload_digest: string
  result_json: unknown | null
  created_at: Generated<Date>
}

export interface ContactRelationTable {
  id: Generated<string>
  contact_id: string
  related_contact_id: string
  type: 'introduced_by' | 'dislikes' | 'collaborator' | 'referred_by' | 'gatekeeper_for'
  weight: number
  source_interaction_id: ColumnType<string | null, string | null | undefined, string | null>
  notes: ColumnType<string | null, string | null | undefined, string | null>
  tenant_id: string
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface ContactCompanyTable {
  id: string
  contact_id: string
  company_id: string
  role_title: string | null
  department: string | null
  email: ColumnType<string | null, string | null | undefined, string | null>
  phone: ColumnType<string | null, string | null | undefined, string | null>
  /** The person's primary employer (one current per person). */
  is_primary: boolean
  /**
   * The company's own primary contact (one current per company), split from `is_primary` by
   * migration M8; absent before it. Read and written only after `employmentHistoryReady`.
   */
  is_company_primary_contact?: boolean
  is_current: Generated<boolean>
  started_at: Date | null
  ended_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  tenant_id: string
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface ContactProjectTable {
  id: string
  contact_id: string
  project_id: string
  role: 'stakeholder' | 'team_member' | 'client' | 'consultant' | 'other' | null
  involvement: number | null
  tenant_id: string
  created_at: Date
}

export interface CompanyTable {
  id: string
  is_active: Generated<boolean>
  tenant_id: string
  master_plan_note_id: string | null
  logo_asset_id: ColumnType<string | null, string | null | undefined, string | null>
  name: string
  industry: string | null
  relationship_type: ColumnType<
    'customer' | 'supplier' | 'partner' | 'private' | 'unclear' | null,
    'customer' | 'supplier' | 'partner' | 'private' | 'unclear' | null | undefined,
    'customer' | 'supplier' | 'partner' | 'private' | 'unclear' | null
  >
  organisation_kind: ColumnType<
    'company' | 'association' | 'political_party' | 'public_authority' | 'foundation' | 'other' | null,
    'company' | 'association' | 'political_party' | 'public_authority' | 'foundation' | 'other' | null | undefined,
    'company' | 'association' | 'political_party' | 'public_authority' | 'foundation' | 'other' | null
  >
  website: string | null
  size: string | null
  contacts: Record<string, any>
  metadata: Record<string, any>
  created_at: Date
  updated_at: Date
  deleted_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  deleted_by: ColumnType<string | null, string | null | undefined, string | null>
  purge_at: ColumnType<Date | null, Date | null | undefined, Date | null>
}

export interface CompanyPostalAddressTable {
  id: Generated<string>
  tenant_id: string
  company_id: string
  value_raw: string
  line_1: string | null
  line_2: string | null
  locality: string | null
  region: string | null
  postal_code: string | null
  country_code: string | null
  label: string | null
  is_primary: Generated<boolean>
  valid_from: Generated<Date>
  valid_to: Date | null
  created_at: Generated<Date>
}

export interface CompanyChannelLinkTable {
  id: Generated<string>
  tenant_id: string
  company_id: string
  contact_point_id: string
  type: 'phone'
  value_raw: string
  label: string | null
  is_primary: Generated<boolean>
  verified: boolean | null
  ambiguous: Generated<boolean>
  valid_from: Generated<Date>
  valid_to: Date | null
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

/** Informational company responsibility; it grants no permissions and performs no task routing. */
export interface CompanyAssigneeTable {
  id: Generated<string>
  tenant_id: string
  company_id: string
  assignee_user_profile_id: string | null
  assigned_agent_id: string | null
  role: string | null
  is_primary: Generated<boolean>
  takes_new_tasks: Generated<boolean>
  created_by_user_profile_id: string | null
  created_by_agent_id: string | null
  created_at: Generated<Date>
}

/** One immutable version of a tenant artifact template (built-ins are code, not rows). */
export interface ArtifactTemplateTable {
  id: Generated<string>
  tenant_id: string
  artifact_type: string
  template_key: string
  version: number
  kind: string
  name: string
  description: Generated<string>
  spec: unknown
  is_active: Generated<boolean>
  created_by_user_id: string | null
  created_at: Generated<Date>
  deleted_at: Date | null
  deleted_by: string | null
  purge_at: Date | null
}

export interface ProjectTable {
  id: string
  tenant_id: string
  company_id: string | null
  hat_id: string
  name: string
  goal: string | null
  description: string | null
  status: string
  priority: string
  metadata: Record<string, any>
  start_date: Date | null
  target_end_date: Date | null
  actual_end_date: Date | null
  deleted_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface ServiceTable {
  id: Generated<string>
  tenant_id: string
  name: string
  vendor_company_id: string | null
  is_active: Generated<boolean>
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface ObjectIdentityCandidateTable {
  id: Generated<string>
  tenant_id: string
  source_object_ref_id: string
  target_object_ref_id: string
  status: Generated<'open' | 'rejected' | 'confirmed'>
  reason: string
  source: string
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface ObjectRefAliasTable {
  id: Generated<string>
  tenant_id: string
  object_ref_id: string
  normalized_form: string
  confirmed_by: string
  source: string
  created_at: Generated<Date>
}

export interface InitiativeOrderColumns {
  /** Tasks created here are numbered orders and follow the order rules. */
  order_rules: Generated<boolean>
  /** The named acceptor may begin without being asked. Starts nobody. */
  automatic_acceptance: Generated<boolean>
  order_prefix: Generated<string | null>
  /** Raised only by the database when a task becomes an order. */
  order_counter: ColumnType<string, never, never>
  /** Login that releases milestones and accepts by default; owner_person_id is a contact. */
  owner_user_profile_id: Generated<string | null>
}

export interface InitiativeTable {
  is_active: Generated<boolean>
  id: string
  tenant_id: string
  hat_id: string
  name: string
  code: string | null
  definition: string | null
  status: 'active' | 'paused' | 'completed' | 'archived'
  type: string
  owner_person_id: string | null
  lead_agent_id: string | null
  strategic_theme_id: string | null
  start_date: string | null
  target_date: string | null
  estimated_weeks: number | null
  notes: string | null
  mission_title: string | null
  mission_statement: string | null
  mission_success_criteria: any
  mission_support_mode: string | null
  mission_energy_profile: string | null
  budget_planned: string | null
  resource_alloc_pct: string | null
  kpi_snapshot_json: any
  // Legacy V1 fields retained for backward compatibility.
  end_date: string | null
  budget_external: string | null
  budget_internal: string | null
  budget_tokens: string | null
  kpi_json: any
  risk_level: string | null
  priority: number | null
  created_at: Date
  updated_at: Date
  archived_at: Date | null
}

export interface TagTable {
  id: string
  tenant_id: string
  name: string
  color: string | null
  created_at: Date
}

export interface InitiativeTagTable {
  initiative_id: string
  tag_id: string
}

export interface StrategyThemeTable {
  id: string
  tenant_id: string
  name: string
  sort_order: number
  created_at: Date
}

export interface MetricRegistryTable {
  id: string
  tenant_id: string
  key: string
  label: string
  unit: string | null
  value_type: string
  source: string | null
  created_at: Date
}

export interface InitiativeGoalTable {
  id: string
  tenant_id: string
  hat_id: string
  initiative_id: string
  title: string
  status: 'active' | 'paused' | 'completed' | 'archived'
  priority: number | null
  start_date: string | null
  end_date: string | null
  metric_id: string
  target_value: string
  notes: string | null
  mission_title: string | null
  mission_statement: string | null
  mission_success_criteria: any
  mission_next_move: string | null
  mission_support_mode: string | null
  mission_energy_profile: string | null
  archived_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface InitiativeGoalCurrentTable {
  goal_id: string
  current_value: string
  updated_at: Date
  updated_by: string | null
}

export interface TaskBoardTable {
  id: string
  default_status_id: Generated<string | null>
  inactivity_days: ColumnType<string, number | undefined, number>
  tenant_id: string
  name: string
  description: string | null
  owner_company_id: Generated<string | null>
  owner_person_id: Generated<string | null>
  owner_type: 'none' | 'initiative' | 'goal'
  initiative_id: string | null
  goal_id: string | null
  hat_id: string | null
  primary_entity_type_id: ColumnType<string | null, string | null | undefined, string | null>
  /** V20261203000717: whether the DB-managed entity_type scope (all entries of the type) applies. */
  type_rule: ColumnType<BoardTypeRule, BoardTypeRule | undefined, BoardTypeRule>
  version: ColumnType<string, string | number | bigint | undefined, string | number | bigint>
  archived_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface TaskBoardSummaryTable {
  board_id: string
  tenant_id: string
  text: string
  updated_at: Generated<Date>
  version: Generated<number>
  written_by_type: 'user' | 'agent'
  written_by_id: string
  written_by_label: string | null
}

export interface TaskBoardStatusTable {
  id: Generated<string>
  tenant_id: string
  board_id: string
  status_group: TaskStatusGroupKey
  label: string
  color: string | null
  sort_order: number
  parked: Generated<boolean>
  legacy_status: TaskWorkflowStatusKey
}

export interface TaskBoardPhaseTable {
  id: Generated<string>
  tenant_id: string
  board_id: string
  name: string
  sort_order: number
}

export interface TaskBoardAreaTable extends TaskBoardPhaseTable {
  phase_id: Generated<string | null>
}

export interface TaskBoardCategoryTable extends TaskBoardPhaseTable {
  color: Generated<string | null>
}

export interface TaskTagTable {
  tenant_id: string
  task_id: string
  tag_id: string
}

/** auto: record Boards include every record of their type, Task Boards do not; on/off force it. */
export type BoardTypeRule = 'auto' | 'on' | 'off'
export type BoardScopeType = 'initiative' | 'goal' | 'filter'
export type BoardScopeMode = 'include' | 'exclude'

type BoardScopeGenerated<T> = ColumnType<T, T | undefined, never>
type BoardScopeMutableGenerated<T> = ColumnType<T, T | undefined, T>

export interface BoardScopeTable {
  id: BoardScopeGenerated<string>
  tenant_id: string
  board_id: string
  scope_type: BoardScopeType | 'entity_type'
  mode: BoardScopeMutableGenerated<BoardScopeMode>
  scope_object_ref_id: string | null
  entity_type_id: string | null
  filter_json: BoardQueryFilter | null
  include_descendants: BoardScopeMutableGenerated<boolean>
  is_default_creation_context: BoardScopeMutableGenerated<boolean>
  sort_order: BoardScopeMutableGenerated<number>
  created_at: BoardScopeGenerated<Date>
  updated_at: BoardScopeMutableGenerated<Date>
}

export type BoardMembershipEffect = 'include' | 'exclude'
export type BoardMembershipResolvedEffect = BoardMembershipEffect | 'none'
export type BoardMembershipOriginKind = 'legacy_primary' | 'explicit' | 'scope'
export type BoardMembershipWinningOriginKind = 'pinned' | BoardMembershipOriginKind

type BoardMembershipGenerated<T> = ColumnType<T, T | undefined, never>
type BoardMembershipMutableGenerated<T> = ColumnType<T, T | undefined, T>
type BoardMembershipMutableGeneratedBigInt = ColumnType<
  string,
  string | number | bigint | undefined,
  string | number | bigint
>

export interface BoardMembershipTable {
  id: BoardMembershipGenerated<string>
  tenant_id: string
  board_id: string
  object_ref_id: string
  is_active: BoardMembershipMutableGenerated<boolean>
  resolved_effect: BoardMembershipResolvedEffect
  winning_origin_kind: BoardMembershipWinningOriginKind | null
  winning_origin_id: string | null
  version: BoardMembershipMutableGeneratedBigInt
  resolved_at: BoardMembershipMutableGenerated<Date>
  created_at: BoardMembershipGenerated<Date>
  updated_at: BoardMembershipMutableGenerated<Date>
}

export interface BoardMembershipOriginTable {
  id: BoardMembershipGenerated<string>
  tenant_id: string
  board_id: string
  membership_id: string
  origin_kind: BoardMembershipOriginKind
  effect: BoardMembershipEffect
  origin_key: string
  board_scope_id: string | null
  created_by: string | null
  created_at: BoardMembershipGenerated<Date>
  updated_at: BoardMembershipMutableGenerated<Date>
}

export interface BoardViewTable {
  id: BoardMembershipGenerated<string>
  tenant_id: string
  board_id: string
  key: string
  name: string
  view_type: string
  is_system: BoardMembershipMutableGenerated<boolean>
  version: BoardMembershipMutableGeneratedBigInt
  created_at: BoardMembershipGenerated<Date>
  updated_at: BoardMembershipMutableGenerated<Date>
}

/**
 * BRD5 saved-view configuration storage.
 *
 * PostgreSQL `int8` revisions are read as decimal strings so optimistic concurrency never narrows
 * through a JavaScript number.
 */
export interface BoardViewConfigTable {
  id: BoardMembershipGenerated<string>
  tenant_id: string
  board_id: string
  key: string
  name: string
  view_type: BoardViewConfig['view_type']
  config_json: BoardViewConfig
  config_revision: BoardMembershipMutableGeneratedBigInt
  visibility: 'private' | 'shared'
  owner_user_id: string | null
  is_default: BoardMembershipMutableGenerated<boolean>
  archived_at: Date | null
  created_at: BoardMembershipGenerated<Date>
  updated_at: BoardMembershipMutableGenerated<Date>
}

export interface BoardViewItemPositionTable {
  id: BoardMembershipGenerated<string>
  tenant_id: string
  view_id: string
  membership_id: string
  group_key: string
  position: ColumnType<string, string | number | bigint, string | number | bigint>
  version: BoardMembershipMutableGeneratedBigInt
  created_at: BoardMembershipGenerated<Date>
  updated_at: BoardMembershipMutableGenerated<Date>
}

/**
 * Tenant-wide invalidation clock for revision-fenced Board query cursors.
 *
 * PostgreSQL `int8` values are intentionally read as strings so no epoch is narrowed through a
 * JavaScript number.
 */
export interface BoardQueryEpochTable {
  tenant_id: string
  epoch: ColumnType<string, string | number | bigint, string | number | bigint>
  updated_at: Date
}

/**
 * BRD3 entity and typed-field storage.
 *
 * The eight tables below are the complete tenant-owned, Board-editable schema frozen in
 * `docs/plans/boards/BRD3-entity-and-field-contract.md`. They are declared here because
 * "a table without a registered interface is unreachable from the service layer" — the contract's
 * own words — so the type surface has to land before `EntitySchemaService` and `EntityValueService`
 * can be written against it.
 *
 * Three properties of these declarations are deliberate:
 *
 * 1. Every enum-typed column reuses the exported type from `@sara/contracts`
 *    (`packages/contracts/src/boards/entity-schema.ts`) rather than restating a string union.
 *    A restatement here would be a second source of truth for a closed enum whose entire purpose
 *    is to have exactly one, and it would drift silently: TypeScript cannot flag a union that
 *    merely *used* to match.
 * 2. The denormalised `field_type` / `field_scope` / `field_is_system` / `field_board_id` columns
 *    on the two value tables are columns, not derived values. They exist so the contract's
 *    composite foreign keys can carry the rule; dropping them from the interface would make the
 *    service layer unable to write a legal row.
 * 3. The physical tables do not exist yet in any database. These are the type surface only —
 *    the three forward migrations are a separate, later change, and nothing in this file issues a
 *    query.
 */

/** Insert- and update-immutable, database-defaulted (`id`, `created_at`). */
type BoardEntityGenerated<T> = ColumnType<T, T | undefined, never>
/** Database-defaulted and updatable (`updated_at`, `status`, `schema_version`, flags). */
type BoardEntityMutableGenerated<T> = ColumnType<T, T | undefined, T>
/** Nullable, optional on insert, updatable. */
type BoardEntityNullable<T> = ColumnType<T | null, T | null | undefined, T | null>
/**
 * `NUMERIC` and `DATE` read back as `string` and `Date` under node-postgres' default type parsers
 * — this repository installs none (`setTypeParser` appears nowhere in `apps/` or `packages/`). The
 * shapes below therefore match the nearest committed precedent, `prepared_object_field` from
 * `20260507_object_intelligence_graph_v1`, which carries the same physical column types and is
 * declared here as `value_number: string | null` / `value_date: Date | null`.
 *
 * The wire contract in `@sara/contracts` speaks strings for both. The conversion is the service
 * boundary's job, and stating the driver's real read type here is what makes that boundary
 * visible instead of implicit.
 */
type BoardEntityNumeric = ColumnType<
  string | null,
  string | number | null | undefined,
  string | number | null
>
type BoardEntityDate = ColumnType<
  Date | null,
  Date | string | null | undefined,
  Date | string | null
>
type BoardEntityJson = ColumnType<unknown, unknown | undefined, unknown>

/**
 * One row per addressable entity type per tenant.
 *
 * `title_field_id` is nullable because the title field is a row in `entity_field_definition`,
 * which references this table: the governed create path inserts the type, inserts its title field,
 * then sets the pointer, all in one transaction.
 */
export interface EntityTypeDefinitionTable {
  id: BoardEntityGenerated<string>
  tenant_id: string
  key: string
  name_singular: string
  name_plural: string
  description: BoardEntityNullable<string>
  icon: BoardEntityNullable<string>
  color: BoardEntityNullable<string>
  entity_kind: BoardEntityKind
  backing_type: BoardEntityBackingType
  /** The `object_ref.object_type` the adapter addresses. Null for a `generic_record` type. */
  backing_object_type: BoardEntityNullable<string>
  /** The physical table BRD4 compiles against. Null for a `generic_record` type. */
  backing_table: BoardEntityNullable<string>
  title_field_id: BoardEntityNullable<string>
  schema_version: BoardEntityMutableGenerated<number>
  status: BoardEntityMutableGenerated<BoardEntityTypeStatus>
  archived_at: BoardEntityNullable<Date>
  created_at: BoardEntityGenerated<Date>
  updated_at: BoardEntityMutableGenerated<Date>
}

/**
 * The generic backing store. Native entities are never inserted here — they are projected through
 * the adapter registry, which is what `non_goals[0]` ("no second object-reference framework")
 * requires.
 *
 * `entity_kind` is denormalised so that `(tenant_id, entity_type_id, entity_kind)` can be a
 * composite foreign key into `entity_type_definition (tenant_id, id, entity_kind)` under a
 * `CHECK (entity_kind = 'custom')`. That is what makes attaching a custom record to a system type
 * — or to another tenant's type — impossible without a trigger.
 */
export interface CustomEntityRecordTable {
  id: BoardEntityGenerated<string>
  tenant_id: string
  entity_type_id: string
  /** Always `'custom'`; carried so the composite foreign key can enforce it. */
  entity_kind: BoardEntityMutableGenerated<Extract<BoardEntityKind, 'custom'>>
  title: string
  /** A stable import/manifest key, never a runtime id. Unique per type where not null. */
  canonical_key: BoardEntityNullable<string>
  created_by_type: BoardRecordCreatedByType
  created_by_id: BoardEntityNullable<string>
  updated_by: BoardEntityNullable<string>
  /** Record-level CAS token; cell value revisions remain independent. */
  record_version: ColumnType<string, string | number | bigint | undefined, string | number | bigint>
  /** Archival is `archived_at`, never a delete; the `object_ref` trigger mirrors it. */
  archived_at: BoardEntityNullable<Date>
  created_at: BoardEntityGenerated<Date>
  updated_at: BoardEntityMutableGenerated<Date>
}

/**
 * One row per field, per entity type, per scope.
 *
 * `board_id` is null for `object` scope and required for `board_membership` scope; key uniqueness
 * is two partial unique indexes rather than one constraint over a nullable column.
 */
export interface EntityFieldDefinitionTable {
  id: BoardEntityGenerated<string>
  tenant_id: string
  entity_type_id: string
  board_id: BoardEntityNullable<string>
  key: string
  name: string
  description: BoardEntityNullable<string>
  field_type: BoardEntityFieldType
  scope: BoardFieldScope
  /** True only for adapter-projected native fields. Their values stay in the native table. */
  is_system: BoardEntityMutableGenerated<boolean>
  native_column: BoardEntityNullable<string>
  is_required: BoardEntityMutableGenerated<boolean>
  is_unique: BoardEntityMutableGenerated<boolean>
  /** Typed literal, validated against `field_type` on the governed write path. */
  default_value: BoardEntityJson
  validation_json: BoardEntityMutableGenerated<Record<string, unknown>>
  config_json: BoardEntityMutableGenerated<Record<string, unknown>>
  sort_order: BoardEntityMutableGenerated<number>
  introduced_in_schema_version: number
  retired_in_schema_version: BoardEntityNullable<number>
  archived_at: BoardEntityNullable<Date>
  created_at: BoardEntityGenerated<Date>
  updated_at: BoardEntityMutableGenerated<Date>
}

/**
 * Select, multi-select and status options. A child of `entity_field_definition`; the governed
 * write path rejects an option on any other field type.
 */
export interface EntityFieldOptionTable {
  id: BoardEntityGenerated<string>
  tenant_id: string
  field_definition_id: string
  key: string
  label: string
  color: BoardEntityNullable<string>
  sort_order: BoardEntityMutableGenerated<number>
  /** At most one per field, as a partial unique index. */
  is_default: BoardEntityMutableGenerated<boolean>
  archived_at: BoardEntityNullable<Date>
  created_at: BoardEntityGenerated<Date>
  updated_at: BoardEntityMutableGenerated<Date>
}

/**
 * Object-scoped values. One row per object per field.
 *
 * The three `field_*` columns are denormalised copies of the definition's `field_type`, `scope`
 * and `is_system`. They turn "right type, right scope, not an adapter-projected native field" into
 * one declarative composite foreign key plus two checks, with no trigger and no cross-table lookup
 * at write time — which is also why a field's type cannot change while values exist.
 */
export interface EntityFieldValueTable {
  id: BoardEntityGenerated<string>
  tenant_id: string
  object_ref_id: string
  field_definition_id: string
  field_type: BoardEntityFieldType
  /** Always `'object'` here; `CHECK (field_scope = 'object')`. */
  field_scope: Extract<BoardFieldScope, 'object'>
  /** Always `false`; `CHECK (field_is_system = FALSE)` makes a native value row unrepresentable. */
  field_is_system: BoardEntityMutableGenerated<false>
  value_text: BoardEntityNullable<string>
  value_number: BoardEntityNumeric
  value_boolean: BoardEntityNullable<boolean>
  value_date: BoardEntityDate
  value_datetime: BoardEntityDate
  value_date_end: BoardEntityDate
  value_json: BoardEntityJson
  /** Single-select and status only; composite FK keeps the option on the same field. */
  option_id: BoardEntityNullable<string>
  updated_by: BoardEntityNullable<string>
  created_at: BoardEntityGenerated<Date>
  updated_at: BoardEntityMutableGenerated<Date>
  /**
   * Optimistic-concurrency token for a Board cell edit (`BIGINT`, read as a decimal string). The
   * database owns it: inserts force `1`, every update and every `*_value_option` change bumps it.
   * Never insertable or updatable from Core. Absent from a database whose revision migration has
   * not been applied, which `hasBoardValueRevisionStorage` measures before any read of it.
   */
  value_revision: ColumnType<string, never, never>
}

/** The `multi_select` child mapping for object-scoped values. */
export interface EntityFieldValueOptionTable {
  tenant_id: string
  value_id: string
  option_id: string
  /** Carried inside the composite FK to the value row, so the mapping exists only for
   * `multi_select`. */
  field_type: Extract<BoardEntityFieldType, 'multi_select'>
  sort_order: BoardEntityMutableGenerated<number>
  created_at: BoardEntityGenerated<Date>
}

/**
 * Board-local values. One row per membership per field, with identical typed columns.
 *
 * `board_id` appears in both composite foreign keys — into `board_membership` and into
 * `entity_field_definition` — which is the declarative form of "Board-local values cannot leak
 * between Boards": a Board A row physically cannot reference a Board B field or membership.
 */
export interface BoardMembershipFieldValueTable {
  id: BoardEntityGenerated<string>
  tenant_id: string
  board_id: string
  board_membership_id: string
  field_definition_id: string
  field_type: BoardEntityFieldType
  /** Always `'board_membership'`; `CHECK (field_scope = 'board_membership')`. */
  field_scope: Extract<BoardFieldScope, 'board_membership'>
  /** `CHECK (field_board_id = board_id)`. */
  field_board_id: string
  value_text: BoardEntityNullable<string>
  value_number: BoardEntityNumeric
  value_boolean: BoardEntityNullable<boolean>
  value_date: BoardEntityDate
  value_datetime: BoardEntityDate
  value_date_end: BoardEntityDate
  value_json: BoardEntityJson
  option_id: BoardEntityNullable<string>
  updated_by: BoardEntityNullable<string>
  created_at: BoardEntityGenerated<Date>
  updated_at: BoardEntityMutableGenerated<Date>
  /**
   * Optimistic-concurrency token for a Board cell edit (`BIGINT`, read as a decimal string). The
   * database owns it: inserts force `1`, every update and every `*_value_option` change bumps it.
   * Never insertable or updatable from Core. Absent from a database whose revision migration has
   * not been applied, which `hasBoardValueRevisionStorage` measures before any read of it.
   */
  value_revision: ColumnType<string, never, never>
}

/** The `multi_select` child mapping for Board-local values. */
export interface BoardMembershipFieldValueOptionTable {
  tenant_id: string
  value_id: string
  option_id: string
  field_type: Extract<BoardEntityFieldType, 'multi_select'>
  sort_order: BoardEntityMutableGenerated<number>
  created_at: BoardEntityGenerated<Date>
}

export interface InitiativeDeliverableTable {
  id: string
  tenant_id: string
  initiative_id: string
  title: string
  description: string | null
  status: 'planned' | 'in_progress' | 'done' | 'blocked'
  due_date: string | null
  owner_person_id: string | null
  owner_agent_id: string | null
  sort_order: number
  created_at: Date
  updated_at: Date
  work_topic_id: Generated<string | null>
  target_text: Generated<string | null>
  current_text: Generated<string | null>
  current_at: Generated<Date | null>
  current_by_user_profile_id: Generated<string | null>
  current_by_agent_id: Generated<string | null>
  released_at: Generated<Date | null>
  released_by_user_profile_id: Generated<string | null>
}

export interface InitiativeStakeholderTable {
  initiative_id: string
  person_id: string | null
  agent_id: string | null
  role: string | null
  influence: number | null
  note: string | null
}

export interface InitiativeDependencyTable {
  tenant_id: string
  initiative_id: string
  depends_on_initiative_id: string
  dependency_type: 'blocks' | 'related' | 'requires'
  note: string | null
  created_at: Date
}

export interface InitiativeContextNoteTable {
  id: string
  initiative_id: string
  tenant_id: string
  hat_id: string
  title: string | null
  content: string
  is_private: boolean
  sort_order: number
  created_by: string | null
  created_at: Date
  updated_at: Date
}

export interface InteractionTable {
  id: string
  tenant_id: string
  hat_id: string
  person_id?: string | null
  contact_id?: string | null
  project_id: string | null
  external_id?: string | null
  channel: string
  channel_thread_key?: string | null
  direction: string
  subject?: string | null
  status?: string | null
  content?: string | null
  metadata: any
  timestamp?: Date
  timestamp_start?: Date
  timestamp_end?: Date | null
  created_at: Date
  updated_at: Date
}

export interface AttachmentTable {
  id: string
  interaction_id: string | null
  storage_path: string
  filename: string
  mime_type: string
  size_bytes: number
  created_at: Date
}

export interface EventTable {
  id: string
  tenant_id: string
  source: string
  source_event_id: string
  raw_data: any
  processed_at: Date | null
  created_at: Date
}

export interface TimelineEventTable {
  id: string
  tenant_id: string
  hat_id: string
  occurred_at: Date
  event_type: string
  actor_contact_id: string | null
  contact_id: string | null
  company_id: string | null
  project_id: string | null
  task_id: string | null
  interaction_id: string | null
  calendar_event_id: string | null
  payload: any
  created_at: Date
}

export interface AuditActivityTable {
  id: string
  tenant_id: string
  trace_id: string
  actor_type: 'user' | 'ai_employee' | 'system'
  actor_id: string
  source: string
  action: 'create' | 'update' | 'delete' | 'soft_delete' | 'restore'
  status: 'success' | 'conflict' | 'failed'
  entity_type: string
  entity_id: string
  parent_entity_type: string | null
  parent_entity_id: string | null
  ip: string | null
  user_agent: string | null
  created_at: Date
  /** Structured, secret-free call detail (24.5 all-tenant recovery audit); null for every other writer. */
  detail?: Record<string, unknown> | null
}

export interface AuditRevisionTable {
  id: string
  tenant_id: string
  activity_id: string
  activity_created_at: Date
  table_name: string
  record_pk: string
  op: 'I' | 'U' | 'D'
  patch: any
  before: any
  after: any
  changed_fields: string[]
  created_at: Date
}

export interface InteractionSessionTable {
  id: string
  tenant_id: string
  user_id: string
  channel: 'app' | 'email' | 'webhook' | 'api'
  started_at: Date
  ended_at: Date | null
}

export interface InteractionEventTable {
  id: string
  tenant_id: string
  session_id: string
  trace_id: string
  actor_type: 'user' | 'ai_employee' | 'system'
  actor_id: string
  event_type: string
  payload: any
  metrics: any
  created_at: Date
}

export interface InteractionDebugTable {
  id: string
  tenant_id: string
  trace_id: string
  session_id: string
  actor_type: 'user' | 'ai_employee' | 'system'
  actor_id: string
  debug_type: 'chain_of_thought' | 'full_prompt' | 'tool_raw_response' | 'context_snapshot'
  debug_payload: string
  created_at: Date
}

export interface UserNotificationTable {
  id: string
  tenant_id: string
  user_id: string
  user_profile_id: string | null
  type: string
  severity: 'info' | 'success' | 'warning' | 'error'
  title: string
  body: string | null
  href: string | null
  entity_type: string | null
  entity_id: string | null
  metadata: Record<string, any>
  dedupe_key: string
  read_at: Date | null
  dismissed_at: Date | null
  resolved_at: Date | null
  toast_shown_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface TelemetryDailyTable {
  tenant_id: string
  day: string
  metric_key: string
  metric_value: number
}

export interface ActionLogTable {
  id: string
  tenant_id: string
  hat_id: string
  agent_id: string | null
  agent_loop_version: string
  trace_id: string
  source: 'chat' | 'agent' | 'automation' | 'ui'
  actor_type: 'user' | 'agent' | 'system'
  actor_id: string
  injection_hash: string | null
  tool_schema_hash: string | null
  idempotency_key: string | null
  intent_json: any
  plan_json: any | null
  result_json: any | null
  status: 'success' | 'error' | 'queued'
  approval_state: 'none' | 'pending' | 'approved' | 'rejected'
  approved_by: string | null
  approved_at: Date | null
  approval_comment: string | null
  error: any | null
  created_at: Date
  updated_at: Date
}

export interface ToolCatalogTable {
  tool_key: string
  status: 'active' | 'deprecated'
  tenant_id: string | null
  catalog_source: 'code' | 'capability'
  owner_scope:
    | 'user_private'
    | 'tenant_private'
    | 'system_candidate'
    | 'system_global'
    | 'internal_only'
  created_from_capability_id: string | null
  created_from_capability_version_id: string | null
  display_name: string
  description: string
  category: string
  tier_default: 'tier1' | 'tier2'
  risk_level: 'read_only' | 'mutation' | 'destructive'
  intent_family: string
  schema_json: any
  schema_hash: string
  keywords: string[]
  negative_keywords: string[]
  requires: any
  search_vector: any
  created_at: Date
  updated_at: Date
}

export interface CapabilityDemandsTable {
  id: string
  tenant_id: string
  user_id: string | null
  source_message_id: string | null
  source_agent_run_id: string | null
  raw_request: string
  normalized_intent: string
  detected_domain: string | null
  detected_objects: any
  detected_side_effects: any
  detected_volume: 'unknown' | 'low' | 'medium' | 'high' | string
  requires_persistent_state: boolean
  requires_new_tool: boolean
  requires_verification: boolean
  can_execute_with_existing_tools: boolean
  missing_capabilities: any
  risk_assessment: any
  status:
    | 'new'
    | 'classified'
    | 'existing_capability_found'
    | 'gap_detected'
    | 'capability_run_created'
    | 'closed'
    | 'ignored'
  linked_capability_id: string | null
  confidence: number | null
  created_at: Date
  updated_at: Date
}

export interface CapabilitiesTable {
  id: string
  tenant_id: string
  slug: string
  name: string
  description: string
  capability_type:
    | 'script'
    | 'tool'
    | 'workflow'
    | 'evaluator'
    | 'classifier'
    | 'extractor'
    | 'context_builder'
    | 'connector_adapter'
    | 'browser_playbook'
    | 'sql_read_model'
  owner_scope:
    | 'user_private'
    | 'tenant_private'
    | 'system_candidate'
    | 'system_global'
    | 'internal_only'
  current_version_id: string | null
  status: 'draft' | 'active' | 'blocked' | 'deprecated' | 'archived'
  created_from_demand_id: string | null
  created_from_agent_run_id: string | null
  created_by_principal_type: 'human' | 'agent' | 'system'
  created_by_principal_id: string | null
  created_at: Date
  updated_at: Date
}

export interface CapabilityVersionsTable {
  id: string
  tenant_id: string
  capability_id: string
  version: number
  status:
    | 'draft'
    | 'spec_generated'
    | 'artifact_generated'
    | 'policy_precheck_failed'
    | 'static_analysis_failed'
    | 'sandbox_testing'
    | 'sandbox_failed'
    | 'evaluation_failed'
    | 'test_passed'
    | 'human_review_required'
    | 'private_active'
    | 'promotion_candidate'
    | 'global_active'
    | 'blocked'
    | 'deprecated'
  runtime_type: 'python_sandbox' | 'sql_readonly' | 'ts_core_tool' | 'workflow' | 'evaluator'
  artifact_type:
    | 'python_script'
    | 'typescript_tool'
    | 'sql_query'
    | 'workflow_definition'
    | 'browser_playbook'
    | 'prompt_template'
    | 'evaluator_spec'
    | 'zod_schema'
    | 'json_schema'
  input_schema: any
  output_schema: any
  required_tools: string[]
  required_permissions: string[]
  required_data_sources: string[]
  risk_level: 'unknown' | 'safe' | 'low' | 'medium' | 'high' | 'critical'
  side_effect_level:
    | 'none'
    | 'read_only'
    | 'draft_only'
    | 'internal_write'
    | 'external_write'
    | 'external_send'
    | 'delete'
    | 'financial'
    | 'legal'
  autonomy_level:
    | 'analyze_only'
    | 'dry_run_only'
    | 'auto_low_risk'
    | 'approval_required'
    | 'manual_only'
  execution_policy: any
  sandbox_policy: any
  evaluator_policy: any
  promotion_policy: any
  score_overall: number | null
  score_success: number | null
  score_safety: number | null
  score_reusability: number | null
  score_cost_efficiency: number | null
  score_determinism: number | null
  score_maintainability: number | null
  created_at: Date
  updated_at: Date
}

export interface CapabilityAttemptsTable {
  id: string
  tenant_id: string
  capability_id: string
  capability_version_id: string
  agent_run_id: string | null
  attempt_number: number
  objective: string
  hypothesis: string
  plan_json: any
  generated_artifact_id: string | null
  status:
    | 'draft'
    | 'generated'
    | 'static_failed'
    | 'sandbox_failed'
    | 'evaluation_failed'
    | 'passed'
    | 'abandoned'
  failure_reason: string | null
  evaluator_result: any
  score: number | null
  created_at: Date
}

export interface CapabilityArtifactsTable {
  id: string
  tenant_id: string
  capability_id: string
  capability_version_id: string
  attempt_id: string | null
  artifact_type:
    | 'python_script'
    | 'typescript_tool'
    | 'sql_query'
    | 'workflow_definition'
    | 'browser_playbook'
    | 'prompt_template'
    | 'evaluator_spec'
    | 'zod_schema'
    | 'json_schema'
  language: string | null
  runtime: string | null
  content_ref: string
  content_hash: string
  entrypoint: string | null
  dependencies: any
  input_schema: any
  output_schema: any
  permissions_requested: string[]
  static_analysis_result: any
  created_at: Date
}

export interface CapabilityTestsTable {
  id: string
  tenant_id: string
  capability_id: string
  capability_version_id: string
  attempt_id: string | null
  test_type:
    | 'schema_test'
    | 'unit_test'
    | 'sandbox_execution'
    | 'golden_case'
    | 'regression_test'
    | 'security_test'
    | 'permission_test'
    | 'side_effect_test'
    | 'performance_test'
  test_input: any
  expected_output: any | null
  actual_output: any | null
  passed: boolean
  score: number | null
  error: string | null
  logs_ref: string | null
  duration_ms: number | null
  cost_estimate_microcents: number
  created_at: Date
}

export interface CapabilityEvaluationsTable {
  id: string
  tenant_id: string
  capability_id: string
  capability_version_id: string
  attempt_id: string | null
  evaluator_type:
    | 'schema_evaluator'
    | 'static_code_evaluator'
    | 'sandbox_evaluator'
    | 'security_evaluator'
    | 'safety_evaluator'
    | 'side_effect_evaluator'
    | 'task_success_evaluator'
    | 'data_quality_evaluator'
    | 'regression_evaluator'
    | 'cost_latency_evaluator'
    | 'promotion_evaluator'
    | 'human_review_evaluator'
  passed: boolean
  score: number | null
  issues: any
  required_changes: any
  risk_flags: any
  promotion_recommendation:
    | 'reject'
    | 'retry'
    | 'private_readonly'
    | 'tenant_private'
    | 'workflow_candidate'
    | 'ts_core_candidate'
    | 'human_review_required'
    | 'global_candidate'
    | null
  created_at: Date
}

export interface CapabilityUsagesTable {
  id: string
  tenant_id: string
  capability_id: string
  capability_version_id: string
  agent_run_id: string | null
  user_id: string | null
  input_hash: string
  output_hash: string | null
  success: boolean
  evaluator_score: number | null
  user_feedback: any | null
  error: string | null
  latency_ms: number | null
  cost_estimate_microcents: number
  created_at: Date
}

export interface CapabilityPromotionsTable {
  id: string
  tenant_id: string
  capability_id: string
  capability_version_id: string
  from_level:
    | 'demand_only'
    | 'ephemeral_script'
    | 'private_readonly'
    | 'tenant_private'
    | 'tenant_workflow'
    | 'core_tool_candidate'
    | 'core_tool_active'
    | 'system_global'
  to_level:
    | 'demand_only'
    | 'ephemeral_script'
    | 'private_readonly'
    | 'tenant_private'
    | 'tenant_workflow'
    | 'core_tool_candidate'
    | 'core_tool_active'
    | 'system_global'
  requested_by_agent_run_id: string | null
  approved_by_principal_type: 'human' | 'agent' | 'system' | null
  approved_by_principal_id: string | null
  promotion_reason: string
  evidence: any
  status: 'requested' | 'approved' | 'rejected' | 'applied' | 'failed'
  created_at: Date
  approved_at: Date | null
}

export interface CapabilityBuilderSettingsTable {
  id: string
  tenant_id: string
  name: string
  description: string | null
  status: 'draft' | 'active' | 'archived'
  is_builtin_default: boolean
  config_json: any
  config_hash: string
  created_by_user_id: string | null
  activated_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface ToolHealthTable {
  tenant_id: string
  tool_key: string
  status: 'ok' | 'degraded' | 'down'
  last_checked_at: Date
  details: any
}

export interface RouterLogTable {
  id: string
  request_id: string
  tenant_id: string
  principal_type: 'human' | 'agent' | 'system' | null
  principal_id: string | null
  hat_id: string | null
  route: string | null
  user_query: string
  user_query_raw: string | null
  signals: any
  candidates: any
  accepted: any
  injected_tools: string[]
  tool_used: string | null
  latency_ms_total: number | null
  latency_ms_fts: number | null
  created_at: Date
}

export interface ContactSnapshotTable {
  id: string
  contact_id: string
  project_id: string | null
  source_event_id: string | null
  version: number
  summary: string | null
  next_action: string | null
  confidence: number | null
  diff: any
  last_interaction_id: string | null
  tenant_id: string
  created_at: Date
  updated_at: Date
}

export interface ProjectSnapshotTable {
  id: string
  project_id: string
  version: number
  summary: string | null
  next_action: string | null
  confidence: number | null
  diff: any
  last_interaction_id: string | null
  tenant_id: string
  created_at: Date
  updated_at: Date
}

export interface KnowledgeFragmentTable {
  id: string
  scope: string
  reference_id: string | null
  last_modified_by_agent_id: string | null
  content: string
  embedding: any // pgvector type
  importance_score: number
  source: string
  last_used_at: Date | null
  usage_count: number
  tenant_id: string
  created_at: Date
  updated_at: Date
}

export type TaskReviewUndo =
  | { action: 'accept' }
  | {
      action: 'move'
      board_id: string | null
      status: TaskWorkflowStatusKey
      status_id: string | null
      waiting_reason: string | null
      area_id?: string | null
      category_id?: string | null
      /** Orders only: accepting a proposal can place it in another Thema or milestone. */
      work_topic_id?: string | null
      milestone_id?: string | null
    }
  | {
      action: 'dismiss'
      board_id: string | null
      status: TaskWorkflowStatusKey
      status_id: string | null
      waiting_reason: string | null
      completed_at: string | null
      closed_reason: string | null
    }

export interface TaskTable {
  id: string
  parent_task_id: string | null
  contact_id?: string | null
  person_id?: string | null
  company_id: string | null
  board_id: string | null
  area_id: Generated<string | null>
  category_id: Generated<string | null>
  milestone_id: Generated<string | null>
  /** Main Thema of an order; filled by the database from the milestone when empty. */
  work_topic_id: Generated<string | null>
  why: Generated<string | null>
  how: Generated<string | null>
  /** Set by the database. A task with a number is an order. */
  order_no: ColumnType<string | null, never, never>
  order_rank: ColumnType<string | null, number | null | undefined, number | null>
  is_incident: Generated<boolean>
  outcome: Generated<WorkOrderOutcome | null>
  closed_at: Generated<Date | null>
  fields_locked_at: Generated<Date | null>
  session_mode: Generated<'automatic' | 'continue' | 'new'>
  acceptance_by: Generated<'inherit' | 'owner' | 'employee'>
  acceptor_agent_id: Generated<string | null>
  /** Accepted orders only; see migration V20261224140000. */
  owner_release: Generated<'pending' | 'released' | 'not_needed' | null>
  owner_release_required: Generated<boolean | null>
  goal_id: string | null
  project_id: string | null
  initiative_id: string | null
  hat_id: string
  agent_loop_version: string
  assignee_user_profile_id: string | null
  assigned_agent_id: string | null
  ai_assignment_mode: 'explicit' | 'team_queue'
  ai_routing_keys: string[]
  ai_assignment_source: 'explicit' | 'delegated' | 'self_claim'
  ai_assignment_version: ColumnType<string, string | number | bigint | undefined, never>
  created_by_user_profile_id: string | null
  created_by_agent_id: string | null
  work_capture_handover: Generated<{
    capture_id: string
    request_id: string
    touched: boolean
  } | null>
  origin_proposal_id: string | null
  title: string
  description: string | null
  status: string
  status_id: Generated<string | null>
  waiting_reason: Generated<string | null>
  closed_reason: Generated<string | null>
  review_state: Generated<'not_reviewed' | 'reviewed' | null>
  origin_kind: Generated<TaskOrigin['origin_kind'] | null>
  origin_ref: Generated<string | null>
  review_undo: Generated<TaskReviewUndo | null>
  control_state: string
  paused_at: Date | null
  stopped_at: Date | null
  start_date: Generated<Date | null>
  effort_minutes: Generated<number | null>
  due_date: Date | null
  priority: string
  priority_rank: ColumnType<number, never, never>
  completed_at: Date | null
  energy_required: string
  cognitive_load: string
  emotional_friction: string
  support_level: number
  runs_per_day_limit: Generated<number>
  support_source: string | null
  friction_reason: string | null
  friction_source: string | null
  friction_reason_details: string | null
  blocked_reason: string | null
  blocked_by_text: string | null
  waiting_for_object_type: string | null
  waiting_for_object_id: string | null
  waiting_for_person_name: string | null
  waiting_since: Date | null
  follow_up_at: Date | null
  definition_of_done: string | null
  next_action: string | null
  last_friction_check_at: Date | null
  last_support_offered_at: Date | null
  last_support_accepted_at: Date | null
  last_support_rejected_at: Date | null
  tenant_id: string
  created_at: Date
  updated_at: Date
  deleted_at: Date | null
}

export interface WorkCaptureAttachmentGrantTable {
  id: Generated<string>
  capture_id: string
  request_id: string
  tenant_id: string
  owner_user_id: string
  task_id: string
  asset_id: string
  asset_version_id: string
  recipient_user_id: string
  granted_at: Generated<Date>
  revoked_at: Generated<Date | null>
}

export interface WorkCaptureTable {
  id: Generated<string>
  tenant_id: string
  owner_user_id: string
  client_request_id: string
  raw_text: string
  source_kind: Generated<'text' | 'media'>
  media_manifest: Generated<Array<{ slot_id: string; kind: 'file' | 'image' | 'voice' }>>
  triage_status: Generated<'not_requested' | 'processing' | 'proposed' | 'deferred' | 'failed'>
  triage_request_id: Generated<string | null>
  triage_requested_at: Generated<Date | null>
  triage_result: Generated<unknown | null>
  triage_error_code: Generated<string | null>
  triage_decision_at: Generated<Date | null>
  state: Generated<'in_box' | 'made_todo' | 'kept_note' | 'handed_over'>
  handover_history: Generated<unknown[]>
  destination_task_id: Generated<string | null>
  destination_routine_id: Generated<string | null>
  destination_note_id: Generated<string | null>
  destination_label: Generated<string | null>
  disposition_at: Generated<Date | null>
  archived_at: Generated<Date | null>
  deleted_at: Generated<Date | null>
  deleted_by: Generated<string | null>
  purge_at: Generated<Date | null>
  retained_reason: Generated<'linked_asset_reference' | null>
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface TaskResponsibilityMandateTable {
  tenant_id: string
  task_id: string
  responsibility_ref: string
  responsible_employee_id: string
  mandate_version: ColumnType<
    string,
    string | number | bigint | undefined,
    string | number | bigint
  >
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface TaskSubtaskTable {
  id: string
  task_id: string
  tenant_id: string
  title: string
  completed: boolean
  status: string
  control_state: string
  paused_at: Date | null
  stopped_at: Date | null
  blocked_reason: string | null
  sort_order: number
  assignee_user_profile_id: string | null
  due_date: Date | null
  started_at: Date | null
  completed_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface TaskAcceptanceCriterionTable {
  id: Generated<string>
  tenant_id: string
  task_id: string
  text: string
  met: Generated<boolean>
  evidence_text: string | null
  evidence_url: string | null
  sort_order: ColumnType<string, number, number>
  created_at: Generated<Date>
  evidence_by_user_profile_id: Generated<string | null>
  evidence_by_agent_id: Generated<string | null>
  evidence_run_id: Generated<string | null>
  evidence_at: Generated<Date | null>
  unmet_state: Generated<'failed' | 'not_measurable_yet' | null>
  verdict_note: Generated<string | null>
}

export type WorkOrderOutcome = 'accepted' | 'faulty' | 'cancelled' | 'replaced' | 'retired'
export type ExternalHarness = 'codex' | 'claude' | 'qwen' | 'dsh'

/** Read as a sentence: task_id <kind> other_task_id. */
export interface TaskLinkTable {
  tenant_id: string
  task_id: string
  kind: 'after' | 'follow_up_of' | 'replaced_by'
  other_task_id: string
  /** Kind `after`: waits for the release by the owner, not only for the acceptance. */
  after_owner_release: Generated<boolean>
  created_at: Generated<Date>
}

/** Thema of any level. Archived, never deleted. */
export interface WorkTopicTable {
  id: Generated<string>
  tenant_id: string
  name: string
  label: Generated<string | null>
  description: Generated<string | null>
  goal: Generated<string | null>
  responsible_user_profile_id: Generated<string | null>
  responsible_agent_id: Generated<string | null>
  acceptor_agent_id: Generated<string | null>
  /** The owner accepts here himself. false without an employee = as the main parent says. */
  owner_accepts: Generated<boolean>
  /** null = as the main parent says. */
  owner_release_required: Generated<boolean | null>
  state: Generated<'ok' | 'broken'>
  sort_order: Generated<number>
  released_at: Generated<Date | null>
  released_by_user_profile_id: Generated<string | null>
  archived_at: Generated<Date | null>
  row_version: ColumnType<string, number | undefined, number>
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface WorkTopicLinkTable {
  tenant_id: string
  parent_topic_id: ColumnType<string, string, never>
  child_topic_id: ColumnType<string, string, never>
  kind: ColumnType<'part_of', 'part_of' | undefined, never>
  is_main: Generated<boolean>
  sort_order: Generated<number>
  created_at: Generated<Date>
}

/** Append only; the highest version counts. */
export interface WorkTopicStandTable {
  id: ColumnType<string, string | undefined, never>
  tenant_id: ColumnType<string, string, never>
  work_topic_id: ColumnType<string, string, never>
  version: ColumnType<number, number, never>
  body: ColumnType<string, string, never>
  written_by_user_profile_id: ColumnType<string | null, string | null | undefined, never>
  written_by_agent_id: ColumnType<string | null, string | null | undefined, never>
  created_at: ColumnType<Date, Date | undefined, never>
}

export interface WorkTopicTagTable {
  tenant_id: string
  work_topic_id: string
  tag_id: string
}

export interface InitiativeDeliverableTagTable {
  tenant_id: string
  initiative_deliverable_id: string
  tag_id: string
}

/** Latest known state of one session of an external harness. */
export interface AgentHarnessSessionTable {
  id: Generated<string>
  tenant_id: string
  agent_id: string
  harness: ExternalHarness
  harness_version: Generated<string | null>
  external_session_id: string
  cwd: Generated<string | null>
  model: Generated<string | null>
  work_topic_id: Generated<string | null>
  current_task_id: Generated<string | null>
  state: Generated<'running' | 'waiting_for_person' | 'idle' | 'ended' | 'unreachable' | 'unknown'>
  raw_state: Generated<string | null>
  waiting_for: Generated<string | null>
  activity_text: Generated<string | null>
  activity_at: Generated<Date | null>
  state_changed_at: Generated<Date>
  observed_at: Generated<Date>
  last_compaction_at: Generated<Date | null>
  controls: Generated<Array<'message' | 'steer' | 'continue' | 'interrupt' | 'stop' | 'approve'>>
  do_not_continue: Generated<boolean>
  created_at: Generated<Date>
}

/** Command from SARA to an external session; the id is the delivery key. */
export interface AgentHarnessCommandTable {
  id: Generated<string>
  tenant_id: string
  agent_id: string
  agent_harness_session_id: Generated<string | null>
  task_id: Generated<string | null>
  kind: 'start' | 'continue' | 'message' | 'interrupt' | 'stop'
  run_purpose: Generated<'work' | 'acceptance' | null>
  session_reason: Generated<string | null>
  body: Generated<string | null>
  state: Generated<'stored' | 'sending' | 'accepted' | 'started' | 'failed' | 'unclear'>
  state_detail: Generated<string | null>
  state_changed_at: Generated<Date>
  settled_at: Generated<Date | null>
  requested_by_user_profile_id: Generated<string | null>
  requested_by_agent_id: Generated<string | null>
  created_at: Generated<Date>
}

export interface TaskResultTable {
  id: string
  task_id: string
  subtask_id: string | null
  tenant_id: string
  result_type: string
  title: string
  content: string | null
  content_json: any
  metadata_json: any
  status: 'draft' | 'final' | 'superseded'
  created_by_user_profile_id: string | null
  created_by_agent_id: string | null
  agent_session_id: string | null
  agent_session_run_id: string | null
  agent_session_step_id: string | null
  created_at: Date
  updated_at: Date
  deleted_at: Date | null
}

/** What a verdict on an order said, with the checks as they stood at that moment. */
export interface OrderVerdict {
  result: 'accepted' | 'released' | 'returned' | 'faulty' | 'reopened'
  checks: Array<{ text: string; met: boolean; unmetState: 'failed' | 'not_measurable_yet' | null; note: string | null }>
}

export interface DeliveryAcceptanceDecisionTable {
  id: Generated<string>
  tenant_id: string
  company_id: string | null
  task_id: string | null
  initiative_deliverable_id: string | null
  decision: 'accepted' | 'rejected' | 'revoked'
  reason: string | null
  decided_by_user_profile_id: string | null
  decided_by_agent_id: string | null
  accepted_contact_id: string | null
  supersedes_decision_id: string | null
  agent_session_run_id: Generated<string | null>
  /** Orders only. */
  order_verdict: Generated<OrderVerdict | null>
  decided_at: Generated<Date>
}

export interface DeliveryAcceptanceEvidenceTable {
  id: Generated<string>
  tenant_id: string
  decision_id: string
  evidence_type: 'text' | 'email' | 'asset' | 'note'
  text_value: string | null
  email_message_id: string | null
  asset_id: string | null
  note_id: string | null
  created_by_user_profile_id: string | null
  created_by_agent_id: string | null
  created_at: Generated<Date>
  revoked_at: Date | null
  revoked_by_user_profile_id: string | null
  revoked_by_agent_id: string | null
  revoke_reason: string | null
}

export interface TaskCommentTable {
  id: string
  task_id: string
  tenant_id: string
  parent_comment_id: string | null
  body: string
  author_user_profile_id: string | null
  author_agent_id: string | null
  created_at: Date
  updated_at: Date
  deleted_at: Date | null
}

export interface TaskCommentMentionTable {
  id: string
  tenant_id: string
  task_comment_id: string
  mentioned_user_profile_id: string | null
  mentioned_agent_id: string | null
  created_at: Date
}

export interface AiChoreTable {
  id: string
  tenant_id: string
  agent_id: string
  agent_loop_version: string
  origin_source_type: string | null
  origin_source_id: string | null
  origin_message_id: string | null
  origin_session_id: string | null
  origin_run_id: string | null
  title: string
  description: string
  status: 'pending' | 'in_progress' | 'done' | 'failed' | 'cancelled'
  result_json: any
  error_json: any
  expected_updated_at: Date | null
  created_at: Date
  updated_at: Date
  completed_at: Date | null
}

export interface TaskslabPolicyTable {
  id: string
  tenant_id: string
  agent_id: string
  name: string
  enabled: boolean
  role_mode: string
  autonomy_level: string
  readiness_rules_json: any
  followup_rules_json: any
  collaboration_rules_json: any
  action_rules_json: any
  prompt_overlay: string | null
  created_at: Date
  updated_at: Date
}

export interface TaskslabPolicyVersionTable {
  id: string
  taskslab_policy_id: string
  tenant_id: string
  version: number
  snapshot_json: any
  created_by_user_profile_id: string | null
  created_at: Date
}

export interface TaskPromptRevisionTable {
  id: string
  tenant_id: string
  revision_number: number
  status: 'draft' | 'published' | 'archived'
  name: string
  description: string | null
  global_prompt: string
  overlay_prompt: string | null
  protocol_policy_json: any
  tool_policy_json: any
  context_policy_json: any
  revision_hash: string
  published_at: Date | null
  created_by_user_profile_id: string | null
  updated_by_user_profile_id: string | null
  created_at: Date
  updated_at: Date
}

export interface AgentSessionTable {
  id: string
  tenant_id: string
  session_type: string
  source_entity_type: string
  source_entity_id: string
  agent_id: string
  agent_loop_version: string
  policy_id: string | null
  model_id: string | null
  status: string
  decision_state: string | null
  awaiting_input: boolean
  last_prompt_hash: string | null
  last_action_log_id: string | null
  next_recheck_at: Date | null
  lock_status: 'idle' | 'processing' | 'yielding'
  session_version: number
  active_run_id: string | null
  lock_acquired_at: Date | null
  lock_expires_at: Date | null
  last_task_snapshot_hash: string | null
  last_task_snapshot_at: Date | null
  cumulative_prompt_tokens: number
  cumulative_completion_tokens: number
  compaction_generation: number
  last_compacted_at: Date | null
  failure_fingerprint: string | null
  consecutive_failures: number
  last_forced_yield_reason: string | null
  active_tool_scope_hash: string | null
  focus_subtask_id: string | null
  focus_subtask_title: string | null
  created_at: Date
  updated_at: Date
}

export interface AgentSessionEventTable {
  id: string
  session_id: string
  tenant_id: string
  run_id: string | null
  event_type: string
  event_payload: any
  created_at: Date
  // Runtime event envelope (P08). Nullable throughout, because the legacy emit sites keep writing
  // rows without these during the dual-write era. See
  // supabase/migrations/DRAFT_agent_session_event_envelope.sql.
  event_id: string | null
  step_id: string | null
  occurred_at: Date | null
  expected_next_within_ms: number | null
  /**
   * bigint. node-pg has no int8 parser registered in this process, so a selected value arrives as a
   * string; inserts accept either. Never read it through `Number(...)`, which rounds above 2^53:
   * keep the decimal string (`canonicalRuntimeEventSequence`) and compare as `bigint`
   * (`parseRuntimeEventSequence`), both in `ai-employees/canonical/runtime/runtimeEvents.ts`.
   */
  sequence: ColumnType<string | null, string | number | null, string | number | null>
}

export interface AgentSessionPendingEventTable {
  // Derived by the wake-column trigger; payload-only writers remain valid.
  cadence_key: Generated<string | null>
  scheduled_due_at: Generated<Date | null>
  outcome: Generated<string | null>
  attempt: Generated<number | null>
  admission_state: Generated<string | null>
  alarm_due_at: Generated<Date | null>
  alarm_notified_at: Generated<Date | null>
  id: string
  session_id: string
  tenant_id: string
  event_type: string
  dedupe_key: string | null
  merge_key: string | null
  event_payload: any
  created_at: Date
  processed_at: Date | null
  disposition: Generated<
    | 'consumed'
    | 'superseded'
    | 'session_ended'
    | 'record_only'
    | 'obsolete_ui_progress'
    | 'obsolete_no_consumer'
    | 'lost'
    | null
  >
}

export interface ProactiveWakeDetailTable {
  wake_id: string
  tenant_id: string
  detail: Record<string, any>
  calendar: unknown | null
  wake_text: string
  detail_sha256: string
  created_at: Generated<Date>
}

export interface AgentSessionProgressEventTable {
  id: string
  session_id: string
  tenant_id: string
  event_type: 'chat.progress'
  dedupe_key: string | null
  merge_key: string | null
  event_payload: any
  created_at: Date
  processed_at: Date | null
}

export interface AgentSessionContextBlockTable {
  previous_block_id: Generated<string | null>
  id: string
  session_id: string
  tenant_id: string
  block_type: string
  generation: number
  content: string
  metadata: any
  created_at: Date
}

export interface AgentSessionAskTable {
  id: string
  session_id: string
  tenant_id: string
  tool_call_id: string
  resume_token: string
  resume_payload: any
  surface_type: string
  surface_ref: any
  status: string
  created_at: Date
  resolved_at: Date | null
}

export interface AgentSessionRunTable {
  id: string
  session_id: string
  tenant_id: string
  run_type: string
  execution_mode: string
  agent_loop_version: string
  decision_state_before: string | null
  decision_state_after: string | null
  stop_reason: string | null
  prompt_hash: string | null
  policy_id: string | null
  model_id: string | null
  tool_scope_hash: string | null
  tool_scope_snapshot_json: any
  scope_kind: Generated<string | null>
  action_log_id: string | null
  ingress_environment: 'production' | 'dev' | 'demo' | null
  ingress_release_sha: string | null
  last_worker_environment: 'production' | 'dev' | 'demo' | null
  last_worker_release_sha: string | null
  cumulative_prompt_tokens: number
  cumulative_completion_tokens: number
  executed_action_count: number
  /** NULL on historical runs: these counters were not measured before their introduction. */
  rejected_steps: Generated<number | null>
  repaired_calls: Generated<number | null>
  error_json: any
  lease_owner: Generated<string | null>
  lease_expires_at: Generated<Date | null>
  lease_generation: Generated<number>
  chat_turn_id: ColumnType<string | null, string | null | undefined, string | null>
  started_at: Date
  finished_at: Date | null
  created_at: Date
  updated_at: Date
  /** What an attempt on an order is for; run_type says how the run was triggered. */
  run_purpose: Generated<'work' | 'acceptance' | null>
  session_decision: Generated<'continued' | 'new' | null>
  session_reason: Generated<string | null>
  agent_harness_session_id: Generated<string | null>
  continued_from_session_id: Generated<string | null>
}

export interface AgentSessionStepTable {
  id: string
  session_id: string
  run_id: string
  tenant_id: string
  step_index: number
  tool_call_id: string
  tool_key: string
  handler_kind: string
  input_json: any
  normalized_input_json: any
  result_json: any
  result_status: string
  latency_ms: number
  token_usage_input: number | null
  token_usage_output: number | null
  action_log_id: string | null
  error_json: any
  created_at: Date
  // Durable step contract (spec C1, agent0826 WS2), added by the
  // agent_session_step_durability migration. Every column is nullable or
  // carries a default, so writers that predate the contract keep working.
  attempt: Generated<number>
  input_hash: string | null
  status: Generated<string>
  checkpoint_json: any
  started_at: Date | null
  completed_at: Date | null
  core_engine_idempotency_key: string | null
}

/**
 * Generic wait/park record for an agent session (P07).
 *
 * `kind`, `status` and `escalation` are plain strings here and unconstrained in SQL on purpose —
 * `CHECK (col IN (...))` on a text column is not deparse-stable in this repository's v0 chain
 * calibration. The authoritative value sets are the `WaitKind` / `WaitStatus` / `WaitEscalation`
 * unions in `ai-employees/canonical/runtime/WaitRequestService.ts`.
 */
export interface AgentSessionWaitTable {
  request_id: string
  tenant_id: string
  session_id: string
  run_id: string | null
  step_id: string | null
  call_id: string | null
  kind: string
  payload_json: any
  wake_at: Date | null
  deadline_at: Date | null
  escalation: string
  resume_token_hash: string
  expected_session_version: number
  status: string
  resolution_json: any
  created_at: ColumnType<Date, Date | undefined, Date>
  updated_at: ColumnType<Date, Date | undefined, Date>
  resolved_at: Date | null
}

/**
 * Governed subprocess budget authority (ACT-03 gate 1). Deliberately not part of the `ai_budget_*`
 * family: those are provider cost-liability projections keyed by provider attempt, while this row
 * carries the per-spawn ceiling and the per-parent-session pool the subprocess snapshot needs.
 * An enabled `tenant` row wins over the `platform` row; `enabled = false` stops new spawns under
 * that scope without a deploy.
 */
export interface AgentSubprocessBudgetPolicyTable {
  id: string
  scope: 'platform' | 'tenant'
  tenant_id: string | null
  enabled: boolean
  per_subprocess_input_tokens: number
  per_subprocess_output_tokens: number
  per_subprocess_tool_calls: number
  per_subprocess_cost_micros: number
  parent_session_input_tokens: number
  parent_session_output_tokens: number
  parent_session_tool_calls: number
  parent_session_cost_micros: number
  source_revision: string
  created_by: string
  created_at: ColumnType<Date, Date | undefined, Date>
  updated_at: ColumnType<Date, Date | undefined, Date>
}

/**
 * Immutable P10 same-employee subprocess dispatch contract. Schema staging remains deferred;
 * productive creation stays disabled until P11/P12 and the canonical child-session seam land.
 */
export interface AgentSubprocessDispatchTable {
  id: string
  tenant_id: string
  owner_employee_id: string
  root_session_id: string
  parent_session_id: string
  parent_run_id: string
  parent_step_id: string
  parent_tool_call_id: string
  child_session_id: string
  objective: string
  expected_output_schema_json: Record<string, unknown>
  context_refs_json: unknown[]
  evidence_refs_json: unknown[]
  allowed_tools_json: string[]
  denied_tools_json: string[]
  write_scope_json: { data_scopes: string[]; write_scopes: string[] }
  budget_reserved_json: Record<string, number>
  policy_snapshot_ref: string
  idempotency_key: string
  deadline_at: Date
  created_at: ColumnType<Date, Date | undefined, Date>
}

/**
 * Immutable P11 terminal subprocess result plus its mutable mechanical delivery outbox fields.
 * The corresponding SQL remains an inert draft and no productive delivery lane is registered.
 */
export interface AgentSubprocessResultTable {
  id: string
  tenant_id: string
  subprocess_id: string
  terminal_status:
    | 'completed'
    | 'failed'
    | 'needs_input'
    | 'budget_exhausted'
    | 'deadline_exceeded'
    | 'cancelled'
  result_json: unknown
  evidence_refs_json: unknown[]
  artifact_refs_json: unknown[]
  created_refs_json: unknown[]
  unresolved_json: unknown[]
  next_actions_json: unknown[]
  schema_valid: boolean
  outbox_state: 'pending' | 'delivering' | 'delivered' | 'delivery_blocked'
  attempt: ColumnType<number, number | undefined, number>
  next_attempt_at: ColumnType<Date, Date | undefined, Date>
  lease_owner: string | null
  lease_generation: ColumnType<number, number | undefined, number>
  lease_until: Date | null
  blocked_reason: string | null
  created_at: ColumnType<Date, Date | undefined, Date>
  delivered_at: Date | null
}

/** `database/migrations/V20260918050000__mailbox_send_path_foundation.sql`. */
export interface AgentCoordinationMessageTable {
  id: string
  tenant_id: string
  sender_employee_id: string
  recipient_employee_id: string
  recipient_session_id: string | null
  conversation_id: string
  reply_to_message_id: string | null
  related_object_type:
    | 'task'
    | 'ai_chore'
    | 'agent_subprocess_dispatch'
    | 'agent_subprocess_result'
    | null
  related_object_id: string | null
  kind: 'inform' | 'question' | 'blocker' | 'review_request' | 'handoff' | 'reply'
  subject: string | null
  body: string
  expects_reply: boolean
  priority: 'low' | 'normal' | 'high'
  evidence_refs_json: unknown[]
  artifact_refs_json: unknown[]
  idempotency_key: string
  idempotency_fingerprint: string
  sender_team_config_id: string
  sender_team_config_version: number
  sender_team_config_hash: string
  recipient_team_config_id: string
  recipient_team_config_version: number
  recipient_team_config_hash: string
  action_log_id: string | null
  delivery_state: 'pending' | 'delivering' | 'delivered' | 'delivery_blocked'
  interaction_state: 'open' | 'acknowledged' | 'replied' | 'closed'
  created_at: ColumnType<Date, Date | undefined, Date>
}

/** `database/migrations/V20260918050000__mailbox_send_path_foundation.sql`. */
export interface AgentCoordinationMessageReplyWaitTable {
  tenant_id: string
  request_message_id: string
  conversation_id: string
  sender_employee_id: string
  kind: 'message_reply'
  deadline: null
  escalation: 'notify'
  implicit_timer: boolean
  status: 'open' | 'resolved'
  reply_message_id: string | null
  created_at: ColumnType<Date, Date | undefined, Date>
  resolved_at: Date | null
}

export interface AgentToolMutationRepairTable {
  id: string
  tenant_id: string
  session_id: string | null
  run_id: string | null
  step_id: string | null
  tool_call_id: string | null
  tool_name: string
  source_type: 'task'
  parent_task_id: string | null
  target_task_id: string | null
  result_entity_type: string | null
  result_entity_id: string | null
  original_input_json: Record<string, any>
  normalized_input_json: Record<string, any>
  error_json: Record<string, any> | null
  status: 'pending' | 'retrying' | 'succeeded' | 'failed' | 'reconciled' | 'blocked'
  attempts: number
  max_attempts: number
  next_retry_at: Date | null
  last_attempt_at: Date | null
  resolved_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface AiEmployeeTaskTriggerTable {
  id: string
  tenant_id: string
  task_id: string
  agent_id: string
  agent_loop_version: string
  first_seen_at: Date
  last_seen_task_updated_at: Date
  last_observed_actor_type: string | null
  last_observed_actor_id: string | null
  stable_heartbeat_count: number
  last_dispatched_at: Date | null
  last_dispatch_reason: string | null
  created_at: Date
  updated_at: Date
}

export interface AIProposalTable {
  id: string
  interaction_id: string | null
  agent_id: string
  hat_id: string
  person_id: string | null
  contact_id?: string | null
  project_id: string | null
  company_id?: string | null
  type: string
  status: string
  title: string
  summary: string | null
  original_text: string
  final_text: string | null
  actions: any
  plan: any
  source_automation_run_id: string | null
  auto_execute: boolean
  was_edited: boolean
  feedback_notes: string | null
  cost_tokens: number
  performance_metrics: any
  accepted_at: Date | null
  decided_by_user_profile_id?: string | null
  decided_at?: Date | null
  executed_at: Date | null
  tenant_id: string
  created_at: Date
  updated_at: Date
}

export interface AutomationTable {
  id: string
  tenant_id: string
  name: string
  description: string | null
  is_enabled: boolean
  dry_run_only: boolean
  enable_writes: boolean
  write_protected: boolean
  write_protected_at: Date | null
  write_protected_by: string | null
  created_by: string | null
  updated_by: string | null
  created_at: Date
  updated_at: Date
  holder_agent_id: string | null
  signoff_user_id: string | null
  report_failures: Generated<boolean>
  origin: string | null
}

export interface AutomationTriggerTable {
  id: string
  automation_id: string
  trigger_type: 'event' | 'schedule' | 'manual'
  event_key: string | null
  schedule_cron: string | null
  schedule_timezone: string | null
  source_provider: string | null
  created_at: Date
  cadence: any | null
  next_run_at: Date | null
  prepare_before_minutes: number | null
  overlap_policy: Generated<string>
  misfire_policy: Generated<string>
}

export interface AutomationFilterTable {
  id: string
  automation_id: string
  entity_type: string
  conditions: any
  created_at: Date
}

export interface AutomationAggregationTable {
  id: string
  automation_id: string
  mode: 'single' | 'batch'
  max_items: number | null
  window: string | null
  group_by: string | null
  dedup_key: string | null
  created_at: Date
}

export interface AutomationActionTable {
  id: string
  automation_id: string
  action_type: 'ai_agent' | 'system'
  agent_id: string | null
  system_action_key: string | null
  inputs: any
  outputs: any
  created_at: Date
}

export interface AutomationDestinationTable {
  id: string
  automation_id: string
  destination_type:
    | 'task'
    | 'note'
    | 'deal'
    | 'ticket'
    | 'slack'
    | 'email'
    | 'webhook'
    | 'audit_only'
  destination_ref: any
  created_at: Date
}

export interface AutomationGuardTable {
  id: string
  automation_id: string
  guard_type:
    | 'permission_check'
    | 'rate_limit'
    | 'quiet_hours'
    | 'requires_approval'
    | 'dry_run_only'
  config: any
  created_at: Date
}

export interface AutomationRunTable {
  id: string
  tenant_id: string
  automation_id: string
  trace_id: string
  user_id: string | null
  hat_id: string | null
  effective_config_hash: string | null
  graph_hash: string | null
  compiled_hash: string | null
  inputs_snapshot: any
  status: 'queued' | 'running' | 'success' | 'partial' | 'failed' | 'blocked'
  started_at: Date
  finished_at: Date | null
  input_count: number
  output_count: number
  error: any
  created_at: Date
  planned_at: Date | null
  run_kind: Generated<string>
}

export interface AutomationRunItemTable {
  id: string
  automation_run_id: string
  entity_type: string
  entity_id: string
  approval_blocked_by_action_log_id: string | null
  action_results: any
  status: 'success' | 'skipped' | 'failed' | 'blocked'
  error: any
  created_at: Date
}

export interface AutomationRunResultSnapshotTable {
  id: string
  tenant_id: string
  automation_run_id: string
  automation_id: string
  trace_id: string
  status: string
  result_json: any
  created_at: Date
  updated_at: Date
}

export interface AutomationDedupTable {
  automation_id: string
  dedup_key: string
  expires_at: Date
  created_at: Date
}

export interface AutomationGraphTable {
  automation_id: string
  graph_json: any
  graph_hash: string
  graph_version: Generated<number>
  updated_at: Date
}

export interface AutomationCompiledTable {
  automation_id: string
  compiled_version: number
  compiled_ir: any
  compiled_hash: string
  compiled_at: Date
  compiler_meta: any
}

export interface AutomationTraceEventTable {
  id: string
  tenant_id: string
  automation_run_id: string
  trace_id: string
  node_id: string
  event_type: string
  payload: any
  created_at: Date
}

export interface RoutingWorkbenchSkillTable {
  id: Generated<string>
  tenant_id: string
  key: string
  name: string
  description: string | null
  module: string
  route_ref: string
  element_type: string
  expression: string
  expression_ast_json: any
  decision_config_json: any
  target_config_json: any
  sample_config_json: any
  version: number
  active: Generated<boolean>
  created_by: string | null
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface RoutingWorkbenchRunTable {
  id: Generated<string>
  tenant_id: string
  skill_id: string | null
  route_ref: string
  element_type: string
  record_id: string
  mode: 'dry-run' | 'preview'
  input_json: any
  result_json: any
  trace_json: any
  status: 'success' | 'warning' | 'error'
  duration_ms: Generated<number>
  created_by: string | null
  created_at: Generated<Date>
}

export interface AgentTable {
  id: string
  name: string
  agent_key: string
  display_name: string
  role: string // Keep for backwards compatibility
  capabilities: any // Keep for backwards compatibility
  active_projects: any
  tenant_id: string
  status: 'active' | 'disabled' | 'archived' // NEW
  default_role_id: string | null // NEW
  policy_id: string | null // NEW
  personality_profile_id: string | null // NEW
  llm_profile_id: string | null // NEW
  created_by: 'user' | 'sara' | 'system' // NEW
  hat_id: string | null // NEW
  avatar_url: string | null
  avatar_storage_bucket: string | null
  avatar_storage_path: string | null
  avatar_content_type: string | null
  avatar_uploaded_at: Date | null
  prompt_fragment: string | null
  department: string | null
  role_name: string | null
  reports_to_role_name: string | null
  presence: string | null
  created_at: Date
  updated_at: Date
}

// ============================================================
// AI-Employee Tables (Milestone 18)
// ============================================================

// AI Roles
export interface AIRoleTable {
  id: string
  tenant_id: string
  name: string
  responsibilities: string | null
  default_policy_id: string | null
  created_at: Date
  updated_at: Date
}

// AI Policies
export interface AIPolicyTable {
  id: string
  tenant_id: string
  name: string
  description: string | null
  allowed_tools: any // JSONB: string[]
  data_scope: any // JSONB: { projects: string[], companies: string[], contacts: string[] }
  approval_rules: any // JSONB: Record<string, string[]>
  rate_limits: any // JSONB: Record<string, { max_calls: number; period: string }>
  type?: string // 'default' | 'role_based' | 'custom'
  is_default?: boolean // Marks the default policy for tenants
  is_system?: boolean // System policies cannot be deleted
  created_at: Date
  updated_at: Date
}

// AI Skills
export interface AISkillTable {
  id: string
  tenant_id: string
  name: string
  level: 1 | 2 | 3 | 4 | 5
  evidence: string | null
  created_at: Date
  updated_at: Date
}

export interface AgentSkillTable {
  agent_id: string
  skill_id: string
  assigned_at: Date
}

// LLM Profiles
export interface AILLMProfileTable {
  id: string
  tenant_id: string
  name: string
  model: string
  temperature: number
  max_tokens: number
  provider: 'anthropic' | 'openai' | 'deepseek'
  created_at: Date
  updated_at: Date
}

// Work Items
export interface AIWorkItemTable {
  id: string
  project_id: string | null
  assigned_agent_id: string | null
  source_thread_id: string | null
  required_skills: any // JSONB: string[]
  required_tools: any // JSONB: string[]
  status: 'open' | 'in_progress' | 'blocked' | 'done'
  final_post_id: string | null
  started_at: Date | null
  completed_at: Date | null
  created_at: Date
  updated_at: Date
}

// Approval Requests
export interface AIApprovalRequestTable {
  id: string
  work_item_id: string
  requested_by_agent_id: string | null
  approver_id: string | null
  status: 'pending' | 'approved' | 'rejected'
  reason: string | null
  response: string | null
  created_at: Date
  responded_at: Date | null
}

export interface TeamConfigTable {
  id: string
  tenant_id: string
  version: number
  status: 'draft' | 'active' | 'archived'
  hash: string
  created_by: string
  created_at: Date
  activated_at: Date | null
}

export interface AgentTeamMembershipTable {
  team_config_id: string
  agent_id: string
  is_enabled: boolean
  sort_order: number
}

export interface PolicyAssignmentTable {
  id: string
  tenant_id: string
  principal_type: 'human' | 'agent'
  principal_id: string
  policy_id: string
  scope_hat_id: string | null
  created_at: Date
}

export interface AgentModelConfigTable {
  agent_id: string
  provider: string
  model: string
  temperature: number | null
  max_tokens: number | null
  json_mode: boolean
  updated_at: Date
}

export interface AIRuntimeProfileTable {
  id: string
  tenant_id: string
  profile_key: string
  label: string
  description: string | null
  provider: string
  model: string
  protocol: string
  is_enabled: boolean
  is_system: boolean
  max_tokens: number | null
  temperature: number | null
  top_p: number | null
  presence_penalty: number | null
  frequency_penalty: number | null
  response_format: Record<string, any>
  reasoning_enabled: boolean
  reasoning_effort: string | null
  thinking_enabled: boolean
  thinking_config: Record<string, any>
  tool_mode: 'none' | 'auto' | 'required' | 'provider_default'
  runtime_flags: Record<string, any>
  created_at: Date
  updated_at: Date
}

export interface AIRuntimeProfileBindingTable {
  id: string
  tenant_id: string
  runtime_key: string
  scope_type: 'global' | 'user' | 'agent' | 'hat' | 'source' | 'recipe' | 'session'
  scope_id: string | null
  profile_id: string
  priority: number
  condition: Record<string, any>
  is_active: boolean
  created_at: Date
  updated_at: Date
}

export interface AICallTraceTable {
  id: string
  tenant_id: string
  trace_id: string
  runtime_key: string
  provider: string
  model: string
  protocol: string
  profile_id: string | null
  binding_id: string | null
  status: 'success' | 'error' | 'tool_calls' | 'incomplete'
  stop_reason: string | null
  request_summary: Record<string, any>
  response_summary: Record<string, any>
  protocol_state_summary: Record<string, any>
  input_tokens: number | null
  output_tokens: number | null
  reasoning_tokens: number | null
  total_tokens: number | null
  error: Record<string, any> | null
  created_at: Date
}

export interface AIToolCallTraceTable {
  id: string
  tenant_id: string
  ai_call_trace_id: string | null
  trace_id: string
  tool_call_id: string
  provider_call_id: string | null
  tool_name: string
  raw_arguments: string | null
  normalized_arguments: Record<string, any> | null
  result_summary: Record<string, any> | null
  validation_status: 'valid' | 'normalized' | 'invalid'
  execution_status: 'success' | 'failed' | 'skipped'
  error: Record<string, any> | null
  created_at: Date
}

export interface AIProviderAttemptTable {
  id: string
  idempotency_key: string
  tenant_id: string
  actor_kind: 'user' | 'service' | 'system'
  actor_user_id: string | null
  service_principal: string | null
  logical_request_id: string
  trace_id: string | null
  run_id: string | null
  thread_id: string | null
  job_id: string | null
  message_id: string | null
  batch_item_id: string | null
  tool_round: number | null
  retry_number: number
  parent_attempt_id: string | null
  workload: string
  runtime_key: string
  lane: string
  agent_id: string | null
  hat_id: string | null
  profile_id: string | null
  binding_id: string | null
  provider: string
  resolved_provider: string
  requested_model: string
  resolved_model: string
  credential_id: string | null
  protocol: string
  endpoint_fingerprint: string
  stream_requested: boolean
  request_max_output_tokens: number | null
  started_at: Date
  deadline_at: Date | null
  created_at: Date
}

export interface AIProviderAttemptOutcomeTable {
  attempt_id: string
  tenant_id: string
  terminal_status: 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'unknown'
  ended_at: Date
  latency_ms: number
  first_chunk_ms: ColumnType<string | null, number | null | undefined, never>
  stream_completed: boolean | null
  http_status: number | null
  provider_request_id: string | null
  reported_model: string | null
  input_tokens: number | null
  cached_input_tokens: number | null
  cache_write_input_tokens: number | null
  output_tokens: number | null
  reasoning_tokens: number | null
  total_tokens: number | null
  audio_input_tokens: number | null
  audio_output_tokens: number | null
  other_units: Record<string, number>
  usage_quality: 'provider_reported' | 'estimated' | 'unknown'
  raw_provider_usage: Record<string, unknown> | null
  usage_parser_version: string
  provider_error_type: string | null
  provider_error_code: string | null
  provider_error_message: Generated<string | null>
  error_class: string | null
  error_code: string | null
  created_at: Date
}

type AIUsageReadOnly<T> = ColumnType<T, never, never>
type AIUsageAppendOnly<T, Insert = T> = ColumnType<T, Insert, never>

export interface AIPriceVersionTable {
  id: AIUsageReadOnly<string>
  scope: AIUsageReadOnly<'platform' | 'tenant'>
  tenant_id: AIUsageReadOnly<string | null>
  resolved_provider: AIUsageReadOnly<string>
  credential_alias: AIUsageReadOnly<string | null>
  exact_model: AIUsageReadOnly<string>
  protocol: AIUsageReadOnly<string>
  sku: AIUsageReadOnly<string>
  unit: AIUsageReadOnly<string>
  currency: AIUsageReadOnly<string>
  rate_micros: AIUsageReadOnly<string>
  unit_quantity: AIUsageReadOnly<string>
  prompt_tokens_min: AIUsageReadOnly<string | null>
  prompt_tokens_max: AIUsageReadOnly<string | null>
  effective_from: AIUsageReadOnly<Date>
  effective_until: AIUsageReadOnly<Date>
  source_kind: AIUsageReadOnly<
    'provider_public' | 'provider_reported' | 'contract' | 'manual' | 'migration'
  >
  source_revision: AIUsageReadOnly<string>
  created_by: AIUsageReadOnly<string>
  created_at: AIUsageReadOnly<Date>
}

export interface AIUsageCostEventTable {
  id: AIUsageAppendOnly<string>
  tenant_id: AIUsageAppendOnly<string>
  attempt_id: AIUsageAppendOnly<string>
  idempotency_key: AIUsageAppendOnly<string>
  event_type: AIUsageAppendOnly<
    'estimated' | 'provider_reported' | 'reconciled' | 'adjustment' | 'unknown'
  >
  sku: AIUsageAppendOnly<string>
  unit: AIUsageAppendOnly<string>
  quantity: AIUsageAppendOnly<string | null, string | number | bigint | null>
  amount_micros: AIUsageAppendOnly<string | null, string | number | bigint | null>
  currency: AIUsageAppendOnly<string | null>
  price_version_id: AIUsageAppendOnly<string | null>
  related_cost_event_id: AIUsageAppendOnly<string | null>
  reason_code: AIUsageAppendOnly<string>
  calculation_version: AIUsageAppendOnly<string>
  source_ref: AIUsageAppendOnly<string | null>
  occurred_at: AIUsageAppendOnly<Date>
  created_at: AIUsageAppendOnly<Date>
}

export interface AIUsageReconciliationBatchTable {
  id: AIUsageReadOnly<string>
  idempotency_key: AIUsageReadOnly<string>
  tenant_id: AIUsageReadOnly<string | null>
  resolved_provider: AIUsageReadOnly<string>
  credential_alias: AIUsageReadOnly<string | null>
  source_kind: AIUsageReadOnly<'usage_export' | 'invoice' | 'provider_api'>
  source_ref: AIUsageReadOnly<string>
  source_digest: AIUsageReadOnly<string>
  period_from: AIUsageReadOnly<Date>
  period_until: AIUsageReadOnly<Date>
  declared_item_count: AIUsageReadOnly<string | null>
  imported_at: AIUsageReadOnly<Date>
  created_by: AIUsageReadOnly<string>
  created_at: AIUsageReadOnly<Date>
}

export interface AIUsageReconciliationItemTable {
  id: AIUsageReadOnly<string>
  batch_id: AIUsageReadOnly<string>
  tenant_id: AIUsageReadOnly<string | null>
  resolved_provider: AIUsageReadOnly<string>
  credential_alias: AIUsageReadOnly<string | null>
  provider_record_id: AIUsageReadOnly<string>
  provider_request_id: AIUsageReadOnly<string | null>
  reported_model: AIUsageReadOnly<string | null>
  sku: AIUsageReadOnly<string>
  unit: AIUsageReadOnly<string>
  quantity: AIUsageReadOnly<string | null>
  amount_micros: AIUsageReadOnly<string | null>
  currency: AIUsageReadOnly<string | null>
  occurred_at: AIUsageReadOnly<Date>
  evidence_available_at: AIUsageReadOnly<Date>
  created_at: AIUsageReadOnly<Date>
}

export type AIUsageReconciliationState =
  | 'exact'
  | 'probable'
  | 'unmatched'
  | 'disputed'
  | 'delayed'
  | 'adjusted'

export interface AIUsageReconciliationEventTable {
  id: AIUsageReadOnly<string>
  item_id: AIUsageReadOnly<string>
  tenant_id: AIUsageReadOnly<string | null>
  attempt_id: AIUsageReadOnly<string | null>
  related_cost_event_id: AIUsageReadOnly<string | null>
  idempotency_key: AIUsageReadOnly<string>
  reconciliation_state: AIUsageReadOnly<AIUsageReconciliationState>
  match_confidence_bps: AIUsageReadOnly<number>
  reason_code: AIUsageReadOnly<string>
  match_version: AIUsageReadOnly<string>
  observed_at: AIUsageReadOnly<Date>
  created_by: AIUsageReadOnly<string>
  created_at: AIUsageReadOnly<Date>
}

export interface AIUsageReconciliationCurrentView {
  item_id: string
  batch_id: string
  item_tenant_id: string | null
  tenant_id: string | null
  attempt_id: string | null
  related_cost_event_id: string | null
  resolved_provider: string
  credential_alias: string | null
  provider_record_id: string
  provider_request_id: string | null
  reported_model: string | null
  sku: string
  unit: string
  quantity: string | null
  amount_micros: string | null
  currency: string | null
  item_occurred_at: Date
  evidence_available_at: Date
  reconciliation_state: AIUsageReconciliationState
  match_confidence_bps: number
  reason_code: string
  match_version: string
  observed_at: Date
}

export interface AIUsageCostProjectionView {
  tenant_id: string
  attempt_id: string
  sku: string
  unit: string
  currency: string | null
  estimated_amount_micros: string
  provider_reported_amount_micros: string
  reconciled_amount_micros: string
  adjustment_amount_micros: string
  estimated_event_count: string
  provider_reported_event_count: string
  reconciled_event_count: string
  adjustment_event_count: string
  unknown_event_count: string
  effective_quality: 'estimated' | 'provider_reported' | 'reconciled' | 'unknown'
  effective_amount_micros: string | null
  first_cost_at: Date
  last_cost_at: Date
}

export interface AIUsageAttemptProjectionView {
  attempt_id: string
  tenant_id: string
  workload: string
  resolved_provider: string
  resolved_model: string
  credential_alias: string | null
  protocol: string
  started_at: Date
  ended_at: Date | null
  terminal_status: 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'unknown' | null
  input_tokens: string | null
  cached_input_tokens: string | null
  cache_write_input_tokens: string | null
  output_tokens: string | null
  reasoning_tokens: string | null
  total_tokens: string | null
  audio_input_tokens: string | null
  audio_output_tokens: string | null
  other_units: Record<string, unknown>
  usage_quality: 'provider_reported' | 'estimated' | 'unknown' | null
  terminal_known: boolean
  usage_known: boolean
  cost_known: boolean
  reconciliation_known: boolean
  latest_reconciliation_at: Date | null
  reconciled_through: Date | null
}

export interface AIBudgetPolicyVersionTable {
  id: AIUsageReadOnly<string>
  scope: AIUsageReadOnly<'platform' | 'tenant'>
  tenant_id: AIUsageReadOnly<string | null>
  budget_key: AIUsageReadOnly<string>
  currency: AIUsageReadOnly<string>
  limit_micros: AIUsageReadOnly<string>
  warning_threshold_bps: AIUsageReadOnly<number>
  period_kind: AIUsageReadOnly<'day' | 'month'>
  period_timezone: AIUsageReadOnly<'UTC'>
  mode: AIUsageReadOnly<'observe' | 'warn' | 'enforce'>
  effective_from: AIUsageReadOnly<Date>
  effective_until: AIUsageReadOnly<Date>
  source_revision: AIUsageReadOnly<string>
  created_by: AIUsageReadOnly<string>
  created_at: AIUsageReadOnly<Date>
}

export type AIBudgetReservationQuality = 'known' | 'partial' | 'unknown'
export type AIBudgetReservationLifecycleState =
  | 'reserve'
  | 'settle'
  | 'release'
  | 'expire'
  | 'unknown-liability'

export interface AIBudgetReservationTable {
  id: AIUsageReadOnly<string>
  tenant_id: AIUsageReadOnly<string>
  attempt_id: AIUsageReadOnly<string>
  policy_version_id: AIUsageReadOnly<string>
  budget_key: AIUsageReadOnly<string>
  currency: AIUsageReadOnly<string>
  policy_mode: AIUsageReadOnly<'observe' | 'warn' | 'enforce'>
  period_kind: AIUsageReadOnly<'day' | 'month'>
  period_timezone: AIUsageReadOnly<'UTC'>
  period_start: AIUsageReadOnly<Date>
  period_end: AIUsageReadOnly<Date>
  estimate_sku: AIUsageReadOnly<string>
  estimate_unit: AIUsageReadOnly<string>
  estimate_quantity: AIUsageReadOnly<string | null>
  estimate_complete: AIUsageReadOnly<boolean>
  estimate_amount_micros: AIUsageReadOnly<string | null>
  estimate_quality: AIUsageReadOnly<AIBudgetReservationQuality>
  estimate_price_version_id: AIUsageReadOnly<string | null>
  decision_limit_micros: AIUsageReadOnly<string>
  decision_known_liability_micros: AIUsageReadOnly<string>
  decision_unknown_liability_count: AIUsageReadOnly<string>
  decision_utilization_bps: AIUsageReadOnly<string>
  decision_warning: AIUsageReadOnly<boolean>
  decision_would_block: AIUsageReadOnly<boolean>
  decision_quality: AIUsageReadOnly<'complete' | 'partial' | 'unknown'>
  decision_recorded_at: AIUsageReadOnly<Date>
  idempotency_key: AIUsageReadOnly<string>
  reserved_at: AIUsageReadOnly<Date>
  created_at: AIUsageReadOnly<Date>
}

export interface AIBudgetReservationEventTable {
  id: AIUsageReadOnly<string>
  event_sequence: AIUsageReadOnly<string>
  tenant_id: AIUsageReadOnly<string>
  reservation_id: AIUsageReadOnly<string>
  attempt_id: AIUsageReadOnly<string>
  idempotency_key: AIUsageReadOnly<string>
  lifecycle_state: AIUsageReadOnly<AIBudgetReservationLifecycleState>
  liability_amount_micros: AIUsageReadOnly<string | null>
  liability_quality: AIUsageReadOnly<AIBudgetReservationQuality>
  actual_amount_micros: AIUsageReadOnly<string | null>
  cost_event_count: AIUsageReadOnly<number>
  delivery_state: AIUsageReadOnly<'not_sent' | 'delivered' | 'not_delivered' | 'delivery_unknown'>
  reason_code: AIUsageReadOnly<string>
  observed_at: AIUsageReadOnly<Date>
  created_at: AIUsageReadOnly<Date>
}

export interface AIBudgetReservationCurrentView {
  reservation_id: string
  tenant_id: string
  attempt_id: string
  policy_version_id: string
  budget_key: string
  currency: string
  policy_mode: 'observe' | 'warn'
  period_kind: 'day' | 'month'
  period_timezone: 'UTC'
  period_start: Date
  period_end: Date
  estimate_sku: string
  estimate_unit: string
  estimate_quantity: string | null
  estimate_complete: boolean
  estimate_amount_micros: string | null
  estimate_quality: AIBudgetReservationQuality
  estimate_price_version_id: string | null
  decision_limit_micros: string
  decision_known_liability_micros: string
  decision_unknown_liability_count: string
  decision_utilization_bps: string
  decision_warning: boolean
  decision_would_block: boolean
  decision_quality: 'complete' | 'partial' | 'unknown'
  decision_recorded_at: Date
  reserved_at: Date
  lifecycle_event_id: string
  lifecycle_state: AIBudgetReservationLifecycleState
  liability_amount_micros: string | null
  liability_quality: AIBudgetReservationQuality
  actual_amount_micros: string | null
  cost_event_count: number
  delivery_state: 'not_sent' | 'delivered' | 'not_delivered' | 'delivery_unknown'
  reason_code: string
  observed_at: Date
  lifecycle_created_at: Date
}

export interface AIWorkloadResolutionEventTable {
  id: string
  tenant_id: string
  actor_user_id: string | null
  request_id: string | null
  workload: string
  catalog_version: string
  rollout_mode: 'legacy' | 'shadow' | 'canonical'
  selected_path: 'legacy' | 'canonical'
  parity:
    | 'exact'
    | 'provider_mismatch'
    | 'model_mismatch'
    | 'runtime_key_mismatch'
    | 'credential_mismatch'
    | 'canonical_error'
    | 'legacy_error'
    | 'not_compared'
  legacy_runtime_key: string | null
  canonical_runtime_key: string | null
  legacy_provider: string | null
  canonical_provider: string | null
  legacy_model: string | null
  canonical_model: string | null
  legacy_credential_id: string | null
  canonical_credential_id: string | null
  legacy_profile_id: string | null
  canonical_profile_id: string | null
  error_code: string | null
  created_at: Date
}

export interface TeamRoutingTable {
  team_config_id: string
  route_key: string
  agent_id: string
  constraints_json: any
}

export interface AgentUserOverrideTable {
  id: string
  tenant_id: string
  agent_id: string
  enabled: boolean
  display_name_override: string | null
  avatar_override: string | null
  avatar_storage_bucket: string | null
  avatar_storage_path: string | null
  avatar_content_type: string | null
  avatar_uploaded_at: Date | null
  overlay_prompt_fragment: string | null
  model_config_override_id: string | null
  policy_override_id: string | null
  created_at: Date
  updated_at: Date
}

export interface HatAgentOverlayTable {
  id: string
  tenant_id: string
  hat_id: string
  agent_id: string
  enabled: boolean
  overlay_prompt_fragment: string | null
  routing_overrides_json: any
  created_at: Date
  updated_at: Date
}

export interface HatInjectionCacheTable {
  id: string
  tenant_id: string
  hat_id: string | null
  injection_hash: string
  injection_json: any
  created_at: Date
}

export interface AgentRunsTable {
  id: string
  tenant_id: string
  created_by: string
  goal: string
  run_type: Generated<
    | 'general'
    | 'task_execution'
    | 'advisor_consult'
    | 'capability_build'
    | 'capability_execute'
    | 'capability_evaluate'
  >
  status: 'planning' | 'running' | 'paused' | 'needs_input' | 'completed' | 'failed'
  hat_id: string | null
  acting_agent_id: string | null
  current_step: number
  max_steps: number
  memory_context: any
  total_cost_microcents: number
  budget_limit_microcents: number
  lease_owner: string | null
  lease_expires_at: Date | null
  config_hash: string | null
  input_hash: string | null
  replay_of_run_id: string | null
  inputs_snapshot: any
  outputs_summary: any
  created_at: Date
  updated_at: Date
}

export interface HatRuntimeCacheTable {
  tenant_id: string
  hat_id: string
  config_hash: string
  config_json: any
  source_versions: any
  updated_at: Date
}

export interface AgentTodosTable {
  id: string
  run_id: string
  description: string
  status: 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped'
  dependency_ids: string[]
  assigned_agent_id: string | null
  created_at: Date
  updated_at: Date
}

export interface AgentStepsTable {
  id: string
  run_id: string
  step_number: number
  phase: 'observe' | 'plan' | 'act' | 'reflect'
  agent_id: string
  hat_id: string | null
  reasoning_summary: string
  intent_key: string | null
  intent_payload: any | null
  intent_result: any | null
  action_log_id: string | null
  token_usage_input: number
  token_usage_output: number
  model_used: string
  cost_estimate_microcents: number
  injection_hash: string | null
  hat_injection_hash: string | null
  created_at: Date
}

export interface AgentEventsTable {
  id: string
  run_id: string
  type: 'user_pause' | 'user_resume' | 'user_stop' | 'user_update_plan' | 'user_answer'
  payload: any
  status: 'pending' | 'processed'
  created_at: Date
}

export interface ProcessQueueTable {
  id: string
  tenant_id: string
  source: 'user' | 'routine' | 'reactive' | 'system'
  source_ref: string | null
  hat_id: string | null
  urgency_score: number
  importance_score: number
  effort_score: number
  risk_score: number
  status: 'queued' | 'running' | 'deferred' | 'done'
  created_at: Date
  updated_at: Date
}

// ============================================================
// Hats/Context Tables
// ============================================================

export interface HatTable {
  id: Generated<string>
  tenant_id: string
  name: string
  description: ColumnType<string | null, string | null | undefined, string | null>
  links: Generated<any>
  icon: Generated<string>
  color: Generated<string>
  sort_order: Generated<number>
  prompt_fragment: ColumnType<string | null, string | null | undefined, string | null>
  is_default: Generated<boolean>
  is_system: Generated<boolean>
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface ContactHatTable {
  contact_id: string
  hat_id: string
  role_in_context: ColumnType<string | null, string | null | undefined, string | null>
  tenant_id: string
  created_at: Generated<Date>
  is_primary: Generated<boolean>
  is_active: Generated<boolean>
}

export interface CompanyHatTable {
  company_id: string
  hat_id: string
  created_at: Date
}

export interface HatLinkTable {
  id: string
  tenant_id: string
  hat_id: string
  entity_type:
    | 'person'
    | 'contact'
    | 'company'
    | 'project'
    | 'task'
    | 'note'
    | 'email_thread'
    | 'calendar_event'
    | 'interaction'
  entity_id: string
  tag: string | null
  created_by: string | null
  created_at: Date
}

export interface HatMetaTable {
  id: string
  tenant_id: string
  hat_id: string
  key: string
  value_json: any
  source: 'human' | 'ai'
  proposal_id: string | null
  created_at: Date
}

export interface HatEnrichmentProposalTable {
  id: string
  tenant_id: string
  hat_id: string
  fields: string[]
  proposal_json: any
  status: 'proposed' | 'applied' | 'discarded'
  created_by: string | null
  created_at: Date
  applied_at: Date | null
}

export interface WorkflowResultArtifactTable {
  id: string
  tenant_id: string
  automation_id: string | null
  automation_run_id: string | null
  hat_id: string | null
  artifact_type: string
  artifact_version: number
  status: 'draft' | 'final' | 'superseded'
  content_json: any
  summary_text: string | null
  created_at: Date
  updated_at: Date
}

export interface HatResearchStageTable {
  id: string
  tenant_id: string
  hat_id: string
  automation_run_id: string
  trace_id: string
  stage_key: string
  content_json: any
  created_at: Date
  updated_at: Date
}

export interface HatResearchReportTable {
  id: string
  tenant_id: string
  hat_id: string
  automation_run_id: string | null
  trace_id: string
  status: 'draft' | 'final' | 'superseded'
  quality_json: any
  report_json: any
  created_at: Date
  updated_at: Date
}

export interface HatResearchEvidenceTable {
  id: string
  tenant_id: string
  report_id: string
  source_url: string | null
  source_domain: string | null
  source_type: string
  subject_type: string
  summary: string | null
  facts_json: any
  confidence: number | null
  node_id: string | null
  action_log_id: string | null
  trace_id: string
  created_at: Date
}

export interface HatResearchFeedbackTable {
  id: string
  tenant_id: string
  report_id: string
  evidence_id: string
  feedback_type: 'agree' | 'disagree' | 'comment'
  comment_text: string | null
  actor_user_id: string | null
  created_at: Date
}

export interface HatSnippetCandidateTable {
  id: string
  tenant_id: string
  hat_id: string
  automation_run_id: string
  stage_key: string
  snippet_type: string
  title: string
  content_text: string
  value_json: any
  confidence: number
  score_breakdown_json: any
  source_refs_json: any
  mapping_suggestions_json: any
  status: 'proposed' | 'approved' | 'rejected' | 'applied' | 'deferred' | 'superseded'
  created_by_run_node_id: string | null
  created_at: Date
  updated_at: Date
}

export interface HatSnippetDecisionTable {
  id: Generated<string>
  tenant_id: string
  hat_id: string
  snippet_candidate_id: string
  decision: 'approve' | 'reject' | 'edit_approve' | 'defer' | 'reset'
  decision_notes: string | null
  edited_value_json: any
  decided_by_user_id: string | null
  created_at: Date
}

export interface HatSnippetAppliedTable {
  id: Generated<string>
  tenant_id: string
  hat_id: string
  snippet_candidate_id: string
  applied_field_key: string
  applied_value_json: any
  applied_by_user_id: string | null
  action_log_id: string | null
  created_at: Date
}

export interface HatMailSuggestionRunTable {
  id: string
  tenant_id: string
  user_id: string
  status: 'queued' | 'running' | 'success' | 'partial' | 'failed'
  window_mode: '6m' | '1y' | '2y' | '3y' | 'all'
  account_scope: 'primary' | 'all'
  provider_scope: 'google' | 'microsoft' | 'both'
  signal_mode: 'sent_inbound' | 'sent_only'
  ai_mode: 'hybrid' | 'deterministic'
  token_budget: number
  diagnostics_json: any
  created_at: Date
  updated_at: Date
  finished_at: Date | null
}

export interface HatMailSuggestionCandidateTable {
  id: string
  run_id: string
  tenant_id: string
  user_id: string
  cluster_key: string
  proposed_hat_name: string
  proposed_existing_hat_id: string | null
  applied_hat_id: string | null
  confidence: number
  deterministic_score: number
  ai_delta_score: number
  match_count: number
  signals_json: any
  filter_profile_json: any
  evidence_json: any
  ai_meta_json: any
  status: 'proposed' | 'applied' | 'rejected'
  created_at: Date
  updated_at: Date
}

export interface HatDiscoveryRunTable {
  id: string
  tenant_id: string
  user_id: string
  status: 'queued' | 'running' | 'success' | 'partial' | 'failed'
  window_mode: '6m' | '1y' | '2y' | '3y' | 'all'
  account_scope: 'primary' | 'all'
  provider_scope: 'google' | 'microsoft' | 'both'
  signal_mode: 'sent_inbound' | 'sent_only'
  ai_mode: 'hybrid' | 'deterministic'
  token_budget: number
  raw_message_count: number
  raw_thread_count: number
  retained_bundle_count: number
  excluded_bundle_count: number
  diagnostics_json: any
  created_at: Date
  updated_at: Date
  finished_at: Date | null
}

export interface HatDiscoveryBundleTable {
  id: string
  run_id: string
  tenant_id: string
  user_id: string
  thread_id: string | null
  fallback_group_key: string | null
  unique_counterparties_count: number
  unique_domains_count: number
  avg_message_length: number
  avg_reply_delay: number | null
  outbound_partner_score: number
  relationship_density_score: number
  human_counterparty_count: number
  replied_counterparty_count: number
  recurring_counterparty_score: number
  co_participant_density: number
  thread_reply_pair_count: number
  bundle_type: string
  sender_reputation_score: number
  infra_penalty_score: number
  automation_ratio: number
  one_way_ratio: number
  template_similarity_score: number
  domain_role_class: string
  sender_role_class: string
  spam_noise_score: number
  automation_score: number
  human_exchange_score: number
  outbound_strength_score: number
  reply_depth_score: number
  recurrence_score: number
  entity_signal_score: number
  bundle_relevance_score: number
  retained_for_discovery: boolean
  retention_reasons_json: any
  exclusion_reasons_json: any
  suspicion_flags_json: any
  likely_real_work_bundle: boolean | null
  ai_bundle_adjudication_json: any
  participant_summary_json: any
  domain_summary_json: any
  text_summary: string | null
  first_relevant_at: Date | null
  last_relevant_at: Date | null
  created_at: Date
}

export interface HatDiscoveryCandidateTable {
  id: string
  run_id: string
  tenant_id: string
  user_id: string
  proposed_name: string
  confidence_band: 'high' | 'medium' | 'low'
  bundle_count: number
  bundle_share: number
  key_entities_json: any
  key_counterparties_json: any
  key_anchor_phrases_json: any
  rationale: string | null
  ambiguity_notes_json: any
  candidate_quality_score: number
  relationship_coherence_score: number
  anchor_stability_score: number
  temporal_coherence_score: number
  automation_contamination_score: number
  existing_hat_alignment_score: number
  ambiguity_level: string
  name_quality: string
  naming_source: string
  genericity_warning: boolean
  overlapping_existing_hat_ids_json: any
  residual_reason_json: any
  residual_flag: boolean
  communication_community_score: number
  seed_type: string
  primary_support_view: string
  dominant_domain_ratio: number
  dominant_counterparty_ratio: number
  outbound_continuity_score: number
  graph_node_count: number
  graph_edge_count_proxy: number
  organizational_owner_candidate: string | null
  organizational_owner_confidence: number
  suspicion_class: string | null
  shared_counterparty_overlap_score: number
  multi_hat_support_notes_json: any
  ai_candidate_adjudication_json: any
  ai_owner_extraction_json: any
  suppression_notes_json: any
  contamination_notes_json: any
  status:
    | 'proposed'
    | 'applied'
    | 'applied_existing'
    | 'applied_new'
    | 'applied_private'
    | 'rejected'
  applied_mode: 'existing' | 'new' | 'private' | null
  applied_hat_id: string | null
  applied_by: string | null
  applied_at: Date | null
  apply_notes_json: any
  display_name: string | null
  name_source: string | null
  rename_reason: string | null
  created_at: Date
  updated_at: Date
}

export interface HatFilterProfileTable {
  id: string
  tenant_id: string
  user_id: string
  hat_id: string
  window_default: '6m' | '1y' | '2y' | '3y' | 'all'
  account_scope_default: 'primary' | 'all'
  sender_include: any
  sender_exclude: any
  receiver_include: any
  receiver_exclude: any
  subject_include: any
  subject_exclude: any
  content_include: any
  content_exclude: any
  source: string
  updated_by: string | null
  created_at: Date
  updated_at: Date
}

// ============================================================
// Insert & Update Types for Hats
// ============================================================

export interface NewHat {
  tenant_id: string
  name: string
  description?: string | null
  links?: Array<{ label: string; url: string }>
  icon?: string
  color?: string
  sort_order?: number
  prompt_fragment?: string
  is_default?: boolean
}

export interface HatUpdate {
  name?: string
  description?: string | null
  links?: Array<{ label: string; url: string }>
  icon?: string
  color?: string
  sort_order?: number
  prompt_fragment?: string
  is_default?: boolean
}

// ============================================================
// Utility Types for API Responses
// ============================================================

/**
 * Person with related data (companies, projects, latest snapshot)
 */
export interface ContactWithDetails {
  person: ContactTable
  companies?: Array<{
    company_id: string
    role?: string
  }>
  projects?: Array<{
    project_id: string
    role?: string
  }>
  latest_snapshot?: {
    summary?: string
    next_action?: string
    created_at: Date
  }
}

/**
 * Person interaction with thread grouping and participants
 */
export interface ContactInteraction {
  id: string
  channel: 'email' | 'linkedin' | 'whatsapp' | 'calendar' | 'other'
  channel_thread_key?: string
  direction: 'inbound' | 'outbound'
  subject?: string
  snippet?: string
  timestamp: Date
  replied: boolean
  participants?: Array<{
    contact_id: string
    name: string
  }>
}

/**
 * Person-to-person relationship with related person details
 */
export interface ContactRelation {
  id: string
  type: 'introduced_by' | 'dislikes' | 'collaborator' | 'referred_by' | 'gatekeeper_for'
  related_person: {
    id: string
    first_name: string
    last_name: string
    email?: string
    title?: string
    company_id?: string
  }
  weight: number
  notes?: string
  source_interaction_id?: string
}

/**
 * Person AI snapshot
 */
export interface ContactSnapshot {
  id: string
  summary?: string
  next_action?: string
  created_at: Date
}

/**
 * Person AI proposal
 */
export interface ContactProposal {
  id: string
  original_text?: string
  final_text?: string
  was_edited: boolean
  status: string
  created_at: Date
}

// ============================================================
// Chat Tables
// ============================================================

export interface ChatThreadTable {
  id: string
  tenant_id: string
  owner_user_id: string
  visibility: 'private' | 'tenant'
  /** PostgreSQL int8; keep as its exact decimal string, never coerce through Number. */
  transcript_revision: Generated<string>
  context_type: 'none' | 'inbox' | 'task' | 'contact' | 'project' | 'company' | 'initiative' | null
  category: string | null
  external_key: string | null
  context_id: string | null
  detected_entities: any
  hat_id: string | null
  assigned_agent_id: string | null
  agent_loop_version: string | null
  last_agent_session_id: string | null
  last_agent_run_id: string | null
  last_processed_user_message_id: string | null
  agent_status: 'idle' | 'processing' | 'yielding' | 'escalated' | null
  agent_status_updated_at: Date | null
  current_mode: 'standard' | 'general' | 'brainstorm' | 'research' | 'structure' | 'fact_check'
  ai_settings: Generated<ChatOverrides | null>
  answer_variant_root_message_id: Generated<string | null>
  title: string | null
  is_archived: boolean
  created_at: Date
  updated_at: Date
}

export interface ChatDelegateSessionTable {
  session_id: string
  tenant_id: string
  user_id: string
  created_at: Generated<Date>
}

/** Accounts that act for somebody else; see GuestAccessService. */
export interface GuestAccessTable {
  id: Generated<string>
  tenant_id: string
  account_user_id: string
  main_user_id: string
  agent_id: string | null
  name: string
  active: Generated<boolean>
  sees: Generated<'main_user' | 'shared'>
  send_mail: Generated<'never' | 'own_addresses' | 'all'>
  decide: Generated<boolean>
  external_login: Generated<boolean>
  key_sha256: string | null
  key_created_at: Date | null
  sessions_valid_from: Generated<Date>
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface GuestSignInTable {
  id: Generated<string>
  tenant_id: string
  guest_access_id: string
  at: Generated<Date>
  origin: 'server' | 'outside'
  address: string | null
  user_agent: string | null
}

/**
 * Per-member chat thread folder (V20261010082913__chat_thread_pins_and_folders.sql). Soft-deleted
 * rows stay addressable for the undo window; `deleted_by` is non-null exactly when `deleted_at` is.
 */
export interface ChatThreadFolderTable {
  id: Generated<string>
  tenant_id: string
  owner_user_id: string
  name: string
  position: Generated<number>
  created_at: Generated<Date>
  updated_at: Generated<Date>
  deleted_at: Date | null
  deleted_by: string | null
}

/**
 * Per-reader pin/folder placement for one chat thread
 * (V20261010082913__chat_thread_pins_and_folders.sql). Composite PK (tenant_id, user_id, thread_id).
 */
export interface ChatThreadReaderStateTable {
  tenant_id: string
  user_id: string
  thread_id: string
  pinned_at: Date | null
  folder_id: string | null
  updated_at: Generated<Date>
}

export interface ChatMessageTable {
  id: string
  thread_id: string
  role: 'user' | 'assistant' | 'system'
  content: string | null
  reasoning_content: string | null
  used_snippets: any
  sources: any
  semantic_type: ColumnType<
    ChatMessageSemanticType,
    ChatMessageSemanticType | undefined,
    ChatMessageSemanticType
  >
  message_key: ColumnType<string | null, string | null | undefined, string | null>
  message_params: ColumnType<
    Record<string, string | number | boolean | null>,
    Record<string, string | number | boolean | null> | undefined,
    Record<string, string | number | boolean | null>
  >
  superseded_by_message_id: ColumnType<string | null, string | null | undefined, string | null>
  agent_session_id: string | null
  agent_session_run_id: string | null
  chat_turn_id: ColumnType<string | null, string | null | undefined, string | null>
  ai_context_enabled: ColumnType<boolean, boolean | undefined, boolean>
  ai_context_toggled_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >
  ai_context_toggled_by: ColumnType<string | null, string | null | undefined, string | null>
  deleted_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  deleted_by: ColumnType<string | null, string | null | undefined, string | null>
  purge_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  deletion_reason: ColumnType<string | null, string | null | undefined, string | null>
  created_at: Date
}

export interface ChatTurnTable {
  id: string
  tenant_id: string
  thread_id: string
  user_message_id: string
  requested_by_user_id: string | null
  agent_id: string
  agent_loop_version: string
  agent_session_id: string | null
  active_run_id: string | null
  queue_job_id: string | null
  final_message_id: string | null
  ingress_environment: 'production' | 'dev' | 'demo' | null
  ingress_release_sha: string | null
  last_worker_environment: 'production' | 'dev' | 'demo' | null
  last_worker_release_sha: string | null
  status: 'queued' | 'dispatching' | 'running' | 'background' | 'completed' | 'failed' | 'cancelled'
  terminal_reason: string | null
  cancel_requested_at: Date | null
  first_visible_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>
  completed_at: Date | null
  created_at: Date
  updated_at: Date
}

export type ChatRoutineDeletionEffect = {
  routine_id: string
  request_id: string
  name: string
  reason: string
  cadence: RoutineCadence
}

export type ChatUserApprovalState = 'pending' | 'accepted' | 'declined' | 'withdrawn'

export type ChatUserApprovalResult = {
  count: number
  decision: 'accept' | 'decline' | 'withdraw'
  outcome: 'trashed' | 'paused' | 'mixed' | 'withdrawn'
  entries: Array<Pick<ChatRoutineDeletionEffect, 'routine_id' | 'request_id'> & {
    state: Exclude<ChatUserApprovalState, 'pending'>
  }>
}

export type ChatUserApprovalToolResult = {
  approval_id: string
  approval_ids?: string[]
  count: number
  state: 'pending' | 'withdrawn'
}

export interface ChatUserApprovalTable {
  id: Generated<string>
  tenant_id: string
  user_id: string
  thread_id: string
  turn_id: string
  tool_call_id: string
  effect_kind: 'routine_delete'
  effects: ColumnType<ChatRoutineDeletionEffect[], string, never>
  state: Generated<ChatUserApprovalState>
  created_at: Generated<Date>
  decided_by: string | null
  decided_at: Date | null
  result: ColumnType<ChatUserApprovalResult | null, string | null | undefined, string>
  context_turn_id: string | null
  tool_replays: ColumnType<Record<string, ChatUserApprovalToolResult>, string | undefined, string>
}

export interface ChatMessageAttachmentTable {
  id: string
  tenant_id: string
  message_id: string
  type: 'run' | 'evidence_research' | 'asset'
  ref_id: string
  asset_version_id: ColumnType<string | null, string | null | undefined, string | null>
  filename_snapshot: ColumnType<string | null, string | null | undefined, string | null>
  mime_snapshot: ColumnType<string | null, string | null | undefined, string | null>
  size_bytes_snapshot: ColumnType<number | null, number | null | undefined, number | null>
  display_order: ColumnType<number, number | undefined, number>
  uploaded_by: ColumnType<string | null, string | null | undefined, string | null>
  metadata_json: ColumnType<
    Record<string, any>,
    Record<string, any> | undefined,
    Record<string, any>
  >
  created_at: Date
}

export interface ChatUploadDraftTable {
  id: string
  tenant_id: string
  user_id: string
  thread_id: string
  asset_id: string
  asset_version_id: string
  original_filename: string
  mime_snapshot: string
  size_bytes: number
  checksum: string
  status:
    | 'ready'
    | 'preparing'
    | 'blocked'
    | 'unsupported'
    | 'cancelled'
    | 'failed'
    | 'consumed'
    | 'expired'
  error_json: Record<string, any> | null
  consumed_message_id: string | null
  expires_at: Date
  consumed_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface EvidenceResearchRunTable {
  id: string
  tenant_id: string
  user_id: string | null
  thread_id: string | null
  source_message_id: string | null
  handoff_message_id: string | null
  final_message_id: string | null
  idempotency_key: string
  mode: 'quick' | 'standard' | 'deep' | 'exhaustive'
  question: string
  input_json: any
  status:
    | 'queued'
    | 'running'
    | 'waiting_for_user'
    | 'completed'
    | 'completed_with_warnings'
    | 'failed'
    | 'cancelled'
  status_message: string | null
  progress_key: string | null
  progress_label: string | null
  result_json: any
  error_json: any
  sources_json: any
  report_markdown: string | null
  report_note_id: string | null
  report_pdf_asset_id: string | null
  search_diagnostics_json: any
  caps_json: any
  tool_broker_run_id: string | null
  workplanner_run_id: string | null
  chat_turn_id: string | null
  coverage_goal: 'targeted' | 'sufficient' | 'exhaustive' | null
  execution_strategy: 'legacy_inline' | 'workplanner_v2' | null
  coverage_status:
    | 'not_started'
    | 'in_progress'
    | 'sufficient'
    | 'complete'
    | 'partial'
    | 'blocked'
    | null
  interim_result_json: Record<string, any> | null
  coverage_json: Record<string, any> | null
  next_cursor_json: Record<string, any> | null
  started_at: Date | null
  completed_at: Date | null
  cancelled_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface EvidenceResearchEventTable {
  id: string
  tenant_id: string
  run_id: string
  event_type: string
  progress_key: string | null
  label: string
  status: string
  detail: string | null
  payload_json: any
  created_at: Date
}

export interface EvidenceResearchCandidateTable {
  id: string
  tenant_id: string
  run_id: string
  candidate_key: string
  source_kind: 'email_message' | 'attachment' | 'asset' | 'document' | 'document_segment'
  source_ref: string
  partition_key: string | null
  ordinal: number | null
  metadata_json: Record<string, any>
  created_at: Date
}

export interface EvidenceResearchFindingTable {
  id: string
  tenant_id: string
  run_id: string
  candidate_id: string | null
  finding_key: string
  finding_kind: 'fact' | 'claim' | 'limitation' | 'contradiction' | 'coverage'
  claim_status: 'supported' | 'partially_supported' | 'unknown' | 'contradicted' | null
  summary_text: string | null
  source_refs_json: string[]
  metadata_json: Record<string, any>
  created_at: Date
}

export interface ChatTurnDecisionTable {
  id: string
  tenant_id: string
  thread_id: string
  message_id: string
  trace_id: string
  decision_json: Record<string, any>
  gate_json: Record<string, any>
  selected_route: 'internal_only' | 'web_research' | 'hybrid' | 'ask_clarify'
  selected_confidence: number
  created_at: Date
}

export interface ChatSourceSpaceRegistryTable {
  id: string
  key: string
  label: string
  external: boolean
  default_enabled: boolean
  required_tool_keys: string[]
  requires_explicit_user_consent: boolean
  metadata: Record<string, any>
  created_at: Date
  updated_at: Date
}

// ============================================================
// Forum Tables
// ============================================================

export interface ForumCategoryTable {
  id: string
  tenant_id: string
  name: string
  description: string | null
  icon: string | null
  color: string | null
  sort_order: number
  thread_count: number
  is_public: boolean
  metadata: Record<string, any>
  created_at: Date
  updated_at: Date
}

export interface ForumThreadTable {
  id: string
  tenant_id: string
  scope_type: 'global' | 'project' | 'company' | 'contact' | 'task'
  scope_id: string | null
  category_id: string | null
  author_id: string
  author_type: 'user' | 'agent'
  title: string
  content: string
  tags: string[] | null
  view_count: number
  reply_count: number
  like_count: number
  is_pinned: boolean
  is_locked: boolean
  status: 'active' | 'archived' | 'deleted'
  metadata: Record<string, any>
  created_at: Date
  updated_at: Date
  last_activity_at: Date
}

export interface ForumPostTable {
  id: string
  tenant_id: string
  thread_id: string
  parent_id: string | null
  author_id: string
  author_type: 'user' | 'agent'
  content: string
  like_count: number
  is_deleted: boolean
  metadata: Record<string, any>
  created_at: Date
  updated_at: Date
}

export interface ForumReactionTable {
  id: string
  tenant_id: string
  user_id: string
  target_type: 'thread' | 'post'
  target_id: string
  emoji: string
  created_at: Date
}

// ============================================================
// User Settings & Integrations Tables
// ============================================================

export interface UserRolesTable {
  id: Generated<string>
  user_id: string
  tenant_id: string
  role: Generated<'admin' | 'user' | 'viewer'>
  assigned_by: string | null
  assigned_at: Generated<Date>
}

export interface UserProfilesTable {
  id: string
  email: string
  full_name: string | null
  tenant_id: string
  role: Generated<'admin' | 'user' | 'viewer'>
  preferences: Generated<AtomicUnitJsonValue | null>
  created_at: Generated<Date | null>
  updated_at: Generated<Date | null>
  user_id: string
  display_name: string | null
  avatar_url: string | null
  bio: string | null
  timezone: Generated<string | null>
  language: Generated<string | null>
  is_active: Generated<boolean | null>
  last_login_at: Date | null
  email_verified_at: Date | null
  title_before: string | null
  title_after: string | null
  birthday: Date | null
  secondary_languages: Generated<AtomicUnitJsonValue>
  base_communication_tone: string | null
  core_competencies: Generated<AtomicUnitJsonValue>
  key_achievements: string | null
  personal_mission_statement: string | null
  public_bio_short: string | null
  public_bio_long: string | null
  public_speaking_media_presence: Generated<boolean>
  personal_website: string | null
  linkedin_profile_url: string | null
  other_personal_links: Generated<AtomicUnitJsonValue>
  default_signature_template: string | null
  paragraph_spacing: Generated<'none' | 'small' | 'large'>
  personal_values: Generated<AtomicUnitJsonValue>
  long_term_vision: string | null
  personal_risk_tolerance: string | null
  global_ai_autonomy_preference: string | null
  first_name: string | null
  last_name: string | null
  gender: string | null
  avatar_storage_bucket: string | null
  avatar_storage_path: string | null
  avatar_content_type: string | null
  avatar_uploaded_at: Date | null
}

export interface UserSettingsTable {
  id: Generated<string>
  tenant_id: string
  user_id: string
  key: string
  value: any
  is_encrypted: Generated<boolean>
  value_encrypted: ColumnType<string | null, string | null | undefined, string | null>
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface UserPreferencesTable {
  id: Generated<string>
  user_id: string
  ui_locale: string
  additional_preferences: Generated<Record<string, any> | null>
  created_at: Generated<Date | null>
  updated_at: Generated<Date | null>
}

export interface TenantSettingsTable {
  id: string
  tenant_id: string
  key: string
  value: any
  revision: number
  created_by: string | null
  updated_by: string | null
  created_at: Date
  updated_at: Date
}

export interface PlatformRuntimeSettingsTable {
  key: string
  value: any
  revision: number
  created_by: string | null
  updated_by: string | null
  created_at: Date
  updated_at: Date
}

export interface TenantApiKeysTable {
  id: string
  tenant_id: string
  provider: string
  provider_type: string
  provider_name: string
  base_url: string | null
  auth_mode: Generated<'api_key' | 'none'>
  key_encrypted: string | null
  key_iv: string | null
  key_salt: string | null
  key_tag: string | null
  key_version: string | null
  key_last_four: string | null
  is_active: boolean
  last_used_at: Date | null
  created_by: string | null
  updated_by: string | null
  created_at: Date
  updated_at: Date
}

export interface UconnectorConnectionTable {
  id: string
  tenant_id: string
  display_name: string
  base_url: string
  mcp_url: Generated<string | null>
  auth_mode: 'api_key_header' | 'api_key_query' | 'bearer' | 'none'
  auth_header_name: string | null
  auth_query_param_name: string | null
  auth_value_template: string | null
  credential_api_key_id: string | null
  credential_revision: number
  auth_state:
    | 'missing'
    | 'unverified'
    | 'verifying'
    | 'verified'
    | 'limited_permissions'
    | 'rejected'
    | 'unreachable'
    | 'indeterminate'
  auth_verified_revision: number | null
  auth_config_fingerprint: string | null
  auth_verified_config_fingerprint: string | null
  auth_verified_at: Date | null
  auth_stale_at: Date | null
  health_checked_at: Date | null
  health_probe_json: any
  health_error_json: any
  writes_enabled: boolean
  write_authorization_revision: number
  writes_enabled_at: Date | null
  writes_enabled_by: string | null
  openapi_url: string | null
  postman_url: string | null
  docs_url: string | null
  status: 'draft' | 'connected' | 'error' | 'paused'
  status_message: string | null
  last_tested_at: Date | null
  last_discovered_at: Date | null
  last_error_json: any
  metadata_json: any
  created_by: string | null
  updated_by: string | null
  created_at: Date
  updated_at: Date
}

export interface UconnectorHatAssignmentTable {
  tenant_id: string
  connection_id: string
  hat_id: string
  created_by: string | null
  created_at: Date
}

export interface UconnectorDiscoveryRunTable {
  id: string
  tenant_id: string
  connection_id: string
  source_type: 'openapi' | 'postman' | 'html_docs' | 'mcp' | 'auto_search' | 'manual'
  source_url: string | null
  status: 'running' | 'completed' | 'failed' | 'needs_approval'
  resource_count: number
  result_json: any
  error_json: any
  started_at: Date
  completed_at: Date | null
  created_by: string | null
  created_at: Date
}

export interface UconnectorResourceTable {
  id: string
  tenant_id: string
  connection_id: string
  discovery_run_id: string | null
  resource_key: string
  display_name: string
  description: string | null
  source_type: 'openapi' | 'postman' | 'html_docs' | 'mcp' | 'manual'
  sample_path: string | null
  operations_json: any
  schema_json: any
  raw_json: any
  created_at: Date
  updated_at: Date
}

export interface UconnectorResourceActivationTable {
  id: string
  tenant_id: string
  connection_id: string
  resource_id: string
  resource_key: string
  status: 'active' | 'paused'
  object_type: string
  external_id_path: string
  display_path: string | null
  date_filter_path: string | null
  config_json: any
  activated_by: string | null
  created_at: Date
  updated_at: Date
}

export interface UconnectorOperationBindingTable {
  id: string
  tenant_id: string
  activation_id: string
  operation_role: 'list' | 'get' | 'create' | 'update' | 'comment' | 'delete'
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path_template: string
  response_root_path: string | null
  query_template_json: any
  body_template_json: any
  enabled: boolean
  created_at: Date
  updated_at: Date
}

export interface UconnectorFieldMapTable {
  id: string
  tenant_id: string
  activation_id: string
  field_key: string
  display_name: string | null
  external_path: string
  value_type:
    | 'string'
    | 'number'
    | 'boolean'
    | 'date'
    | 'datetime'
    | 'currency'
    | 'array'
    | 'object'
    | 'json'
  direction: 'read' | 'write' | 'both'
  required_for_write: boolean
  created_at: Date
  updated_at: Date
}

export interface UconnectorSyncProfileTable {
  id: string
  tenant_id: string
  activation_id: string
  status: 'enabled' | 'paused'
  date_start_param: string | null
  date_end_param: string | null
  page_param: string | null
  page_size_param: string | null
  page_size: number
  response_root_path: string | null
  max_pages: number
  config_json: any
  created_by: string | null
  updated_by: string | null
  created_at: Date
  updated_at: Date
}

export interface UconnectorSyncRunTable {
  id: string
  tenant_id: string
  activation_id: string
  connection_id: string
  resource_key: string
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  requested_window_start: Date | null
  requested_window_end: Date | null
  record_count: number
  page_count: number
  result_json: any
  error_json: any
  started_by: string | null
  started_at: Date
  completed_at: Date | null
  created_at: Date
}

export interface UconnectorRecordTable {
  id: string
  tenant_id: string
  connection_id: string
  activation_id: string
  resource_key: string
  external_id: string
  object_ref_id: string | null
  display_name: string | null
  payload_hash: string
  payload_json: any
  last_sync_run_id: string | null
  last_seen_at: Date
  last_synced_at: Date
  deleted_remote_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface UconnectorRecordFieldIndexTable {
  id: string
  tenant_id: string
  connection_id: string
  activation_id: string
  record_id: string
  resource_key: string
  field_key: string
  field_path: string
  value_type:
    | 'string'
    | 'number'
    | 'boolean'
    | 'date'
    | 'datetime'
    | 'currency'
    | 'array'
    | 'object'
    | 'json'
  value_text: string | null
  value_number: string | null
  value_date: Date | null
  value_bool: boolean | null
  value_json: any
  normalized_value: string | null
  created_at: Date
  updated_at: Date
}

export interface UconnectorRecordVersionTable {
  id: string
  tenant_id: string
  record_id: string
  sync_run_id: string | null
  change_type: 'inserted' | 'updated' | 'snapshot'
  payload_hash: string
  payload_json: any
  created_at: Date
}

export interface UconnectorWriteRequestTable {
  id: string
  tenant_id: string
  connection_id: string
  activation_id: string
  record_id: string | null
  operation_role: 'create' | 'update' | 'comment' | 'delete'
  status: 'draft' | 'previewed' | 'approved' | 'executing' | 'completed' | 'failed' | 'cancelled'
  target_external_id: string | null
  idempotency_key: string
  payload_json: any
  diff_json: any
  response_json: any
  error_json: any
  created_by: string | null
  approved_by: string | null
  created_at: Date
  approved_at: Date | null
  executed_at: Date | null
  updated_at: Date
}

export interface ToolBrokerRunTable {
  id: string
  tenant_id: string
  requested_by: string | null
  agent_session_id: string | null
  agent_session_run_id: string | null
  idempotency_key: string
  trace_id: string
  surface: 'chat' | 'task' | 'chore' | 'api' | 'worker'
  capability_id: string
  capability_version: string
  adapter_key: string | null
  adapter_version: string | null
  normalized_schema_version: string
  capability_graph_snapshot_id: string | null
  tool_broker_session_id: string | null
  execution_snapshot_json: any
  retries_json: any
  fallbacks_json: any
  status:
    | 'created'
    | 'planning'
    | 'executing'
    | 'waiting_for_provider'
    | 'paginating'
    | 'partial'
    | 'completed'
    | 'failed'
    | 'cancel_requested'
    | 'cancelled'
    | 'timed_out'
  status_message: string | null
  intent_json: any
  plan_json: any
  result_json: any
  error_json: any
  coverage_json: any
  policy_decision_json: any
  metrics_json: any
  ingress_environment: 'production' | 'dev' | 'demo' | null
  ingress_release_sha: string | null
  last_worker_environment: 'production' | 'dev' | 'demo' | null
  last_worker_release_sha: string | null
  started_at: Date | null
  semantic_progress_at: Date | null
  cancel_requested_at: Date | null
  completed_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface ToolBrokerRunReplayArtifactTable {
  id: string
  tenant_id: string
  broker_run_id: string
  capability_graph_snapshot_id: string
  schema_version: string
  adapter_manifest_hash: string
  execution_contract_hash: string
  replay_input_schema_version: string
  replay_input_json: any
  replay_input_hash: string
  normalization_output_hash: string
  expected_artifact_schema_version: string
  expected_artifact_json: any
  expected_artifact_hash: string
  persisted_result_hash: string
  version_bundle_json: any
  version_bundle_hash: string
  redaction_state: 'adapter_allowlisted_projection'
  replay_mode: 'historical_contract_and_artifact_verification'
  created_at: Date
}

export interface ToolBrokerSessionTable {
  id: string
  tenant_id: string
  agent_session_id: string | null
  chat_thread_id: string | null
  origin_chat_turn_id: string | null
  capability_graph_snapshot_id: string | null
  status: 'active' | 'idle' | 'compacted' | 'closed' | 'expired' | 'cancelled' | 'failed'
  goal: string
  capability_refs_json: any
  state_json: any
  summary_json: any
  source_refs_json: any
  last_broker_run_id: string | null
  expires_at: Date
  closed_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface ToolBrokerSessionEventTable {
  id: string
  tenant_id: string
  session_id: string
  broker_run_id: string | null
  agent_session_run_id: string | null
  sequence: number
  event_type: string
  safe_payload_json: any
  created_at: Date
}

export interface ToolBrokerCapabilityGraphSnapshotTable {
  id: string
  tenant_id: string
  schema_version: string
  source_fingerprint: string
  graph_hash: string
  manifest_hash: string
  snapshot_json: any
  model_manifest_json: any
  input_versions_json: any
  generated_at: Date
  created_at: Date
}

export interface ToolBrokerCapabilityGraphNodeTable {
  id: string
  tenant_id: string
  snapshot_id: string
  node_key: string
  node_type:
    | 'tool'
    | 'provider'
    | 'connection'
    | 'resource'
    | 'operation'
    | 'semantic_entity'
    | 'semantic_mode'
    | 'field'
    | 'adapter'
    | 'manifest'
    | 'policy'
    | 'identity'
    | 'coverage'
    | 'risk'
    | 'output_schema'
  node_version: string | null
  safe_attributes_json: any
  created_at: Date
}

export interface ToolBrokerCapabilityGraphEdgeTable {
  id: string
  tenant_id: string
  snapshot_id: string
  from_node_id: string
  to_node_id: string
  edge_type:
    | 'tool_exposes_entity'
    | 'tool_supports_mode'
    | 'provider_supports_resource'
    | 'connection_exposes_resource'
    | 'resource_supports_operation'
    | 'operation_reads_entity'
    | 'operation_writes_entity'
    | 'field_maps_to_semantic_field'
    | 'requires_policy'
    | 'requires_confirmation'
    | 'requires_identity'
    | 'has_synced_coverage'
    | 'supports_live_read'
    | 'supports_pagination'
    | 'supports_sort'
    | 'supports_filter'
    | 'adapter_handles_provider'
    | 'manifest_describes_adapter'
  safe_attributes_json: any
  created_at: Date
}

export interface ToolBrokerCapabilityGraphHeadTable {
  tenant_id: string
  snapshot_id: string
  source_fingerprint: string
  updated_at: Date
}

export interface ToolBrokerProgressEventTable {
  id: string
  tenant_id: string
  broker_run_id: string
  sequence: string
  category: 'liveness' | 'semantic_progress' | 'diagnostic' | 'terminal'
  event_type: string
  phase: string | null
  status: string
  safe_detail_json: any
  coverage_json: any
  created_at: Date
}

export type ToolBrokerEvalMode = 'fixture' | 'replay' | 'shadow' | 'live_smoke' | 'chaos'

export type ToolBrokerEvalVerdict = 'passed' | 'failed' | 'warning' | 'inconclusive'

export type ToolBrokerShadowVerdict = 'improved' | 'equivalent' | 'regressed' | 'inconclusive'

export type ToolBrokerRolloutStage = 'disabled' | 'shadow' | 'canary' | 'preferred' | 'default'

export type ToolBrokerEvalRetentionClass =
  | 'ephemeral'
  | 'session_bound'
  | 'project_bound'
  | 'tenant_long_term'
  | 'audit_required'
  | 'delete_on_source_delete'

export interface ToolBrokerEvalFixtureTable {
  id: string
  tenant_id: string
  fixture_key: string
  fixture_version: string
  fixture_hash: string
  pack_key: string
  pack_version: string
  pack_hash: string
  scenario_class: string
  capability_id: string
  capability_version: string
  fixture_schema_version: string
  lock_schema_version: string
  source_ref: string
  redaction_state: 'redacted' | 'synthetic'
  retention_class: ToolBrokerEvalRetentionClass
  retain_until: Date | null
  invalidated_at: Date | null
  invalidation_reason: string | null
  metadata_json: Record<string, any>
  created_at: Date
}

export interface ToolBrokerEvalRunTable {
  id: string
  tenant_id: string
  fixture_id: string
  broker_run_id: string | null
  idempotency_key: string
  eval_name: string
  mode: ToolBrokerEvalMode
  capability_id: string
  capability_version: string
  status: 'created' | 'running' | 'completed' | 'failed' | 'cancelled'
  verdict: ToolBrokerEvalVerdict | null
  trace_id: string
  version_bundle_json: Record<string, any>
  result_json: Record<string, any>
  metrics_json: Record<string, any>
  thresholds_json: Record<string, any>
  error_json: Record<string, any> | null
  started_at: Date | null
  completed_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface ToolBrokerEvalCaseResultTable {
  id: string
  tenant_id: string
  eval_run_id: string
  fixture_id: string
  case_key: string
  case_version: string
  artifact_schema_version: string
  result_hash: string
  verdict: ToolBrokerEvalVerdict
  critical_regression: boolean
  artifact_json: Record<string, any>
  metrics_json: Record<string, any>
  failures_json: any[]
  created_at: Date
}

export interface ToolBrokerShadowDiffTable {
  id: string
  tenant_id: string
  eval_run_id: string
  case_result_id: string
  baseline_hash: string
  candidate_hash: string
  diff_hash: string
  baseline_summary_json: Record<string, any>
  candidate_summary_json: Record<string, any>
  diff_json: Record<string, any>
  verdict: ToolBrokerShadowVerdict
  critical_regression: boolean
  created_at: Date
}

export interface ToolBrokerCapabilityScorecardTable {
  id: string
  tenant_id: string
  capability_id: string
  capability_version: string
  eval_run_id: string | null
  idempotency_key: string
  scorecard_schema_version: string
  scorecard_hash: string
  status: 'passed' | 'failed' | 'incomplete'
  sample_size: number
  critical_regression_count: number
  metrics_json: Record<string, any>
  gates_json: any[]
  failures_json: any[]
  created_at: Date
}

export interface ToolBrokerEvaluationArtifactTable {
  id: string
  tenant_id: string
  capability_id: string
  capability_version: string
  eval_run_id: string | null
  scorecard_id: string | null
  artifact_kind: string
  schema_version: string
  idempotency_key: string
  artifact_hash: string
  artifact_json: Record<string, any>
  provenance_json: Record<string, any>
  created_at: Date
}

export interface ToolBrokerCapabilityRolloutDecisionTable {
  id: string
  decision_sequence: ColumnType<string, never, never>
  tenant_id: string
  capability_id: string
  capability_version: string
  idempotency_key: string
  from_stage: ToolBrokerRolloutStage | null
  to_stage: ToolBrokerRolloutStage
  decision: 'applied' | 'rejected'
  emergency_disabled: boolean
  scorecard_id: string | null
  reason: string
  decided_by: string | null
  evidence_json: Record<string, any>
  decision_hash: string
  created_at: Date
}

export type ToolBrokerWriteActorType = 'human' | 'agent' | 'system'

export interface ToolBrokerWriteProposalTable {
  id: Generated<string>
  tenant_id: string
  created_by_type: ToolBrokerWriteActorType
  created_by_id: string
  origin_json: Record<string, any>
  origin_hash: string
  capability_id: string
  capability_version: string
  capability_graph_snapshot_id: string
  capability_graph_hash: string
  provider_key: string
  connection_id: string
  resource_key: string
  action_key: string
  risk_class: 'mutation' | 'destructive' | 'external'
  confirmation_policy_json: Record<string, any>
  policy_hash: string
  status: Generated<
    | 'awaiting_confirmation'
    | 'confirmed'
    | 'executing'
    | 'succeeded'
    | 'failed'
    | 'ambiguous'
    | 'cancelled'
    | 'expired'
    | 'stale'
  >
  idempotency_key: string
  proposal_hash: string
  parameters_hash: string
  preconditions_hash: string
  preview_hash: string
  mechanics_hash: string
  parameters_json: Generated<Record<string, any>>
  preconditions_json: Generated<Record<string, any>>
  preview_json: Generated<Record<string, any>>
  mechanics_json: Generated<Record<string, any>>
  terminal_result_json: ColumnType<
    Record<string, any> | null,
    Record<string, any> | null | undefined,
    Record<string, any> | null
  >
  terminal_error_json: ColumnType<
    Record<string, any> | null,
    Record<string, any> | null | undefined,
    Record<string, any> | null
  >
  expires_at: Date
  confirmed_by_type: ColumnType<'human' | null, 'human' | null | undefined, 'human' | null>
  confirmed_by_id: ColumnType<string | null, string | null | undefined, string | null>
  confirmed_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  cancelled_by_type: ColumnType<
    ToolBrokerWriteActorType | null,
    ToolBrokerWriteActorType | null | undefined,
    ToolBrokerWriteActorType | null
  >
  cancelled_by_id: ColumnType<string | null, string | null | undefined, string | null>
  cancelled_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface ToolBrokerWriteCommandTable {
  id: Generated<string>
  tenant_id: string
  proposal_id: string
  status: Generated<
    | 'confirmed'
    | 'executing'
    | 'succeeded'
    | 'failed'
    | 'ambiguous'
    | 'cancelled'
    | 'expired'
    | 'stale'
  >
  idempotency_key: string
  command_hash: string
  action_log_id: ColumnType<string | null, string | null | undefined, string | null>
  trace_id: ColumnType<string | null, string | null | undefined, string | null>
  result_json: ColumnType<
    Record<string, any> | null,
    Record<string, any> | null | undefined,
    Record<string, any> | null
  >
  error_json: ColumnType<
    Record<string, any> | null,
    Record<string, any> | null | undefined,
    Record<string, any> | null
  >
  provider_request_started_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  completed_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface ToolBrokerWriteAuditTable {
  id: Generated<string>
  tenant_id: string
  proposal_id: string
  command_id: string
  action_log_id: string
  trace_id: string
  status: Generated<'executing' | 'succeeded' | 'failed' | 'ambiguous'>
  execution_actor_type: ToolBrokerWriteActorType
  execution_actor_id: string
  hat_id: string
  provider_key: string
  resource_key: string
  action_key: string
  proposal_hash: string
  command_hash: string
  external_ref: ColumnType<string | null, string | null | undefined, string | null>
  result_hash: ColumnType<string | null, string | null | undefined, string | null>
  error_code: ColumnType<string | null, string | null | undefined, string | null>
  started_at: Date
  completed_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export type ReviewHumanDecision =
  | 'correct_as_shown'
  | 'correct_with_changes'
  | 'incorrect'
  | 'cannot_determine'
  | 'exclude_by_policy'

export type ReviewCanonicalOutcome =
  | 'include_verified'
  | 'include_corrected'
  | 'producer_error'
  | 'judge_error'
  | 'source_unreviewable'
  | 'policy_excluded'

export type ReviewDispositionClass =
  | 'verified_safe_observation'
  | 'injection_reviewed_safe'
  | 'unsafe_injection_excluded'
  | 'quality_error_retained'
  | 'policy_excluded'

export interface ReviewBatchTable {
  id: string
  tenant_id: string
  source_kind: string
  packet_source_ref: string
  reviewer_packet_source_ref: string
  policy_source_ref: string
  packet_hash: string
  reviewer_packet_hash: string
  source_snapshot_hash: string
  policy_hash: string
  policy_version: string
  schema_version: string
  status: 'open' | 'finalized' | 'blocked'
  revision: ColumnType<string, string | number | bigint, string | number | bigint>
  created_by: string | null
  created_at: Date
  finalized_at: Date | null
}

export interface ReviewItemTable {
  id: string
  tenant_id: string
  batch_id: string
  source_item_ref: string
  source_ref: string
  source_hash: string
  lane: 'au3' | 'm11_identity' | 'm11_memory' | 'tool_broker'
  schema_version: string
  review_type: string
  title: string
  source_label: string
  review_reason: string
  risk: 'low' | 'medium' | 'high' | 'critical'
  status: 'awaiting_review' | 'draft' | 'finalized' | 'blocked'
  owner_user_id: string | null
  revision: ColumnType<string, string | number | bigint, string | number | bigint>
  created_at: Date
  updated_at: Date
  finalized_at: Date | null
}

export interface ReviewDraftTable {
  id: string
  tenant_id: string
  item_id: string
  reviewer_user_id: string
  human_decision: ReviewHumanDecision | null
  notes: string
  changes_text: string
  correction_json: Record<string, any> | null
  observation_input_json: Record<string, any> | null
  revision: ColumnType<string, string | number | bigint, string | number | bigint>
  created_at: Date
  updated_at: Date
}

export interface ReviewObservationFormTable {
  id: string
  tenant_id: string
  batch_id: string
  item_id: string
  decision_id: string
  reviewer_user_id: string
  form_revision: number
  lane: 'au3' | 'm11_identity' | 'm11_memory'
  form_schema: string
  source_item_ref: string
  reviewer_packet_hash: string
  measurement_artifact_ref: string
  measurement_artifact_hash: string
  measurement_artifact_schema: string
  form_json: Record<string, any>
  form_hash: string
  observation_json: Record<string, any>
  observation_hash: string
  created_at: Date
}

export interface ReviewEvaluationHandoffTable {
  id: string
  tenant_id: string
  batch_id: string
  source_kind: string
  status: 'pending' | 'processing' | 'materialized' | 'blocked' | 'error'
  attempt_count: number
  artifact_schema: string | null
  artifact_json: Record<string, any> | null
  artifact_hash: string | null
  last_error_code: string | null
  last_error_message: string | null
  created_at: Date
  updated_at: Date
  materialized_at: Date | null
}

export interface ReviewReviewerKeyEnvelopeTable {
  id: string
  tenant_id: string
  reviewer_user_id: string
  key_id: string
  key_version: number
  algorithm: 'ed25519'
  public_key_pem: string
  public_key_fingerprint: string
  encrypted_private_key: string
  wrapping_key_version: string
  created_by: string
  created_at: Date
}

export interface ReviewReviewerKeyRevocationTable {
  id: string
  tenant_id: string
  key_envelope_id: string
  reason: string
  revoked_by: string
  revoked_at: Date
}

export interface ReviewDecisionTable {
  id: string
  tenant_id: string
  batch_id: string
  item_id: string
  reviewer_user_id: string
  key_envelope_id: string
  idempotency_key: string
  request_hash: string
  item_revision: ColumnType<string, string | number | bigint, never>
  human_decision: ReviewHumanDecision
  mapped_outcome: ReviewCanonicalOutcome
  mapped_disposition_class: ReviewDispositionClass
  reason_code: string
  packet_hash: string
  reviewer_packet_hash: string
  source_hash: string
  policy_hash: string
  policy_version: string
  decision_artifact_json: Record<string, any>
  decision_artifact_hash: string
  signed_payload_hash: string
  signature_base64: string
  finalized_at: Date
  created_at: Date
}

export interface ReviewEventTable {
  id: string
  event_sequence: ColumnType<string, never, never>
  tenant_id: string
  batch_id: string | null
  item_id: string | null
  decision_id: string | null
  actor_user_id: string | null
  event_type: string
  idempotency_key: string | null
  event_hash: string
  event_json: Record<string, any>
  created_at: Date
}

export interface ReviewBulkPreviewTable {
  id: string
  tenant_id: string
  reviewer_user_id: string
  human_decision: ReviewHumanDecision
  notes: string
  changes_text: string
  correction_json: Record<string, any> | null
  selection_hash: string
  compatibility_hash: string
  revision: ColumnType<string, string | number | bigint, never>
  expires_at: Date
  created_at: Date
}

export interface ReviewBulkPreviewItemTable {
  id: string
  tenant_id: string
  preview_id: string
  item_id: string
  expected_revision: ColumnType<string, string | number | bigint, never>
  eligible: boolean
  incompatibility_reason: string | null
  created_at: Date
}

export interface ReviewBulkConfirmationTable {
  id: string
  tenant_id: string
  preview_id: string
  reviewer_user_id: string
  idempotency_key: string
  request_hash: string
  result_json: Record<string, any>
  confirmed_at: Date
  created_at: Date
}

export type WorkPlannerRunStatus =
  | 'queued'
  | 'planning'
  | 'running'
  | 'partial'
  | 'waiting_for_background'
  | 'waiting_for_user'
  | 'completed'
  | 'failed'
  | 'cancel_requested'
  | 'cancelled'
  | 'timed_out'

export type WorkPlannerNodeStatus =
  | 'queued'
  | 'dispatched'
  | 'running'
  | 'retry_scheduled'
  | 'waiting_for_background'
  | 'waiting_for_user'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'skipped'

export interface WorkPlannerRunTable {
  id: string
  tenant_id: string
  requested_by: string | null
  parent_broker_run_id: string | null
  idempotency_key: string
  trace_id: string
  capability_id: string
  capability_version: string
  plan_version: string
  budget_profile: 'fast' | 'balanced' | 'deep' | 'forensic' | 'background_exhaustive'
  status: WorkPlannerRunStatus
  status_message: string | null
  plan_json: Record<string, any>
  partial_result_json: Record<string, any> | null
  final_result_json: Record<string, any> | null
  error_json: Record<string, any> | null
  coverage_json: Record<string, any>
  metrics_json: Record<string, any>
  ingress_environment: 'production' | 'dev' | 'demo' | null
  ingress_release_sha: string | null
  last_worker_environment: 'production' | 'dev' | 'demo' | null
  last_worker_release_sha: string | null
  operation_deadline_at: Date | null
  last_checkpoint_at: Date | null
  cancel_requested_at: Date | null
  semantic_progress_at: Date | null
  lease_owner: string | null
  lease_until: Date | null
  lease_generation: ColumnType<string, string | number | bigint, string | number | bigint>
  started_at: Date | null
  completed_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface WorkPlannerNodeTable {
  id: string
  tenant_id: string
  run_id: string
  parent_node_id: string | null
  expansion_key: string | null
  node_key: string
  node_type: string
  execution_pool: 'coordinator' | 'database' | 'preparation' | 'model'
  depends_on_json: string[]
  input_json: Record<string, any>
  output_json: Record<string, any> | null
  status: WorkPlannerNodeStatus
  required: boolean
  priority: number
  cost_class: 'low' | 'medium' | 'high'
  latency_class: 'fast' | 'medium' | 'slow' | 'background'
  parallelizable: boolean
  timeout_ms: number
  attempt: number
  max_attempts: number
  run_after: Date
  lease_owner: string | null
  lease_until: Date | null
  lease_generation: ColumnType<string, string | number | bigint, string | number | bigint>
  checkpoint_json: Record<string, any>
  progress_fingerprint: string | null
  consecutive_no_progress_slices: number
  dispatched_at: Date | null
  error_json: Record<string, any> | null
  metrics_json: Record<string, any>
  started_at: Date | null
  finished_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface WorkPlannerEventTable {
  id: string
  tenant_id: string
  run_id: string
  node_id: string | null
  sequence: string
  category: 'liveness' | 'semantic_progress' | 'diagnostic' | 'terminal'
  event_type: string
  status: string
  safe_detail_json: Record<string, any>
  coverage_json: Record<string, any>
  created_at: Date
}

export interface WorkPlannerQueueIntentTable {
  id: ColumnType<string, never, never>
  tenant_id: string
  run_id: string
  intent_key: string
  queue_name: string
  user_id: string | null
  trigger: 'start' | 'recover'
  status: 'pending_dependency' | 'pending' | 'delivering' | 'delivered' | 'skipped'
  delivery_attempts: ColumnType<number, number | undefined, number>
  max_delivery_attempts: ColumnType<number, number | undefined, number>
  terminal_reason: string | null
  finished_at: Date | null
  delivery_lease_token: string | null
  delivery_lease_until: Date | null
  last_error_code: string | null
  delivered_at: Date | null
  created_at: ColumnType<Date, never, never>
  updated_at: ColumnType<Date, never, Date>
}

export type EvidenceDossierStatus =
  | 'draft'
  | 'running'
  | 'partial'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type EvidenceDossierClaimStatus =
  | 'supported'
  | 'partially_supported'
  | 'unknown'
  | 'contradicted'

export interface EvidenceDossierTable {
  id: string
  tenant_id: string
  requested_by: string | null
  workplanner_run_id: string | null
  generated_from_dossier_id: string | null
  dossier_key: string
  dossier_version: string
  case_type: string
  goal: string
  status: EvidenceDossierStatus
  budget_profile: 'fast' | 'balanced' | 'deep' | 'forensic' | 'background_exhaustive'
  trust_score: number | null
  freshness_status: 'current' | 'stale' | 'mixed' | 'unknown'
  contradiction_status: 'none' | 'present' | 'unresolved' | 'unknown'
  summary_json: Record<string, any>
  coverage_json: Record<string, any>
  coverage_limits_json: Record<string, any>
  trust_json: Record<string, any>
  freshness_json: Record<string, any>
  contradiction_json: Record<string, any>
  generation_metadata_json: Record<string, any>
  recommended_next_actions_json: any[]
  started_at: Date | null
  completed_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface EvidenceDossierClaimTable {
  id: string
  tenant_id: string
  dossier_id: string
  claim_key: string
  claim_type: string
  claim_text: string
  status: EvidenceDossierClaimStatus
  confidence_score: number | null
  contradiction_state: 'none' | 'possible' | 'confirmed' | 'resolved'
  visual_verification_status:
    | 'not_requested'
    | 'pending'
    | 'verified'
    | 'not_applicable'
    | 'unavailable'
    | 'blocked_by_policy'
  evidence_refs_json: any[]
  visual_page_refs_json: any[]
  limitations_json: any[]
  contradiction_json: Record<string, any>
  source_drift_json: Record<string, any>
  metadata_json: Record<string, any>
  created_at: Date
  updated_at: Date
}

export interface EvidenceDossierChainTable {
  id: string
  tenant_id: string
  dossier_id: string
  chain_key: string
  root_ref: string
  status: 'active' | 'stale' | 'unavailable' | 'blocked_by_policy'
  chain_quality: 'complete' | 'partial' | 'metadata_only'
  source_refs_json: any[]
  steps_json: any[]
  missing_steps_json: any[]
  coverage_json: Record<string, any>
  limitations_json: any[]
  reproduction_json: Record<string, any>
  created_at: Date
  updated_at: Date
}

export interface EvidenceDossierFileTable {
  id: string
  tenant_id: string
  dossier_id: string
  file_key: string
  source_ref: string
  display_name: string | null
  relevance: 'primary' | 'supporting' | 'context' | 'excluded'
  verification_status: 'verified' | 'partial' | 'metadata_only' | 'unavailable'
  media_type: string | null
  content_hash: string | null
  evidence_refs_json: any[]
  visual_page_refs_json: any[]
  metadata_json: Record<string, any>
  limitations_json: any[]
  created_at: Date
  updated_at: Date
}

export interface EvidenceDossierContactTable {
  id: string
  tenant_id: string
  dossier_id: string
  person_key: string
  source_ref: string | null
  display_name: string
  role_text: string | null
  relevance: 'primary' | 'supporting' | 'context' | 'excluded'
  evidence_scope_json: any[]
  evidence_refs_json: any[]
  metadata_json: Record<string, any>
  created_at: Date
  updated_at: Date
}

export interface EvidenceDossierFalsePositiveTable {
  id: string
  tenant_id: string
  dossier_id: string
  candidate_ref: string
  candidate_label: string
  disposition: 'excluded' | 'demoted'
  strength_score: number | null
  exclusion_reason: string
  evidence_refs_json: any[]
  metadata_json: Record<string, any>
  created_at: Date
  updated_at: Date
}

export interface EvidenceDossierLimitationTable {
  id: string
  tenant_id: string
  dossier_id: string
  limitation_key: string
  category: string
  severity: 'low' | 'medium' | 'high'
  statement: string
  coverage_json: Record<string, any>
  source_refs_json: any[]
  metadata_json: Record<string, any>
  resolved_at: Date | null
  resolution_text: string | null
  created_at: Date
  updated_at: Date
}

export interface EvidenceDossierReproductionStepTable {
  id: string
  tenant_id: string
  dossier_id: string
  step_number: number
  operation_key: string
  instruction: string
  status: 'pending' | 'completed' | 'failed' | 'blocked' | 'skipped'
  input_refs_json: any[]
  parameters_json: Record<string, any>
  expected_result_json: Record<string, any>
  outcome_json: Record<string, any> | null
  created_at: Date
  updated_at: Date
}

export interface IntegrationCredentialsTable {
  id: string
  tenant_id: string
  user_id: string
  provider: string
  access_token_encrypted: string
  refresh_token_encrypted: string | null
  token_expires_at: Date | null
  scopes: string[] | null
  calendar_sync_enabled: boolean
  contacts_sync_enabled: boolean
  email_sync_enabled: boolean
  last_calendar_sync_at: Date | null
  last_contacts_sync_at: Date | null
  last_email_sync_at: Date | null
  sync_status: string
  last_error: string | null
  created_at: Date
  updated_at: Date
}

export interface CalendarEventsTable {
  id: string
  tenant_id: string
  user_id: string
  provider_id: string
  provider_event_id: string
  title: string
  description: string | null
  start_time: Date
  end_time: Date
  all_day: boolean
  location: string | null
  meeting_url: string | null
  conference_data: any
  status: string
  recurrence_rule: string | null
  recurrence_exceptions: Date[] | null
  contact_id: string | null
  project_id: string | null
  created_at: Date
  updated_at: Date
}

export interface CalendarAttendeesTable {
  id: string
  calendar_event_id: string
  contact_id: string | null
  email: string
  name: string | null
  response_status: string
  is_organizer: boolean
  comment: string | null
  created_at: Date
  updated_at: Date
}

export interface CalendarSettingsTable {
  id: string
  tenant_id: string
  user_id: string
  default_view: string | null
  week_start_day: number | null
  narrow_weekend: boolean | null
  show_week_numbers: boolean | null
  show_now_indicator: boolean | null
  start_hour: number | null
  end_hour: number | null
  timezone: string | null
  time_format: string | null
  recurring_series_refresh_policy: string
  model_backed_calendar_enrichment_enabled: boolean
  calendar_enrichment_model: string | null
  subscription_noise_shallow_enabled: boolean
  created_at: Date
  updated_at: Date
}

export interface SyncJobsTable {
  id: string
  tenant_id: string
  user_id: string
  provider: string
  job_type: string
  status: string
  started_at: Date | null
  completed_at: Date | null
  items_processed: number
  items_total: number
  progress_percentage: number
  error_message: string | null
  error_details: any
  sync_from: Date | null
  sync_to: Date | null
  sync_token: string | null
  created_at: Date
  updated_at: Date
}

// ============================================================
// Integrations Schema V2 Tables
// ============================================================

export interface IntegrationAccountTable {
  id: Generated<string>
  tenant_id: string
  user_id: ColumnType<string | null, string | null, string | null>
  provider: ColumnType<
    'sara' | 'google' | 'microsoft' | 'imap' | 'telegram' | 'caldav' | 'mail_import' | null,
    'sara' | 'google' | 'microsoft' | 'imap' | 'telegram' | 'caldav' | 'mail_import' | null,
    'sara' | 'google' | 'microsoft' | 'imap' | 'telegram' | 'caldav' | 'mail_import' | null
  >
  scope_type: Generated<'user' | 'tenant'>
  connector_key: ColumnType<string | null, string | null | undefined, string | null>
  connector_definition_revision_id: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >
  config_revision: Generated<number>
  account_email: ColumnType<string | null, string | null | undefined, string | null>
  account_label: string
  provider_account_id: ColumnType<string | null, string | null, string | null>
  provider_tenant_id: ColumnType<string | null, string | null | undefined, string | null>
  oauth_client_config_id: ColumnType<string | null, string | null | undefined, string | null>
  is_primary: Generated<boolean>
  status: Generated<'active' | 'revoked' | 'error' | 'paused'>
  enabled_products: Generated<Record<string, any>>
  capabilities: Generated<Record<string, any>>
  delta_cursor: Generated<Record<string, any>>
  last_full_sync_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  last_delta_sync_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  // Heartbeat columns
  heartbeat_sync_enabled: Generated<boolean>
  next_sync_at: Generated<Date>
  processing_lease_until: ColumnType<Date | null, Date | null | undefined, Date | null>
  processing_lease_owner: ColumnType<string | null, string | null | undefined, string | null>
  processing_attempts: Generated<number>
  next_retry_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  last_heartbeat_error: ColumnType<
    Record<string, any> | null,
    Record<string, any> | null | undefined,
    Record<string, any> | null
  >
  created_at: Generated<Date>
  deleted_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  updated_at: Generated<Date>
}

export interface ConnectorDefinitionRevisionTable {
  id: Generated<string>
  owner_scope: 'platform' | 'tenant'
  tenant_id: ColumnType<string | null, string | null, string | null>
  connector_key: string
  version: string
  state: 'draft' | 'published' | 'retired'
  manifest_json: Record<string, any>
  content_hash: string
  created_by: ColumnType<string | null, string | null | undefined, string | null>
  created_at: Generated<Date>
  published_by: ColumnType<string | null, string | null | undefined, string | null>
  published_at: ColumnType<Date | null, Date | null | undefined, Date | null>
}

export type MailboxIdentityRole =
  | 'business'
  | 'private'
  | 'billing'
  | 'shared_alias'
  | 'unclassified'

export type MailboxIdentityRoleSource = 'user_configured' | 'provider_metadata' | 'unclassified'

export interface MailboxIdentityProfileTable {
  id: Generated<string>
  tenant_id: string
  source_account_id: string | null
  identity_email: string
  identity_email_norm: string
  identity_role: MailboxIdentityRole
  role_source: MailboxIdentityRoleSource
  is_owned_reply_identity: boolean
  source_hash: string
  metadata_json: Record<string, any>
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface IntegrationSecretTable {
  id: string
  integration_account_id: string
  secret_kind: 'oauth2' | 'password' | 'app_password'
  auth_mechanism: string | null
  secret_ciphertext: string
  scopes: string[] | null
  expires_at: Date | null
  metadata: Record<string, any> | null
  created_at: Date
  updated_at: Date
}

export interface IntegrationSyncProfileTable {
  id: string
  tenant_id: string
  user_id: string
  provider: 'google' | 'microsoft' | 'imap' | 'caldav'
  default_account_scope: 'primary' | 'all'
  initial_sync_products: string[]
  periodic_sync_products: string[]
  calendar_preferences: Record<string, any>
  contacts_preferences: Record<string, any>
  email_preferences: Record<string, any>
  created_at: Date
  updated_at: Date
}

export interface IntegrationConnectIntentTable {
  id: string
  tenant_id: string
  user_id: string
  provider: 'google' | 'microsoft' | 'imap' | 'caldav'
  redirect_url: string | null
  payload: Record<string, any>
  status: 'pending' | 'consumed' | 'expired' | 'cancelled'
  expires_at: Date
  consumed_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface IntegrationOAuthClientConfigTable {
  id: string
  scope: 'platform' | 'tenant'
  tenant_id: string | null
  provider: 'google' | 'microsoft'
  client_id: string
  client_secret_ciphertext: string
  redirect_uri: string
  oauth_tenant_id: string | null
  is_active: boolean
  created_by: string | null
  updated_by: string | null
  created_at: Date
  updated_at: Date
}

export interface ExternalContainerTable {
  id: Generated<string>
  tenant_id: string
  user_id: string
  source_provider: 'sara' | 'google' | 'microsoft' | 'imap' | 'caldav' | 'mail_import'
  source_account_id: string
  product: 'mail' | 'contacts' | 'calendar'
  container_type: 'folder' | 'label' | 'category' | 'calendar' | 'group'
  source_container_id: string
  name: string
  parent_source_container_id: Generated<string | null>
  attributes: Generated<Record<string, any>>
  owner_settings: Generated<Record<string, unknown>>
  source_etag: Generated<string | null>
  source_last_modified_at: Generated<Date | null>
  ingested_at: Generated<Date>
  created_at: Generated<Date>
  updated_at: Generated<Date>
  deleted_at: Generated<Date | null>
  sync_state: Generated<'active' | 'pending_push' | 'conflict' | 'error' | 'tombstoned'>
  raw: Generated<any>
}

export interface ExternalContainerStateTable {
  external_container_id: string
  uidvalidity: string | number | null
  last_uid: string | number | null
  last_modseq: string | number | null
  last_seen_internaldate: Date | null
  last_sync_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface SyncRunTable {
  id: string
  tenant_id: string
  user_id: string
  integration_account_id: string
  product: 'mail' | 'contacts' | 'calendar'
  mode: 'full' | 'delta'
  run_trigger: 'initial_connect' | 'manual' | 'heartbeat' | 'reconnect_resume'
  request_profile: Record<string, any>
  started_at: Date
  finished_at: Date | null
  status: 'success' | 'partial' | 'error' | null
  counters: Record<string, any>
  error: Record<string, any> | null
}

export interface SyncItemTable {
  id: string
  sync_run_id: string
  entity_type: string
  source_object_id: string
  action: 'upsert' | 'delete' | 'skip' | 'error'
  error: Record<string, any> | null
  created_at: Date
}

export interface EmailThreadTable {
  id: string
  tenant_id: string
  user_id: string
  source_provider: 'sara' | 'google' | 'microsoft' | 'imap' | 'mail_import'
  source_account_id: string
  source_object_id: string
  provider_thread_id: string | null
  provider_thread_source: string | null
  subject_norm: string | null
  subject_canonical: string | null
  first_message_id: string | null
  last_message_id: string | null
  first_message_at: Date | null
  last_message_at: Date
  thread_kind: 'single_message' | 'multi_message'
  message_count: number
  inbound_count: number
  outbound_count: number
  external_domains: any
  primary_counterparty_domain: string | null
  participant_count: number
  thread_confidence: 'provider' | 'header' | 'heuristic' | 'medium' | 'low' | 'high'
  thread_status: 'active' | 'dormant' | 'closed'
  response_latency_avg_seconds: number | null
  response_latency_last_seconds: number | null
  outbound_ratio: number | null
  thread_duration_days: number | null
  thread_reasoning_json: any
  last_sender: string | null
  last_direction: 'inbound' | 'outbound' | null
  last_external_sender: string | null
  last_meaningful_message_at: Date | null
  waiting_on: 'us' | 'them' | 'none'
  thread_end_reason: string | null
  thread_state:
    | 'active'
    | 'waiting_on_us'
    | 'waiting_on_them'
    | 'closed_explicit'
    | 'dormant'
    | 'dead'
  source_etag: string | null
  source_last_modified_at: Date | null
  ingested_at: Date
  created_at: Date
  updated_at: Date
  deleted_at: Date | null
  sync_state: 'active' | 'pending_push' | 'conflict' | 'error' | 'tombstoned'
  raw: any
  ai_processing_state: 'pending' | 'processing' | 'completed' | 'failed' | 'skipped'
  embedding_version: number | null
  ai_summary: string | null
  ai_action_items: any
  ai_last_processed_at: Date | null
  ai_error: any
}

export interface EmailMessageRawTable {
  email_message_id: string
  tenant_id: string
  raw: any
  source_updated_at: Date
  copied_at: Generated<Date>
}

export interface EmailMessageSpeakerViewTable {
  id: Generated<string>
  tenant_id: string
  email_message_id: string
  user_id: string
  source_account_id: string
  source_hash: string
  segments_version: number
  segments_hash: string
  source_kind: 'html' | 'text'
  view_text: string
  view_hash: string
  created_at: Generated<Date>
  observed_at: Generated<Date>
}

export interface EmailMessageSegmentTable {
  id: Generated<string>
  tenant_id: string
  view_id: string
  index: number
  kind: 'own_text' | 'inline_reply' | 'quoted' | 'signature' | 'quoted_signature' | 'quote_header' | 'unattributed_quote' | 'system_banner'
  start_char: number
  end_char: number
  text_hash: string
  author_email: string | null
  author_name: string | null
  author_role: 'me' | 'counterpart' | null
  contact_ref: string | null
  sent_at: string | null
  via: 'diff' | 'header' | 'html' | 'history'
  confidence: 'high' | 'low'
  orig_message_id: string | null
  source_start: number
  source_end: number
  quoted: boolean
  links: unknown
  reply_to_segment: number | null
  edit: 'modified' | 'shortened' | null
}

export interface EmailMessageTable {
  imap_folder: Generated<string | null>
  imap_uid: Generated<string | null>
  imap_uidvalidity: Generated<string | null>
  message_kind: Generated<'received' | 'sent' | 'draft' | 'sara_draft' | null>
  provider_state: Generated<'active' | 'draft' | 'deleted' | null>
  folder_role: Generated<'inbox' | 'sent' | 'drafts' | 'trash' | 'spam' | 'archive' | 'other' | null>
  provider_flags: Generated<Record<string, any> | null>
  superseded_by_message_id: Generated<string | null>
  id: string
  tenant_id: string
  user_id: string
  thread_id: string | null
  source_provider: 'sara' | 'google' | 'microsoft' | 'imap' | 'mail_import'
  source_account_id: string
  source_object_id: string
  provider_message_id: string | null
  provider_thread_id: string | null
  provider_conversation_id: string | null
  internet_message_id: string | null
  message_id_header: string | null
  in_reply_to: string | null
  references: string[] | null
  from_addr: any
  from_email_norm: string | null
  from_name: string | null
  to_addrs: any
  to_emails_norm: any
  cc_addrs: any
  cc_emails_norm: any
  bcc_addrs: any
  bcc_emails_norm: any
  reply_to_addrs: any
  subject_raw: string | null
  subject_normalized: string | null
  subject: string
  snippet: string | null
  body_text: string | null
  body_html: string | null
  body_clean_text: string | null
  body_hash: string | null
  has_attachments: boolean
  importance: string | null
  is_auto_generated: boolean
  signature_removed: boolean
  quoted_text_removed: boolean
  language: string | null
  search_vector: any
  sent_at: Date | null
  received_at: Date | null
  direction: 'inbound' | 'outbound' | null
  flags: any
  raw_headers: any
  source_etag: string | null
  source_last_modified_at: Date | null
  ingested_at: Date
  last_synced_at: Generated<Date | null>
  updated_at: Date
  deleted_at: Date | null
  sync_state: string
  raw: any
  ai_processing_state: 'pending' | 'processing' | 'completed' | 'failed' | 'skipped'
  embedding_version: number | null
  ai_summary: string | null
  ai_action_items: any
  ai_last_processed_at: Date | null
  ai_error: any
  // Heartbeat spam scan columns
  spam_state: 'pending' | 'processing' | 'done' | 'error'
  spam_lease_until: Date | null
  spam_lease_owner: string | null
  spam_attempts: number
  spam_next_retry_at: Date | null
  spam_error: Record<string, any> | null
  rspamd_score: number | null
  rspamd_required_score: number | null
  rspamd_action: string | null
  rspamd_symbols: Record<string, any> | null
  rspamd_scanned_at: Date | null
  // Heartbeat enrich columns
  enrich_lease_until: Date | null
  enrich_lease_owner: string | null
  enrich_attempts: number
  enrich_next_retry_at: Date | null
  // Heartbeat gate columns
  gate_state: 'pending' | 'processing' | 'done' | 'error' | 'skipped'
  gate_lease_until: Date | null
  gate_lease_owner: string | null
  gate_attempts: number
  gate_next_retry_at: Date | null
  gate_error: Record<string, any> | null
  gate_processed_at: Date | null
  gate_config_hash: string | null
  gate_config_version: string | null
  // Heartbeat feed columns
  feed_state: 'pending' | 'processing' | 'done' | 'error' | 'skipped'
  feed_materialized_at: Date | null
  feed_lease_until: Date | null
  feed_lease_owner: string | null
  feed_attempts: number
  feed_next_retry_at: Date | null
  feed_error: Record<string, any> | null
}

export interface ThreadParticipantTable {
  id: string
  thread_id: string
  contact_id: string | null
  email_norm: string
  role: 'sender' | 'direct_recipient' | 'cc' | 'bcc'
  first_seen_message_id: string | null
  last_seen_message_id: string | null
  message_count: number
  direct_message_count: number
  cc_count: number
  join_type: 'direct' | 'added_later' | 'signature_only' | 'quoted_only'
  leave_type: 'explicit' | 'implicit' | 'unknown'
  is_primary: boolean
  confidence: number | null
  created_at: Date
  updated_at: Date
}

export interface ParticipantGraphEdgeTable {
  id: string
  tenant_id: string
  node_a_type: string
  node_a_id: string
  node_b_type: string
  node_b_id: string
  first_interaction_at: Date
  last_interaction_at: Date
  message_count: number
  thread_count: number
  directionality_ratio: number | null
  avg_response_time: number | null
  relationship_strength_score: number | null
  last_topic_vector_ref: string | null
  dominant_hat: string | null
  created_at: Date
  updated_at: Date
}

export interface EmailQualificationTable {
  id: Generated<string>
  tenant_id: string
  email_id: string
  lane_version: Generated<string>
  config_version: string
  config_hash: string
  source_provider: ColumnType<string | null, string | null | undefined, string | null>
  source_account_id: ColumnType<string | null, string | null | undefined, string | null>
  language: ColumnType<string | null, string | null | undefined, string | null>
  extraction_status: Generated<'complete' | 'partial' | 'headers_only' | 'unavailable' | 'error'>
  dedup_fingerprint: ColumnType<string | null, string | null | undefined, string | null>
  dedup_status: Generated<'unique' | 'duplicate' | 'near_duplicate' | 'unknown'>
  trust_score: Generated<number>
  trust_status: Generated<'trusted' | 'caution' | 'untrusted' | 'unknown'>
  relevance_hint_score: Generated<number>
  salvage_candidate_flag: Generated<boolean>
  gate_decision:
    | 'drop'
    | 'quarantine'
    | 'keep_low'
    | 'keep_normal'
    | 'keep_high'
    | 'review_fallback'
  priority_hint: Generated<'low' | 'normal' | 'high'>
  rspamd_score: ColumnType<number | null, number | null | undefined, number | null>
  rspamd_action: ColumnType<string | null, string | null | undefined, string | null>
  auth_summary_json: Generated<Record<string, any>>
  reason_codes_json: Generated<any>
  trust_components_json: Generated<Record<string, any>>
  relevance_components_json: Generated<Record<string, any>>
  mailbox_context_json: Generated<Record<string, any>>
  body_new_only: ColumnType<string | null, string | null | undefined, string | null>
  body_excerpt: ColumnType<string | null, string | null | undefined, string | null>
  processed_at: Generated<Date>
  error_json: ColumnType<
    Record<string, any> | null,
    Record<string, any> | null | undefined,
    Record<string, any> | null
  >
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface EmailSemanticTable {
  id: Generated<string>
  tenant_id: string
  email_id: string
  lane_version: string
  semantic_status: 'pending' | 'complete' | 'pending_retry' | 'unavailable' | 'skipped'
  semantic_relevance_score: number | null
  semantic_relevance_formula_version: string | null
  semantic_relevance_components_json: Record<string, any>
  best_hat_id: string | null
  best_hat_score: number | null
  hat_scores_json: any
  semantic_tags_json: Record<string, any>
  cluster_status: 'uninitialized' | 'assigned' | 'unknown' | 'unavailable' | 'skipped'
  assigned_cluster_uuid: string | null
  cluster_similarity: number | null
  threshold_used: number | null
  topic_model_version_id: string | null
  embedding_provider: string | null
  embedding_model: string | null
  embedding_version: string | null
  embedding_dimensions: number | null
  embedding_tier: string | null
  route_decision: 'suppress' | 'hold' | 'normal' | 'priority' | 'manual_review' | null
  promoted_to_knowledge: boolean
  config_version: string | null
  config_hash: string | null
  metadata: Generated<Record<string, any>>
  error_json: Record<string, any> | null
  processed_at: Date | null
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface EmailClassificationReasonTable {
  id: Generated<string>
  tenant_id: string
  label: string
  sort_order: Generated<number>
  archived_at: Date | null
  created_by_user_id: string
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface EmailClassificationCorrectionTable {
  id: Generated<string>
  tenant_id: string
  email_id: string
  user_id: string
  actor_user_id: string
  field: 'importance' | 'urgency'
  action: 'correct' | 'confirm'
  previous_value: 'low' | 'normal' | 'high' | null
  value: 'low' | 'normal' | 'high'
  reason_ids: Generated<string[]>
  free_text: string | null
  created_at: Generated<Date>
}

export interface EmailMessageRemoteImagesTable {
  tenant_id: string
  email_message_id: string
  user_id: string
  loaded_at: Generated<Date>
}

export interface EmailClassificationRuleTable {
  id: Generated<string>
  tenant_id: string
  user_id: string
  actor_user_id: string
  sender_email_norm: string
  scope: 'sender' | 'domain'
  match_value: string
  field: 'importance' | 'urgency'
  value: 'low' | 'normal' | 'high'
  status: 'pending' | 'active' | 'declined' | 'revoked'
  created_at: Generated<Date>
  answered_at: Date | null
  revoked_at: Date | null
}

export interface EmailLaneDResultTable {
  id: Generated<string>
  tenant_id: string
  email_id: string
  lane_version: string
  config_version: string
  config_hash: string
  decision_status: 'complete' | 'skipped' | 'unavailable'
  final_hat_id: string | null
  final_hat_score: number | null
  top_hat_candidates_json: any
  urgency_score: number | null
  urgency_band: 'low' | 'normal' | 'high' | null
  importance_score: number | null
  importance_band: 'low' | 'normal' | 'high' | null
  recommended_agent_id: string | null
  takeover_status: 'none' | 'suggested' | 'deferred' | 'unavailable'
  takeover_confidence: number | null
  takeover_reasons_json: any
  relationship_signals_json: any
  decision_trace_json: any
  metadata_json: any
  error_json: Record<string, any> | null
  processed_at: Date | null
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface TopicModelVersionTable {
  id: Generated<string>
  tenant_id: string
  version_key: string
  provider: ColumnType<string | null, string | null | undefined, string | null>
  model_name: ColumnType<string | null, string | null | undefined, string | null>
  config_json: Generated<Record<string, any>>
  readiness_json: Generated<Record<string, any>>
  validation_json: Generated<Record<string, any>>
  corpus_stats_json: Generated<Record<string, any>>
  thresholds_json: Generated<Record<string, any>>
  status: Generated<'draft' | 'validating' | 'published' | 'archived' | 'failed'>
  inspection_safe: Generated<boolean>
  routing_safe: Generated<boolean>
  validation_result_json: Generated<Record<string, any>>
  critical_fail_count: Generated<number>
  warning_count: Generated<number>
  stopword_fail_count: Generated<number>
  compared_previous_version_id: ColumnType<string | null, string | null | undefined, string | null>
  operator_review_required: Generated<boolean>
  operator_review_completed_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  operator_review_completed_by: ColumnType<string | null, string | null | undefined, string | null>
  published_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  archived_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  last_job_id: ColumnType<string | null, string | null | undefined, string | null>
  error_json: ColumnType<
    Record<string, any> | null,
    Record<string, any> | null | undefined,
    Record<string, any> | null
  >
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface TopicClusterTable {
  id: Generated<string>
  tenant_id: string
  topic_model_version_id: ColumnType<string | null, string | null | undefined, string | null>
  cluster_key: string
  cluster_uuid: ColumnType<string | null, string | null | undefined, string | null>
  label: ColumnType<string | null, string | null | undefined, string | null>
  cluster_status: Generated<'draft' | 'published' | 'archived'>
  keywords_json: Generated<any>
  thresholds_json: Generated<Record<string, any>>
  similarity_p10: ColumnType<number | null, number | null | undefined, number | null>
  similarity_p50: ColumnType<number | null, number | null | undefined, number | null>
  similarity_p90: ColumnType<number | null, number | null | undefined, number | null>
  published_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  metadata: Generated<Record<string, any>>
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface HatDefinitionVersionTable {
  id: Generated<string>
  tenant_id: string
  hat_id: string
  version_key: string
  definition_json: Record<string, any>
  text_projection: string | null
  status: 'draft' | 'published' | 'archived'
  is_active: boolean
  activated_at: Date | null
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface HatPrototypeEmbeddingTable {
  id: Generated<string>
  tenant_id: string
  hat_id: string
  hat_definition_version_id: string | null
  provider: string | null
  model: string | null
  provider_version: string | null
  dimensions: number | null
  embedding_tier: string | null
  embedding: any
  source_text: string | null
  is_active: boolean
  activated_at: Date | null
  metadata: Record<string, any>
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface CommunicationCohortTable {
  id: string
  tenant_id: string
  cohort_key: string
  cohort_type: 'person' | 'company' | 'mixed' | 'domain'
  primary_company_id: string | null
  contact_ids: any
  thread_ids: any
  first_seen_at: Date
  last_seen_at: Date
  thread_count: number
  message_count: number
  outbound_ratio: number | null
  avg_response_latency: number | null
  relationship_strength: number | null
  dominant_topics: any
  dominant_hat: string | null
  dominant_business_stage: string | null
  created_at: Date
  updated_at: Date
}

export interface CommunicationWorkstreamTable {
  id: string
  tenant_id: string
  workstream_key: string
  title: string | null
  primary_company_id: string | null
  participant_ids: any
  thread_ids: any
  cohort_id: string | null
  purpose_label: string | null
  business_stage: string | null
  stage_confidence: number | null
  first_thread_at: Date | null
  last_thread_at: Date | null
  thread_count: number
  message_count: number
  active_state: 'active' | 'paused' | 'completed' | 'dormant'
  last_activity_at: Date | null
  last_sender_contact_id: string | null
  last_direction: 'inbound' | 'outbound' | null
  waiting_on: 'us' | 'them' | 'none'
  created_at: Date
  updated_at: Date
}

export interface CommunicationRebuildJobTable {
  id: string
  tenant_id: string
  user_id: string
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
  limit_requested: number
  total_threads: number
  processed_threads: number
  progress_percentage: number
  current_thread_id: string | null
  current_stage: string | null
  error_message: string | null
  metadata_json: any
  started_at: Date | null
  finished_at: Date | null
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface EmailSenderPolicyTable {
  id: Generated<string>
  tenant_id: string
  user_id: string
  sender_email_norm: string
  action: 'allow' | 'deny' | 'review'
  source: 'manual' | 'ai_suggested' | 'system'
  reason: string | null
  is_active: boolean
  created_by: string | null
  created_at: Date
  updated_at: Date
}

export interface EmailSenderDomainPolicyTable {
  id: Generated<string>
  tenant_id: string
  user_id: string
  domain_norm: string
  action: 'allow' | 'deny' | 'review'
  source: 'manual' | 'ai_suggested' | 'system'
  reason: string | null
  is_active: boolean
  created_by: string | null
  created_at: Date
  updated_at: Date
}

export interface EmailSenderPolicySuggestionTable {
  id: Generated<string>
  tenant_id: string
  user_id: string
  email_message_id: string | null
  sender_email_norm: string
  sender_display: string | null
  subject: string | null
  snippet: string | null
  ai_category: string | null
  ai_intent: string | null
  ai_confidence: number | null
  ai_reasoning: string | null
  suggested_action: 'deny' | 'review'
  status: 'pending' | 'approved' | 'rejected'
  reviewed_by: string | null
  reviewed_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface EmailMessageContainerTable {
  email_message_id: string
  external_container_id: string
  created_at: Date
}

export interface EmailAttachmentTable {
  id: string
  tenant_id: string
  user_id: string
  email_message_id: string
  source_provider: 'sara' | 'google' | 'microsoft' | 'imap' | 'mail_import'
  source_account_id: string
  source_object_id: string
  filename: string | null
  mime_type: string | null
  size_bytes: number | null
  asset_id: string | null
  asset_version_id: string | null
  dam_ingest_status: 'pending' | 'ingesting' | 'ready' | 'failed' | 'skipped'
  dam_error: any
  is_inline: boolean
  content_id: string | null
  disposition: 'attachment' | 'inline' | null
  provider_part_id: string | null
  source_etag: string | null
  source_last_modified_at: Date | null
  created_at: Date
  ingested_at: Date
  updated_at: Date
  deleted_at: Date | null
  sync_state: string
  superseded_by_attachment_id: Generated<string | null>
  superseded_at: Generated<Date | null>
  raw: any
}

export interface EmailAttachmentSourceTable {
  id: string
  tenant_id: string
  user_id: string
  email_attachment_id: string
  source_provider: 'sara' | 'google' | 'microsoft' | 'imap' | 'mail_import'
  source_account_id: string
  provider_message_id: string
  provider_attachment_id: string
  fetch_hint: any
  created_at: Date
}

export type AssetStatus =
  | 'uploading'
  | 'uploaded'
  | 'processing'
  | 'ready'
  | 'failed'
  | 'deleted'
  | 'ingesting'
export type AssetVersionStatus =
  | 'uploading'
  | 'uploaded'
  | 'processing'
  | 'ready'
  | 'failed'
  | 'deleted'
export type AssetTextSource =
  | 'pdf_native'
  | 'ocr'
  | 'docx'
  | 'xlsx'
  | 'pptx'
  | 'txt'
  | 'md'
  | 'html'
  | 'unknown'
export type AssetTextExtractionAttemptStatus =
  | 'completed'
  | 'completed_empty'
  | 'skipped'
  | 'failed'
export type AssetTextExtractionQualityState =
  | 'usable'
  | 'weak'
  | 'completed_empty'
  | 'skipped'
  | 'failed'
export type AssetAuditAction =
  | 'upload'
  | 'upload_finalize'
  | 'view'
  | 'download'
  | 'update'
  | 'delete'
  | 'version_create'
  | 'version_delete'
  | 'ingest_init'
  | 'ingest_finalize'
  | 'process'
export type AssetProcessingJobType =
  | 'image_transform'
  | 'pdf_preview'
  | 'text_extract'
  | 'ocr'
  | 'attachment_ingest'
export type AssetProcessingJobStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'dead_letter'
  | 'skipped'
export type AssetDerivativeStatus = 'pending' | 'ready' | 'failed' | 'skipped'

export interface AssetDeletedMailSource {
  email_message_id: string
  mailbox_account_id: string
  subject: string | null
  /** ISO timestamp stored inside the JSON entry, not a PostgreSQL Date column. */
  deleted_at: string
}

export interface AssetTable {
  work_capture_slot_id: string | null
  work_capture_id: string | null
  /**
   * The capture recording a file was derived from (transcript file, audio piece, piece
   * transcript); NULL for attachments. Set once on insert, immutable (database trigger).
   * Migration V20261009100200.
   */
  work_capture_derived_from_asset_id: ColumnType<string | null, string | null | undefined, never>
  processing_authorized_at: Date | null
  id: string
  tenant_id: string
  owner_id: string
  title: string | null
  description: string | null
  original_filename: string
  mime: string
  size_bytes: number | null
  read_only: boolean
  no_ai_usage: boolean
  current_version: number
  /** Retained per-message provenance; mailbox read authority governs exposure. Defaults to []. */
  deleted_mail_sources: Generated<AssetDeletedMailSource[]>
  status: AssetStatus
  deleted_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface AssetVersionTable {
  id: string
  asset_id: string
  version_number: number
  storage_bucket: string
  storage_path: string
  filename: string
  mime: string
  size_bytes: number | null
  checksum: string | null
  metadata: any
  status: AssetVersionStatus
  created_by: string
  deleted_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface AssetTextTable {
  asset_version_id: string
  text_plain: string
  text_search: ColumnType<string, string | undefined, string>
  text_source: AssetTextSource
  confidence: number | null
  char_count: ColumnType<number, number | undefined, number>
  content_hash: ColumnType<string | null, string | null | undefined, string | null>
  coverage_status: ColumnType<string, string | undefined, string>
  extraction_version: ColumnType<string, string | undefined, string>
  metadata_json: ColumnType<
    Record<string, any>,
    Record<string, any> | undefined,
    Record<string, any>
  >
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface AssetTextSegmentTable {
  id: string
  tenant_id: string
  asset_id: string
  asset_version_id: string
  segment_index: number
  segment_kind: string
  text_exact: string
  text_search: string
  char_start: number
  char_end: number
  page_number: number | null
  sheet_name: string | null
  row_start: number | null
  row_end: number | null
  extraction_version: string
  content_hash: string
  metadata_json: Record<string, any>
  created_at: Date
  updated_at: Date
}

export interface AssetTextExtractionAttemptTable {
  id: Generated<string>
  tenant_id: string
  asset_id: string
  asset_version_id: string
  asset_processing_job_id: string | null
  source: AssetTextSource
  status: AssetTextExtractionAttemptStatus
  quality_state: AssetTextExtractionQualityState
  char_count: Generated<number>
  normalized_char_count: Generated<number>
  page_count: ColumnType<number | null, number | null | undefined, number | null>
  confidence: ColumnType<number | null, number | null | undefined, number | null>
  warnings_json: Generated<any>
  errors_json: Generated<any>
  metadata: Generated<any>
  started_at: Generated<Date>
  finished_at: Generated<Date>
  created_at: Generated<Date>
}

export interface AssetFolderTable {
  id: string
  tenant_id: string
  parent_id: string | null
  name: string
  created_by: string
  deleted_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface AssetFolderMapTable {
  asset_id: string
  folder_id: string
  created_at: Date
}

export interface AssetTagTable {
  id: string
  tenant_id: string
  name: string
  deleted_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface AssetTagMapTable {
  asset_id: string
  tag_id: string
  created_at: Date
}

export interface AssetEntityLinkTable {
  id: string
  asset_id: string
  entity_type: string
  entity_id: string
  created_at: Date
}

export interface AssetAuditLogTable {
  id: string
  asset_id: string
  asset_version_id: string | null
  tenant_id: string
  action: AssetAuditAction
  actor_id: string | null
  actor_type: 'user' | 'system'
  metadata: any
  created_at: Date
}

export interface AssetSourceTable {
  id: string
  asset_id: string
  source_provider: 'sara' | 'google' | 'microsoft' | 'imap' | 'mail_import'
  source_account_id: string | null
  source_object_id: string
  source_parent_type: string | null
  source_parent_id: string | null
  created_at: Date
}

export interface AssetProcessingJobTable {
  id: string
  tenant_id: string
  asset_id: string
  asset_version_id: string
  prepared_job_id: string | null
  job_type: AssetProcessingJobType
  status: AssetProcessingJobStatus
  priority: number
  attempts: number
  max_attempts: number
  not_before: Date
  locked_at: Date | null
  locked_by: string | null
  started_at: Date | null
  finished_at: Date | null
  last_error: any
  payload: any
  created_at: Date
  updated_at: Date
}

export interface AssetDerivativeTable {
  id: string
  asset_version_id: string
  variant: string
  storage_bucket: string
  storage_path: string
  mime: string | null
  width: number | null
  height: number | null
  size_bytes: number | null
  status: AssetDerivativeStatus
  metadata: any
  created_at: Date
  updated_at: Date
}

export type NoteStatus = 'active' | 'archived' | 'deleted'
export type NoteLinkType = 'mention' | 'related' | 'source' | 'attachment'
export type NoteLinkCreatedBy = 'user' | 'ai_employee' | 'system'

export interface NoteFolderTable {
  id: string
  tenant_id: string
  parent_id: string | null
  name: string
  created_by: string
  created_at: Date
  updated_at: Date
  deleted_at: Date | null
}

export interface NotesTable {
  id: string
  tenant_id: string
  owner_id: string
  title: string
  status: NoteStatus
  pinned: boolean
  note_folder_id: string | null
  current_asset_id: string | null
  current_asset_version_id: string | null
  preview_text: string | null
  word_count: number | null
  created_at: Date
  updated_at: Date
  deleted_at: Date | null
}

export interface NoteLinksTable {
  id: string
  tenant_id: string
  note_id: string
  entity_type: string
  entity_id: string
  link_type: NoteLinkType
  created_by: NoteLinkCreatedBy
  confidence_score: number | null
  created_at: Date
}

export interface NoteVersionsTable {
  id: string
  tenant_id: string
  note_id: string
  asset_version_id: string
  version_number: number
  is_checkpoint: boolean
  checkpoint_label: string | null
  checkpoint_note: string | null
  created_by: string
  created_at: Date
}

/** Internal draft metadata; never part of OutboundSendTable or provider message content. */
export interface OutboundDraftReviewComment {
  review_comment: string | null
  review_comment_author: 'system_b' | null
  review_comment_at: Date | null
}

export interface OutboundSendTable {
  id: Generated<string>
  tenant_id: string
  user_id: string
  source_account_id: string
  provider: 'smtp' | 'microsoft' | 'google'
  from_addr: any
  to_addrs: Generated<any>
  cc_addrs: Generated<any>
  bcc_addrs: Generated<any>
  subject: string
  body_text: ColumnType<string | null, string | null | undefined, string | null>
  body_html: ColumnType<string | null, string | null | undefined, string | null>
  attachments: Generated<any>
  send_status: Generated<'queued' | 'sending' | 'sent' | 'failed'>
  last_error: ColumnType<any, any | undefined, any>
  retry_count: Generated<number>
  next_retry_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  message_id_header: ColumnType<string | null, string | null | undefined, string | null>
  sent_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface ExternalContactTable {
  id: string
  tenant_id: string
  user_id: string
  source_provider: 'sara' | 'google' | 'microsoft' | 'imap' | 'caldav'
  source_account_id: string
  source_object_id: string
  display_name: string | null
  given_name: string | null
  family_name: string | null
  org_name: string | null
  job_title: string | null
  emails: any
  phones: any
  addresses: any
  raw: any
  source_etag: string | null
  source_last_modified_at: Date | null
  ingested_at: Date
  updated_at: Date
  deleted_at: Date | null
  sync_state: string
  ai_processing_state: 'pending' | 'processing' | 'completed' | 'failed' | 'skipped'
  embedding_version: number | null
  ai_summary: string | null
  ai_action_items: any
  ai_last_processed_at: Date | null
  ai_error: any
}

export interface ContactPointTable {
  id: string
  tenant_id: string
  type: 'email' | 'phone' | 'url'
  value_norm: string
  value_raw: string
  created_at: Date
}

export interface ExternalContactPointLinkTable {
  external_contact_id: string
  contact_point_id: string
  is_primary: boolean
}

export interface ContactCandidateTable {
  id: string
  tenant_id: string
  user_id: string
  hat_id: string
  email_norm: string
  display_name: string | null
  company_name: string | null
  language: string | null
  outbound_count: number
  inbound_count: number
  last_subject: string | null
  last_snippet: string | null
  last_email_message_id: string | null
  status: 'pending' | 'accepted' | 'rejected' | 'merged'
  suggested_contact_id: string | null
  source_json: any
  hints_json: any
  created_at: Date
  updated_at: Date
}

export interface ContactEmailImportCandidateTable {
  id: string
  tenant_id: string
  user_id: string
  email_norm: string
  display_name: string | null
  title_before: string | null
  first_name: string | null
  last_name: string | null
  title_after: string | null
  company_name: string | null
  domain: string | null
  thread_count: number
  message_count: number
  inbound_count: number
  outbound_count: number
  risk_count: number
  last_subject: string | null
  last_snippet: string | null
  last_email_message_id: string | null
  last_seen_at: Date | null
  status: 'pending' | 'accepted' | 'rejected' | 'merged'
  suggested_contact_id: string | null
  source_json: any
  created_at: Date
  updated_at: Date
}

export interface EmailContactLinkTable {
  tenant_id: string
  email_message_id: string
  contact_id: string
  link_role: 'from' | 'to' | 'cc' | 'bcc'
  link_source: string
  confidence: string | number
  created_at: Date
}

export interface CalendarEventV2Table {
  id: string
  tenant_id: string
  user_id: string
  source_provider: 'sara' | 'google' | 'microsoft' | 'imap' | 'caldav'
  source_account_id: string
  source_object_id: string
  ical_uid: string | null
  calendar_container_id: string | null
  title: string | null
  description: string | null
  location: string | null
  is_all_day: boolean
  start_time: Date | null
  end_time: Date | null
  start_date: string | null
  end_date: string | null
  status: 'confirmed' | 'tentative' | 'cancelled'
  visibility: 'default' | 'public' | 'private' | 'confidential'
  recurrence_rule: string | null
  recurrence_raw: any
  series_master_source_object_id: string | null
  recurrence_id: string | null
  original_start_time: Date | null
  exdates: any
  is_cancelled_instance: boolean
  conference: any
  source_etag: string | null
  source_last_modified_at: Date | null
  ingested_at: Date
  last_synced_at: Generated<Date | null>
  updated_at: Date
  deleted_at: Date | null
  sync_state: string
  raw: any
  created_at: Date
  ai_processing_state: 'pending' | 'processing' | 'completed' | 'failed' | 'skipped'
  embedding_version: number | null
  ai_summary: string | null
  ai_action_items: any
  ai_last_processed_at: Date | null
  ai_error: any
}

export interface CalendarEventReminderTable {
  id: Generated<string>
  calendar_event_id: string
  tenant_id: string
  user_id: string
  minutes_before: number
  sent_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  status: Generated<'pending' | 'sent' | 'dismissed'>
  created_at: Generated<Date>
}

export interface CalendarAttendeeV2Table {
  id: Generated<string>
  calendar_event_id: string
  name: string | null
  email: string | null
  role: string | null
  response_status: string | null
  is_organizer: boolean
  is_self: boolean
}

export interface AIKnowledgeRecordTable {
  id: string
  tenant_id: string
  record_type: string
  generation_mode: 'auto' | 'signal_gated' | 'manual' | 'curated'
  primary_entity_type: string | null
  primary_entity_id: string | null
  title: string | null
  summary_short: string | null
  summary_long: string | null
  status_text: string | null
  facts_json: any
  decisions_json: any
  action_items_json: any
  risks_json: any
  opportunities_json: any
  entity_refs_json: any
  metadata_json: any
  time_range_start: Date | null
  time_range_end: Date | null
  language: string | null
  signal_strength: number | null
  confidence_score: number | null
  freshness_score: number | null
  importance_score: number | null
  source_count: number
  source_hash: string | null
  generation_model_provider: string | null
  generation_model_name: string | null
  generation_model_version: string | null
  generation_prompt_version: string | null
  supersedes_record_id: string | null
  is_current: boolean
  refresh_after: Date | null
  stale_after: Date | null
  invalidated_at: Date | null
  generated_at: Date
  created_at: Date
  updated_at: Date
}

export interface AIKnowledgeLinkTable {
  id: string
  tenant_id: string
  knowledge_record_id: string
  entity_type: string
  entity_id: string
  relation_type:
    | 'primary_scope'
    | 'supporting_scope'
    | 'related_entity'
    | 'inferred_association'
    | 'retrieval_anchor'
  confidence_score: number | null
  is_primary: boolean
  metadata_json: any
  created_at: Date
}

export interface AIKnowledgeEvidenceTable {
  id: string
  tenant_id: string
  knowledge_record_id: string
  source_entity_type: string
  source_entity_id: string
  evidence_role: 'primary' | 'supporting' | 'contextual'
  signal_score: number | null
  snippet_preview: string | null
  source_hash: string | null
  metadata_json: any
  created_at: Date
}

export interface AIKnowledgeEmbeddingTable {
  id: string
  tenant_id: string
  knowledge_record_id: string
  chunk_index: number
  embedding_purpose: 'retrieval' | 'clustering' | 'dedupe'
  embedding_tier: 'primary' | 'detail'
  text_projection: string
  text_projection_hash: string
  language: string | null
  embedding_provider: string
  embedding_model: string
  embedding_dim: number
  embedding: any
  is_current: boolean
  generated_at: Date
  created_at: Date
}

export interface AIKnowledgeJobTable {
  id: string
  tenant_id: string
  user_id: string | null
  // `audio_presentation` rows belong to AudioPresentationService (entity = the recording); the
  // table has no CHECK on job_type or status, so the second block of states is that job's.
  job_type: 'refresh_entity' | 'backfill_legacy' | 'audio_presentation' | 'audio_presentation_trace'
  entity_type: string | null
  entity_id: string | null
  status:
    | 'pending'
    | 'running'
    | 'completed'
    | 'failed'
    | 'skipped'
    | 'cancelled'
    | 'queued'
    | 'transcribing'
    | 'outlining'
    | 'rendering'
    | 'done'
    | 'partial'
  progress_percentage: number
  processed_items: number
  total_items: number
  error_message: string | null
  metadata_json: any
  created_at: Date
  updated_at: Date
  started_at: Date | null
  finished_at: Date | null
}

export interface KnowledgeRecipeTable {
  id: string
  tenant_id: string
  user_id: string | null
  entity_type: string
  recipe_type: string
  name: string
  description: string | null
  is_personal: boolean
  is_active_default: boolean
  base_prompt_version: string
  custom_prompt: string | null
  selected_model: string | null
  source_groups_json: any
  context_caps_json: any
  item_overrides_json: any
  notes: string | null
  created_at: Date
  updated_at: Date
  archived_at: Date | null
}

export interface KnowledgeSourceRecipeTable {
  id: string
  tenant_id: string
  user_id: string | null
  entity_type: string
  name: string
  description: string | null
  is_personal: boolean
  is_active_default: boolean
  source_groups_json: any
  context_caps_json: any
  item_overrides_json: any
  rules_json: any
  notes: string | null
  created_at: Date
  updated_at: Date
  archived_at: Date | null
}

export interface AIKnowledgeEmbeddingBatchTable {
  id: string
  tenant_id: string
  user_id: string | null
  knowledge_job_id: string | null
  scope: string
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
  embedding_provider: string
  embedding_model: string
  completion_window: string
  total_records: number
  eligible_records: number
  processed_records: number
  embedded_records: number
  failed_records: number
  total_segments: number
  completed_segments: number
  failed_segments: number
  progress_percentage: number
  error_message: string | null
  metadata_json: any
  created_at: Date
  updated_at: Date
  started_at: Date | null
  finished_at: Date | null
}

export interface AIKnowledgeEmbeddingBatchSegmentTable {
  id: string
  embedding_batch_id: string
  segment_index: number
  status: 'pending' | 'submitted' | 'running' | 'completed' | 'failed' | 'cancelled'
  record_count: number
  processed_records: number
  embedded_records: number
  failed_records: number
  openai_input_file_id: string | null
  openai_batch_id: string | null
  openai_output_file_id: string | null
  openai_error_file_id: string | null
  error_message: string | null
  metadata_json: any
  created_at: Date
  updated_at: Date
  submitted_at: Date | null
  finished_at: Date | null
}

export interface AIKnowledgeEmbeddingBatchItemTable {
  id: string
  segment_id: string
  tenant_id: string
  knowledge_record_id: string
  custom_id: string
  language: string | null
  text_projection: string
  text_projection_hash: string
  status: 'pending' | 'embedded' | 'failed'
  error_message: string | null
  created_at: Date
  updated_at: Date
  embedded_at: Date | null
}

export interface AIRetrievalTraceTable {
  id: string
  tenant_id: string
  consumer_type: 'chat' | 'ai_employee' | 'semantic_search' | 'workflow' | 'builder_preview'
  consumer_id: string | null
  query_text: string | null
  query_hash: string
  scope_json: any
  metadata_filters_json: any
  lexical_results_json: any
  vector_results_json: any
  fused_results_json: any
  selected_knowledge_record_ids: any
  selected_evidence_json: any
  token_estimate: number | null
  created_at: Date
}

export interface EntityAssociationTable {
  id: string
  tenant_id: string
  external_entity_type: string
  external_entity_id: string
  crm_entity_type: string
  crm_entity_id: string
  association_type: 'manual' | 'ai_predicted' | 'rule_based'
  confidence_score: number | null
  created_by: 'user' | 'system' | 'ai'
  created_at: Date
}

export interface AIEmbeddingRegistryTable {
  id: string
  tenant_id: string
  entity_type: string
  entity_id: string
  embedding_version: number
  embedding_provider: 'openai' | 'local' | 'other'
  embedding_model: string
  embedding_dim: number
  vector_ref: string
  created_at: Date
}

export interface AISuggestionTable {
  id: string
  tenant_id: string
  suggestion_type: string
  source_entity_type: string
  source_entity_id: string
  target_entity_type: string
  target_entity_id: string | null
  payload: any
  confidence_score: number
  status: 'pending' | 'accepted' | 'rejected' | 'expired'
  decided_by: 'user' | 'system' | 'ai' | null
  decided_at: Date | null
  created_at: Date
}

export interface AssociationRuleTable {
  id: string
  tenant_id: string
  rule_type: string
  rule_definition: any
  target_crm_entity_type: string
  target_crm_entity_id: string
  is_active: boolean
  created_at: Date
}

// ============================================================
// Heartbeat Runtime Tables
// ============================================================

export type PipelineRunStatus = 'running' | 'success' | 'error' | 'permanent_error' | 'skipped'

export type PipelineRunLane =
  | 'connector.fetch'
  | 'email.spam_scan'
  | 'email.gate'
  | 'email.enrich'
  | 'feed.materialize'
  | 'activity.aggregate'
  | 'object.enrich'

export interface PipelineRunTable {
  id: Generated<string>
  tenant_id: string
  idempotency_key: string
  status: PipelineRunStatus
  attempt: number
  lane: PipelineRunLane
  object_type: string
  object_id: string
  step_name: string
  step_version: string
  worker_id: string
  last_started_at: Date
  last_finished_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  duration_ms: ColumnType<number | null, number | null | undefined, number | null>
  last_error_code: ColumnType<string | null, string | null | undefined, string | null>
  last_error_message: ColumnType<string | null, string | null | undefined, string | null>
  last_error_json: ColumnType<
    Record<string, any> | null,
    Record<string, any> | null | undefined,
    Record<string, any> | null
  >
  tool_schema_hash: ColumnType<string | null, string | null | undefined, string | null>
  metadata: Record<string, any>
  history: ColumnType<
    Record<string, any> | null,
    Record<string, any> | null | undefined,
    Record<string, any> | null
  >
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface PreparedEmailBriefTable {
  tenant_id: string
  user_id: string
  email_message_id: string
  thread_id: string | null
  subject_display: string
  snippet: string | null
  received_at: Date
  priority_score: number
  priority_reasons: Record<string, any>
  source_provider: string
  source_account_id: string
  updated_at: Date
}

export interface PreparedScheduleBriefTable {
  tenant_id: string
  user_id: string
  calendar_event_id: string
  title_display: string
  start_at: Date
  end_at: Date | null
  is_all_day: boolean
  status: string
  priority_score: number
  priority_reasons: Record<string, any>
  source_provider: string
  source_account_id: string
  attendee_source_state: Generated<'present' | 'empty' | 'not_supported' | 'unknown'>
  attendee_count_source: Generated<number>
  attendee_count_inferred: Generated<number>
  calendar_intent_type: Generated<
    | 'confirmed_meeting'
    | 'tentative_meeting'
    | 'scheduling_option'
    | 'personal_block'
    | 'travel_block'
    | 'focus_block'
    | 'deadline'
    | 'reminder'
    | 'holiday_or_calendar_marker'
    | 'unknown'
  >
  confirmation_state: Generated<
    'confirmed' | 'tentative' | 'proposed' | 'unconfirmed' | 'cancelled' | 'unknown'
  >
  availability_semantics: ColumnType<
    'reserved_slot' | 'busy' | 'free' | 'optional' | 'out_of_office' | 'unknown' | null,
    'reserved_slot' | 'busy' | 'free' | 'optional' | 'out_of_office' | 'unknown' | null | undefined,
    'reserved_slot' | 'busy' | 'free' | 'optional' | 'out_of_office' | 'unknown' | null
  >
  semantic_matches: Generated<Record<string, any>[]>
  inferred_persons: Generated<Record<string, any>[]>
  inferred_companies: Generated<Record<string, any>[]>
  inferred_topics: Generated<Record<string, any>[]>
  inferred_project_refs: Generated<Record<string, any>[]>
  preparation_signals: Generated<Record<string, any>>
  preparation_status: Generated<'ready' | 'weak' | 'missing' | 'unknown'>
  importance_score: Generated<number | string>
  urgency_score: Generated<number | string>
  preparation_score: Generated<number | string>
  confidence_score: Generated<number | string>
  missing_data_flags: Generated<string[]>
  ambiguity_flags: Generated<string[]>
  evidence: Generated<Record<string, any>[]>
  summary_for_agent: ColumnType<string | null, string | null | undefined, string | null>
  agentic_summary: ColumnType<string | null, string | null | undefined, string | null>
  agentic_reasoning_hints: Generated<Record<string, any>[]>
  agentic_risk_flags: Generated<string[]>
  agentic_required_checks: Generated<string[]>
  detail_required: Generated<boolean>
  detail_reason: ColumnType<string | null, string | null | undefined, string | null>
  safe_to_answer_from_overview: Generated<boolean>
  recommended_next_tool_calls: Generated<Record<string, any>[]>
  prepared_at: Generated<Date>
  expires_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  series_brief_id: ColumnType<string | null, string | null | undefined, string | null>
  series_key: ColumnType<string | null, string | null | undefined, string | null>
  semantic_source: Generated<'event' | 'series' | 'subscription_noise'>
  semantic_inherited: Generated<boolean>
  series_refresh_state: ColumnType<
    'fresh' | 'stale' | 'missing' | null,
    'fresh' | 'stale' | 'missing' | null | undefined,
    'fresh' | 'stale' | 'missing' | null
  >
  display_policy: Generated<
    'show' | 'show_if_user_asks_complete_schedule' | 'omit_from_preparation' | 'omit'
  >
  updated_at: Generated<Date>
}

export interface PreparedCalendarSeriesBriefTable {
  id: string
  tenant_id: string
  user_id: string
  source_provider: string
  source_account_id: string
  calendar_container_id: string | null
  series_key: string
  series_key_source:
    | 'series_master_source_object_id'
    | 'ical_uid'
    | 'provider_recurrence_identity'
    | 'source_object_id_fallback'
  sample_calendar_event_id: string | null
  normalized_title: string | null
  normalized_description_excerpt: string | null
  normalized_location: string | null
  attendee_source_state: 'present' | 'empty' | 'not_supported' | 'unknown'
  attendee_count_source_max: number
  attendee_count_inferred: number
  calendar_intent_type:
    | 'confirmed_meeting'
    | 'tentative_meeting'
    | 'scheduling_option'
    | 'personal_block'
    | 'travel_block'
    | 'focus_block'
    | 'deadline'
    | 'reminder'
    | 'holiday_or_calendar_marker'
    | 'unknown'
  confirmation_state:
    | 'confirmed'
    | 'tentative'
    | 'proposed'
    | 'unconfirmed'
    | 'cancelled'
    | 'unknown'
  availability_semantics:
    | 'reserved_slot'
    | 'busy'
    | 'free'
    | 'optional'
    | 'out_of_office'
    | 'unknown'
    | null
  semantic_matches: Record<string, any>[]
  inferred_persons: Record<string, any>[]
  inferred_companies: Record<string, any>[]
  inferred_topics: Record<string, any>[]
  inferred_project_refs: Record<string, any>[]
  preparation_signals: Record<string, any>
  preparation_status: 'ready' | 'weak' | 'missing' | 'unknown'
  importance_score: number | string
  urgency_score: number | string
  preparation_score: number | string
  confidence_score: number | string
  missing_data_flags: string[]
  ambiguity_flags: string[]
  evidence: Record<string, any>[]
  summary_for_agent: string | null
  agentic_summary: string | null
  agentic_reasoning_hints: Record<string, any>[]
  agentic_risk_flags: string[]
  agentic_required_checks: string[]
  detail_required: boolean
  detail_reason: string | null
  safe_to_answer_from_overview: boolean
  recommended_next_tool_calls: Record<string, any>[]
  refresh_policy: 'manual' | 'monthly' | 'quarterly' | 'yearly' | 'on_change'
  semantic_method: string
  model_id: string | null
  model_provider: string | null
  source_hash: string
  dependency_hash: string | null
  last_deep_enriched_at: Date | null
  prepared_at: Date
  expires_at: Date | null
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface CalendarEnrichmentRunTable {
  id: string
  tenant_id: string
  user_id: string
  scope: 'all_future' | 'recurring_series' | 'stale' | 'subscription_noise'
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  requested_by: string
  started_at: Date
  finished_at: Date | null
  duration_ms: number | null
  processed_events: number
  processed_series: number
  inherited_occurrences: number
  shallow_noise_rows: number
  failed_count: number
  error_json: Record<string, any> | null
  summary: Record<string, any>
  created_at: Date
}

export interface UserSemanticVocabularyTable {
  id: string
  tenant_id: string
  user_id: string | null
  term: string
  normalized_meaning: string
  applies_to: string[]
  semantic_type: string
  examples: Record<string, any>[]
  negative_examples: Record<string, any>[]
  confidence: number | string
  is_active: boolean
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface SemanticInterpretationLogTable {
  id: string
  tenant_id: string
  user_id: string | null
  source_type: string
  source_id: string
  term: string
  semantic_type: string
  interpreted_as: string
  confidence: number | string
  evidence: Record<string, any>
  model_or_method: string
  created_at: Date
}

export interface SourceEntityLinkTable {
  id: string
  tenant_id: string
  source_type: string
  source_id: string
  entity_type: string
  entity_id: string | null
  label: string
  match_source: string
  confidence: number | string
  evidence: Record<string, any>
  created_at: Date
}

export interface SourceTopicLinkTable {
  id: string
  tenant_id: string
  source_type: string
  source_id: string
  topic_key: string
  topic_label: string
  confidence: number | string
  match_source: string
  evidence: Record<string, any>
  created_at: Date
}

export interface TopicCohortPackTable {
  id: string
  tenant_id: string
  topic_key: string
  label: string
  aliases: string[]
  related_entity_ids: string[]
  strategic_priority: 'critical' | 'high' | 'normal' | 'low'
  current_context_summary: string | null
  active: boolean
  created_at: Date
  updated_at: Date
}

export interface PreparedFeedItemTable {
  tenant_id: string
  user_id: string
  hat_id: string
  source_type: 'email_message' | 'calendar_event' | 'task' | 'notes'
  source_id: string
  title: string
  summary: string
  rank_score: number
  urgency_score: number
  importance_score: number
  trust_score: number
  reasons: Record<string, any>
  suggested_actions: Record<string, any>
  prepared_at: Date
  expires_at: Date | null
  state: 'ready' | 'stale' | 'error'
}

export interface PreparedItemUserStateTable {
  tenant_id: string
  user_id: string
  hat_id: string
  source_type: 'email_message' | 'calendar_event' | 'task' | 'notes'
  source_id: string
  state: 'new' | 'seen' | 'pinned' | 'snoozed' | 'done' | 'ignored'
  snooze_until: Date | null
  last_seen_at: Date | null
  updated_at: Date
}

export interface FeedItemFeedbackTable {
  id: Generated<string>
  tenant_id: string
  user_id: string
  hat_id: string
  source_type: 'email_message' | 'calendar_event' | 'task' | 'notes'
  source_id: string
  feedback_kind: 'override' | 'thumbs_up' | 'thumbs_down' | 'note' | 'reset'
  rank_override: number | null
  urgency_override: number | null
  importance_override: number | null
  trust_override: number | null
  note: string | null
  context_json: Record<string, any>
  created_at: Date
}

export interface FeedItemScoreOverrideTable {
  tenant_id: string
  user_id: string
  hat_id: string
  source_type: 'email_message' | 'calendar_event' | 'task' | 'notes'
  source_id: string
  rank_override: number | null
  urgency_override: number | null
  importance_override: number | null
  trust_override: number | null
  updated_from_feedback_id: string
  updated_by_user_id: string
  updated_at: Date
}

export interface LearningEventTable {
  id: Generated<string>
  tenant_id: string
  hat_id: string | null
  event_family: string
  event_type: string
  target_type: string
  target_id: string
  label_json: Record<string, any>
  features_json: Record<string, any>
  actor_user_id: string | null
  created_at: Date
}

export interface FeedLearningProfileTable {
  id: Generated<string>
  tenant_id: string
  hat_id: string
  profile_type: 'feed_ranking' | 'b_sender_weight'
  version: number
  status: 'draft' | 'active' | 'archived'
  source_event_count: number
  weights_json: Record<string, any>
  calibration_json: Record<string, any>
  metrics_json: Record<string, any>
  trained_at: Date
  activated_at: Date | null
  created_by_user_id: string | null
  created_at: Date
}

export interface ActivityEventsTable {
  id: string
  client_event_id: ColumnType<string | null, string | null | undefined, string | null>
  visit_id: ColumnType<string | null, string | null | undefined, string | null>
  timezone: ColumnType<string | null, string | null | undefined, string | null>
  destination_href: ColumnType<string | null, string | null | undefined, string | null>
  event_type: string
  event_version: number
  occurred_at: Date
  received_at: Date
  workspace_id: string
  tenant_id: string
  user_id: string | null
  hat_id: string | null
  actor_type: 'human_user' | 'sara_ai' | 'system' | 'automation' | 'integration'
  session_id: string | null
  device_id: string | null
  client: 'web' | 'mobile' | 'backend' | 'worker' | 'integration' | null
  app_version: string | null
  route: string | null
  surface: string | null
  entry_point: string | null
  referrer_surface: string | null
  object_type: string | null
  object_id: string | null
  object_title: string | null
  parent_object_type: string | null
  parent_object_id: string | null
  action: string
  result:
    | 'success'
    | 'failure'
    | 'cancelled'
    | 'ignored'
    | 'accepted'
    | 'rejected'
    | 'snoozed'
    | 'unknown'
    | null
  duration_ms: number | null
  metadata: Record<string, any>
  created_at: Date
}

export interface ActivityEventIngestKeyTable {
  tenant_id: string
  client_event_id: string
  event_id: string
  event_received_at: Date
  created_at: Generated<Date>
}

export interface ActivityEventQualityAttemptTable {
  id: Generated<string>
  tenant_id: string
  workspace_id: string | null
  user_id: string | null
  attempt_kind: 'invalid' | 'duplicate'
  client_event_id: string | null
  event_type: string | null
  object_type: string | null
  object_id: string | null
  session_id: string | null
  surface: string | null
  attempted_at: Generated<Date>
}

export interface UserObjectEngagementTable {
  id: Generated<string>
  tenant_id: string
  workspace_id: string
  user_id: string
  object_type: string
  object_id: string
  object_title: ColumnType<string | null, string | null | undefined, string | null>
  destination_href: ColumnType<string | null, string | null | undefined, string | null>
  first_opened_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  last_opened_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  last_closed_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  open_count: Generated<number>
  session_count: Generated<number>
  total_view_duration_ms: Generated<number>
  total_active_duration_ms: Generated<number>
  total_idle_duration_ms: Generated<number>
  last_view_duration_ms: ColumnType<number | null, number | null | undefined, number | null>
  last_active_duration_ms: ColumnType<number | null, number | null | undefined, number | null>
  last_idle_duration_ms: ColumnType<number | null, number | null | undefined, number | null>
  last_surface: ColumnType<string | null, string | null | undefined, string | null>
  last_visit_id: ColumnType<string | null, string | null | undefined, string | null>
  last_hat_id: ColumnType<string | null, string | null | undefined, string | null>
  calculated_at: Generated<Date>
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface DecisionObservationTable {
  decision_id: string
  tenant_id: string
  user_id: string
  occurred_at: Date
  decision_family: 'approval' | 'proposal_review' | 'correction'
  situation_json: Record<string, unknown>
  options_json: string[]
  actual_choice: string | null
  explicit_rationale: string | null
  source_refs: string[]
  object_refs: string[]
  predicted_choice: string | null
  predicted_ranking: string[] | null
  prediction_confidence: number | null
  decision_context_hash: string | null
  prediction_model_version: string | null
  predicted_at: Date | null
  surprise_score: number | null
  idempotency_key: string
  capture_hash: string
  schema_version: number
  created_at: Date
}

export interface ObjectRelationshipsTable {
  id: string
  tenant_id: string
  workspace_id: string
  user_id: string | null
  hat_id: string | null
  source_object_type: string
  source_object_id: string
  relationship_type: string
  target_object_type: string
  target_object_id: string
  confidence: number
  source: string
  confirmed_by_user: boolean
  created_by_actor_type: string
  created_by_user_id: string | null
  metadata: Record<string, any>
  created_at: Date
  updated_at: Date
  deleted_at: Date | null
}

export interface SprintTable {
  id: string
  tenant_id: string
  workspace_id: string
  user_id: string | null
  hat_id: string | null
  initiative_id: string | null
  goal_id: string | null
  milestone_id: string | null
  primary_object_type: string | null
  primary_object_id: string | null
  title: string
  sprint_type: string
  status: 'planned' | 'active' | 'paused' | 'completed' | 'abandoned' | 'cancelled'
  planned_duration_minutes: number | null
  actual_duration_ms: number | null
  started_at: Date | null
  ended_at: Date | null
  outcome:
    | 'completed'
    | 'partially_completed'
    | 'blocked'
    | 'delegated'
    | 'waiting_for_someone'
    | 'no_progress'
    | 'cancelled'
    | null
  friction_reason: string | null
  support_mode: string | null
  energy_before: string | null
  energy_after: string | null
  created_by: string
  metadata: Record<string, any>
  created_at: Date
  updated_at: Date
  deleted_at: Date | null
}

export interface DailyUserMetricsTable {
  id: string
  tenant_id: string
  workspace_id: string
  user_id: string
  hat_id: string | null
  metric_date: string
  timezone: string
  first_active_at: Date | null
  last_active_at: Date | null
  session_count: number
  total_duration_ms: number
  total_active_ms: number
  total_idle_ms: number
  surfaces_opened_count: number
  unique_surfaces_count: number
  unique_objects_touched_count: number
  todo_captured_count: number
  todo_converted_count: number
  todo_ignored_count: number
  task_created_count: number
  task_started_count: number
  task_completed_count: number
  task_postponed_count: number
  task_blocked_count: number
  task_unblocked_count: number
  task_reopened_count: number
  sprint_started_count: number
  sprint_completed_count: number
  sprint_abandoned_count: number
  sprint_total_planned_minutes: number
  sprint_total_actual_ms: number
  sara_suggestion_generated_count: number
  sara_suggestion_accepted_count: number
  sara_suggestion_rejected_count: number
  sara_suggestion_ignored_count: number
  permission_requested_count: number
  permission_approved_count: number
  permission_denied_count: number
  tool_execution_started_count: number
  tool_execution_completed_count: number
  tool_execution_failed_count: number
  open_task_count: number
  overdue_task_count: number
  blocked_task_count: number
  stale_task_count: number
  metadata: Record<string, any>
  calculated_at: Date
  created_at: Date
  updated_at: Date
}

export interface ObjectBehaviorProfileTable {
  id: string
  tenant_id: string
  workspace_id: string
  user_id: string | null
  hat_id: string | null
  object_type: string
  object_id: string
  object_title: string | null
  parent_object_type: string | null
  parent_object_id: string | null
  first_seen_at: Date | null
  last_touched_at: Date | null
  last_state_change_at: Date | null
  open_count: number
  view_count: number
  update_count: number
  total_view_duration_ms: number
  total_active_duration_ms: number
  total_idle_duration_ms: number
  completed_count: number
  postponed_count: number
  blocked_count: number
  unblocked_count: number
  reopened_count: number
  sprint_started_count: number
  sprint_completed_count: number
  sprint_abandoned_count: number
  sara_suggestion_count: number
  sara_suggestion_accepted_count: number
  sara_suggestion_rejected_count: number
  current_status: string | null
  current_priority: string | null
  current_category: string | null
  known_friction_reason: string | null
  recommended_support_level: number | null
  recommended_next_action: string | null
  current_score_summary: Record<string, any>
  metadata: Record<string, any>
  calculated_at: Date
  created_at: Date
  updated_at: Date
}

export interface ObjectBehaviorScoresTable {
  id: string
  tenant_id: string
  workspace_id: string
  user_id: string | null
  hat_id: string | null
  object_type: string
  object_id: string
  score_type: string
  score_value: number
  score_version: string
  score_evidence: Record<string, any>
  calculated_at: Date
  created_at: Date
}

export type ObjectRefSourceKind =
  | 'user_created'
  | 'provider_synced'
  | 'system_created'
  | 'agent_created'
  | 'imported'
  | 'unknown'

export type ObjectRefEnrichmentState =
  | 'pending'
  | 'processing'
  | 'completed'
  | 'partial'
  | 'blocked_by_policy'
  | 'failed'
  | 'stale'

export interface ObjectRefTable {
  id: Generated<string>
  tenant_id: string
  workspace_id: ColumnType<string | null, string | null | undefined, string | null>
  object_type: string
  object_id: string
  source_kind: Generated<ObjectRefSourceKind>
  source_provider: ColumnType<string | null, string | null | undefined, string | null>
  source_external_id: ColumnType<string | null, string | null | undefined, string | null>
  source_account_id: ColumnType<string | null, string | null | undefined, string | null>
  owner_user_id: ColumnType<string | null, string | null | undefined, string | null>
  creator_user_id: ColumnType<string | null, string | null | undefined, string | null>
  active_hat_id: ColumnType<string | null, string | null | undefined, string | null>
  source_hash: string
  source_version: Generated<number>
  visibility_scope: Generated<string>
  privacy_flags: Generated<Record<string, any>>
  no_ai_usage: Generated<boolean>
  ai_enrichment_state: Generated<ObjectRefEnrichmentState>
  last_enriched_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  next_enrichment_after: ColumnType<Date | null, Date | null | undefined, Date | null>
  enrichment_error: ColumnType<
    Record<string, any> | null,
    Record<string, any> | null | undefined,
    Record<string, any> | null
  >
  deleted_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  created_at: Generated<Date>
  updated_at: Generated<Date>
  /**
   * BRD3: the entity type a custom record's ref names.
   *
   * Nullable and additive, exactly as the frozen contract's `object_ref` extension states: a
   * custom record's ref must name its type, and for a native object the adapter backfill leaves it
   * null, so no existing row becomes invalid. `object_ref` stays the only tenant-scoped identity
   * bridge; this is a column on it, not a second one.
   */
  entity_type_definition_id: ColumnType<string | null, string | null | undefined, string | null>
}

type AtomicUnitImmutable<T> = ColumnType<T, T, never>
type AtomicUnitImmutableNullable<T> = ColumnType<T | null, T | null | undefined, never>
type AtomicUnitGenerated<T> = ColumnType<T, T | undefined, never>
type AtomicUnitMutable<T> = ColumnType<T, T, T>
type AtomicUnitMutableNullable<T> = ColumnType<T | null, T | null | undefined, T | null>
type AtomicUnitMutableGenerated<T> = ColumnType<T, T | undefined, T>
type AtomicUnitImmutableBigInt = ColumnType<string, string | number | bigint, never>
type AtomicUnitGeneratedBigInt = ColumnType<string, string | number | bigint | undefined, never>
type AtomicUnitImmutableNullableBigInt = ColumnType<
  string | null,
  string | number | bigint | null | undefined,
  never
>
type AtomicUnitMutableBigInt = ColumnType<
  string,
  string | number | bigint,
  string | number | bigint
>
type AtomicUnitMutableNullableBigInt = ColumnType<
  string | null,
  string | number | bigint | null | undefined,
  string | number | bigint | null
>
type AtomicUnitMutableGeneratedBigInt = ColumnType<
  string,
  string | number | bigint | undefined,
  string | number | bigint
>
type AtomicUnitImmutableNullableNumeric = ColumnType<
  string | null,
  string | number | null | undefined,
  never
>

export type AtomicUnitJsonValue =
  | string
  | number
  | boolean
  | null
  | AtomicUnitJsonValue[]
  | { [key: string]: AtomicUnitJsonValue }

export type AtomicUnitKind =
  | 'fact'
  | 'observation'
  | 'state'
  | 'decision'
  | 'commitment'
  | 'preference'
  | 'requirement'
  | 'constraint'
  | 'metric'
  | 'risk'
  | 'blocker'
  | 'opportunity'
  | 'relationship'
  | 'hypothesis'
  | 'open_question'
  | 'recommendation'
  | 'next_action'
  | 'correction'
  | 'rejected_option'

export type AtomicUnitValueType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'date'
  | 'datetime'
  | 'enum'
  | 'object_ref'
  | 'quantity'
  | 'interval'
  | 'structured'

export type AtomicUnitSensitivity =
  | 'public'
  | 'internal'
  | 'confidential'
  | 'sensitive'
  | 'restricted'

export type AtomicUnitSupportState =
  | 'supported'
  | 'partially_supported'
  | 'unknown'
  | 'contradicted'
  | 'not_supported'

export type AtomicUnitSourceRole =
  | 'origin'
  | 'derivation'
  | 'context'
  | 'canonical_snapshot'
  | 'prepared_observation'
  | 'terminal_artifact'

export type AtomicUnitEvidenceLocatorType =
  | 'whole_object'
  | 'structured_field'
  | 'text_span'
  | 'document_page'
  | 'table_cell'
  | 'event_record'
  | 'tool_artifact'

export type AtomicUnitEvidenceRole =
  | 'supporting'
  | 'contradicting'
  | 'contextual'
  | 'independent_confirmation'
  | 'visual_confirmation'

export type AtomicUnitCandidateStatus =
  | 'pending'
  | 'needs_review'
  | 'accepted'
  | 'rejected'
  | 'abstained'
  | 'expired'
  | 'superseded'

export type AtomicUnitLifecycleState =
  | 'inactive'
  | 'active'
  | 'contradicted'
  | 'superseded'
  | 'invalidated'
  | 'expired'
  | 'archived'

export interface AtomicUnitTenantFingerprintKeyTable {
  tenant_id: AtomicUnitImmutable<string>
  encrypted_key: AtomicUnitMutable<Buffer>
  wrap_nonce: AtomicUnitMutable<Buffer>
  wrap_tag: AtomicUnitMutable<Buffer>
  wrap_key_version: AtomicUnitMutable<string>
  fingerprint_key_version: AtomicUnitMutableGenerated<number>
  schema_version: AtomicUnitGenerated<number>
  created_at: AtomicUnitGenerated<Date>
  rewrapped_at: AtomicUnitMutableNullable<Date>
}

export interface AtomicUnitCandidateKeyRegistryTable {
  relation_kind: AtomicUnitImmutable<'candidate' | 'candidate_source' | 'candidate_evidence'>
  row_id: AtomicUnitImmutable<string>
  tenant_id: AtomicUnitImmutable<string>
  workspace_key: AtomicUnitImmutable<string>
  producer_idempotency_key: AtomicUnitImmutableNullable<Buffer>
  created_at: AtomicUnitGenerated<Date>
}

export interface AtomicUnitCandidateTable {
  id: AtomicUnitGenerated<string>
  tenant_id: AtomicUnitImmutable<string>
  workspace_key: AtomicUnitGenerated<string>
  schema_version: AtomicUnitGenerated<number>
  subject_object_ref_id: AtomicUnitImmutable<string>
  primary_scope_object_ref_id: AtomicUnitImmutable<string>
  unit_type: AtomicUnitImmutable<AtomicUnitKind>
  label_key: AtomicUnitImmutable<string>
  label_schema_version: AtomicUnitImmutable<number>
  value_type: AtomicUnitImmutable<AtomicUnitValueType>
  value_json: AtomicUnitImmutableNullable<AtomicUnitJsonValue>
  value_ciphertext: AtomicUnitImmutableNullable<Buffer>
  value_nonce: AtomicUnitImmutableNullable<Buffer>
  value_tag: AtomicUnitImmutableNullable<Buffer>
  value_key_version: AtomicUnitImmutableNullable<string>
  value_object_ref_id: AtomicUnitImmutableNullable<string>
  qualifier_schema_version: AtomicUnitImmutable<number>
  qualifiers_json: AtomicUnitImmutableNullable<Record<string, unknown>>
  qualifiers_ciphertext: AtomicUnitImmutableNullable<Buffer>
  qualifiers_nonce: AtomicUnitImmutableNullable<Buffer>
  qualifiers_tag: AtomicUnitImmutableNullable<Buffer>
  qualifiers_key_version: AtomicUnitImmutableNullable<string>
  assertion_group_id: AtomicUnitImmutableNullable<string>
  condition_group_id: AtomicUnitImmutableNullable<string>
  observed_at: AtomicUnitImmutableNullable<Date>
  valid_from: AtomicUnitImmutableNullable<Date>
  valid_until: AtomicUnitImmutableNullable<Date>
  extractor_kind: AtomicUnitImmutable<string>
  extractor_version: AtomicUnitImmutable<string>
  model_provider: AtomicUnitImmutableNullable<string>
  model_name: AtomicUnitImmutableNullable<string>
  prompt_version: AtomicUnitImmutableNullable<string>
  origin_run_id: AtomicUnitImmutableNullable<string>
  origin_turn_id: AtomicUnitImmutableNullable<string>
  terminal_artifact_object_ref_id: AtomicUnitImmutableNullable<string>
  support_proposal: AtomicUnitImmutable<AtomicUnitSupportState>
  persistence_intent: AtomicUnitImmutable<
    'ephemeral' | 'run_scoped' | 'thread_scoped' | 'object_scoped' | 'cross_scope_candidate'
  >
  proposal_reason_code: AtomicUnitImmutable<string>
  limitations_json: AtomicUnitGenerated<Record<string, unknown>>
  sensitivity: AtomicUnitImmutable<AtomicUnitSensitivity>
  inherited_policy_json: AtomicUnitGenerated<Record<string, unknown>>
  trust_tier: AtomicUnitImmutable<string>
  semantic_fingerprint: AtomicUnitImmutable<Buffer>
  canonical_meaning_hash: AtomicUnitImmutable<Buffer>
  fingerprint_contract_version: AtomicUnitImmutable<number>
  producer_idempotency_key: AtomicUnitImmutable<Buffer>
  source_set_hash: AtomicUnitImmutable<Buffer>
  evidence_set_hash: AtomicUnitImmutable<Buffer>
  expected_source_count: AtomicUnitImmutable<number>
  expected_evidence_count: AtomicUnitImmutable<number>
  intake_transaction_id: AtomicUnitGeneratedBigInt
  sealed_at: AtomicUnitImmutableNullable<Date>
  status: AtomicUnitMutableGenerated<AtomicUnitCandidateStatus>
  status_version: AtomicUnitMutableGeneratedBigInt
  expires_at: AtomicUnitImmutable<Date>
  created_at: AtomicUnitGenerated<Date>
  decided_at: AtomicUnitMutableNullable<Date>
  decision_reason: AtomicUnitMutableNullable<string>
  decision_operation_id: AtomicUnitMutableNullable<string>
}

export interface AtomicUnitCandidateSourceTable {
  id: AtomicUnitGenerated<string>
  tenant_id: AtomicUnitImmutable<string>
  workspace_key: AtomicUnitGenerated<string>
  candidate_id: AtomicUnitImmutable<string>
  candidate_created_at: AtomicUnitImmutable<Date>
  source_object_ref_id: AtomicUnitImmutable<string>
  source_version: AtomicUnitImmutable<string>
  source_hash: AtomicUnitImmutable<Buffer>
  source_role: AtomicUnitImmutable<AtomicUnitSourceRole>
  observed_at: AtomicUnitImmutable<Date>
  policy_snapshot_json: AtomicUnitGenerated<Record<string, unknown>>
  sensitivity: AtomicUnitImmutable<AtomicUnitSensitivity>
  canonical_address_hash: AtomicUnitImmutable<Buffer>
  schema_version: AtomicUnitGenerated<number>
  created_at: AtomicUnitGenerated<Date>
}

export interface AtomicUnitCandidateEvidenceTable {
  id: AtomicUnitGenerated<string>
  tenant_id: AtomicUnitImmutable<string>
  workspace_key: AtomicUnitGenerated<string>
  candidate_id: AtomicUnitImmutable<string>
  candidate_created_at: AtomicUnitImmutable<Date>
  evidence_object_ref_id: AtomicUnitImmutable<string>
  source_version: AtomicUnitImmutable<string>
  source_hash: AtomicUnitImmutable<Buffer>
  locator_type: AtomicUnitImmutable<AtomicUnitEvidenceLocatorType>
  quote_text: AtomicUnitImmutableNullable<string>
  locator_json: AtomicUnitImmutableNullable<Record<string, unknown>>
  locator_ciphertext: AtomicUnitImmutableNullable<Buffer>
  locator_nonce: AtomicUnitImmutableNullable<Buffer>
  locator_tag: AtomicUnitImmutableNullable<Buffer>
  locator_key_version: AtomicUnitImmutableNullable<string>
  evidence_role: AtomicUnitImmutable<AtomicUnitEvidenceRole>
  visibility_scope: AtomicUnitImmutable<string>
  sensitivity: AtomicUnitImmutable<AtomicUnitSensitivity>
  trust_tier: AtomicUnitImmutable<string>
  observed_at: AtomicUnitImmutable<Date>
  policy_snapshot_json: AtomicUnitGenerated<Record<string, unknown>>
  canonical_address_hash: AtomicUnitImmutable<Buffer>
  schema_version: AtomicUnitGenerated<number>
  created_at: AtomicUnitGenerated<Date>
}

export interface AtomicUnitTrashTable {
  tenant_id: string
  workspace_key: string
  unit_id: string
  deleted_at: Date | null
  deleted_by: string | null
  purge_at: Date | null
  operation_id: string
  heads_json: AtomicUnitJsonValue[]
  lifecycle_changed: boolean
}

export interface ChatFixedRuleNumberTable {
  tenant_id: string
  user_id: string
  workspace_key: Generated<string>
  unit_id: string
  rule_number: ColumnType<string, string, never>
}

export interface AtomicUnitTable {
  id: AtomicUnitGenerated<string>
  tenant_id: AtomicUnitImmutable<string>
  workspace_key: AtomicUnitGenerated<string>
  schema_version: AtomicUnitGenerated<number>
  subject_object_ref_id: AtomicUnitImmutable<string>
  primary_scope_object_ref_id: AtomicUnitImmutable<string>
  unit_type: AtomicUnitImmutable<AtomicUnitKind>
  label_key: AtomicUnitImmutable<string>
  label_schema_version: AtomicUnitImmutable<number>
  value_type: AtomicUnitImmutable<AtomicUnitValueType>
  value_json: AtomicUnitImmutableNullable<AtomicUnitJsonValue>
  value_ciphertext: AtomicUnitImmutableNullable<Buffer>
  value_nonce: AtomicUnitImmutableNullable<Buffer>
  value_tag: AtomicUnitImmutableNullable<Buffer>
  value_key_version: AtomicUnitImmutableNullable<string>
  value_object_ref_id: AtomicUnitImmutableNullable<string>
  qualifier_schema_version: AtomicUnitImmutable<number>
  qualifiers_json: AtomicUnitImmutableNullable<Record<string, unknown>>
  dev_rule_key: ColumnType<string | null, never, never>
  qualifiers_ciphertext: AtomicUnitImmutableNullable<Buffer>
  qualifiers_nonce: AtomicUnitImmutableNullable<Buffer>
  qualifiers_tag: AtomicUnitImmutableNullable<Buffer>
  qualifiers_key_version: AtomicUnitImmutableNullable<string>
  assertion_group_id: AtomicUnitImmutableNullable<string>
  condition_group_id: AtomicUnitImmutableNullable<string>
  observed_at: AtomicUnitImmutable<Date>
  valid_from: AtomicUnitImmutableNullable<Date>
  valid_until: AtomicUnitImmutableNullable<Date>
  semantic_fingerprint: AtomicUnitImmutable<Buffer>
  canonical_meaning_hash: AtomicUnitImmutable<Buffer>
  fingerprint_contract_version: AtomicUnitImmutable<number>
  creation_origin_kind: AtomicUnitImmutable<string>
  creation_origin_ref: AtomicUnitImmutable<string>
  creation_operation_id: AtomicUnitImmutable<string>
  sensitivity: AtomicUnitImmutable<AtomicUnitSensitivity>
  retention_class: AtomicUnitImmutable<
    'thread_session' | 'object_project' | 'tenant_memory' | 'audit_required'
  >
  created_at: AtomicUnitGenerated<Date>
}

export type AtomicUnitObjectLinkRole = 'author' | 'about' | 'participant' | 'company' | 'project' | 'thread' | 'email' | 'attachment'
export type AtomicUnitObjectLinkOrigin = 'materialization' | 'backfill' | 'chat' | 'relink' | 'merge'
/**
 * Roles that make a unit subject evidence for the linked object. `company` and
 * `project` are the object's own roles for a company or initiative subject; `about` stays for
 * contacts, users and every row written before those roles existed. Action reads use `about` only.
 */
export const ATOMIC_UNIT_SUBJECT_LINK_ROLES = ['about', 'company', 'project', 'author'] as const

export interface AtomicUnitObjectLinkTable {
  id: AtomicUnitGenerated<string>
  tenant_id: AtomicUnitImmutable<string>
  workspace_key: AtomicUnitGenerated<string>
  unit_id: AtomicUnitImmutable<string>
  object_ref_id: AtomicUnitImmutableNullable<string>
  participant_email_norm: AtomicUnitImmutableNullable<string>
  role: AtomicUnitImmutable<AtomicUnitObjectLinkRole>
  origin: AtomicUnitImmutable<AtomicUnitObjectLinkOrigin>
  operation_id: AtomicUnitImmutableNullable<string>
  created_at: AtomicUnitGenerated<Date>
}

export interface AtomicUnitDerivationSourceTable {
  id: AtomicUnitGenerated<string>
  tenant_id: AtomicUnitImmutable<string>
  workspace_key: AtomicUnitGenerated<string>
  unit_id: AtomicUnitImmutable<string>
  source_object_ref_id: AtomicUnitImmutable<string>
  source_version: AtomicUnitImmutable<string>
  source_hash: AtomicUnitImmutable<Buffer>
  canonical_address_hash: AtomicUnitImmutable<Buffer>
  consumption_role: AtomicUnitImmutable<AtomicUnitSourceRole>
  observed_at: AtomicUnitImmutable<Date>
  policy_snapshot_json: AtomicUnitGenerated<Record<string, unknown>>
  sensitivity: AtomicUnitImmutable<AtomicUnitSensitivity>
  origin_operation_id: AtomicUnitImmutable<string>
  schema_version: AtomicUnitGenerated<number>
  created_at: AtomicUnitGenerated<Date>
}

export interface AtomicUnitEvidenceTable {
  id: AtomicUnitGenerated<string>
  tenant_id: AtomicUnitImmutable<string>
  workspace_key: AtomicUnitGenerated<string>
  unit_id: AtomicUnitImmutable<string>
  evidence_object_ref_id: AtomicUnitImmutable<string>
  source_version: AtomicUnitImmutable<string>
  source_hash: AtomicUnitImmutable<Buffer>
  locator_type: AtomicUnitImmutable<AtomicUnitEvidenceLocatorType>
  quote_text: AtomicUnitImmutableNullable<string>
  locator_json: AtomicUnitImmutableNullable<Record<string, unknown>>
  locator_ciphertext: AtomicUnitImmutableNullable<Buffer>
  locator_nonce: AtomicUnitImmutableNullable<Buffer>
  locator_tag: AtomicUnitImmutableNullable<Buffer>
  locator_key_version: AtomicUnitImmutableNullable<string>
  evidence_role: AtomicUnitImmutable<AtomicUnitEvidenceRole>
  visibility_scope: AtomicUnitImmutable<string>
  sensitivity: AtomicUnitImmutable<AtomicUnitSensitivity>
  trust_tier: AtomicUnitImmutable<string>
  observed_at: AtomicUnitImmutable<Date>
  policy_snapshot_json: AtomicUnitGenerated<Record<string, unknown>>
  canonical_address_hash: AtomicUnitImmutable<Buffer>
  origin_operation_id: AtomicUnitImmutable<string>
  schema_version: AtomicUnitGenerated<number>
  created_at: AtomicUnitGenerated<Date>
}

export interface AtomicUnitAssessmentTable {
  id: AtomicUnitGenerated<string>
  tenant_id: AtomicUnitImmutable<string>
  workspace_key: AtomicUnitGenerated<string>
  unit_id: AtomicUnitImmutable<string>
  support_state: AtomicUnitImmutable<AtomicUnitSupportState>
  confirmation_state: AtomicUnitImmutable<
    'unreviewed' | 'system_confirmed' | 'user_confirmed' | 'user_rejected' | 'review_required'
  >
  resolved_authority_class: AtomicUnitImmutable<
    | 'canonical_source'
    | 'coreengine_result'
    | 'user_explicit'
    | 'user_confirmed'
    | 'user_attributed'
    | 'provider_structured'
    | 'tenant_internal_structured'
    | 'source_explicit'
    | 'corroborated_observation'
    | 'model_inferred'
    | 'heuristic_signal'
    | 'legacy_compatibility'
  >
  confidence_kind: AtomicUnitImmutable<
    | 'deterministic'
    | 'calibrated_probability'
    | 'model_self_assessment'
    | 'ranking_only'
    | 'heuristic'
  >
  calibrated_score: AtomicUnitImmutableNullableNumeric
  limitations_json: AtomicUnitGenerated<Record<string, unknown>>
  source_set_hash: AtomicUnitImmutable<Buffer>
  evidence_set_hash: AtomicUnitImmutable<Buffer>
  authority_policy_version: AtomicUnitImmutable<string>
  label_policy_version: AtomicUnitImmutable<string>
  assessor_kind: AtomicUnitImmutable<string>
  assessor_version: AtomicUnitImmutable<string>
  assessment_operation_id: AtomicUnitImmutable<string>
  schema_version: AtomicUnitGenerated<number>
  created_at: AtomicUnitGenerated<Date>
}

export interface AtomicUnitTransitionTable {
  id: AtomicUnitGenerated<string>
  tenant_id: AtomicUnitImmutable<string>
  workspace_key: AtomicUnitGenerated<string>
  unit_id: AtomicUnitImmutable<string>
  unit_sequence: AtomicUnitImmutableBigInt
  previous_state: AtomicUnitImmutableNullable<AtomicUnitLifecycleState>
  next_state: AtomicUnitImmutable<AtomicUnitLifecycleState>
  transition_type: AtomicUnitImmutable<string>
  reason_code: AtomicUnitImmutable<string>
  reason_text: AtomicUnitImmutableNullable<string>
  actor_type: AtomicUnitImmutable<string>
  actor_object_ref_id: AtomicUnitImmutableNullable<string>
  superseding_unit_id: AtomicUnitImmutableNullable<string>
  contradiction_group_id: AtomicUnitImmutableNullable<string>
  affected_head_key: AtomicUnitImmutableNullable<Buffer>
  prior_head_unit_id: AtomicUnitImmutableNullable<string>
  new_head_unit_id: AtomicUnitImmutableNullable<string>
  prior_head_assessment_id: AtomicUnitImmutableNullable<string>
  new_head_assessment_id: AtomicUnitImmutableNullable<string>
  prior_head_contradiction_group_id: AtomicUnitImmutableNullable<string>
  new_head_contradiction_group_id: AtomicUnitImmutableNullable<string>
  prior_head_exposure_state: AtomicUnitImmutableNullable<
    'active' | 'contested' | 'inactive' | 'hidden'
  >
  new_head_exposure_state: AtomicUnitImmutableNullable<
    'active' | 'contested' | 'inactive' | 'hidden'
  >
  expected_head_version: AtomicUnitImmutableNullableBigInt
  resulting_head_version: AtomicUnitImmutableNullableBigInt
  origin_run_id: AtomicUnitImmutableNullable<string>
  origin_turn_id: AtomicUnitImmutableNullable<string>
  transition_operation_id: AtomicUnitImmutable<string>
  schema_version: AtomicUnitGenerated<number>
  transaction_at: AtomicUnitGenerated<Date>
  effective_at: AtomicUnitImmutable<Date>
  created_at: AtomicUnitGenerated<Date>
}

export interface AtomicUnitMaterializationOperationTable {
  id: AtomicUnitGenerated<string>
  tenant_id: AtomicUnitImmutable<string>
  workspace_key: AtomicUnitGenerated<string>
  candidate_id: AtomicUnitImmutable<string>
  candidate_created_at: AtomicUnitImmutable<Date>
  reconciliation_policy_version: AtomicUnitImmutable<string>
  target_head_key: AtomicUnitImmutable<Buffer>
  outcome: AtomicUnitImmutable<
    | 'activated'
    | 'duplicate_merged'
    | 'rejected'
    | 'abstained'
    | 'needs_review'
    | 'contested'
    | 'historical_only'
    | 'no_head'
  >
  reason_code: AtomicUnitImmutable<string>
  unit_id: AtomicUnitImmutableNullable<string>
  assessment_id: AtomicUnitImmutableNullable<string>
  operation_id: AtomicUnitImmutable<string>
  outcome_hash: AtomicUnitImmutable<Buffer>
  schema_version: AtomicUnitGenerated<number>
  created_at: AtomicUnitGenerated<Date>
}

export type AtomicUnitMemoryPromotionState =
  | 'candidate_persisted'
  | 'atomic_shadow'
  | 'atomic_primary'
  | 'rolled_back'
  | 'source_invalidated'
  | 'cancelled'
  | 'failed'

export interface AtomicUnitMemoryPromotionLinkTable {
  id: AtomicUnitGenerated<string>
  tenant_id: AtomicUnitImmutable<string>
  workspace_key: AtomicUnitGenerated<string>
  prepared_memory_candidate_id: AtomicUnitImmutable<string>
  legacy_knowledge_record_id: AtomicUnitImmutable<string>
  capability_id: AtomicUnitImmutable<string>
  capability_version: AtomicUnitImmutable<string>
  materialization_rollout_decision_id: AtomicUnitImmutable<string>
  materialization_rollout_decision_revision: AtomicUnitImmutable<string>
  materialization_rollout_evidence_hash: AtomicUnitImmutable<string>
  read_rollout_decision_id: AtomicUnitMutableNullable<string>
  read_rollout_decision_revision: AtomicUnitMutableNullable<string>
  read_rollout_evidence_hash: AtomicUnitMutableNullable<string>
  source_hash: AtomicUnitImmutable<string>
  atomic_candidate_id: AtomicUnitImmutable<string>
  atomic_candidate_created_at: AtomicUnitImmutable<Date>
  atomic_materialization_operation_id: AtomicUnitMutableNullable<string>
  atomic_unit_id: AtomicUnitMutableNullable<string>
  state: AtomicUnitMutable<AtomicUnitMemoryPromotionState>
  read_primary: AtomicUnitMutable<'legacy' | 'atomic'>
  rollback_generation: AtomicUnitMutableBigInt
  rollback_reason: AtomicUnitMutableNullable<string>
  rolled_back_at: AtomicUnitMutableNullable<Date>
  last_error_code: AtomicUnitMutableNullable<string>
  created_at: AtomicUnitGenerated<Date>
  updated_at: AtomicUnitMutableGenerated<Date>
}

export interface AtomicUnitOutboxTable {
  id: AtomicUnitGenerated<string>
  tenant_id: AtomicUnitImmutable<string>
  workspace_key: AtomicUnitGenerated<string>
  operation_id: AtomicUnitImmutable<string>
  event_type: AtomicUnitImmutable<'heads_changed' | 'source_invalidated' | 'candidate_decided'>
  changed_head_keys: AtomicUnitGenerated<Buffer[]>
  source_object_ref_ids: AtomicUnitGenerated<string[]>
  projection_dependency_keys: AtomicUnitGenerated<Buffer[]>
  event_hash: AtomicUnitImmutable<Buffer>
  schema_version: AtomicUnitGenerated<number>
  created_at: AtomicUnitGenerated<Date>
}

export interface AtomicUnitHeadTable {
  id: AtomicUnitGenerated<string>
  tenant_id: AtomicUnitImmutable<string>
  workspace_key: AtomicUnitGenerated<string>
  subject_object_ref_id: AtomicUnitImmutable<string>
  primary_scope_object_ref_id: AtomicUnitImmutable<string>
  label_key: AtomicUnitImmutable<string>
  label_semantic_major_version: AtomicUnitImmutable<number>
  cardinality_key: AtomicUnitImmutable<string>
  head_key_hash: AtomicUnitImmutable<Buffer>
  current_unit_id: AtomicUnitMutableNullable<string>
  current_assessment_id: AtomicUnitMutableNullable<string>
  contradiction_group_id: AtomicUnitMutableNullable<string>
  exposure_state: AtomicUnitMutable<'active' | 'contested' | 'inactive' | 'hidden'>
  head_version: AtomicUnitMutableBigInt
  winning_operation_id: AtomicUnitMutable<string>
  owning_run_id: AtomicUnitMutableNullable<string>
  owning_terminal_sequence: AtomicUnitMutableNullableBigInt
  owning_epoch: AtomicUnitMutableNullableBigInt
  schema_version: AtomicUnitGenerated<number>
  created_at: AtomicUnitGenerated<Date>
  updated_at: AtomicUnitMutableGenerated<Date>
}

export type ObjectEnrichmentPromptLayer = 'deterministic' | 'light_llm' | 'agentic'

export interface ObjectEnrichmentRecipeTable {
  id: Generated<string>
  recipe_key: string
  label: string
  prompt_layer: ObjectEnrichmentPromptLayer
  object_types: Generated<string[]>
  default_enabled: Generated<boolean>
  feature_flag: ColumnType<string | null, string | null | undefined, string | null>
  model_profile_key: ColumnType<string | null, string | null | undefined, string | null>
  version: Generated<number>
  description: ColumnType<string | null, string | null | undefined, string | null>
  config: Generated<Record<string, any>>
  is_active: Generated<boolean>
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export type ObjectEnrichmentJobStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'skipped'
  | 'cancelled'

export interface ObjectEnrichmentJobTable {
  id: string
  tenant_id: string
  workspace_id: string | null
  object_ref_id: string
  prepared_job_id: string | null
  recipe_id: string | null
  job_kind: 'initial' | 'incremental' | 'refresh' | 'backfill' | 'rebuild'
  status: ObjectEnrichmentJobStatus
  skip_reason: string | null
  priority: number
  attempt: number
  max_attempts: number
  run_after: Date
  lease_owner: string | null
  lease_until: Date | null
  input_hash: string
  prompt_version: string | null
  model_profile_key: string | null
  cost_units: number
  token_usage: Record<string, any>
  output_summary: Record<string, any>
  error: Record<string, any> | null
  started_at: Date | null
  completed_at: Date | null
  created_at: Date
  updated_at: Date
}

export type PreparedJobPriorityClass = 'p0' | 'p1' | 'p2' | 'p3' | 'p4' | 'p5'

export type PreparedJobStatus =
  | 'pending'
  | 'running'
  | 'retry_scheduled'
  | 'completed'
  | 'permanent_error'
  | 'cancelled'
  | 'skipped'

export interface PreparedJobTable {
  id: string
  tenant_id: string
  object_ref_id: string | null
  parent_broker_run_id: string | null
  source_job_table: string | null
  source_job_id: string | null
  envelope_version: string
  lane: string
  lane_registry_version: string
  lane_registry_hash: string
  lane_definition_version: string
  requirement_id: string | null
  source_hash: string
  source_version: number | null
  processing_revision: string | null
  admission_policy_revision: string | null
  admission_policy_hash: string | null
  job_version: string
  idempotency_key: string
  priority_class: PreparedJobPriorityClass
  status: PreparedJobStatus
  attempt: number
  max_attempts: number
  run_after: Date
  lease_owner: string | null
  lease_until: Date | null
  lease_generation: string
  trace_id: string | null
  queue_job_id: string | null
  error_json: Record<string, any> | null
  metrics_json: Record<string, any>
  created_at: Date
  updated_at: Date
}

export type PreparedObjectRequirementState =
  | 'pending'
  | 'waiting_dependency'
  | 'running'
  | 'retry_scheduled'
  | 'satisfied'
  | 'stale'
  | 'blocked_policy'
  | 'blocked_unavailable'
  | 'permanent_error'
  | 'cancelled'
  | 'tombstoned'

export interface PreparedObjectRequirementTable {
  id: string
  tenant_id: string
  object_ref_id: string
  profile_key: string
  requirement_key: string
  lane_id: string
  lane_variant: string
  lane_version: string
  registry_version: string
  registry_hash: string
  source_hash: string
  source_version: number | null
  processing_revision: string | null
  admission_policy_revision: string | null
  admission_policy_hash: string | null
  dependency_fingerprint: string
  policy_fingerprint: string
  config_fingerprint: string
  model_fingerprint: string
  input_fingerprint: string
  generation_number: number
  is_current: boolean
  state: PreparedObjectRequirementState
  freshness_status: 'unknown' | 'current' | 'stale' | 'expired'
  dependency_status: 'ready' | 'waiting' | 'blocked'
  policy_status: 'allowed' | 'blocked_no_ai_usage' | 'blocked_deleted' | 'blocked_policy'
  retry_status: 'not_applicable' | 'eligible' | 'scheduled' | 'exhausted'
  readiness_status:
    | 'unprepared'
    | 'preparing'
    | 'ready'
    | 'stale'
    | 'blocked'
    | 'error'
    | 'tombstoned'
  priority_class: PreparedJobPriorityClass
  cost_class: 'metadata' | 'cpu' | 'storage' | 'provider' | 'model' | 'mixed'
  estimated_cost_units: string
  actual_cost_units: string
  provider_key: string | null
  model_key: string | null
  token_usage_json: Record<string, any>
  dependency_keys: string[]
  reason: string | null
  blocker_code: string | null
  failure_code: string | null
  failure_class: string | null
  failure_retryable: boolean | null
  state_details_json: Record<string, any>
  output_fingerprint: string | null
  output_verified_at: Date | null
  fresh_until: Date | null
  evaluated_at: Date
  satisfied_at: Date | null
  invalidated_at: Date | null
  superseded_at: Date | null
  tombstoned_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface SemanticSourceAdmissionCheckpointTable {
  chat_discovery_revision: Generated<string | null>
  id: Generated<string>
  tenant_id: string
  workspace_key: string
  scope_kind: 'tenant'
  owner_user_id: string | null
  source_family: string
  source_account_id: string | null
  external_container_id: string | null
  admission_policy_revision: string
  admission_policy_hash: string
  history_start_at: Generated<Date | null>
  history_end_at: Generated<Date | null>
  scan_floor_at: Date
  cursor_completed_at: Date | null
  cursor_occurred_at: Generated<Date | null>
  cursor_source_id: string | null
  coverage_state: Generated<
    | 'idle'
    | 'scanning'
    | 'current'
    | 'coverage_expanding'
    | 'stale_reprocess_required'
    | 'partial'
    | 'blocked'
    | 'failed'
    | 'invalidating'
    | 'paused'
    | 'cancelled'
  >
  policy_change_kind: Generated<'none' | 'contraction' | 'expansion' | 'profile_change'>
  control_state: Generated<'active' | 'paused' | 'cancel_requested'>
  discovered_count: Generated<string>
  eligible_count: Generated<string>
  terminal_count: Generated<string>
  zero_unit_count: Generated<string>
  partial_count: Generated<string>
  blocked_count: Generated<string>
  failed_count: Generated<string>
  gap_count: Generated<string>
  gap_codes: Generated<string[]>
  provider_pages_seen: Generated<string>
  provider_has_more: Generated<boolean>
  provider_cursor_state: Generated<'not_applicable' | 'available' | 'exhausted' | 'blocked'>
  provider_last_page_item_count: Generated<number | null>
  lease_owner: Generated<string | null>
  lease_generation: Generated<string>
  lease_expires_at: Generated<Date | null>
  retry_count: Generated<number>
  next_retry_at: Generated<Date | null>
  last_error_code: Generated<string | null>
  last_error_retryable: Generated<boolean | null>
  last_scanned_at: Date | null
  last_successful_discovery_at: Generated<Date | null>
  created_at: Date
  updated_at: Date
}

export interface RagChunkTable {
  id: string
  tenant_id: string
  object_ref_id: string
  source_text_segment_id: string | null
  source_hash: string
  chunk_kind:
    | 'source'
    | 'prepared'
    | 'evidence'
    | 'memory'
    | 'graph_summary'
    | 'provider_record'
    | 'email_thread_summary'
    | 'document_page'
    | 'document_table'
  chunk_index: number
  chunk_text: string
  chunk_hash: string
  language: string | null
  token_count: number
  sparse_doc: any
  metadata_json: Record<string, any>
  trust_tier: string
  is_current: boolean
  invalidated_at: Date | null
  created_at: Date
  updated_at: Date
  /** Atomic Unit representation ownership (AU-M05 / C9). Source rows carry 'source' and NULL owners. */
  owner_kind: Generated<'source' | 'stored_unit' | 'virtual_unit'>
  owner_atomic_unit_id: Generated<string | null>
  owner_head_key: Generated<string | null>
  owner_head_version: Generated<number | null>
  owner_virtual_provider_id: Generated<string | null>
  owner_virtual_provider_version: Generated<string | null>
  owner_subject_object_ref_id: Generated<string | null>
  owner_primary_scope_object_ref_id: Generated<string | null>
  owner_source_object_ref_id: Generated<string | null>
  owner_source_version: Generated<number | null>
  owner_source_hash: Generated<string | null>
}

export interface AtomicUnitRepresentationBindingTable {
  id: string
  tenant_id: string
  workspace_key: string
  owner_key: string
  owner_kind: 'stored_unit' | 'virtual_unit'
  owner_atomic_unit_id: string | null
  owner_head_key: string | null
  owner_head_version: number | null
  owner_virtual_provider_id: string | null
  owner_virtual_provider_version: string | null
  owner_subject_object_ref_id: string | null
  owner_primary_scope_object_ref_id: string | null
  owner_source_object_ref_id: string | null
  owner_source_version: number | null
  owner_source_hash: string | null
  semantic_fingerprint: string
  canonical_meaning_hash: string
  lineage_object_ref_id: string
  representation_kind: 'canonical'
  language: string
  artifact_rag_chunk_id: string | null
  exposure_state: 'pending' | 'active' | 'stale' | 'blocked' | 'hidden'
  binding_version: number
  owner_generation_hash: string
  representation_contract: string
  renderer: string
  embedding_provider: string | null
  embedding_model: string | null
  embedding_runtime: string | null
  embedding_dimensions: number | null
  embedding_index_contract: string | null
  winning_operation_id: string | null
  created_at: Date
  updated_at: Date
}

export interface PreparedChunkEmbeddingTable {
  object_type: string | null
  id: string
  tenant_id: string
  object_ref_id: string
  rag_chunk_id: string
  source_hash: string
  embedding_provider: string
  embedding_model: string
  embedding_dim: number
  embedding_version: number
  vector_data: any
  vector_hash: string
  status: 'pending' | 'ready' | 'failed' | 'stale' | 'deleted'
  token_count: number
  cost_units: string
  is_current: boolean
  invalidated_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface PreparedRetrievalIndexStateTable {
  id: Generated<string>
  tenant_id: string
  object_ref_id: string
  source_hash: string
  registry_hash: string
  index_version: string
  status: 'pending' | 'ready' | 'stale' | 'blocked' | 'failed'
  sparse_chunk_count: number
  dense_embedding_count: number
  embedding_provider: string | null
  embedding_model: string | null
  artifact_fingerprint: string | null
  indexed_at: Date | null
  invalidated_at: Date | null
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export type ObjectSourceType =
  | 'domain_row'
  | 'email_message'
  | 'email_thread'
  | 'email_attachment'
  | 'asset_file'
  | 'asset_text'
  | 'pdf_native_text'
  | 'ocr_text'
  | 'calendar_provider_event'
  | 'user_input'
  | 'ai_output'
  | 'human_review'
  | 'provider_payload'

export type ObjectSourceRole =
  | 'primary'
  | 'attachment'
  | 'parent_email'
  | 'parent_thread'
  | 'derived_text'
  | 'ocr_attempt'
  | 'provider_payload'
  | 'supporting_context'
  | 'evidence_source'
  | 'correction'
  | 'review'

export interface ObjectSourceTable {
  id: string
  tenant_id: string
  object_ref_id: string
  source_type: ObjectSourceType
  source_role: ObjectSourceRole
  source_table: string | null
  source_id: string | null
  source_provider: string | null
  source_external_id: string | null
  source_hash: string
  source_version: number
  is_primary: boolean
  is_current: boolean
  metadata_json: Record<string, any>
  created_at: Date
  updated_at: Date
}

export type SourceTextSegmentType =
  | 'page'
  | 'paragraph'
  | 'line_block'
  | 'table'
  | 'header'
  | 'footer'
  | 'address_block'
  | 'payment_block'
  | 'invoice_table'
  | 'form_section'
  | 'signature_block'
  | 'legal_notice'
  | 'privacy_notice'
  | 'unknown'

export type SourceTextQualityState = 'usable' | 'weak' | 'noisy' | 'failed' | 'unknown'

export interface SourceTextSegmentTable {
  id: string
  tenant_id: string
  object_ref_id: string
  object_source_id: string | null
  source_text_table: string
  source_text_id: string
  segment_type: SourceTextSegmentType
  segment_index: number
  page_number: number | null
  section_label: string | null
  start_char: number | null
  end_char: number | null
  text: string
  text_hash: string
  language: string | null
  extraction_method: string | null
  quality_state: SourceTextQualityState
  created_at: Date
}

export type ObjectIntelligenceConfidence = 'high' | 'medium' | 'low'
export type VerifiedSnippetMethod =
  | 'deterministic'
  | 'prompt_1_verified'
  | 'prompt_2_verified'
  | 'human_reviewed'

export interface VerifiedSnippetTable {
  id: string
  tenant_id: string
  object_ref_id: string
  object_source_id: string | null
  source_text_segment_id: string | null
  snippet_key: string
  snippet_text: string
  supports_field_keys: string[]
  supports_item_ids: string[]
  supports_relation_candidate_ids: string[]
  locator_json: Record<string, any>
  page_number: number | null
  start_char: number | null
  end_char: number | null
  verification_method: VerifiedSnippetMethod
  confidence: ObjectIntelligenceConfidence
  confidence_score: number | null
  source_hash: string
  created_at: Date
  updated_at: Date
}

export type ObjectFieldValueType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'date'
  | 'datetime'
  | 'currency'
  | 'email'
  | 'phone'
  | 'url'
  | 'iban'
  | 'bic'
  | 'vat_id'
  | 'country_code'
  | 'object_ref'
  | 'array'
  | 'json'

export interface ObjectFieldDefinitionTable {
  id: string
  field_key: string
  label: string
  description: string | null
  value_type: ObjectFieldValueType
  field_group: string
  applies_to_object_types: string[]
  applies_to_schema_profiles: string[]
  aliases: string[]
  examples: any[]
  is_core: boolean
  is_sensitive: boolean
  is_searchable: boolean
  is_agent_visible: boolean
  created_at: Date
  updated_at: Date
}

export interface ObjectSchemaProfileTable {
  id: string
  profile_key: string
  object_type: string
  semantic_type: string | null
  required_fields: string[]
  recommended_fields: string[]
  optional_fields: string[]
  relation_rules: any[]
  extraction_rules: Record<string, any>
  validation_rules: Record<string, any>
  version: number
  is_active: boolean
  created_at: Date
  updated_at: Date
}

export type PreparedObjectProcessingStatus =
  | 'partial'
  | 'completed'
  | 'failed'
  | 'blocked_by_policy'
  | 'stale'

export interface PreparedObjectMetadataTable {
  id: string
  tenant_id: string
  workspace_id: string | null
  object_ref_id: string
  object_type: string
  object_id: string
  metadata_version: number
  source_hash: string
  processing_status: PreparedObjectProcessingStatus
  enrichment_level: ObjectEnrichmentPromptLayer
  title: string | null
  short_summary: string | null
  agentic_summary: string | null
  semantic_type: string | null
  intent_level: 'low' | 'medium' | 'high' | 'unknown'
  urgency_level: 'low' | 'medium' | 'high' | 'unknown'
  importance_level: 'low' | 'medium' | 'high' | 'unknown'
  extracted_people: any[]
  extracted_companies: any[]
  extracted_topics: any[]
  extracted_dates: any[]
  extracted_locations: any[]
  missing_context_flags: any[]
  ambiguity_flags: any[]
  risk_flags: any[]
  recommended_next_tool_calls: any[]
  agentic_reasoning_hints: any[]
  confidence_score: number
  detail_required: boolean
  detail_reason: string | null
  safe_to_answer_from_overview: boolean
  full_enrichment_eligible: boolean
  evidence_count: number
  relation_candidate_count: number
  memory_candidate_count: number
  schema_profile_key: string | null
  prompt_1_result: Record<string, any> | null
  prompt_2_result: Record<string, any> | null
  prepared_at: Date
  expires_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface PreparedObjectQuestionTable {
  id: string
  tenant_id: string
  object_ref_id: string
  question_text: string
  question_type: string
  answer_status: string
  confidence_score: number
  evidence: Record<string, any>
  created_at: Date
  updated_at: Date
}

export interface PreparedObjectEvidenceTable {
  id: string
  tenant_id: string
  object_ref_id: string
  evidence_type: string
  source_field: string | null
  source_ref: string | null
  excerpt: string | null
  payload: Record<string, any>
  confidence_score: number
  verified_snippet_id: string | null
  source_text_segment_id: string | null
  field_key: string | null
  created_at: Date
}

export interface PreparedObjectItemTable {
  id: string
  tenant_id: string
  object_ref_id: string
  item_type: string
  item_status: string
  label: string
  payload: Record<string, any>
  confidence_score: number
  field_key: string | null
  value_text: string | null
  value_number: number | null
  value_boolean: boolean | null
  value_date: Date | null
  value_datetime: Date | null
  value_json: Record<string, any> | null
  currency: string | null
  verified_snippet_ids: string[]
  created_at: Date
  updated_at: Date
}

export type PreparedObjectFieldSourceMethod =
  | 'deterministic'
  | 'native_metadata'
  | 'pdf_native'
  | 'ocr'
  | 'email_header'
  | 'email_gate'
  | 'calendar_provider'
  | 'user_input'
  | 'prompt_1'
  | 'prompt_2'
  | 'human_review'

export interface PreparedObjectFieldTable {
  id: string
  tenant_id: string
  object_ref_id: string
  metadata_id: string | null
  field_key: string
  field_label: string
  source_label: string | null
  value_text: string | null
  value_number: number | null
  value_boolean: boolean | null
  value_date: Date | null
  value_datetime: Date | null
  value_json: Record<string, any> | null
  unit: string | null
  currency: string | null
  source_method: PreparedObjectFieldSourceMethod
  confidence: ObjectIntelligenceConfidence
  confidence_score: number | null
  evidence_refs: any[]
  verified_snippet_ids: string[]
  source_path: string | null
  source_page: number | null
  source_segment_id: string | null
  is_verified: boolean
  verification_method: string | null
  created_at: Date
  updated_at: Date
}

export interface PreparedObjectDependencyTable {
  id: string
  tenant_id: string
  object_ref_id: string
  depends_on_object_ref_id: string | null
  dependency_type: string
  label: string
  status: string
  evidence: Record<string, any>
  confidence_score: number
  created_at: Date
  updated_at: Date
}

export type PreparedCandidateStatus =
  | 'pending'
  | 'candidate'
  | 'accepted'
  | 'rejected'
  | 'promoted'
  | 'superseded'
  | 'stale'
export type PreparedCandidateSource =
  | 'system_rule'
  | 'sara_inferred'
  | 'manual_admin'
  | 'user_explicit'
  | 'deterministic'
  | 'prompt_1'
  | 'prompt_2'
  | 'semantic_search'
  | 'tool_lookup'
  | 'human'

export interface PreparedObjectRelationCandidateTable {
  id: string
  tenant_id: string
  source_object_ref_id: string
  target_object_ref_id: string | null
  target_object_type: string | null
  target_object_id: string | null
  relation_type: string
  relation_label: string
  confidence_score: number
  candidate_status: PreparedCandidateStatus
  candidate_source: PreparedCandidateSource
  evidence: Record<string, any>
  promoted_relationship_id: string | null
  target_label: string | null
  verified_snippet_ids: string[]
  conflict_flags: any[]
  reasoning_summary: string | null
  schema_version: string
  resolution_tier: 'deterministic' | 'structured_match' | 'contextual_link'
  source_hash: string
  idempotency_key: string | null
  policy_state:
    | 'auto_accept_eligible'
    | 'review_required'
    | 'accepted'
    | 'blocked'
    | 'rejected'
    | 'promoted'
    | 'stale'
  reviewed_by: string | null
  reviewed_at: Date | null
  rejection_reason: string | null
  supersedes_candidate_id: string | null
  invalidated_at: Date | null
  expires_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface PreparedMemoryCandidateTable {
  id: string
  tenant_id: string
  object_ref_id: string
  memory_type: string
  memory_text: string
  confidence_score: number
  candidate_status: PreparedCandidateStatus
  candidate_source: PreparedCandidateSource
  evidence: Record<string, any>
  ai_knowledge_record_id: string | null
  schema_version: string
  source_hash: string
  idempotency_key: string | null
  policy_state: 'review_required' | 'accepted' | 'blocked' | 'rejected' | 'promoted' | 'stale'
  sensitive_category: 'health' | 'financial' | 'legal' | 'credential' | 'special_category' | null
  review_required: boolean
  reviewed_by: string | null
  reviewed_at: Date | null
  rejection_reason: string | null
  contradiction_refs: any[]
  source_refs: any[]
  valid_from: Date | null
  valid_until: Date | null
  decay_after: Date | null
  supersedes_candidate_id: string | null
  invalidated_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface PreparedCandidateReviewEventTable {
  id: string
  tenant_id: string
  candidate_kind: 'relation' | 'memory'
  candidate_id: string
  action: 'proposed' | 'accepted' | 'rejected' | 'promoted' | 'invalidated' | 'superseded'
  actor_user_id: string | null
  reason: string | null
  decision_json: Record<string, any>
  created_at: Date
}

export interface ObjectIdentityRejectionTable {
  id: string
  tenant_id: string
  source_object_ref_id: string
  target_object_ref_id: string
  relation_type: string
  rejection_key: string
  reason: string | null
  rejected_by: string | null
  source_hash: string
  active: boolean
  expires_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface MemoryFirewallJobTable {
  id: string
  tenant_id: string
  candidate_kind: 'relation' | 'memory'
  candidate_id: string
  action: 'promote_relation' | 'promote_memory' | 'invalidate'
  status:
    | 'pending'
    | 'running'
    | 'retry_scheduled'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'skipped'
  idempotency_key: string
  attempt: number
  max_attempts: number
  run_after: Date
  lease_owner: string | null
  lease_until: Date | null
  lease_generation: string
  error_json: Record<string, any> | null
  result_json: Record<string, any>
  created_at: Date
  updated_at: Date
  completed_at: Date | null
}

export interface PreparedObjectProjectionTable {
  id: string
  tenant_id: string
  workspace_id: string | null
  object_ref_id: string
  projection_key: string
  projection_payload: Record<string, any>
  source_hash: string
  status: 'active' | 'stale' | 'disabled'
  created_at: Date
  updated_at: Date
}

export type PreparedObjectSignalStatus = 'active' | 'stale' | 'blocked_by_policy'

export type PreparedObjectSignalConfidenceKind = 'deterministic' | 'model_hint' | 'heuristic'

export interface PreparedObjectSignalTable {
  id: Generated<string>
  tenant_id: string
  object_ref_id: string
  object_type: string
  object_id: string
  signal_key: string
  signal_version: string
  source_hash: string
  status: PreparedObjectSignalStatus
  confidence_kind: PreparedObjectSignalConfidenceKind
  confidence_score: number | null
  value_json: Record<string, any>
  source_refs_json: any[]
  dependency_refs_json: any[]
  coverage_json: Record<string, any>
  prepared_at: Date
  invalidated_at: Date | null
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export type PreparedSourceChainStatus = 'active' | 'stale' | 'blocked_by_policy' | 'unavailable'

export type PreparedSourceChainCompleteness =
  | 'complete'
  | 'partial'
  | 'metadata_only'
  | 'visual_pending'
  | 'unavailable'

export interface PreparedSourceChainTable {
  id: string
  tenant_id: string
  object_ref_id: string
  chain_version: string
  source_hash: string
  status: PreparedSourceChainStatus
  completeness: PreparedSourceChainCompleteness
  root_ref: string
  coverage_json: Record<string, any>
  limitations_json: any[]
  prepared_at: Date
  invalidated_at: Date | null
  created_at: Date
  updated_at: Date
}

export type PreparedSourceChainEdgeConfidenceKind =
  | 'deterministic'
  | 'probabilistic'
  | 'derived_status'

export type PreparedSourceChainEdgeStatus = 'active' | 'partial' | 'blocked_by_policy'

export interface PreparedSourceChainEdgeTable {
  id: string
  tenant_id: string
  source_chain_id: string
  edge_key: string
  from_ref: string
  to_ref: string
  edge_type: string
  resolution_method: string
  confidence_kind: PreparedSourceChainEdgeConfidenceKind
  confidence_score: number | null
  status: PreparedSourceChainEdgeStatus
  evidence_json: Record<string, any>
  coverage_json: Record<string, any>
  created_at: Date
  updated_at: Date
}

export type PreparedVisualEvidencePageStatus =
  | 'available'
  | 'queued'
  | 'failed'
  | 'not_applicable'
  | 'unavailable'
  | 'blocked_by_policy'

export interface PreparedVisualEvidencePageTable {
  id: string
  tenant_id: string
  asset_id: string
  asset_version_id: string
  page_number: number
  render_profile_version: string
  status: PreparedVisualEvidencePageStatus
  derivative_id: string | null
  source_hash: string
  reason_code: string | null
  metadata_json: Record<string, any>
  prepared_at: Date
  invalidated_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface RelationshipTypeDefinitionTable {
  relationship_type: string
  label: string
  inverse_relationship_type: string | null
  allowed_source_types: string[]
  allowed_target_types: string[]
  description: string | null
  auto_confirm_policy: 'never' | 'deterministic_only' | 'high_confidence'
  is_active: boolean
  created_at: Date
  updated_at: Date
}

export interface ObjectRelationshipTable {
  id: string
  tenant_id: string
  source_object_ref_id: string
  target_object_ref_id: string
  relationship_type: string
  relationship_label: string | null
  direction: 'outbound' | 'inbound' | 'bidirectional'
  source_method:
    | 'deterministic'
    | 'user_created'
    | 'system_confirmed'
    | 'human_reviewed'
    | 'promoted_candidate'
  confidence: ObjectIntelligenceConfidence
  confidence_score: number | null
  evidence_refs: any[]
  verified_snippet_ids: string[]
  is_active: boolean
  valid_from: Date | null
  valid_to: Date | null
  created_at: Date
  updated_at: Date
  /**
   * BRD3: the relation field this edge is the value of.
   *
   * Nullable and additive. A row with it set carries `relationship_type = 'board_field_relation'`,
   * the one platform-seeded catalog row Board relation values use; a row with it null is a
   * pre-existing edge whose semantics are unchanged. Confirmed relation values are rows in this
   * graph and nowhere else, which is what `B03 non_goals[0]` requires.
   */
  entity_field_definition_id: ColumnType<string | null, string | null | undefined, string | null>
}

export interface ContextPackRecipeTable {
  id: string
  recipe_key: string
  purpose: string
  allowed_object_types: string[]
  allowed_schema_profiles: string[]
  include_projection: boolean
  include_fields: boolean
  include_items: boolean
  include_verified_snippets: boolean
  include_evidence: boolean
  include_relationships: boolean
  include_relation_candidates: boolean
  include_memory_candidates: boolean
  include_source_map: boolean
  include_full_source_text: boolean
  max_related_objects: number
  max_snippets: number | null
  max_segments: number | null
  source_policy: Record<string, any>
  field_filter: Record<string, any>
  runtime_defaults: Record<string, any>
  is_active: boolean
  created_at: Date
  updated_at: Date
}

export type PreparedMetadataRuntimeKey =
  | 'prepared_metadata.light_gate'
  | 'prepared_metadata.agentic_enrichment'

export type PreparedMetadataPromptRevisionStatus = 'draft' | 'active' | 'archived'

export interface PreparedMetadataPromptRevisionTable {
  id: string
  tenant_id: string
  runtime_key: PreparedMetadataRuntimeKey
  prompt_key: string
  version: number
  status: PreparedMetadataPromptRevisionStatus
  system_prompt_template: string
  user_prompt_template: string
  output_schema_version: string
  model_profile: Record<string, any>
  tool_scope_key: string
  prompt_hash: string
  notes: string | null
  created_by_user_id: string | null
  activated_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface PreparedMetadataPromptFixtureTable {
  id: string
  tenant_id: string
  runtime_key: PreparedMetadataRuntimeKey
  recipe_key: string
  object_type: string
  name: string
  input_snapshot: Record<string, any>
  expected_assertions: Record<string, any>
  created_by_user_id: string | null
  created_at: Date
  updated_at: Date
}

export interface PreparedMetadataPromptEvalRunTable {
  id: string
  tenant_id: string
  prompt_revision_id: string
  fixture_id: string
  runtime_key: PreparedMetadataRuntimeKey
  result_json: Record<string, any>
  assertion_results: any[]
  passed: boolean
  token_usage_input: number
  token_usage_output: number
  cost_microcents: number
  dry_run: boolean
  fixture_only: boolean
  live_enrichment: boolean
  eval_mode: 'dry_fixture' | 'real_fixture_llm'
  model_profile: Record<string, any>
  raw_model_output: Record<string, any>
  parsed_output: Record<string, any>
  created_by_user_id: string | null
  created_at: Date
}

export type ObjectPromptRuntimeKey =
  | 'prepared_metadata.light_gate'
  | 'prepared_metadata.agentic_enrichment'
export type ObjectPromptRunKind = 'fixture_suite' | 'canary' | 'backfill'
export type ObjectPromptRunStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'blocked'
  | 'cancelled'
export type ObjectPromptProcessingStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'skipped'
  | 'blocked'

export interface ObjectPromptRunTable {
  id: string
  tenant_id: string
  user_id: string | null
  runtime_key: ObjectPromptRuntimeKey
  prompt_revision_id: string | null
  run_kind: ObjectPromptRunKind
  status: ObjectPromptRunStatus
  approval_phrase: string | null
  dry_run_plan_hash: string | null
  object_type: string | null
  requested_lookback_months: number | null
  sample_limit: number
  selected_count: number
  already_processed_count: number
  blocked_count: number
  completed_count: number
  failed_count: number
  review_candidate_count: number
  token_usage: Record<string, any>
  cost_microcents: number
  settings_snapshot: Record<string, any>
  result_summary: Record<string, any>
  error: Record<string, any> | null
  started_at: Date | null
  completed_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface ObjectPromptProcessingLedgerTable {
  id: string
  tenant_id: string
  run_id: string | null
  user_id: string | null
  object_ref_id: string
  runtime_key: ObjectPromptRuntimeKey
  recipe_key: string
  source_hash: string
  prompt_hash: string
  prompt_revision_id: string | null
  status: ObjectPromptProcessingStatus
  skip_reason: string | null
  output_summary: Record<string, any>
  token_usage: Record<string, any>
  cost_microcents: number
  processed_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface AggregationCheckpointsTable {
  id: string
  tenant_id: string
  workspace_id: string
  worker_key: string
  last_processed_event_created_at: Date | null
  last_processed_event_id: string | null
  lease_owner: string | null
  lease_until: Date | null
  state: 'idle' | 'running' | 'error'
  attempt: number
  next_retry_at: Date | null
  last_error: Record<string, any> | null
  last_success_at: Date | null
  metadata: Record<string, any>
  created_at: Date
  updated_at: Date
}

export interface HeartbeatTickHealthTable {
  id: string
  worker_id: string
  tick_number: number
  started_at: Date
  finished_at: Date
  duration_ms: number
  status: 'success' | 'partial_failure' | 'failure'
  lanes: Record<string, any>
  config: Record<string, any>
  created_at: Date
}

export type RuntimeInstanceRole = 'core_api' | 'core_worker'

export type RuntimeInstanceStatus = 'starting' | 'running' | 'stopping' | 'stopped' | 'error'

export interface RuntimeInstanceHeartbeatTable {
  id: string
  instance_id: string
  runtime_role: RuntimeInstanceRole
  process_name: string
  hostname: string | null
  pid: number | null
  started_at: Date
  last_seen_at: Date
  status: RuntimeInstanceStatus
  heartbeat_enabled: boolean | null
  queues: string[]
  config: Record<string, any>
  last_error_class: string | null
  last_error_message_safe: string | null
  stopped_at: Date | null
  created_at: Date
  updated_at: Date
}

/**
 * PPW-102 train 13 (`database/migrations/V20260928180000__artifact_identity_instance_and_revision_v1.sql`).
 * Column-for-column mirrors of the DDL; CHECK vocabularies are the string unions. bigint columns
 * (`revision_number`, `fence`, `size_bytes`) arrive as decimal strings because node-pg ships no
 * int8 parser in this process — same convention as `artifact/types.ts` (S1) keeps honest.
 */
export interface ArtifactInstanceTable {
  id: string
  tenant_id: string
  public_id: string
  owner_user_id: string
  artifact_type: 'chart' | 'diagram' | 'document' | 'presentation' | 'page'
  title: string
  summary: string | null
  current_revision_id: string | null
  created_by_agent_id: string | null
  deleted_at: Date | null
  created_at: Date
  updated_at: ColumnType<Date, Date | undefined, Date>
}

/** `V20260928180000` — append-only for the runtime (SELECT + INSERT grants only). */
export interface ArtifactRevisionTable {
  id: string
  tenant_id: string
  artifact_id: string
  revision_number: ColumnType<string, string | number, string | number>
  source_schema_version: number
  source_kind: string
  source_manifest: unknown
  source_sha256: string
  profile_pin: string | null
  template_pin: string | null
  locale: string | null
  causative_session_id: string | null
  causative_run_id: string | null
  causative_step_id: string | null
  created_by_user_id: string | null
  created_by_agent_id: string | null
  created_at: Date
}

/**
 * `V20260928180140` — (format, role) output slot. `asset_version_id` is a documented WEAK
 * reference (no composite FK target in this train; header :15-22, :198-199).
 */
export interface ArtifactOutputTable {
  id: string
  tenant_id: string
  revision_id: string
  format: 'svg' | 'png' | 'pdf' | 'docx' | 'pptx'
  role: string
  state: 'pending' | 'ready' | 'failed' | 'retired'
  asset_version_id: string | null
  byte_sha256: string | null
  mime: string | null
  size_bytes: ColumnType<string | null, string | number | null, string | number | null>
  evidence_json: unknown
  created_at: Date
  updated_at: ColumnType<Date, Date | undefined, Date>
}

/** `V20260928180140` — dedup/provenance edges; rows carry NO grant semantics. */
export interface ArtifactRelationTable {
  id: string
  tenant_id: string
  from_kind: 'artifact_revision' | 'message_part' | 'task_result'
  from_id: string
  to_kind: 'artifact_revision' | 'message_part' | 'task_result'
  to_id: string
  causative_tool_call_id: string | null
  relation_type: string
  created_at: Date
}

/**
 * `V20260928180320` — durable render request. Two state machines on one row:
 * `state` (+ `fence` CAS, `attempt`/`next_attempt_at` watchdog) is the business claim;
 * `outbox_state` + the lease trio belongs to the completion notice only (header :83-88).
 */
export interface ArtifactRenderOperationTable {
  id: string
  tenant_id: string
  artifact_id: string
  revision_id: string
  requested_formats_json: unknown
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  fence: ColumnType<string, string | number, string | number>
  attempt: number
  max_attempts: number
  next_attempt_at: ColumnType<Date, Date | undefined, Date>
  lease_owner: string | null
  lease_generation: ColumnType<number, number | undefined, number>
  lease_until: Date | null
  outbox_state: 'pending' | 'delivering' | 'delivered' | 'delivery_blocked'
  blocked_reason: string | null
  last_error: Record<string, unknown> | null
  idempotency_key: string
  causative_session_id: string | null
  causative_run_id: string | null
  causative_step_id: string | null
  created_by_user_id: string | null
  created_by_agent_id: string | null
  created_at: Date
  started_at: Date | null
  completed_at: Date | null
  delivered_at: Date | null
  updated_at: ColumnType<Date, Date | undefined, Date>
}

export {
  closeDatabase,
  createDatabase,
  getDatabase,
  isDatabaseQueryLogSuppressed,
  suppressDatabaseQueryLog,
} from './database-runtime'

export interface ModelCapabilityObservationTable {
  id: Generated<string>
  tenant_id: string
  provider: string
  model: string
  capability: 'sees_images' | 'tools' | 'context_window' | 'thinking' | 'catalog'
  value_json: boolean | number | 'unknown' | Record<string, unknown>
  source: 'api' | 'docs' | 'probe' | null
  observed_at: Date | null
  evidence_ref: string
  created_at: Generated<Date>
}

/** Durable human mail intent; provider execution consumes this same ledger. */
export interface EmailActionCommandTable {
  imap_locator: Generated<{ folder: string; uid: number; uidvalidity: string } | null>
  id: string
  tenant_id: string
  user_id: string
  source_account_id: string
  message_id: string
  source_provider: 'google' | 'microsoft' | 'imap'
  source_object_id: string
  request_id: string
  action: 'set_read' | 'archive' | 'trash' | 'restore' | 'move' | 'set_flag' | 'label_add' | 'label_remove'
  desired_is_read: boolean | null
  params: Generated<Record<string, unknown>>
  status: Generated<'queued' | 'processing' | 'succeeded' | 'failed' | 'cancelled'>
  attempt_count: Generated<number>
  next_retry_at: Generated<Date>
  lease_owner: Generated<string | null>
  lease_until: Generated<Date | null>
  last_error_code: Generated<string | null>
  created_at: Generated<Date>
  updated_at: Generated<Date>
  completed_at: Generated<Date | null>
}
