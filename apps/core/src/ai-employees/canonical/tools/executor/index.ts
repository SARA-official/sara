import { z } from 'zod'
import { agentSessionScope, getChatReadStepForReference } from '../../../../db/repositories/agentSession'
import { normalizeMailDraftReplyReference } from './mailDraftReplyReference'
import { issuedRunSummary } from './chatPaths'
import { getReferenceStore } from './references'
import { rememberRecordChangeReferences, resolveRecordChangeReference } from './recordChangeReferences'
import { asStored } from './credentialReference'
import { bindWriteVersions, type ChangedField, RecordNotSeenError, rememberOwnChange, withChangedFields, withForeignChange } from './writeVersions'
import { contactBeforeChange, withContactChanges, type ContactState } from './contactChanges'
import { preflightDataChangeObservations, finishDataChangeObservations } from './dataChangeObservations'
import { isDataChangeContract } from '../../runtime/dataChangeProvenance'
import { issuedEmailContinuationArguments } from './toolArgumentRepair'
import { ToolArgumentRepairLog } from './toolArgumentRepairLog'
import { applyExecutionToolErrorContract } from './executionToolErrors'
import { executeSaraInfoCapability } from '../../../../toolbroker/writes/SaraInfoCapability'
import { executeThoughtCapability } from '../../../../toolbroker/writes/ThoughtCapability'
import { executeBackgroundStopCapability, proactiveTopicStopRefusal } from '../../../../toolbroker/writes/BackgroundStopCapability'
import { executeRoutineMarkDelete, executeRoutinePrepareDraft, executeRoutineSetState, ROUTINE_MARK_DELETE } from '../../../../toolbroker/writes/RoutineCapabilities'
import { proactiveOperationRefusal, readProactiveOperationBindings } from '../../../../services/ProactivePolicy'
import { proactiveFreshnessRefusal } from '../../../../services/ProactiveFreshness'
import { proactiveAutonomyRefusal, proactiveSendDenial, proactiveSendRefusal } from './proactiveAutonomy'
import { approvedProactiveActionId, isApprovedProactiveCall, withApprovedProactiveDispatch } from '../../../../services/ActionApprovalService'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../../../../services/DatabaseTenantContext'
import { taskReadPrincipalRefusal } from '../../sources/runPrincipal'
import { splitTrailingChatReplyDetails } from '../contracts/chatReplyDetails'
import { policyDeniedError } from './errors'
import { executePlannerReportCapability, plannerReportExecutionResult } from '../../../../toolbroker/writes/PlannerReportCapability'
import { findCanonicalAgentToolRegistryEntry, serverBound } from '../registry'
import { getDatabase } from '../../../../config/database'
import { markStepTiming, timeStepAwait } from '../../runtime/stepTimings'
import { canonicalAgentToolExecutionSchemas, canonicalAgentToolSchemas, workspaceReadModelSingleSchema, workspaceReadSingleSchema } from '..'
import { normalizeLegacyToolName } from '../legacy-tool-names'
import { getModelVisibleIdentifiers, invalidIdentifierPaths, normalizeToolArguments,
  repairModelVisibleIdentifier, suppliedIdentifierPaths, toolArgumentForm, toolArgumentExpectedForm, toolArgumentDiagnosticIssues, declaredPlace } from '../../../../ai-runtime/tools/ToolCallNormalizer'
import { executeCanonicalAgentCalculatorTool } from './calculatorTools'
import { OperationError } from '../../../../utils/errors'
import { approvalArgumentError, TOOL_BROKER_READ_ADDRESSABLE_CAPABILITY_IDS, canonicalToolDispatchSchema, dataQueryExecutionSchema, PROACTIVE_THOUGHT_SOURCE_REFERENCE, requestUserApprovalSchema } from '../schemas'
import { executeCanonicalAgentCalendarTool } from './calendarTools'
import { executeCanonicalAgentCalendarWriteTool } from './calendarWriteTools'
import { executeCanonicalAgentAtomicContextTool } from './atomicContextTools'
import { executeCanonicalAgentKnowledgeRetractionTool } from './knowledgeRetractionTools'
import { executeCanonicalAgentCaseResearchTool } from './caseResearchTools'
import { executeCanonicalAgentCapabilityTool, getCanonicalAgentToolDispatchRefusal } from './capabilityTools'
import { executeCanonicalAgentChatTool } from './chatTools'
import { executeCanonicalAgentChoreTool } from './choreTools'
import { executeCanonicalAgentCrmTool } from './crmTools'
import { executeCanonicalAgentCrmContactWriteTool } from './crmContactWriteTools'
import { executeCanonicalAgentContactPhotoTool } from './contactPhotoTools'
import { executeCanonicalAgentCompanyWriteTool } from './companyWriteTools'
import { executeCanonicalAgentCompanyAcceptanceTool } from './companyAcceptanceTools'
import { executeCanonicalAgentCompanySetupTool } from './companySetupTools'
import { executeCanonicalAgentDamFileTool } from './damFileTools'
import { executeCanonicalAgentEvidenceResearchTool } from './evidenceResearchTools'
import { executeCanonicalAgentArtifactCreateTool } from './artifactCreate'
import { executeCanonicalAgentAudioPresentationCreateTool } from './audioPresentationCreate'
import { executeCanonicalAgentPresentationCreateTool } from './presentationCreate'
import { executeCanonicalAgentPresentationReviseTool } from './presentationRevise'
import { executeCanonicalAgentEvidenceReportTool } from './evidenceReportTools'
import { executeCanonicalAgentEmailTool } from './emailTools'
import { executeCanonicalAgentEmailDraftTool, executeCanonicalAgentEmailDraftReviewCommentTool } from './emailDraftTools'
import { executeCanonicalAgentEmailIntelligenceTool } from './emailIntelligenceTools'
import { executeCanonicalAgentFixtureReplayTool } from './fixtureReplayTools'
import { executeCanonicalAgentOpportunityResearchTool } from './opportunityResearchTools'
import { executeCanonicalAgentMemoryFirewallTool } from './memoryFirewallTools'
import { executeCanonicalAgentSourceChainTool } from './sourceChainTools'
import { executeCanonicalAgentSubprocessTool } from './subprocessTools'
import { executeCanonicalAgentTeamMessageTool } from './teamMessageTools'
import { executeCanonicalAgentTeamWorkDiscoverTool } from './teamWorkDiscoverTools'
import { executeCanonicalAgentTeamWorkMutationTool } from './teamWorkMutationTools'
import { executeCanonicalAgentSignatureStatusTool } from './signatureStatusTools'
import { executeCanonicalAgentPreparedObjectTool } from './preparedObjectTools'
import { executeCanonicalAgentSourceDetailTool } from './sourceDetailTools'
import { executeCanonicalAgentTaskTool } from './taskTools'
import { executeCanonicalAgentNoteTool } from './noteTools'
import { executeCanonicalAgentInitiativeCreateTool } from './initiativeCreate'
import { executeCanonicalAgentInitiativeUpdateTool } from './initiativeUpdate'
import { executeCanonicalAgentBoardCreateTool } from './boardCreate'
import { executeCanonicalAgentBoardFieldTool } from './boardFieldTools'
import { executeCanonicalAgentTaskMutationTool } from './taskMutationTools'
import { executeCanonicalAgentWorkTool } from './workTools'
import { executeCanonicalAgentToolBrokerTool, pinnedConnectionReads } from './toolBrokerTools'
import { JavaScriptReadLimitError } from '../../../../playground/javascriptContract'
import { executeCanonicalAgentToolBrokerBriefTool } from './toolBrokerBriefTools'
import { executeCanonicalAgentToolBrokerRunTool } from './toolBrokerRunTools'
import { executeCanonicalAgentToolBrokerWriteProposalTool } from './toolBrokerWriteProposalTools'
import { executeCanonicalAgentUconnectorTool } from './uconnectorTools'
import { executeCanonicalAgentWebTool } from './webTools'
import {
  principalMailRefusal,
  recordForeignContentTaint,
  recordPrincipalMailRead,
  withPrincipalMailOutputAudit,
} from './principalMailExposure'
import { withContentProof } from './agentContentProof'
import {
  computeCanonicalCoreEngineIdempotencyKey,
  isChatThreadTenantVisible,
  multiEntityLookupError,
  normalizeExecutorError,
  throwIfExecutorRuntimeStopped,
  validationError,
  type Db,
  type CanonicalAgentExecutorContext,
  type CanonicalAgentExecutorInput,
} from './shared'

