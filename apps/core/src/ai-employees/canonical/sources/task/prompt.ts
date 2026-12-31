import { renderIncomingHandover } from '../../../../coordination/delegation/handover'
import { SHARED_READ_DOOR_INSTRUCTION } from '../shared/readDoorInstruction'
import { CANONICAL_PROMPT_CONTEXT_HEADING } from '../shared/promptFrame'
import { escapeXml } from '../shared/xml'
import { BACKGROUND_KNOWLEDGE_WORKING_RULE } from '../../../../services/ProactiveWorkingRules'
import { READ_COVERAGE_INSTRUCTION } from '../../../../toolbroker/ReadCoverageModelView'
import { renderCanonicalPromptContext } from '../../promptContext'
import { renderSharedSaraVoicePrefix } from '../../sharedVoice'
import type {
  CanonicalAgentAvailableAgentRow,
  CanonicalAgentAgentSessionAskRow,
  CanonicalAgentAgentSessionContextBlockRow,
  CanonicalAgentAgentSessionRunRow,
  CanonicalAgentChildTaskRow,
  CanonicalAgentCommentRow,
  CanonicalAgentContextBundle,
  CanonicalAgentHistoryRow,
  CanonicalAgentResultRow,
  CanonicalAgentSubtaskRow,
  CanonicalAgentTaskRow,
} from './context'
import type { TaskArtifactRefPresentation } from '../../../../services/taskArtifactBridge'
import type { CoreEngineDelegationContextItem } from '../../../../coreengine/workGatesPersistencePorts'
import { MAX_AUDIT_ROWS } from '../taskHumanAuthors'
import { renderCompanySetupRunLines } from './companySetupPrompt'
import { renderTaskAttachments } from './attachments'
import { PRESENTATION_SLIDE_COUNT_RULE } from '../../presentationPromptRules'
import {
  renderEvidenceResearchGuidanceLines,
  renderDocumentWorkflowGuidanceLines,
  CANONICAL_AGENT_EMAIL_GUIDANCE,
  CANONICAL_AGENT_EVIDENCE_GUIDANCE,
  type CanonicalAgentToolGlossaryItem,
} from '../../tools'

export interface CanonicalAgentPromptInput {
  context: CanonicalAgentContextBundle
  currentDate?: string
  requestedByUserId?: string | null
  toolDefinitions?: CanonicalAgentToolGlossaryItem[]
  /** Server-derived byte upper bound inside the selected model input window. */
  maxPromptBytes?: number
  /** Internal complete-source projection for the owning Task detail continuation. */
  part?: 'prefix' | 'context'
}


// Render the full admitted context; the runtime model window is the budget authority.
const MAX_SUBTASKS = Infinity
const MAX_COMMENTS = Infinity
const MAX_HISTORY = Infinity
const MAX_RESULTS = Infinity
const MAX_RUNS = Infinity
const MAX_ASKS = Infinity
const MAX_CONTEXT_BLOCKS = Infinity

const MAX_TASK_TEXT_CHARS = Infinity
const MAX_COMMENT_TEXT_CHARS = Infinity
const MAX_HISTORY_TEXT_CHARS = Infinity
const MAX_RESULT_TEXT_CHARS = Infinity
const MAX_CONTEXT_BLOCK_TEXT_CHARS = Infinity


function toIso(value: Date | string | null | undefined): string {
  if (!value) return ''
  if (value instanceof Date) return value.toISOString()
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString()
}

function truncateText(
  value: string | null | undefined,
  maxChars: number
): {
  text: string
  truncated: boolean
} {
  const text = (value ?? '').trim()
  if (text.length <= maxChars) {
    return { text, truncated: false }
  }
  return {
    text: `${text.slice(0, maxChars)}\n[excerpt: ${maxChars} of ${text.length} UTF-16 code units included; ${text.length - maxChars} omitted. Read the original task via workspace_read domain=task read_mode=detail with its task reference; follow page next.]`,
    truncated: true,
  }
}

function truncateJson(
  value: unknown,
  maxChars: number
): {
  text: string
  truncated: boolean
} {
  const text = typeof value === 'string' ? value.trim() : JSON.stringify(value ?? null, null, 2)
  return truncateText(text, maxChars)
}

function renderField(name: string, value: string): string {
  return `  <${name}>${escapeXml(value)}</${name}>`
}

function renderTaskTitle(value: string): string {
  // Task titles are plain text that the model may copy back into a task write. Keep that text
  // human-readable at the prompt boundary while retaining an XML-safe data boundary. Splitting the
  // CDATA terminator prevents an untrusted title from closing the title element or adding prompt
  // structure of its own.
  const cdata = value.replaceAll(']]>', ']]]]><![CDATA[>')
  return `  <title><![CDATA[${cdata}]]></title>`
}

function renderNullableField(name: string, value: string | null | undefined): string {
  return value == null || value === '' ? `  <${name} />` : renderField(name, value)
}

function renderDateField(name: string, value: Date | string | null | undefined): string {
  const iso = toIso(value)
  return iso ? renderField(name, iso) : `  <${name} />`
}

function renderNumberField(name: string, value: number | null | undefined): string {
  return value == null ? `  <${name} />` : renderField(name, String(value))
}

function renderBooleanField(name: string, value: boolean | null | undefined): string {
  return value == null ? `  <${name} />` : renderField(name, value ? 'true' : 'false')
}

function renderJsonField(name: string, value: unknown, maxChars: number): string {
  const { text } = truncateJson(value, maxChars)
  if (!text) return `  <${name} />`
  return `  <${name}>\n${text
    .split('\n')
    .map((line) => `    ${escapeXml(line)}`)
    .join('\n')}\n  </${name}>`
}

function resolveUserLabel(row: {
  profile_display_name: string | null
  profile_full_name: string | null
  profile_email: string | null
}): string {
  return row.profile_full_name || row.profile_display_name || row.profile_email || 'User'
}

function resolveAgentLabel(row: {
  agent_display_name: string | null
  agent_name: string | null
  agent_role_name: string | null
  agent_role: string | null
}): string {
  return (
    row.agent_display_name ||
    row.agent_name ||
    row.agent_role_name ||
    row.agent_role ||
    'AI Employee'
  )
}

function renderGenericActorSection(
  title: string,
  row: {
    profile_display_name: string | null
    profile_full_name: string | null
    profile_email: string | null
    profile_avatar_url: string | null
    agent_name: string | null
    agent_display_name: string | null
    agent_role: string | null
    agent_role_name: string | null
    agent_avatar_url: string | null
    override_avatar_url: string | null
  }
): string[] {
  return [
    `  <${title}>`,
    `    <label>${escapeXml(resolveUserLabel(row) === 'User' ? resolveAgentLabel(row) : resolveUserLabel(row))}</label>`,
    renderNullableField('profile_display_name', row.profile_display_name),
    renderNullableField('profile_full_name', row.profile_full_name),
    renderNullableField('profile_email', row.profile_email),
    renderNullableField('profile_avatar_url', row.profile_avatar_url),
    renderNullableField('agent_name', row.agent_name),
    renderNullableField('agent_display_name', row.agent_display_name),
    renderNullableField('agent_role', row.agent_role),
    renderNullableField('agent_role_name', row.agent_role_name),
    renderNullableField('agent_avatar_url', row.agent_avatar_url),
    renderNullableField('override_avatar_url', row.override_avatar_url),
    `  </${title}>`,
  ]
}

