import { describe, expect, it, vi } from 'vitest'

import {
  buildDueSessionRunRequest,
  DUE_SESSION_SOURCE_ENTITY_TYPES,
  loadDueSessions,
} from '../ai-employees/agentTrigger'
import { resolveAiEmployeeRunSource } from './AiEmployeeRunExecutor'
import { agentSessionService, buildCanonicalAgentSourceContextInput } from './AgentSessionService'

// `getCanonicalAgentSourceType` is private and pure (no DB access), so it is exercised directly
// through the instance rather than through a full session round-trip.
function sourceType(session: { session_type: string; source_entity_type: string }): unknown {
  return (agentSessionService as unknown as Record<string, (s: unknown) => unknown>)[
    'getCanonicalAgentSourceType'
  ](session)
}

describe('AgentSessionService.getCanonicalAgentSourceType', () => {
  it('still derives the existing task/chat/chore sources unchanged', () => {
    expect(sourceType({ session_type: 'task', source_entity_type: 'task' })).toBe('task')
    expect(sourceType({ session_type: 'chat', source_entity_type: 'chat_thread' })).toBe('chat')
    expect(sourceType({ session_type: 'chore', source_entity_type: 'ai_chore' })).toBe('chore')
  })

  it('derives research from the complete canonical tuple', () => {
    expect(
      sourceType({ session_type: 'research', source_entity_type: 'agent_subprocess_dispatch' })
    ).toBe('research')
  })

  it('fails closed for contradictory or unknown persisted discriminators', () => {
    expect(sourceType({ session_type: 'research', source_entity_type: 'task' })).toBeNull()
    expect(
      sourceType({ session_type: 'task', source_entity_type: 'agent_subprocess_dispatch' })
    ).toBeNull()
    expect(
      sourceType({ session_type: 'research', source_entity_type: 'something_else' })
    ).toBeNull()
  })

  it('returns null for an unrecognized source', () => {
    expect(sourceType({ session_type: 'unknown', source_entity_type: 'unknown' })).toBeNull()
  })

  it.each(['toString', 'constructor', '__proto__'])(
    'rejects inherited object key %s as a source discriminator',
    (prototypeKey) => {
      expect(sourceType({ session_type: prototypeKey, source_entity_type: 'task' })).toBeNull()
      expect(sourceType({ session_type: 'task', source_entity_type: prototypeKey })).toBeNull()
    }
  )
})

it('reads chat tools for diagnostics without dispatching a turn or loading its private context', async () => {
  const repository = await import('../db/repositories/agentSession')
  const capabilities = await import('../ai-employees/canonical/sources/chat/capabilities')
  const surfaces = await import('../ai-employees/canonical/tools/surfaces/resolver')
  const { getCanonicalAgentChatToolDefinitions } = await import('../ai-employees/canonical/tools/surfaces/chat')
  const source = await import('../ai-employees/canonical/sources/chat/adapter')
  const start = vi.spyOn(source.canonicalAgentChatAdapter, 'loadContext')
  const session = vi.spyOn(repository, 'getAgentSession').mockResolvedValue({
    session_type: 'chat', source_entity_type: 'chat_thread', agent_loop_version: 'canonical',
    agent_id: 'agent', source_entity_id: 'thread',
  } as never)
  const grants = vi.spyOn(capabilities, 'loadChatCapabilities').mockResolvedValue({} as never)
  const surface = vi.spyOn(surfaces, 'readChatToolSurface').mockResolvedValue('two_rail')
  try {
    const result = await agentSessionService.getTools('tenant', 'session')
    expect(session).toHaveBeenCalledWith({ tenantId: 'tenant' }, 'session')
    expect(grants).toHaveBeenCalledWith(expect.anything(), 'tenant')
    expect(surface).toHaveBeenCalledWith(expect.anything(), 'tenant')
    expect(start).not.toHaveBeenCalled()
    expect(result?.tools.map(tool => tool.tool_key)).toEqual(
      getCanonicalAgentChatToolDefinitions({}, 'tenant', 'two_rail').map(tool => tool.name))
  } finally { vi.restoreAllMocks() }
})

