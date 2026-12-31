import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { getDatabase } from '../../../config/database'
import { createRecordingKysely } from '../../../tests/recording-kysely'
import { getMemoryFirewallReadiness } from '../../../toolbroker/runtime'
import { resolveCanonicalAgentToolSurface } from '../tools/surfaces/resolver'

vi.mock('../../../toolbroker/runtime', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../toolbroker/runtime')>(),
  getMemoryFirewallReadiness: vi.fn(),
}))
vi.mock('../../../services/SearchService', () => ({
  searchService: {
    getProviderReadiness: vi.fn().mockResolvedValue({
      probe_id: 'public_web_search_provider_readiness',
      label: 'Public Web Search',
      probe_status: 'determined',
      providers: [],
    }),
  },
}))
vi.mock('../../../services/atomic-units/AtomicUnitProductionRollout', () => ({
  createAtomicUnitProductionRollout: () => ({}),
}))
vi.mock('../tools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools')>()),
  loadCanonicalAgentAtomicContextReadGates: vi.fn().mockResolvedValue([]),
}))

const tenantId = '10000000-0000-4000-8000-000000000001'
const now = new Date('2026-09-09T12:00:00Z')
const row = {
  id: '20000000-0000-4000-8000-000000000001',
  tenant_id: tenantId,
  agent_id: '30000000-0000-4000-8000-000000000001',
  parent_task_id: null,
  title: 'Check memory evidence',
  description: 'Verify the evidence',
  status: 'pending',
  agent_loop_version: 'canonical',
  created_at: now,
  updated_at: now,
}
// The real context loaders run over a read-only query fixture; readiness is the only variable.
function database(writes: Record<string, unknown>[], messageParams?: Record<string, unknown>, reads: unknown[][] = []) {
  return {
    insertInto() {
      let value: Record<string, unknown>
      return {
        values(input: Record<string, unknown>) {
          value = input
          writes.push(input)
          return this
        },
        returningAll() {
          return this
        },
        async executeTakeFirstOrThrow() {
          return value!
        },
      }
    },
    updateTable() {
      return {
        set() {
          return this
        },
        where() {
          return this
        },
        async execute() {
          return []
        },
      }
    },
    selectFrom(table: string) {
      const query: any = new Proxy(
        {},
        {
          get: (_target, key) => {
            if (key === 'executeTakeFirst')
              return async () => table === 'chat_turn as turn'
                ? messageParams ? { message_params: messageParams } : undefined
                : (['task as task', 'ai_chore'].includes(table) ? row : undefined)
            if (key === 'execute') return async () => []
            if (key === 'innerJoin' && table === 'chat_turn as turn') return (_table: string, build: (join: any) => unknown) => {
              const join = { onRef: (...args: unknown[]) => { reads.push(['onRef', ...args]); return join } }
              build(join)
              return query
            }
            if (key === 'then') return undefined
            return (...args: unknown[]) => { if (table === 'chat_turn as turn') reads.push([key, ...args]); return query }
          },
        }
      )
      return query
    },
  } as unknown as ReturnType<typeof getDatabase>
}

const cases = [
  { name: 'ready', ready: true, probe_status: 'determined', decision: 'available' },
  { name: 'known unavailable', ready: false, probe_status: 'determined', decision: 'withheld' },
  {
    name: 'undetermined',
    ready: false,
    probe_status: 'undetermined',
    decision: 'withheld_unverified',
  },
  { name: 'failed', ready: false, probe_status: 'undetermined', decision: 'withheld_unverified' },
] as const
beforeEach(() => {
  vi.clearAllMocks()
})

import { loadCanonicalAgentContext } from '../sources/task/context'
import { loadCanonicalAgentChoreContext } from '../sources/chore/context'
import { createRunRecord } from './loopLifecycle'
import type { SessionRecord } from './loop'
import type { CanonicalAgentSourceAdapter } from '../sources/types'
import type { CanonicalAgentContextBundle } from '../sources/task/context'

