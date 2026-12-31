export const CHAT_TOOL_DISPLAY_KEY_BY_NAME = {
  calculate: 'chat.tools.calculate',
  user_info_send: 'notifications.saraInfo.toolName',
  get_my_capabilities: 'chat.tools.getMyCapabilities',
  chat_message_create: 'chat.tools.chatMessageCreate',
  email_draft_create: 'chat.tools.emailDraftCreate',
  chat_reply_delivered: 'chat.tools.chatReplyDelivered',
  chat_compact_note: 'chat.tools.chatCompactNote',
  chat_context_sources: 'chat.tools.chatContextSources',
  chat_context_history: 'chat.tools.chatContextHistory',
  chat_context_memory: 'chat.tools.chatContextMemory',
  chat_context_knowledge: 'chat.tools.chatContextKnowledge',
  chat_model_waiting: 'chat.tools.chatModelWaiting',
  chat_direct_reply: 'chat.tools.chatDirectReply',
  chat_context_fallback: 'chat.tools.chatContextFallback',
  chat_routing_fallback: 'chat.tools.chatRoutingFallback',
  task_create: 'chat.tools.taskCreate',
  initiative_create: 'chat.tools.initiativeCreate',
  board_create: 'chat.tools.boardCreate',
  document_place: 'chat.tools.assetPlaceLink',
  board_field_create: 'chat.tools.boardFieldCreate',
  board_field_update: 'chat.tools.boardFieldUpdate',
  board_field_archive: 'chat.tools.boardFieldArchive',
  board_field_options_replace: 'chat.tools.boardFieldOptionsReplace',
  company_create: 'chat.tools.companyCreate',
  company_update: 'chat.tools.companyUpdate',
  company_restore: 'chat.tools.companyRestore',
  company_acceptance_list: 'chat.tools.companyAcceptanceList',
  company_acceptance_decide: 'chat.tools.companyAcceptanceDecide',
  company_acceptance_revoke_decision: 'chat.tools.companyAcceptanceRevokeDecision',
  company_acceptance_add_evidence: 'chat.tools.companyAcceptanceAddEvidence',
  company_acceptance_revoke_evidence: 'chat.tools.companyAcceptanceRevokeEvidence',
  task_update: 'chat.tools.taskUpdate',
  task_delete: 'chat.tools.taskDelete',
  note_create: 'chat.tools.noteCreate',
  note_append: 'chat.tools.noteAppend',
  employee_hidden_work_create: 'chat.tools.choreCreate',
  connected_system_read: 'chat.tools.toolBrokerRead',
  workspace_read: 'chat.tools.workspaceRead',
  crm_contact_enrich_from_mail: 'chat.tools.crmContactEnrichFromMail',
  knowledge_retract: 'chat.tools.knowledgeRetract',
  knowledge_remember: 'chat.tools.knowledgeRemember',
  knowledge_correct: 'chat.tools.knowledgeCorrect',
  connected_result_read: 'chat.tools.toolBrokerExpand',
  connected_system_operations_list: 'chat.tools.toolBrokerExplore',
  connected_record_find: 'chat.tools.toolBrokerResolveEntity',
  source_summary_create: 'chat.tools.toolBrokerBrief',
  connected_search_status_read: 'chat.tools.toolBrokerStatus',
  connected_search_cancel: 'chat.tools.toolBrokerCancel',
  connected_change_propose: 'chat.tools.toolBrokerWriteProposalCreate',
  chat_session_review: 'chat.tools.chatSessionReview',
  chat_session_recovery: 'chat.tools.chatSessionRecovery',
  chat_runtime_heartbeat: 'chat.tools.chatRuntimeHeartbeat',
  chat_upload_preparation: 'chat.tools.chatUploadPreparation',
  chat_user_cancelled: 'chat.tools.chatUserCancelled',
  chat_model_failover: 'chat.tools.chatModelFailover',
  chat_turn_admission: 'chat.tools.chatTurnAdmission',
  chat_runtime_worker: 'chat.tools.chatRuntimeWorker',
  chat_background_handoff: 'chat.tools.chatBackgroundHandoff',
  workplanner_runtime: 'chat.tools.workplannerRuntime',
  tool_broker_runtime: 'chat.tools.toolBrokerRuntime',
  opportunity_research: 'chat.tools.opportunityResearch',
  evidence_dossier_create: 'chat.tools.caseResearch',
  helper_run_start: 'chat.tools.spawnSubprocess',
  crm_contact_search: 'chat.tools.crmContactSearch',
  crm_contact_search_text: 'chat.tools.crmContactSearchText',
  crm_contact_lookup_one: 'chat.tools.crmContactLookupOne',
  crm_contact_read: 'chat.tools.crmContactRead',
  crm_contact_lookup_many: 'chat.tools.crmContactLookupMany',
  crm_contact_create: 'chat.tools.crmContactCreate',
  crm_contact_update: 'chat.tools.crmContactUpdate',
  crm_contact_trash: 'chat.tools.crmContactTrash',
  crm_contact_merge: 'chat.tools.crmContactMerge',
  email_thread_search: 'chat.tools.emailThreadSearch',
  email_thread_search_text: 'chat.tools.emailThreadSearchText',
  email_thread_lookup_many: 'chat.tools.emailThreadLookupMany',
  email_thread_lookup_one: 'chat.tools.emailThreadLookupOne',
  email_thread_read: 'chat.tools.emailThreadRead',
  email_message_search: 'chat.tools.emailMessageSearch',
  email_message_search_text: 'chat.tools.emailMessageSearchText',
  email_message_lookup_many: 'chat.tools.emailMessageLookupMany',
  email_message_lookup_one: 'chat.tools.emailMessageLookupOne',
  email_message_read: 'chat.tools.emailMessageRead',
  evidence_research_start: 'chat.tools.workspaceEvidenceResearch',
  evidence_research_status_read: 'chat.tools.workspaceEvidenceResearchStatus',
  evidence_report_create: 'chat.tools.workspaceEvidenceReportCreate',
  document_find: 'chat.tools.assetDocumentSearch',
  document_lookup_one: 'chat.tools.assetLookupOne',
  document_text_read: 'chat.tools.assetTextLookupOne',
  document_text_search: 'chat.tools.assetTextSearchMany',
  document_text_extract: 'chat.tools.assetTextExtractionRequest',
  calendar_event_lookup_many: 'chat.tools.calendarEventLookupMany',
  calendar_event_lookup_one: 'chat.tools.calendarEventLookupOne',
  calendar_account_list: 'chat.tools.calendarCalendarLookupMany',
  calendar_event_create: 'chat.tools.calendarEventCreate',
  calendar_event_update: 'chat.tools.calendarEventUpdate',
  calendar_event_cancel: 'chat.tools.calendarEventCancel',
  web_search: 'chat.tools.webSearch',
  web_page_read: 'chat.tools.webPageRead',
  web_browse: 'chat.tools.webBrowse',
  task_subtask_create: 'chat.tools.taskSubtaskCreate',
  task_subtask_update: 'chat.tools.taskSubtaskUpdate',
  task_subtask_complete: 'chat.tools.taskSubtaskComplete',
  task_status_move: 'chat.tools.taskStatusMove',
  task_comment_create: 'chat.tools.systemCommentCreate',
  task_result_create: 'chat.tools.taskResultCreate',
  task_result_update: 'chat.tools.taskResultUpdate',
  task_result_finalize: 'chat.tools.taskResultFinalize',
  artifact_create: 'chat.tools.artifactCreate',
  audio_presentation_create: 'chat.tools.audioPresentationCreate',
  presentation_create: 'chat.tools.presentationCreate',
  presentation_revise: 'chat.tools.presentationRevise',
  uconnector_connection_action: 'chat.tools.uconnectorConnectionAction',
  my_topics: 'chat.tools.myThoughts',
} as const

