import { withCandidatePhaseTimings, type CandidatePhaseTimes } from '../../../config/candidate-phase-timings'
import { describe, expect, it, vi } from 'vitest'
import { readChatMemoryPassSavedUnitIds, readChatMemoryPassTargetIds, renderChatMemoryPassKnownMemory, selectChatMemoryPassMemories, selectChatMemoryPassMessageSources } from './ChatMemoryPassCandidateBlock'
import * as agentSessionRepository from '../../../db/repositories/agentSession'
import { PreparedRetrievalBranchProvider } from '../../retrieval/RetrievalGatewayService'
import { TENANT_WORKSPACE_KEY } from '../../atomic-units/AtomicUnitStore'

const source = { tenantId: 'owner-tenant', threadId: 'own-thread', requestedByUserId: 'owner-user',
  turnId: 'turn', sessionId: 'session', sourceRunId: 'run', userMessageId: 'current', replyMessageId: 'reply' }
const memory = (id: string, value: string) => ({ unitId: id, renderedSentence: value,
  labelKey: 'chat.source_fact', unitType: 'observation', scope: 'user' as const, subjectType: 'user',
  observedAt: '2026-11-04T18:00:00Z', evidenceRefs: [], sourceClass: 'source_explicit' })

describe('current-turn source references', () => {
  const message = (id: string, content: string, second: number, sender = 'owner') => ({
    id, content, created_at: new Date(Date.UTC(2026, 11, 1, 21, 45, second)),
    role: 'user', message_params: { sender: { class: sender } },
  })
  const original = message(source.userMessageId, 'First statement.', 1)
  const second = message('second', 'Second statement.', 2)
  const third = message('third', 'Third statement.', 3)
  const previous = message('previous', 'Earlier context.', 0)

  it.each([
    { followups: [], expectedRefs: ['u0', 'u1'] },
    { followups: [second], expectedRefs: ['u0', 'u1', 'u2'] },
    { followups: [second, third], expectedRefs: ['u0', 'u1', 'u2', 'u3'] },
  ])('binds u0 to the original and numbers the current inputs before history ($expectedRefs)', ({ followups, expectedRefs }) => {
    const { sources, currentRef } = selectChatMemoryPassMessageSources(
      [...followups].reverse().concat(original, previous), original, source, null,
      new Set(followups.map(item => item.id)),
    )
    expect(currentRef).toBe('u0')
    expect(sources.map(item => item.ref)).toEqual(expectedRefs)
    expect(sources.map(item => item.id)).toEqual([original.id, ...followups.map(item => item.id), previous.id])
  })

  it('keeps exact evidence refs for identical text and keeps a delegated sender out of the owner refs', () => {
    const duplicate = message('repeated', original.content, 2)
    const delegated = message('delegated', 'Different speaker.', 3, 'owner_delegate')
    const { sources } = selectChatMemoryPassMessageSources(
      [delegated, duplicate, original], original, source, null, new Set([duplicate.id, delegated.id]),
    )
    expect(sources).toMatchObject([
      { ref: 'u0', id: original.id, text: original.content },
      { ref: 'u1', id: duplicate.id, text: original.content },
      { ref: 'g1', id: delegated.id, role: 'agent', senderClass: 'owner_delegate' },
    ])
  })

  it.each([
    { excluded: 'deleted', followups: [second] },
    { excluded: 'AI context disabled', followups: [second] },
    { excluded: 'superseded', followups: [second, third] },
  ])('uses the first admitted interjection when the original is excluded ($excluded)', ({ followups }) => {
    const { sources, currentRef } = selectChatMemoryPassMessageSources(
      [...followups].reverse().concat(previous), original, source, null, new Set(followups.map(item => item.id)),
    )
    expect(currentRef).toBe('u1')
    expect(sources).toMatchObject([
      ...followups.map((item, index) => ({ ref: `u${index + 1}`, id: item.id, text: item.content })),
      { ref: `u${followups.length + 1}`, id: previous.id, text: previous.content },
    ])
  })

  it('still fails when a deleted original has no admitted interjections', () => {
    expect(() => selectChatMemoryPassMessageSources([previous], original, source, null, new Set()))
      .toThrow('MEMORY_PASS_CURRENT_SOURCE_UNAVAILABLE')
  })
})

