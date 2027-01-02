import { normalizeLegacyToolName, WorkCaptureTriageResultSchema } from '@sara/contracts'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { parseExactJson } from '../../ai-employees/canonical/runtime/chatToolReceiptModelView'
import { failureInOwnWords } from '../../ai-employees/canonical/runtime/ownFailureSentences'

type JsonObject = Record<string, unknown>
type Scope = { tenantId: string; userId: string; threadId: string; sessionId: string }

export const chatBoundToolResultKeys = [
  'capability_use',
  'code.run',
  'connected_system_operations_list',
  'crm_contact_enrich_from_mail',
  'execute',
  'get_my_capabilities',
  'my_background_work_stop',
  'page',
  'spawn_subprocess',
  'tool_broker_expand',
  'tool_broker_explore',
  'tool_broker_resolve_entity',
  'web_browse',
] as const

const chatBoundToolNames = new Set<string>(chatBoundToolResultKeys.map(normalizeLegacyToolName))

export function isChatBoundToolResult(tool: string, resultStatus: unknown): boolean {
  return resultStatus === 'error' || resultStatus === 'success' && chatBoundToolNames.has(normalizeLegacyToolName(tool))
}

const uuid = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
const unitId = new RegExp(`^${uuid}$`, 'i')
const object = (value: unknown): JsonObject | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : null

function decode(value: unknown): JsonObject | null {
  return object(typeof value === 'string' ? parseExactJson(value)?.value : value)
}

const canonicalExecution = (receipt: JsonObject) =>
  receipt.canonical_receipt === true && ['executed', 'executed_no_effect'].includes(String(receipt.outcome))

async function readCalculation(_db: Kysely<Database>, _scope: Scope, receipt: JsonObject, request: JsonObject | null) {
  const [{ exposedToolSchemas }, { calculateCanonicalAgentValue }, { readSummaryHash }] = await Promise.all([
    import('../../ai-employees/canonical/tools/schemas'),
    import('../../ai-employees/canonical/tools/executor/calculatorTools'),
    import('../../ai-employees/canonical/runtime/readWorkingSummary'),
  ])
  const parsed = exposedToolSchemas.calculate.safeParse(request)
  if (!parsed.success) return false
  try { return readSummaryHash(calculateCanonicalAgentValue(parsed.data)) === readSummaryHash(receipt) }
  catch { return false }
}

const hasId = (receipt: JsonObject) => typeof receipt.id === 'string' && unitId.test(receipt.id)
const hasKnowledgeEntries = (receipt: JsonObject) => Array.isArray(receipt.entries) && receipt.entries.length > 0
const infoSource = new RegExp(`^(?:notification|b_result):${uuid}$`, 'i')
const thoughtNumber = /^T[1-9]\d*$/u
const reportSource = /^planner_report:[\da-f]{64}$/
const recordWriteSource = new RegExp(`^(?:task|person|contact):${uuid}$`, 'i')
const passageSource = new RegExp(`^(?:email_message|asset|chat_message|note):${uuid}$`, 'i')
const draftSource = new RegExp(`^outbound_draft:${uuid}$`, 'i')
const recordWriteReader = {
  accepts: (receipt: JsonObject) => recordWriteSource.test(String(receipt.where ?? receipt.record_ref)) &&
    ['success', 'created', 'updated'].includes(String(receipt.status)),
}
const knowledgeReader = { accepts: hasKnowledgeEntries }

const receiptReaders: Record<string, { accepts(receipt: JsonObject): boolean }> = {
  artifact_create: {
    accepts: receipt => receipt.schema === 'sara.artifact-receipt.v1' &&
      typeof object(receipt.receipt)?.revision_ref === 'string',
  },
  calculate: {
    accepts: receipt => typeof receipt.calculation === 'string' && typeof receipt.rounded === 'string',
  },
  crm_contact_create: recordWriteReader,
  email_draft_create: {
    // Composed receipts may also carry independent research and writing-source context.
    // The draft reader owns the chat-authored card, including its private mailbox and reply.
    accepts: receipt => receipt.authoring_source === 'chat' && receipt.saved === true && receipt.sent === false &&
      typeof receipt.draft_ref === 'string' && draftSource.test(receipt.draft_ref),
  },
  knowledge_correct: knowledgeReader,
  knowledge_remember: knowledgeReader,
  knowledge_retract: knowledgeReader,
  my_topics: {
    accepts: receipt => canonicalExecution(receipt) && typeof receipt.topic === 'string' &&
      thoughtNumber.test(receipt.topic) && (receipt.open_topics === null || Array.isArray(receipt.open_topics)),
  },
  planner_report: {
    accepts: receipt => canonicalExecution(receipt) && typeof receipt.id === 'string',
  },
  routine_prepare_draft: {
    accepts: receipt => canonicalExecution(receipt) && hasId(receipt) && typeof receipt.source_ref === 'string',
  },
  task_create: recordWriteReader,
  task_update: recordWriteReader,
  user_info_send: {
    accepts: receipt => canonicalExecution(receipt) && typeof receipt.where === 'string' &&
      infoSource.test(receipt.where) && receipt.id === receipt.where.split(':')[1],
  },
}

export const compactedToolReceiptKeys = Object.keys(receiptReaders)

