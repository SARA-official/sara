import { assertDataChangeProvenanceSources } from './dataChangeProvenance'
import { loadsDataChange } from '../tools/schemas'
import { decodeDataChange, dataChangeNativeCalls, dataChangeRejectedCall } from './dataChange'
import { z } from 'zod'
import { coerceSchemaArguments, rememberNormalizationRepairSnapshot } from '../../../ai-runtime/tools/ToolCallNormalizer'
import { CHAT_WORKFLOW_TOOL_NAMES, DATA_CHANGE_EXECUTE_DESCRIPTION, DOCUMENT_QUERY_EXECUTE_DESCRIPTION, getTwoRailChatToolDefinitions } from '../tools/surfaces/chat'
import type { ChatMessage, NativeToolCall } from '../../../ai-runtime/messages/chatTurnTypes'
import type { NativeToolDefinition } from '../../sourceAdapter'
import { CANONICAL_AGENT_CORE_TOOL_NAMES, canonicalAgentCoreToolNames, type ChatToolCatalogVariant } from '../tools/surfaces/resolver'
import { findCanonicalAgentToolRegistryEntry, getCanonicalAgentToolRegistryEntry } from '../tools/registry'
import type { CatalogOperationResolution } from '../tools/executor/capabilityTools'
import { normalizeLegacyToolName } from '../tools/legacy-tool-names'

/** Provider delivery state only. The run's tools/schema hashes remain the authorization pin. */
export const MODEL_REQUESTED_SCHEMA_NAMES = 'model_requested_native_schema_names'
const CORE = new Set<string>(CANONICAL_AGENT_CORE_TOOL_NAMES)
export const CHAT_CAPABILITY_USE = 'capability_use'
export const CHAT_EXECUTE = 'execute'
const ROUTINE_EXECUTE_INSTRUCTION = 'For an explicit request to pause or resume a scheduled routine, find the owned routine with data.query entity=routine and load routine_set_state through get_my_capabilities. Run routine_set_state through execute. When a new or changed scheduled routine would help, load routine_prepare_draft and use execute on your own initiative or at the owner’s request. The owner reviews and approves the draft in the Box. When you identify a reason to retire an owned routine, load routine_mark_delete and use execute on your own initiative. The mark pauses it immediately and the owner decides about deletion in Work/Routines.'

export function isChatExecutionCarrier(name: string): boolean {
  return name === CHAT_CAPABILITY_USE || name === CHAT_EXECUTE
}

export function normalizeProviderToolCallName(call: NativeToolCall): NativeToolCall {
  const name = normalizeLegacyToolName(call.name)
  return name === call.name ? call : { ...call, name }
}

const recordWriterForm = 'Use execute(operation="data.change", arguments={entity, fields, ...}) for contact, company or initiative changes.'
const carrierForm = 'Give an exact operation name and an arguments object, for example execute(operation="calculate", arguments={operation:"arithmetic", expression:"2+2"}).'
const executeForm = (name: string) => 'Call this operation through execute(operation=' + JSON.stringify(name) + ', arguments={...}).'