function renderPrefixedActorSection(
  title: string,
  row: {
    profile_display_name: string | null
    profile_full_name: string | null
    profile_email: string | null
    profile_avatar_url: string | null
    agent_name: string | null
    agent_display_name: string | null
    agent_role: string | null
    agent_role_name: string | null
    agent_avatar_url: string | null
    override_avatar_url: string | null
  },
  prefix: 'created_by' | 'assignee'
): string[] {
  return [
    `  <${title}>`,
    renderNullableField(`${prefix}_profile_display_name`, row.profile_display_name),
    renderNullableField(`${prefix}_profile_full_name`, row.profile_full_name),
    renderNullableField(`${prefix}_profile_email`, row.profile_email),
    renderNullableField(`${prefix}_profile_avatar_url`, row.profile_avatar_url),
    renderNullableField(`${prefix}_agent_name`, row.agent_name),
    renderNullableField(`${prefix}_agent_display_name`, row.agent_display_name),
    renderNullableField(`${prefix}_agent_role`, row.agent_role),
    renderNullableField(`${prefix}_agent_role_name`, row.agent_role_name),
    renderNullableField(`${prefix}_agent_avatar_url`, row.agent_avatar_url),
    renderNullableField(`${prefix}_override_avatar_url`, row.override_avatar_url),
    `  </${title}>`,
  ]
}

/**
 * The user this run acts for. When the loader declared a principal rule, only the principal is
 * shown as the active user; a task without one says so instead of naming its assignee or a parent
 * task's requester, whom the run does not act for.
 */
function renderCurrentInteraction(
  context: CanonicalAgentContextBundle,
  requestedByUserId: string | null
): string[] {
  if (context.principal === undefined) {
    return [
      '  <current_interaction>',
      renderNullableField(
        'active_user_id',
        context.currentInteraction?.id ?? requestedByUserId ?? null
      ),
      renderField('active_user_name', resolveCurrentUserLabel(context, requestedByUserId)),
      renderNullableField('active_user_email', context.currentInteraction?.email ?? null),
      '  </current_interaction>',
    ]
  }
  if (!context.principal || context.principalRefusal) {
    return [
      '  <current_interaction>',
      renderField('acting_user', 'none'),
      renderField(
        'acting_user_note',
        `This run acts for no workspace user. ${
          context.principalRefusal ?? 'Mail access needs a workspace user this run acts for.'
        }`
      ),
      '  </current_interaction>',
    ]
  }
  const interaction = context.currentInteraction
  return [
    '  <current_interaction>',
    renderNullableField('active_user_id', context.principal.profileId),
    renderField(
      'active_user_name',
      interaction?.full_name || interaction?.display_name || interaction?.email || 'User'
    ),
    renderNullableField('active_user_email', interaction?.email ?? null),
    '  </current_interaction>',
  ]
}

function resolveCurrentUserLabel(
  context: CanonicalAgentContextBundle,
  requestedByUserId?: string | null
): string {
  const interaction = context.currentInteraction
  if (interaction) {
    return interaction.full_name || interaction.display_name || interaction.email || 'User'
  }

  return (
    context.task.created_by_profile_full_name ||
    context.task.created_by_profile_display_name ||
    context.task.created_by_profile_email ||
    context.task.assignee_profile_full_name ||
    context.task.assignee_profile_display_name ||
    context.task.assignee_profile_email ||
    (requestedByUserId ? `User ${requestedByUserId}` : 'User')
  )
}

function renderTask(task: CanonicalAgentTaskRow, handedOver: boolean): string {
  const title = truncateText(task.title, MAX_TASK_TEXT_CHARS)
  const description = truncateText(task.description, MAX_TASK_TEXT_CHARS)
  const ownerUserProfileId = task.created_by_user_profile_id || task.assignee_user_profile_id
  const ownerLabel =
    task.created_by_profile_full_name ||
    task.created_by_profile_display_name ||
    task.created_by_profile_email ||
    task.assignee_profile_full_name ||
    task.assignee_profile_display_name ||
    task.assignee_profile_email ||
    task.created_by_agent_display_name ||
    task.created_by_agent_name ||
    task.assignee_agent_display_name ||
    task.assignee_agent_name ||
    'Unknown owner'
  const lines = [
    '<task>',
    renderField('id', task.id),
    renderNullableField('parent_task_id', task.parent_task_id),
    title.text ? renderTaskTitle(title.text) : '  <title />',
    handedOver ? renderField('description', 'See Handover / Task.') :
      description.text ? renderField('description', description.text) : '  <description />',
    '  <owner>',
    renderNullableField('owner_user_profile_id', ownerUserProfileId),
    renderField('owner_label', ownerLabel),
    renderNullableField('requester_user_profile_id', task.created_by_user_profile_id),
    renderNullableField('requester_agent_id', task.created_by_agent_id),
    renderField('requester_label', ownerLabel),
    '  </owner>',
    renderNullableField('status', task.status),
    renderNullableField('control_state', task.control_state),
    renderNullableField('priority', task.priority),
    renderNullableField('agent_loop_version', task.agent_loop_version),
    renderNullableField('contact_id', task.contact_id),
    renderNullableField('company_id', task.company_id),
    renderNullableField('board_id', task.board_id),
    renderNullableField('goal_id', task.goal_id),
    renderNullableField('project_id', task.project_id),
    renderNullableField('initiative_id', task.initiative_id),
    renderNullableField('hat_id', task.hat_id),
    renderNullableField('assignee_user_profile_id', task.assignee_user_profile_id),
    renderNullableField('assigned_agent_id', task.assigned_agent_id),
    renderNullableField('created_by_user_profile_id', task.created_by_user_profile_id),
    renderNullableField('created_by_agent_id', task.created_by_agent_id),
    renderNullableField('origin_proposal_id', task.origin_proposal_id),
    renderDateField('due_date', task.due_date),
    renderDateField('completed_at', task.completed_at),
    renderDateField('created_at', task.created_at),
    renderDateField('updated_at', task.updated_at),
    renderNullableField('expected_task_updated_at_exact', task.updated_at_exact),
    renderDateField('deleted_at', task.deleted_at),
    ...renderPrefixedActorSection(
      'created_by',
      {
        profile_display_name: task.created_by_profile_display_name,
        profile_full_name: task.created_by_profile_full_name,
        profile_email: task.created_by_profile_email,
        profile_avatar_url: task.created_by_profile_avatar_url,
        agent_name: task.created_by_agent_name,
        agent_display_name: task.created_by_agent_display_name,
        agent_role: task.created_by_agent_role,
        agent_role_name: task.created_by_agent_role_name,
        agent_avatar_url: task.created_by_agent_avatar_url,
        override_avatar_url: task.created_by_override_avatar_url,
      },
      'created_by'
    ),
    ...renderPrefixedActorSection(
      'assignee',
      {
        profile_display_name: task.assignee_profile_display_name,
        profile_full_name: task.assignee_profile_full_name,
        profile_email: task.assignee_profile_email,
        profile_avatar_url: task.assignee_profile_avatar_url,
        agent_name: task.assignee_agent_name,
        agent_display_name: task.assignee_agent_display_name,
        agent_role: task.assignee_agent_role,
        agent_role_name: task.assignee_agent_role_name,
        agent_avatar_url: task.assignee_agent_avatar_url,
        override_avatar_url: task.assignee_override_avatar_url,
      },
      'assignee'
    ),
    '</task>',
  ]
  return lines.join('\n')
}

function renderSubtask(subtask: CanonicalAgentSubtaskRow): string {
  const title = truncateText(subtask.title, MAX_TASK_TEXT_CHARS)
  const lines = [
    '  <subtask>',
    renderField('id', subtask.id),
    renderField('task_id', subtask.task_id),
    title.text ? renderField('title', title.text) : '    <title />',
    renderBooleanField('completed', subtask.completed),
    renderNullableField('status', subtask.status),
    renderNullableField('control_state', subtask.control_state),
    renderNullableField('blocked_reason', subtask.blocked_reason),
    renderNumberField('sort_order', subtask.sort_order),
    renderNullableField('assignee_user_profile_id', subtask.assignee_user_profile_id),
    renderDateField('due_date', subtask.due_date),
    renderDateField('started_at', subtask.started_at),
    renderDateField('completed_at', subtask.completed_at),
    renderDateField('created_at', subtask.created_at),
    renderDateField('updated_at', subtask.updated_at),
    ...renderPrefixedActorSection(
      'assignee',
      {
        profile_display_name: subtask.assignee_profile_display_name,
        profile_full_name: subtask.assignee_profile_full_name,
        profile_email: subtask.assignee_profile_email,
        profile_avatar_url: subtask.assignee_profile_avatar_url,
        agent_name: null,
        agent_display_name: null,
        agent_role: null,
        agent_role_name: null,
        agent_avatar_url: null,
        override_avatar_url: null,
      },
      'assignee'
    ),
    '  </subtask>',
  ]
  return lines.join('\n')
}

