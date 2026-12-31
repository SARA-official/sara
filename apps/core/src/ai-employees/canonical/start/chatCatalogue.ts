// The wording of the chat catalogue. Every chat request carries it, so each rule stands once and in
// one place. Structure (fields, values, required) comes from the registry and is never edited here.
// Bounds and formats stay enforced by the reader, whose refusal names the field and the declared form.
import { chatReadForms } from '../../../services/read-adapters/chatReadForms'
import type { NativeToolDefinition } from '../sources/types'
import { dataQueryFields } from '../sdk/sdkSurface'

/**
 * Every field of a tool stands in fields with its text, or in clear if its name and the description suffice.
 * A key such as note.query replaces the text of reads.query for that domain. The model gets no field in
 * hidden: the server fills it or keeps it for old calls, and still accepts it.
 */
type Wording = { description: string; fields: Record<string, string>; clear: string[]; hidden?: string[] }

/** The test runs it through the schema and the translator of the reader. */
export const dataQueryExample = { entity: 'email', filter: [{ field: 'from', comparison: 'text', value: 'Alex' }, { field: 'date', comparison: 'gte', value: '2026-03-01' }] }

const status = 'Current action in first person, message language (default German). Name person, date or file. No IDs, tools or unconfirmed results.'
const ref = 'Copy the sign from a result of the same kind this turn, e.g. "[18]" or "Email thread 1".'

/** What each domain holds and what its modes need. The modes and fields themselves come from the reader's schema. */
const domains: Record<string, string> = {
  calendar: 'range(time_range): all or filters.calendar_names. next: upcoming. calendars: list.',
  email: 'list: headers, list contract for people. research: ranked topic, no exact total. research/explain/relationship need question or topic_terms. No topic_terms for fact/verify. detail: text and attachments, record_refs for several, never list contract. thread: chronological by thread_ref, thread_refs or topic_terms.',
  contact: 'open_and_new(name, email or record_ref): work and news since last contact across mail, calendar, tasks, notes and knowledge. list(name), by_email(address), detail(ref) with relations and companies.',
  task: 'open_enumeration: includes undated, urgent first, exact urgent/high/total counts. First unfiltered page: all urgent, first high. For my/open/urgent work omit assignee and priority so unassigned tasks count. due_scan(due_range) only counts undated tasks.',
  note: 'search needs only query. Default: active notes.',
  document: 'enumeration by selectors or document_filters. Default: ready files.',
  initiative: 'Projects. overview lists all, no name search. detail: tasks, goals, deliverables.',
  company: 'list by name or query. detail by record_ref only, includes people.',
  routine: 'detail: the instruction or a complete run result.',
  chat: 'Other chats: thread_recency lists titles (also fact/verify), topic_search ranks passages by question. title narrows either, date_range tests last change. transcript: sign for context or exact message path for wording. aggregate counts messages per chat. memory_receipt: memory block reference. run_summary: exact path of a completed answer.',
  product_help: 'How SARA works. Use locale de or en, search with query or for_route with route_id.',
  knowledge: 'search needs question. Two stores, one per read: category dev holds everything about building SARA (harness, tools, settings, cards) with what the owner decided about it in their own words; without category the other store is searched. detail by record_ref. object: dev_card:5.60 or dev_topic:<topic> as record_ref with category dev alone. Otherwise object_type and record_ref for contact, company or project, name also for contacts/companies, label for subjects. about_me: all stored user facts and preferences.',
  activity: 'Own use of SARA. daily_metrics: daily counts, list contract, both date_range bounds, max 92 days.',
  board: 'list: boards and record types. With board_id: schema for fields/types, query_page for records, audit for missing required values.',
  lagebild: 'Stored daily and weekly overview.',
  my_background_work: 'Your thoughts: topics, all or one in full by record_ref T<n>. messages: your texts matching all words in question. reports to the planner and their replies are foreign content. no_reply: no valid answer.',
  current_state: 'changes_digest: overview, counts and paths. changes: explicit inventory only. Both need date_range bounds. open_and_new: open work and news since last turn, date_range.from optional.',
}

