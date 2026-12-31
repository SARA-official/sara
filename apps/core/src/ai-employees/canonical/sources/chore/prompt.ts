import { CANONICAL_PROMPT_CONTEXT_HEADING } from '../shared/promptFrame'
import { escapeXml } from '../shared/xml'
import { renderCanonicalPromptContext } from '../../promptContext'
import type { CanonicalAgentChoreContextBundle } from './context'
import {
  renderDocumentWorkflowGuidanceLines,
  renderCanonicalAgentToolGlossary,
  type CanonicalAgentToolGlossaryItem,
} from '../../tools'

export interface CanonicalAgentChorePromptInput {
  context: CanonicalAgentChoreContextBundle
  currentDate?: string
  requestedByUserId?: string | null
  toolDefinitions?: CanonicalAgentToolGlossaryItem[]
}


function renderNullable(name: string, value: string | null | undefined): string {
  return value == null || value === ''
    ? `  <${name} />`
    : `  <${name}>${escapeXml(value)}</${name}>`
}

export function renderCanonicalAgentChorePrompt(input: CanonicalAgentChorePromptInput): string {
  const { context } = input
  const chore = context.chore
  const memoryReadiness = context.tool_capabilities?.memoryFirewallReadiness
  const currentDate = input.currentDate || context.loadedAt.toISOString()
  const toolDefinitions = input.toolDefinitions ?? []
  const toolNames = new Set(toolDefinitions.map((tool) => tool.name))

  const staticSections = [
    '# Identity',
    `You are ${escapeXml(context.agent?.name || context.agent?.display_name || 'SARA')}, the AI Employee running a silent background chore.`,
    context.agent?.role_name ? `Your Role: ${escapeXml(context.agent.role_name)}` : '',
    '',
    '# Operating Directives',
    'You are a silent background worker. Do not write chat messages.',
    'Do not write task comments.',
    'Do not tag humans.',
    'Do not wait for the user.',
    'Use tools to complete the chore or fail honestly with structured evidence.',
    toolNames.has('knowledge_entry_propose')
      ? 'You may propose evidence-linked relation or memory candidates, but they are not canonical state. Only reviewed Memory Firewall workers may promote them.'
      : '',
    'Background work must stay hidden from the human workspace until the origin session reports it.',
    'System diagnostics are for debugging only.',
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
    renderCanonicalPromptContext(context.prompt_context, currentDate),
    '# Runtime context',
    '<runtime_source>',
    '  <source_type>chore</source_type>',
    `  <chore_id>${escapeXml(chore.id)}</chore_id>`,
    `  <agent_id>${escapeXml(chore.agent_id)}</agent_id>`,
    `  <agent_loop_version>${escapeXml(chore.agent_loop_version)}</agent_loop_version>`,
    renderNullable('origin_source_type', chore.origin_source_type),
    renderNullable('origin_source_id', chore.origin_source_id),
    renderNullable('origin_message_id', chore.origin_message_id),
    renderNullable('origin_session_id', chore.origin_session_id),
    renderNullable('origin_run_id', chore.origin_run_id),
    renderNullable('status', chore.status),
    `  <captured_at>${escapeXml(currentDate)}</captured_at>`,
    '</runtime_source>',
    '',
    '<ai_chore>',
    `  <title>${escapeXml(chore.title)}</title>`,
    `  <description>${escapeXml(chore.description)}</description>`,
    renderNullable(
      'result_json',
      chore.result_json == null ? null : JSON.stringify(chore.result_json)
    ),
    renderNullable(
      'error_json',
      chore.error_json == null ? null : JSON.stringify(chore.error_json)
    ),
    '</ai_chore>',
    '',
    '<source_notes>',
    '  - Use read/search tools as needed.',
    ...renderDocumentWorkflowGuidanceLines({ prefix: '  - ' }),
    '  - Finish by letting the loop finalize the chore status.',
    '  - Do not communicate with the human directly.',
    '</source_notes>',
    '',
    ...renderCanonicalAgentToolGlossary(toolDefinitions),
  ]
  return [...staticSections, CANONICAL_PROMPT_CONTEXT_HEADING, ...runtimeSections]
    .filter((line) => line !== '')
    .join('\n')
}
