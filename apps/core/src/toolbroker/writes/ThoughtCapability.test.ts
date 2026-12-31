import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CanonicalAgentExecutorContext } from '../../ai-employees/canonical/tools/executor/shared'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { computeAnswerability, computeReadCoverageStatus } from '../../services/read-adapters/answerability'
import { executeThoughtCapability, thoughtCapabilityEntry } from './ThoughtCapability'

const mocks = vi.hoisted(() => ({
  save: vi.fn(), provenance: vi.fn(), readSource: vi.fn(), observedSource: vi.fn(), recordReference: vi.fn(),
}))
vi.mock('../../services/ProactiveThoughtService', () => ({
  ProactiveThoughtService: class { save = mocks.save },
  StoredProgressConflict: class extends Error {},
  readThoughtProvenance: mocks.provenance,
  readThoughtSource: mocks.readSource,
  readObservedThoughtSource: mocks.observedSource,
}))
vi.mock('../../ai-employees/canonical/tools/executor/recordChangeReferences', () => ({
  resolveRecordChangeReference: mocks.recordReference,
}))

const actor = {
  tenantId: 'tenant', userId: 'user', agentId: 'agent', sessionId: 'session', runId: 'run',
  threadId: 'thread', turnId: 'turn', leaseOwner: 'lease', leaseGeneration: 1,
}
const title = 'TEST 2.69 background thought'
const finding = { statement: 'The test result is worth following up.' }

function context(payload: Record<string, unknown>): CanonicalAgentExecutorContext {
  return {
    db: {} as CanonicalAgentExecutorContext['db'],
    input: { tenantId: actor.tenantId, userId: actor.userId, agentId: actor.agentId,
      toolName: 'my_topics', payload, runtime: { sessionId: actor.sessionId, runId: actor.runId } },
    parsed: { data: payload },
  }
}