interface CompactedToolReceipt {
  raw: string
  receipt: unknown
  read(db: Kysely<Database>, scope: Scope, request: JsonObject | null): Promise<boolean>
}

/** Use the exact bytes for the handle, even for receipts stored as a nested JSON object. */
export function compactedToolReceipt(tool: string, resultJson: unknown, resultStatus: string | null, stepId?: string): CompactedToolReceipt | null {
  const stored = object(resultJson)
  const persistence = object(stored?.persistence)
  const omitted = persistence?.omitted_fields
  if (persistence?.reason === 'step_result_budget_exceeded' &&
      (!Array.isArray(omitted) || omitted.length !== 1 || omitted[0] !== 'runtime_timings')) return null

  const key = normalizeLegacyToolName(tool)
  const value = stored?.tool_result
  if (value === undefined) return null
  const raw = typeof value === 'string' ? value : JSON.stringify(value)
  if (raw === undefined) return null
  const bound = isChatBoundToolResult(key, resultStatus)
  let receipt: unknown = value
  if (bound) {
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value)
        if (JSON.stringify(parsed) === raw) receipt = parsed
      } catch { /* The output is plain text. */ }
    }
  } else {
    if (!Object.hasOwn(receiptReaders, key)) return null
    const decoded = decode(value)
    if (!decoded || decoded.partial === true || decoded.error_code || decoded.status === 'partial' ||
        !receiptReaders[key]!.accepts(decoded)) return null
    receipt = decoded
  }
  return {
    receipt,
    raw,
    read: (db, scope, request) => authorizeStoredStep(db, scope, key, resultStatus, stored!, request, stepId),
  }
}

export async function authorizeStoredStep(db: Kysely<Database>, scope: Scope, key: string, resultStatus: string | null,
  stored: JsonObject, request: JsonObject | null, stepId?: string) {
  const value = stored.tool_result
  const bound = isChatBoundToolResult(key, resultStatus)
  if (key === 'code.run') {
    if (!stepId) return false
    const { checkedReceiptSteps } = await import('../../ai-employees/canonical/runtime/chatCompactionLookup')
    return checkedReceiptSteps(db, { ...scope, sourceEntityType: 'chat_thread', conversationId: scope.threadId }, [stepId])
  }
  const id = stepId ?? 'single'
  const { sources, special, verified } = await compactedStepSources(db, scope, [{
    id, tool_key: key, input_json: request, result_status: resultStatus, result_json: stored,
  }], new Map(), true)
  const refs = sources.get(id)
  if (!refs) return false
  if (bound && Array.isArray(decode(decode(value)?.result)?.records)) {
    const { authorizeStoredReadResultSources } = await import('../../ai-employees/canonical/runtime/readWorkingSummary')
    if (await authorizeStoredReadResultSources(db, scope, { tool: key, request: request ?? {}, original: decode(value) }) !== true) return false
  }
  if (!refs.size) return verified.has(id)
  const { isChatThreadTenantVisible } = await import('../../ai-employees/canonical/tools/executor/shared')
  const shared = await isChatThreadTenantVisible({ db, input: { tenantId: scope.tenantId, runtime: { chatThreadId: scope.threadId } } })
  const { openOriginalSources, checkedReceiptSteps } = await import('../../ai-employees/canonical/runtime/chatCompactionLookup')
  const needed = new Set([...refs].filter(ref => !special.has(ref)))
  const chat = { ...scope, sourceEntityType: 'chat_thread' as const, conversationId: scope.threadId }
  const steps = [...needed].filter(ref => ref.startsWith('agent_session_step:'))
  if (steps.length) {
    if (!await checkedReceiptSteps(db, chat, steps.map(ref => ref.slice(19)))) return false
    for (const step of steps) needed.delete(step)
  }
  const open = needed.size ? await openOriginalSources(db, chat, needed, !shared) : new Set<string>()
  return refs.size > 0 && [...refs].every(ref => special.has(ref) || steps.includes(ref) || open.has(ref))
}

export function authorizeCompactedToolReceipt(
  db: Kysely<Database>, scope: Scope, candidate: CompactedToolReceipt, request: unknown,
) {
  return candidate.read(db, scope, decode(request))
}

type HistoricalStep = { id: string | null; tool_key: string | null; result_status: string | null
  result_json: JsonObject | null; input_json: unknown; run_id?: string; answer?: string | null; memory_pass?: boolean | null }