describe('in-turn knowledge receipts', () => {
  it('collects saved IDs across source-run pages and keeps them marked in the offer', async () => {
    const remembered = 'a46df9d6-406a-5c67-aea6-576b38f04617'
    const corrected = '8ba5156a-b79f-546e-a8d9-395ff4a49244'
    const receipt = (unit_id: string, action: string, wording: string) => ({
      unit_id, action, wording, kind: 'fact', activated: true, said_by: 'sara',
      value: { type: 'string', value: wording }, saved_at: '2026-11-04T18:00:00Z',
      valid_from: '2026-11-04T18:00:00Z', valid_until: null,
    })
    const remember = receipt(remembered, 'stored', 'First statement.')
    const correct = receipt(corrected, 'updated', 'Corrected statement.')
    const step = (tool_key: string, tool_result: unknown) =>
      ({ tool_key, status: 'completed', result_status: 'success', result_json: { tool_result } })
    const pages = vi.spyOn(agentSessionRepository, 'listMemoryPassOwnStepsPage')
      .mockResolvedValueOnce({ rows: [step('knowledge_remember', { entries: [remember] })], next: 'page-2' } as never)
      .mockResolvedValueOnce({ rows: [
        step('knowledge_correct', JSON.stringify({ entries: [{ unit_id: corrected, action: 'updated', activated: true }, remember] })),
        step('knowledge_remember', { entries: [{ ...correct, activated: false }] }),
        step('knowledge_correct', { entries: [{ ...correct, unit_id: 'unpersisted' }] }),
        step('knowledge_retract', { entries: [{ ...correct, unit_id: '988fa4bb-d08b-4980-8909-709fa5f482e2' }] }),
      ], next: null } as never)
      .mockResolvedValueOnce({ rows: [], next: null })
    try {
      const savedThisTurnIds = await readChatMemoryPassSavedUnitIds({} as never, source)
      expect(savedThisTurnIds).toEqual(new Set([remembered, corrected]))
      expect(pages).toHaveBeenNthCalledWith(2, expect.objectContaining({ tenantId: source.tenantId }), {
        runId: source.sourceRunId, sessionId: source.sessionId, after: 'page-2', knowledgeWritesOnly: true,
      })
      const memories = [remember, correct].map(row => memory(row.unit_id, row.wording))
      const selected = selectChatMemoryPassMemories({ memories, previousUnitIds: new Set(), savedThisTurnIds,
        question: '', dense: new Map() })
      const rendered = renderChatMemoryPassKnownMemory(selected, memories.length, false, 1)
      expect(rendered.memories).toEqual([
        expect.objectContaining({ unitId: remembered, savedThisTurn: true }),
        expect.objectContaining({ unitId: corrected, savedThisTurn: true }),
      ])
      expect(rendered.envelope.match(/"savedThisTurn":true/g)).toHaveLength(2)
      await expect(readChatMemoryPassSavedUnitIds({} as never, source)).resolves.toEqual(new Set())
    } finally { pages.mockRestore() }
  })
})

