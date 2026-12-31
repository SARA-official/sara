import { metadataMap } from '../ai-employees/canonical/tools/metadata'
import {
  CHAT_TOOL_DISPLAY_KEY_BY_NAME,
  DISPLAY_KEYS,
  isInternalChatSourceProvider,
  chatSourceProviderDisplayName,
  normalizeLegacyToolName,
  type ChatToolDisplayKey,
  type ChatToolDisplayName,
  type DisplayKey,
} from '@sara/contracts'

export interface ChatToolActivityDisplay {
  label: string
  detail: string | null
  progressKey: string | null
  displayKey: ChatToolDisplayKey | null
}

export interface ChatToolSourceProvenance {
  provider: string
  capability_id: string | null
  capability_version: string | null
  connection_id: string | null
  phase: 'requested' | 'confirmed'
}

const CHAT_TOOL_SOURCE_PARAM_KEYS = {
  provider: 'source_provider',
  capability_id: 'source_capability_id',
  capability_version: 'source_capability_version',
  connection_id: 'source_connection_id',
  phase: 'source_phase',
} as const

export const CHAT_RUNTIME_SYNTHETIC_TOOL_NAMES = [
  'chat_session_review',
  'chat_session_recovery',
  'chat_runtime_heartbeat',
  'chat_upload_preparation',
  'chat_user_cancelled',
  'chat_model_failover',
  'chat_turn_admission',
  'chat_runtime_worker',
  'chat_background_handoff',
  'workplanner_runtime',
  'tool_broker_runtime',
] as const

export function normalizeChatToolName(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? normalizeLegacyToolName(value.trim()) : null
}

export function chatToolDisplayKey(toolName: string): ChatToolDisplayKey | null {
  toolName = normalizeLegacyToolName(toolName)
  if (toolName === 'crm_contact_photo_candidates') return CHAT_TOOL_DISPLAY_KEY_BY_NAME.crm_contact_search
  if (toolName === 'crm_contact_photo_set') return CHAT_TOOL_DISPLAY_KEY_BY_NAME.crm_contact_update
  return Object.prototype.hasOwnProperty.call(CHAT_TOOL_DISPLAY_KEY_BY_NAME, toolName)
    ? CHAT_TOOL_DISPLAY_KEY_BY_NAME[toolName as ChatToolDisplayName]
    : null
}

