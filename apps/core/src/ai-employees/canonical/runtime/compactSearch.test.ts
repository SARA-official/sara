import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ToolBrokerInternalExecutionInput } from '../../../toolbroker/internal/InternalCapabilityExecutors'
import { defaultToolBrokerInternalCapabilityExecutors, WORKSPACE_READ_CAPABILITY_ID } from '../../../toolbroker/internal/InternalCapabilityExecutors'
import { normalizeToolArguments } from '../../../ai-runtime/tools/ToolCallNormalizer'
import { workspaceReadSingleSchema } from '../tools/schemas'
import { compactSearch } from './compactSearch'
import { compactedTurnReader, compactPartLine, type CompactHistory, type Original } from './compactedTurns'

const operations = vi.hoisted(() => ({ authorize: vi.fn(), judge: vi.fn() }))
vi.mock('./chatCompactionLookup', async original => ({ ...await original<object>(), readCompactionOriginals: operations.authorize }))
vi.mock('./searchVectors', async original => ({ ...await original<object>(), assertSearchActor: vi.fn() }))
vi.mock('../../../ai-runtime/profiles/RuntimeProfileResolver', async original => ({
  ...await original<object>(),
  RuntimeProfileResolver: class {
    async resolveOptional() { return { profile: {}, capability: { protocol: 'typesafe_systemone' } } }
  },
}))
vi.mock('../../../ai-runtime/gateway/AIModelGateway', async original => ({
  ...await original<object>(),
  AIModelGateway: class { evaluateNativeIntent = operations.judge },
}))

const scope = { tenantId: 'tenant', userId: 'actor', sessionId: 'session', conversationId: 'chat', branch: 'session',
  sourceEntityType: 'chat_thread' as const }
const original = (position: number, content: string, extra: Partial<Original> = {}): Original => ({
  position, at: '2026-12-30T12:00:00Z', turn: 1, kind: 'tool_result', content, sourceRefs: [], ...extra,
})
const body = 'other '.repeat(400) + 'copper roof'
const rows = [
  original(1, 'visible copper', { kind: 'user' }),
  original(2, 'Read roofs', { kind: 'tool_call', stepId: 'a', tool: 'workspace_read' }),
  original(3, body, { stepId: 'a', sourceRefs: ['allowed'] }),
  original(4, 'copper and zinc', { partial: true }),
  original(5, 'private copper', { sourceRefs: ['denied'] }),
  original(6, 'unrelated'),
]
const history: CompactHistory = { scope, present: new Set([1]), generations: [{ generation: 1, through: 6, originals: rows }] }
const before = 'chat_read_result:before:'
const db = {} as never
function run(reader = compactedTurnReader(db, scope, history)!) {
  const executor = defaultToolBrokerInternalCapabilityExecutors(db).find(e => e.capability_id === WORKSPACE_READ_CAPABILITY_ID)!
  return async (input: Record<string, unknown>) => {
    const read = normalizeToolArguments('workspace_read', { domain: 'knowledge', read_mode: 'object', answer_contract: 'fact', ...input },
      workspaceReadSingleSchema) as ToolBrokerInternalExecutionInput['intent']['workspace']
    return executor.execute({
      tenantId: scope.tenantId, requestedBy: scope.userId, chatThreadId: scope.conversationId,
      agentSessionRunId: 'run', compactReader: reader, traceId: 'test', signal: new AbortController().signal,
      intent: { operation: 'read', capability_id: WORKSPACE_READ_CAPABILITY_ID, entity: 'workspace', mode: 'read',
        coverage_goal: 'bounded', result_level: 'preview', workspace: read },
    })
  }
}

