import { CANONICAL_PROMPT_CONTEXT_HEADING } from '../shared/promptFrame'
import { escapeXml } from '../shared/xml'
import { renderCanonicalPromptContext } from '../../promptContext'
import type { CanonicalAgentResearchContextBundle } from './context'
import {
  renderDocumentWorkflowGuidanceLines,
  renderCanonicalAgentToolGlossary,
  type CanonicalAgentToolGlossaryItem,
} from '../../tools'

export interface CanonicalAgentResearchPromptInput {
  context: CanonicalAgentResearchContextBundle
  currentDate?: string
  requestedByUserId?: string | null
  toolDefinitions?: CanonicalAgentToolGlossaryItem[]
}


function renderNullable(name: string, value: string | null | undefined): string {
  return value == null || value === ''
    ? `  <${name} />`
    : `  <${name}>${escapeXml(value)}</${name}>`
}

export function renderCanonicalAgentResearchPrompt(
  input: CanonicalAgentResearchPromptInput
): string {
  const { context } = input
  const dispatch = context.dispatch
  const currentDate = input.currentDate || context.loadedAt.toISOString()
  const toolDefinitions = input.toolDefinitions ?? []

  const staticSections = [
    '# Identity',
    `You are ${escapeXml(context.agent?.name || context.agent?.display_name || 'SARA')}, the AI Employee running a detached research subprocess.`,
    context.agent?.role_name ? `Your Role: ${escapeXml(context.agent.role_name)}` : '',
    '',
    '# Operating Directives',
    'You are an isolated child session dispatched by a parent canonical agent run. You cannot see',
    'the parent conversation beyond the objective and refs below.',
    'Do not write chat messages. Do not tag humans. Do not wait for the user.',
    'Work only toward the stated objective, within the allowed tools, data scopes, and budget.',
    'Stop and report honestly with structured evidence when the objective is met, the budget is',
    'exhausted, or the deadline has passed — do not silently continue past any of those limits.',
    '',
  ]
  const runtimeSections = [
    renderCanonicalPromptContext(context.prompt_context, currentDate),
    '# Runtime context',
    '<runtime_source>',
    '  <source_type>research</source_type>',
    `  <dispatch_id>${escapeXml(dispatch.id)}</dispatch_id>`,
    `  <owner_employee_id>${escapeXml(dispatch.owner_employee_id)}</owner_employee_id>`,
    `  <root_session_id>${escapeXml(dispatch.root_session_id)}</root_session_id>`,
    `  <parent_session_id>${escapeXml(dispatch.parent_session_id)}</parent_session_id>`,
    `  <deadline_at>${escapeXml(dispatch.deadline_at.toISOString())}</deadline_at>`,
    `  <captured_at>${escapeXml(currentDate)}</captured_at>`,
    '</runtime_source>',
    '',
    '<research_dispatch>',
    `  <objective>${escapeXml(dispatch.objective)}</objective>`,
    `  <context_refs_json>${escapeXml(JSON.stringify(dispatch.context_refs_json))}</context_refs_json>`,
    `  <evidence_refs_json>${escapeXml(JSON.stringify(dispatch.evidence_refs_json))}</evidence_refs_json>`,
    `  <budget_reserved_json>${escapeXml(JSON.stringify(dispatch.budget_reserved_json))}</budget_reserved_json>`,
    `  <expected_output_schema_json>${escapeXml(JSON.stringify(dispatch.expected_output_schema_json))}</expected_output_schema_json>`,
    renderNullable(
      'terminal_result',
      context.result == null ? null : JSON.stringify(context.result.result_json)
    ),
    '</research_dispatch>',
    '',
    '<source_notes>',
    '  - Use read/search tools as needed, within the tools offered below.',
    ...renderDocumentWorkflowGuidanceLines({ prefix: '  - ' }),
    '  - After your reads, finish by calling research_result_submit as the only tool call in the',
    '    turn. Its arguments must be one exact object with keys result_json, evidence_refs,',
    '    artifact_refs, created_refs, unresolved, next_actions; do not add other keys.',
    '    result_json must satisfy expected_output_schema_json. Put sourced findings in it.',
    '    evidence_refs contains objects {"evidence_ref":"<exact source ref>"}; add version_ref only',
    '    when its exact nonempty version is known, otherwise OMIT that key (never use "").',
    '    unresolved contains objects {"unresolved_ref":"<source or question>","reason_code":"<code>"},',
    '    never strings. artifact_refs contains {"artifact_ref":"<exact ref>"}; created_refs contains',
    '    {"created_ref":"<exact ref>","created_type":"<type>"}; next_actions contains',
    '    {"action_ref":"<exact ref>","action_code":"<code>"}. Use [] for every empty list.',
    '    Never invent a source or imply complete coverage when a source was unavailable. Report',
    '    limitations in unresolved and result_json.',
    '    If the tool returns a schema-validation error, repair the arguments and call it again',
    '    within this run. Do not treat prose as a submitted result. Text-only providers retain',
    '    the exact JSON-object fallback; use it only when a native tool call is unavailable.',
    '  - The JSON is committed to the canonical subprocess result; do not address the human directly.',
    '</source_notes>',
    '',
    ...renderCanonicalAgentToolGlossary(toolDefinitions),
  ]
  return [...staticSections, CANONICAL_PROMPT_CONTEXT_HEADING, ...runtimeSections]
    .filter((line) => line !== '')
    .join('\n')
}
