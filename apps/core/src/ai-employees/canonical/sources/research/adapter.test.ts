import { describe, expect, it } from 'vitest'

import { canonicalAgentResearchAdapter, canonicalAgentSourceAdapters } from '../index'
import { listCanonicalAgentToolRegistryEntries } from '../../tools'
import { RESEARCH_RESULT_SUBMIT_TOOL_NAME } from '../../subprocess/childTerminalization'

const dispatch = {
  id: 'dispatch-1',
  tenant_id: 'tenant-1',
  owner_employee_id: 'agent-1',
  root_session_id: 'root-1',
  parent_session_id: 'parent-1',
  parent_run_id: 'run-1',
  parent_step_id: 'step-1',
  parent_tool_call_id: 'tool-call-1',
  child_session_id: 'child-1',
  objective: 'Investigate the anomaly and produce a structured summary.',
  expected_output_schema_json: { type: 'object', required: ['finding'] },
  context_refs_json: [],
  evidence_refs_json: [],
  allowed_tools_json: ['connected_system_read'],
  budget_reserved_json: { input_tokens: 10, output_tokens: 10, tool_calls: 10, cost_micros: 10 },
  deadline_at: new Date('2026-09-10T00:00:00.000Z'),
}

describe('canonical research source adapter registration', () => {
  it('is registered under the research key, distinct from task/chat/chore', () => {
    expect(canonicalAgentSourceAdapters.research).toBe(canonicalAgentResearchAdapter)
    expect(canonicalAgentResearchAdapter.sourceType).toBe('research')
    expect(Object.keys(canonicalAgentSourceAdapters).sort()).toEqual([
      'chat',
      'chore',
      'research',
      'task',
    ])
  })
})

describe('canonical research source adapter behaviour', () => {
  it('offers the native Evidence Research tool only when the exact dispatch allows it', () => {
    const allowed = canonicalAgentResearchAdapter.getToolDefinitions({
      dispatch: { ...dispatch, allowed_tools_json: ['evidence_research_start'] },
    } as never)
    const denied = canonicalAgentResearchAdapter.getToolDefinitions({
      dispatch: { ...dispatch, allowed_tools_json: [] },
    } as never)

    expect(allowed.map((tool) => tool.name)).toContain('evidence_research_start')
    expect(denied.map((tool) => tool.name)).not.toContain('evidence_research_start')
  })

  it('exposes only the dispatch-authorized tools, not the full native tool set', () => {
    const tools = canonicalAgentResearchAdapter.getToolDefinitions({ dispatch } as never)
    const names = tools.map((tool) => tool.name)

    expect(names).toContain('connected_system_read')
    expect(names).toContain(RESEARCH_RESULT_SUBMIT_TOOL_NAME)
    expect(names).not.toContain('chat_message_create')
    expect(names.filter((name) => name !== RESEARCH_RESULT_SUBMIT_TOOL_NAME)).toEqual([
      'connected_system_read',
    ])
  })

  it('keeps result submission research-only and binds provider arguments to the exact envelope', () => {
    const definition = canonicalAgentResearchAdapter
      .getToolDefinitions({ dispatch } as never)
      .find((tool) => tool.name === RESEARCH_RESULT_SUBMIT_TOOL_NAME)
    expect(definition).toBeDefined()
    expect(definition?.inputSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: [
        'result_json',
        'evidence_refs',
        'artifact_refs',
        'created_refs',
        'unresolved',
        'next_actions',
      ],
    })
    expect(Object.keys(definition?.inputSchema.properties as object).sort()).toEqual([
      'artifact_refs',
      'created_refs',
      'evidence_refs',
      'next_actions',
      'result_json',
      'unresolved',
    ])
    expect(
      listCanonicalAgentToolRegistryEntries().some(
        (entry) => String(entry.name) === RESEARCH_RESULT_SUBMIT_TOOL_NAME
      )
    ).toBe(false)
    expect(
      canonicalAgentSourceAdapters.task
        .getToolDefinitions({ tenantId: 'tenant-1', tool_capabilities: {} } as never)
        .some((tool) => tool.name === RESEARCH_RESULT_SUBMIT_TOOL_NAME)
    ).toBe(false)
  })

  it('renders the dispatch objective and id into the prompt, not a task id', () => {
    const prompt = canonicalAgentResearchAdapter.renderPrompt({
      context: {
        agent: null,
        dispatch,
        result: null,
        loadedAt: new Date('2026-09-09T00:00:00.000Z'),
      },
    } as never)

    expect(prompt).toContain(dispatch.objective)
    expect(prompt).toContain(dispatch.id)
    expect(prompt).toContain('<source_type>research</source_type>')
    expect(prompt).toContain('&quot;required&quot;:[&quot;finding&quot;]')
    expect(prompt).toContain('result_json, evidence_refs, artifact_refs')
    expect(prompt).toContain('research_result_submit as the only tool call')
  })

  it('carries dispatch lineage into the hidden fields instead of a synthetic task_id', async () => {
    const hidden = await canonicalAgentResearchAdapter.injectHiddenFields({ dispatch } as never)

    expect(hidden).toEqual({
      dispatch_id: dispatch.id,
      root_session_id: dispatch.root_session_id,
      parent_session_id: dispatch.parent_session_id,
      parent_run_id: dispatch.parent_run_id,
      parent_step_id: dispatch.parent_step_id,
      parent_tool_call_id: dispatch.parent_tool_call_id,
      child_session_id: dispatch.child_session_id,
      deadline_at: dispatch.deadline_at.toISOString(),
    })
    expect(hidden).not.toHaveProperty('task_id')
  })

  it('continues while the terminal-derived task status is still in progress', async () => {
    const decision = await canonicalAgentResearchAdapter.finalizeNoToolTurn({
      task: { status: 'in_progress' },
    } as never)

    expect(decision).toEqual({ kind: 'continue' })
  })

  it.each(['done', 'blocked', 'cancelled'] as const)(
    'ends the turn once the surrogate task status is terminal (%s)',
    async (status) => {
      const decision = await canonicalAgentResearchAdapter.finalizeNoToolTurn({
        task: { status },
      } as never)

      expect(decision).toEqual({ kind: 'end_turn', reason: `research_${status}` })
    }
  )
})