// Canonical names only. A bare id is meaningful only in the schema that issued it.
// Tools absent here and in receiptReaders cannot vouch for a historical result.
const resultKinds: Record<string, string> = {
  contacts_read: 'contact', crm_contact_read: 'contact', crm_contact_lookup_one: 'contact',
  crm_contact_lookup_many: 'contact', crm_contact_search: 'contact', crm_contact_search_text: 'contact',
  crm_contact_update: 'contact', crm_contact_merge: 'contact', crm_contact_trash: 'contact',
  crm_contact_photo_candidates: 'contact', crm_contact_photo_set: 'contact',
  company_create: 'company', company_lookup_one: 'company', company_update: 'company',
  initiative_lookup_one: 'initiative', initiative_create: 'initiative', initiative_update: 'initiative',
  initiative_deliverable_lookup_one: 'initiative_deliverable',
  calendar_event_cancel: 'calendar_event', calendar_event_create: 'calendar_event',
  calendar_event_lookup_many: 'calendar_event', calendar_event_lookup_one: 'calendar_event',
  calendar_event_update: 'calendar_event', calendar_account_list: 'integration_account',
  email_message_read: 'email_message', email_message_search: 'email_message',
  email_message_lookup_many: 'email_message', email_message_lookup_one: 'email_message',
  email_message_search_text: 'email_message', email_retrieval_search: 'email_message',
  email_read_thread: 'email_thread', email_thread_read: 'email_thread', email_thread_lookup_one: 'email_thread',
  email_thread_search: 'email_thread', email_search_threads: 'email_thread',
  email_thread_lookup_many: 'email_thread', email_thread_search_text: 'email_thread',
  document_find: 'asset', document_lookup_one: 'asset', document_text_read: 'asset',
  document_text_extract: 'asset', document_text_search: 'asset', document_place: 'asset',
  board_create: 'board', board_field_archive: 'record_type', board_field_create: 'record_type',
  note_create: 'note', note_append: 'note', note_lookup_one: 'note',
  task_delete: 'task', task_lookup_one: 'task', task_status_move: 'task', task_delegate_employee: 'task',
  task_comment_create: 'task', task_result_create: 'task', task_result_finalize: 'task', task_result_update: 'task',
  task_subtask_complete: 'task', task_subtask_create: 'task', task_subtask_update: 'task',
  tasks_comment_create: 'task', tasks_interaction_ask_human: 'task', tasks_interaction_wait_for_dependency: 'task',
  tasks_move_status: 'task', tasks_result_create: 'task', tasks_result_finalize: 'task', tasks_result_update: 'task',
  tasks_subtask_create: 'task', tasks_subtask_update: 'task', 'tasks.comment.create': 'task', 'tasks.move_status': 'task',
  'tasks.result.create': 'task', 'tasks.result.update': 'task', 'tasks.result.validate': 'task',
  'tasks.subtask.assign': 'task', 'tasks.subtask.complete': 'task', 'tasks.subtask.create': 'task', 'tasks.subtask.start': 'task',
  ask_user_question: 'task', person_question_ask: 'task', task_wait: 'task',
  routine_mark_delete: 'routine', routine_set_state: 'routine', project_work_read: 'project',
}
const pages = new Set(['workspace_read', 'workspace.read', 'connected_system_read', 'connected_result_read', 'capability_use', 'page', 'opportunity_research'])
const catalogues = new Set(['get_my_capabilities', 'connected_system_operations_list'])
const addressed = new Set(['execute', 'connected_record_find', 'my_background_work_stop', 'helper_run_start',
  'presentation_create', 'audio_presentation_create', 'presentation_revise', 'team_work_discover',
  'source_summary_create', 'employee_hidden_work_create', 'research_result_submit', 'pending_proposals_read',
  'known_item_lookup_one', 'known_item_lookup_many', 'source_chain_trace', 'evidence_research_status_read',
  'evidence_report_create', 'evidence_research_start', 'document_facts_read', 'item_relationships_read'])
const web = new Set(['web_browse', 'web_page_read', 'web_search'])
const idFields: Record<string, string> = {
  draft_id: 'outbound_draft', contactId: 'contact', contact_id: 'contact', unit_id: 'atomic_unit',
  task_id: 'task', task_ids: 'task', asset_id: 'asset', source_message_id: 'chat_message', email_message_id: 'email_message',
  company_id: 'company', note_id: 'note', initiative_id: 'initiative', project_id: 'project',
  target_contact_id: 'contact', source_contact_ids: 'contact', message_ids: 'email_message',
  board_id: 'board', routine_id: 'routine', event_id: 'calendar_event', asset_version_id: 'asset_version',
}
const nestedKinds: Record<string, string> = {
  contact: 'contact', company: 'company', task: 'task', asset: 'asset', initiative: 'initiative', note: 'note',
  thread: 'email_thread', messages: 'email_message', event: 'calendar_event', events: 'calendar_event',
}
const domains: Record<string, string> = {
  contact: 'contact', contacts: 'contact', tasks: 'task', task: 'task', company: 'company', companies: 'company',
  notes: 'note', note: 'note', email: 'email_message', mail: 'email_message', calendar: 'calendar_event',
  documents: 'asset', knowledge: 'atomic_unit', chat: 'chat_message', projects: 'project',
}

function field(table: Record<string, string>, name: string) {
  return Object.hasOwn(table, name) ? table[name] : undefined
}

export function recordAddress(row: JsonObject, kind?: string): string | undefined {
  // A binding names its record itself. Its kind can be a short word for the read, never a type of record.
  if (typeof row.canonical_ref === 'string') return row.canonical_ref.replace(/^entity_type:/, 'record_type:')
  // A passage of a mail body has an id and a kind of its own and is no record. The mail around it is checked.
  if (typeof row.start_char === 'number' && typeof row.end_char === 'number') return
  const ref = row.ref ?? row.record_ref ?? object(row.read)?.record_ref ?? row.topic
  if (typeof ref === 'string' && (/^[a-z_]+:[\da-f-]{36}$/i.test(ref) || reportSource.test(ref) || thoughtNumber.test(ref))) return ref
  const type = row.object_type ?? row.record_type ?? row.kind ?? row.type
  const name = typeof type === 'string' && /^[a-z_]+$/.test(type) ? type : kind
  if (name && hasId(row)) return name + ':' + row.id
}