/** The single carrier admission step, before the canonical payload/write-ahead pipeline. */
export function admitChatExecutionCarrier(call: NativeToolCall, input: {
  authorizedTools: readonly { name: string }[]
  loadedTools: readonly string[]
  executeOffered: boolean
  dataChangeAdmission?: boolean
  codeRunAllowed?: boolean
  recordOperationsOnly?: boolean
  catalogOperations: ReadonlyMap<string, CatalogOperationResolution>
}): NativeToolCall {
  call = normalizeProviderToolCallName(call)
  if (call.validationError) return call
  if (loadsDataChange(call.name) && input.dataChangeAdmission !== true) return { ...call,
    arguments: {}, validationError: { code: 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED',
      message: recordWriterForm } }
  if (findCanonicalAgentToolRegistryEntry(call.name)?.metadata.dispatch === 'execute_only') return { ...call,
    arguments: {}, validationError: { code: 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED',
      message: executeForm(call.name) } }
  if (!isChatExecutionCarrier(call.name)) return call
  const args = decodeExecutionArguments(call.arguments.arguments)
  const operation = missingDataQueryOperation(call.name, call.arguments, args) ? 'data.query'
    : call.name === CHAT_EXECUTE ? call.arguments.operation : call.arguments.tool_name
  // S3 is another input form of the same authorized reader, not another native capability.
  if (call.name === CHAT_EXECUTE && operation === 'code.run') {
    const valid = input.codeRunAllowed === true && input.executeOffered && args !== null &&
      typeof args === 'object' && !Array.isArray(args) && typeof args.source === 'string' &&
      Object.keys(args).every(key => key === 'source')
    return { ...call, name: 'code.run', arguments: valid ? args : {},
      ...(!valid ? { validationError: { code: 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED',
        message: input.codeRunAllowed && input.executeOffered
          ? 'Give only a source string, for example execute(operation="code.run", arguments={source:"return 1"}).'
          : 'Code Mode is unavailable in this run.' } } : {}) }
  }
  const dataQuery = call.name === CHAT_EXECUTE && operation === 'data.query'
  const resolved = dataQuery ? undefined : input.catalogOperations.get(typeof operation === 'string' ? operation : '')
  const target = resolved?.toolName ?? operation
  const name = dataQuery ? 'workspace_read' : typeof target === 'string' ? normalizeLegacyToolName(target) : target
  const executeOnly = typeof name === 'string' && findCanonicalAgentToolRegistryEntry(name)?.metadata.dispatch === 'execute_only'
  const refusal = resolved?.refusal || (
    typeof name !== 'string' || !name || isChatExecutionCarrier(name) ? carrierForm
    : loadsDataChange(name) && input.dataChangeAdmission !== true ? recordWriterForm
    : call.name === CHAT_EXECUTE && !input.executeOffered ? 'Execute is unavailable in this run.'
    : call.name !== CHAT_EXECUTE && (executeOnly || input.recordOperationsOnly && CHAT_WORKFLOW_TOOL_NAMES.some(tool => tool === name))
      ? executeForm(name)
    : !input.authorizedTools.some(tool => tool.name === name)
      ? 'This operation is unavailable here. Check the current inventory with get_my_capabilities().'
    : !input.loadedTools.includes(name)
      ? 'Load this contract with get_my_capabilities(tool_names=' + JSON.stringify([name]) + ', include_schemas=true).'
    : !args ? carrierForm : null)
  return { ...call, name: typeof name === 'string' && !isChatExecutionCarrier(name) ? name : call.name,
    arguments: refusal ? {} : { ...args, ...resolved?.defaults,
      ...(dataQuery ? { operation: 'data.query', domain: args?.entity === 'event' ? 'calendar' : args?.entity } : {}) },
    ...(refusal ? { validationError: { code: 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED', message: refusal } } : {}),
  }
}

/** data.change supplies its own loaded contract; native permissions still decide every command. */
export async function admitChatRecordChangeCarrier(call: NativeToolCall,
  input: Parameters<typeof admitChatExecutionCarrier>[1],
  options: {trustedResults: readonly ChatMessage[]; agentId?: string; timeZone?: string; contactVersion?: number; sourceVersions?: Readonly<Record<string,string>>;
    executeNative: (name: 'crm_contact_enrich_from_mail', args: Record<string, unknown>) => Promise<string>},
): Promise<NativeToolCall[]> {
  if (call.name !== CHAT_EXECUTE || call.arguments.operation !== 'data.change' || call.validationError)
    return [admitChatExecutionCarrier(call, input)]
  if (!input.executeOffered) return [dataChangeRejectedCall(call, new Error('Execute is not offered in this run.'))]
  try {
    const change = decodeDataChange(call.arguments.arguments)
    assertDataChangeProvenanceSources(call.arguments.arguments, options.trustedResults, options.sourceVersions)
    if (change.entity === 'custom_entity_record') {
      // Keep the same existing carrier through durable write-ahead; there is no new native tool.
      // Board creation is the existing authorized internal Board write capability. CoreEngine
      // rechecks membership, type, policy, schema and values before any record mutation.
      if (!input.authorizedTools.some(tool => tool.name === 'board_create')) return [{ ...call,
        arguments: {}, validationError: { code: 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED',
          message: 'Custom record writes are not offered on this run tool surface.' } }]
      return [{ ...call, arguments: { operation: 'data.change', arguments: change } }]
    }
    const native = await dataChangeNativeCalls(call.arguments.arguments, {...options,
      authorize: name => input.authorizedTools.some(tool => tool.name === name)})
    return native.map((operation, index) => admitChatExecutionCarrier({ ...call,
      id: native.length === 1 ? call.id : `${call.id}:change:${index + 1}`,
      arguments: {operation: operation.name, arguments: operation.arguments},
    }, {...input, loadedTools: [...input.loadedTools, operation.name], dataChangeAdmission: true}))
  } catch (error) { return [dataChangeRejectedCall(call, error)] }
}

function firstSentence(description: string): string {
  // WE4 prefixes route writes; retain the existing purpose sentence after that prefix.
  const sentences = description.split(/(?<=[.!?])\s+/u)
  return /\bin Chat use execute operation=data\.change/i.test(sentences[0] ?? '') ? sentences.slice(0, 2).join(' ') : sentences[0]!
}

/** Delivery is fixed; it never grants execution authority. The normal executor checks it afresh. */
export function fixedChatToolSchemas(options: { includeExecute?: boolean; variant?: ChatToolCatalogVariant; surface?: 'classic' | 'two_rail' } = {}): NativeToolDefinition[] {
  if (options.surface === 'two_rail') return [...getTwoRailChatToolDefinitions().map(tool => tool.name === CHAT_EXECUTE
    ? { ...tool, description: tool.description + ' ' + ROUTINE_EXECUTE_INSTRUCTION } : tool),
    getCanonicalAgentToolRegistryEntry('knowledge_remember').definition,
    ...(options.variant==='memory_pass' ? [getCanonicalAgentToolRegistryEntry('memory_commit').definition] : [])]
  return [...canonicalAgentCoreToolNames(options.variant).map(name => {
    const original = getCanonicalAgentToolRegistryEntry(name).definition
    if (name === 'memory_commit' || name === 'request_user_approval') return original
    const description = firstSentence(original.description)
    return { ...original, description: name === 'workspace_read'
      ? `${description} For other listing, counting or selecting of emails, calendar events, tasks, contacts, files, notes, initiatives, companies, chats, product help, activity, Boards or the daily/weekly overview, call execute operation=data.query first.`
      : description }
  }), {
    name: CHAT_CAPABILITY_USE,
    description: 'Use capability (Fähigkeit nutzen). Invoke an exotic tool whose complete schema was loaded with get_my_capabilities. Supply its exact tool_name and schema-conforming arguments. Current permissions and readiness still apply.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['tool_name', 'arguments'],
      properties: { tool_name: { type: 'string' }, arguments: { type: 'object', additionalProperties: true } } },
  }, ...(options.includeExecute === false ? [] : [{
    name: CHAT_EXECUTE,
    description: 'Execute one operation. Supply its exact native tool name or a handle returned by capability search, plus arguments matching its loaded schema. Load an exotic schema with get_my_capabilities before execution. Current permissions and readiness remain authoritative; discovery and schema delivery grant no permission. capability_use is a legacy alias.' + ' ' + DOCUMENT_QUERY_EXECUTE_DESCRIPTION + ' ' + DATA_CHANGE_EXECUTE_DESCRIPTION + ' ' + ROUTINE_EXECUTE_INSTRUCTION,
    inputSchema: { type: 'object', additionalProperties: false, required: ['operation', 'arguments'],
      properties: { operation: { type: 'string' }, arguments: { type: 'object', additionalProperties: true } } },
  }])]
}
const PRIVATE_READ_NOTES_CONTRACT = 'PRIVATE OUTPUT CONTRACT: private_read_notes is optional compaction metadata, not a business argument or prerequisite. Only tools whose schema declares private_read_notes may supply it. If used, exactly one call per response (final included) supplies {reads:[{read_id,sources:[{source_ref,notes}]}]}; other simultaneous supported carriers supply null, all other tools omit the field. Only CURRENT issued MAIN manifest IDs/refs; never content/status_message. Missing/unaccepted notes retain complete authorized originals without a new semantic checkpoint. Runtime strips metadata before business execution/replay; business schema discovery stays unchanged.'

function object(value: unknown): Record<string, any> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : null
}

function decode(value: unknown): Record<string, any> | null {
  if (typeof value !== 'string') return object(value)
  try { return object(JSON.parse(value)) } catch { return null }
}

/** Only canonical, server-provenanced result carriers can restore an accepted selection. */
function acceptedNames(message: ChatMessage, runId: string, sessionId: string,
  completeSelection?: (names: string[]) => string[]): string[] {
  const content = message.content.trim(), whole = decode(content)
  const marker = content.indexOf('Result payload:')
  const carrier = whole ?? ((content.startsWith('[SYSTEM DIAGNOSTIC]:') || content.startsWith('Result payload:')) && marker >= 0
    ? decode(content.slice(marker + 15).trim()) : null)
  const results = carrier?.type === 'tool_result' ? [carrier]
    : carrier?.type === 'tool_results' && Array.isArray(carrier.tool_results) ? carrier.tool_results : []
  return results.flatMap((result: any) => {
    if (result?.tool !== 'get_my_capabilities' || result.status !== 'success') return []
    const value = decode(result.result), request = object(result.payload)
    const activation = value?.native_schema_activation
    const selection = value?.schema_selection
    // A selected contract can span several inventory pages. Only the chat loop that
    // supplies the full definition to MAIN can complete such a selection here.
    const partial = completeSelection && request?.include_schemas === true &&
      activation?.delivery === 'complete_schema_data_in_response_pages' &&
      Array.isArray(activation.accepted_tool_names) && activation.accepted_tool_names.length === 0 &&
      selection?.requested === true && selection.scope === 'exact_tool_names' && value?.pagination?.has_more === true
    const names = partial ? selection.selected_tool_names : activation?.accepted_tool_names
    if (value?.schema !== 'sara.runtime-capability-snapshot.v3' ||
      value.runtime?.agent_session_run_id !== runId || value.runtime?.agent_session_id !== sessionId ||
      !Array.isArray(names) || !names.every((name: unknown) => typeof name === 'string') ||
      !Array.isArray(request?.tool_names) || !request.tool_names.every((name: unknown) => typeof name === 'string') ||
      JSON.stringify([...new Set(request.tool_names.map((name: string) => normalizeLegacyToolName(name.trim()))
        // data.change came beside the others and needs no loading.
        .filter((name: string) => value.beside_operation !== 'data.change' || !loadsDataChange(name)))].sort()) !==
        JSON.stringify([...new Set(names.map(normalizeLegacyToolName))].sort())) return []
    const canonical = names.map(normalizeLegacyToolName)
    return partial && completeSelection ? completeSelection(canonical) : canonical
  })
}

/** Replace only this runtime-owned prefix; keep Broker binding and all other existing additions. */
export function withToolSchemaDirectory(prompt: string | null, priorDirectory: string | null, directory: string): string {
  const current = prompt ?? ''
  const retained = priorDirectory && current.startsWith(priorDirectory)
    ? current.slice(priorDirectory.length).trim() : current
  return [directory, retained].filter(Boolean).join('\n\n')
}

export function projectChatToolSchemas(input: {
  authorizedTools: readonly NativeToolDefinition[]
  persistedNames: unknown
  /** Server-owned native schemas already supplied in this Chat catalog; not an authorization grant. */
  deliveredTools?: readonly NativeToolDefinition[]
  /** Proactive Chat does not receive the implicit fixed-policy contract. */
  proactive?: boolean
  runId: string
  sessionId: string
  trustedResults: readonly ChatMessage[]
  deliverSelectedSchema?: (tool: NativeToolDefinition) => void
}): { tools: NativeToolDefinition[]; requestedNames: string[]; directory: string } {
  const requested = new Set<string>(Array.isArray(input.persistedNames)
    ? input.persistedNames.filter((value): value is string => typeof value === 'string').map(normalizeLegacyToolName) : [])
  for (const tool of input.deliveredTools ?? []) requested.add(normalizeLegacyToolName(tool.name))
  const authorized = new Set(input.authorizedTools.map(tool => tool.name))
  const twoRail = Boolean(input.deliveredTools?.some(tool => tool.name === CHAT_EXECUTE) && !input.deliveredTools?.some(tool => tool.name === CHAT_CAPABILITY_USE))
  // The two-rail fixed policy supplies the complete native read contract before this
  // preflight (including the pre-MAIN read-bundle iteration). Loading never grants authority.
  if (twoRail && !input.proactive && authorized.has('workspace_read')) requested.add('workspace_read')
  const deliver = input.deliverSelectedSchema
  const completeSelection = twoRail && deliver && authorized.has('get_my_capabilities')
    ? (names: string[]) => {
        const selected = input.authorizedTools.filter(tool => names.includes(tool.name) &&
          !requested.has(tool.name) && tool.name !== 'crm_contact_create')
        for (const tool of selected) deliver(tool)
        return selected.map(tool => tool.name)
      }
    : undefined
  for (const message of input.trustedResults) {
    if (message.role === 'user') for (const name of acceptedNames(message, input.runId, input.sessionId, completeSelection)) requested.add(name)
  }
  const requestedNames = [...requested].filter(name => authorized.has(name) && name !== 'crm_contact_create').sort()
  const hasLoader = authorized.has('get_my_capabilities')
  const tools = fixedChatToolSchemas({ surface: twoRail ? 'two_rail' : 'classic', includeExecute: !input.deliveredTools || input.deliveredTools.some(tool => tool.name === CHAT_EXECUTE),
    variant: input.deliveredTools?.some(tool => tool.name === 'memory_commit') ? 'memory_pass' : 'default' })
    .filter(tool => tool.name !== 'request_user_approval' || !input.proactive)
  const directory = twoRail ? [
    '[TOOL SCHEMA DELIVERY; runtime-generated]',
    input.proactive
      ? 'Suchen: get_my_capabilities searches capability descriptions; repeat the same read with page next for further content. Load an exact contract once using include_schemas=true and tool_names. Ausführen: execute(operation, arguments) carries record operations, workflows and knowledge_correct under their loaded contracts. Previously delivered contracts remain in the transcript and are not repeated here. Current run authorization is independent of delivery; blocked tools stay blocked.'
      : 'Suchen: get_my_capabilities searches capability descriptions; repeat the same read with page next for further content. The preflight supplies the complete workspace_read contract once in the fixed policy and loads it when currently authorized; no discovery round is needed for that reader. Load other exact contracts once using include_schemas=true and tool_names. Ausführen: execute(operation, arguments) carries record operations, workflows and knowledge_correct under their loaded contracts. Previously delivered contracts remain in the transcript and are not repeated here. Current run authorization is independent of delivery; blocked tools stay blocked.',
    PRIVATE_READ_NOTES_CONTRACT,
    'Only execute and chat_message_create accept optional private_read_notes in this surface. Missing notes retain complete authorized read originals.',
    JSON.stringify({ loaded_capabilities: requestedNames }),
  ].join('\n') : hasLoader ? [
    '[NATIVE TOOL SCHEMA DELIVERY; runtime-generated]',
    ...(tools.some(tool => tool.name === CHAT_EXECUTE) ? ['Prefer execute(operation, arguments) when offered; capability_use below is its legacy alias. Native names/current catalog handles share admission. Load the exact schema first when needed using returned invocation.load arguments. This carrier adds no raw connector operation.'] : []),
    'Native tools stay fixed per chat; new chats carry classics+capability_use. Tool presence grants no permission. Classic purpose prose in new catalogs is explicitly abridged to first sentences, with the full request_user_approval contract retained. Complete argument descriptions, fields and validation constraints remain. Full descriptions/schemas, including already loaded classics: get_my_capabilities(include_schemas=true, tool_names=[exact catalog names]); repeat the same read with page next for further content. Exotic complete schemas append as messages; invoke loaded exotics through capability_use(tool_name, arguments) when that fixed carrier exists. Legacy chats keep only frozen direct tools. Never add native tools/invent unloaded arguments. Current-turn context owns availability; current authorization/readiness still apply.',
    PRIVATE_READ_NOTES_CONTRACT,
    JSON.stringify({ loaded_capabilities: input.authorizedTools.filter(tool => requested.has(tool.name) && !CORE.has(tool.name) && tool.name !== 'crm_contact_create') }),
  ].join('\n') : '[NATIVE TOOL SCHEMA DELIVERY; runtime-generated]\nThe native list remains fixed classics plus capability_use. The on-demand schema loader is currently not authorized; exotic tools are not loaded or callable through capability_use until the canonical loader is authorized. The current turn catalog still names the authorized capabilities; this loading restriction is not evidence that those capabilities do not exist.\n' + PRIVATE_READ_NOTES_CONTRACT
  return { tools, requestedNames, directory }
}

/** Provider-only runtime metadata. It is not part of any tool's business input or auth hash. */
export function withPrivateReadNotes(tools: readonly NativeToolDefinition[]): NativeToolDefinition[] {
  const twoRail = tools.some(tool => tool.name === CHAT_EXECUTE) && !tools.some(tool => tool.name === CHAT_CAPABILITY_USE)
  const sharedClassicContract = tools.some(tool => tool.name === CHAT_CAPABILITY_USE)
  const source = { type: 'object', additionalProperties: false, required: ['source_ref', 'notes'],
    properties: { source_ref: { type: 'string' }, notes: { type: 'string', minLength: 1 } } }
  const read = { type: 'object', additionalProperties: false, required: ['read_id', 'sources'],
    properties: { read_id: { type: 'string' }, sources: { type: 'array', minItems: 1, items: source } } }
  const projected = tools.map(tool => tool.name === 'memory_commit' || tool.name === 'request_user_approval' ||
    (twoRail && tool.name !== CHAT_EXECUTE && tool.name !== 'chat_message_create') ? tool : ({ ...tool,
    inputSchema: { ...tool.inputSchema,
    properties: { ...(tool.inputSchema.properties as Record<string, unknown>), private_read_notes: {
      type: ['object', 'null'], additionalProperties: false, required: ['reads'], properties: { reads: { type: 'array', minItems: 1, items: read } },
      description: sharedClassicContract
        ? 'Optional private evidence, not a business argument; follow the shared PRIVATE OUTPUT CONTRACT. Missing or unaccepted notes retain complete currently authorized originals.'
        : 'Optional private evidence, not a business argument; follow the request PRIVATE OUTPUT CONTRACT using CURRENT MAIN manifest IDs/refs. Missing or unaccepted notes retain complete currently authorized originals.',
    } },
  } }))
  if (!sharedClassicContract) return projected
  // This identical annotation was repeated on 21 fixed tools. Keep its exact text once in
  // the same native schema delivery; only prose is shared, never a parameter or constraint.
  const descriptions = projected.map(tool => (tool.inputSchema.properties as any)?.status_message?.description)
    .filter((value): value is string => typeof value === 'string')
  const shared = descriptions.find(value => descriptions.filter(other => other === value).length > 1)
  if (!shared || !projected.length) return projected
  return projected.map((tool, index) => {
    const properties = tool.inputSchema.properties as Record<string, any> | undefined
    return { ...tool,
      description: tool.description + (index === 0 ? '\nShared schema annotation @status_message expands verbatim to: ' + shared : ''),
      inputSchema: properties?.status_message?.description === shared ? { ...tool.inputSchema,
        properties: { ...properties, status_message: { ...properties.status_message, description: '@status_message' } },
      } : tool.inputSchema,
    }
  })
}


/** Mechanical envelope repair only: an explicit structured read entity is never a write intent. */
function missingDataQueryOperation(tool: string, payload: Record<string, unknown>, args: Record<string, unknown> | null): boolean {
  return tool === CHAT_EXECUTE && !Object.hasOwn(payload, 'operation') && typeof args?.entity === 'string'
}

/** Same carrier inspection at admission and dispatch; snapshots reach the existing Stage-A log. */
export function chatCarrierArgumentRepairs(wire: { tool: string; payload: Record<string, unknown> } | undefined): Array<{ kind: string; detail: string }> {
  if (!wire || !isChatExecutionCarrier(wire.tool)) return []
  const startedAt = performance.now()
  const decoded = decodeExecutionArguments(wire.payload.arguments)
  if (!decoded) return []
  const receipts: Array<{ kind: string; detail: string }> = []
  if (missingDataQueryOperation(wire.tool, wire.payload, decoded)) {
    const receipt = { kind: 'schema_missing_read_operation', detail: 'Adjusted: Added data.query for the explicit entity read object because execute.operation was absent.' }
    rememberNormalizationRepairSnapshot(receipt, wire.payload,
      { ...wire.payload, operation: 'data.query', arguments: decoded }, performance.now() - startedAt)
    receipts.push(receipt)
  }
  if (typeof wire.payload.arguments === 'string') {
    const receipt = { kind: 'schema_json_form', detail: 'angepasst: Ein vollständig als JSON übergebenes Argumentobjekt wurde verlustfrei eingelesen.' }
    rememberNormalizationRepairSnapshot(receipt, wire.payload.arguments, decoded, performance.now() - startedAt)
    receipts.push(receipt)
  }
  return receipts
}

const executionArgumentObjectSchema = z.object({ payload: z.object({}).passthrough() }).strict()
export function decodeExecutionArguments(value: unknown): Record<string, unknown> | null {
  const normalized = coerceSchemaArguments({ payload: value }, executionArgumentObjectSchema) as { payload: unknown }
  return normalized.payload !== null && typeof normalized.payload === 'object' && !Array.isArray(normalized.payload)
    ? normalized.payload as Record<string, unknown> : null
}
