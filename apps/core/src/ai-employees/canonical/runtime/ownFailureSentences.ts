// The words of a failure that this product wrote itself, and whether a failure is told in nothing else. This file
// imports nothing: the check of stored results reads it, and that check is part of what the repositories load first.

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
  'toolbroker/errors/DriverErrorTranslation.ts': [
    'The search terms could not be turned into a valid query. Try the same request with plain words and no punctuation or wildcards.'],
}
export const sentences = new Set(Object.values(OWN_FAILURE_SENTENCES).flat())

/** Codes that only this product gives, before anything was executed (round/broker.ts, ToolCallNormalizer.ts) or for a program. */
export const CALL: Record<string, string> = {
  TOOL_ARGUMENTS_INVALID_JSON: 'The arguments were not one complete JSON object. Nothing was executed.',
  TOOL_NOT_OFFERED: 'The tool was not offered in that run. Nothing was executed.',
}
/**
 * A failure that ran nothing and is told in this product's words only, so all of it can be shown again: arguments the
 * schema or a named sentence of ours refused, and a call that was never executed. A missing right is none of these.
 * `data.query` names fields of the workspace's own record types, so its refusals keep the ordinary rule.
 */
export function failureInOwnWords(input: unknown, body: Record<string, unknown> | undefined): boolean {
  const code = typeof body?.error_code === 'string' ? body.error_code : ''
  if (Object.hasOwn(CALL, code)) return true
  const detected = (body?.detected ?? {}) as Record<string, unknown>
  return code === 'SCHEMA_VALIDATION_FAILED' && (input as { operation?: unknown } | null)?.operation !== 'data.query' &&
    !detected.model_visible_identifier_candidates && !detected.safe_details &&
    (detected.argument_refusal === true || typeof body!.message === 'string' && sentences.has(body!.message))
}