export function chatToolProgressKey(
  toolName: string,
  explicitProgressKey?: string | null
): DisplayKey | null {
  const explicit = explicitProgressKey?.trim()
  if (
    explicit?.startsWith('chat.research.progress.') &&
    DISPLAY_KEYS.includes(explicit as DisplayKey)
  ) {
    return explicit as DisplayKey
  }
  return chatToolDisplayKey(toolName)
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function parseJsonRecord(value: unknown): Record<string, unknown> {
  let current = value
  for (let depth = 0; depth < 3; depth += 1) {
    if (typeof current === 'string') {
      try { current = JSON.parse(current) } catch { return {} }
      continue
    }
    const record = asRecord(current)
    if ('tool_result' in record) {
      current = record.tool_result
      continue
    }
    return record
  }
  return asRecord(current)
}

function normalizedTrustedSource(value: unknown): ChatToolSourceProvenance | null {
  const source = asRecord(value)
  const provider = readString(source, 'provider')
  const phase = source.phase
  if (!provider || (phase !== 'requested' && phase !== 'confirmed')) return null
  return {
    provider,
    capability_id: readString(source, 'capability_id'),
    capability_version: readString(source, 'capability_version'),
    connection_id: readString(source, 'connection_id'),
    phase,
  }
}

/** Persist trusted runtime provenance in the existing scalar event params contract. */
export function chatToolSourceParams(
  source: ChatToolSourceProvenance | null | undefined
): Record<string, string | null> {
  const trusted = normalizedTrustedSource(source)
  if (!trusted) return {}
  return {
    [CHAT_TOOL_SOURCE_PARAM_KEYS.provider]: trusted.provider,
    [CHAT_TOOL_SOURCE_PARAM_KEYS.capability_id]: trusted.capability_id,
    [CHAT_TOOL_SOURCE_PARAM_KEYS.capability_version]: trusted.capability_version,
    [CHAT_TOOL_SOURCE_PARAM_KEYS.connection_id]: trusted.connection_id,
    [CHAT_TOOL_SOURCE_PARAM_KEYS.phase]: trusted.phase,
  }
}

export function chatToolSourceFromParams(value: unknown): ChatToolSourceProvenance | null {
  const params = asRecord(value)
  return normalizedTrustedSource({
    provider: params[CHAT_TOOL_SOURCE_PARAM_KEYS.provider],
    capability_id: params[CHAT_TOOL_SOURCE_PARAM_KEYS.capability_id],
    capability_version: params[CHAT_TOOL_SOURCE_PARAM_KEYS.capability_version],
    connection_id: params[CHAT_TOOL_SOURCE_PARAM_KEYS.connection_id],
    phase: params[CHAT_TOOL_SOURCE_PARAM_KEYS.phase],
  })
}

/** Resolve selectors against the admitted run pin, never a model-authored provider name. */
export function chatToolRequestedSource(
  toolName: string,
  payload: unknown,
  capabilityRefs: readonly {
    id: string
    version: string
    provider: string | null
    connection_id: string | null
  }[]
): ChatToolSourceProvenance | null {
  toolName = normalizeLegacyToolName(toolName)
  if (!['connected_system_read', 'connected_result_read', 'workspace_read'].includes(toolName)) return null
  const outer = asRecord(payload)
  const selectors = toolName === 'workspace_read' ? asRecord(outer.workspace) : outer
  const id = readString(selectors, 'capability_id')
  const version = readString(selectors, 'capability_version')
  const connection = readString(selectors, 'connection_id')
  if (!id) return null
  const matches = capabilityRefs.filter((ref) => ref.id === id &&
    (!version || ref.version === version) && (!connection || ref.connection_id === connection))
  const ref = matches.length === 1 ? matches[0] : null
  return ref?.provider ? {
    provider: ref.provider,
    capability_id: ref.id,
    capability_version: ref.version,
    connection_id: ref.connection_id,
    phase: 'requested',
  } : null
}

/**
 * Read the provider that actually produced a stored Broker result. Model-authored input is never
 * consulted. A typed Broker error may confirm its provider while retaining selector fields only
 * from a separately trusted requested source.
 */
export function chatToolSourceFromResult(
  storedResult: unknown,
  trustedRequested?: ChatToolSourceProvenance | null
): ChatToolSourceProvenance | null {
  const result = parseJsonRecord(storedResult)
  const capability = asRecord(result.capability)
  const normalized = asRecord(result.result)
  const provenance = asRecord(normalized.provenance)
  const provider = readString(provenance, 'provider')
  if (provider) {
    const suggestedSources = Array.isArray(result.suggested_sources) ? result.suggested_sources : []
    const connectionSource = suggestedSources
      .map(asRecord)
      .find((source) => source.kind === 'uconnector_connection')
    return {
      provider,
      capability_id: readString(capability, 'id'),
      capability_version: readString(capability, 'version'),
      connection_id:
        readString(provenance, 'connection_ref') ?? readString(connectionSource ?? {}, 'entity_id'),
      phase: 'confirmed',
    }
  }

  const detected = asRecord(result.detected)
  const brokerError = asRecord(detected.tool_broker_error)
  const errorProvider = readString(brokerError, 'provider')
  const typedError = readString(result, 'error_code')
  if (!typedError || !errorProvider) return null
  const requested = normalizedTrustedSource(trustedRequested)
  return {
    provider: errorProvider,
    capability_id: requested?.capability_id ?? null,
    capability_version: requested?.capability_version ?? null,
    connection_id: requested?.connection_id ?? null,
    phase: 'confirmed',
  }
}

/** A durable dispatch is not proof that a mutation passed its executor's authorization. */
export function canAnnounceChatToolAtDispatch(toolName: string): boolean {
  const metadata = metadataMap[normalizeLegacyToolName(toolName) as keyof typeof metadataMap]
  return metadata?.side_effects === false
}

type ChatToolActivityPhase = 'started' | 'completed' | 'errored'

/** Declared tool activity, separate from diagnostics; retain this export for existing read callers. */
export function workspaceReadActivityParams(
  toolName: string, payload: unknown, phase: ChatToolActivityPhase = 'started'
): Record<string, string> {
  toolName = normalizeLegacyToolName(toolName)
  if (toolName === 'chat_message_create') return {}
  const outer = asRecord(payload)
  const mayShowActivity = phase !== 'errored' && (phase === 'completed' || canAnnounceChatToolAtDispatch(toolName))
  if (!['workspace_read', 'connected_system_read', 'connected_result_read'].includes(toolName)) {
    const statusMessage = readString(outer, 'status_message')
    return statusMessage ? { status_message: mayShowActivity ? statusMessage : '' } : {}
  }
  const nested = asRecord(outer.workspace)
  const read = Object.keys(nested).length ? nested : outer
  const declaredDomain = readString(read, 'domain')
  const domains = ['email', 'document', 'calendar', 'contact', 'task', 'note', 'initiative',
    'company', 'chat', 'knowledge', 'product_help', 'activity', 'board', 'lagebild', 'web',
    'current_state', 'my_background_work', 'routine', 'connector']
  const capability = readString(read, 'capability_id') ?? ''
  const domain = declaredDomain && domains.includes(declaredDomain) ? declaredDomain
    : capability === 'sara.asset.text.read' || capability === 'sara.document.retrieval' ? 'document'
    : capability === 'sara.web.research' ? 'web' : 'connector'
  const mode = readString(read, 'read_mode') ?? readString(read, 'mode') ?? ''
  const ref = readString(read, 'record_ref') ?? readString(read, 'record_reference') ?? readString(read, 'asset_id')
  const detail = ['detail', 'object', 'transcript', 'object_behavior', 'task_support'].includes(mode) || Boolean(ref)
  const statusMessage = readString(read, 'status_message')
  const participants = Array.isArray(read.participants) ? read.participants.map((participant) => {
    const value = asRecord(participant)
    return readString(value, 'name') ?? readString(value, 'email')
  }).filter(Boolean).join(', ') : null
  return {
    workspace_read_key: `chat.workspaceRead.${domain}.${detail ? 'detail' : 'list'}`,
    read_domain: domain,
    read_mode: mode,
    ...(ref ? { record_ref: ref } : {}),
    ...(participants ? { participants } : {}),
    ...(statusMessage ? { status_message: mayShowActivity ? statusMessage : '' } : {}),
  }
}

function firstString(record: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = readString(record, key)
    if (value) return value
  }
  return null
}