describe.each(['task', 'chore'] as const)(
  '%s Memory readiness persisted in run scope',
  (source) => {
    it.each(cases)('persists $name truth from the real context loader', async (scenario) => {
      const readiness = vi.mocked(getMemoryFirewallReadiness)
      if (scenario.name === 'failed')
        readiness.mockRejectedValueOnce(new Error('private credential diagnostic'))
      else
        readiness.mockResolvedValueOnce({
          ready: scenario.ready,
          probe_status: scenario.probe_status,
        } as Awaited<ReturnType<typeof getMemoryFirewallReadiness>>)
      const writes: Record<string, unknown>[] = []
      const db = database(writes)
      const context =
        source === 'task'
          ? await loadCanonicalAgentContext({ tenantId, taskId: row.id }, db)
          : await loadCanonicalAgentChoreContext({ tenantId, choreId: row.id }, db)
      const surface = resolveCanonicalAgentToolSurface({
        sourceType: source,
        tenantId,
        capabilities: context.tool_capabilities,
      })
      const adapter = {
        sourceType: source,
        getToolDefinitions: () => surface.tools,
        getWithheldTools: () => surface.gatedTools,
      } as unknown as CanonicalAgentSourceAdapter<CanonicalAgentContextBundle>
      await createRunRecord(
        db,
        {
          source: 'system',
          sourceType: source,
          tenantId,
          agentId: row.agent_id,
          versionId: 'canonical',
          requestedByUserId: null,
          triggerId: null,
          reason: 'Memory readiness regression',
          overrideVersionId: null,
        },
        { id: 'session', decision_state: null } as SessionRecord,
        context,
        'prompt',
        null,
        adapter
      )
      expect(writes).toHaveLength(1)
      const snapshot = writes[0]!.tool_scope_snapshot_json as Record<string, unknown>
      expect(snapshot.capability_probes).toContainEqual({
        capability: 'memory_firewall',
        probe_status: scenario.probe_status,
        probe_error: null,
        decision: scenario.decision,
      })
      if (source === 'task')
        expect(snapshot.capability_probes).toContainEqual(
          expect.objectContaining({ capability: 'public_web_search_provider_readiness' })
        )
      expect(JSON.stringify(snapshot)).not.toContain('private credential diagnostic')
      expect((snapshot.tools as Array<{ name: string }>).map((tool) => tool.name)).toEqual(
        surface.tools.map((tool) => tool.name)
      )
    })
  }
)

it('keeps the Taskslab FK and pins the separate effective ai_policy in the Task run snapshot', async () => {
  vi.mocked(getMemoryFirewallReadiness).mockResolvedValue({
    ready: true,
    probe_status: 'determined',
  } as Awaited<ReturnType<typeof getMemoryFirewallReadiness>>)
  const writes: Record<string, unknown>[] = []
  const db = database(writes)
  const loadedContext = await loadCanonicalAgentContext(
    { tenantId, taskId: row.id, agentId: row.agent_id },
    db
  )
  const effectiveAiPolicyId = '90000000-0000-4000-8000-000000000001'
  const context: CanonicalAgentContextBundle = {
    ...loadedContext,
    policy: {
      id: 'a0000000-0000-4000-8000-000000000001',
      tenant_id: tenantId,
      agent_id: row.agent_id,
      name: 'Taskslab policy',
      enabled: true,
      role_mode: 'standard',
      autonomy_level: 'supervised',
      readiness_rules_json: {},
      followup_rules_json: {},
      collaboration_rules_json: {},
      action_rules_json: {},
      prompt_overlay: null,
      created_at: now,
      updated_at: now,
    },
    effectiveAiPolicy: { id: effectiveAiPolicyId, source: 'assignment' },
  }
  const surface = resolveCanonicalAgentToolSurface({
    sourceType: 'task',
    tenantId,
    capabilities: context.tool_capabilities,
  })
  const adapter = {
    sourceType: 'task',
    getToolDefinitions: () => surface.tools,
    getWithheldTools: () => surface.gatedTools,
  } as unknown as CanonicalAgentSourceAdapter<CanonicalAgentContextBundle>

  const run = await createRunRecord(
    db,
    {
      source: 'heartbeat',
      sourceType: 'task',
      tenantId,
      agentId: row.agent_id,
      versionId: 'canonical',
      requestedByUserId: null,
      triggerId: null,
      reason: 'Assigned policy pin regression',
      overrideVersionId: null,
    },
    { id: 'session', decision_state: null } as SessionRecord,
    context,
    'prompt',
    null,
    adapter
  )

  expect(writes).toHaveLength(1)
  expect(writes[0]).toMatchObject({
    policy_id: context.policy?.id,
    tool_scope_snapshot_json: {
      schema: 'canonical_agent_tool_scope_snapshot.v1',
      source_type: 'task',
      effective_ai_policy_id: effectiveAiPolicyId,
    },
  })
  expect(run.policy_id).toBe(context.policy?.id)
})