describe('Thought tool', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.provenance.mockResolvedValue({ sources: [], origin: {}, sharedChat: false })
    mocks.save.mockResolvedValue({ topic: 'T1', outcome: 'executed', state: 'open', open_topics: [] })
  })

  it.each([
    { title },
    { title, status_message: 'Ich lege den Gedanken an.' },
    { topic: title },
    { topic: title, status_message: 'Ich ergänze den Gedanken.' },
    { topic: 'T1' },
    { topic: 'T1', progress: 'TEST', status_message: 'Ich ergänze den Stand.' },
    { topic: 'T1', title },
    { topic: 'T1', state: 'done' },
    { title, findings: [finding] },
    { title, findings: [{ ...finding, source_quote: '' }] },
    { topic: title, findings: [{ ...finding, source_quote: 'An exact quotation.' }] },
    { topic: title, findings: [finding], status_message: 'Ich halte einen Gedanken fest.' },
  ])('admits valid model call %j', async payload => {
    const entry = thoughtCapabilityEntry()
    expect(entry.schema.safeParse(payload).success).toBe(true)
    const result = await runWithDatabaseTenantContext({
      tenantId: actor.tenantId, userId: actor.userId, canonicalAgentOperation: actor,
    }, () => executeThoughtCapability(context(payload)))
    expect(JSON.parse(result!)).toMatchObject({ status: 'success', topic: 'T1' })
    const { status_message: _display, ...changes } = payload
    expect(mocks.save.mock.calls[0]?.[1]).toEqual(changes)
  })

  it('reports the topic path when both topic and title are missing', () => {
    const result = thoughtCapabilityEntry().schema.safeParse({ progress: 'TEST' })
    expect(result).toMatchObject({
      success: false,
      error: { issues: [{ path: ['topic'], message: 'Supply topic (a thought number such as T1) or title.' }] },
    })
  })

  it('describes every my_topics field and returns the stored progress', async () => {
    const entry = thoughtCapabilityEntry()
    const properties = entry.inputSchema.properties as Record<string, any>
    for (const field of ['title', 'why', 'importance', 'importance_reason', 'state', 'progress']) {
      expect(properties[field]?.description, field).toEqual(expect.any(String))
      expect(properties[field].description.length, field).toBeGreaterThan(0)
    }
    expect(properties.progress.description).toContain('Replaces the previously saved progress')
    mocks.save.mockResolvedValueOnce({ topic: 'T4', outcome: 'executed', state: 'open',
      progress: 'Saved progress', open_topics: [] })
    const result = await runWithDatabaseTenantContext({
      tenantId: actor.tenantId, userId: actor.userId, canonicalAgentOperation: actor,
    }, () => executeThoughtCapability(context({ topic: 'T4', progress: 'Saved progress' })))
    expect(JSON.parse(result!)).toMatchObject({ status: 'success', topic: 'T4', progress: 'Saved progress' })
  })

  it('advertises the shared activity annotation and accepts only server-derived identity', async () => {
    const entry = thoughtCapabilityEntry()
    expect(entry.inputSchema.properties).toHaveProperty('status_message')
    expect(entry.schema.safeParse({ title, user_id: 'another' }).success).toBe(false)
    const result = await runWithDatabaseTenantContext({
      tenantId: actor.tenantId, userId: 'another', canonicalAgentOperation: { ...actor, userId: 'another' },
    }, () => executeThoughtCapability(context({ topic: 'T1' })))
    expect(JSON.parse(result!)).toMatchObject({ error_code: 'PERMISSION_DENIED' })
    expect(mocks.save).not.toHaveBeenCalled()
  })

  it('saves admitted sources and lists unrecognized references in the same success receipt', async () => {
    const unit = 'atomic_unit:11111111-1111-4111-8111-111111111111'
    const readResult = 'chat_read_result_step:22222222-2222-4222-8222-222222222222'
    const issued = 'record_read_result_1'
    const foreign = 'record_read_result_2'
    const unknown = 'unknown:test'
    const unitSource = { ref: unit, title: 'TEST conclusion', href: '/settings/memory' }
    const resultSource = { ref: `chat_read_result:22222222-2222-4222-8222-222222222222:${'a'.repeat(64)}`,
      title: 'Read result', href: '' }
    mocks.recordReference.mockImplementation((_input, ref) => ref === issued ? { canonical_ref: readResult, read: true } : null)
    mocks.readSource.mockImplementation((_db, _scope, ref) => ref === unit ? unitSource : null)
    mocks.observedSource.mockImplementation((_db, _run, ref) => ref === readResult ? resultSource : null)
    mocks.save.mockImplementationOnce((_scope, _changes, _provenance, _run, unknown_sources) => ({
      topic: 'T1', outcome: 'executed', state: 'open', open_topics: [], unknown_sources,
    }))

    const payload = { topic: 'T1', progress: 'TEST progress', sources: [foreign, unit, unknown, issued] }
    const result = await runWithDatabaseTenantContext({
      tenantId: actor.tenantId, userId: actor.userId, canonicalAgentOperation: actor,
    }, () => executeThoughtCapability(context(payload)))

    expect(JSON.parse(result!)).toMatchObject({ status: 'success', unknown_sources: [foreign, unknown] })
    expect(mocks.save.mock.calls[0]?.[1]).toEqual({ topic: 'T1', progress: 'TEST progress' })
    expect(mocks.save.mock.calls[0]?.[2].sources).toEqual([unitSource, resultSource])
    expect(mocks.readSource).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), foreign, expect.anything())
  })

  it.each([
    { count: 0, hasMore: false, exhausted: true, verdict: 'AUTHORITATIVE', coverage: 'complete' },
    { count: 2, hasMore: false, exhausted: true, verdict: 'AUTHORITATIVE', coverage: 'complete' },
    { count: 2, hasMore: true, exhausted: false, verdict: 'USEFUL_PARTIAL', coverage: 'partial' },
    { count: 2, hasMore: false, exhausted: false, verdict: 'USEFUL_PARTIAL', coverage: 'partial' },
  ])('reports only the thought list coverage established by the current page (%j)', row => {
    const input = {
      answerContract: 'list' as const, executedShape: 'my_background_work.topics',
      coverage: { has_more: row.hasMore, predicate_exhausted: row.exhausted,
        negative_claims_allowed: row.exhausted, returned_count: row.count },
    }
    expect(computeAnswerability(input).answerability).toBe(row.verdict)
    expect(computeReadCoverageStatus(input)).toBe(row.coverage)
  })

  it('answers one thought or handoff by ref and keeps a terminal fragment partial', () => {
    const input = { answerContract: 'fact' as const, executedShape: 'my_background_work.topic_detail',
      coverage: { has_more: false, predicate_exhausted: true, negative_claims_allowed: false, returned_count: 1 } }
    expect(computeAnswerability(input).answerability).toBe('AUTHORITATIVE')
    expect(computeAnswerability({ ...input, executedShape: 'my_background_work.detail' }).answerability).toBe('AUTHORITATIVE')
    expect(computeAnswerability({ ...input, coverage: { ...input.coverage, predicate_exhausted: false } }).answerability).toBe('USEFUL_PARTIAL')
  })
})
