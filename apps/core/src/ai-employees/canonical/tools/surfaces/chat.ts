import { getCanonicalAgentToolRegistryEntry } from '../registry'
import { CALENDAR_PERSON_STATUS_INSTRUCTION } from '../metadata'
import type { NativeToolDefinition } from '../../../sourceAdapter'
import { DATA_CHANGE_CHAT_CONTRACT, DATA_CHANGE_EXECUTE_DESCRIPTION } from './dataChangeContract'
import {
  resolveCanonicalAgentToolSurface,
  type ChatToolSurface,
  type CanonicalAgentChatToolCapabilityState,
} from './resolver'

export type { CanonicalAgentChatToolCapabilityState }

/**
 * The full chat tool decision -- offered tools *and* withheld tools with their reasons.
 *
 * `getCanonicalAgentChatToolDefinitions` keeps returning only `.tools` because most callers only
 * build a model request; anything that has to record or disclose the decision uses this instead.
 */
export function getCanonicalAgentChatToolSurface(
  capabilities: CanonicalAgentChatToolCapabilityState = {},
  tenantId?: string,
  chatToolSurface?: ChatToolSurface
) {
  return resolveCanonicalAgentToolSurface({
    sourceType: 'chat',
    tenantId,
    capabilities,
    chatToolSurface,
  })
}

export function getCanonicalAgentChatToolDefinitions(
  capabilities: CanonicalAgentChatToolCapabilityState = {},
  tenantId?: string,
  chatToolSurface?: ChatToolSurface
) {
  return getCanonicalAgentChatToolSurface(capabilities, tenantId, chatToolSurface).tools
}

export const canonicalAgentChatToolDefinitions = getCanonicalAgentChatToolDefinitions()

// Measured VC8W query guidance; shared by both existing execute carriers.
export const DOCUMENT_QUERY_EXECUTE_DESCRIPTION = "Operation data.query = one structured read over stored records: entity document (files), email, event (calendar), task, contact, plus note, initiative (project), company, chat (my own conversations), product_help (how SARA works and is set up), activity (my own use of SARA), board, routine (my scheduled routines, read-only) and lagebild (the stored daily/weekly overview). Call execute(operation=\"data.query\", arguments={entity, filter:[{field,comparison,value}], order_by?:{field,direction:\"asc\"|\"desc\"} (ONE object), page?:{size}|next}). Conditions are ANDed; omit filter for all records; an unlisted field is refused, never ignored. Dates: YYYY-MM-DD = Vienna day (lte includes the whole day) or ISO instant with offset. Values: string, array of strings for in, or true/false. comparison is one of eq, in, gt, gte, lt, lte, text. Fields (entity: field comparisons):\ndocument: mime eq|in [exact MIME]; created_at eq|gt|gte|lt|lte; title text; text text [words in the file content]; select? handle|title|filename|mime|created_at\nemail: from|to|participant eq|in|text [person name or address; a name covers all addresses of that contact, no contact lookup first]; source_account_ids eq|in [exact mailbox UUIDs; repeat the same mailbox filter on page next]; date eq|gt|gte|lt|lte; direction eq [inbound|outbound]; attachments eq [true|false]; unanswered eq [true = received, no reply from me, automatic mail excluded]; text text [one distinctive word matched as whole word or word start in subject, sender or body; omit order_by for relevance order; each record states relevance.word_match, open only word_match=true; 0 records means no stored mail contains the word, then report that with the searched window]\nevent: start eq|gt|gte|lt|lte [no start = next upcoming]; participant eq|text [name or address]; text text [title/description/location]; status eq|ne [confirmed|tentative|cancelled]. " + CALENDAR_PERSON_STATUS_INSTRUCTION + " For the named-person status range, call execute with operation=workspace_read and its loaded calendar arguments when workspace_read is offered through execute. For a dated data.query event read, use a participant filter and both start gte and start lt for the relevant window. Use status eq cancelled for a cancellations-only event query.\ntask: status eq|in [todo|in_progress|review|backlog|done|cancelled; default all open, with urgent/high/total counts]; priority eq|in [urgent|high|medium|low]; assignee eq [me = assigned to me; name; omit for my work]; due eq|gt|gte|lt|lte [overdue = due lt now]; text text; blocked|waiting eq [true]\ncontact: name text|eq [whole words of a name]; email eq [exact address]\nnote: text text [title or body words]; status eq [active|archived|all; default active]; pinned|mine eq [true]\ninitiative: status eq|in [active|paused|completed|archived; default active+paused]; type eq [exact type]; no name field: list them, then open one by ref\nroutine: no filters; omit filter to enumerate your routines with name, text, cadence, next_run_at, holder and is_enabled; inspect cadence for schedule questions and follow page next until complete\ncompany: name text [company-name words]\nchat: date eq|gt|gte|lt|lte [last activity]; archived eq [true = include archived]; text text [topic or words said]\nproduct_help: text text [what the user wants]; locale eq [de|en] (required: language of the answer); route eq [route id]\nactivity: no filter = objects I opened recently (max 20); date gte+lte = my activity per day (both bounds, max 92 days)\nboard: no filter = my Boards and custom record types (no name field); board eq [the sign or exact name of an entry of that list] = its records; an entry can be a Board or a record type. schema/query_page also accept it in the existing workspace_read board_id; custom rows include labeled values, format config and record_version\nlagebild: no filter = the whole overview; section eq [calendar|tasks|important_mail|weekly_priorities|completed]; days eq [\"1\"..\"8\"]\norder_by field: document created_at, email date, event start, task due, note updated_at, chat date; nothing else (omit order_by elsewhere). Read only: never for creating or changing records. Gaps = unreadable files; repeat the same read with page next until has_more=false. Email from means sender only, to means recipients, participant means either. Use JSON booleans, never quoted strings. Task order_by.field is due, never due_date. Document select is an array. Event order_by.direction is asc only. For a calendar day use start eq YYYY-MM-DD; for a week use start gte Monday and start lt the next Monday. data.query never reads knowledge, memory or my background work. For unanswered emails and the next event use data.query FIRST, not workspace_read or calculate. The daily/weekly overview is ONE data.query entity=lagebild; a question about only calendar events stays entity event."