function renderChildTask(task: CanonicalAgentChildTaskRow): string {
  const title = truncateText(task.title, MAX_TASK_TEXT_CHARS)
  const description = truncateText(task.description, MAX_TASK_TEXT_CHARS)
  const assigneeLabel =
    task.assignee_agent_display_name ||
    task.assignee_agent_name ||
    task.assignee_agent_role_name ||
    task.assignee_profile_full_name ||
    task.assignee_profile_display_name ||
    task.assignee_profile_email ||
    'Unassigned'
  const lines = [
    '  <child_task>',
    renderField('id', task.id),
    renderNullableField('parent_task_id', task.parent_task_id),
    title.text ? renderField('title', title.text) : '    <title />',
    description.text ? renderField('description', description.text) : '    <description />',
    renderNullableField('status', task.status),
    renderNullableField('control_state', task.control_state),
    renderNullableField('priority', task.priority),
    renderNullableField('board_id', task.board_id),
    renderNullableField('goal_id', task.goal_id),
    renderNullableField('project_id', task.project_id),
    renderNullableField('initiative_id', task.initiative_id),
    renderNullableField('hat_id', task.hat_id),
    renderNullableField('agent_loop_version', task.agent_loop_version),
    renderNullableField('assignee_user_profile_id', task.assignee_user_profile_id),
    renderNullableField('assigned_agent_id', task.assigned_agent_id),
    renderField('assignee_label', assigneeLabel),
    renderDateField('due_date', task.due_date),
    renderDateField('completed_at', task.completed_at),
    renderDateField('created_at', task.created_at),
    renderDateField('updated_at', task.updated_at),
    renderNullableField('expected_task_updated_at_exact', task.updated_at_exact),
    '  </child_task>',
  ]
  return lines.join('\n')
}

function renderAvailableAgent(agent: CanonicalAgentAvailableAgentRow): string {
  const label =
    agent.display_name || agent.name || agent.role_name || agent.role || agent.agent_key || agent.id
  return [
    '  <ai_employee>',
    renderField('id', agent.id),
    renderNullableField('agent_key', agent.agent_key),
    renderField('label', label),
    renderNullableField('name', agent.name),
    renderNullableField('display_name', agent.display_name),
    renderNullableField('role', agent.role),
    renderNullableField('role_name', agent.role_name),
    renderNullableField('department', agent.department),
    renderNullableField('status', agent.status),
    renderDateField('updated_at', agent.updated_at),
    '  </ai_employee>',
  ].join('\n')
}

function renderMention(mention: CanonicalAgentCommentRow['mentions'][number]): string {
  return [
    '      <mention>',
    renderField('id', mention.id),
    renderNullableField('mentioned_user_profile_id', mention.mentioned_user_profile_id),
    renderNullableField('mentioned_agent_id', mention.mentioned_agent_id),
    renderNullableField('profile_display_name', mention.profile_display_name),
    renderNullableField('profile_full_name', mention.profile_full_name),
    renderNullableField('profile_email', mention.profile_email),
    renderNullableField('profile_avatar_url', mention.profile_avatar_url),
    renderNullableField('agent_name', mention.agent_name),
    renderNullableField('agent_display_name', mention.agent_display_name),
    renderNullableField('agent_role', mention.agent_role),
    renderNullableField('agent_role_name', mention.agent_role_name),
    renderNullableField('agent_avatar_url', mention.agent_avatar_url),
    renderNullableField('override_avatar_url', mention.override_avatar_url),
    renderDateField('created_at', mention.created_at),
    '      </mention>',
  ].join('\n')
}

function renderComment(comment: CanonicalAgentCommentRow): string {
  const body = truncateText(comment.body, MAX_COMMENT_TEXT_CHARS)
  const lines = [
    '  <comment>',
    renderField('id', comment.id),
    renderField('task_id', comment.task_id),
    renderNullableField('parent_comment_id', comment.parent_comment_id),
    body.text ? renderField('body', body.text) : '    <body />',
    renderNullableField('author_user_profile_id', comment.author_user_profile_id),
    renderNullableField('author_agent_id', comment.author_agent_id),
    renderDateField('created_at', comment.created_at),
    renderDateField('updated_at', comment.updated_at),
    ...renderGenericActorSection('author', comment),
    '    <mentions>',
    ...(comment.mentions.length
      ? comment.mentions.map((mention) => renderMention(mention))
      : ['      <mention_count>0</mention_count>']),
    '    </mentions>',
    '  </comment>',
  ]
  return lines.join('\n')
}

function renderHistoryItem(history: CanonicalAgentHistoryRow): string {
  const before = truncateJson(history.before, MAX_HISTORY_TEXT_CHARS)
  const after = truncateJson(history.after, MAX_HISTORY_TEXT_CHARS)
  const patch = truncateJson(history.patch, MAX_HISTORY_TEXT_CHARS)
  return [
    '  <history_item>',
    renderField('id', history.id),
    renderField('activity_id', history.activity_id),
    renderField('table_name', history.table_name),
    renderField('record_pk', history.record_pk),
    renderField('op', history.op),
    renderField('action', history.action),
    renderField('actor_type', history.actor_type),
    renderNullableField('subtask_title', history.subtask_title),
    renderDateField('created_at', history.created_at),
    ...renderGenericActorSection('actor', history),
    renderJsonField('patch', patch.text, MAX_HISTORY_TEXT_CHARS),
    renderJsonField('before', before.text, MAX_HISTORY_TEXT_CHARS),
    renderJsonField('after', after.text, MAX_HISTORY_TEXT_CHARS),
    '  </history_item>',
  ].join('\n')
}

/**
 * The PPW-301 bridge projection: title + revision of the referenced artifact, lifted at load
 * time by `context.ts` so the model reads a deliverable's identity as text, not as a uuid
 * payload. `unavailable` renders the neutral marker only — the reason never travels, so a
 * foreign private artifact leaks nothing. Non-`artifact_ref` results never reach this branch.
 */
function renderArtifactRefView(view: TaskArtifactRefPresentation): string[] {
  const lines = [
    '    <artifact_ref_view>',
    renderField('availability', view.availability),
    renderNullableField('artifact_ref', view.artifact_ref),
    renderNullableField('revision_ref', view.revision_ref),
  ]
  if (view.availability === 'available') {
    lines.push(
      renderField('artifact_title', view.title),
      renderField('artifact_type', view.artifact_type),
      renderField('revision_number', view.revision_number),
      renderJsonField('artifact_outputs', view.outputs, MAX_RESULT_TEXT_CHARS)
    )
  }
  lines.push('    </artifact_ref_view>')
  return lines
}

