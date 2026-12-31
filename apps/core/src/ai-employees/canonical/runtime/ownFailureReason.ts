// Why a call failed, only in words this product wrote itself. The stored text of a failure can quote a provider, a web
// page or a record, so it is never repeated because it looks harmless. Three sources speak: a sentence that one named
// place writes without filling anything in, the names of the arguments SARA had sent, and the table of the tool contract.
import { failureDefinition } from '../tools/executor/executionToolErrors'

/** Sentences without a variable part, by the file that throws them. The test reads those files and compares. */
export const OWN_FAILURE_SENTENCES: Readonly<Record<string, readonly string[]>> = {
  'ai-employees/canonical/round/operations.ts': [
    'This result was withheld. Coverage is unknown. Use other authorized results, state the gap and do not retry this request or repeat writes.'],
  'ai-employees/canonical/sources/mail-compose/validation.ts': [
    'The mail draft contains an unfilled bracket placeholder. Read the thread and, for dates or times, the calendar. Propose evidenced concrete options or use user_info_send to ask for the missing fact instead. Nothing was saved or sent.'],
  'ai-employees/canonical/tools/executor/knowledgeRetractionTools.ts': [
    'Withdrawal requires a literal quote from the current user request; the model must establish explicit forget intent.'],
  'services/read-adapters/ChatReadAdapter.ts': [
    'No authorized measurement is available for this answer.',
    'Chat topic_search requires question for domain-local meaning search.'],
  'services/read-adapters/EmailReadAdapter.ts': [
    'Email read_mode=thread requires thread_ref or literal subject topic_terms.'],
  'services/read-adapters/WorkspaceDocumentReadGateway.ts': [
    "No readable document exists for that record_ref in this workspace: it is unknown, deleted, or excluded from AI usage by its owner, or it is an attachment from another member's mail. These are deliberately not distinguishable. Nothing was read, so do not describe the document."],
  'services/read-adapters/KnowledgeReadAdapter.ts': [
    'workspace_read knowledge about_me takes no subject or section selector; only the authenticated acting user is read.',
    'workspace_read knowledge_cursor was issued for a different read: the page itself changed since it was minted, so continuing would mix two renderings. Read the page again from the top without the cursor.'],
  'services/read-adapters/CanonicalCalendarReadGateway.ts': [
    'The calendar Read Adapter request does not match the canonical calendar tool contract.'],
  'toolbroker/internal/InternalCapabilityExecutors.ts': [
    "Document retrieval requires sort={semantic_field:'created_at',direction:'desc'}, matching the canonical asset read model."],
  'toolbroker/ToolBrokerService.ts': ['The same Tool Broker request is already running.'],
}
const sentences = new Set(Object.values(OWN_FAILURE_SENTENCES).flat())

/** Codes that only this product gives, before anything was executed (round/broker.ts, ToolCallNormalizer.ts) or for a program. */
const CALL: Record<string, string> = {
  TOOL_ARGUMENTS_INVALID_JSON: 'The arguments were not one complete JSON object. Nothing was executed.',
  TOOL_NOT_OFFERED: 'The tool was not offered in that run. Nothing was executed.',
}
const PROGRAM: Record<string, string> = {
  wall_time_limit: 'The program reached its time limit.',
  incomplete_read: 'A read inside the program failed or did not finish.',
}
const forms = new Set(['string', 'number', 'boolean', 'object', 'array', 'null'])

/** The names SARA gave her own arguments, at any depth. Never a value. */
function argumentNames(value: unknown, names = new Set<string>()) {
  if (Array.isArray(value)) for (const item of value) argumentNames(item, names)
  else if (value && typeof value === 'object') for (const [name, item] of Object.entries(value)) {
    if (/^[a-z][a-z0-9_]{0,63}$/i.test(name)) names.add(name)
    argumentNames(item, names)
  }
  return names
}

/** The arguments a refusal names. Only a name that stands in the call itself is taken, with the kind of value sent. */
function refusedArguments(text: string, input: unknown): string | undefined {
  const names = argumentNames(input), found = new Set<string>()
  for (const [, path, form] of text.matchAll(/(?:^|[\s;])([\w.[\]]+): received ([a-z]+)\b/g))
    if (forms.has(form!) && path!.split(/[.[\]]+/).filter(Boolean).every(part => /^\d+$/.test(part) || names.has(part)))
      found.add(path + ' (received ' + form + ')')
  for (const [, name] of text.matchAll(/Unrecognized key: \\?"(\w+)\\?"/g)) if (names.has(name!)) found.add(name + ' (not a declared field)')
  return found.size ? 'Refused arguments: ' + [...found].join(', ') + '.' : undefined
}

export function ownFailureReason(tool: string, input: unknown, body: Record<string, unknown> | undefined): string | undefined {
  if (!body) return
  const texts = [body.message, body.cause_message].filter((text): text is string => typeof text === 'string')
  const own = texts.filter(text => sentences.has(text))
  if (own.length) return own.join(' ')
  const code = typeof body.error_code === 'string' ? body.error_code : ''
  if (tool === 'code.run') return Object.hasOwn(PROGRAM, code) ? PROGRAM[code] : undefined
  if (Object.hasOwn(CALL, code)) return CALL[code]
  const refused = code === 'SCHEMA_VALIDATION_FAILED' || code === 'DATA_CHANGE_FIELD_NOT_ALLOWED'
    ? texts.map(text => refusedArguments(text, input)).find(Boolean) : undefined
  return refused ?? (code ? failureDefinition(tool, body, code)?.what_went_wrong : undefined)
}