export type ChatToolDisplayName = keyof typeof CHAT_TOOL_DISPLAY_KEY_BY_NAME
export type ChatToolDisplayKey = (typeof CHAT_TOOL_DISPLAY_KEY_BY_NAME)[ChatToolDisplayName]

export const DISPLAY_KEYS = [
  'status.notStarted',
  'status.backlog',
  'status.todo',
  'status.pending',
  'status.queued',
  'status.running',
  'status.inProgress',
  'status.review',
  'status.needsInput',
  'status.paused',
  'status.blocked',
  'status.done',
  'status.completed',
  'status.completedWithWarnings',
  'status.failed',
  'status.cancelled',
  'status.archived',
  'employees.discovery.stage.preparingAnalysis',
  'employees.discovery.stage.checkingConnectedMailboxAccounts',
  'employees.discovery.stage.loadingImportedMessages',
  'employees.discovery.stage.groupingEmails',
  'employees.discovery.stage.scoringConversations',
  'employees.discovery.stage.reviewingBorderlineConversations',
  'employees.discovery.stage.savingConversationBundles',
  'employees.discovery.stage.findingCommunicationCommunities',
  'employees.discovery.stage.refiningHatNamesAndOwnership',
  'employees.discovery.stage.savingHatSuggestions',
  'employees.discovery.stage.other',
  'employees.discovery.substage.loadingRunContext',
  'employees.discovery.substage.reviewingBorderlineConversations',
  'employees.discovery.substage.checkingToolAndSystemNoise',
  'employees.discovery.substage.keepingRealWorkConversations',
  'employees.discovery.substage.refiningSuggestedHatNames',
  'employees.discovery.substage.checkingOrganizationalOwnership',
  'employees.discovery.substage.improvingAmbiguousCandidates',
  'employees.discovery.substage.other',
  'chat.research.progress.detail',
  'chat.research.progress.coverage',
  'chat.research.progress.workPlannerStatus',
  'chat.research.progress.resultReady',
  ...Object.values(CHAT_TOOL_DISPLAY_KEY_BY_NAME),
  // The task read model addresses these seven from the backend: `progress.label_key` and the six
  // `label_keys` a task can carry. They are listed here for the same reason every other key is —
  // a key the backend sends is a key the product has committed to translating, and this array is
  // where that commitment is checked rather than assumed.
  'tasks.progress.completed',
  'tasks.labels.overdue',
  'tasks.labels.dueSoon',
  'tasks.labels.urgent',
  'tasks.labels.paused',
  'tasks.labels.stopped',
  'tasks.labels.completed',
  'operations.import.status.importing',
  'operations.import.status.needsContinuation',
  'operations.import.status.stuck',
  'operations.import.status.needsSupport',
  'operations.import.status.processing',
  'operations.import.status.delayed',
  'operations.import.status.complete',
  'knowledge.object.field.title',
  'knowledge.object.field.filename',
  'knowledge.object.field.mimeType',
  'knowledge.object.field.sizeBytes',
  'knowledge.object.field.textExists',
  'knowledge.object.field.textQuality',
  'knowledge.object.field.hasNativeText',
  'knowledge.object.field.hasOcrText',
  'knowledge.object.field.hasNoisyHiddenText',
  'knowledge.object.field.documentType',
  'knowledge.object.field.invoiceNumber',
  'knowledge.object.field.invoiceIssueDate',
  'knowledge.object.field.invoiceDueDate',
  'knowledge.object.field.refundAmount',
  'knowledge.object.field.amountDue',
  'knowledge.object.field.refundCurrency',
  'knowledge.object.field.invoiceCurrency',
  'knowledge.object.field.refundRequested',
  'knowledge.object.field.submissionNumber',
  'knowledge.object.field.iban',
  'knowledge.object.field.bic',
  'knowledge.object.field.signaturePresent',
  'knowledge.object.field.signer',
  'knowledge.object.field.customerEmail',
  'knowledge.object.field.pageCount',
  'knowledge.object.field.custom',
  'knowledge.object.source.assetRow',
  'knowledge.object.source.assetVersion',
  'knowledge.object.source.assetText',
  'knowledge.object.source.latestExtractionAttempt',
  'knowledge.object.source.custom',
] as const

