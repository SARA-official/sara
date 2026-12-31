import { describe, expect, it, vi } from 'vitest'

import { canonicalAgentResearchAdapter } from '..'
import {
  buildResearchTaskSurrogate,
  loadCanonicalAgentResearchContext,
  mapDispatchStatusToTaskStatus,
  summarizeObjective,
  type CanonicalAgentSubprocessDispatchRow,
  type CanonicalAgentSubprocessResultRow,
} from './context'

function dispatch(
  overrides: Partial<CanonicalAgentSubprocessDispatchRow> = {}
): CanonicalAgentSubprocessDispatchRow {
  return {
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
    expected_output_schema_json: { type: 'object' },
    context_refs_json: [],
    evidence_refs_json: [],
    allowed_tools_json: ['connected_system_read'],
    denied_tools_json: [],
    write_scope_json: { data_scopes: [], write_scopes: [] },
    budget_reserved_json: { input_tokens: 10, output_tokens: 10, tool_calls: 10, cost_micros: 10 },
    policy_snapshot_ref: 'policy:subprocess:v1',
    idempotency_key: 'spawn:1',
    deadline_at: new Date('2026-09-10T00:00:00.000Z'),
    created_at: new Date('2026-09-09T00:00:00.000Z'),
    ...overrides,
  }
}

function result(
  overrides: Partial<CanonicalAgentSubprocessResultRow> = {}
): CanonicalAgentSubprocessResultRow {
  return {
    id: 'result-1',
    tenant_id: 'tenant-1',
    subprocess_id: 'dispatch-1',
    terminal_status: 'completed',
    result_json: {},
    evidence_refs_json: [],
    artifact_refs_json: [],
    created_refs_json: [],
    unresolved_json: [],
    next_actions_json: [],
    schema_valid: true,
    outbox_state: 'pending',
    attempt: 0,
    next_attempt_at: new Date('2026-09-09T00:00:00.000Z'),
    lease_owner: null,
    lease_generation: 0,
    lease_until: null,
    blocked_reason: null,
    created_at: new Date('2026-09-09T00:00:00.000Z'),
    delivered_at: null,
    ...overrides,
  }
}

describe('mapDispatchStatusToTaskStatus', () => {
  it('reports in_progress while no terminal result has been written yet', () => {
    expect(mapDispatchStatusToTaskStatus(null)).toBe('in_progress')
  })

  it('maps a completed terminal result to done', () => {
    expect(mapDispatchStatusToTaskStatus(result({ terminal_status: 'completed' }))).toBe('done')
  })

  it('maps a cancelled terminal result to cancelled', () => {
    expect(mapDispatchStatusToTaskStatus(result({ terminal_status: 'cancelled' }))).toBe(
      'cancelled'
    )
  })

  it('maps needs_input back to in_progress rather than a terminal state', () => {
    expect(mapDispatchStatusToTaskStatus(result({ terminal_status: 'needs_input' }))).toBe(
      'in_progress'
    )
  })

  it.each(['failed', 'budget_exhausted', 'deadline_exceeded'] as const)(
    'maps %s to blocked',
    (terminalStatus) => {
      expect(mapDispatchStatusToTaskStatus(result({ terminal_status: terminalStatus }))).toBe(
        'blocked'
      )
    }
  )
})

describe('summarizeObjective', () => {
  it('collapses whitespace and keeps a short objective intact', () => {
    expect(summarizeObjective('  Investigate   the anomaly.\n')).toBe('Investigate the anomaly.')
  })

  it('truncates a long objective to a bounded title', () => {
    const long = 'x'.repeat(200)
    const summary = summarizeObjective(long)
    expect(summary.length).toBe(160)
    expect(summary.endsWith('...')).toBe(true)
  })
})