/** Walk every nested object, including records in arrays and encoded page envelopes. */
export function embeddedSources(value: unknown, refs: Set<string>, kind?: string) {
  if (Array.isArray(value)) { value.forEach(item => embeddedSources(item, refs, kind)); return }
  const row = object(value)
  if (!row) return
  const address = recordAddress(row, kind)
  if (address) refs.add(address)
  for (const [key, child] of Object.entries(row)) {
    if (key === 'canonical_ref') continue
    // The search returns a passage with the mail or file it was cut from. It is readable exactly when that one is.
    if (key === 'chunk_ref' && typeof row.source_ref === 'string' && passageSource.test(row.source_ref)) continue
    const inner = field(nestedKinds, key) ?? (['items', 'records', 'results', 'result', 'matches', 'candidates'].includes(key) ? kind : undefined)
    if (typeof child === 'object') embeddedSources(child, refs, inner)
    if (key === 'result' && typeof child === 'string') embeddedSources(decode(child), refs, inner)
    const type = field(idFields, key) ?? (key === 'message_id' && kind === 'email_message' ? kind :
      key === 'thread_id' && kind === 'email_thread' ? kind : undefined)
    for (const item of Array.isArray(child) ? child : [child]) {
      if (typeof item !== 'string') continue
      if ((key === 'taskRef' || /(?:^|_)(?:refs?|where)$/.test(key)) && /^[a-z_]+:[0-9a-f-]{36}$/i.test(item)) refs.add(item)
      if (type && unitId.test(item)) refs.add(type + ':' + item)
    }
  }
}

