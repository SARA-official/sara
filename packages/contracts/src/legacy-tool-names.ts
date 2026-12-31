/**
 * Compatibility for historical tool names in provider calls and persisted records.
 * Fresh tool surfaces use the registry name. Historical records retain their original names.
 */
const CANONICAL_BY_LEGACY_TOOL_NAME = {
  workspace_artifact_create: 'task_result_create',
  workspace_artifact_update: 'task_result_update',
  workspace_artifact_finalize: 'task_result_finalize',
  tool_broker_read: 'connected_system_read',
  tool_broker_expand: 'connected_result_read',
  tool_broker_explore: 'connected_system_operations_list',
  tool_broker_resolve_entity: 'connected_record_find',
  tool_broker_brief: 'source_summary_create',
  tool_broker_status: 'connected_search_status_read',
  tool_broker_cancel: 'connected_search_cancel',
  tool_broker_write_proposal_create: 'connected_change_propose',
  spawn_subprocess: 'helper_run_start',
  cancel_subprocess: 'helper_run_cancel',
  chore_create: 'employee_hidden_work_create',
  system_interaction_ask_human: 'person_question_ask',
  asset_place_link: 'document_place',
  workspace_evidence_research: 'evidence_research_start',
  workspace_evidence_research_status: 'evidence_research_status_read',
  case_research: 'evidence_dossier_create',
  system_comment_create: 'task_comment_create',
  system_interaction_wait: 'task_wait',
  prepared_object_lookup_one: 'known_item_lookup_one',
  prepared_object_lookup_many: 'known_item_lookup_many',
  prepared_context_bundle: 'known_item_bundle_read',
  object_context_pack_get: 'item_facts_read',
  document_context_pack_get: 'document_facts_read',
  relationship_context_pack_get: 'item_relationships_read',
  memory_firewall_review_queue_get: 'pending_proposals_read',
  memory_candidate_propose: 'knowledge_entry_propose',
  relation_candidate_propose: 'relationship_propose',
  object_identity_resolve: 'item_find_by_name',
  context_read: 'item_open_questions_read',
  asset_document_search: 'document_find',
  asset_lookup_one: 'document_lookup_one',
  asset_text_lookup_one: 'document_text_read',
  asset_text_search_many: 'document_text_search',
  asset_text_extraction_request: 'document_text_extract',
  workspace_evidence_report_create: 'evidence_report_create',
  email_intelligence_lookup: 'email_classification_read',
  calendar_calendar_lookup_many: 'calendar_account_list',
  agent_todo_lookup_one: 'employee_work_item_lookup_one',
  proposal_lookup_one: 'ai_proposal_lookup_one',
} as const

type LegacyToolName = keyof typeof CANONICAL_BY_LEGACY_TOOL_NAME
type RenamedCanonicalToolName = (typeof CANONICAL_BY_LEGACY_TOOL_NAME)[LegacyToolName]

export const LEGACY_TOOL_NAMES_BY_CANONICAL: Readonly<Record<string, string>> = {
  task_result_create: 'workspace_artifact_create',
  task_result_update: 'workspace_artifact_update',
  task_result_finalize: 'workspace_artifact_finalize',
  connected_system_read: 'tool_broker_read',
  connected_result_read: 'tool_broker_expand',
  connected_system_operations_list: 'tool_broker_explore',
  connected_record_find: 'tool_broker_resolve_entity',
  source_summary_create: 'tool_broker_brief',
  connected_search_status_read: 'tool_broker_status',
  connected_search_cancel: 'tool_broker_cancel',
  connected_change_propose: 'tool_broker_write_proposal_create',
  helper_run_start: 'spawn_subprocess',
  helper_run_cancel: 'cancel_subprocess',
  employee_hidden_work_create: 'chore_create',
  person_question_ask: 'system_interaction_ask_human',
  document_place: 'asset_place_link',
  evidence_research_start: 'workspace_evidence_research',
  evidence_research_status_read: 'workspace_evidence_research_status',
  evidence_dossier_create: 'case_research',
  task_comment_create: 'system_comment_create',
  task_wait: 'system_interaction_wait',
  known_item_lookup_one: 'prepared_object_lookup_one',
  known_item_lookup_many: 'prepared_object_lookup_many',
  known_item_bundle_read: 'prepared_context_bundle',
  item_facts_read: 'object_context_pack_get',
  document_facts_read: 'document_context_pack_get',
  item_relationships_read: 'relationship_context_pack_get',
  pending_proposals_read: 'memory_firewall_review_queue_get',
  knowledge_entry_propose: 'memory_candidate_propose',
  relationship_propose: 'relation_candidate_propose',
  item_find_by_name: 'object_identity_resolve',
  item_open_questions_read: 'context_read',
  document_find: 'asset_document_search',
  document_lookup_one: 'asset_lookup_one',
  document_text_read: 'asset_text_lookup_one',
  document_text_search: 'asset_text_search_many',
  document_text_extract: 'asset_text_extraction_request',
  evidence_report_create: 'workspace_evidence_report_create',
  email_classification_read: 'email_intelligence_lookup',
  calendar_account_list: 'calendar_calendar_lookup_many',
  employee_work_item_lookup_one: 'agent_todo_lookup_one',
  ai_proposal_lookup_one: 'proposal_lookup_one',
}

export function normalizeLegacyToolName<T extends string>(name: T): T | RenamedCanonicalToolName {
  if (!Object.prototype.hasOwnProperty.call(CANONICAL_BY_LEGACY_TOOL_NAME, name)) return name
  return CANONICAL_BY_LEGACY_TOOL_NAME[name as string as LegacyToolName]
}

/** Names to match in persisted records, whose historical identifiers are kept verbatim. */
export function withLegacyToolNames(names: readonly string[]): string[] {
  return names.flatMap(name => Object.prototype.hasOwnProperty.call(LEGACY_TOOL_NAMES_BY_CANONICAL, name)
    ? [name, LEGACY_TOOL_NAMES_BY_CANONICAL[name]] : [name])
}
