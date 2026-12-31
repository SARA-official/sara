import { describe, expect, it } from 'vitest'
import { matchReturnedPages } from '../sdk/returnedPages'
import { returnedEvidence } from './returnedEvidence'
import { developmentProofs } from './developmentProofs'
import { disposition, readKnowledgeState } from './knowledgeState'
import { knowledgeMarkdown, titleFor } from './knowledgePresentation'
import type { DevelopmentEvidence } from '../../../db/operations/developmentEvidence'

const report: DevelopmentEvidence = {
  id: 'a', label: 'dev.rule', kind: 'rolenote', authorKind: 'agent', original: 'Observation',
  subject: 'chat', scope: 'team', state: 'active', event: 'event', issue: null, disputed: false,
  current: true, valid: true, successor: null, targets: null, effective: 'now', changed: 'now',
  observed: 'then', recorded: 'then', support: ['a-source'],
}
const proof = (row: DevelopmentEvidence) => developmentProofs(new Map([[row.id, row]])).get('atomic_unit:a')!

describe('development statements', () => {
  it('distinguishes author authority from record validity even during recheck', () => {
    expect(disposition(proof(report), 'changes')).toBe('agent_report')
    expect(disposition(proof({ ...report, authorKind: 'owner' }), 'changes')).toBe('current')
    expect(disposition(proof({ ...report, valid: false }), 'changes')).toBe('unverified')
    expect(disposition(proof({ ...report, current: false }), 'search')).toBe('unverified')
  })
  const decision: DevelopmentEvidence = { ...report, label: 'dev.decision', kind: 'decision', authorKind: 'owner',
    current: false, observed: '2026-12-20 08:00:00+00', recorded: '2026-12-20 08:00:00+00' }
  it.each(['dev.decision', 'dev.owner_statement'])('keeps a headless dated %s as history, never as current', label => {
    for (const view of ['search', 'changes', 'history'] as const)
      expect(disposition(proof({ ...decision, label }), view)).toBe('historical_record')
    expect(disposition(proof({ ...decision, label, valid: false }), 'changes')).toBe('historical_record')
    expect(disposition(proof({ ...decision, label }), 'current')).toBe('outside_view')
    expect(disposition(proof({ ...decision, label, state: 'superseded' }), 'changes')).toBe('outside_view')
  })
  it('invents no history for state claims, undated records or other lifecycles', () => {
    for (const change of [{ label: 'dev.card_state' }, { label: 'dev.rule' }, { label: 'dev.issue', kind: 'issue' },
      { observed: 'then' }, { observed: '' }])
      expect(disposition(proof({ ...decision, ...change }), 'changes')).toBe('unverified')
    expect(developmentProofs(new Map([['a', { ...decision, state: 'retracted' }]])).size).toBe(0)
  })
  it('delivers a headless decision beside current siblings with complete coverage and marked Markdown', async () => {
    const bound = { user: { tenantId: 't', userId: 'u', workspace: 'w' }, question: 'q', area: 'development',
      view: 'search' as const, runId: 'run', revision: 'r' }
    const page = { entries: ['a', 'b', 'c'].map(id => ({ readPath: 'atomic_unit:' + id })), revision: 'r',
      sliceComplete: true, next: null }
    const proofs = developmentProofs(new Map<string, DevelopmentEvidence>([['a', decision],
      ['b', { ...report, id: 'b', authorKind: 'owner' }], ['c', { ...decision, id: 'c', support: [] }]]))
    const read = await readKnowledgeState({ first: async () => page, resume: async () => page,
      verify: async () => ({ proofs, through: 3, bound }) }, bound, { first: true })
    expect(read.entries.map(e => [e.readPath, e.state])).toEqual([['atomic_unit:a', 'historical_record'], ['atomic_unit:b', 'current']])
    // The unsupported sibling stays withheld and is reported as a gap.
    expect(read.coverage).toBe('partial')
    const title = titleFor('development', 'historical_record', decision.observed, read.entries[0])
    expect(title).toBe('Historical record attributed to the owner, current validity unconfirmed · 2026-12-20 09:00:00 Vienna')
    const markdown = knowledgeMarkdown({ records: [{ title, value: 'Decided', observed_at: decision.observed,
      recorded_at: decision.recorded }], read_adapter_meta: { knowledge_view: { area: 'development', coverage: 'complete' } } })
    expect(markdown).toContain('### Historical record attributed to the owner, current validity unconfirmed')
  })
  it.each([
    ['owner', true, 'Historical record attributed to the owner, current validity unconfirmed'],
    ['agent', true, 'Historical record by an agent, current validity unconfirmed'],
    // Anything but a recorded owner must never read as the owner's decision. A recorded one is an attribution, not proof.
    [null, true, 'Historical record by an agent, current validity unconfirmed'],
    ['owner', false, 'Historical record attributed to the owner, outside its stated validity'],
  ])('names the author %s of a decision (valid=%s)', async (authorKind, valid, expected) => {
    const bound = { user: { tenantId: 't', userId: 'u', workspace: 'w' }, question: 'q', area: 'development',
      view: 'search' as const, runId: 'run', revision: 'r' }
    const page = { entries: [{ readPath: 'atomic_unit:a' }], revision: 'r', sliceComplete: true, next: null }
    const proofs = developmentProofs(new Map<string, DevelopmentEvidence>([['a', { ...decision, authorKind, valid }]]))
    const read = await readKnowledgeState({ first: async () => page, resume: async () => page,
      verify: async () => ({ proofs, through: 1, bound }) }, bound, { first: true })
    const entry = read.entries[0]!
    expect(titleFor('development', entry.state, entry.observedAt, entry)).toContain(expected + ' · ')
  })
  it('only follows the authorized scoped correction with a backlink and never drops its sibling', async () => {
    const bound = { user: { tenantId: 't', userId: 'u', workspace: 'w' }, question: 'changes',
      area: 'development', view: 'changes' as const, runId: 'run', revision: 'r' }
    const page = { entries: ['a','b','c'].map(id => ({ readPath: 'atomic_unit:' + id })), revision: 'r',
      sliceComplete: true, next: 'more' }
    const run = (change: Partial<DevelopmentEvidence>) => {
      const proofs = developmentProofs(new Map<string, DevelopmentEvidence>([
        ['a', { ...report, state: 'superseded', current: false, successor: 'c' }],
        ['b', { ...report, id: 'b' }],
        ['c', { ...report, id: 'c', targets: ['a'], support: ['c-source'], ...change }],
      ]))
      return readKnowledgeState({ first: async () => page, resume: async () => page,
        verify: async () => ({ proofs, through: 3, bound }) }, bound, { first: true })
    }
    const verified = await run({})
    expect(verified.entries.map(e => e.readPath)).toEqual(['atomic_unit:c', 'atomic_unit:b'])
    expect(verified.entries[0]?.support).toEqual(['a-source', 'c-source'])
    for (const change of [{ scope: 'other' }, { targets: null }]) {
      expect((await run(change)).entries.map(e => e.readPath)).toEqual(['atomic_unit:b', 'atomic_unit:c'])
    }
    expect((await run({ support: [] })).entries.map(e => e.readPath)).toEqual(['atomic_unit:b'])
  })
})