export type DisplayKey = (typeof DISPLAY_KEYS)[number]

export type NoDisplayParams = Record<string, never>

export type DisplayKeyParamMap = {
  [Key in DisplayKey]: Key extends 'employees.discovery.stage.other'
    ? { stage: string }
    : Key extends 'employees.discovery.substage.other'
      ? { substage: string }
      : Key extends 'chat.research.progress.detail'
        ? { progressKey: string }
        : Key extends 'chat.research.progress.coverage'
          ? {
              coverageStatus: string
              completed: number
              total: number
              candidates: number
              findings: number
              documents: number
              blocked: number
            }
          : Key extends 'chat.research.progress.workPlannerStatus'
            ? { status: string }
            : Key extends 'tasks.progress.completed'
              ? { completed: number; total: number; percent: number }
              : Key extends 'knowledge.object.field.custom'
                ? { label: string }
                : Key extends 'knowledge.object.source.custom'
                  ? { label: string }
                  : NoDisplayParams
}

export type DisplayDescriptor<Key extends DisplayKey = DisplayKey> = {
  key: Key
  params: DisplayKeyParamMap[Key]
}


/** Native workspace provenance is identity, never a colleague-facing activity label. */
export function isInternalChatSourceProvider(provider: string): boolean {
  return provider.trim().toLowerCase() === 'sara'
}


/** Public source names only. Unregistered/internal provider identifiers stay in debug metadata. */
export function chatSourceProviderDisplayName(provider: string): string | null {
  const names: Readonly<Record<string, string>> = { moco: 'MOCO', sevdesk: 'sevDesk', dolibarr: 'Dolibarr' }
  return names[provider.trim().toLowerCase()] ?? null
}