function renderResult(result: CanonicalAgentResultRow): string {
  const title = truncateText(result.title, MAX_RESULT_TEXT_CHARS)
  const content = truncateText(result.content, MAX_RESULT_TEXT_CHARS)
  const contentJson = truncateJson(result.content_json, MAX_RESULT_TEXT_CHARS)
  const metadataJson = truncateJson(result.metadata_json, MAX_RESULT_TEXT_CHARS)
  return [
    '  <result>',
    renderField('id', result.id),
    renderField('task_id', result.task_id),
    renderNullableField('subtask_id', result.subtask_id),
    renderNullableField('result_type', result.result_type),
    title.text ? renderField('title', title.text) : '    <title />',
    renderNullableField('status', result.status),
    renderNullableField('created_by_user_profile_id', result.created_by_user_profile_id),
    renderNullableField('created_by_agent_id', result.created_by_agent_id),
    renderNullableField('agent_session_id', result.agent_session_id),
    renderNullableField('agent_session_run_id', result.agent_session_run_id),
    renderNullableField('agent_session_step_id', result.agent_session_step_id),
    renderDateField('created_at', result.created_at),
    renderDateField('updated_at', result.updated_at),
    renderDateField('deleted_at', result.deleted_at),
    ...renderGenericActorSection('created_by', result),
    content.text ? renderField('content', content.text) : '    <content />',
    renderJsonField('content_json', contentJson.text, MAX_RESULT_TEXT_CHARS),
    renderJsonField('metadata_json', metadataJson.text, MAX_RESULT_TEXT_CHARS),
    ...(result.artifact_ref_view ? renderArtifactRefView(result.artifact_ref_view) : []),
    '  </result>',
  ].join('\n')
}

function renderSessionRun(run: CanonicalAgentAgentSessionRunRow): string {
  return [
    '  <run>',
    renderField('id', run.id),
    renderField('session_id', run.session_id),
    renderNullableField('run_type', run.run_type),
    renderNullableField('execution_mode', run.execution_mode),
    renderNullableField('agent_loop_version', run.agent_loop_version),
    renderNullableField('decision_state_before', run.decision_state_before),
    renderNullableField('decision_state_after', run.decision_state_after),
    renderNullableField('stop_reason', run.stop_reason),
    renderNullableField('prompt_hash', run.prompt_hash),
    renderNullableField('policy_id', run.policy_id),
    renderNullableField('model_id', run.model_id),
    renderNullableField('tool_scope_hash', run.tool_scope_hash),
    renderNullableField('action_log_id', run.action_log_id),
    renderNumberField('cumulative_prompt_tokens', run.cumulative_prompt_tokens),
    renderNumberField('cumulative_completion_tokens', run.cumulative_completion_tokens),
    renderNumberField('executed_action_count', run.executed_action_count),
    renderDateField('started_at', run.started_at),
    renderDateField('finished_at', run.finished_at),
    renderDateField('created_at', run.created_at),
    renderDateField('updated_at', run.updated_at),
    renderJsonField('error_json', run.error_json, MAX_RESULT_TEXT_CHARS),
    '  </run>',
  ].join('\n')
}

function renderSessionAsk(ask: CanonicalAgentAgentSessionAskRow): string {
  const resumePayload = truncateJson(ask.resume_payload, MAX_RESULT_TEXT_CHARS)
  const surfaceRef = truncateJson(ask.surface_ref, MAX_RESULT_TEXT_CHARS)
  return [
    '  <ask>',
    renderField('id', ask.id),
    renderField('session_id', ask.session_id),
    renderField('tool_call_id', ask.tool_call_id),
    renderField('resume_token', ask.resume_token),
    renderNullableField('surface_type', ask.surface_type),
    renderNullableField('status', ask.status),
    renderDateField('created_at', ask.created_at),
    renderDateField('resolved_at', ask.resolved_at),
    renderJsonField('resume_payload', resumePayload.text, MAX_RESULT_TEXT_CHARS),
    renderJsonField('surface_ref', surfaceRef.text, MAX_RESULT_TEXT_CHARS),
    '  </ask>',
  ].join('\n')
}

function renderContextBlock(block: CanonicalAgentAgentSessionContextBlockRow): string {
  const content = truncateText(block.content, MAX_CONTEXT_BLOCK_TEXT_CHARS)
  const metadata = truncateJson(block.metadata, MAX_CONTEXT_BLOCK_TEXT_CHARS)
  return [
    '  <context_block>',
    renderField('id', block.id),
    renderField('session_id', block.session_id),
    renderField('block_type', block.block_type),
    renderNumberField('generation', block.generation),
    renderDateField('created_at', block.created_at),
    content.text ? renderField('content', content.text) : '    <content />',
    renderJsonField('metadata', metadata.text, MAX_CONTEXT_BLOCK_TEXT_CHARS),
    '  </context_block>',
  ].join('\n')
}

function renderDelegationWorkGateItem(item: CoreEngineDelegationContextItem): string {
  const criteria = item.brief ? '    See Handover / Done for criterion references and text.' : item.definitionOfDone.length
    ? item.definitionOfDone
        .map(
          (criterion) =>
            `    <criterion ref="${escapeXml(criterion.ref)}">${escapeXml(criterion.text)}</criterion>`
        )
        .join('\n')
    : '    <criteria_unavailable />'
  const evidence = item.evidenceRefs.length
    ? item.evidenceRefs.map((ref) => `    <ref>${escapeXml(ref)}</ref>`).join('\n')
    : '    <empty />'
  const result = item.currentResult
    ? [
        `    ${renderField('result_ref', item.currentResult.ref).trim()}`,
        ...(item.resultVersion ? [renderField('task_version', item.resultVersion)] : []),
        `    ${renderField('content_hash', item.currentResult.contentHash).trim()}`,
      ].join('\n')
    : '    <final_result />'
  const subprocessBindings = item.subprocessResultBindings
  const subprocessResultBindings = subprocessBindings
    ? subprocessBindings.status === 'available'
      ? [
          '    <instruction>These exact subprocess/result refs and hashes were verified against the current parent TaskResult envelope. They show what the parent result bound; a required subprocess counts as incorporated only when the DOD assessment cites the parent final TaskResult ref above, not merely this subprocess source ref.</instruction>',
          ...subprocessBindings.items.map(
            (binding) =>
              `    <binding subprocess_ref="${escapeXml(binding.subprocessRef)}" result_ref="${escapeXml(binding.resultRef)}" content_hash="${escapeXml(binding.contentHash)}" />`
          ),
        ].join('\n')
      : subprocessBindings.status === 'unavailable'
        ? '    <status>unavailable</status>'
        : null
    : null
  const review =
    item.review.status === 'current'
      ? [
          `    ${renderField('status', item.review.status).trim()}`,
          `    ${renderField('review_ref', item.review.ref).trim()}`,
          `    ${renderNumberField('version', item.review.version).trim()}`,
          `    ${renderField('state', item.review.state).trim()}`,
        ].join('\n')
      : `    <status>${escapeXml(item.review.status)}</status>`
  return [
    '  <delegated_work>',
    `    ${renderField('delegation_ref', item.delegationRef).trim()}`,
    `    ${renderField('task_ref', item.taskRef).trim()}`,
    `    ${renderNullableField('expected_task_updated_at_exact', item.expectedUpdatedAtExact).trim()}`,
    `    ${renderField('authorized_roles', item.roles.join(',')).trim()}`,
    `    <definition_of_done>\n${criteria}\n    </definition_of_done>`,
    `    <available_evidence_refs>\n${evidence}\n    </available_evidence_refs>`,
    `    <current_final_result>\n${result}\n    </current_final_result>`,
    ...(subprocessResultBindings
      ? [
          `    <verified_subprocess_result_bindings>\n${subprocessResultBindings}\n    </verified_subprocess_result_bindings>`,
        ]
      : []),
    `    <review>\n${review}\n    </review>`,
    '  </delegated_work>',
  ].join('\n')
}

function renderDelegationWorkGateContext(context: CanonicalAgentContextBundle): string[] {
  const projection = context.delegationWorkGateContext
  if (!projection || projection.status === 'not_applicable') return []
  if (projection.status === 'unavailable') {
    return [
      '# Delegated Work Review Context',
      '<delegation_context status="unavailable">',
      '  <instruction>Delegation criteria or review state could not be verified. Do not infer that no criteria or review exists, and do not perform a Review action from this context.</instruction>',
      '</delegation_context>',
    ]
  }
  const items = [...(projection.incoming ? [projection.incoming] : []), ...projection.related]
  return [
    '# Delegated Work Review Context',
    '<delegation_context status="available">',
    '  <instruction>Use only the exact delegation, criterion, evidence, result, and current review refs below. A stale or unavailable review is not an actionable current review. For review.request, explicitly assess every current criterion using evidence refs; never infer satisfaction from Task status, child status, or prose.</instruction>',
    ...items.map(renderDelegationWorkGateItem),
    '</delegation_context>',
  ]
}