it('binds identical-sized concurrent program results by host content, independent of JSON key order', () => {
  const page = (title: string) => ({ complete: false, items: [{ title, value: title, observed_at: 'then', recorded_at: 'then' }],
    source: { titles: [title], limitations: [] }, coverage: { shown: 1, has_more: false, absence_proven: false },
    total: null, nextCursor: null })
  const reads = [1,2].map(call => ({ call, operation: 'knowledge.search', complete: false, rows: 1, nextCursor: null,
    workspaceScope: { selectors: { question: 'query ' + call } } }))
  const a = page('first'), b = page('second')
  const issued = new WeakMap([[reads[0]!, a], [reads[1]!, b]])
  const left = { status: 'fulfilled', value: a }, right = { status: 'fulfilled', value: b }
  const guest = { left, right }
  const matches = matchReturnedPages(guest, reads, issued)
  const projected = returnedEvidence({ operation: 'code.run', reads, delivery_coverage: { complete_for_request: false },
    result: { result: { right, left }, incomplete: true } }, matches)
  expect(projected).toMatch(/query 2.*second.*query 1.*first/s)
  expect(projected).toContain('Coverage is partial')
  expect(matchReturnedPages({ left, right: left }, reads, issued)).toBeUndefined()
  expect(matchReturnedPages({ left, right: { ...right, value: page('fake') } }, reads, issued)).toBeUndefined()
})

it('binds original pages in a plain object and distinguishes a change digest from raw activity', () => {
  const page = (title: string) => ({ complete: false, items: [{ title, value: title, observed_at: 'then', recorded_at: 'then' }],
    source: { titles: [title], limitations: [] }, coverage: { shown: 1, has_more: false, absence_proven: false },
    total: null, nextCursor: null })
  const a = page('first'), b = page('second')
  const reads = ['knowledge.changes', 'knowledge.search'].map((operation, i) =>
    ({ call: i + 1, operation, complete: false, rows: 1, nextCursor: null }))
  const issued = new WeakMap([[reads[0]!, a], [reads[1]!, b]])
  const result = { search: b, changes: a }
  const matches = matchReturnedPages(result, reads, issued)
  expect(matches).toEqual([{ label: 'search', call: 2 }, { label: 'changes', call: 1 }])
  const text = returnedEvidence({ operation: 'code.run', reads, delivery_coverage: { complete_for_request: false },
    result: { result, incomplete: true } }, matches)
  expect(text).toMatch(/knowledge.search.*second.*knowledge.changes · Change digest.*first/s)
  expect(text).toContain('knowledge.changes · Change digest · 1 entry returned')
  for (const bad of [{ search: b }, { ...result, changes: b }, { ...result, extra: 1 },
    { ...result, changes: { ...a, items: [] } }, { ...result, search: { ...b, claim: true } }])
    expect(matchReturnedPages(bad, reads, issued)).toBeUndefined()
})