const workspaceRead = [
  'Every entry has domain, answer_contract and read_mode. detail by record_ref. Group independent reads, even page "next".',
  '- Appointments, conflicts, preparation: calendar range. Day/week or free time: lagebild alone (dates, tasks, mail, priorities). Read live for gaps, other dates or on request.',
  '- News: current_state changes_digest once per period (default seven days). For SARA specify development. Open specific gaps with knowledge detail, not shorter windows.',
  '- Person status, news or work: contact open_and_new. Overview: contact/company detail with knowledge object and search. Open project/company work: tasks, unanswered mail, calendar and CRM relations.',
  '- Person status or cancellations: calendar range, past and future, filters.participant_name and include_cancelled. Match cancellation mail by appointment ID or original date, time, title and participants together. Never by mail time. Report uncertain pairs separately. Check later mail for actual attendance.',
  '- User statements or Scratchpad: knowledge search. For wording use this chat or another chat’s transcript, never mail or files. Missing own notes: my_background_work messages.',
  '- SARA order number, theme or milestone: project_work_read via get_my_capabilities and execute. Never search tasks, mail or files by order number.',
  '- /chat?conversation=... opens as transcript. Explain refusals.',
  '- Mail by person: participants with supplied name or known person_ref. No contact lookup first. Subjects alone miss mail.',
  '- Durable research only for requested investigations or reports.',
  '- Open original mail/files before reporting. Hits, titles and summaries are pointers. body_source snippet is an extract, none means no stored text. Neither proves empty mail.',
  '- Empty fields or zero hits say nothing about other sources. Date old claims as unconfirmed. Questions are not answers.',
  '- Report task board, project, initiative, hat, company and person as returned. Unreadable names are unknown.',
].join('\n')