export type { CanonicalAgentExecutorInput } from './shared'

export type {
  CanonicalAgentToolReferenceStore,
  CanonicalAgentWebSourceReference,
} from './references'

/** The arguments as an error message may name them: without the versions the server binds, as in the contract. */
export function shownArguments(projection: Record<string, unknown>): Record<string, unknown> {
  const strip = (node: unknown): unknown => {
    if (!node || typeof node !== 'object') return node
    const { properties, anyOf, oneOf, ...rest } = node as { properties?: Record<string, unknown>; anyOf?: unknown[]; oneOf?: unknown[] }
    return { ...rest, ...(properties ? { properties: Object.fromEntries(Object.entries(properties).filter(([key]) => !serverBound(key))) } : {}),
      ...(anyOf ? { anyOf: anyOf.map(strip) } : {}), ...(oneOf ? { oneOf: oneOf.map(strip) } : {}) }
  }
  return strip(projection) as Record<string, unknown>
}

export function declaredFieldNamesAt(jsonSchema: Record<string, unknown>, path: readonly PropertyKey[]): string[] {
  const walk = (node: unknown, index: number): Record<string, unknown> | undefined => {
    if (!node || typeof node !== 'object') return undefined
    const current = node as Record<string, any>
    if (index === path.length) return current
    const key = path[index]!
    const children: unknown[] = [current.properties?.[key], current.items]
    for (const branch of current.anyOf ?? []) children.push(branch?.properties?.[key])
    for (const branch of current.oneOf ?? []) children.push(branch?.properties?.[key])
    for (const child of children) {
      const result = walk(child, index + 1)
      if (result) return result
    }
    return undefined
  }
  const target = walk(jsonSchema, 0)
  if (!target || typeof target !== 'object') return []
  const names = new Set<string>()
  const current = target as Record<string, any>
  if (current.properties) {
    for (const key of Object.keys(current.properties)) names.add(key)
  }
  for (const branch of current.anyOf ?? []) {
    if (branch?.properties) {
      for (const key of Object.keys(branch.properties)) names.add(key)
    }
  }
  for (const branch of current.oneOf ?? []) {
    if (branch?.properties) {
      for (const key of Object.keys(branch.properties)) names.add(key)
    }
  }
  return [...names].sort()
}

/** One rejected argument in words: where it sits, what kind of value arrived and which form is expected. */
export function describeArgumentIssue(issue: z.ZodIssue, projection: Record<string, unknown>,
  input: Pick<CanonicalAgentExecutorInput, 'payload' | 'toolName' | 'runtime'>): string {
  const args = (input.payload ?? {}) as Record<string, unknown>
  if (input.toolName === 'artifact_create' && issue.code === 'invalid_type' && issue.expected === 'record' &&
      issue.path[0] === 'spec' && typeof args.spec === 'string')
    return 'Send spec as ' + toolArgumentExpectedForm(issue, args) + '.'
  if (issue.code === 'custom' && issue.message.startsWith('DATA_QUERY_'))
    return issue.message.replace(/^DATA_QUERY_[A-Z_]+: /, '')
  if (input.toolName === 'my_topics') {
    if (issue.path[0] === 'progress_note' || issue.code === 'unrecognized_keys' && issue.keys.includes('progress_note'))
      return 'Send the intended update in progress only, because progress_note cannot replace existing progress.'
    if (issue.code === 'unrecognized_keys' && issue.keys.includes('reason'))
      return 'Put the reason for resuming or updating this thought in progress, reserving importance_reason for its priority.'
    if (issue.code === 'unrecognized_keys' && issue.keys.includes('topic2'))
      return 'Two different topics cannot identify one thought, send one topic per call.'
    if (issue.path[0] === 'topic') return 'Identify the thought with its topic or title before supplying progress.'
  }
  if (input.toolName === 'connected_system_read') {
    const capability = typeof args.capability_id === 'string' ? args.capability_id : ''
    if (capability && !TOOL_BROKER_READ_ADDRESSABLE_CAPABILITY_IDS.some(id => id === capability)) {
      const ids = TOOL_BROKER_READ_ADDRESSABLE_CAPABILITY_IDS.filter(id => typeof id === 'string' && typeof args.entity === 'string' &&
        id.split('.').includes(args.entity) && (!/\.(?:read|search)$/.test(id) || id.endsWith('.' + args.mode)))
      const goal = args.coverage_goal === undefined ? ' and set coverage_goal to bounded, sufficient or exhaustive' : ''
      const reason = z.string().uuid().safeParse(capability).success ? 'This connection has no unique matching reader, use ' : 'Use '
      return ids.length ? reason + 'the capability_id and version of the intended source (' + ids.join(' or ') + ')' + goal + '.'
        : 'Look up the exact capability_id for this entity and mode with get_my_capabilities' + goal + '.'
    }
    if (issue.path[0] === 'coverage_goal') return 'Set coverage_goal to bounded, sufficient or exhaustive for the requested scope.'
  }
  if (input.toolName === 'connected_result_read' && args.capability_id !== undefined)
    return 'Use connected_system_read for an entity request or supply the session_id of an existing result to connected_result_read.'
  if (input.toolName === 'knowledge_remember' && args.quote && args.statement && !args.category && !args.preference)
    return 'For quoted facts supply category source_fact and label_key chat.source_fact, or use the matching pair for a rule or decision.'
  if (input.toolName === 'calculate' && args.operation === undefined && args.format !== undefined)
    return 'Use operation arithmetic for numeric expressions without format and use the date helpers for calendar calculations.'
  if (input.toolName === 'workspace_read') {
    if (args.domain === 'knowledge' && args.read_mode === 'detail' && args.record_refs !== undefined)
      return 'Open each knowledge entry in a separate detail read using its single record_ref.'
    if (args.domain === 'current_state' && args.read_mode === 'changes_digest' && args.question !== undefined)
      return 'Use date_range and stores for changes_digest, which cannot filter by question.'
    if (args.domain === 'calendar' && args.calendars !== undefined)
      return 'Use a range with time_range and a list of displayed names in filters.calendar_names.'
    if (args.domain === 'chat' && args.read_mode === 'run_summary' && args.page !== undefined)
      return 'There is no unique earlier summary here, use the completed answer path in record_ref without page.'
    if (args.domain === 'knowledge' && args.date_range !== undefined)
      return 'For knowledge by change date use current_state with read_mode changes, both date_range bounds and stores ["knowledge"].'
    if (args.domain === 'task' && args.coverage_goal !== undefined)
      return 'Omit coverage_goal for open_enumeration and use page "next" with the same selectors for more tasks.'
  }
  if (input.toolName === 'task_update' && args.task_ref !== undefined && args.task_id === undefined && args.due_date !== undefined)
    return 'Supply the displayed task sign in task_id and give due_date as a UTC time ending in Z.'
  if (input.toolName === 'chat_message_create' && args.arguments !== undefined)
    return 'Send one complete reply with content at the top level and no arguments wrapper.'
  if (issue.code === 'invalid_format' && issue.format === 'uuid' &&
      ['task_id', 'task_ids', 'unit_id'].includes(String(issue.path[0])))
    return 'Copy the exact sign of the ' + (issue.path[0] === 'unit_id' ? 'knowledge entry' : 'task') +
      ' from an authorized read into ' + issue.path.join('.') + '.'
  // The model wrote the names of a direct call itself. A program may have taken them from a source.
  const declared = input.runtime?.calledByProgram ? declaredPlace(projection, issue.path, input.payload) : undefined
  if (declared && issue.code === 'unrecognized_keys') return (declared.place || '(arguments)') + ': received an unknown field; expected a declared field.' +
    (declared.allowed ? ' Declared fields here: ' + declared.allowed + '.' : '')
  if (issue.code === 'unrecognized_keys') {
    const declaredNames = declaredFieldNamesAt(projection, issue.path)
    const declaredSuffix = declaredNames.length ? ` Declared fields here: ${declaredNames.join(', ')}.` : ''
    if (input.toolName === 'my_topics' && issue.path.length === 0)
      return 'Unknown topic fields ' + issue.keys.join(', ') + ', use only declared fields, e.g. topic:"T1" and progress:"Reviewed".' + declaredSuffix
    return issue.keys.map((key) => {
      const path = [...issue.path, key]
      return `${path.join('.')}: received ${toolArgumentForm(input.payload, path)}; expected a declared field.${declaredSuffix}`
    }).join('; ')
  }
  const field = (declared ? declared.place : issue.path.join('.')) || '(arguments)'
  if (issue.code === 'custom' && issue.message !== 'Invalid input') return field + ': ' + issue.message
  const received = toolArgumentForm(input.payload, issue.path)
  const expected = input.toolName === 'artifact_create' && field === 'chart_data.data'
    ? 'an array of row objects, a complete JSON/CSV/TSV/Markdown table string, an exact single-key row-object wrapper under rows|records|items|data, an exact two-key positional matrix with one header key columns|fields|headers|keys|header and one row key rows|records|values|data|items, unique nonempty string headers and every row length equal to the header count, exact equal-length {labels:[...],values:[...]} arrays with string/number/null cells (x:label or labels, series/y:value or values), or equal-length named column arrays without any of those header/row keys or labels; the table must contain at least one nonempty row and column; no extra wrapper keys, unequal lengths, or conflicting selectors'
    : toolArgumentExpectedForm(issue, input.payload)
  return `${field}: received ${received}; expected ${expected.replace(/\.$/, '')}.`
}