export { DATA_CHANGE_CHAT_CONTRACT, DATA_CHANGE_EXECUTE_DESCRIPTION }

export const CHAT_WORKFLOW_TOOL_NAMES = [
  'evidence_research_start', 'evidence_research_status_read', 'evidence_dossier_create', 'email_draft_create',
  'presentation_create', 'presentation_revise', 'audio_presentation_create', 'artifact_create',
  'connected_search_status_read', 'connected_search_cancel', 'helper_run_start', 'user_info_send', 'my_topics', 'request_user_approval',
] as const

/** Delivery only. The full native run surface remains the authorization authority. */
export function getTwoRailChatToolDefinitions(): NativeToolDefinition[] {
  return [
    getCanonicalAgentToolRegistryEntry('get_my_capabilities').definition,
    getCanonicalAgentToolRegistryEntry('chat_message_create').definition,
    {
      name: 'execute',
      description: 'Ausführen: execute one catalogued operation or workflow. Search capability descriptions with get_my_capabilities(query), then load its exact complete schema with get_my_capabilities(include_schemas=true, tool_names=[exact name]), repeating the same read with page next for further results. Supply the operation name or returned handle and schema-conforming arguments. For data.query and workspace_read, use the workspace_read contract already supplied as IMPLICIT NATIVE SCHEMA; in proactive turns load it with include_schemas=true first. data.query uses the returned unified query contract. Current authorization, source scope, write permissions and human confirmation remain unchanged; loading grants no authority.' + ' ' + DOCUMENT_QUERY_EXECUTE_DESCRIPTION + ' ' + DATA_CHANGE_EXECUTE_DESCRIPTION,
      inputSchema: { type: 'object', additionalProperties: false, required: ['operation', 'arguments'],
        properties: { operation: { type: 'string' }, arguments: { type: 'object', additionalProperties: true } } },
    },
  ]
}
