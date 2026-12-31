import {
  canonicalAgentToolErrorFromDefinition,
  parseCanonicalAgentToolError,
  toCanonicalAgentToolErrorEnvelope,
  type CanonicalAgentToolErrorDefinition,
} from '../contracts/errors'
import { KNOWLEDGE_REMEMBER_ERRORS } from '../../../../services/prepared-work/knowledgeRememberErrors'
import { COMMON_TOOL_ERRORS } from './commonToolErrorDefinitions'
import { KNOWLEDGE_CHANGE_ERRORS } from './knowledgeChangeErrorDefinitions'
import { RECORD_TOOL_ERROR_TABLES, RECORD_TOOL_ERROR_SOURCES } from './recordToolErrorDefinitions'
import { READ_TOOL_ERROR_TABLES, READ_TOOL_ERROR_SOURCES } from './readToolErrorDefinitions'
import { WORKFLOW_TOOL_ERROR_TABLES, WORKFLOW_TOOL_ERROR_SOURCES } from './workflowToolErrorDefinitions'

const domainTables: Record<string, readonly CanonicalAgentToolErrorDefinition[]> = {
  ...RECORD_TOOL_ERROR_TABLES,
  ...READ_TOOL_ERROR_TABLES,
  ...WORKFLOW_TOOL_ERROR_TABLES,
  knowledge_remember: KNOWLEDGE_REMEMBER_ERRORS,
  knowledge_correct: [...KNOWLEDGE_REMEMBER_ERRORS, ...KNOWLEDGE_CHANGE_ERRORS],
  knowledge_retract: [...KNOWLEDGE_REMEMBER_ERRORS, ...KNOWLEDGE_CHANGE_ERRORS],
  // This operation is rejected by the existing ordinary-run admission; its pass has another executor.
  memory_commit: [],
}

/** One composed table per operation. Specialized rows override shared boundary defaults. */
export const EXECUTION_TOOL_ERROR_TABLES: Record<string, readonly CanonicalAgentToolErrorDefinition[]> =
  Object.fromEntries(Object.entries(domainTables).map(([tool, rows]) => [tool,
    [...new Map([...COMMON_TOOL_ERRORS, ...rows].map(row => [row.code, row])).values()],
  ]))

export const EXECUTION_TOOL_ERROR_SOURCES: Record<string, readonly string[]> = {
  ...RECORD_TOOL_ERROR_SOURCES,
  ...READ_TOOL_ERROR_SOURCES,
  ...WORKFLOW_TOOL_ERROR_SOURCES,
  'index.ts': Object.keys(EXECUTION_TOOL_ERROR_TABLES),
  'knowledgeRetractionTools.ts': ['knowledge_remember', 'knowledge_correct', 'knowledge_retract'],
}

export function executionToolErrorDefinition(tool: string, code: string): CanonicalAgentToolErrorDefinition | undefined {
  const rows = EXECUTION_TOOL_ERROR_TABLES[tool] ?? COMMON_TOOL_ERRORS
  return rows.find(row => row.code === code) ??
    (code.includes(':') ? rows.find(row => row.code === code.split(':', 1)[0]) : undefined)
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}
const failureStatuses = new Set(['error', 'failed', 'rejected', 'abstained', 'unconfirmed', 'not_executed', 'not_offered'])
const subtypeFields = ['broker_error_code', 'write_code', 'core_error_code', 'failure_code', 'acceptance_error_code',
  'company_restore_error_code', 'audio_presentation_error_code', 'artifact_error_code', 'draft_error_code',
  'composition_error_code', 'error_code', 'reason_code']

export function failureDefinition(tool: string, value: Record<string, unknown>, code: string) {
  const detected = record(value.detected)
  const subtypeCodes = [value.code, value.message, ...subtypeFields.map(field => detected?.[field]), record(detected?.tool_broker_error)?.code]
  for (const subtype of subtypeCodes) {
    if (typeof subtype !== 'string' || subtype === code) continue
    const definition = executionToolErrorDefinition(tool, subtype)
    if (definition) return definition
  }
  return executionToolErrorDefinition(tool, code)
}