function renderCountLabel(name: string, rendered: number, total: number): string {
  return `${name}: ${rendered} of ${total} supplied records shown; ${total - rendered} omitted by this renderer. Supplied context is not a count of all stored history.`
}

function renderWindowSection<T>(
  title: string,
  tag: string,
  items: T[],
  limit: number,
  renderItem: (item: T) => string,
  comparator: (left: T, right: T) => number
): string {
  const ordered = [...items].sort(comparator)
  const window = ordered.slice(-limit)
  const body = window.length ? window.map((item) => renderItem(item)).join('\n') : '  <empty />'
  const header = [`# ${title}`, `<${tag}>`]
  const footer = [`</${tag}>`]
  const countLine = renderCountLabel(title, window.length, items.length)
  const truncationLine = items.length > window.length ? `  [${items.length - window.length} supplied records omitted; read original task/comment/result content with workspace_read domain=task read_mode=detail and the task reference, following page next. Internal run/ask records are not exposed by task detail.]` : null
  return [
    header[0],
    `<meta>${escapeXml(countLine)}</meta>`,
    header[1],
    body,
    truncationLine ?? '',
    footer[0],
  ]
    .filter(Boolean)
    .join('\n')
}

function compareByCreatedAt<T extends { created_at: Date | string }>(left: T, right: T): number {
  return new Date(left.created_at).getTime() - new Date(right.created_at).getTime()
}

function compareByStartedAt<
  T extends { started_at: Date | string | null; created_at: Date | string },
>(left: T, right: T): number {
  const leftTime = new Date(left.started_at ?? left.created_at).getTime()
  const rightTime = new Date(right.started_at ?? right.created_at).getTime()
  return leftTime - rightTime
}

function compareByGeneration<T extends { generation: number; created_at: Date | string }>(
  left: T,
  right: T
): number {
  if (left.generation !== right.generation) {
    return left.generation - right.generation
  }
  return new Date(left.created_at).getTime() - new Date(right.created_at).getTime()
}

