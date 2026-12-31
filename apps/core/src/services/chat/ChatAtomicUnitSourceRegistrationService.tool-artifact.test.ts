import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { hashCanonicalJson, readRunningToolArtifact, registerRunningToolArtifact } from './ChatAtomicUnitSourceRegistrationService'

const ports = vi.hoisted(() => ({ authority: vi.fn(), historical: vi.fn() }))
vi.mock('../atomic-units/KnowledgeRunAuthority', () => ({ requireKnowledgeRunAuthority: ports.authority }))
vi.mock('./memory-pass/ChatMemoryPassExternalSource', () => ({ authorizeHistoricalToolArtifact: ports.historical }))
const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const threadId = '33333333-3333-4333-8333-333333333333'
const scope = { tenantId, userId, threadId, sessionId: '44444444-4444-4444-8444-444444444444', runId: '55555555-5555-4555-8555-555555555555',
  stepId: '66666666-6666-4666-8666-666666666666', turnId: '77777777-7777-4777-8777-777777777777', sourceMessageId: '88888888-8888-4888-8888-888888888888', leaseOwner: 'live-writer', leaseGeneration: 8 }
const sourceRunId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const sourceSessionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const sourceTurnId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const readStepId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const sourceAgentId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const quote = 'Fictional company founded in 2019.'
const current = { step_index: 5, created_at: new Date('2026-11-04T09:00:00Z'), started_at: new Date('2026-11-04T08:59:00Z') }
function step(overrides: Record<string, unknown> = {}) {
  return { id: readStepId, run_id: sourceRunId, session_id: sourceSessionId, agent_id: sourceAgentId,
    turn_id: sourceTurnId, thread_id: threadId, user_message_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', final_message_id: null, message_role: 'user',
    tool_key: 'connected_system_read', input_json: { domain: 'web' }, normalized_input_json: null, result_json: { tool_result: quote },
    created_at: new Date('2026-11-04T08:00:00Z'), ...overrides }
}
function fixture(rows = [step()], existing: Record<string, unknown> | null = null) {
  const sources = new Map<string, Record<string, unknown>>()
  if (existing) sources.set(sourceRunId, existing)
  const result = createRecordingKysely((index) => {
    const query = result.queries[index]
    if (query.sql.includes('from "agent_session_step" as "writer_step"')) return [current]
    if (query.sql.includes('FOR SHARE OF step'))
      return rows.filter(row => query.parameters.includes(row.id) && query.parameters.includes(row.run_id))
    if (query.sql.includes('FROM agent_session_step step')) return rows.filter(row => row.run_id === scope.runId)
    if (query.sql.includes('FROM chat_turn turn')) return rows.filter(row => row.run_id !== scope.runId && row.thread_id === threadId)
    if (query.sql.startsWith('insert into "object_ref"')) {
      const typeIndex = query.parameters.indexOf('chat_run')
      if (typeIndex >= 0) {
        const runId = query.parameters[typeIndex + 1] as string
        if (!sources.has(runId)) sources.set(runId, { source_hash: hashCanonicalJson({ run_id: runId, session_id: rows[0]?.session_id, actor_user_id: userId, agent_id: rows[0]?.agent_id }),
          source_version: 1, no_ai_usage: false, deleted_at: null, visibility_scope: 'scope' })
      }
      return []
    }
    if (query.sql.includes('from "object_ref"')) return sources.has(sourceRunId) ? [sources.get(sourceRunId)] : []
    return []
  })
  Object.defineProperty(result.db, 'isTransaction', { value: true })
  return { ...result, sources }
}
beforeEach(() => {
  vi.resetAllMocks()
  ports.authority.mockResolvedValue({ origin: 'chat', agentId: 'current-writer-agent', userMessage: 'Save these facts.' })
  ports.historical.mockResolvedValue(true)
})

