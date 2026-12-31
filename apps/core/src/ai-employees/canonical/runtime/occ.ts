import { normalizeLegacyToolName } from '../tools/legacy-tool-names'

const TASK_STATUS_BATCH_OCC_TOOL = 'task_status_move'

const TASK_EXPECTED_TIMESTAMP_TOOLS = new Set([
  'task_subtask_create',
  'task_subtask_update',
  'task_subtask_complete',
  'task_comment_create',
  'task_result_create',
  'task_result_update',
  'task_result_finalize',
  'person_question_ask',
  'task_wait',
])

const SUBTASK_EXPECTED_TIMESTAMP_TOOLS = new Set(['task_subtask_update', 'task_subtask_complete'])

const RESULT_EXPECTED_TIMESTAMP_TOOLS = new Set(['task_result_update', 'task_result_finalize'])

export function shouldInjectTaskStatusBatchOcc(toolName: string): boolean {
  return normalizeLegacyToolName(toolName) === TASK_STATUS_BATCH_OCC_TOOL
}

export function shouldInjectExpectedTaskUpdatedAt(toolName: string): boolean {
  return TASK_EXPECTED_TIMESTAMP_TOOLS.has(normalizeLegacyToolName(toolName))
}

export function shouldInjectExpectedSubtaskUpdatedAt(toolName: string): boolean {
  return SUBTASK_EXPECTED_TIMESTAMP_TOOLS.has(normalizeLegacyToolName(toolName))
}

export function shouldInjectExpectedResultUpdatedAt(toolName: string): boolean {
  return RESULT_EXPECTED_TIMESTAMP_TOOLS.has(normalizeLegacyToolName(toolName))
}