function truncate(value: string, maxLength = 80): string {
  const trimmed = value.trim().replace(/\s+/g, ' ')
  if (trimmed.length <= maxLength) return trimmed
  return `${trimmed.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`
}

function humanize(value: string | null, fallback: string): string {
  if (!value) return fallback
  const withoutNamespace = value.split('/').pop() || value
  const spaced = withoutNamespace
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
  if (!spaced) return fallback
  return spaced
    .split(' ')
    .map((part) => (part ? `${part[0]?.toUpperCase() ?? ''}${part.slice(1)}` : part))
    .join(' ')
}

function normalizeToken(value: string | null): string {
  return (value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

function extractReferenceId(payload: Record<string, unknown>): string | null {
  const explicit = readString(payload, 'target_external_id')
  if (explicit) return explicit
  const search = readString(payload, 'search')
  if (!search) return null
  const match = search.match(/#\s*([A-Za-z0-9._:-]+)/)
  return match?.[1] ?? null
}

function pathParamIdentifier(payload: Record<string, unknown>): string | null {
  const pathParams = asRecord(payload.path_params)
  const preferredKeys = [
    'deal_id',
    'person_id',
    'organization_id',
    'org_id',
    'lead_id',
    'note_id',
    'id',
  ]
  for (const key of preferredKeys) {
    const value = pathParams[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return null
}

function resourceText(payload: Record<string, unknown>): string {
  return [
    readString(payload, 'resource_key'),
    readString(payload, 'resource_keyword'),
    readString(payload, 'parent_resource_key'),
    readString(payload, 'parent_resource_keyword'),
    readString(payload, 'child_resource_key'),
    readString(payload, 'child_resource_keyword'),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
}

function operationText(payload: Record<string, unknown>): string {
  return [
    readString(payload, 'operation_id'),
    readString(payload, 'operation_path'),
    readString(payload, 'operation_keyword'),
    readString(payload, 'parent_operation_id'),
    readString(payload, 'parent_operation_path'),
    readString(payload, 'parent_operation_keyword'),
    readString(payload, 'child_operation_id'),
    readString(payload, 'child_operation_path'),
    readString(payload, 'child_operation_keyword'),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
}

function classifyResource(payload: Record<string, unknown>): {
  key: string
  singular: string
  plural: string
} {
  const text = resourceText(payload)
  if (/comment|remark/.test(text))
    return { key: 'comments', singular: 'comment', plural: 'comments' }
  if (/note/.test(text)) return { key: 'notes', singular: 'note', plural: 'notes' }
  if (/deal|opportunit/.test(text)) return { key: 'deals', singular: 'deal', plural: 'deals' }
  if (/lead/.test(text)) return { key: 'leads', singular: 'lead', plural: 'leads' }
  if (/person|people|contact/.test(text))
    return { key: 'people', singular: 'person', plural: 'people' }
  if (/organi[sz]ation|company|account/.test(text)) {
    return { key: 'organizations', singular: 'organization', plural: 'organizations' }
  }
  if (/activit|task/.test(text))
    return { key: 'activities', singular: 'activity', plural: 'activities' }
  if (/file|attachment|document/.test(text)) {
    return { key: 'files', singular: 'file', plural: 'files' }
  }
  if (/mail|email|message/.test(text)) return { key: 'emails', singular: 'email', plural: 'emails' }

  const explicit = firstString(payload, ['resource_keyword', 'resource_key'])
  const label = humanize(explicit, 'record').toLowerCase()
  return {
    key: normalizeToken(explicit) || 'records',
    singular: label,
    plural: label.endsWith('s') ? label : `${label}s`,
  }
}

function classifyOperation(payload: Record<string, unknown>): string {
  const operation = operationText(payload)
  if (/timeline|flow|update|histor/.test(operation)) return 'timeline'
  if (/changelog|change/.test(operation)) return 'changes'
  if (/mail|email|message/.test(operation)) return 'emails'
  if (/file|attachment|document/.test(operation)) return 'files'
  if (/participant|follower|member/.test(operation)) return 'participants'
  if (/comment|remark/.test(operation)) return 'comments'
  if (/note/.test(operation)) return 'notes'
  if (/search|find|filter|list/.test(operation)) return 'search'
  if (/lookup|get|read|detail/.test(operation)) return 'read'
  return (
    normalizeToken(firstString(payload, ['operation_keyword', 'operation_id', 'operation_path'])) ||
    'read'
  )
}

function detailParts(payload: Record<string, unknown>, extra: string[] = []): string | null {
  const parts: string[] = []
  const connection = firstString(payload, ['connection_keyword', 'connection_id'])
  if (connection) parts.push(humanize(connection, connection))

  const resource = firstString(payload, ['resource_keyword', 'resource_key'])
  if (resource) parts.push(humanize(resource, resource))

  const identifier = readString(payload, 'target_external_id') || pathParamIdentifier(payload)
  if (identifier) parts.push(identifier.startsWith('#') ? identifier : `#${identifier}`)

  const operation = firstString(payload, ['operation_keyword', 'operation_id', 'operation_path'])
  if (operation) parts.push(humanize(operation, operation))

  const search = readString(payload, 'search')
  if (search) parts.push(`search "${truncate(search, 60)}"`)

  parts.push(...extra)

  const unique = parts.filter((part, index) => part && parts.indexOf(part) === index)
  return unique.length > 0 ? unique.join(' · ') : null
}

function genericLabel(toolName: string): string {
  switch (toolName) {
    case 'workspace_read':
    case 'connected_system_read':
      return 'Reading workspace data'
    case 'presentation_revise':
      return 'Revising presentation'
    case 'crm_contact_enrich_from_mail':
      return 'Adding mail details to contact'
    case 'knowledge_retract':
      return 'Retracting saved information'
    case 'knowledge_remember':
      return 'Saving information'
    case 'knowledge_correct':
      return 'Correcting saved information'
    case 'chat_session_review':
      return 'Reviewing request'
    case 'chat_session_recovery':
      return 'Recovering reply'
    case 'crm_contact_search':
    case 'crm_contact_search_text':
      return 'Finding contact'
    case 'crm_contact_lookup_one':
    case 'crm_contact_read':
      return 'Reading contact'
    case 'crm_contact_lookup_many':
      return 'Finding contacts'
    case 'crm_contact_create':
      return 'Creating contact'
    case 'crm_contact_update':
      return 'Updating contact'
    case 'crm_contact_photo_candidates':
      return 'Finding contact photos'
    case 'crm_contact_photo_set':
      return 'Setting contact profile photo'
    case 'crm_contact_trash':
      return 'Moving contact to Trash'
    case 'crm_contact_merge':
      return 'Merging contacts'
    case 'email_thread_search':
    case 'email_thread_search_text':
      return 'Searching emails'
    case 'email_thread_lookup_many':
      return 'Finding email threads'
    case 'email_thread_lookup_one':
    case 'email_thread_read':
      return 'Reading email thread'
    case 'email_message_search':
    case 'email_message_search_text':
      return 'Searching email messages'
    case 'email_message_lookup_many':
      return 'Finding email messages'
    case 'email_message_lookup_one':
    case 'email_message_read':
      return 'Reading email message'
    case 'email_draft_create':
      return 'Creating email draft'
    case 'evidence_research_start':
      return 'Researching evidence'
    case 'evidence_research_status_read':
      return 'Checking research status'
    case 'evidence_report_create':
      return 'Creating evidence report'
    case 'document_find':
      return 'Searching documents'
    case 'document_lookup_one':
      return 'Reading file details'
    case 'document_text_read':
      return 'Reading uploaded file'
    case 'document_text_search':
      return 'Searching uploaded files'
    case 'document_text_extract':
      return 'Preparing uploaded file'
    case 'calendar_event_lookup_many':
      return 'Reading calendar events'
    case 'calendar_event_lookup_one':
      return 'Reading calendar event details'
    case 'calendar_account_list':
      return 'Reading calendar sources'
    case 'calendar_event_create':
      return 'Creating calendar event'
    case 'calendar_event_update':
      return 'Updating calendar event'
    case 'calendar_event_cancel':
      return 'Cancelling calendar event'
    case 'web_search':
      return 'Searching the web'
    case 'web_page_read':
      return 'Reading web page'
    case 'web_browse':
      return 'Browsing web page'
    case 'task_create':
      return 'Creating task'
    case 'initiative_create':
      return 'Creating initiative'
    case 'board_create':
      return 'Creating board'
    case 'document_place':
      return 'Placing file'
    case 'board_field_create':
      return 'Creating board field'
    case 'board_field_update':
      return 'Updating board field'
    case 'board_field_archive':
      return 'Archiving board field'
    case 'board_field_options_replace':
      return 'Updating board field options'
    case 'task_update':
      return 'Updating task'
    case 'task_delete':
      return 'Deleting task'
    case 'project_work_read':
      return 'Reading project work'
    case 'project_work_change':
      return 'Updating project work'
    case 'note_create':
      return 'Creating note'
    case 'note_append':
      return 'Appending to note'
    case 'task_subtask_create':
      return 'Creating subtask'
    case 'task_subtask_update':
      return 'Updating subtask'
    case 'task_subtask_complete':
      return 'Completing subtask'
    case 'task_status_move':
      return 'Updating task status'
    case 'task_comment_create':
      return 'Writing comment'
    case 'chat_message_create':
      return 'Writing reply'
    case 'chat_reply_delivered':
      return 'Reply delivered'
    case 'task_result_create':
      return 'Creating draft'
    case 'task_result_update':
      return 'Updating draft'
    case 'task_result_finalize':
      return 'Finalizing draft'
    case 'artifact_create':
      return 'Creating artifact'
    case 'audio_presentation_create':
      return 'Starting presentation from recording'
    case 'employee_hidden_work_create':
      return 'Creating background chore'
    default:
      return 'Working on the current step'
  }
}

function describeUconnectorActivity(payloadValue: unknown): ChatToolActivityDisplay {
  const payload = asRecord(payloadValue)
  const action = readString(payload, 'action') || 'execute_read_operation'
  const resource = classifyResource(payload)
  const operation = classifyOperation(payload)
  let label = 'Working with connection'
  let progressKey = `uconnector:${normalizeToken(action) || 'action'}`

  switch (action) {
    case 'list_connections':
      label = 'Inspecting connections'
      progressKey = 'uconnector:list_connections'
      break
    case 'describe_connection':
      label = 'Reading connection setup'
      progressKey = 'uconnector:describe_connection'
      break
    case 'list_resources':
      label = 'Inspecting connection resources'
      progressKey = 'uconnector:list_resources'
      break
    case 'describe_resource':
      label = `Inspecting external ${resource.singular}`
      progressKey = `uconnector:describe_resource:${resource.key}`
      break
    case 'search_capabilities':
      label = 'Inspecting connection capabilities'
      progressKey = 'uconnector:search_capabilities'
      break
    case 'resolve_reference': {
      const referenceId = extractReferenceId(payload)
      label = referenceId ? 'Resolving external reference' : 'Adjusting external search'
      progressKey = 'uconnector:resolve_reference'
      return {
        label,
        detail: referenceId
          ? detailParts(payload, [`reference #${referenceId}`])
          : detailParts(payload, [
              'No exact #id was provided; continuing with broader external search.',
            ]),
        progressKey,
        displayKey: chatToolDisplayKey('uconnector_connection_action'),
      }
    }
    case 'preview_resource':
      label = `Previewing external ${resource.plural}`
      progressKey = `uconnector:preview_resource:${resource.key}`
      break
    case 'query_records':
      label = `Searching external ${resource.plural}`
      progressKey = `uconnector:query_records:${resource.key}`
      break
    case 'lookup_record':
      label = `Reading external ${resource.singular}`
      progressKey = `uconnector:lookup_record:${resource.key}`
      break
    case 'execute_read_traversal':
      label = 'Reading linked external records'
      progressKey = `uconnector:execute_read_traversal:${resource.key}`
      break
    case 'sync_resource':
      label = `Syncing external ${resource.plural}`
      progressKey = `uconnector:sync_resource:${resource.key}`
      break
    case 'preview_write_request':
      label = 'Preparing external change preview'
      progressKey = 'uconnector:preview_write_request'
      break
    case 'create_write_proposal':
      label = 'Preparing external change for confirmation'
      progressKey = 'uconnector:create_write_proposal'
      break
    case 'create_write_request':
      label = 'Creating external change request'
      progressKey = 'uconnector:create_write_request'
      break
    case 'execute_read_operation':
    default:
      if (resource.key === 'deals' && operation === 'timeline') {
        label = 'Reading linked deal timeline'
      } else if (resource.key === 'deals' && operation === 'changes') {
        label = 'Checking deal changes'
      } else if (resource.key === 'deals' && operation === 'emails') {
        label = 'Checking linked emails'
      } else if (resource.key === 'deals' && operation === 'files') {
        label = 'Checking linked files'
      } else if (resource.key === 'deals' && operation === 'participants') {
        label = 'Checking deal participants'
      } else if (operation === 'comments') {
        label = 'Reading external comments'
      } else if (resource.key === 'notes' || operation === 'notes') {
        label = readString(payload, 'search')
          ? 'Searching external notes'
          : 'Reading external notes'
      } else if (operation === 'search' || readString(payload, 'search')) {
        label = `Searching external ${resource.plural}`
      } else {
        label = `Reading external ${resource.plural}`
      }
      progressKey = `uconnector:execute_read_operation:${resource.key}:${operation}`
      break
  }

  return {
    label,
    detail: detailParts(payload),
    progressKey,
    displayKey: chatToolDisplayKey('uconnector_connection_action'),
  }
}

function describeToolBrokerWriteProposalActivity(payloadValue: unknown): ChatToolActivityDisplay {
  const payload = asRecord(payloadValue)
  const connection = asRecord(payload.connection)
  const resource = asRecord(payload.resource)
  const operation = asRecord(payload.operation)
  const parts = [
    firstString(connection, ['connection_name', 'connection_id']),
    firstString(resource, ['resource_name', 'resource_key']),
    firstString(operation, ['action', 'role']),
  ]
    .filter((value): value is string => Boolean(value))
    .map((value) => humanize(value, value))
  const intent = readString(payload, 'intent')
  if (intent) parts.push(`intent "${truncate(intent, 60)}"`)

  return {
    label: 'Preparing external change for human confirmation',
    detail: parts.length > 0 ? parts.join(' · ') : null,
    progressKey: 'tool_broker:write_proposal_create',
    displayKey: chatToolDisplayKey('connected_change_propose'),
  }
}

function describeChatToolActivityFallback(
  toolName: string,
  payload?: unknown
): ChatToolActivityDisplay {
  if (toolName === 'uconnector_connection_action') {
    return describeUconnectorActivity(payload)
  }
  if (toolName === 'connected_change_propose') {
    return describeToolBrokerWriteProposalActivity(payload)
  }
  if (toolName === 'document_text_search') {
    const record = asRecord(payload)
    const assets = Array.isArray(record.assets) ? record.assets : []
    const query = readString(record, 'query')
    const parts = [
      assets.length > 0 ? `${assets.length} file${assets.length === 1 ? '' : 's'}` : null,
      query ? `search "${truncate(query, 60)}"` : null,
    ].filter((part): part is string => Boolean(part))
    return {
      label: genericLabel(toolName),
      detail: parts.length > 0 ? parts.join(' · ') : null,
      progressKey: 'asset_text:search_many',
      displayKey: chatToolDisplayKey(toolName),
    }
  }

  return {
    label: genericLabel(toolName),
    detail: null,
    progressKey: null,
    displayKey: chatToolDisplayKey(toolName),
  }
}

export function describeChatToolActivity(
  toolName: string,
  payload?: unknown,
  trustedSource?: ChatToolSourceProvenance | null,
  phase: ChatToolActivityPhase = 'started'
): ChatToolActivityDisplay {
  toolName = normalizeLegacyToolName(toolName)
  const display = describeChatToolActivityFallback(toolName, payload)
  const requestedStatus = workspaceReadActivityParams(toolName, payload, phase).status_message
  const source = normalizedTrustedSource(trustedSource)
  const identifiers = [toolName, source?.provider, source?.capability_id, source?.connection_id]
  const statusMessage = requestedStatus && !isInternalChatSourceProvider(requestedStatus) &&
    normalizeLegacyToolName(requestedStatus.toLowerCase()) !== toolName &&
    !identifiers.some(value => value?.toLowerCase() === requestedStatus.toLowerCase()) ? requestedStatus : undefined
  if (source && !isInternalChatSourceProvider(source.provider)) {
    const sourceName = chatSourceProviderDisplayName(source.provider)
    return {
      ...display,
      label: sourceName ? `${display.label} (${sourceName})` : display.label,
      detail: statusMessage ?? display.detail,
    }
  }
  if (statusMessage && ['connected_system_read', 'connected_result_read'].includes(toolName)) {
    return { ...display, detail: statusMessage }
  }
  return statusMessage ? { ...display, label: statusMessage } : display
}

export interface ChatDeliveredTraceState {
  status: 'running' | 'complete' | 'error'
  currentLabel: string | null
  currentPhase: 'started' | 'running' | 'completed' | 'errored' | null
}

/**
 * A persisted assistant reply is a delivered answer. Its trace must not keep the open step that
 * was running while the reply was written: the write-side terminal event can land after the reply
 * row is visible, and it never lands when the worker dies right after the reply commit.
 */
export function settleDeliveredChatTrace<T extends ChatDeliveredTraceState>(trace: T): T {
  if (trace.status === 'error') return trace
  if (trace.status === 'complete' && trace.currentLabel !== genericLabel('chat_message_create')) return trace
  return {
    ...trace,
    status: 'complete',
    currentLabel: describeChatToolActivity('chat_reply_delivered', null, null, 'completed').label,
    currentPhase: 'completed',
  }
}