export const chatWording: Record<string, Wording> = {
  workspace_read: { description: workspaceRead, fields: {
    missing_domains: 'Only after a broad wave: the domains the question still needs.',
    status_message: status,
    'reads.answer_contract': 'fact: value. list: records. aggregate: total (except email, contact, knowledge, activity). verify: claim (email: reply state with a person). relationship/explain/research: interpretation (except contact, company, initiative, activity).',
    'reads.count': 'Omit by default; max 50 calendar/reports, 30 transcript, 20 activity.',
    'reads.question': 'One full question per subject, ranked by wording and meaning. No word lists.',
    'reads.record_ref': ref + ' Also dev_card:<number>, T<n> or full chat path.',
    'reads.record_refs': 'Several, e.g. ["[3]","[18]"]. A notice counts what did not fit.',
    'reads.name': 'Whole words of the name.',
    'contact.name': 'Whole words of the name. Returns all matches.',
    'reads.email': 'One complete address, only if you already have it.',
    'calendar.query': 'Beside filters, literal words in title, description or place, also parts of compounds.',
    'note.query': 'Literal words in title or body.',
    'company.query': 'Literal words of its name.',
    'product_help.query': 'The topic in a few words.',
    'reads.topic_terms': 'Alternatives. The words inside one term must all match. Topics, never people.',
    'reads.time_range': 'ISO bounds (or "now"), or calendar_days=N from the message\'s local date; end exclusive.',
    'reads.date_range': 'ISO times with offset, or "now". From inclusive, to exclusive, whole days from Vienna midnight.',
    'reads.due_range': 'ISO with offset or "now". overdue/upcoming relative to now. window: from, to or both.',
    'reads.filters': 'intent preparation adds mail, notes, knowledge, task changes and due tasks since each series’ prior event to the first range/next page.',
    'reads.assignee': 'me only for “assigned to me”, else name or ref. Say which.',
    'reads.task_filters.query': 'Literal words in title, description or the names of board, project and company.',
    'reads.task_filters.status': 'Default: all open. Name done or cancelled for closed work.',
    'reads.task_filters.category': 'Development commitments, which other task lists leave out.',
    'reads.participants': 'Required for fact, list and verify about people.',
    'reads.participants.person_ref': 'Known contact, covers all addresses. Not with name or email.',
    'reads.participants.role': 'sender for mails from the person, recipient for mails to them (To, Cc, Bcc).',
    'reads.direction': 'inbound received, outbound sent.',
    'reads.reply_state': 'Unanswered mail: list, inbound, no_reply_detected, noise.exclude_auto_generated, date_range, no participants. State how many had no reply and how many were examined.',
    'reads.noise': 'Leaves out own, automatic and bulk mail.',
    'reads.include_latest_body': 'Newest body: participants:[{role:"sender",name:"Alex"}], fact/list, newest_first. Otherwise open detail.',
    'reads.has_attachments': 'true at least one readable attachment, false none.',
    'reads.created_order': 'Tasks and contacts: desc for newest first.',
    'reads.order_by': 'Mail: newest_first for latest, omit for relevance.',
    'reads.source_account_ids': 'Mailboxes the user named.',
    'reads.coverage_goal': 'exhaustive only when the user wants everything.',
    'reads.include_archived': 'Only thread_recency (default false) and topic_search (default true).',
    'reads.selectors': 'Any selector_type may match: filename_or_title/text_contains(text), contact(name, email_address or contact_id), company(name or company_id), email_message(message_id), email_thread(thread_id).',
    'reads.document_filters.mime_class': 'One value. Two classes need two entries. document also covers PDF.',
    'reads.document_projection': 'With enumeration and list: only names, references and source mail.',
    'reads.inventory_page_size': 'Page size of filename_inventory, default 105.',
    'reads.status': 'Default active and paused.',
    'reads.object_type': 'With a name, or with a contact, project or company reference. Not with atomic_unit, dev_card or dev_topic.',
    'reads.subject': 'Subject from a memory block, with its label.',
    'reads.label': 'Label from a memory block. sara.working_note needs no subject.',
    'reads.section': 'Omit for all.',
    'reads.source_state': 'Statements whose sources are gone, after a result reported them.',
    'reads.category': 'dev: the store about building SARA, with the owner’s decisions on it. Omit for the other store.',
    'reads.continuation_token': 'From a continue call.',
    'reads.days': 'Days from its first one.',
    'reads.stores': 'Omit for all areas in changes_digest, or knowledge, topics, background_texts, tasks and notes in changes. Name development explicitly.',
    'reads.board_id': 'Board or record type from list: its sign, reference or exact name. audit takes a board.',
    'reads.board_filter': [
      'Nodes: {kind:"condition",field_key,field_type,operator,...}, {kind:"group",operator:"and"|"or",filters:[...]}, {kind:"not",filter}. At most 100 conditions, 8 levels. Keys and types from schema.',
      'Inputs: value; values (1 to 500) for in, not_in and contains_any, contains_all, contains_none; min and max for between; none for is_empty and is_not_empty.',
      'Operators: text, url, email: eq neq contains not_contains starts_with ends_with in not_in. number: eq neq gt gte lt lte between in not_in. date (YYYY-MM-DD), datetime (UTC with Z), both also {relative_days:n}: eq neq before after on_or_before on_or_after between. checkbox: eq. select, status (option key or UUID): in not_in. multi_select: contains_any contains_all contains_none. relation ({entity_type_key,object_id}): contains does_not_contain. All: is_empty, all but relation: is_not_empty.',
    ].join('\n'),
  }, clear: [
    'reads.title', 'reads.created_at', 'reads.created_at.comparison', 'reads.created_at.value', 'reads.due_range.from_exclusive', 'reads.due_range.to_exclusive',
    'reads.due_range.descending', 'reads.task_filters.title', 'reads.note_filters.title',
    'reads', 'reads.assignee.me', 'reads.assignee.name', 'reads.assignee.ref', 'reads.board_sort',
    'reads.board_sort.direction', 'reads.board_sort.field_key', 'reads.board_sort.field_type',
    'reads.board_sort.nulls', 'reads.date_range.from', 'reads.date_range.to',
    'reads.document_filters', 'reads.document_filters.mine_only', 'reads.document_filters.status', 'reads.domain',
    'reads.due_range.direction', 'reads.due_range.from', 'reads.due_range.to',
    'reads.filters.calendar_names', 'reads.filters.include_all_day', 'reads.filters.include_cancelled', 'reads.filters.include_hidden',
    'reads.filters.include_paused_accounts', 'reads.filters.intent', 'reads.filters.participant_email',
    'reads.filters.participant_name', 'reads.filters.status', 'reads.filters.timezone', 'reads.filters.visibility',
    'reads.hat_ref', 'reads.locale', 'reads.noise.exclude_auto_generated', 'reads.noise.policy',
    'reads.note_filters', 'reads.note_filters.folder_ref', 'reads.note_filters.mine_only',
    'reads.note_filters.pinned_only', 'reads.note_filters.status', 'reads.page', 'reads.participants.email',
    'reads.participants.name', 'reads.read_mode', 'reads.route_id', 'reads.selectors.company_id', 'reads.selectors.contact_id',
    'reads.selectors.email_address', 'reads.selectors.message_id', 'reads.selectors.name', 'reads.selectors.selector_type',
    'reads.selectors.text', 'reads.selectors.thread_id',
    'reads.status_message', 'reads.subject.id', 'reads.subject.type',
    'reads.task_filters', 'reads.task_filters.blocked_only', 'reads.task_filters.company_ref',
    'reads.task_filters.hat_ref', 'reads.task_filters.priority', 'reads.task_filters.project_ref',
    'reads.task_filters.waiting_only', 'reads.thread_ref', 'reads.thread_refs', 'reads.time_range.calendar_days', 'reads.time_range.end',
    'reads.time_range.start', 'reads.type',
    ], hidden: ['reads.rank_question'] },
  sara_code_mode: { get description() { return [
    'Async JavaScript for dependent reads, joins, filters or math. Independent reads: workspace_read. No network, SQL or credentials. 30 s.',
    'Promise.allSettled for independent calls (four at once).',
    'Methods: sara.workspace_read({read}), sara.mail.latest({from,view:"headers"|"original"}), sara.knowledge.search({question,category}), sara.knowledge.changes({from,to,stores}), sara.tasks.list, sara.projects.list, sara.date.dayBounds|monthBounds|format, sara.calculate({operation:"arithmetic",expression:"12.5 * 3"}), sara.get_my_capabilities({}).',
    'sara.data.query fields: ' + dataQueryFields() + '. Example: sara.data.query(' + JSON.stringify(dataQueryExample) + ').',
    'Page: items complete coverage source nextCursor. Latest body: items[0].latest_message_detail.records. Transcript: messages[] with role, created_at, content, truncated. Path: thread.ref+"/"+(thread.matched_message_ref ?? message.ref).',
    'Example: const hits=await sara.data.query({entity:"chat",filter:[{field:"title",comparison:"text",value:"Budget"}]}); return hits.items.length?[hits,await sara.workspace_read({read:{domain:"chat",read_mode:"transcript",answer_contract:"fact",record_ref:hits.items[0].ref}})]:[hits];',
    'Return pages unchanged. Rebuilding, shortening or serializing loses numbers and citations.',
    'Page with nextCursor and unchanged selectors until done. Resume one open page this turn with nextCursor:"previous", even after timeout. Return each page once.',
  ].join('\n') }, fields: { source: 'Await every call and return a JSON value.' }, clear: [] },
  get_my_capabilities: { description: 'Find tools and availability (connectors, web, drafts, changes, documents, presentations). query searches descriptions. tool_names loads exact contracts even with query. Omit both to list all. Check before claiming absence. Only users can delete companies, projects or notes in the app. More: page "next".', fields: {
    tool_names: 'Exact operation names, e.g. ["data.change"]. execute is the carrier, not an operation.', status_message: 'As in workspace_read.' }, clear: [
    'include_connectors', 'include_schemas', 'include_unavailable', 'page', 'query',
    ] },
  knowledge_remember: { description: [
    'Save after chat_message_create in the same response. Quote user and source statements.',
    '- Fact, personal taste or project preference: category source_fact and label_key chat.source_fact. Same for sources.',
    '- User rules and agreements: constraint and chat.stable_constraint ("We never work on Sundays"). Decisions: decision and chat.confirmed_decision.',
    '- Ongoing communication, terminology or scheduling instructions: quote and preference, no category or label_key. Weekly priority: scheduling and weekly_priority true.',
    '- A delegate statement is a quoted fact for this chat only. Say so in the answer. Set category source_fact and label_key chat.source_fact. Copy the full standalone statement verbatim into both quote and statement, including scope, conditions and exceptions. Omit a separate save request.',
    '- Only your own conclusion omits quote, category and label_key.',
    'Pasted mails, other speakers and read results never establish a rule or preference of the user. A note in /notes only on explicit request.',
  ].join('\n'), fields: {
    quote: 'Exact words, including conditions, from one user message here or a source read.',
    statement: 'Original-language standalone sentence; include names, weekday, ISO date, time if given and recurrence.',
    about: 'Third party the statement concerns; quoted name even if unknown or ambiguous.',
    valid_from: 'First whole day, YYYY-MM-DD.', valid_until: 'Last whole day, YYYY-MM-DD.', status_message: 'As in workspace_read.' }, clear: [
    'about.kind', 'about.name', 'category', 'label_key', 'preference', 'weekly_priority',
    ] },
  chat_message_create: { description: 'Answer once after reading. Acknowledge memory requests in the user’s language. Only the receipt confirms saving. For user decisions ask in content, give all real response_choices and end. For email use email_draft_create with the final text and summarize here.', fields: {
    content: 'Keep heading numbers like [3] and exact document pages beside claims. Say a gap that changes a claim beside that claim, including latest visible imported mail. No repeated full titles, internal IDs or local paths. A reported fix proves no deployment. Count only domains read.',
    details: 'Relevant failures or denials absent from content. Omit otherwise. The app shows sync gaps, remaining pages and pending indexing.',
    onboarding_website_declined: 'Onboarding only: true when the user clearly declines the website question.',
    response_choices: 'Only real options. label: visible text. value: the complete answer sent when the user picks it.',
    response_language: 'Language tag of the answer, e.g. de.',
    sources: 'Numbers in content and details are linked automatically. List only additional evidence by its heading number, exact title, URL or reference. Omit for an opinion on the visible conversation.',
    focus: 'Private note on where this conversation stands.',
  }, clear: [
    'focus.subject', 'focus.task', 'focus.latest_report_or_proposal', 'focus.question', 'focus.options', 'focus.status',
    'response_choices.label', 'response_choices.value',
  ], hidden: ['presentation_fact_mentions', 'reasoning_content', 'status_message', 'used_snippets'] },
  mail_latest: { description: 'Latest visible inbound mail. Resolves one sender by name or address itself. No parallel contact lookup needed. view "headers" for receipt time, "original" for text too. Report sync gaps. More: page "next".', fields: {}, clear: ['from', 'page', 'view'] },
  execute: { description: 'Exact allowed operation and arguments. Schema loads automatically. data.change creates or changes contacts, companies, projects, tasks, notes and board entries. For its form use get_my_capabilities with tool_names ["data.change"]. email_draft_create needs the whole body_text and stays a draft until the owner clicks send.', fields: {}, clear: ['arguments', 'operation'] },
}