describe('server-selected memory-pass neighbours', () => {
  it('offers the previous MAIN source fact and nearest fact, never the previous SARA note', () => {
    const fact = memory('a46df9d6-406a-5c67-aea6-576b38f04617', 'Testfirma R24B0712-1 wurde 2019 gegründet.')
    const note = { ...memory('8ba5156a-b79f-546e-a8d9-395ff4a49244', 'Testfirma R24B0712-1: Quellenjahr 2019, Owner sagt 2021.'), labelKey: 'sara.chat_note' }
    const nearest = memory('nearest-fact', 'Die Testfirma R24B0712-1 ist eine erfundene Testfirma.')
    const selected = selectChatMemoryPassMemories({ memories:[note,fact,nearest],
      previousUnitIds:new Set([note.unitId,fact.unitId]), question:'Nein, 2021, merk dir das.',
      dense:new Map([[note.unitId,{rank:1,similarity:.99}],[nearest.unitId,{rank:2,similarity:.95}]]) })
    expect(selected.map(m=>m.unitId)).toEqual([fact.unitId,nearest.unitId])
    expect(selected[0]).toMatchObject({ref:'m1',previousTurn:true,sourceClass:'source_explicit'})
    expect(selected[1]).toMatchObject({similarity:.95})
  })
  it.each([
    'Die TEST-Seite enthält erfundene Daten. Dort steht: Testfirma R21-1 wurde 2019 gegründet.',
    'Die erfundene Testfirma R21-2 wurde 2019 gegründet.',
    'Die Testfirma R21-3 wurde 2019 gegründet (erfundene Testdaten, keine reale Firma).',
  ])('retains the previous source target despite absent lexical/dense matches: %s', statement => {
    const prior = memory('previous-2019', statement)
    const others = Array.from({length:30},(_,i)=>memory(`other-${i}`,`Nein 2021 Merk dir andere Firma ${i}.`))
    const selected = selectChatMemoryPassMemories({ memories:[...others,prior], previousUnitIds:new Set([prior.unitId]),
      question:'Nein, 2021, merk dir das.', dense:new Map(others.map((m,i)=>[m.unitId,{rank:i+1,similarity:.95}])) })
    expect(selected[0]).toMatchObject({ref:'m1',unitId:prior.unitId,previousTurn:true,sourceClass:'source_explicit'})
    expect(selected[0]).not.toHaveProperty('similarity')
    expect(selected).toHaveLength(21)
  })
  it('keeps every active previous-turn unit even beyond the ordinary shortlist and token reserve', () => {
    const prior = Array.from({length:25},(_,i)=>memory(`prior-${i}`,`Previous fact ${i}.`))
    const selected=selectChatMemoryPassMemories({memories:prior,previousUnitIds:new Set(prior.map(m=>m.unitId)),question:'Nein',dense:new Map()})
    const rendered=renderChatMemoryPassKnownMemory(selected,25,false,20)
    expect(rendered.memories).toHaveLength(25)
    expect(rendered.envelope).toContain('shown="25" of="25" omitted="0" previous_turn_shown="25"')
    expect(renderChatMemoryPassKnownMemory(selected, 25, false, 1800, undefined, undefined, true).envelope)
      .toContain('metadata_complete="false"')
  })
  it('renders pinned facts in full and removes only ordinary neighbours from the server map', () => {
    const selected=selectChatMemoryPassMemories({memories:[memory('prior','Previous fact '.repeat(100)),memory('other','Other fact '.repeat(100))],
      previousUnitIds:new Set(['prior']),question:'fact',dense:new Map()})
    const rendered=renderChatMemoryPassKnownMemory(selected,10,false,50)
    expect(rendered.memories.map(m=>m.unitId)).toEqual(['prior'])
    expect(rendered.envelope).toContain('shown="1" of="10" omitted="9"')
    const rows=JSON.parse(rendered.envelope.slice(rendered.envelope.indexOf('>')+1,rendered.envelope.lastIndexOf('<')))
    expect(rows).toEqual([expect.objectContaining({ref:'m1',previousTurn:true,value:'Previous fact '.repeat(100)})])
    expect(rows[0]).not.toHaveProperty('unitId')
  })
  it('keeps every decision target outside both ordinary retrieval bounds and reports unreadable targets', () => {
    const decisions = Array.from({ length: 105 }, (_, index) => ({
      ...memory(`decision-${index}`, `Earlier decision ${index}. `.repeat(20)), decisionTarget: true,
    }))
    const neighbour = memory('neighbour', 'Matching ordinary neighbour.')
    const selected = selectChatMemoryPassMemories({ memories: [...decisions, neighbour], previousUnitIds: new Set(),
      question: 'Matching ordinary neighbour.', dense: new Map() })
    const rendered = renderChatMemoryPassKnownMemory(selected, 106, false, 1800, undefined, 107)
    expect(rendered.memories).toHaveLength(106)
    expect(rendered.memories.filter(unit => unit.decisionTarget)).toHaveLength(105)
    expect(rendered.memories.find(unit => unit.unitId === 'decision-104')).toMatchObject({ decisionTargetRemaining: 2 })
    expect(rendered.envelope).toContain('decision_targets_shown="105" decision_targets_remaining="2"')
    expect(rendered.envelope).toContain('Matching ordinary neighbour.')
    expect(rendered.envelope).toContain('Earlier decision 104.')
  })
  it('carries actual cosine metadata without turning reciprocal rank into similarity', () => {
    const selected=selectChatMemoryPassMemories({memories:[memory('a','same word'),memory('b','same word')],
      previousUnitIds:new Set(),question:'word',dense:new Map([['a',{rank:1,similarity:.89}],['b',{rank:2}]])})
    expect(selected.find(m=>m.unitId==='a')).toMatchObject({similarity:.89,observedAt:'2026-11-04T18:00:00Z'})
    expect(selected.find(m=>m.unitId==='b')).not.toHaveProperty('similarity')
  })
})