export function describeWorkspaceReadIssue(issue: z.ZodIssue,
  input: Pick<CanonicalAgentExecutorInput, 'payload' | 'toolName' | 'runtime'>): string {
  const [head, index, ...rest] = issue.path
  const isBatchLeaf = head === 'reads' && typeof index === 'number' && Array.isArray(input.payload.reads)
  const leaf = isBatchLeaf ? input.payload.reads[index] : input.payload
  const domain = leaf && typeof leaf === 'object' && !Array.isArray(leaf)
    ? (leaf as Record<string, unknown>).domain : undefined
  const selected = workspaceReadModelSingleSchema.options.find(option =>
    (option.shape.domain as z.ZodLiteral<string>).value === domain)
  if (!selected) return isBatchLeaf ? `reads[${index}]: select a declared workspace read domain before correcting other fields.`
    : describeArgumentIssue(issue, z.toJSONSchema(workspaceReadModelSingleSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>, input)
  const leafProjection = z.toJSONSchema(selected, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>
  const leafIssues = selected.safeParse(leaf).error?.issues ?? []
  const leafPath = isBatchLeaf ? rest : issue.path
  const leafIssue = leafIssues.find(candidate => candidate.code === issue.code &&
    JSON.stringify(candidate.path) === JSON.stringify(leafPath) &&
    (candidate.code !== 'unrecognized_keys' || JSON.stringify(candidate.keys) === JSON.stringify(issue.keys)))
    ?? (isBatchLeaf ? { ...issue, path: rest } : issue)
  const description = describeArgumentIssue(leafIssue, leafProjection, {
    ...input, payload: leaf as CanonicalAgentExecutorInput['payload'],
  })
  return isBatchLeaf ? `reads[${index}].${description}` : description
}

const domainHandlers = [
  executeCanonicalAgentEmailDraftTool,
  executeCanonicalAgentEmailDraftReviewCommentTool,
  executeCanonicalAgentFixtureReplayTool,
  executeCanonicalAgentChatTool,
  executeCanonicalAgentAtomicContextTool,
  executeCanonicalAgentKnowledgeRetractionTool,
  executeCanonicalAgentCapabilityTool,
  executeCanonicalAgentSubprocessTool,
  executeCanonicalAgentTeamMessageTool,
  executeCanonicalAgentTeamWorkDiscoverTool,
  executeCanonicalAgentTeamWorkMutationTool,
  executeCanonicalAgentTaskTool,
  executeCanonicalAgentArtifactCreateTool,
  executeCanonicalAgentAudioPresentationCreateTool,
  executeCanonicalAgentPresentationCreateTool,
  executeCanonicalAgentPresentationReviseTool,
  executeCanonicalAgentNoteTool,
  executeCanonicalAgentInitiativeCreateTool,
  executeCanonicalAgentInitiativeUpdateTool,
  executeCanonicalAgentBoardCreateTool,
  executeCanonicalAgentCalculatorTool,
  executeCanonicalAgentBoardFieldTool,
  executeCanonicalAgentTaskMutationTool,
  executeCanonicalAgentWorkTool,
  executeCanonicalAgentCalendarWriteTool,
  executeCanonicalAgentCrmContactWriteTool,
  executeCanonicalAgentContactPhotoTool,
  executeCanonicalAgentCompanyWriteTool,
  executeCanonicalAgentCompanyAcceptanceTool,
  executeCanonicalAgentCompanySetupTool,
  executeCanonicalAgentChoreTool,
  executeCanonicalAgentDamFileTool,
  executeCanonicalAgentCrmTool,
  executeCanonicalAgentCalendarTool,
  executeCanonicalAgentCaseResearchTool,
  executeCanonicalAgentEvidenceResearchTool,
  executeCanonicalAgentEvidenceReportTool,
  executeCanonicalAgentOpportunityResearchTool,
  executeCanonicalAgentMemoryFirewallTool,
  executeCanonicalAgentEmailIntelligenceTool,
  executeCanonicalAgentSourceChainTool,
  executeCanonicalAgentSignatureStatusTool,
  executeCanonicalAgentToolBrokerRunTool,
  executeCanonicalAgentToolBrokerBriefTool,
  executeCanonicalAgentToolBrokerTool,
  executeCanonicalAgentToolBrokerWriteProposalTool,
  executeCanonicalAgentUconnectorTool,
  executeCanonicalAgentSourceDetailTool,
  executeCanonicalAgentPreparedObjectTool,
  executeCanonicalAgentWebTool,
  executeCanonicalAgentEmailTool,
]

function approvedArgumentsChanged(): string {
  return JSON.stringify({ status: 'rejected', executed: false, error_code: 'APPROVAL_ARGUMENTS_CHANGED',
    message: 'The saved approval no longer matches the current tool arguments. The call was not executed; prepare a new approval.' })
}

const writeSlotKinds: Record<string, string> = { task_id: 'task', parent_task_id: 'task', contact_id: 'contact', company_id: 'company',
  note_id: 'note', initiative_id: 'initiative', board_id: 'board', entity_type_id: 'entity_type', asset_id: 'asset', email_message_id: 'email_message' }

/** Resolve only issued identities in the fields of a write; native write checks still apply. */
export function resolveLegacyWriteRecordHandles(
  input: CanonicalAgentExecutorInput,
  repairs: { kind: string; detail: string }[],
): CanonicalAgentExecutorInput['payload'] {
  const fields: Record<string, string> = input.toolName === 'task_delete' ? { task_id: 'task' }
    : input.toolName === 'email_draft_create' ? { reply_message_id: 'email_message' }
    : input.toolName === 'crm_contact_merge' ? { target_contact_id: 'contact', source_contact_ids: 'contact' }
    : findCanonicalAgentToolRegistryEntry(input.toolName)?.metadata.side_effects === true
      ? Object.fromEntries(Object.entries(writeSlotKinds).flatMap(([field, kind]) => [[field, kind], [field + 's', kind]])) : {}
  if (!Object.keys(fields).length || !input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) return input.payload
  const payload: Record<string, unknown> = { ...input.payload }
  const resolved: { kind: string; detail: string }[] = []
  const resolve = (value: unknown, kind: string, path: string): unknown => {
    if (typeof value !== 'string' || !/^record_[a-z_]+_[1-9][0-9]*$/.test(value)) return value
    const binding = resolveRecordChangeReference(input, value, kind)
    // Preserve the existing reply-source requirement: a write receipt is not a mail read.
    if (!binding || (input.toolName === 'email_draft_create' && !binding.read)) {
      throw new Error('This sign is unavailable or ambiguous, repeat the authorized read and copy its new sign.')
    }
    resolved.push({ kind: 'record_handle_resolved',
      detail: `${path}: ${value} resolved from ${binding.source_tool}${binding.source_step ? ` (step ${binding.source_step})` : ''}.` })
    return binding.id
  }
  for (const [field, kind] of Object.entries(fields)) {
    if (!(field in payload)) continue
    const value = payload[field]
    if (field.endsWith('_ids') && Array.isArray(value)) {
      payload[field] = value.map((item, index) => resolve(item, kind, `${field}[${index}]`))
    } else if (!field.endsWith('_ids')) payload[field] = resolve(value, kind, field)
  }
  repairs.push(...resolved)
  return resolved.length ? payload : input.payload
}

export async function executeCanonicalAgentTool(
  input: CanonicalAgentExecutorInput,
  db: Db = getDatabase()
): Promise<string> {
  // Keep the shared broker store attached to the caller before any read-argument clones.
  getReferenceStore(input)
  const repairLog = new ToolArgumentRepairLog(db, input)
  try {
    const result = applyExecutionToolErrorContract(normalizeLegacyToolName(input.toolName),
      await executeCanonicalAgentToolInternal(input, db, repairLog))
    await repairLog.finish(result)
    return result
  } catch (error) {
    await repairLog.settle('EXECUTION_INTERRUPTED')
    throw error
  }
}

/** Resolve a display alias to the existing durable read handle, never to a guessed hash.
 * The native recovery executor still performs its complete current source authorization. */
async function persistedReadResultAlias(input: CanonicalAgentExecutorInput, db: Db, stepId: string): Promise<string | null> {
  const runtime = input.runtime
  if (!input.userId || !runtime?.runId || !runtime.sessionId || !runtime.chatTurnId) return null
  try {
    const { resolveCanonicalAgentRecoveryThread } = await import('../../../../toolbroker/internal/InternalCapabilityExecutors')
    const threadId = await resolveCanonicalAgentRecoveryThread(db as never, {
      tenant_id: input.tenantId, user_id: input.userId, agent_session_run_id: runtime.runId,
    })
    if (!threadId || (runtime.chatThreadId && threadId !== runtime.chatThreadId)) return null
    const step = await getChatReadStepForReference(agentSessionScope(input.tenantId, db), { stepId: stepId, sessionId: runtime.sessionId, runId: runtime.runId, turnId: runtime.chatTurnId, threadId: threadId })
    const stored = step?.result_json && typeof step.result_json === 'object' && !Array.isArray(step.result_json)
      ? step.result_json as Record<string, unknown> : null
    if (!step || typeof step.tool_call_id !== 'string' || typeof stored?.tool_result !== 'string') return null
    const { chatReadResultHandle } = await import('../../runtime/chatToolModelView')
    return chatReadResultHandle(step.id, stored.tool_result)
  } catch { return null }
}

function needsReadBinding(value: unknown): boolean {
  if (typeof value === 'string') return value.startsWith('record_') || PROACTIVE_THOUGHT_SOURCE_REFERENCE.test(value.trim())
  return !!value && typeof value === 'object' && Object.values(value).some(needsReadBinding)
}

async function executorAdmission(input: CanonicalAgentExecutorInput, db: Db, approvalReplay: boolean) {
  // The four admission rules below judge one read of the origin, taken for this call. Nothing awaited
  // between them changes it, and the post-parse send check still reads it again.
  const origin = readProactiveOperationBindings(db, input)
  const proactiveRefusal = await proactiveOperationRefusal(db, input, origin).catch(() => proactiveSendDenial)
  if (proactiveRefusal) return proactiveRefusal
  const topicStopRefusal = await proactiveTopicStopRefusal(db, input, origin)
  if (topicStopRefusal) return topicStopRefusal
  const freshnessRefusal = await proactiveFreshnessRefusal(db, input, approvedProactiveActionId(input), origin)
  if (freshnessRefusal) return freshnessRefusal
  if (input.toolName !== 'chat_message_create' && input.toolName !== 'my_background_work_stop') {
    const bindings = await origin.catch(() => null)
    if (!bindings) return proactiveSendDenial
    for (const binding of bindings) {
      if (binding.settings.daily_limit_usd == null) continue
      const { ProactiveService } = await import('../../../../services/ProactiveService')
      const receipt = await new ProactiveService(db).enforceDailyLimit(input.tenantId, binding.userId)
      if (receipt) return JSON.stringify({ status: 'rejected', outcome: 'rejected', error_code: 'POLICY_DENIED',
        reason: receipt.status, message: receipt.status === 'daily_limit'
          ? 'The chosen daily cost limit is reached. Work is paused until midnight in Vienna. No tool operation was executed.'
          : 'Today’s billed cost is not fully available. No tool operation was executed; read the background status.' })
    }
  }
  // Schema delivery never authorizes the post-commit writer in a normal runtime.
  // The pass has its own exact-source executor and does not dispatch through this entry point.
  if (input.toolName === 'memory_commit') return JSON.stringify({
    status: 'rejected', error_code: 'POLICY_DENIED', outcome: 'rejected', reason: 'not_offered',
    message: 'This memory writer is not offered in the main run. No memory operation was executed.',
  })
  // Both are read-only admission probes. Settle both so a surface failure cannot become an
  // unhandled rejection when cancellation wins; preserve the original fence-first precedence.
  // No handler runs until both pass, and dispatch/return still refresh cancellation below.
  const [entryFence, surface] = await Promise.allSettled([
    timeStepAwait('executor.entry_fence_ms', () => throwIfExecutorRuntimeStopped(input, 'entry')),
    !approvalReplay && (input.runtime?.chatThreadId || input.runtime?.chatTurnId)
      ? timeStepAwait('executor.surface_ms', () => getCanonicalAgentToolDispatchRefusal({ db, input }))
      : Promise.resolve(null),
  ])
  if (entryFence.status === 'rejected') throw entryFence.reason
  if (surface.status === 'rejected') throw surface.reason
  const surfaceRefusal = surface.value
  if (surfaceRefusal) return plannerReportExecutionResult(input.toolName, surfaceRefusal)
  return null
}

async function executeCanonicalAgentToolInternal(
  input: CanonicalAgentExecutorInput,
  db: Db,
  repairLog: ToolArgumentRepairLog
): Promise<string> {
  const receivedAt = Date.now()
  let changedFields: ChangedField[] = []
  let changedByOthers = false
  let contactBefore: ContactState | undefined
  // PPW-101 compatibility boundary (see tools/legacy-tool-names.ts): historical names resolve to
  // their current canonical tool BEFORE any schema lookup, dispatch or proof — in-flight old-name
  // calls reach the same single effect, never a second one; fresh surfaces only carry new names.
  // Identity of the input object is preserved for canonical names (runtime state hangs off it).
  if (input.toolName === 'initiative_update' && !isDataChangeContract(input.runtime?.dataChangeContract))
    return validationError('Initiative changes use execute operation=data.change.')
  const canonicalToolName = normalizeLegacyToolName(input.toolName)
  if (canonicalToolName !== input.toolName) input = { ...input, toolName: canonicalToolName }
  const approvalArgs = input.toolName === 'request_user_approval' ? requestUserApprovalSchema.safeParse(input.payload) : null
  if (approvalArgs && !approvalArgs.success) return validationError(approvalArgumentError(input.payload), { field: input.payload?.kind === 'prepared' ? 'effects' : 'kind' })
  const approvalReplay = isApprovedProactiveCall(input)
  if (approvalReplay) {
    // The source run is evidence, never a revived principal or execution lease.
    const member = await db.selectFrom('user_roles').select('user_id')
      .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId!)
      .where('role', 'in', ['admin', 'user']).executeTakeFirst()
    const bindings = await readProactiveOperationBindings(db, input).catch(() => null)
    if (!bindings) return proactiveSendDenial
    if (!member || !bindings.length || bindings.some(binding => binding.userId !== input.userId))
      return JSON.stringify({ status: 'rejected', executed: false, error_code: 'APPROVAL_OWNER_UNAVAILABLE',
        message: 'The accepting owner or the original background binding is no longer authorized.' })
    const { loadChatCapabilities } = await import('../../sources/chat/capabilities')
    const { getCanonicalAgentChatToolSurface } = await import('../surfaces/chat')
    const surface = getCanonicalAgentChatToolSurface(await loadChatCapabilities(db, input.tenantId), input.tenantId)
    if (!surface.tools.some(tool => tool.name === input.toolName))
      return JSON.stringify({ status: 'rejected', executed: false, error_code: 'APPROVAL_TOOL_UNAVAILABLE',
        message: 'The approved tool is no longer available under current workspace permissions.' })
  }
  // Check ordinary chat reads locally before starting origin, surface and mailbox work.
  // Reference and cursor recovery can itself read storage and therefore still needs admission first.
  const admissionInput = input
  const localRead = !approvalReplay && input.toolName === 'workspace_read' && input.runtime?.readSurface === 'chat' &&
    !input.payload?.email_cursor && !needsReadBinding(input.payload)
  if (!localRead) {
    const refusal = await executorAdmission(input, db, approvalReplay)
    if (refusal) return refusal
  }
  const normalizationStartedAt = Date.now()
  markStepTiming('executor.normalization_started_offset_ms')
  /*
   * This parse is POST-enrichment: `loop.ts` builds `executionPayload` (hidden OCC timestamps,
   * then the server-owned chat routing ids) and hands that to `executeTool`, not the raw model
   * arguments. A tool whose payload is widened that way therefore has to be parsed against its
   * execution shape; the model-facing schema is `.strict()` and would reject every injected field.
   * Tools that are never enriched keep their model-facing schema as the single contract.
   */
  const executionSchemas = new Map(Object.entries(canonicalAgentToolExecutionSchemas))
  const registryEntry = findCanonicalAgentToolRegistryEntry(input.toolName)
  // Read selectors may use broker aliases or sources of the current user's own thoughts. Native
  // readers still recheck their original source policy. Write arguments do not use this resolver.
  if (input.toolName === 'workspace_read' || registryEntry?.metadata.side_effects === false ||
    (registryEntry?.metadata.side_effects !== true && /_(?:lookup_one|lookup_many|read|list|search)$/u.test(String(input.toolName)))) {
    const slotKinds: Record<string, string> = { contact_id: 'contact', person_id: 'contact', company_id: 'company',
      task_id: 'task', parent_task_id: 'task', note_id: 'note', initiative_id: 'initiative', entity_type_id: 'entity_type',
      entity_id: 'custom_entity_record', record_id: 'custom_entity_record', company_link_id: 'contact_company',
      board_id: 'board', mail_id: 'email_message', email_message_id: 'email_message', asset_id: 'asset' }
    const unavailable = 'The sign is unavailable or ambiguous, repeat the authorized selection and copy the new sign.'
    let refusal: string | null = null
    let resolvedThoughtSource = false
    let sharedThread: Promise<boolean> | undefined
    const resolve = async (value: unknown, inheritedKind?: string): Promise<unknown> => {
      if (Array.isArray(value)) return Promise.all(value.map(child => resolve(child, inheritedKind)))
      if (!value || typeof value !== 'object') return value
      const original = value as Record<string, unknown>
      const domain = typeof original.domain === 'string' ? original.domain : inheritedKind
      const kind = domain === 'email' ? 'email_message' : domain === 'document' ? 'asset' : domain
      const result: Record<string, unknown> = { ...original }
      for (const [key, child] of Object.entries(original)) {
        if (typeof child === 'string' && (key === 'record_ref' || key === 'thread_ref' || key === 'url')) {
          const alias = PROACTIVE_THOUGHT_SOURCE_REFERENCE.exec(child.trim())
          if (alias) {
            const userId = input.userId
            if (userId) {
              sharedThread ??= isChatThreadTenantVisible({ db, input })
              if (!await sharedThread) {
                const { ProactiveThoughtService } = await import('../../../../services/ProactiveThoughtService')
                const canonical = await new ProactiveThoughtService(db).resolveSourceReference(
                  { tenantId: input.tenantId, userId }, alias[1]!, alias[2]!, key,
                )
                if (canonical) {
                  result[key] = canonical
                  resolvedThoughtSource = true
                  continue
                }
              }
            }
            refusal = unavailable
            continue
          }
        }
        if (typeof child === 'string' && /^record_[a-z_]+_[1-9][0-9]*$/.test(child) &&
          (key === 'record_ref' || key === 'ref' || key === 'id' || slotKinds[key])) {
          const binding = resolveRecordChangeReference(input, child, /^record_read_result_/.test(child) && key === 'record_ref' ? 'read_result' : slotKinds[key] ?? kind, { earlierTurns: true })
          if (!binding) refusal = unavailable
          else if (binding.kind === 'read_result') {
            const canonical = await persistedReadResultAlias(input, db, binding.id)
            if (canonical) result[key] = canonical
            else refusal = 'This full-result handle has no matching completed authorized source receipt. Re-read the same authorized selection; no hash was guessed and no read was executed.'
          }
          else result[key] = key === 'record_ref' || key === 'ref' ? binding.canonical_ref : binding.id
        } else if (['reads', 'selectors', 'arguments', 'query', 'filters'].includes(key)) result[key] = await resolve(child, kind)
      }
      return result
    }
    const payload = await resolve(input.payload)
    if (refusal) {
      const isMailOrTaskNextPage =
        input.toolName === 'workspace_read' &&
        payload !== null && typeof payload === 'object' &&
        'page' in payload && payload.page === 'next' &&
        'domain' in payload && (payload.domain === 'email' || payload.domain === 'task')
      const message = refusal === unavailable && isMailOrTaskNextPage
        ? `${refusal} Continue only by re-reading the list with the same question or by passing the continuation token from the previous page.`
        : refusal
      return validationError(message)
    }
    input = { ...input, payload: payload as typeof input.payload }
    if (resolvedThoughtSource) {
      const stoppedSource = await proactiveTopicStopRefusal(db, input)
      if (stoppedSource) return stoppedSource
    }
  }
  const argumentRepairs: { kind: string; detail: string }[] = [...(input.runtime?.normalizationRepairs ?? [])]
  try { input = { ...input, payload: resolveLegacyWriteRecordHandles(input, argumentRepairs) } }
  catch (error) { return validationError(error instanceof Error ? error.message : 'This sign is unavailable, copy the exact sign from an authorized read.') }
  try { input = { ...input, payload: normalizeMailDraftReplyReference(input) as typeof input.payload } }
  catch (error) { return validationError(error instanceof Error ? error.message : 'This reply source is unavailable, copy its exact sign from an authorized read.') }
  const classicSchemas = new Map(Object.entries(canonicalAgentToolSchemas))
  const toolSchema = executionSchemas.get(input.toolName) ?? registryEntry?.schema ?? classicSchemas.get(input.toolName)
  if (!toolSchema) {
    return plannerReportExecutionResult(input.toolName, validationError(`Unsupported tool ${input.toolName}`))
  }

  const schema = canonicalToolDispatchSchema(input.toolName, toolSchema)
  const candidates = getModelVisibleIdentifiers(input.referenceStore, input.runtime?.runId)
  const readSchema = input.toolName !== 'workspace_read' ? null : input.payload.operation === 'data.query'
    ? dataQueryExecutionSchema : !('reads' in input.payload) ? workspaceReadSingleSchema : null
  const normalizationSchema = readSchema ? canonicalToolDispatchSchema(input.toolName, readSchema) : schema
  // Repairs change the written message, never the identity of its write-ahead step.
  const journalIdentityPayload = input.toolName === 'chat_message_create'
    ? input.runtime?.chatReplyDraftIdentity?.payload ?? input.payload : input.payload
  const journalIdentityKey = input.toolName === 'chat_message_create'
    ? computeCanonicalCoreEngineIdempotencyKey(input.toolName, journalIdentityPayload) : undefined
  const issuedEmailContinuation = await issuedEmailContinuationArguments(input, db)
  const normalizedPayload = normalizeToolArguments(input.toolName, input.payload, normalizationSchema, argumentRepairs, candidates,
    { readOnly: registryEntry?.metadata.side_effects === false, issuedEmailContinuation, profileLanguage: input.runtime?.profileLanguage,
      summaryRef: issuedRunSummary(input.referenceStore, input), pinnedReads: await pinnedConnectionReads({ db, input }) })
  if (normalizedPayload !== input.payload) input = { ...input, payload: normalizedPayload }
  // An approved call carries the version it was approved with.
  if (!approvalReplay && registryEntry?.metadata.side_effects !== false) try {
    const bound = await bindWriteVersions(input, db, tool => findCanonicalAgentToolRegistryEntry(tool)?.metadata.side_effects !== true)
    input = { ...input, payload: bound.payload }
    changedFields = bound.changed
    changedByOthers = bound.changedByOthers === true
    contactBefore = await contactBeforeChange(input, db)
  } catch (error) {
    if (!(error instanceof RecordNotSeenError)) throw error
    return error.message
  }
  // Only parse a structured field identified by the existing validator, and commit the
  // representation repair only when the complete execution schema accepts the result.
  // An approved replay is bound to the originally approved arguments.
  if (!approvalReplay) {
    let candidate: unknown = input.payload
    const paths: string[] = []
    let checked = schema.safeParse(candidate)
    while (!checked.success) {
      const issues = toolArgumentDiagnosticIssues(checked.error.issues, candidate)
      let changed = false
      for (const issue of issues) {
        if (issue.code !== 'invalid_type' || (issue.expected !== 'object' && issue.expected !== 'array') || !issue.path.length) continue
        const path = issue.path
        let current: unknown = candidate
        for (const key of path) current = current && typeof current === 'object' ? (current as Record<PropertyKey, unknown>)[key] : undefined
        if (typeof current !== 'string') continue
        let value: unknown
        try { value = JSON.parse(current) } catch { continue }
        if (issue.expected === 'array' ? !Array.isArray(value) : !value || typeof value !== 'object' || Array.isArray(value)) continue
        const replace = (node: unknown, depth: number): unknown => {
          if (depth === path.length) return value
          const key = path[depth]!
          if (Array.isArray(node)) { const copy = [...node]; copy[key as number] = replace(copy[key as number], depth + 1); return copy }
          const copy = { ...(node as Record<PropertyKey, unknown>) }
          copy[key] = replace(copy[key], depth + 1)
          return copy
        }
        candidate = replace(candidate, 0)
        paths.push(path.map(String).join('.'))
        changed = true
      }
      if (!changed) break
      checked = schema.safeParse(candidate)
    }
    if (paths.length && checked.success) {
      input = { ...input, payload: candidate as typeof input.payload }
      argumentRepairs.push({ kind: 'json_structured_argument_parsed',
        detail: `Parsed JSON text into the schema-required object or list at: ${paths.join(', ')}; the complete execution schema accepted the result.` })
    }
  }
  await input.runtime?.recordArgumentRepairs?.(argumentRepairs)
  // Keep every actual normalization receipt, including schema and knowledge repairs.
  const resultRepairs = argumentRepairs
  const withIdentifierEvidence = (result: string): string => {
    result = plannerReportExecutionResult(input.toolName, result)
    try {
      const value: unknown = JSON.parse(result)
      if (!value || typeof value !== 'object' || Array.isArray(value)) return resultRepairs.length
        ? JSON.stringify({ result: value, argument_repairs: resultRepairs }, null, 2) : result
      const record = value as Record<string, unknown>
      const paths = record.error_code === 'NOT_FOUND' ? suppliedIdentifierPaths(input.payload, schema) : []
      if (!resultRepairs.length && !paths.length) return result
      if (record.error_code === 'NOT_FOUND' && paths.length) {
        const detected = record.detected && typeof record.detected === 'object' && !Array.isArray(record.detected)
          ? record.detected as Record<string, unknown> : {}
        record.detected = { ...detected, model_visible_identifier_candidates: candidates }
        // NOT_FOUND may conceal an access denial. Never rerun an effect here or change
        // downstream admission; the model may submit the corrected argument normally.
        const repair = paths.length === 1
          ? repairModelVisibleIdentifier(input.payload, paths[0]!, candidates, 'not_executed') : null
        if (repair && schema.safeParse(repair.payload).success) {
          record.identifier_correction = {
            receipt: repair.receipt,
            next_call: { tool: input.toolName, arguments: repair.payload },
          }
        }
      }
      if (resultRepairs.length) record.argument_repairs = [
        ...(Array.isArray(record.argument_repairs) ? record.argument_repairs : []), ...resultRepairs,
      ]
      return JSON.stringify(record, null, 2)
    } catch {
      return resultRepairs.length
        ? JSON.stringify({ result, argument_repairs: resultRepairs }, null, 2) : result
    }
  }
  markStepTiming('executor.normalization_completed_offset_ms')
  const principalRefusal = async () => {
    const taskRefusal = taskReadPrincipalRefusal({ readSurface: input.runtime?.readSurface,
      userId: input.userId, toolName: input.toolName })
    if (taskRefusal) {
      await input.runtime?.recordMissingReadPrincipal?.(taskRefusal)
      return policyDeniedError(taskRefusal)
    }
    return timeStepAwait('executor.mail_authority_ms', () => principalMailRefusal(input, db))
  }
  if (!localRead) {
    const refusal = await principalRefusal()
    if (refusal) return withIdentifierEvidence(refusal)
  }
  let parsed = schema.safeParse(input.payload)
  if (!parsed.success && input.toolName === 'chat_message_create' &&
      input.payload !== null && typeof input.payload === 'object' && !Array.isArray(input.payload) &&
      parsed.error.issues.every(issue => issue.code === 'unrecognized_keys' && issue.path.length === 0)) {
    const removed = [...new Set(parsed.error.issues.flatMap(issue =>
      issue.code === 'unrecognized_keys' ? issue.keys : []))].sort()
    const omitted = new Set(removed)
    const reply = Object.fromEntries(Object.entries(input.payload).filter(([key]) => !omitted.has(key)))
    // Re-run the complete execution contract; do not coerce known fields, unwrap nested
    // errors, invent reply text or bypass any later authority/presentation validation.
    const recovered = schema.safeParse(reply)
    if (recovered.success) {
      input = { ...input, payload: reply }
      parsed = recovered
      const repair = { kind: 'chat_reply_undeclared_fields_removed',
        detail: `Removed undeclared top-level chat_message_create fields: ${removed.join(', ')}. Declared reply fields were retained; removed values were not stored in the message.` }
      argumentRepairs.push(repair)
      resultRepairs.push(repair)
      await input.runtime?.recordArgumentRepairs?.(argumentRepairs)
    }
  }
  if (input.toolName === 'chat_message_create' && input.payload !== null &&
      typeof input.payload === 'object' && !Array.isArray(input.payload) &&
      typeof input.payload.content === 'string' &&
      (input.payload.details === undefined || typeof input.payload.details === 'string')) {
    const repaired = splitTrailingChatReplyDetails(input.payload.content, input.payload.details)
    if (repaired.relocated) {
      const reply = { ...input.payload, content: repaired.content, details: repaired.details }
      const recovered = schema.safeParse(reply)
      if (recovered.success) {
        input = { ...input, payload: reply }
        parsed = recovered
        argumentRepairs.push({ kind: 'chat_reply_details_relocated',
          detail: 'Moved the trailing legacy details envelope from reply content into the structured details field; all reply text was retained.' })
        await input.runtime?.recordArgumentRepairs?.(argumentRepairs)
      }
    }
  }
  if (!parsed.success && input.toolName === 'artifact_create' &&
      input.payload !== null && typeof input.payload === 'object' && !Array.isArray(input.payload) &&
      typeof input.payload.audit_message === 'string' &&
      parsed.error.issues.every(issue => issue.code === 'unrecognized_keys' && issue.path.length === 0 &&
        issue.keys.length === 1 && issue.keys[0] === 'audit_message')) {
    const artifact = { ...input.payload }
    delete artifact.audit_message
    // One known envelope correction only: retain every authored/identity field and re-run
    // the complete strict contract. Provider-truncated calls are refused by the loop before
    // executor dispatch; this cannot supply missing arguments or rescue another invalid field.
    const recovered = schema.safeParse(artifact)
    if (recovered.success) {
      input = { ...input, payload: artifact }
      parsed = recovered
      const repair = { kind: 'artifact_create_audit_message_removed',
        detail: 'angepasst: Removed undeclared top-level artifact_create key audit_message; declared source and identity fields were unchanged. The removed value was not stored in the artifact.' }
      // resultRepairs aliases this array. Record the actual correction exactly once.
      argumentRepairs.push(repair)
      await input.runtime?.recordArgumentRepairs?.(argumentRepairs)
    }
  }
  await repairLog.deterministic(journalIdentityPayload, input.payload, argumentRepairs,
    parsed.success, Date.now() - normalizationStartedAt)
  // An owner approved the stored call, never a later model/schema repair of it.
  if (approvalReplay && !parsed.success) return approvedArgumentsChanged()
  markStepTiming('executor.schema_completed_offset_ms')
  if (!parsed.success) {
    // A loop-expanded workspace leaf already selected its strict domain contract. Diagnose
    // that leaf instead of merging unrelated single/batch union errors at the root. Successful
    // dispatch still uses the full execution parse above, including display-field stripping.
    const diagnostic = normalizationSchema === schema ? parsed : normalizationSchema.safeParse(input.payload)
    const issues = toolArgumentDiagnosticIssues(diagnostic.success ? parsed.error.issues : diagnostic.error.issues, input.payload)
    const firstIssue = issues[0]
    const issueField =
      firstIssue && Array.isArray(firstIssue.path) && typeof firstIssue.path[0] === 'string'
        ? String(firstIssue.path[0])
        : undefined
    const issueMessage = firstIssue?.message ?? parsed.error.message
    if (issueMessage.includes('appears to contain multiple entities') && issueField) {
      return withIdentifierEvidence(multiEntityLookupError(issueField))
    }
    const draftAliasDiagnostics = input.toolName === 'email_draft_create'
      ? argumentRepairs.filter(repair => repair.kind === 'email_draft_recipient_alias_rejected' || repair.kind === 'email_draft_body_alias_rejected')
        .map(repair => repair.detail).join(' ')
      : ''
    const workspace = input.toolName === 'workspace_read' && input.payload.operation !== 'data.query' &&
      ('reads' in input.payload || 'domain' in input.payload)
    const projection = workspace ? null : shownArguments(z.toJSONSchema(normalizationSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>)
    const descriptions = issues.map(issue => projection
      ? describeArgumentIssue(issue, projection, input) : describeWorkspaceReadIssue(issue, input))
    const visibleResult = withIdentifierEvidence(validationError((draftAliasDiagnostics ? draftAliasDiagnostics + ' ' : '') +
      [...new Set(descriptions)].join(' '), {
        argument_refusal: true,
        ...(issueField ? { field: issueField } : {}),
        ...(invalidIdentifierPaths(issues).length ? { model_visible_identifier_candidates: candidates } : {}),
      }))
    if (input.runtime?.toolCallId) {
      try {
        input.runtime.recordSchemaValidationCarrier?.({
          schema: 'sara.schema-validation-carrier.v1',
          toolCallId: input.runtime.toolCallId, toolName: input.toolName,
          payloadJson: JSON.stringify(input.payload), result: visibleResult,
        })
      } catch { /* Receipt observers cannot alter the canonical rejection. */ }
    }
    return visibleResult
  }

  if (localRead) {
    // At this point all turn-local headings have been resolved. Never guess which task an unknown number names.
    const { domain, read_mode, record_ref } = parsed.data as Record<string, unknown>
    if (domain === 'task' && read_mode === 'detail' && typeof record_ref === 'string' && /^(?:\d+|\[\d+\])$/.test(record_ref))
      return withIdentifierEvidence(validationError('Copy the exact sign from the task list into record_ref because this number does not identify a single task.', { field: 'record_ref' }))
    const refusal = await executorAdmission(admissionInput, db, approvalReplay) ?? await principalRefusal()
    if (refusal) return withIdentifierEvidence(refusal)
  }

  if (approvalReplay && (!isApprovedProactiveCall(input) ||
      !isApprovedProactiveCall({ ...input, payload: JSON.parse(JSON.stringify(parsed.data)) }))) return approvedArgumentsChanged()

  // Resolve current settings only for durable B ancestry, after the existing admission,
  // freshness, budget and argument checks, before any domain handler can write.
  const policyInput = { ...input, payload: parsed.data }
  const currentOrigin = readProactiveOperationBindings(db, policyInput)
  const sendRefusal = await proactiveSendRefusal(db, policyInput, currentOrigin)
  if (sendRefusal) return sendRefusal
  // Without a Proactive origin the send check has awaited nothing else, so the same answer holds for the next check.
  // With one it may have read events or connections meanwhile: then the origin and its settings are read again.
  const hasOrigin = (await currentOrigin).length > 0
  // Routine marks check the same autonomy policy after validating the exact run and target.
  const autonomyRefusal = !hasOrigin || input.toolName === ROUTINE_MARK_DELETE || input.toolName === 'request_user_approval'
    ? null : await proactiveAutonomyRefusal(db, policyInput)
  if (autonomyRefusal) return autonomyRefusal

  const returnHandledResult = (result: string): string => {
    const visibleResult = rememberRecordChangeReferences(asStored(input, '').input, withIdentifierEvidence(result), receivedAt)
    if (input.toolName !== 'get_my_capabilities' || !input.runtime?.toolCallId) {
      return visibleResult
    }
    try {
      input.runtime.recordGetMyCapabilitiesCarrier?.({
        schema: 'sara.get-my-capabilities-carrier.v1',
        toolCallId: input.runtime.toolCallId,
        payloadJson: JSON.stringify(input.payload),
        result: visibleResult,
      })
    } catch {
      // A receipt observer cannot change the canonical tool result.
    }
    return visibleResult
  }

  try {
    const context: CanonicalAgentExecutorContext = {
      input,
      db,
      parsed: { data: parsed.data },
      journalIdentityPayload,
      journalIdentityKey,
      ...(argumentRepairs.length ? { argumentRepairs } : {}),
    }

    // The agent's own subtask/result writes carry a proof of the content they left.
    const runtime = input.runtime
    const dispatchContext = {
      ...getDatabaseTenantContext(),
      canonicalAgentOperation: runtime && !approvalReplay ? {
        tenantId: input.tenantId, userId: input.userId ?? null, agentId: input.agentId,
        sessionId: runtime.sessionId, runId: runtime.runId,
        threadId: runtime.chatThreadId ?? null, turnId: runtime.chatTurnId ?? null,
        leaseOwner: runtime.runLeaseOwner ?? null, leaseGeneration: runtime.runLeaseGeneration ?? null,
      } : null,
    }
    const result = await withApprovedProactiveDispatch(input, () => runWithDatabaseTenantContext(dispatchContext, () => withPrincipalMailOutputAudit(input, db, () => withContentProof(input, db, async () => {
      await preflightDataChangeObservations(db, input)
      // Refresh after the authorization/schema awaits, at the dispatch boundary. Name-miss
      // handlers only decline ownership; they must not each poll the same run and session.
      await timeStepAwait('executor.dispatch_fence_ms', () => throwIfExecutorRuntimeStopped(input, 'dispatch'))
      markStepTiming('executor.handler_entered_offset_ms')
      if (approvalArgs?.success) {
        const { ChatUserApprovalService } = await import('../../../../services/chat/ChatUserApprovalService')
        try {
          const approval = await new ChatUserApprovalService(db).create(input, approvalArgs.data)
          return JSON.stringify({ status: 'success', ...approval, executed: false })
        } catch (error) {
          if (!(error instanceof OperationError) || error.statusCode >= 500) throw error
          return JSON.stringify({
            status: 'rejected', outcome: 'rejected', error_code: error.code, message: error.message, executed: false,
          })
        }
      }
      const internalWrite = await executePlannerReportCapability(context) ?? await executeSaraInfoCapability(context) ??
        await executeBackgroundStopCapability(context) ?? await executeThoughtCapability(context) ?? await executeRoutineSetState(context) ??
        await executeRoutinePrepareDraft(context) ?? await executeRoutineMarkDelete(context)
      if (internalWrite !== null) {
        markStepTiming('executor.handler_returned_offset_ms')
        await timeStepAwait('executor.return_fence_ms', () => throwIfExecutorRuntimeStopped(input, 'return_success'))
        return internalWrite
      }
      for (const handler of domainHandlers) {
        const handled = await handler(context)
        if (handled !== null) {
          // Retain evidence for an already committed effect even if the following return fence
          // observes a stop. This appends observations; it never authorizes another mutation.
          const kept = asStored(input, handled)
          const observed = await finishDataChangeObservations(db, kept.input, kept.result)
          markStepTiming('executor.handler_returned_offset_ms')
          await timeStepAwait('executor.return_fence_ms', () => throwIfExecutorRuntimeStopped(input, 'return_error'))
          return observed
        }
      }
      return null
    }))))
    if (result === null) return withIdentifierEvidence(validationError(`Unsupported tool ${input.toolName}`))

    // Preserve the session exposure marker; object provenance is owned by its audit transaction.
    recordPrincipalMailRead(input, result)
    // Content another member wrote pauses the principal's mail for the rest of the run.
    await recordForeignContentTaint(input, result, db)
    if (registryEntry?.metadata.side_effects !== false) await rememberOwnChange(input, db, result)
    if (changedByOthers) return returnHandledResult(withForeignChange(result))
    return returnHandledResult(contactBefore ? await withContactChanges(input, db, result, contactBefore) : await withChangedFields(input, db, result, changedFields))
  } catch (error) {
    // The guest bridge owns this typed limit and its continuation.
    if (input.runtime?.sdkCollectionBudget && error instanceof JavaScriptReadLimitError) throw error
    return withIdentifierEvidence(normalizeExecutorError(error))
  }
}