/** Normalize only result envelopes and their declared execution-error children, never business records. */
export function applyExecutionToolErrorContract(tool: string, result: string): string {
  let changed = false
  const normalize = (value: unknown, errorChild = false): unknown => {
    const object = record(value)
    if (!object) return value
    let output = object
    const failed = errorChild || failureStatuses.has(String(object.status)) || object.success === false || object.ok === false
    const code = typeof object.error_code === 'string' ? object.error_code
      : failed && typeof object.code === 'string' ? object.code
      : failed && typeof object.reason === 'string' && executionToolErrorDefinition(tool, object.reason) ? object.reason : failed ? 'EXECUTION_ERROR' : null
    if (code) {
      const parsed = { ...(parseCanonicalAgentToolError(JSON.stringify(object), { includeStatusErrorObject: true }) ??
        parseCanonicalAgentToolError(JSON.stringify({ ...object, error_code: code }))!), error_code: code }
      const definition = failureDefinition(tool, object, code)
      const fallback: CanonicalAgentToolErrorDefinition = {
        code, message: 'Die Operation konnte nicht bestätigt werden; dieser Fehler ist im Werkzeugvertrag noch nicht beschrieben.',
        what_went_wrong: 'The executor returned an error code that is not described by this tool contract.',
        corrective_action: 'Report the original failure and inspect the current authorized state before retrying. Do not invent a rule, claim success or assume nothing was written.', retry: false,
      }
      const defaults = canonicalAgentToolErrorFromDefinition(definition ?? fallback, code)
      const codedMessage = typeof object.message === 'string' && executionToolErrorDefinition(tool, object.message)
      const message = typeof object.message === 'string' && object.message.trim() && object.message !== code && !codedMessage
        ? object.message : defaults.message
      const envelope = toCanonicalAgentToolErrorEnvelope({
        ...parsed,
        message,
        detected: codedMessage ? { ...parsed.detected, source_error_code: object.message } : parsed.detected,
        what_went_wrong: parsed.what_went_wrong?.trim() && parsed.what_went_wrong !== code
          ? parsed.what_went_wrong : defaults.what_went_wrong,
        corrective_action: parsed.corrective_action?.trim() && parsed.corrective_action !== code
          ? parsed.corrective_action : defaults.corrective_action,
        // Never weaken an explicit retry denial, even if another field suggests a retry.
        retryable_by_agent: parsed.retryable_by_agent === false || parsed.planner_retryable === false ? false
          : parsed.retryable_by_agent ?? parsed.planner_retryable ?? defaults.retryable_by_agent,
      })
      output = { ...object, ...envelope }
      changed = true
    }
    // These fields are execution envelopes. In particular, do not recurse into records, data,
    // detected, source text, or authored documents that may themselves contain code/message keys.
    for (const field of ['entries', 'errors', 'results', 'reads']) {
      if (Array.isArray(output[field])) output = { ...output, [field]: (output[field] as unknown[]).map(child => {
        const item = record(child)
        const executionEntry = field === 'errors' || (field === 'entries' && tool.startsWith('knowledge_')) ||
          (item && (failureStatuses.has(String(item.status)) || item.success === false || item.ok === false))
        return executionEntry ? normalize(child, field === 'errors') : child
      }) }
    }
    for (const field of ['error', 'result', 'tool_result']) {
      const child = record(output[field])
      if (child && (field === 'error' || failureStatuses.has(String(child.status)) || child.success === false || child.ok === false ||
          child.schema === 'canonical_agent_tool_error.v1')) {
        output = { ...output, [field]: normalize(child, field === 'error') }
      }
    }
    return output
  }
  let value: unknown
  try { value = JSON.parse(result) } catch {
    const parsed = parseCanonicalAgentToolError(result)
    if (!parsed) return result
    value = parsed
  }
  const normalized = normalize(value)
  return changed ? JSON.stringify(normalized, null, 2) : result
}