describe('buildResearchTaskSurrogate', () => {
  it('carries the dispatch identity and objective, not a fake task', () => {
    const d = dispatch()
    const surrogate = buildResearchTaskSurrogate({
      dispatch: d,
      result: null,
      agentId: 'agent-1',
      currentInteraction: null,
    })

    expect(surrogate.id).toBe(d.id)
    expect(surrogate.description).toBe(d.objective)
    expect(surrogate.status).toBe('in_progress')
    expect(surrogate.due_date).toBeNull()
    expect(surrogate.assigned_agent_id).toBe('agent-1')
    expect(surrogate.created_by_agent_id).toBe(d.owner_employee_id)
    expect(surrogate.control_state).toBe('active')
    expect(surrogate.tenant_id).toBe(d.tenant_id)
  })

  it('falls back to the dispatch owner as the assignee when no agent override is given', () => {
    const d = dispatch()
    const surrogate = buildResearchTaskSurrogate({
      dispatch: d,
      result: null,
      agentId: null,
      currentInteraction: null,
    })

    expect(surrogate.assigned_agent_id).toBe(d.owner_employee_id)
  })

  it('reflects a terminal result in both status and completed_at', () => {
    const d = dispatch()
    const deliveredAt = new Date('2026-09-09T12:00:00.000Z')
    const surrogate = buildResearchTaskSurrogate({
      dispatch: d,
      result: result({ terminal_status: 'completed', delivered_at: deliveredAt }),
      agentId: 'agent-1',
      currentInteraction: null,
    })

    expect(surrogate.status).toBe('done')
    expect(surrogate.completed_at).toEqual(deliveredAt)
  })
})

describe('loadCanonicalAgentResearchContext', () => {
  it('rejects conflicting runtime and direct dispatch IDs before any read', async () => {
    const db = { selectFrom: vi.fn() }
    await expect(
      canonicalAgentResearchAdapter.loadContext(
        {
          tenantId: 'tenant-1',
          sourceEntityId: 'dispatch-1',
          dispatchId: 'dispatch-2',
        },
        db as never
      )
    ).rejects.toThrow('AI_EMPLOYEE_RESEARCH_SOURCE_ID_INVALID')
    expect(db.selectFrom).not.toHaveBeenCalled()
  })

  it('routes the runtime source entity ID to the dispatch reader, never the task reader', async () => {
    const selectedTables: string[] = []
    const rows: Record<string, unknown> = {
      agent_subprocess_dispatch: dispatch(),
      agent_subprocess_result: undefined,
      agent: undefined,
    }
    const db = {
      selectFrom(table: string) {
        selectedTables.push(table)
        const query = {
          selectAll: () => query,
          select: () => query,
          where: (_column: string, _operator: string, value: unknown) => {
            if (value === undefined) throw new Error('Undefined source lookup')
            return query
          },
          executeTakeFirst: async () => rows[table],
        }
        return query
      },
    }

    const context = await canonicalAgentResearchAdapter.loadContext(
      {
        tenantId: 'tenant-1',
        sourceEntityId: 'dispatch-1',
        agentId: 'agent-1',
        versionId: 'canonical',
        requestedByUserId: null,
      },
      db as never
    )

    expect(context.dispatch.id).toBe('dispatch-1')
    expect(selectedTables).toEqual(['agent_subprocess_dispatch', 'agent_subprocess_result', 'agent'])
    expect(selectedTables).not.toContain('task')
  })

  it('reads dispatch-owned context without invoking the task reader', async () => {
    const selectedTables: string[] = []
    const rows: Record<string, unknown> = {
      agent_subprocess_dispatch: dispatch(),
      agent_subprocess_result: undefined,
      agent: undefined,
    }
    const db = {
      selectFrom(table: string) {
        selectedTables.push(table)
        const query = {
          selectAll: () => query,
          select: () => query,
          where: () => query,
          executeTakeFirst: async () => rows[table],
        }
        return query
      },
    }

    const context = await loadCanonicalAgentResearchContext(
      {
        tenantId: 'tenant-1',
        dispatchId: 'dispatch-1',
        agentId: 'agent-1',
        versionId: 'canonical',
        requestedByUserId: null,
      },
      db as never
    )

    expect(context.dispatch.id).toBe('dispatch-1')
    expect(context.task.id).toBe('dispatch-1')
    expect(selectedTables).toEqual([
      'agent_subprocess_dispatch',
      'agent_subprocess_result',
      'agent',
    ])
    expect(selectedTables).not.toContain('task')
  })
})