function metadataPort(row: Record<string, unknown>) {
  // Execute the repository's CTE and lateral builders so their predicates participate in admission.
  const filters: Array<[string, string, unknown]> = []
  const query: any = {
    with: (_name: unknown, build: (qb: unknown) => unknown) => { build(query); return query },
    selectFrom: vi.fn((table) => {
      if (typeof table === 'function') table(query)
      return query
    }),
    crossJoinLateral: (build: (qb: unknown) => unknown) => { build(query); return query },
    select: () => query, selectAll: () => query, innerJoin: () => query, as: () => query,
    offset: () => query, whereRef: () => query, clearOrderBy: () => query, clearLimit: () => query,
    clearOffset: () => query, orderBy: () => query, limit: () => query,
    where: (...args: [string, string, unknown]) => { filters.push(args); return query },
    execute: async () => filters.every(([key, op, value]) => {
      if (op === '=') return row[key] === value
      if (op === '!=') return row[key] !== value
      throw new Error(`Unexpected metadata predicate: ${op}`)
    }) ? [{ unit_id: row['creation.unit_id'] }] : [],
  }
  return { db: { ...query, isTransaction: true } }
}
const priorRow={ 'creation.tenant_id':source.tenantId,'creation.workspace_key':TENANT_WORKSPACE_KEY,
  'creation.transition_type':'created','creation.unit_id':'prior-unit','unit.label_key':'chat.source_fact','head.workspace_key':TENANT_WORKSPACE_KEY,
  'head.exposure_state':'active','turn.tenant_id':source.tenantId,'turn.thread_id':source.threadId,'turn.requested_by_user_id':source.requestedByUserId,
  'turn.user_message_id':'previous-human','thread.owner_user_id':source.requestedByUserId,'thread.is_archived':false }

describe('previous-human-turn target admission metadata',()=>{
  it('selects active IDs from the previous human turn in the owned thread',async()=>{
    const port=metadataPort(priorRow)
    await expect(readChatMemoryPassTargetIds(port.db as never,source,'previous-human')).resolves.toEqual(new Set(['prior-unit']))
    expect(port.db.selectFrom).toHaveBeenCalledWith('atomic_unit_transition as creation')
  })
  it.each([
    {'creation.tenant_id':'other-tenant'}, {'creation.workspace_key':'other-workspace'},
    {'head.workspace_key':'other-workspace'}, {'head.exposure_state':'inactive'},
    {'turn.thread_id':'other-thread'}, {'turn.requested_by_user_id':'other-user'},
    {'turn.user_message_id':'older-human'}, {'thread.owner_user_id':'other-user'}, {'thread.is_archived':true},
    {'unit.label_key':'sara.chat_note'},
  ])('rejects an ineligible prior-turn metadata row %j',async mismatch=>{
    const port=metadataPort({...priorRow,...mismatch})
    await expect(readChatMemoryPassTargetIds(port.db as never,source,'previous-human')).resolves.toEqual(new Set())
  })
})

describe('admitted atomic cosine metadata',()=>{
  it('exposes 1-distance from the rank-only read and leaves rank() intact',async()=>{
    const provider=new PreparedRetrievalBranchProvider({} as never,{embeddings:{embedQuery:vi.fn().mockResolvedValue({provider:'test',model:'test',vector:[1,0],dimensions:2})} as never})
    const ranked=vi.spyOn(PreparedRetrievalBranchProvider.prototype,'rankAtomicRepresentations').mockResolvedValue({units:new Map([
      ['unit-a',{rank:1,vector_distance:.08}],['unit-b',{rank:2,vector_distance:Number.NaN}],
    ])})
    try {
      const times: CandidatePhaseTimes = {}
      const ranking=await withCandidatePhaseTimings(times, () => provider.prepareAtomicQuestionRanking({tenantId:source.tenantId,userId:source.requestedByUserId,question:'fact'}))
      expect(times.candidates_embed_query_1_duration_ms).toBeGreaterThanOrEqual(0)
      expect(times.candidates_embed_query_1_finished_at).toBeTypeOf('string')
      const result=await ranking.rankWithSimilarity({} as never,['unit-a','unit-b'])
      expect(result.get('unit-a')?.similarity).toBeCloseTo(.92)
      expect(result.get('unit-b')).toEqual({rank:2})
      await expect(ranking.rank({} as never,['unit-a','unit-b'].map(unitId => ({
        unitId, labelKey:'chat.source_fact', labelSchemaVersion:1, validFrom:null, validUntil:null,
        sensitivity:'internal', head:{exposureState:'active' as const,headVersion:1}, sources:[],
      })))).resolves.toEqual(new Map([['unit-a',1],['unit-b',2]]))
      expect(ranked.mock.calls[0]?.[0].admittedUnitIds).toEqual(['unit-a','unit-b'])
      expect(ranked.mock.calls[0]?.[0].limit).toBeUndefined()
    } finally {ranked.mockRestore()}
  })
})

 it('retains semantic fallback and records a failed embedQuery without failing the pass', async () => {
  const times: CandidatePhaseTimes = {}
  const provider = new PreparedRetrievalBranchProvider({} as never, {
    embeddings: { embedQuery: vi.fn().mockRejectedValue(new Error('provider unavailable')) },
  })
  const ranking = await withCandidatePhaseTimings(times, () => provider.prepareAtomicQuestionRanking({
    tenantId: source.tenantId, userId: source.requestedByUserId, question: 'fact',
  }))
  expect(ranking.semanticAvailable).toBe(false)
  await expect(ranking.rankWithSimilarity({} as never, ['unit'])).resolves.toEqual(new Map())
  expect(times.candidates_embed_query_1_failed).toBe(1)
  expect(times.candidates_embed_query_1_duration_ms).toBeGreaterThanOrEqual(0)
})


