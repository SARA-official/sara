import { beforeEach, describe, expect, it, vi } from 'vitest'
import { runWithChatTurnSnapshot } from '../../../services/chat/ChatTurnSnapshot'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { StartReceipt } from './liveInput'
import { rememberDisclosure } from './disclosure'
import * as historyReader from './chatHistory'
import { noteOfChangedRules, revalidateStart, withEarlyComparison } from './liveDispatch'

const live = vi.hoisted(() => ({
  source: vi.fn(), exchange: vi.fn(), revision: vi.fn(), assemble: vi.fn(), refresh: vi.fn(), current: vi.fn(), own: vi.fn(), newer: vi.fn(),
  hints: new Set<(tenantId: string | null) => void>(),
}))
vi.mock('../../../db/operations/chatSource', async original => ({
  ...await original<typeof import('../../../db/operations/chatSource')>(), readChatSource: live.source,
}))
vi.mock('../../../db/operations/chatOwnKnowledge', () => ({ readOwnKnowledgeChanges: live.own, readReplacedKnowledge: live.newer }))
vi.mock('../../../db/operations/chatContinuity', () => ({ readChatContinuity: live.exchange }))
vi.mock('../../../ai-runtime/RuntimeConfigurationRevision', () => ({ readChatInstructionRevision: live.revision,
  subscribeRuntimeConfigurationChanges: (onHint: (tenantId: string | null) => void) => {
    live.hints.add(onHint)
    return () => live.hints.delete(onHint)
  } }))
vi.mock('./currentInput', () => ({ loadCurrentChatInput: live.assemble, refreshChatDisclosure: live.refresh }))
vi.mock('./liveInput', () => ({ currentStartForTurn: live.current, chatInContext: () => undefined }))
vi.mock('../runtime/stepTimings', () => ({
  recordStepTiming: vi.fn(), timeStepAwait: (_name: string, run: () => Promise<void>) => run(),
}))

const db = {} as Parameters<typeof revalidateStart>[0]
const prepared = {
  source: { text: 'request' }, exchange: { text: 'previous' }, memoryRevision: 'initial',
  comparisonDigest: 'same', contextDigest: 'context', rules: new Map([['old', 'Answer briefly.']]), input: { policyText: 'same rules' },
}
function start() {
  return { key: { tenantId: 'tenant', actorId: 'user' }, prepared } as unknown as StartReceipt
}