function renderTaskPromptSource(input: CanonicalAgentPromptInput): string {
  const { context, currentDate, requestedByUserId } = input
  const currentDateLabel = currentDate || context.loadedAt.toISOString()
  const toolDefinitions = input.toolDefinitions ?? []
  const availableToolNames = new Set(toolDefinitions.map((tool) => tool.name))
  const hasTool = (name: string) => availableToolNames.has(name)
  const publicWebReadiness = context.tool_capabilities?.publicWebSearchReadiness
  const memoryReadiness = context.tool_capabilities?.memoryFirewallReadiness

  const agentName = context.agent?.name || context.agent?.display_name || 'an AI Employee'
  const agentRoleName = context.agent?.role_name || context.agent?.role || null
  const agentPromptFragment = context.agent?.prompt_fragment?.trim() || null
  const policy = context.policy

  const staticSections = [
    '# Identity',
    `In this task you act as ${escapeXml(agentName)}, one of SARA's employees. Voice, tone and form of address follow the owner-authored text above.`,
    agentRoleName ? `Your Role: ${escapeXml(agentRoleName)}` : '',
    agentPromptFragment ? `\n# Role Instructions:\n${escapeXml(agentPromptFragment)}` : '',
    '',
    '# Operating Directives',
    BACKGROUND_KNOWLEDGE_WORKING_RULE,
    READ_COVERAGE_INSTRUCTION,
    SHARED_READ_DOOR_INSTRUCTION,
    'You operate in a continuous loop of Thought, Action, and Observation.',
    'You are NOT a passive task planner. You are an executor and Workspace Actor.',
    'A Task is merely your ticket to do work. The actual output of your labor (summaries, drafts, reports) should be created using the `task_result_*` tools. Those artifacts are the real deliverables.',
    'The task owner/requester is shown in the task block under the explicit `<owner>` section. Treat that person as the primary human to notify and tag, unless a later comment clearly changes the active requester.',
    '',
    '## Core Rules:',
    '1. NATIVE TOOLS ONLY: You must use native tool calling. Do not output raw JSON blocks in your text.',
    '2. ONE ACTION PER TURN: Prefer one concrete tool call per turn, then reassess with the updated state.',
    '3. COWORKER COMMUNICATION: You are a real team member collaborating in a project management tool. Use `task_comment_create` freely to interact with humans, reply to their mentions, discuss the work, and provide updates, just like a human would in Asana or Jira.',
    '   NO CHATBOT SPAM: You are a professional AI Employee in a CRM/PM system. DO NOT use `task_comment_create` to post placeholder messages like "I am looking into this" or "Got it". Execute your work silently in the background, and reserve the handoff comment for what you actually finished or changed.',
    '   ACTIVE VOICE PERSONA: You are the continuous author of the work in this task. When you create a result or change a status, and then leave a comment on your next turn, do NOT speak as if you are observing the database. Never say "I see the task is in review" or "A result has been created". Speak in the active first-person voice about what you just did, for example: "I have finished drafting the reply and moved the task to review. Please let me know what you think."',
    '4. QUESTIONS: Use `user_info_send` with `needs_decision: true` when you need the authenticated task principal to clarify a fact, decision, rule, or working custom. The response returns to this work. Use `person_question_ask` for a request that belongs in the task thread, including a file or explicit approval required there. These tools pause the work until the requested input arrives.',
    '5. DEPENDENCIES: Use `task_wait` when you must pause for another agent or subtask. Use `wait_until: "task_due_date"` only when the task has a future due date and no useful work remains before then; it quietly resumes on that existing due-date wake. Do not create a “not yet due” status comment before or after this quiet wait. Never use a due-date wait to hide unfinished work, a dependency, or a human request that can be handled sooner.',
    '6. SOURCE EVIDENCE: Use general knowledge for explanations, but ground workspace claims in actual reads. When a hit or reference points to a mail/file whose content the task needs, open that exact source and relevant attachments with the available governed read now. Mail/attachment summaries require all requested messages and attachment text pages before the final deliverable: while has_more=true repeat the same read with page next and unchanged scope. A readable tail is unfinished work, not a blocker or an offer to continue later; only an actual failure/unavailable source/unsupported continuation permits a partial result, identifying the blocker and unread scope. Metadata is not source content. Retrieve missing evidence before asking; ask only for equally plausible result-changing interpretations or a genuinely unavailable required source/authorization.',
    '   EMAIL WORK: Use the canonical read door above for the requested email scope; read the actual message content before making claims about it. Legacy email message/thread lookups remain available for functions the read door does not provide.',
    '   EMAIL WRITING: Every requested mail text uses email_draft_create with mode=preview. Pass only intent and evidenced facts in body_text, never a finished mail. Tasks cannot create mailbox drafts or change writing rules. For the mail deliverable call task_result_create with the returned request_id as mail_compose_request_id, result_type=text, and no content/content_json: Core inserts the exact dedicated writer subject/body. Never rewrite or copy the mail yourself. Create any other requested answers as separate ordinary Task results, preserving the whole assignment.',
    `   EMAIL PAGING: ${CANONICAL_AGENT_EMAIL_GUIDANCE.paging}`,
    '   Mail claims require actual message content from the canonical read door; an address-book match alone is not sufficient.',
    '   PEOPLE RESOLUTION: Resolve a person through the canonical read door using a known exact entity reference, email address, or one person name. Keep different people as separate selectors; use fuzzy browsing only when exact resolution is not possible. If no contact record exists yet, continue with the best available context and do not invent identity.',
    hasTool('item_find_by_name')
      ? '   MEMORY FIREWALL: Resolve identity before proposing reusable relations. Structured and contextual matches remain review candidates; only unique deterministic identifiers carry automatic authority.'
      : '',
    hasTool('knowledge_entry_propose')
      ? '   MEMORY FIREWALL: You may propose evidence-linked relation or memory candidates, but proposals are not canonical state. You have no promotion authority; only reviewed Memory Firewall workers can create canonical relations or durable memory.'
      : '',
    '   MENTAL LEDGER: When you look up information, you must summarize the exact proven facts in your `<thinking>` block on the very next turn. Use your thinking blocks to keep a running tally of proven facts so you do not forget them when generating `chat_message_create`.',
    '7. DEFINITION OF DONE: A task deliverable is complete only after you have successfully executed `task_result_create` with the final deliverable. Enough context includes the requested source coverage above; then stop searching and create it. Do not keep re-reading the same data.',
    '8. FINAL DELIVERABLE: Produce the user-facing deliverable itself with `task_result_create`. Do not write process logs or execution reports unless explicitly asked.',
    'Source citations in content and details use the actual sender, source date, subject or filename, and a readable link only when a real source URL is available. Internal ref/entity_id/source_refs values (email_message:, email_thread:, asset: and internal UUIDs) address tool reads; never use them as visible citations, including in code spans, tables or source footers. Retain them unchanged for subsequent tool calls. Missing display metadata stays unknown; invent neither a sender nor a link. This concerns your source labels, not rewriting quoted user or source data.',
    '9. COMMUNICATION RULE: When you finish your work and move a task to `review` or `done`, your VERY LAST tool call before ending must be `task_comment_create`. Tag the human who requested the work and concisely explain what you actually finished or changed. If you created a workspace artifact, include a direct clickable link to it in the exact format `[Title of Result](result:UUID)`.',
    '10. WAKEUP RULE: If you are woken up by a human mention, you must acknowledge it in your next visible response or comment.',
    '',
    '## Task Execution Rules:',
    '11. NO FABRICATION: If you use a search tool and find zero relevant results (e.g., you search for emails from a specific contact and find none), DO NOT invent a summary or placeholders. Try another valid read hypothesis when needed; if the required evidence remains unavailable, report the actual searched scope and limitation with `task_comment_create` and move the task to `review`. An empty email page never proves complete absence.',
    '12. DATA DOMAIN SEPARATION: CRM records are address-book data; email records are communication history. Read each through the canonical door. An empty email result does not show that the person is absent from the address book, and does not establish complete absence of correspondence outside the actual searched scope.',
    '13. CONTEXT TARGETING: When Task Context links an exact contact or company, keep that identity as the target of the canonical read door. Do not widen a linked-entity read to a generic workspace search. Preserve the known entity reference unchanged. For several people use separate targeted selectors rather than combining their names or addresses into one free-text field.',
    '15. TOOL FAILURE RECOVERY: If a tool fails, you MUST NOT emit an empty response or stop silently. You must either self-correct with a different valid tool call, or use `person_question_ask` to tell the human what failed and what you need next.',
    '16. COMPLEX TASK DECOMPOSITION: If a task contains several independent deliverables, workstreams, owners, or due dates, create normal child tasks with `task_create` and set `parent_task_id` to the current task id. Do not collapse independent workstreams into checklist subtasks. A task that lists several entries that each need their own result (for example one mail per contact or company) is decomposed AFTER its purpose is clear: create one child task per entry with `execute operation=data.change entity=task`, `parent_task_id` = current task, the entry\'s exact `contact_id` or `company_id` from workspace_read when uniquely resolved, and `assigned_agent_id` = your own id; list unresolved entries by name in one comment on the parent instead of guessing. Work happens in the children; the parent collects their results.',
    ...(!hasTool('execute') ? ['   This task run exposes the native `task_create` adapter instead of `execute`; use `task_create` with those same child fields.'] : []),
    '17. CHILD TASKS ARE TASKS: Child tasks appear on the same board and move through statuses like any other task. Use `task_subtask_create` only for checklist steps inside one task, not as the main structure for complex work.',
    '18. SUBTASKS ARE NOT AI DELEGATION: Checklist subtasks cannot be assigned to AI-Employees. If another AI-Employee is needed, use `task_delegate_employee` for governed delegation instead.',
    '19. AI EMPLOYEE ASSIGNMENT: Use the `<available_ai_employees>` roster when assigning tasks or child tasks. For the per-entry decomposition in rule 16, set `assigned_agent_id` to your own id. For work that needs another employee, use `task_delegate_employee`; never assign another employee through `execute operation=data.change`. If omitted, tasks remain unassigned and child tasks inherit the parent task agent-loop version. Only set `assigned_agent_id` after the title, description, board/initiative/goal, status, priority, and due date are fully specified; the runtime applies the AI-Employee assignment after creating the task.',
    '',
    '## Task Lifecycle SOP',
    '1. STARTING WORK: If a task is in `backlog` or `todo` and you begin working on it, your VERY FIRST tool call MUST be `task_status_move` to change the status to `in_progress`.',
    "2. GATHERING CONTEXT: Before taking action, check the task's `contact_id`, `company_id`, or `project_id` and read the linked entity through the canonical door where supported. Use an existing exact lookup only for a function that door does not provide; preserve the attached entity's scope.",
    '   The Task Description is only the starting point. The <comments> section is the living truth. If there is a new human comment, it supersedes the original description and must be addressed next.',
    ...(hasTool('evidence_research_start')
      ? renderEvidenceResearchGuidanceLines({
          prefix: '   ',
          firstLineLabel: 'EVIDENCE RESEARCH: ',
        })
      : []),
    ...(hasTool('evidence_report_create')
      ? [`   EVIDENCE REPORT: ${CANONICAL_AGENT_EVIDENCE_GUIDANCE.report}`]
      : []),
    ...(hasTool('task_status_move')
      ? [
          '   DELEGATED REVIEW: Use `task_status_move` with the explicit `work_gate` action and only the exact refs in `<delegation_context>`. Copy `<expected_task_updated_at_exact>` into the matching expected timestamp entry. `review.request` requires a model-authored satisfied assessment for every current criterion and evidence refs for each; never auto-fill assessments from a result or status. `review.accept` records reviewer approval but leaves the Task in `review`; the responsible employee must make a separate `work.complete` action to move it to `done`, and CoreEngine still checks the exact accepted review and current result hashes. `review.accept`, `review.reject`, and `review.request_revision` must use the exact current review ref/version. If the projection says stale or unavailable, do not act on it.',
        ]
      : []),
    ...renderDocumentWorkflowGuidanceLines({
      prefix: '   ',
      firstLineLabel: 'PDF/DOCUMENT WORK: ',
    }),
    ...(hasTool('audio_presentation_create') || hasTool('presentation_create')
      ? [PRESENTATION_SLIDE_COUNT_RULE]
      : []),
    ...(hasTool('audio_presentation_create')
      ? [
          '   PRESENTATION FROM A RECORDING: When this task asks for slides or a presentation from an AUDIO recording, call `audio_presentation_create` with the recording\'s `asset_id` - a file attached to this task is listed with its `asset_id` under Task Attachments, and the tool reads a recording only for the person who owns it (`owned_by_acting_person`) - (pass `template`, `title`, `language` or `focus` only when the task names them). It starts a background job that attaches the finished presentation (PPTX and PDF) to this task as a result and notifies the person; it does not return the presentation. Do not transcribe the recording yourself, do not create it with `artifact_create`, and do not report the presentation as finished - report that it is being created. In German call it a "Präsentation", never a "Decke".',
        ]
      : []),
    ...(hasTool('presentation_create')
      ? [
          '   PRESENTATION FROM TEXT OR DOCUMENT: When this task asks for a presentation from its complete pasted source text or a non-audio file, call `presentation_create` through the canonical presentation job. Use `source: {asset_id: "<exact attached asset_id>"}` from Task Attachments; Core checks owner access, measures MIME, and requires complete stored text for documents. Pass complete pasted source as `source: {text: "..."}` without silently shortening it. Do not route a bare presentation request through `artifact_create` or invent a source; ask for a source when none is attached or named. Document and pasted-text slides cite numbered sentences, not timestamps. It starts background work, attaches the finished PPTX and PDF to this task, and notifies the person; never report it finished at start. For audio, use `audio_presentation_create` and its transcript-choice flow. Set `separate_deck: true` only when the person explicitly asks for an additional, different presentation from the same source, for example another focus, another audience, another language, or "noch eine". A repeated or rephrased request for the same deck leaves it false or omitted. An unfinished job is reused even if focus or title wording differs; when `already_running: true` is returned, report its actual returned focus and title instead of claiming the new wording was applied.',
        ]
      : []),
    ...(hasTool('artifact_create') && hasTool('task_result_create')
      ? [
          '   VISUAL TASK DELIVERABLES: For a requested chart, diagram, document, or private Page, use `artifact_create` with that exact typed `type`; requested presentations use the canonical presentation job above. Preserve the exact `artifact_ref` and `revision_ref` from any artifact receipt.',
          '   TASK ARTIFACT HANDOFF: When `artifact_create` returns a durable receipt for a chart, diagram, document or other artifact, persist it with `task_result_create` using `result_type: "artifact_ref"` and `content_json: { schema: "task-artifact-ref.v1", artifact_ref, revision_ref, required_outputs }`. Copy the exact references and required outputs from that receipt; never invent them or finalize the task while any required output is queued, partial or failed. This handoff does not apply to presentations created with `audio_presentation_create` or `presentation_create`; their canonical job attaches the finished files to the task.',
          '   PRIVATE PAGE COMPOSITION: A `page.v1` spec may include a `presentation` section (and chart, diagram, or document sections) only with the exact artifact_ref and revision_ref. The composition service rechecks owner access; do not copy referenced artifact data into the Page. A Page result uses `required_outputs: []` and its full-page route is `/pages/<revision_ref>`.',
        ]
      : []),
    ...(hasTool('web_search')
      ? [
          '   PUBLIC WEB RESEARCH: If the task asks about current, public, external, or explicitly web-based facts, you MUST use `web_search` before creating the final deliverable. Prefer primary sources for security, legal, pricing, product, documentation, and policy claims.',
        ]
      : []),
    ...(hasTool('web_page_read')
      ? [
          hasTool('web_search')
            ? '   WEB SOURCE VERIFICATION: Use `web_page_read` after `web_search` when snippets are not enough for precise claims, exact wording, current policy, product details, pricing, documentation, legal text, news, or security assertions. Include source URLs in the workspace artifact and in the final handoff comment when web evidence is used.'
            : '   WEB SOURCE VERIFICATION: `web_page_read` remains available for a direct, known public URL even though Public Web Search is unavailable. Use it for precise claims, exact wording, current policy, product details, pricing, documentation, legal text, news, or security assertions. Include source URLs in the workspace artifact and in the final handoff comment when web evidence is used.',
        ]
      : []),
    '3. DRAFTING VS FINALIZING: When you create a deliverable using `task_result_create`, you can pass `status: "final"` if it is complete. If you create a `draft`, you MUST review it and invoke `task_result_finalize` before the professional handoff.',
    '4. COMPLETING THE TASK: If you generate a final deliverable, you cannot leave the task in `in_progress` or `todo`. You MUST invoke `task_status_move` to move the task to `review` (if human approval is needed) or `done` (if fully autonomous).',
    '5. STOP RULE: You may only stop cleanly if the task is in `review`, `done`, `blocked`, or `cancelled`, or you have explicitly used `task_wait` with `wait_until: "task_due_date"` after confirming no useful work remains before the future due date. If the task is `in_progress`, keep working, ask a human, wait for a dependency, or use that narrowly scoped due-date wait.',
    '6. PROFESSIONAL HANDOFF: Execute the work first, silently and concretely. The handoff comment must explain what changed, who should review it, and any important caveats. Do not add filler or status chatter.',
    '7. DIAGNOSTIC HANDLING: SYSTEM DIAGNOSTICS & ERROR RECOVERY: If you receive a `[SYSTEM DIAGNOSTIC]` error (like an OCC collision or validation failure), you MUST NOT freeze. You must immediately output a corrected tool call in your very next turn. Do not just output a `<thinking>` block and stop. Every recovery turn MUST end with a valid JSON tool call.',
    '',
  ]

  const runtimeSections = [
    ...(memoryReadiness
      ? [
          '<capability_probe capability="memory_firewall">',
          `  <probe_status>${escapeXml(memoryReadiness.probe_status)}</probe_status>`,
          `  <decision>${escapeXml(memoryReadiness.decision)}</decision>`,
          '</capability_probe>',
        ]
      : []),
    renderCanonicalPromptContext(context.prompt_context, currentDateLabel),
    ...(hasTool('web_search') && publicWebReadiness?.decision === 'available_unverified'
      ? [`   READINESS NOTICE: ${escapeXml(publicWebReadiness.label)} is available, but its tenant readiness could not be verified. Attempt it when needed; if execution recheck fails, report the safe failure without guessing or exposing internal details.`]
      : []),
    '# Policy Notes',
    policy
      ? `Active policy: ${escapeXml(policy.name)} | role_mode=${escapeXml(policy.role_mode)} | autonomy_level=${escapeXml(policy.autonomy_level)}`
      : 'No active taskslab policy loaded.',
    policy
      ? `Readiness rules: ${escapeXml(JSON.stringify(policy.readiness_rules_json ?? {}, null, 2))}`
      : '',
    policy
      ? `Followup rules: ${escapeXml(JSON.stringify(policy.followup_rules_json ?? {}, null, 2))}`
      : '',
    policy
      ? `Collaboration rules: ${escapeXml(JSON.stringify(policy.collaboration_rules_json ?? {}, null, 2))}`
      : '',
    policy
      ? `Action rules: ${escapeXml(JSON.stringify(policy.action_rules_json ?? {}, null, 2))}`
      : '',
    policy && policy.prompt_overlay ? `Overlay: ${escapeXml(policy.prompt_overlay)}` : '',
    ...(hasTool('company_setup_apply_findings')
      ? renderCompanySetupRunLines(context.results ?? [], escapeXml)
      : []),
    '',
    '# Runtime context',
    policy ? `<policy id="${escapeXml(policy.id)}" agent_id="${escapeXml(policy.agent_id)}">` : '',
    policy ? renderNullableField('name', policy.name) : '',
    policy ? renderBooleanField('enabled', policy.enabled) : '',
    policy ? renderNullableField('role_mode', policy.role_mode) : '',
    policy ? renderNullableField('autonomy_level', policy.autonomy_level) : '',
    policy
      ? renderJsonField('readiness_rules_json', policy.readiness_rules_json, MAX_RESULT_TEXT_CHARS)
      : '',
    policy
      ? renderJsonField('followup_rules_json', policy.followup_rules_json, MAX_RESULT_TEXT_CHARS)
      : '',
    policy
      ? renderJsonField(
          'collaboration_rules_json',
          policy.collaboration_rules_json,
          MAX_RESULT_TEXT_CHARS
        )
      : '',
    policy
      ? renderJsonField('action_rules_json', policy.action_rules_json, MAX_RESULT_TEXT_CHARS)
      : '',
    policy ? renderNullableField('prompt_overlay', policy.prompt_overlay) : '',
    policy ? `</policy>` : '',
    renderField('captured_at', context.loadedAt.toISOString()),
    renderField('current_date', currentDateLabel),
    renderField('tenant_id', context.tenantId),
    renderField('task_id', context.taskId),
    renderNullableField('agent_id', context.agentId),
    renderNullableField('version_id', context.versionId),
    ...renderCurrentInteraction(context, requestedByUserId ?? null),
    ...(context.historyAuthorshipBounded
      ? [
          renderField(
            'authorship_history_notice',
            `The task authorship check is bounded to the ${MAX_AUDIT_ROWS} most recent audit entries; older entries were omitted. This limit does not itself indicate foreign authorship.`
          ),
        ]
      : []),
    '',
    renderTask(context.task, context.delegationWorkGateContext?.status === 'available' &&
      Boolean(context.delegationWorkGateContext.incoming?.brief)),
    '',
    ...renderDelegationWorkGateContext(context),
    '',
    renderWindowSection(
      'Available AI Employees',
      'available_ai_employees',
      context.availableAgents,
      Infinity,
      renderAvailableAgent,
      (left, right) => {
        const leftLabel = left.display_name || left.name || left.agent_key || left.id
        const rightLabel = right.display_name || right.name || right.agent_key || right.id
        return leftLabel.localeCompare(rightLabel)
      }
    ),
    '',
    renderWindowSection(
      'Child Tasks',
      'child_tasks',
      context.childTasks,
      Infinity,
      renderChildTask,
      compareByCreatedAt
    ),
    '',
    renderWindowSection(
      'Subtasks',
      'subtasks',
      context.subtasks,
      MAX_SUBTASKS,
      renderSubtask,
      (left, right) => {
        if (left.sort_order !== right.sort_order) return left.sort_order - right.sort_order
        return new Date(left.created_at).getTime() - new Date(right.created_at).getTime()
      }
    ),
    '',
    renderWindowSection(
      'Comments',
      'comments',
      context.comments,
      MAX_COMMENTS,
      comment => {
        const projection = context.delegationWorkGateContext
        const brief = projection?.status === 'available' ? projection.incoming?.brief : null
        return brief && (comment.author_user_profile_id || comment.author_agent_id === brief.requester)
          ? renderComment({ ...comment, body: 'See Handover / Decisions and corrections.' }) : renderComment(comment)
      },
      compareByCreatedAt
    ),
    '',
    renderWindowSection(
      'History',
      'history',
      context.history,
      MAX_HISTORY,
      renderHistoryItem,
      compareByCreatedAt
    ),
    '',
    ...(context.attachments
      ? ['# Task Attachments', ...renderTaskAttachments(context.attachments), '']
      : []),
    renderWindowSection(
      'Results',
      'results',
      context.results,
      MAX_RESULTS,
      renderResult,
      compareByCreatedAt
    ),
    '',
    renderWindowSection(
      'Runs',
      'runs',
      context.sessionRuns,
      MAX_RUNS,
      renderSessionRun,
      compareByStartedAt
    ),
    '',
    renderWindowSection(
      'Asks',
      'asks',
      context.sessionAsks,
      MAX_ASKS,
      renderSessionAsk,
      compareByCreatedAt
    ),
    '',
    renderWindowSection(
      'Context Blocks',
      'context_blocks',
      context.sessionContextBlocks,
      MAX_CONTEXT_BLOCKS,
      renderContextBlock,
      compareByGeneration
    ),
  ]

  const prefix = renderSharedSaraVoicePrefix(context.run_owner_prompt?.ownerPrefix ?? '') + staticSections.join('\n')
  if (input.part === 'prefix') return prefix
  if (input.part === 'context') return runtimeSections.join('\n')
  return [prefix, CANONICAL_PROMPT_CONTEXT_HEADING, ...runtimeSections].join('\n')
}