describe('classic tool source lookup across chat runs', () => {
  it.each(['connected_system_read', 'web_browse', 'web_page_read'])('uses original successful %s run/session/step without borrowing its expired lease or requiring a final reply', async toolKey => {
    const { db, queries } = fixture([step({ tool_key: toolKey })])
    const result = await readRunningToolArtifact(db, scope, quote)
    expect(result).toMatchObject({ sourceRunId, stepId: readStepId, text: quote, source: 'web', sourceScope: {
      runId: sourceRunId, sessionId: sourceSessionId, turnId: sourceTurnId, threadId, finalMessageId: null, userId, agentId: sourceAgentId } })
    expect(result?.authority.agentId).toBe('current-writer-agent')
    expect(ports.authority).toHaveBeenCalledWith(db, scope)
    expect(ports.historical).toHaveBeenCalledWith(db, expect.objectContaining({ tenantId, requestedByUserId: userId, sourceRunId, before: current.started_at, quote }), db)
    const liveIndex = queries.findIndex(query => query.sql.includes('FROM agent_session_step step'))
    const historyIndex = queries.findIndex(query => query.sql.includes('FROM chat_turn turn'))
    expect(liveIndex).toBeGreaterThanOrEqual(0)
    expect(historyIndex).toBeGreaterThan(liveIndex)
    const live = queries[liveIndex]!
    const sql = queries[historyIndex]!
    expect(live.sql).toContain("step.result_status='success'")
    expect(live.sql).toContain('step.step_index<')
    expect(live.sql).toContain('withheld.no_ai_usage')
    expect(live.parameters).toEqual(expect.arrayContaining([scope.runId, scope.sessionId]))
    expect(sql.sql).toContain("step.result_status='success'")
    expect(sql.sql).toContain('prior_run.chat_turn_id=turn.id')
    expect(sql.sql).toContain('prior_step.run_id=run.id')
    expect(sql.sql).toContain('step.created_at<=')
    expect(sql.sql).toContain('run.started_at<=')
    expect(sql.sql).toContain('turn.requested_by_user_id=')
    expect(sql.sql).toContain('turn.thread_id=')
    expect(sql.sql).toContain('turn.agent_session_id=session.id')
    expect(sql.sql).toContain("session.source_entity_type='chat_thread'")
    expect(sql.sql).toContain('prior_step.tenant_id=run.tenant_id')
    expect(sql.sql).toContain('withheld.no_ai_usage')
    expect(sql.sql).not.toContain("turn.status='completed'")
    expect(sql.sql).toContain('run.finished_at IS NOT NULL')
    expect(sql.sql).toContain('run.finished_at<=')
    expect(sql.parameters).toEqual(expect.arrayContaining([tenantId, userId, threadId, scope.runId, current.created_at, current.started_at]))
    await db.destroy()
  })

  it.each([
    ['quotes', '6.2. Domain Name Reservation Considerations for "test."'],
    ['newlines', 'The domain "test."\n\n special in the following ways:'],
    ['backslashes', 'A literal C:\\TEST\\example path'],
    ['unicode and quotes', 'TEST 🌍 "example"'],
  ])('matches the decoded web page %s while retaining its exact raw receipt and source run', async (_kind, literal) => {
    const body = `RFC fixture before\n${literal}\nafter`
    const raw = JSON.stringify({ status: 'ok', text: body, coverage: { complete: true } })
    expect(raw.includes(literal)).toBe(false)
    const { db, queries } = fixture([step({ tool_key: 'web_browse', result_json: { tool_result: raw } })])
    try {
      const result = await readRunningToolArtifact(db, scope, literal)
      expect(result).toMatchObject({ sourceRunId, stepId: readStepId, text: raw, sourceText: body })
      expect(ports.historical).toHaveBeenCalledWith(db, expect.objectContaining({ text: raw, quote: literal }), db)
      const lookup = queries.find(q => q.sql.includes('FROM chat_turn turn'))!
      expect(lookup.parameters).toContain(JSON.stringify(literal).slice(1, -1))
      expect(lookup.sql).toContain("step.tool_key='web_browse'")
    } finally { await db.destroy() }
  })

  it('keeps an unrelated current reread from hiding the exact quote in the prior research run', async () => {
    const literal = 'RFC "test." domain'
    const currentOther = step({ run_id: scope.runId, session_id: scope.sessionId, tool_key: 'web_browse',
      result_json: { tool_result: JSON.stringify({ text: 'A different section', title: literal }) } })
    const prior = step({ tool_key: 'web_browse', result_json: { tool_result: JSON.stringify({ text: literal }) } })
    const { db } = fixture([currentOther, prior])
    try {
      expect(await readRunningToolArtifact(db, scope, literal)).toMatchObject({ sourceRunId, stepId: readStepId, sourceText: literal })
      expect(ports.historical).toHaveBeenCalledOnce()
    } finally { await db.destroy() }
  })

  it('rejects changed whitespace, decoded metadata and non-page JSON as quote evidence', async () => {
    const literal = 'Header "test."'
    for (const source of [
      step({ tool_key: 'web_browse', result_json: { tool_result: JSON.stringify({ text: 'Header  "test."' }) } }),
      step({ tool_key: 'web_browse', result_json: { tool_result: JSON.stringify({ text: 'Other content', title: literal }) } }),
      step({ tool_key: 'connected_system_read', result_json: { tool_result: JSON.stringify({ text: literal }) } }),
    ]) {
      const { db } = fixture([source])
      try { expect(await readRunningToolArtifact(db, scope, literal)).toBeNull() }
      finally { await db.destroy() }
    }
  })

  it('keeps current-run reads on the original current authority path and rejects mutation receipts/model prose', async () => {
    const source = step({ run_id: scope.runId, session_id: scope.sessionId, turn_id: scope.turnId })
    const good = fixture([source])
    expect(await readRunningToolArtifact(good.db, scope, quote)).toMatchObject({ sourceRunId: scope.runId })
    expect(ports.historical).not.toHaveBeenCalled()
    expect(good.queries.some(query => query.sql.includes('FROM chat_turn turn'))).toBe(false)
    await good.db.destroy()
    const mutations = fixture([step({ tool_key: 'knowledge_remember' }), step({ result_json: { model_reply: quote } })])
    expect(await readRunningToolArtifact(mutations.db, scope, quote)).toBeNull()
    await mutations.db.destroy()
  })

  it('rejects a matching receipt from a different thread and pins a chosen step without searching history', async () => {
    const separateThread = fixture([step({ thread_id: '98765432-4321-4321-8321-987654321000' })])
    expect(await readRunningToolArtifact(separateThread.db, scope, quote)).toBeNull()
    await separateThread.db.destroy()

    const selected = fixture()
    expect(await readRunningToolArtifact(selected.db, scope, quote, { sourceRunId, stepId: readStepId }))
      .toMatchObject({ sourceRunId, stepId: readStepId })
    const query = selected.queries.find(query => query.sql.includes('FOR SHARE OF step'))!
    expect(query.parameters).toEqual(expect.arrayContaining([sourceRunId, readStepId, threadId, userId]))
    expect(selected.queries.some(query => query.sql.includes('FROM chat_turn turn'))).toBe(false)
    await selected.db.destroy()
  })

  it('denies current authority loss, historical gateway rejection and withheld existing source policy without resetting it', async () => {
    const denied = fixture()
    ports.authority.mockRejectedValueOnce(new Error('CURRENT_WRITER_LEASE_CANCELLED'))
    await expect(readRunningToolArtifact(denied.db, scope, quote)).rejects.toThrow('CURRENT_WRITER_LEASE_CANCELLED')
    expect(denied.queries).toHaveLength(0)
    ports.historical.mockResolvedValueOnce(false)
    expect(await readRunningToolArtifact(denied.db, scope, quote)).toBeNull()
    expect(denied.queries.some(query => query.sql.startsWith('insert'))).toBe(false)
    await denied.db.destroy()
    const withheld = fixture([step()], { source_hash: 'a'.repeat(64), source_version: 7, no_ai_usage: true, visibility_scope: 'scope', deleted_at: null })
    expect(await readRunningToolArtifact(withheld.db, scope, quote)).toBeNull()
    expect(withheld.queries.some(query => query.sql.startsWith('insert'))).toBe(false)
    await withheld.db.destroy()
  })

  it('preserves the original source hash/version and registers only missing run/turn references', async () => {
    const before = { source_hash: '9'.repeat(64), source_version: 17, no_ai_usage: false, deleted_at: null, visibility_scope: 'tenant' }
    const { db, queries, sources } = fixture([step()], before)
    const result = await readRunningToolArtifact(db, scope, quote)
    await registerRunningToolArtifact(db, scope, result!)
    expect(result).toMatchObject({ sourceRunId, sourceHash: before.source_hash, sourceVersion: '17' })
    expect(sources.get(sourceRunId)).toEqual(before)
    const inserts = queries.filter(query => query.sql.startsWith('insert into "object_ref"'))
    expect(inserts).toHaveLength(2)
    expect(inserts.every(query => query.sql.endsWith('do nothing'))).toBe(true)
    expect(inserts[0].parameters).toContain(sourceRunId)
    expect(inserts[1].parameters).toContain(sourceTurnId)
    expect(inserts[0].parameters).not.toContain(scope.runId)
    await db.destroy()
  })
})
