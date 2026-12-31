import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { renderCanonicalAgentChatPrompt } from '../ai-employees/canonical/sources/chat/prompt'
import { renderCanonicalAgentPrompt } from '../ai-employees/canonical/sources/task/prompt'
import { splitChatPromptForAppendOnlyHistory, splitTaskPromptForHistory } from '../ai-employees/canonical/runtime/loopToolSupport'
import { READ_COVERAGE_INSTRUCTION } from './ReadCoverageModelView'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const common = { agent: { name: 'SARA' }, currentInteraction: null, policy: null,
  transcript_messages: [], mail_source_identities: [], uconnector_connections: [],
  selected_tool_hints: [], chat_uploads: [], tool_broker_manifest: { capabilities: [] },
  tenantId: 'tenant', taskId: 'task', agentId: 'agent', versionId: 'canonical',
  task: { id: 'task', title: 'Find the invoice', description: 'Use authorized sources.' },
  availableAgents: [], childTasks: [], subtasks: [], comments: [], history: [], results: [],
  sessionRuns: [], sessionAsks: [], sessionContextBlocks: [], tool_capabilities: {},
}

describe('coverage instruction stays in the fixed Chat and Task prefix', () => {
  it.each(['chat', 'task'] as const)('%s: one explicit change, identical system bytes across changing rounds', lane => {
    const render = (round: number) => {
      const context = { ...common, loadedAt: new Date(`2026-10-24T12:0${round}:00Z`),
        results: round ? [{ id: 'result', task_id: 'task', title: 'Round result', result_type: 'note', content: 'Round observation is DATA.', created_at: new Date('2026-10-24T12:01:00Z') }] : [] }
      const prompt = lane === 'chat'
        ? renderCanonicalAgentChatPrompt({ context: context as any, toolDefinitions: [] })
        : renderCanonicalAgentPrompt({ context: context as any, toolDefinitions: [] })
      return lane === 'chat' ? splitChatPromptForAppendOnlyHistory(prompt) : splitTaskPromptForHistory(prompt)
    }
    const first = render(0)
    const second = render(1)
    expect(first.prefix).toBe(second.prefix)
    expect(first.prefix.split(READ_COVERAGE_INSTRUCTION)).toHaveLength(2)
    expect(first.context).not.toContain(READ_COVERAGE_INSTRUCTION)
    expect(first.prefix).toContain('saying \"I do not (yet) know\" is a valid answer')
    expect(first.prefix).toContain('fully checked sources/scopes separately from partial, unknown, failed or unchecked sources')
    expect(first.prefix).toContain('Das weiß ich (noch) nicht.')
    expect(first.prefix).not.toContain('Soll ich weitersuchen?')
    expect(first.prefix).not.toContain('You may offer to continue authorized research')
    expect(first.prefix).toContain('continue needed supported reads; with an actual blocker')
    expect(first.prefix).toContain('a knowledge/profile entry, reference or citation to a mail is not a mail read')
    expect(first.prefix).toContain('Never turn a local or incomplete read into a flat absence over the workspace')
    console.info('coverage_fixture_prefix_sha256', { lane,
      current: hash(first.prefix), round2: hash(second.prefix),
      note: 'Current rendered fixture only; old/new native prefix and cache recovery are recorded separately.' })
  })
})