it('keeps all existing source-turn fallback units in a recovery candidate map without calling them previous-turn facts',()=>{
 const facts=Array.from({length:25},(_,i)=>memory(`same-source-${i}`,`Existing source fact ${i} ` .repeat(30)))
 const recoveryUnitIds=new Set(facts.map(m=>m.unitId))
 const selected=selectChatMemoryPassMemories({memories:[...facts,memory('ordinary','Other fact')],previousUnitIds:new Set(),recoveryUnitIds,question:'Other fact',dense:new Map()})
 const rendered=renderChatMemoryPassKnownMemory(selected,26,false,20,recoveryUnitIds)
 expect(rendered.memories).toHaveLength(25)
 expect(new Set(rendered.memories.map(m=>m.unitId))).toEqual(recoveryUnitIds)
 expect(rendered.memories.every(m=>!m.previousTurn)).toBe(true)
 expect(rendered.envelope).toContain('omitted="1"')
})

it('ranks an older rule without a pin and reports omitted lower ranks in the model block', () => {
  const rules = Array.from({ length: 11 }, (_, i) => ({
    ...memory(String(i), i ? 'Other subject' : 'Original restriction'),
    labelKey: 'chat.stable_constraint', observedAt: new Date(Date.UTC(2026, 10, i + 1)).toISOString(),
  }))
  const selected = selectChatMemoryPassMemories({ memories: rules, previousUnitIds: new Set(),
    question: 'Changed policy', dense: new Map([['0', { rank: 1, similarity: 0.99 }]]) })
  const block = renderChatMemoryPassKnownMemory(selected, rules.length, true, 400)
  expect(block.memories[0]?.unitId).toBe('0')
  expect(block.envelope).toContain('Original restriction')
  expect(block.memories.length).toBeLessThan(rules.length)
  expect(block.envelope).toContain(`omitted="${rules.length - block.memories.length}"`)
})

it('binds an already saved literal only to the same admitted agent message, fact and thread', () => {
  const agent = { id: 'agent-source', text: 'Task. Independent statement.' }
  const exact = { ...memory('exact', agent.text), scope: 'thread' as const, subjectType: 'chat_thread',
    evidenceRefs: [{ objectType: 'chat_message', objectId: agent.id }] }
  const memories = [exact, { ...exact, unitId: 'earlier', evidenceRefs: [{ objectType: 'chat_message', objectId: 'old' }] },
    { ...exact, unitId: 'partial', renderedSentence: 'Independent statement.' }, { ...exact, unitId: 'different-scope', scope: 'user' as const },
    { ...exact, unitId: 'derived', sourceClass: 'inferred' }, { ...exact, unitId: 'not-stored' }]
  const select = (currentAgent?: typeof agent) => selectChatMemoryPassMemories({ currentAgent, memories,
    savedThisTurnIds: new Set(memories.slice(0, -1).map(m => m.unitId)), previousUnitIds: new Set(), question: '', dense: new Map() })
  expect(select(agent).filter(m => m.savedLiteralSource)).toMatchObject([{ unitId: 'exact', savedLiteralSource: 'g0' }])
  expect(select().some(m => m.savedLiteralSource)).toBe(false)
  const { envelope } = renderChatMemoryPassKnownMemory(select(agent), memories.length, true, 10000)
  expect(envelope).toContain('"savedLiteralSource":"g0"')
  expect(envelope).not.toContain(agent.id)
})