describe('canonical research source transport', () => {
  const dueResearchSession = {
    id: 'session-1',
    tenant_id: 'tenant-1',
    session_type: 'research' as const,
    source_entity_type: 'agent_subprocess_dispatch' as const,
    source_entity_id: 'dispatch-1',
    assigned_agent_id: 'agent-1',
    agent_loop_version: 'canonical',
    status: 'active',
    updated_at: new Date('2026-09-24T00:00:00.000Z'),
    next_recheck_at: new Date('2026-09-24T00:01:00.000Z'),
    session_version: 4,
  }

  it('maps a due research session onto the existing AI employee queue without a task id', () => {
    expect(DUE_SESSION_SOURCE_ENTITY_TYPES).toContain('agent_subprocess_dispatch')
    expect(buildDueSessionRunRequest(dueResearchSession, 'job-1', 'cause-1')).toMatchObject({
      taskId: null,
      sessionType: 'research',
      sourceType: 'research',
      sourceEntityType: 'agent_subprocess_dispatch',
      sourceEntityId: 'dispatch-1',
      triggerId: 'session-1',
      queueJobId: 'job-1',
      scheduledWakeClaim: {
        sessionId: 'session-1',
        causeId: 'cause-1',
        nextRecheckAt: '2026-09-24T00:01:00.000Z',
        sessionVersion: 4,
        updatedAt: '2026-09-24T00:00:00.000Z',
      },
    })
  })

  it('selects due dispatch sessions through the canonical scheduler query', async () => {
    const whereCalls: unknown[][] = []
    const query = {} as {
      select: () => unknown
      leftJoin: (...args: unknown[]) => unknown
      where: (...args: unknown[]) => unknown
      orderBy: (...args: unknown[]) => unknown
      limit: (...args: unknown[]) => unknown
      execute: () => Promise<(typeof dueResearchSession)[]>
    }
    query.select = vi.fn(() => query)
    // The due-session scheduler query joins the agent row, so the double must chain it.
    query.leftJoin = vi.fn(() => query)
    query.where = vi.fn((...args: unknown[]) => {
      whereCalls.push(args)
      return query
    })
    query.orderBy = vi.fn(() => query)
    query.limit = vi.fn(() => query)
    // The loader runs the retired-task wake scan first, then the due query; only the latter
    // yields the research session here.
    let executeCalls = 0
    query.execute = vi.fn(async () => (executeCalls++ === 0 ? [] : [dueResearchSession]))
    const db = { selectFrom: vi.fn(() => query) }

    await expect(loadDueSessions(db as never, { tenantId: 'tenant-1', limit: 1 })).resolves.toEqual(
      [dueResearchSession]
    )
    expect(whereCalls).toContainEqual([
      'session.source_entity_type',
      'in',
      expect.arrayContaining(['agent_subprocess_dispatch']),
    ])
  })

  it('rejects a contradictory due-session tuple before queue payload construction', () => {
    expect(() =>
      buildDueSessionRunRequest(
        { ...dueResearchSession, source_entity_type: 'task' },
        'job-conflict'
      )
    ).toThrow('AI_EMPLOYEE_SOURCE_TUPLE_INVALID')
  })

  it('builds service context with dispatchId and no task-shaped identifier', () => {
    const input = buildCanonicalAgentSourceContextInput({
      tenantId: 'tenant-1',
      sourceType: 'research',
      sourceEntityId: 'dispatch-1',
      agentId: 'agent-1',
      versionId: 'canonical',
      requestedByUserId: null,
    })

    expect(input).toMatchObject({ dispatchId: 'dispatch-1' })
    expect(input).not.toHaveProperty('taskId')
    expect(input).not.toHaveProperty('choreId')
  })

  it('pins a task matrix display to no trigger so a historical Ask cannot supply a principal', () => {
    const input = buildCanonicalAgentSourceContextInput({
      tenantId: 'tenant-1',
      sourceType: 'task',
      sourceEntityId: 'task-1',
      agentId: 'agent-1',
      versionId: 'canonical',
      requestedByUserId: null,
    })

    expect(input).toMatchObject({
      taskId: 'task-1',
      requestedByUserId: null,
      triggerActorUserId: null,
    })
  })

  it('preserves research in executor inference even when only session identity is present', () => {
    const source = resolveAiEmployeeRunSource({
      tenant_id: 'tenant-1',
      task_id: 'dispatch-1',
      session_type: 'research',
      agent_id: 'agent-1',
      version_id: 'canonical',
      source: 'heartbeat',
      requested_by_user_id: null,
      trigger_id: 'session-1',
      reason: 'scheduled_recheck',
      override_version_id: null,
      queue_job_id: 'job-1',
    })

    expect(source).toEqual({
      sourceType: 'research',
      sourceEntityType: 'agent_subprocess_dispatch',
      sourceEntityId: 'dispatch-1',
      taskId: null,
    })
  })

  it('rejects contradictory queue discriminators before executor payload construction', () => {
    expect(() =>
      resolveAiEmployeeRunSource({
        tenant_id: 'tenant-1',
        task_id: null,
        session_type: 'research',
        source_entity_type: 'task',
        source_entity_id: 'dispatch-1',
        agent_id: 'agent-1',
        version_id: 'canonical',
        source: 'heartbeat',
        requested_by_user_id: null,
        trigger_id: 'session-1',
        reason: 'scheduled_recheck',
        override_version_id: null,
        queue_job_id: 'job-1',
      })
    ).toThrow('AI_EMPLOYEE_SOURCE_TUPLE_INVALID')
  })
})