beforeEach(() => {
  operations.authorize.mockReset().mockImplementation((_db, _scope, requested: Original[]) =>
    requested.map(p => p.sourceRefs.includes('denied') ? null : p.content))
  operations.judge.mockReset().mockImplementation(async batch => {
    await batch.before_send()
    batch.before_transport()
    batch.on_transport_started()
    const answers = Object.fromEntries(Object.entries(batch.state.entries).map(([key, text]) => {
      const needed = Number(String(text).includes('roof'))
      return [key, { type: 'choice', probabilities: { needed, helpful: 0, unrelated: 1 - needed } }]
    }))
    await batch.on_judgment_ready({ answers })
    return { status: 'completed', answers }
  })
})

describe('compacted history through the workspace reader', () => {
  it('finds the complete end window and preserves its address', () => {
    const ranked = compactSearch('copper', [rows[2]!, original(7, 'green'),
      original(8, 'copper', { closed: true })])
    expect(ranked.map(entry => entry.id)).toEqual(['3'])
    expect(ranked[0]?.text).toHaveLength(2000)
    expect(ranked[0]?.text.endsWith('roof')).toBe(true)
    const line = compactPartLine(rows[1], rows[2]!)
    expect(line).toContain('Read roofs')
    expect(line).toContain(Buffer.byteLength(body) + ' bytes')
    expect(line).toContain(before + 'part:3')
    expect(line).not.toContain('\n')
  })

  it('checks one set before ranking, opens pairs and lists other results, and pays for a repeated question only once', async () => {
    const reader = compactedTurnReader(db, scope, history)!
    const request = { label: 'chat_read_result:before', read_mode: 'search', question: 'copper', count: 1 }
    const first = await run(reader)(request)
    expect(operations.authorize).toHaveBeenCalledTimes(1)
    const passes = operations.judge.mock.calls.map(([batch]) => Object.values(batch.state.entries))
    expect(passes).toHaveLength(2)
    expect(passes[0]).toHaveLength(2)
    expect(passes[0]).toContainEqual(expect.stringContaining('copper roof'))
    expect(passes[1]).toEqual([...passes[0]!].reverse())
    expect(first.records).toMatchObject([{ parts: [{ text: 'Read roofs' }, { text: body }], listed: 2, unlisted: 0 }])
    expect(first.source_refs).toEqual(['allowed'])
    expect(JSON.stringify(first)).not.toMatch(/visible copper|private copper|denied/)
    const next = run(compactedTurnReader(db, scope, history, reader))
    expect((await next({ ...request, read_mode: 'object' })).limitations.join()).toContain('Already shown')
    expect(operations.judge).toHaveBeenCalledTimes(2)
    const direct = await next({ record_ref: before + 'turn:1:part:3' })
    expect(JSON.stringify(direct)).not.toContain('copper roof')
    expect((await next({ record_ref: before + 'list' })).records).toMatchObject([{ listed: 2 }])
    const partial = await next({ record_ref: before + 'part:4' })
    expect(partial).toMatchObject({ status: 'partial', records: [{ parts: [{ text: 'copper and zinc', partial: true }] }] })
  })

  it('keeps low-rated candidates in the full results when requested', async () => {
    const result = await run()({ label: 'chat_read_result:before', question: 'copper', count: 2 })
    expect(result.records).toMatchObject([{ parts: [{ text: 'Read roofs' }, { text: body }, { text: 'copper and zinc' }] }])
  })

  it('states an incomplete judgment and uses plain rank, while failed authority never releases a result', async () => {
    operations.judge.mockRejectedValue(new Error('provider unavailable'))
    const read = run()
    const question = { record_ref: before + 'search', read_mode: 'search', question: 'copper' }
    const result = await read(question)
    expect(result.limitations.join()).toContain('Jev')
    expect(JSON.stringify(result.records)).toContain('copper roof')
    operations.authorize.mockRejectedValue(new Error('private database detail'))
    const unavailable = await read({ record_ref: before + 'part:3' })
    expect(unavailable).toMatchObject({ status: 'partial', records: [], complete_for_request: false, negative_claims_allowed: false })
    expect(unavailable.limitations.join()).toContain('Access could not be verified')
    expect(JSON.stringify(unavailable)).not.toMatch(/private database detail|copper/)
  })
})