describe('run origin durable source', () => {
  const adapter = { sourceType: 'chat', getToolDefinitions: () => [], getWithheldTools: () => [] } as unknown as CanonicalAgentSourceAdapter<CanonicalAgentContextBundle>
  const input = { source: 'manual' as const, sourceType: 'chat' as const, tenantId,
    agentId: row.agent_id, versionId: 'canonical' as const, chatTurnId: 'turn',
    requestedByUserId: 'user', triggerId: null, reason: 'Origin provenance', overrideVersionId: null }
  const session = { id: 'session', decision_state: null, session_type: 'chat', source_entity_type: 'chat_thread', source_entity_id: 'thread' } as SessionRecord
  const context = { policy: null } as unknown as CanonicalAgentContextBundle

  it.each(['acceptance', 'lane_test'])('persists %s from the exact committed turn and reads it again after re-admission', async origin => {
    const writes: Record<string, unknown>[] = [], reads: unknown[][] = []
    const db = database(writes, { origin }, reads)
    const first = await createRunRecord(db, input, session, context, 'unchanged prompt', null, adapter)
    const replay = await createRunRecord(db, input, session, context, 'unchanged prompt', null, adapter)
    for (const run of [first, replay]) {
      expect(run.tool_scope_snapshot_json).toMatchObject({ origin, tools: [], read_history: { schema: 'sara.chat-run.read-history.v1' } })
    }
    expect(replay.prompt_hash).toBe(first.prompt_hash)
    expect(replay.tool_scope_hash).toBe(first.tool_scope_hash)
    expect(reads).toEqual(expect.arrayContaining([
      // Schema V1 chat_messages has no tenant_id: scope travels through its thread.
      ['onRef', 'thread.id', '=', 'turn.thread_id'],
      ['onRef', 'thread.tenant_id', '=', 'turn.tenant_id'],
      ['onRef', 'message.id', '=', 'turn.user_message_id'],
      ['onRef', 'message.thread_id', '=', 'turn.thread_id'],
      ['where', 'turn.tenant_id', '=', tenantId],
      ['where', 'turn.id', '=', 'turn'],
      ['where', 'turn.thread_id', '=', 'thread'],
      ['where', 'message.role', '=', 'user'],
    ]))
    expect(reads.flat()).not.toContain('message.tenant_id')
  })

  it('reads run origin before claimRun binds an initial queued turn, using the exact chat source thread', async () => {
    const writes: Record<string, unknown>[] = []
    const db = database(writes)
    const unboundTurn = { agent_session_id: null, message_params: { origin: 'lane_test' } }
    const lookup = createRecordingKysely(() => [unboundTurn])
    const otherSelect = db.selectFrom.bind(db)
    db.selectFrom = ((table: any) => table === 'chat_turn as turn'
      ? lookup.db.selectFrom(table) : otherSelect(table)) as typeof db.selectFrom
    const run = await createRunRecord(db, input, session, context, 'prompt', null, adapter)
    expect(run.tool_scope_snapshot_json).toHaveProperty('origin', 'lane_test')
    const query = lookup.queries[0]
    expect(query.sql).toContain('("turn"."agent_session_id" = $4 or "turn"."agent_session_id" is null)')
    expect(query.sql).toContain('"turn"."thread_id" = $3')
    expect(query.parameters).toEqual(['turn', tenantId, 'thread', 'session', 'user'])
    expect(query.sql).toContain('"thread"."tenant_id" = "turn"."tenant_id"')
    expect(query.sql).not.toContain('"message"."tenant_id"')
    await lookup.db.destroy()
  })

  it.each([undefined, 'product', true, { acceptance: true }])('leaves ordinary/invalid stored provenance unmarked: %j', async origin => {
    const writes: Record<string, unknown>[] = []
    const run = await createRunRecord(database(writes, { origin }), input, session, context, 'prompt', null, adapter)
    expect(run.tool_scope_snapshot_json).not.toHaveProperty('origin')
  })
})