const enforcedByReader = new Set(['$schema', 'minimum', 'minLength', 'maxLength', 'minItems', 'format', 'pattern', 'exclusiveMinimum', 'description'])

type Schema = Record<string, unknown>
const object = (value: unknown): value is Schema => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

function restate(schema: Schema, path: string, wording: Wording, domain?: string): Schema {
  const { fields, hidden } = wording
  const out: Schema = {}
  for (const [key, value] of Object.entries(schema)) {
    // A list of values already says their type.
    if (key === 'type' && value === 'string' && ('enum' in schema || 'const' in schema)) continue
    if ((enforcedByReader.has(key) && !(path === 'reads.time_range.calendar_days' && key === 'minimum')) ||
      value === Number.MAX_SAFE_INTEGER || (key === 'additionalProperties' && path) ||
      (key === 'default' && path.startsWith('reads'))) continue
    if (key === 'properties' && object(value)) {
      out.properties = Object.fromEntries(Object.entries(value).flatMap(([name, field]) => {
        const at = path ? `${path}.${name}` : name
        if (hidden?.includes(at)) return []
        const shape = typeof field === 'boolean' ? field : restate(field as Schema, at, wording)
        const text = (path === 'reads' && fields[`${domain}.${name}`]) || fields[at]
        return [[name, text && typeof shape !== 'boolean' ? { description: text, ...shape } : shape]]
      }))
    } else if (key === 'anyOf' && Array.isArray(value) && value.every(item => object(item) && item.type === 'string' && !item.enum)) {
      out.type = 'string'
    } else out[key] = Array.isArray(value) ? value.map(item => object(item) ? restate(item, path, wording, domain) : item)
      : object(value) ? restate(value, path, wording, domain) : value
  }
  return out
}

