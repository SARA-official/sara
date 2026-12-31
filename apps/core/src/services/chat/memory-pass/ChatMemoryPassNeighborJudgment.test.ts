import { beforeEach, describe, expect, it, vi } from 'vitest'
import { judgeMemoryPassNeighbor, MEMORY_NEIGHBOR_QUESTION, predecessorCandidates, reviewPredecessors, splitPredecessorText, type AdmittedPredecessor } from './ChatMemoryPassNeighborJudgment'

const native = vi.hoisted(() => vi.fn())
vi.mock('../../../ai-runtime/gateway/AIModelGateway', () => ({
  AIModelGateway: class { evaluateNativeIntent = native },
}))
const source = { tenantId: 'owner-tenant', requestedByUserId: 'owner-user', threadId: 'test-thread',
  runId: 'pass-run', turnId: 'test-turn', userMessageId: 'source-message' }
const current = { unitId: 'new-unit', renderedSentence: 'TEST: Bernstein bleibt offen; wir warten auf die Freigabe.' }
const other = { unitId: 'saved-unit', renderedSentence: 'TEST: Bernstein bleibt offen, die Freigabe steht aus.' }
const completed = (noul: number) => ({ status: 'completed', model: 'jev-test', trace_id: 'native-trace',
  answers: { same: { type: 'noul', noul } } })
beforeEach(() => { native.mockReset() })

it('preserves date, ordinal and abbreviation punctuation while separating independent obligations', () => {
  expect(splitPredecessorText('Am 3. April wurde entschieden. z. B. bleibt Regel 2. aktiv; die zweite Pflicht gilt.'))
    .toEqual(['Am 3. April wurde entschieden.', 'z. B. bleibt Regel 2. aktiv;', 'die zweite Pflicht gilt.'])
  expect(splitPredecessorText('Am 27.12. beginnt das Projekt. Danach folgt Schritt 3. Sende keine Mail.'))
    .toEqual(['Am 27.12. beginnt das Projekt.', 'Danach folgt Schritt 3.', 'Sende keine Mail.'])
  expect(splitPredecessorText('Am 27. 12. 2026 war die Regel gültig. Danach folgte eine Pflicht.'))
    .toEqual(['Am 27. 12. 2026 war die Regel gültig.', 'Danach folgte eine Pflicht.'])
  expect(splitPredecessorText('z. B. diese Aussage bleibt zusammen. Die nächste Pflicht gilt.'))
    .toEqual(['z. B. diese Aussage bleibt zusammen.', 'Die nächste Pflicht gilt.'])
})

describe('memory-pass native duplicate hints', () => {
  it.each([[0, 'different'], [.2, 'different'], [.8, 'same_as'], [1, 'same_as']] as const)(
    'uses confident p=%s without another pair-LLM call', async (probability, judgment) => {
      native.mockResolvedValue(completed(probability))
      const fallback = vi.fn()
      const result = await judgeMemoryPassNeighbor({ source, current, other, fallback })
      expect(result).toMatchObject({ judgment, judgment_source: 'jev', probability, model: 'jev-test' })
      expect(fallback).not.toHaveBeenCalled()
      expect(native).toHaveBeenCalledOnce()
      expect(native).toHaveBeenCalledWith({
        state: { new_statement: current.renderedSentence, stored_memory: other.renderedSentence },
        questions: { same: { type: 'noul', instructions: MEMORY_NEIGHBOR_QUESTION } },
        runtime_context: expect.objectContaining({ tenant_id: source.tenantId, user_id: source.requestedByUserId,
          thread_id: source.threadId, run_id: source.runId, trace_id: source.runId,
          runtime_key: 'canonical_agent.tool_intent_normalizer',
          metadata: expect.objectContaining({ utility: 'memory_pass_neighbor', chat_turn_id: source.turnId,
            message_id: source.userMessageId, unit_id: current.unitId, other_id: other.unitId }) }),
      })
      expect(JSON.stringify(result)).not.toContain('Bernstein')
      expect(result.input_hash).toMatch(/^[a-f0-9]{64}$/)
    })

  it.each([.21, .48, .5, .79])('preserves the existing pair verdict for uncertain p=%s', async probability => {
    native.mockResolvedValue(completed(probability))
    const fallback = vi.fn().mockResolvedValue(false)
    await expect(judgeMemoryPassNeighbor({ source, current, other, fallback })).resolves.toMatchObject({
      judgment: 'different', judgment_source: 'pair_llm', probability, fallback_reason: 'uncertain',
      native_duration_ms: expect.any(Number), fallback_duration_ms: expect.any(Number),
    })
    expect(fallback).toHaveBeenCalledOnce()
  })

  it.each([
    { status: 'unavailable', reason: 'disabled' },
    { status: 'unavailable', reason: 'unsupported' },
    { ...completed(.9), answers: {} },
    { ...completed(.9), answers: { same: { type: 'choice', choice: 'same_as', confidence: 1 } } },
    completed(NaN), completed(-.01), completed(1.01),
  ])('falls back on unavailable or invalid native output: %j', async result => {
    native.mockResolvedValue(result)
    const fallback = vi.fn().mockResolvedValue(true)
    await expect(judgeMemoryPassNeighbor({ source, current, other, fallback })).resolves.toMatchObject({
      judgment: 'same_as', judgment_source: 'pair_llm', probability: null,
    })
    expect(fallback).toHaveBeenCalledOnce()
  })

  it('uses the existing pair call after a provider failure and propagates its failure', async () => {
    native.mockRejectedValue(new Error('provider unavailable'))
    const fallback = vi.fn().mockRejectedValue(new Error('pair failed'))
    await expect(judgeMemoryPassNeighbor({ source, current, other, fallback })).rejects.toThrow('pair failed')
    expect(fallback).toHaveBeenCalledOnce()
  })
})