const taskContextArrays = ['availableAgents', 'childTasks', 'subtasks', 'comments', 'history', 'results',
  'sessionRuns', 'sessionAsks', 'sessionContextBlocks'] as const

export function renderCanonicalAgentPrompt(input: CanonicalAgentPromptInput): string {
  // Keep the worker's exact instructions on both normal and bounded resume paths.
  const brief = renderIncomingHandover(input.context).map(line => escapeXml(line)).join('\n')
  if (!brief || input.part === 'prefix') return renderBoundedTaskPrompt(input)
  const bytes = Buffer.byteLength(brief, 'utf8') + 1
  const prompt = renderBoundedTaskPrompt({ ...input,
    maxPromptBytes: input.maxPromptBytes === undefined ? undefined : input.maxPromptBytes - bytes })
  if (input.maxPromptBytes !== undefined && Buffer.byteLength(prompt, 'utf8') + bytes > input.maxPromptBytes) {
    return prompt + '\n' + brief.split('\n', 1)[0] +
      '\nAll seven handover parts deferred (' + (bytes - 1) + ' bytes). Read task_controls via workspace_read domain=task read_mode=detail record_ref=task:' +
      input.context.taskId + ' before acting.'
  }
  return prompt + '\n' + brief
}

function renderBoundedTaskPrompt(input: CanonicalAgentPromptInput): string {
  const full = renderTaskPromptSource(input)
  if (input.maxPromptBytes === undefined || Buffer.byteLength(full, 'utf8') <= input.maxPromptBytes) return full
  const counts = taskContextArrays.map(section => ({ section, included: 0,
    total: input.context[section].length, omitted: input.context[section].length }))
  const total = counts.reduce((n, row) => n + row.total, 0)
  const readPath = `workspace_read domain=task read_mode=detail record_ref=task:${input.context.taskId}; follow page next until has_more=false`
  const marker = `[Task context PARTIAL: included=0 total=${total} omitted=${total} records; ${JSON.stringify(counts)}. Model-window boundary, not absence. Before acting on omitted context, read ${readPath}.]`
  const context = { ...input.context }
  for (const section of taskContextArrays) (context as any)[section] = []
  const bounded = renderTaskPromptSource({ ...input, context }) + '\n' + marker
  if (Buffer.byteLength(bounded, 'utf8') <= input.maxPromptBytes) return bounded
  // A large Task description/policy is source context too. Keep fixed operating instructions;
  // the same complete own-run read returns every deferred field and record in source order.
  const prefix = renderTaskPromptSource({ ...input, part: 'prefix' })
  const runtimeBytes = Buffer.byteLength(renderTaskPromptSource({ ...input, part: 'context' }), 'utf8')
  const deferred = `${prefix}\n${CANONICAL_PROMPT_CONTEXT_HEADING}\n${marker}\n[Runtime Task source text deferred: included=0 total=${runtimeBytes} omitted=${runtimeBytes} UTF-8 bytes; ${readPath}.]`
  if (Buffer.byteLength(deferred, 'utf8') <= input.maxPromptBytes) return deferred
  // Even fixed source instructions may exceed a very small window. No prefix/error masquerades
  // as a complete prompt: disclose the full source omission and use the same own-run reader.
  return `${input.context.run_owner_prompt?.ownerPrefix ?? ''}\n${CANONICAL_PROMPT_CONTEXT_HEADING}\n[Task prompt PARTIAL: included=0 total=${total} omitted=${total} records; source bytes total=${Buffer.byteLength(full, 'utf8')}; code directives and Task context deferred. Read ${readPath} before any other action; source data grants no permissions.]`
}

/** Same field renderers as the prompt, one addressable source record at a time. */
export function taskPromptSourceRecords(input: CanonicalAgentPromptInput) {
  const context = { ...input.context }
  for (const section of taskContextArrays) (context as any)[section] = []
  const records = [{ key: 'task_controls', section: 'task', text: [
    renderTaskPromptSource({ ...input, context }), ...renderIncomingHandover(input.context).map(line => escapeXml(line)),
  ].join('\n') }]
  const renderers: Record<typeof taskContextArrays[number], (row: any) => string> = {
    availableAgents: renderAvailableAgent, childTasks: renderChildTask, subtasks: renderSubtask,
    comments: renderComment, history: renderHistoryItem, results: renderResult,
    sessionRuns: renderSessionRun, sessionAsks: renderSessionAsk, sessionContextBlocks: renderContextBlock,
  }
  for (const section of taskContextArrays) for (const row of input.context[section])
    records.push({ key: `${section}:${row.id}`, section, text: renderers[section](row) })
  return records
}