function inspectResult(key: string, value: unknown, input: JsonObject | null, refs: Set<string>) {
  const result = object(value)
  const kind = field(resultKinds, key)
  if (key === 'project_work_read') {
    // SaraWorkReader renders an order as Markdown with its address in /tasks.
    const text = typeof result?.content === 'string' ? result.content : ''
    for (const match of text.matchAll(new RegExp('[?&](board|task|topic)=(' + uuid + ')', 'gi')))
      refs.add((match[1] === 'board' ? 'task_board' : match[1]) + ':' + match[2])
    if ([...refs].some(ref => ref.startsWith('task:'))) return 'bound'
  }
  if (web.has(key)) {
    // Bind the actual public location, never a URL mentioned in the page body.
    const urls = key === 'web_search' && Array.isArray(result?.results)
      ? result.results.map(item => object(item)?.url)
      : [result?.requested_url ?? result?.url ?? input?.url ?? object(input?.arguments)?.url]
    if (!urls.length || urls.some(url => typeof url !== 'string' || !/^https?:\/\//.test(url))) return
    const requested = input?.url ?? object(input?.arguments)?.url
    for (const url of urls) {
      // The public reader serializes an origin with a trailing slash. The
      // stored normalized request is the lookup key, including its original spelling.
      try {
        refs.add(key !== 'web_search' && typeof requested === 'string' &&
          new URL(requested).href === new URL(String(url)).href ? requested : String(url))
      } catch { return }
    }
    embeddedSources(result, refs)
    return 'bound'
  }
  if (key === 'connected_record_find' && Array.isArray(result?.providers) && result.providers.length) {
    // All addressed providers returned a real empty page. Failure text is not an empty page.
    if (result.providers.every(provider => {
      const row = object(provider)
      const records = object(row?.result)?.records
      return !row?.error && Array.isArray(records) && !records.length
    })) return 'intrinsic'
  }
  if (catalogues.has(key)) {
    // The inventory describes this run's own tools, not retrieved records.
    if (!(key === 'get_my_capabilities'
      ? Array.isArray(result?.tools) || Array.isArray(object(result?.tools)?.available) ||
        result?.schema === 'sara.capability-search.v1' && Array.isArray(result.entries) ||
        result?.operation === 'data.change' && result.invocation === 'execute' && result.loaded === true && typeof result.contract === 'string'
      : Array.isArray(result?.capabilities))) return
    return 'intrinsic'
  }
  // The actual answer is checked separately. This receipt only acknowledges delivery.
  if (key === 'chat_message_create' && (value == null || result?.delivered === true)) return 'intrinsic'
  if (pages.has(key)) {
    const page = decode(result?.result) ?? result
    const domain = input?.domain ?? object(page?.intent)?.domain
    const rowKind = typeof domain === 'string' ? field(domains, domain) : undefined
    const own = new Set<string>()
    embeddedSources(value, own, rowKind)
    for (const ref of own) refs.add(ref)
    if (Array.isArray(page?.records)) {
      // A checked empty page has no record to re-authorize.
      if (!page.records.length) {
        if (page.content || page.summary || page.text || page.body || result?.content || result?.summary || result?.text || result?.body) return
        return 'intrinsic'
      }
      if (page.records.some(raw => {
        const row = object(raw)
        if (!row) return true
        const local = new Set<string>()
        embeddedSources(row, local, rowKind)
        return !local.size || hasId(row) && !recordAddress(row, rowKind)
      })) refs.add('unconfirmed_record')
    }
    return own.size || refs.has('unconfirmed_record') ? 'bound' : undefined
  }
  if (!kind && !addressed.has(key)) return
  const own = new Set<string>()
  embeddedSources(value, own, kind)
  for (const ref of own) refs.add(ref)
  if (own.size || kind && [...refs].some(ref => ref.startsWith(kind + ':'))) return 'bound'
}

/** Which page of the person's own background work this is. The reader names it, never the request. */
export function backgroundShape(value: unknown): string | undefined {
  const result = decode(value)
  const page = decode(result?.result) ?? result
  return /^my_background_work\.([a-z]+)$/.exec(String(object(page?.read_adapter_meta)?.query_shape))?.[1]
}

/** The state, the topic stops and the register of the own background work carry no address, and the row of an action
 * names a step without giving its content. Their reader asks for the person's own binding, so the check asks for it too.
 * A record that such a row names keeps its own check. */
function ownBackgroundSources(value: unknown, refs: Set<string>) {
  const shape = backgroundShape(value)
  if (shape === 'status' || shape === 'stops' || shape === 'responsibility') {
    if (refs.delete('unconfirmed_record')) refs.add('own_background_work')
  } else if (shape === 'actions') for (const ref of [...refs]) if (ref.startsWith('agent_session_step:')) {
    refs.delete(ref)
    refs.add('background_action:' + ref.slice(19))
  }
}

/** Collect the same receipt checks as the single-result reader, once per disclosure.
 * A missing step in the result means neither its request nor its reply can be disclosed.
 * The caller resolves the union of the returned dependencies with the other chat sources. */
export async function compactedStepSources(db: Kysely<Database>, scope: Scope, rows: readonly HistoricalStep[],
  proofs: ReadonlyMap<string, { sourceRefs: readonly string[] }>, chat: boolean) {
  const sources = new Map<string, Set<string>>()
  const entries: { step: string; entry: JsonObject }[] = []
  const topics = new Map<string, JsonObject>(), reports = new Map<string, string>()
  const captures = new Map<string, JsonObject>()
  const special = new Set<string>()
  const verified = new Set<string>()
  const cards: { step: string; run: string; revision: string; artifact: string }[] = []
  // The steps admitted by the card of their artifact, with its revision.
  const shownCards = new Map<string, string>()
  // The records quoted in the saved entries of a step. Its check asked them too.
  const quoted = new Map<string, string[]>()
  for (const row of rows) {
    if (!row.id || !row.tool_key || row.memory_pass) continue
    const id = row.id, key = normalizeLegacyToolName(row.tool_key)
    const raw = row.result_json?.tool_result
    let value = raw
    if (typeof raw === 'string') {
      try { value = JSON.parse(raw) } catch { /* Plain text has no self-authenticating address. */ }
    }
    const result = object(value)
    const refs = new Set(proofs.get(id)?.sourceRefs)
    if (key !== 'code.run') embeddedSources(row.input_json, refs, field(resultKinds, key))
    const ended = row.result_status === 'success' || row.result_status === 'error'
    if (row.result_status === 'error' && failureInOwnWords(decode(row.input_json), result ?? undefined)) {
      // No source was read. What the call itself names is checked like any other source.
      verified.add(id)
    } else if (ended && key === 'code.run' && chat && proofs.has(id)) {
      // A failed program can tell what it had read. The same receipt of its reads decides as for a finished one.
      verified.add(id)
    } else if (row.result_status === 'error') {
      // A diagnostic may quote unrelated content. A request binding alone is
      // never proof for it, nor does a code authenticate free-form prose.
      const body = new Set<string>()
      embeddedSources(result, body)
      if (!result || !body.size || result.message != null || result.what_went_wrong != null) continue
      for (const ref of body) refs.add(ref)
    } else if (row.result_status !== 'success') continue
    // A stored host receipt also proves a computation that read no records. Without one nothing of a program is shown.
    else if (key === 'code.run') continue
    else if (Object.hasOwn(receiptReaders, key)) {
      const candidate = compactedToolReceipt(key, row.result_json, row.result_status)
      if (!candidate || !result) continue
      const reader = receiptReaders[key]!
      if (reader === knowledgeReader) {
        for (const entry of result.entries as unknown[]) entries.push({ step: id, entry: object(entry) ?? {} })
      } else if (reader === recordWriteReader) {
        refs.add(String(result.where ?? result.record_ref))
        const bindings = object(result.record_change_references)?.bindings
        if (Array.isArray(bindings)) for (const binding of bindings) refs.add(String(object(binding)?.canonical_ref))
      } else if (key === 'my_topics') {
        topics.set(id, result)
        refs.add(String(result.topic))
        if (Array.isArray(result.open_topics)) for (const item of result.open_topics) {
          const entry = object(item)
          if (typeof entry?.title !== 'string' || !thoughtNumber.test(String(entry.topic))) {
            refs.add('invalid_topic')
          } else refs.add(String(entry.topic))
        }
        const reply = object(result.reply_to_origin)
        if (reply?.status === 'delivered') refs.add('chat_message:' + reply.message_id)
        if (Array.isArray(result.finding_results)) for (const finding of result.finding_results) {
          const entry = object(finding)
          if (entry?.status === 'saved') entries.push({ step: id, entry })
        }
      } else if (key === 'planner_report') reports.set(id, String(result.id))
      else if (key === 'routine_prepare_draft') captures.set(id, result)
      else if (key === 'email_draft_create') refs.add(String(result.draft_ref))
      else if (key === 'artifact_create') {
        const artifact = object(result.receipt)
        const revision = String(artifact?.revision_ref).replace(/^artifact_revision:/, '')
        if (!unitId.test(revision)) continue
        refs.add('artifact_revision:' + revision)
        if (row.run_id && typeof artifact?.artifact_ref === 'string')
          cards.push({ step: id, run: row.run_id, revision, artifact: artifact.artifact_ref })
      } else if (key === 'user_info_send') refs.add(String(result.where))
      else if (key !== 'calculate' || !await readCalculation(db, scope, result, decode(row.input_json))) continue
      else verified.add(id)
    } else if (key === 'crm_contact_enrich_from_mail') {
      if (!result?.contactId || !Array.isArray(result.examinedMailIds)) continue
      refs.add('contact:' + result.contactId)
      for (const mail of result.examinedMailIds) refs.add('email_message:' + mail)
    } else if (key === 'memory_commit' && Array.isArray(result?.entries)) {
      // A completed empty pass with no proposals is an empty page, not a stored fact.
      if (!result.entries.length) {
        const requested = object(row.input_json)?.entries
        if (object(result.pass)?.status !== 'completed' || !Array.isArray(requested) || requested.length ||
            [result.proposals, result.relation_outcomes, result.neighbor_judgments].some(items =>
              !Array.isArray(items) || items.length)) continue
        verified.add(id)
      }
      for (const entry of result.entries) entries.push({ step: id, entry: object(entry) ?? {} })
    } else {
      const status = inspectResult(key, value, decode(row.input_json), refs)
      if (!status && !(pages.has(key) && proofs.get(id)?.sourceRefs.length)) continue
      if (key === 'chat_message_create' && !row.answer) continue
      if (key === 'chat_message_create') refs.add('chat_message:' + row.answer)
      if (status === 'intrinsic') verified.add(id)
    }
    // recordChangeReferences binds the read itself as a continuation handle.
    // The selected server row already proves this exact step, never a different one.
    if (pages.has(key)) {
      refs.delete('chat_read_result_step:' + id)
      ownBackgroundSources(value, refs)
    }
    sources.set(id, refs)
  }
  if (cards.length) {
    // An editable artifact can have a card and no rendered outputs. Check that
    // exact owner card, as in chat delivery. Exports keep their file checks.
    const { sql } = await import('kysely')
    const { everyObjectType } = await import('../../db/repositories/objectRef')
    const { rows } = await sql<{ step: string; revision: string }>`
      SELECT c.step::text, c.revision::text FROM jsonb_to_recordset(${JSON.stringify(cards)}::jsonb)
        c(step uuid, run uuid, revision uuid, artifact text)
      JOIN artifact_revision r ON r.tenant_id=${scope.tenantId}::uuid AND r.id=c.revision
        AND r.causative_step_id=c.step AND r.causative_session_id=${scope.sessionId}::uuid AND r.causative_run_id=c.run
      JOIN artifact_instance a ON a.id=r.artifact_id AND a.tenant_id=r.tenant_id AND a.public_id=c.artifact
        AND a.owner_user_id=${scope.userId}::uuid AND a.deleted_at IS NULL
      JOIN agent_session_run run ON run.tenant_id=r.tenant_id AND run.id=c.run
      JOIN chat_messages m ON m.thread_id=${scope.threadId}::uuid AND m.chat_turn_id=run.chat_turn_id
        AND m.semantic_type='artifact_revision' AND m.role='system' AND m.deleted_at IS NULL
        AND m.superseded_by_message_id IS NULL AND m.ai_context_enabled
        AND m.message_params->>'artifact_ref'=a.public_id AND m.message_params->>'artifact_revision_ref'=r.id::text
      WHERE NOT EXISTS (SELECT FROM artifact_output o WHERE o.tenant_id=r.tenant_id AND o.revision_id=r.id)
        AND NOT EXISTS (SELECT FROM object_ref o WHERE o.tenant_id=r.tenant_id AND o.object_id IN (r.id,a.id,m.id)
          AND o.object_type = ANY(${everyObjectType(scope.tenantId)})
          AND (o.no_ai_usage OR o.deleted_at IS NOT NULL OR (o.visibility_scope<>'tenant' AND o.owner_user_id IS DISTINCT FROM ${scope.userId}::uuid)))`.execute(db)
    for (const card of rows) {
      sources.get(card.step)?.delete('artifact_revision:' + card.revision)
      shownCards.set(card.step, card.revision)
      verified.add(card.step)
    }
  }
  if (entries.length) {
    const [{ recheckHistoricalMemoryReceiptEntries, receiptQuoteRefs }, { KnowledgeRetractionService }] = await Promise.all([
      import('./memory-pass/ChatMemoryPassReceipt'), import('../atomic-units/KnowledgeRetractionService')])
    const checked = await recheckHistoricalMemoryReceiptEntries(db, scope, entries.map(item => item.entry))
    const ids = [...new Set(entries.flatMap(({ entry }) => typeof entry.unit_id === 'string' && unitId.test(entry.unit_id) ? [entry.unit_id] : []))]
    const units = await new KnowledgeRetractionService(db).readReceiptUnits(scope, ids)
    entries.forEach(({ step, entry }, i) => {
      if (checked[i] !== entry || units.get(String(entry.unit_id))?.source_state !== 'active') sources.delete(step)
      else {
        const ref = 'atomic_unit:' + entry.unit_id
        sources.get(step)?.add(ref)
        special.add(ref)
        quoted.set(step, [...quoted.get(step) ?? [], ...receiptQuoteRefs(entry)])
      }
    })
  }
  if (topics.size) {
    // The topic numbers enter the same owner/source check as topic pages.
    const { isChatThreadTenantVisible } = await import('../../ai-employees/canonical/tools/executor/shared')
    if (await isChatThreadTenantVisible({ db, input: { tenantId: scope.tenantId, runtime: { chatThreadId: scope.threadId } } }))
      for (const [step, receipt] of topics) if (Array.isArray(receipt.open_topics)) sources.delete(step)
  }
  if (reports.size) {
    const { PlannerReportService, plannerReportRef } = await import('../PlannerReportService')
    const open = new Set((await new PlannerReportService(db).readReports(scope)).map(row => row.ref))
    for (const [step, id] of reports) {
      if (!open.has(plannerReportRef(id))) sources.delete(step)
      else verified.add(step)
    }
  }
  if (captures.size) {
    const rows = await db.selectFrom('work_capture').select(['id', 'triage_result'])
      .where('id', 'in', [...captures.values()].map(item => String(item.id)))
      .where('tenant_id', '=', scope.tenantId).where('owner_user_id', '=', scope.userId)
      .where('deleted_at', 'is', null).execute()
    const drafts = new Map(rows.map(row => [row.id, WorkCaptureTriageResultSchema.safeParse(row.triage_result).data?.routine_draft]))
    for (const [step, receipt] of captures) {
      const draft = drafts.get(String(receipt.id))
      if (!draft || !('source' in draft) || draft.name !== receipt.name) { sources.delete(step); continue }
      const origin = draft.provenance
      const ref = origin?.message_id ? 'chat_message:' + origin.message_id : 'agent_session_run:' + origin?.run_id
      if (ref !== receipt.source_ref) { sources.delete(step); continue }
      sources.get(step)?.add(ref)
      if (draft.target) sources.get(step)?.add('routine:' + draft.target.id)
    }
  }
  for (const [id, refs] of sources) if (!refs.size && !verified.has(id)) sources.delete(id)
  return { sources, special, verified, cards: shownCards, quoted }
}

/** The same ownership, current mailbox, reply and NoAI checks as the individual draft reader. */
export async function compactReceiptObjects(db: Kysely<Database>, scope: Scope, requested: readonly string[], privateScope: boolean,
  /** Filled with what else decided about a record. */
  beside?: Map<string, string[]>) {
  const open = new Set<string>()
  const drafts = privateScope ? requested.filter(ref => draftSource.test(ref)).map(ref => ref.slice(15)) : []
  if (drafts.length) {
    const { sql } = await import('kysely')
    const { mailboxReadAccountPredicate } = await import('../MailboxReadAccess')
    const { rows } = await sql<{ id: string; reply: string | null }>`
      SELECT d.id, d.reply_message_id AS reply FROM public.outbound_draft d
      WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.user_id = ${scope.userId}::uuid
        AND d.id = ANY(${drafts}::uuid[]) AND d.state <> 'discarded'
        AND NOT EXISTS (SELECT FROM public.object_ref o WHERE o.tenant_id = d.tenant_id
          AND o.object_type = 'outbound_draft' AND o.object_id = d.id AND (o.no_ai_usage OR o.deleted_at IS NOT NULL))
        AND (d.source_account_id IS NULL OR EXISTS (SELECT FROM public.integration_account account
          WHERE account.id = d.source_account_id AND account.tenant_id = d.tenant_id AND ${mailboxReadAccountPredicate('account', scope.userId)}))`.execute(db)
    const replies = rows.flatMap(row => row.reply ? [{ ref: 'email_message:' + row.reply }] : [])
    const { authorizedMail } = await import('../../ai-employees/canonical/start/previousEvidence')
    const allowed = replies.length ? await authorizedMail(db, { tenantId: scope.tenantId, actorId: scope.userId }, replies) : new Set<string>()
    for (const row of rows) if (!row.reply || allowed.has('email_message:' + row.reply)) {
      open.add('outbound_draft:' + row.id)
      beside?.set('outbound_draft:' + row.id, row.reply ? ['email_message:' + row.reply] : [])
    }
  }
  const objects = requested.filter(ref => /^(?:agent_session_run|artifact_revision):/.test(ref))
  if (objects.length) {
    const { readBackgroundSourceObjects } = await import('../read-adapters/BackgroundWorkReadAdapter')
    const { recordsClosedToChat } = await import('../../db/operations/chatSeenRecords')
    const closed = await recordsClosedToChat(db, { tenantId: scope.tenantId, actorId: scope.userId }, objects)
    const current = await readBackgroundSourceObjects(db, scope, objects.filter(ref => !closed.has(ref)))
    for (const ref of objects) if (current.has(ref) && (!ref.startsWith('artifact_revision:') || current.get(ref)?.source_refs?.includes(ref))) open.add(ref)
  }
  return open
}

/** Resolve the same subjects as the background reader, together, so all of their
 * messages and records join the ordinary disclosure check in this same snapshot. */
export async function compactReceiptParents(db: Kysely<Database>, scope: Scope, requested: readonly string[]) {
  const links = new Map<string, string[]>()
  const ids = (kind: string) => requested.filter(ref => ref.startsWith(kind + ':') && unitId.test(ref.slice(kind.length + 1)))
    .map(ref => ref.slice(kind.length + 1))
  const notices = ids('notification'), attachments = ids('email_attachment')
  const turns = ids('chat_turn'), runs = ids('chat_run')
  if (turns.length || runs.length) {
    const { sql } = await import('kysely')
    const { rows } = await sql<{ turn: string; run: string; thread: string; answer: string; question: string }>`
      SELECT t.id AS turn, r.id AS run, t.thread_id AS thread, t.final_message_id AS answer, t.user_message_id AS question
      FROM chat_turn t JOIN agent_session_run r ON r.tenant_id=t.tenant_id AND r.chat_turn_id=t.id AND r.session_id=t.agent_session_id
      JOIN chat_messages m ON m.id=t.final_message_id AND m.agent_session_run_id=r.id AND m.thread_id=t.thread_id
      WHERE t.tenant_id=${scope.tenantId}::uuid AND t.requested_by_user_id=${scope.userId}::uuid
        AND (t.id=ANY(${turns}::uuid[]) OR r.id=ANY(${runs}::uuid[]))`.execute(db)
    for (const row of rows) {
      const depends = ['chat_run_answer:' + row.thread + ':' + row.answer, 'chat_message:' + row.question, 'chat_message:' + row.answer]
      if (turns.includes(row.turn)) links.set('chat_turn:' + row.turn, depends)
      if (runs.includes(row.run)) links.set('chat_run:' + row.run, depends)
    }
  }
  if (notices.length) {
    const rows = await db.selectFrom('user_notification').select(['id', 'entity_type', 'entity_id', 'metadata'])
      .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
      .where('type', '=', 'sara.info').where('id', 'in', notices).execute()
    for (const row of rows) {
      const key = 'notification:' + row.id
      if (row.metadata?.question_key) {
        const ref = row.metadata.source_ref
        if (typeof ref === 'string' && ref.trim()) links.set(key, [ref])
      } else if (row.entity_type && row.entity_id) links.set(key, [row.entity_type + ':' + row.entity_id])
    }
  }
  const findings = new Set(ids('b_result'))
  for (const refs of links.values()) for (const ref of refs)
    if (ref.startsWith('b_result:') && unitId.test(ref.slice(9))) findings.add(ref.slice(9))
  if (findings.size) {
    // Multi-subject results have no legacy subject id. Follow the same
    // complete subject set as the background handoff reader.
    const { sql } = await import('kysely')
    const { rows } = await sql<{ id: string; source_ref: string; producer_kind: string; subjects: string[] }>`
      SELECT b.id, b.source_ref, b.producer_kind,
        coalesce((SELECT array_agg(s.subject_type || ':' || s.subject_ref ORDER BY s.ordinal)
          FROM public.b_result_subject s WHERE s.tenant_id=b.tenant_id AND s.user_id=b.user_id AND s.result_id=b.id),
          CASE WHEN b.subject_object_id IS NOT NULL THEN ARRAY[b.subject_object_type || ':' || b.subject_object_id]
               WHEN b.producer_kind='routine' THEN ARRAY[b.source_ref] ELSE '{}'::text[] END) AS subjects
      FROM public.b_result b WHERE b.tenant_id=${scope.tenantId}::uuid AND b.user_id=${scope.userId}::uuid
        AND b.id=ANY(${[...findings]}::uuid[])`.execute(db)
    for (const row of rows) {
      if (!row.subjects.length) continue
      const payment = row.producer_kind === 'mail_processing' && /^sara\.info:payment:[a-f0-9]{64}$/.test(row.source_ref)
        && row.subjects.every(ref => ref.startsWith('email_message:'))
      const refs = payment ? row.subjects : [...new Set([row.source_ref, ...row.subjects])]
      links.set('b_result:' + row.id, refs)
    }
  }
  if (attachments.length) {
    const rows = await db.selectFrom('email_attachment').select(['id', 'email_message_id', 'asset_id', 'asset_version_id'])
      .where('tenant_id', '=', scope.tenantId).where('id', 'in', attachments).where('deleted_at', 'is', null).execute()
    for (const row of rows) links.set('email_attachment:' + row.id, ['email_message:' + row.email_message_id,
      ...row.asset_id ? ['asset:' + row.asset_id] : [], ...row.asset_version_id ? ['asset_version:' + row.asset_version_id] : []])
  }
  if (links.size) {
    const { recordsClosedToChat } = await import('../../db/operations/chatSeenRecords')
    const closed = await recordsClosedToChat(db, { tenantId: scope.tenantId, actorId: scope.userId }, [...links.keys()])
    for (const key of closed) links.delete(key)
  }
  return links
}