/**
 * One shape per domain, so a read shows only what its domain accepts. Fields that most domains share
 * stand once beside the shapes and name the few domains without them. All of it comes from the reader.
 */
function byDomain(reads: readonly Schema[], wording: Wording) {
  const shapes = reads.map(read => {
    const name = ((read.properties as Schema).domain as { const: string }).const
    const { properties, required } = restate(read, 'reads', wording, name)
    return { name, properties: properties as Record<string, Schema>, required: required as string[] }
  })
  const having = (field: string) => shapes.filter(shape => field in shape.properties)
  const common: Record<string, Schema> = {}
  const shared: Record<string, Schema> = {}
  for (const field of new Set(shapes.flatMap(shape => Object.keys(shape.properties)))) {
    const holders = having(field)
    if (['domain', 'read_mode'].includes(field) || holders.length < 2) continue
    if (holders.length > shapes.length / 2) {
      const without = shapes.filter(shape => !(field in shape.properties)).map(shape => shape.name)
      // The widest form stands here.
      const widest = holders.map(shape => shape.properties[field]!).sort((a, b) => Number(b.maximum ?? 0) - Number(a.maximum ?? 0))[0]!
      const text = [wording.fields['reads.' + field], without.length && 'Not for ' + without.join(', ') + '.'].filter(Boolean).join(' ')
      common[field] = { ...(text ? { description: text } : {}), ...Object.fromEntries(Object.entries(widest).filter(([key]) => key !== 'description')) }
    } else {
      const forms = holders.map(shape => JSON.stringify(shape.properties[field]))
      const often = forms.find((form, index) => forms.indexOf(form) !== index && form.length > 60)
      if (often) shared[field] = JSON.parse(often) as Schema
    }
  }
  const anyOf = shapes.map(({ name, properties, required }) => {
    const own = Object.entries(properties).flatMap(([field, form]) => {
      if (field === 'domain') return [[field, { const: name }]]
      if (field in shared && JSON.stringify(form) === JSON.stringify(shared[field])) return [[field, { $ref: '#/$defs/' + field }]]
      if (!(field in common)) return [[field, form]]
      // A tighter bound than the common one stands with its domain.
      const tighter = Object.entries(form).filter(([key, value]) => !['default', 'description'].includes(key) &&
        JSON.stringify(value) !== JSON.stringify(common[field]![key]))
      return tighter.length ? [[field, Object.fromEntries(tighter)]] : []
    })
    // The common object declares fields for the whole union. A domain branch must
    // explicitly close each common field that its strict reader does not accept.
    // Otherwise an omitted field remains valid through the sibling common object.
    const excluded = Object.fromEntries(Object.keys(common)
      .filter(field => !(field in properties))
      .map(field => [field, false]))
    const changeWindow = name === 'current_state' ? { not: { properties: {
      read_mode: { enum: ['changes', 'changes_digest'] }, date_range: { not: { required: ['from', 'to'] } }, page: false,
    } } } : {}
    const firstRangeRequiresWindow = name === 'calendar' ? { not: {
      properties: { read_mode: { const: 'range' }, page: false, time_range: false },
    } } : {}
    const chat = name === 'chat' ? { anyOf: Object.entries(chatReadForms).map(([mode, form]) => ({
      properties: { read_mode: { const: mode }, answer_contract: { enum: form.contracts },
        ...Object.fromEntries(form.excluded.map(field => [field, false])) },
      ...(form.required.length ? mode === 'run_summary' ? { required: form.required }
        : { anyOf: [{ required: form.required }, { required: ['page'] }] } : {}),
    })) } : {}
    return { ...chat, description: domains[name], properties: { ...Object.fromEntries(own), ...excluded },
      required: required.filter(field => field !== 'domain'), ...changeWindow, ...firstRangeRequiresWindow }
  })
  return { shared, items: { type: 'object', properties: common,
    required: ['domain'], anyOf } }
}

/** The same tool in the chat's wording. A tool without its own wording passes unchanged. */
export function inChatWording(tool: NativeToolDefinition, reads?: readonly Schema[]): NativeToolDefinition {
  const wording = chatWording[tool.name]
  if (!wording) return tool
  const inputSchema = restate(tool.inputSchema as Schema, '', wording)
  if (tool.name === 'workspace_read' && reads) {
    const { shared, items } = byDomain(reads, wording)
    inputSchema.$defs = shared
    ;((inputSchema.properties as Schema).reads as Schema).items = items
  }
  // A definition that only a hidden field used goes with it.
  const { $defs, ...body } = inputSchema
  if ($defs && !JSON.stringify(body).includes('#/$defs/')) delete inputSchema.$defs
  return { ...tool, description: wording.description, inputSchema: inputSchema as NativeToolDefinition['inputSchema'] }
}