describe('predecessor review with server-admitted memories', () => {
  const change = { unitId: 'new', scopeId: 'workspace', renderedSentence: 'Orchard may now publish.',
    authority: 'user_explicit', observedAt: '2026-12-15T04:20:00+01:00', labelKey: 'chat.confirmed_decision' }
  const old = { ...change, unitId: 'old', renderedSentence: 'Orchard must never publish.',
    observedAt: '2026-12-10T11:00:00+01:00', labelKey: 'chat.stable_constraint' }
  const choice = (value: string) => ({ type: 'choice', choice: value, confidence: 1 })
  async function review(relation: string, incoming: AdmittedPredecessor = change,
    admitted: AdmittedPredecessor[] = [old], coverage = 'whole', beforeJudge = async () => {}) {
    native.mockResolvedValue({ status: 'completed', model: 'jev-test', trace_id: 'pair', answers: {
      relation: choice(relation), coverage: choice(coverage), replacement_cue: choice('change_of_state'),
    } })
    const results = []
    for await (const item of reviewPredecessors({ judge: 'jev', source, original: change.renderedSentence,
      current: incoming, admitted, vectors: new Map(), beforeJudge })) results.push(item.receipt)
    return results
  }

  it('finds opposite wording across labels before indexing, preserving independent obligations', async () => {
    const rest = { ...old, unitId: 'rest', renderedSentence: 'Personal sessions remain private.' }
    expect(await review('supersedes', change, [rest, old])).toMatchObject([
      { other_id: 'old', relation: 'supersedes', action: 'supersede', cosine: null },
    ])
    expect(native).toHaveBeenCalledOnce()
  })

  it('keeps a composite target when the scope of the change is incomplete', async () => {
    expect(await review('supersedes', change, [{ ...old, renderedSentence: old.renderedSentence +
      ' Personal sessions remain private.' }], 'partial')).toMatchObject([{ action: 'contest', open_conflict: true }])
  })

  it.each(['contradicts', 'uncertain'])('opens %s despite a positive correction signal', async relation => {
    expect(await review(relation)).toMatchObject([{ relation, action: 'contest', ask_before_action: true }])
  })

  it.each(['refines', 'exception_to', 'confirms', 'independent'])('keeps the original for %s', async relation => {
    expect(await review(relation)).toMatchObject([{ relation, action: relation === 'confirms' ? 'confirm' : 'coexist' }])
  })

  it('uses the server time and authority, not a quoted claim', async () => {
    expect(await review('supersedes', { ...change, authority: 'source_explicit' })).toMatchObject([{ action: 'preserve' }])
    expect(await review('supersedes', { ...change, observedAt: old.observedAt })).toMatchObject([{ action: 'preserve' }])
    expect(await review('supersedes', { ...change, scopeId: 'thread' })).toMatchObject([{ action: 'contest' }])
  })

  it('does not expose an unadmitted vector hit, another mail thread or a revoked pair', async () => {
    expect(predecessorCandidates(change, [], new Map([[old.unitId, 1]]))).toEqual([])
    expect(await review('supersedes', { ...change, mailThreadId: 'a' }, [{ ...old, mailThreadId: 'b' }])).toEqual([])
    await expect(review('supersedes', change, [old], 'whole', async () => { throw new Error('revoked') }))
      .rejects.toThrow('revoked')
    expect(native).not.toHaveBeenCalled()
  })

  it('admits independent key, alias and embedding hits', () => {
    const item = { ...change, keys: ['release'] }
    const unrelated = { ...old, renderedSentence: 'Delivery paused.' }
    expect(predecessorCandidates<AdmittedPredecessor>(item, [
      { ...unrelated, unitId: 'by-key', keys: ['release'] },
      { ...unrelated, unitId: 'by-name', aliases: ['Orchard'] },
      { ...unrelated, unitId: 'by-vector' },
    ], new Map([['by-vector', .99]])).map(hit => hit.other.unitId).sort()).toEqual(['by-key', 'by-name', 'by-vector'])
  })
})