describe('chat dispatch instruction revalidation', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    live.source.mockResolvedValue(prepared.source)
    live.exchange.mockResolvedValue(prepared.exchange)
    live.revision.mockResolvedValue('new')
    live.own.mockResolvedValue({ wrote: false, current: new Set(), ended: new Set() })
    live.newer.mockResolvedValue(new Map())
    live.assemble.mockResolvedValue({ ...prepared, memoryRevision: 'new' })
  })

  it('refreshes only disclosed history, including notices, before every MAIN send', async () => {
    const turn = start()
    const refreshNotices = vi.fn().mockResolvedValue({ ...prepared.input, turn: 'Without the removed notice' })
    turn.prepared = { ...turn.prepared, refreshNotices, history: {
      open: [], closed: new Set(), parts: { rows: [], lines: new Map(), sourceDeleted: new Set() },
    } } as never
    live.revision.mockResolvedValue('initial')
    await revalidateStart(db, turn, 'exchange')
    expect(refreshNotices).not.toHaveBeenCalled()
    await revalidateStart(db, turn)
    expect(turn.prepared.input.turn).toBe('Without the removed notice')
    await revalidateStart(db, turn)
    expect(refreshNotices).toHaveBeenCalledTimes(2)
  })

  it('only shares the history judgment for matching live rows, reader, database and unexpired sources', async () => {
    const turn = start()
    const rows = vi.fn().mockResolvedValue({ current: true, titles: false, previous: false, affected: new Set() })
    const parts = { rows: [], lines: new Map<string, string>(), refused: [], sourceDeleted: new Set<string>() }
    const history = historyReader.chatHistory(parts)
    turn.prepared = { ...turn.prepared, history, input: { ...turn.prepared.input, turn: 'unchanged' } }
    live.revision.mockResolvedValue('initial')
    rememberDisclosure(turn.prepared, db, rows)
    const open = vi.spyOn(historyReader, 'chatHistoryStillOpen').mockResolvedValue(true)
    const allowed = vi.spyOn(historyReader, 'chatHistoryAsAllowed').mockResolvedValue(history)
    try {
      await Promise.all([revalidateStart(db, turn), revalidateStart(db, turn)])
      expect(rows).toHaveBeenCalledOnce()
      expect(live.source).not.toHaveBeenCalled()
      expect(live.revision).not.toHaveBeenCalled()
      expect(open).not.toHaveBeenCalled()
      expect(allowed).not.toHaveBeenCalled()
      await revalidateStart({} as typeof db, turn)
      expect(open).toHaveBeenCalledOnce()
      expect(allowed).toHaveBeenCalledOnce()
      rows.mockResolvedValueOnce({ current: true, titles: false, previous: false, affected: new Set(['expired']) })
      await revalidateStart(db, turn)
      expect(open).toHaveBeenCalledOnce()
      expect(allowed).toHaveBeenCalledTimes(2)
      expect(allowed.mock.calls.at(-1)?.[3]).toEqual(new Set(['expired']))
      rows.mockResolvedValueOnce(undefined)
      await revalidateStart(db, turn)
      expect(open).toHaveBeenCalledTimes(2)
      expect(allowed).toHaveBeenCalledTimes(3)
      expect(rows).toHaveBeenCalledTimes(3)
      expect(live.source).toHaveBeenCalledTimes(2)
      expect(live.revision).toHaveBeenCalledTimes(2)
    } finally { open.mockRestore(); allowed.mockRestore() }
  })

  it('checks a later send afresh even while the first one is still reading', async () => {
    const turn = start()
    live.revision.mockResolvedValue('initial')
    let release!: () => void
    live.source.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(prepared.source) }))
    const first = revalidateStart(db, turn)
    await vi.waitFor(() => expect(live.source).toHaveBeenCalledOnce())
    live.source.mockRejectedValueOnce(new Error('CHAT_START_SOURCE_UNAVAILABLE'))
    try { await expect(revalidateStart(db, turn)).rejects.toThrow('CHAT_START_SOURCE_UNAVAILABLE') }
    finally { release(); await first }
  })

  it('uses the new disclosure binding after a history withdrawal and after a rules change', async () => {
    const turn = start()
    const rows = (['user', 'assistant'] as const).map(role => ({ role, id: role, sender: 'owner', open: true,
      at: new Date(), content: role === 'assistant' ? 'PRIVATE' : 'Question', digest: role, tookMs: null }))
    const parts = { rows, lines: new Map<string, string>(), refused: [], sourceDeleted: new Set<string>() }
    turn.prepared = { ...turn.prepared, history: historyReader.chatHistory(parts), input: { ...turn.prepared.input, turn: 'same' } }
    const closed = { ...turn.prepared, history: historyReader.chatHistory(parts, new Set(['assistant'])) }
    const rules = { ...closed, memoryRevision: 'new', comparisonDigest: 'updated' }
    const stable = { current: true, titles: false, previous: false, affected: new Set(), results: new Set() }
    const first = vi.fn().mockResolvedValue({ ...stable, rebind: true })
    const next = vi.fn().mockResolvedValueOnce(stable).mockResolvedValue({ ...stable, current: false })
    const last = vi.fn().mockResolvedValue(stable)
    rememberDisclosure(turn.prepared, db, first)
    rememberDisclosure(closed, db, next)
    rememberDisclosure(rules, db, last)
    live.refresh.mockResolvedValueOnce(closed)
    live.assemble.mockResolvedValueOnce(rules)
    for (let i = 0; i < 5; i++) {
      await revalidateStart(db, turn)
      expect(turn.prepared.history?.closed.has('assistant')).toBe(true)
      expect(JSON.stringify(turn.prepared.history?.turns)).not.toContain('PRIVATE')
    }
    expect(first).toHaveBeenCalledOnce()
    expect(next).toHaveBeenCalledTimes(2)
    expect(last).toHaveBeenCalled()
    expect(live.source).not.toHaveBeenCalled()
    expect(live.refresh).toHaveBeenCalledOnce()
    expect(live.assemble).toHaveBeenCalledOnce()
  })


  it('closes a step that the newly read snapshot had closed, although its stamp reports no change since', async () => {
    const turn = start()
    const rows = [{ role: 'user' as const, id: 'q', sender: 'owner', open: true, at: new Date(), content: 'Question', digest: 'q', tookMs: null }]
    const steps = (closed: boolean) => (['tool_call', 'tool_result'] as const).map((kind, i) => ({ kind, runId: 'run', callId: 'call', stepId: 'step',
      messageId: 'q', tool: 'workspace_read', turn: 1, position: i + 1, at: new Date(0).toISOString(), closed,
      content: closed ? '' : 'PRIVATE STEP', sourceRefs: closed ? [] : ['task:1'], call: { name: 'workspace_read', payload: {} } }))
    const parts = (closed: boolean) => ({ rows, lines: new Map<string, string>(), refused: [], sourceDeleted: new Set<string>(), originals: steps(closed) })
    const shown = () => turn.prepared.history!.turns.map(message => message.content).join('\n')
    turn.prepared = { ...turn.prepared, history: historyReader.chatHistory(parts(false)), input: { ...turn.prepared.input, turn: 'same' } }
    const reread = { ...turn.prepared, memoryRevision: 'new', comparisonDigest: 'updated', history: historyReader.chatHistory(parts(true)) }
    const stable = { current: true, titles: false, previous: false, affected: new Set(), results: new Set() }
    rememberDisclosure(turn.prepared, db, vi.fn().mockResolvedValue({ ...stable, current: false }))
    rememberDisclosure(reread, db, vi.fn().mockResolvedValue(stable))
    live.assemble.mockResolvedValueOnce(reread)
    expect(shown()).toContain('PRIVATE STEP')
    await revalidateStart(db, turn)
    expect(turn.prepared.memoryRevision).toBe('new')
    expect(shown()).not.toContain('PRIVATE STEP')
    expect(shown()).toContain('not shown here')
  })

  it('keeps a fresh refusal when a concurrent rules comparison replaces the start', async () => {
    const turn = start()
    const rows = (['user', 'assistant'] as const).map(role => ({ role, id: role, sender: 'owner', open: true,
      at: new Date(), content: role === 'assistant' ? 'PRIVATE' : '', digest: role, tookMs: null }))
    const parts = { rows, lines: new Map<string, string>(), refused: [], sourceDeleted: new Set<string>() }
    turn.prepared = { ...turn.prepared, history: historyReader.chatHistory(parts) }
    live.revision.mockResolvedValue('initial')
    const open = vi.spyOn(historyReader, 'chatHistoryStillOpen').mockResolvedValue(true)
    const allowed = vi.spyOn(historyReader, 'chatHistoryAsAllowed').mockImplementationOnce(async () => {
      turn.prepared = { ...turn.prepared, history: historyReader.chatHistory(parts, new Set(), undefined, undefined, 'New profile\\n') }
      return historyReader.chatHistory(parts, new Set(['assistant']))
    })
    try {
      await revalidateStart(db, turn)
      expect(turn.prepared.history!.turns[0]!.content).toContain('New profile')
      expect(turn.prepared.history!.turns[1]!.content).not.toContain('PRIVATE')
      expect(turn.prepared.history!.closed.has('assistant')).toBe(true)
      expect(open).toHaveBeenCalledTimes(2)
    } finally { open.mockRestore(); allowed.mockRestore() }
  })

  it('shares one simultaneous disclosure, then checks the next send live per receipt and DB', async () => {
    const turn = start()
    await Promise.all([1, 2, 3].map(() => revalidateStart(db, turn)))
    await revalidateStart(db, turn)
    for (const check of [live.source, live.exchange, live.revision]) expect(check).toHaveBeenCalledTimes(2)
    expect(live.assemble).toHaveBeenCalledTimes(1)
    expect(live.assemble).toHaveBeenCalledWith(db, turn.key, turn.prepared.ownerPrefix, 'new')
    await revalidateStart(db, start())
    await revalidateStart({} as typeof db, turn)
    expect(live.assemble).toHaveBeenCalledTimes(3)
  })

  it('does not remember errors, changed evidence, or a revision different from the one checked', async () => {
    const turn = start()
    live.assemble.mockRejectedValueOnce(new Error('read failed'))
      .mockResolvedValueOnce({ ...prepared, memoryRevision: 'new', comparisonDigest: 'changed', rules: new Map() })
      .mockResolvedValueOnce({ ...prepared, memoryRevision: 'newer' })
    await expect(revalidateStart(db, turn)).rejects.toThrow('read failed')
    await expect(revalidateStart(db, turn)).rejects.toThrow('CHAT_START_EVIDENCE_CHANGED')
    await revalidateStart(db, turn)
    await revalidateStart(db, turn)
    expect(live.assemble).toHaveBeenCalledTimes(4)
    live.revision.mockResolvedValue('later')
    live.assemble.mockResolvedValue({ ...prepared, memoryRevision: 'later', input: { policyText: 'changed' } })
    await expect(revalidateStart(db, turn)).rejects.toThrow('CHAT_START_EVIDENCE_CHANGED')
  })

  it('refuses changed user input or continuity even after a successful comparison', async () => {
    const turn = start()
    await revalidateStart(db, turn)
    live.exchange.mockResolvedValueOnce(null)
    await expect(revalidateStart(db, turn)).rejects.toThrow('CHAT_START_PREVIOUS_EXCHANGE_CHANGED')
    live.source.mockResolvedValueOnce(null)
    await expect(revalidateStart(db, turn)).rejects.toThrow('CHAT_START_MESSAGE_CHANGED')
  })

  describe('when this turn itself changed a rule', () => {
    const next = (over: object = {}) => ({ ...prepared, memoryRevision: 'new', comparisonDigest: 'other', exchange: { text: 'previous without its answer' },
      rules: new Map([['old', 'Answer briefly.'], ['mine', 'Use German headings.']]), ...over })

    it('goes on with the new rules and compares every later request with them', async () => {
      const turn = start()
      live.assemble.mockResolvedValue(next())
      live.own.mockResolvedValue({ wrote: true, current: new Set(['mine']), ended: new Set() })
      await revalidateStart(db, turn)
      expect(live.own).toHaveBeenCalledWith(db, turn.key, ['mine'])
      expect(turn.prepared.rules.get('mine')).toBe('Use German headings.')
      // The previous exchange and its results stay what this turn was given. Their own checks compare with them.
      expect(turn.prepared.exchange).toBe(prepared.exchange)
      await revalidateStart(db, turn)
      expect(live.assemble).toHaveBeenCalledTimes(1)
      // Someone else withdraws a rule later. That still ends the turn.
      live.revision.mockResolvedValue('later')
      live.assemble.mockResolvedValue(next({ memoryRevision: 'later', comparisonDigest: 'third', rules: new Map([['mine', 'Use German headings.']]) }))
      await expect(revalidateStart(db, turn)).rejects.toThrow('CHAT_START_EVIDENCE_CHANGED')
    })

    it('takes a missing rule for its own withdrawal only when that is what it did', async () => {
      const turn = start()
      live.assemble.mockResolvedValue(next({ rules: new Map() }))
      // Its latest change left the rule active, so someone else hid it.
      live.own.mockResolvedValue({ wrote: true, current: new Set(['old']), ended: new Set() })
      await expect(revalidateStart(db, turn)).rejects.toThrow('CHAT_START_EVIDENCE_CHANGED')
      live.own.mockResolvedValue({ wrote: true, current: new Set(), ended: new Set(['old']) })
      await revalidateStart(db, turn)
      expect(turn.prepared.rules.size).toBe(0)
    })

    it.each([
      ['another rule was withdrawn beside it', { rules: new Map([['mine', 'Use German headings.']]) }],
      ['the owner instructions changed beside it', { input: { policyText: 'other rules' } }],
      ['the conversation or the tools changed beside it', { contextDigest: 'other' }],
    ])('still refuses when %s', async (_, over) => {
      const turn = start()
      live.assemble.mockResolvedValue(next(over))
      live.own.mockResolvedValue({ wrote: true, current: new Set(['mine']), ended: new Set() })
      await expect(revalidateStart(db, turn)).rejects.toThrow('CHAT_START_EVIDENCE_CHANGED')
      expect(turn.prepared).toBe(prepared)
    })
  })

  describe('when somebody else changed a rule', () => {
    const preference = (instruction: string) => JSON.stringify({ label_key: 'user.communication_preference', instruction, observed_at: '2026-12-01', valid_until: null })
    const rule = (over: object = {}) => ({ candidate_only: false, authority: 'fixed_owner_rule', exposure_state: 'active',
      scope: { type: 'user', id: 'user' }, observed_at: '2026-12-01', value: { value: 'Respect holidays' },
      assessment: { support_state: 'supported', confirmation_state: 'user_confirmed', limitations: [] }, ...over })
    const stored = JSON.stringify(rule())
    const from = (rules: Record<string, string>) => {
      const turn = start()
      turn.prepared = { ...prepared, rules: new Map(Object.entries(rules)) } as never
      return turn
    }
    const to = (rules: Record<string, string>, over: object = {}) => live.assemble.mockResolvedValue({ ...prepared, memoryRevision: 'new',
      comparisonDigest: 'other', rules: new Map(Object.entries(rules)), ...over })

    it.each([
      ['a new preference', { a: preference('Be brief.') }, { a: preference('Be brief.'), b: preference('Use tables.') }, {}, 'Use tables.'],
      ['a new rule', {}, { r: stored }, {}, 'Respect holidays'],
      ['a preference that got a newer version', { a: preference('Be brief.') }, { b: preference('Be thorough.') }, { a: 'b' }, 'Be thorough.'],
      ['a rule with another end in place', { r: stored }, { r: JSON.stringify(rule({ valid_until: '2027-01-01' })) }, {}, 'Respect holidays'],
      ['a hint that became a rule', { r: JSON.stringify(rule({ candidate_only: true })) }, { r: stored }, {}, 'Respect holidays'],
      // Nothing that applies here has changed, so there is nothing to say.
      ['a new hint', {}, { r: JSON.stringify(rule({ candidate_only: true })) }, {}, undefined],
      ['a new rule of another chat', {}, { r: JSON.stringify(rule({ scope: { type: 'chat_thread', id: 'other' } })) }, {}, undefined],
      ['only bookkeeping of a rule', { r: stored }, { r: JSON.stringify(rule({ lineage: { hash: 'other' } })) }, {}, undefined],
      ['only what was left out for this chat', { r: stored }, { r: stored }, {}, undefined],
    ])('goes on with %s', async (_, before, after, newer, said) => {
      const turn = from(before as never)
      to(after as never)
      live.newer.mockResolvedValue(new Map(Object.entries(newer)))
      await revalidateStart(db, turn)
      expect([...turn.prepared.rules]).toEqual(Object.entries(after))
      const note = noteOfChangedRules(turn)
      expect(note).toBe(said ? `\n\nNew or changed above since you started on this message: \`${said}\`. Follow the lists above as they are now.` : '')
    })

    it.each([
      ['is gone and nothing took its place', {}, {}],
      ['is contested', { r: JSON.stringify(rule({ exposure_state: 'contested' })) }, {}],
      ['is only a candidate', { r: JSON.stringify(rule({ candidate_only: true })) }, {}],
      ['belongs to another chat', { r: JSON.stringify(rule({ scope: { type: 'chat_thread', id: 'other' } })) }, {}],
      ['has no known scope', { r: JSON.stringify(rule({ scope: undefined })) }, {}],
      ['was replaced by a mere hint', { b: JSON.stringify(rule({ candidate_only: true })) }, { r: 'b' }],
      ['is gone beside a new one', { b: preference('Use tables.') }, {}],
    ])('still refuses when a rule %s', async (_, after, newer) => {
      const turn = from({ r: stored }), first = turn.prepared
      to(after as never)
      live.newer.mockResolvedValue(new Map(Object.entries(newer)))
      await expect(revalidateStart(db, turn)).rejects.toThrow('CHAT_START_EVIDENCE_CHANGED')
      expect(turn.prepared).toBe(first)
    })

    it('still refuses when the reason cannot be read, or a result of the previous answer changed beside it', async () => {
      const turn = from({ r: stored }), first = turn.prepared
      to({})
      live.newer.mockRejectedValueOnce(new Error('read failed'))
      await expect(revalidateStart(db, turn)).rejects.toThrow('read failed')
      const assertCurrent = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('CHAT_PREVIOUS_EVIDENCE_CHANGED'))
      const later = from({ r: stored })
      later.prepared = { ...later.prepared, previous: { assertCurrent } } as never
      to({ r: stored, b: preference('Use tables.') })
      await expect(revalidateStart(db, later)).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
      expect(later.prepared.rules.size).toBe(1)
      expect(turn.prepared).toBe(first)
    })

    it('asks again for the rights to a version it was given, also when the lists stay as they are', async () => {
      const turn = from({ a: preference('Be brief.') })
      to({ b: preference('Be thorough.') })
      live.newer.mockResolvedValue(new Map([['a', 'b']]))
      await revalidateStart(db, turn)
      live.revision.mockResolvedValue('later')
      to({ b: preference('Be thorough.') }, { memoryRevision: 'later' })
      await revalidateStart(db, turn)
      expect(live.newer.mock.calls.map(call => call[2])).toEqual([['a'], ['a']])
      live.revision.mockResolvedValue('last')
      to({ b: preference('Be thorough.') }, { memoryRevision: 'last' })
      live.newer.mockResolvedValue(new Map())
      await expect(revalidateStart(db, turn)).rejects.toThrow('CHAT_START_EVIDENCE_CHANGED')
    })

    it('keeps the newer list when an older comparison ends last', async () => {
      const turn = from({}), older = { ...prepared, memoryRevision: 'new', comparisonDigest: 'other', rules: new Map([['a', preference('Be brief.')]]) }
      let release = () => {}
      live.assemble.mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve }); return older })
      const first = revalidateStart(db, turn)
      await vi.waitFor(() => expect(live.assemble).toHaveBeenCalledTimes(1))
      live.revision.mockResolvedValue('later')
      to({ b: preference('Use tables.') }, { memoryRevision: 'later' })
      await revalidateStart(db, turn)
      release()
      await first
      expect([...turn.prepared.rules.keys()]).toEqual(['b'])
      expect(noteOfChangedRules(turn)).not.toContain('brief')
    })
  })

  describe('while the turn works', () => {
    const moved = (tenantId: string | null = 'tenant') => { for (const hint of [...live.hints]) hint(tenantId) }
    const settled = () => new Promise(resolve => setImmediate(resolve))

    it.each(['same', 'omitted', 'carried selection', 'own withdrawal', 'selected changed', 'previous changed', 'raced', 'background'] as const)(
      'uses a fresh complete comparison only on its own disclosure (%s)', async mode => {
        const turn = start()
        const previous = { assertCurrent: vi.fn(), authorityDigest: () => 'prior', ended: new Set(mode === 'own withdrawal' ? ['withdrawn'] : []) }
        const evidence = { assertCurrent: vi.fn(), authorityDigest: mode === 'carried selection' ? null : () => 'historical', ended: new Set() }
        const answer = { id: 'selection', text: 'earlier' }
        turn.prepared = { ...turn.prepared, previous, selection: { answer, evidence } } as never
        live.exchange.mockImplementation(async (_db, _source, _turn, selected) => selected ? { answer } : prepared.exchange)
        live.assemble.mockResolvedValue({ ...turn.prepared, memoryRevision: 'new',
          previous: { ended: new Set(), authorityDigest: mode === 'omitted' ? null : () => mode === 'previous changed' ? 'different' : 'prior' },
          selection: { answer, evidence: { ended: new Set(), authorityDigest: () => mode === 'selected changed' ? 'different' : 'historical' } } })
        if (mode === 'raced') live.revision.mockResolvedValueOnce('new').mockResolvedValue('newer')
        await runWithChatTurnSnapshot({ tenantId: 'tenant', threadId: 'thread', sessionId: 'session', turnId: 'turn' },
          () => withEarlyComparison(db, 'tenant', async () => {
            moved()
            await settled()
            live.current.mockReturnValue(turn)
            if (mode === 'background') { moved(); await settled() }
            await revalidateStart(db, turn)
            for (const prior of [previous, evidence]) expect(prior.assertCurrent).toHaveBeenCalledTimes(mode === 'same' ? 0 : 1)
            evidence.assertCurrent.mockRejectedValueOnce(new Error('CHAT_PREVIOUS_EVIDENCE_CHANGED'))
            await expect(revalidateStart(db, turn)).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
          }))
      })

    it('compares when the revision moves, so the next disclosure only reads the revision', async () => {
      const turn = start(), actor = new AsyncLocalStorage<string>()
      live.current.mockReturnValue(turn)
      live.revision.mockResolvedValue('initial')
      live.assemble.mockImplementation(async () => {
        expect(actor.getStore()).toBe('turn')
        return { ...prepared, memoryRevision: 'new' }
      })
      await actor.run('turn', () => withEarlyComparison(db, 'tenant', async () => {
        await revalidateStart(db, turn)
        expect(live.assemble).not.toHaveBeenCalled()
        live.revision.mockResolvedValue('new')
        actor.run('listener', () => { moved('someone else'); moved() })
        await settled()
        expect(live.assemble).toHaveBeenCalledTimes(1)
        const reads = live.revision.mock.calls.length
        await revalidateStart(db, turn)
        expect(live.revision).toHaveBeenCalledTimes(reads + 1)
        expect(live.assemble).toHaveBeenCalledTimes(1)
      }))
      moved()
      await settled()
      expect(live.hints.size).toBe(0)
      expect(live.assemble).toHaveBeenCalledTimes(1)
    })

    it('leaves every refusal to the disclosure', async () => {
      const turn = start()
      live.current.mockReturnValue(turn)
      live.assemble.mockResolvedValue({ ...prepared, memoryRevision: 'new', input: { policyText: 'changed rules' } })
      await withEarlyComparison(db, 'tenant', async () => {
        moved()
        await settled()
        expect(live.assemble).toHaveBeenCalledTimes(1)
        await expect(revalidateStart(db, turn)).rejects.toThrow('CHAT_START_EVIDENCE_CHANGED')
      })
      // A revision that moved again after the early comparison is compared again before anything is sent.
      live.assemble.mockImplementation(async () => ({ ...prepared, memoryRevision: await live.revision() }))
      await withEarlyComparison(db, 'tenant', async () => {
        moved()
        await settled()
        live.revision.mockResolvedValue('later')
        live.assemble.mockResolvedValue({ ...prepared, memoryRevision: 'later', comparisonDigest: 'changed', rules: new Map() })
        await expect(revalidateStart(db, turn)).rejects.toThrow('CHAT_START_EVIDENCE_CHANGED')
      })
    })
  })
})
