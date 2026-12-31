import { Kysely, PostgresDialect } from 'kysely'
import { describe, it, expect, vi } from 'vitest'
vi.mock('../../ai-runtime/gateway/AIModelGateway', () => ({ AIModelGateway: class {} }))
vi.mock('../../ai-runtime/profiles', () => ({
  withoutConfiguredModel: vi.fn(),
  runtimeProfileResolver: {
    resolve: vi.fn(async () => ({
      profile: { provider: 'tokenplan', model: 'tokenplan/qwen3.8-flash', runtime_flags: {} },
      profile_id: 'llm-profile',
      capability: { protocol: 'openai_chat_completions' },
    })),
  },
}))
vi.mock('../DatabaseTenantContext', () => ({
  getDatabaseTenantContext: () => ({ tenantId: 'tenant', userId: 'user' }),
}))
vi.mock('./HintJudgmentService', () => ({ HintJudgmentService: class {} }))
import { collapseTests } from './semantics'
import { HintCompositionService, renderHintGroups } from './HintCompositionService'
const fact = (ref: string, extra: any = {}) => ({
  ref,
  type: 'overlap',
  sentence: `Mo 26.10.: ${ref}: zwei Termine gleichzeitig.`,
  source_refs: ['calendar_event:shared', `calendar_event:${ref}`],
  is_test: false,
  ...extra,
})
describe('protected LLM hint grouping', () => {
  it('groups related facts and preserves every computed clause and reference exactly once', () => {
    const facts = [fact('A'), fact('B')]
    const result = renderHintGroups(facts, {
      groups: [{ facts: ['fact_0', 'fact_1'], template: 'Zusammen gehört: {{fact_0}} {{fact_1}}' }],
    })
    expect(result.items).toHaveLength(1)
    expect(result.items[0].sentence).toBe(
      `Zusammen gehört: ${facts[0].sentence} ${facts[1].sentence}`
    )
    expect(result.items[0].source_refs).toHaveLength(3)
    expect(result.items[0].fact_refs).toEqual(['A', 'B'])
    expect(result.freeText).toBe('Zusammen gehört:')
  })
  it.each([
    { groups: [{ facts: ['fact_0'], template: '{{fact_0}}' }] },
    { groups: [{ facts: ['fact_0', 'fact_0'], template: '{{fact_0}} {{fact_0}}' }] },
    { groups: [{ facts: ['fact_0', 'fact_1'], template: '{{fact_0}}' }] },
    {
      groups: [
        { facts: ['fact_0', 'fact_1'], template: '{{fact_0}} {{fact_1}} 99 unbeantwortete Mails' },
      ],
    },
    { groups: [{ facts: ['fact_0', 'fact_1'], template: '{{fact_0}} {{fact_1}} {{invented}}' }] },
  ])('rejects missing/duplicated/invented facts or model-generated numbers (%j)', (value) => {
    expect(() => renderHintGroups([fact('A'), fact('B')], value)).toThrow()
  })
  it('separates test facts, unrelated facts, hint types, and mail appointments', () => {
    const group = { groups: [{ facts: ['fact_0', 'fact_1'], template: '{{fact_0}} {{fact_1}}' }] }
    for (const other of [
      fact('B', { is_test: true }),
      fact('B', { source_refs: ['unrelated'] }),
      fact('B', { type: 'holiday' }),
    ])
      expect(renderHintGroups([fact('A'), other], group).items).toHaveLength(2)
    expect(renderHintGroups([fact('A', { type: 'mail' }), fact('B', { type: 'mail' })], group).items).toHaveLength(2)
  })
})

const scope = { tenantId: 'tenant', userId: 'user' }
function storedComposer(
  generate: any,
  judge: any = vi.fn(async () => ({ kind: 'wording', faithful: true })),
  failCompletedWrite = false
) {
  const rows = new Map<string, any>()
  const pool = {
    on() {},
    async end() {},
    async connect() {
      return {
        release() {},
        async query(text: string, params: any[]) {
          const key = JSON.stringify(params.slice(0, 3))
          if (text.startsWith('INSERT')) {
            if (rows.has(key)) return { rows: [] }
            const row = { id: `job-${rows.size}`, status: 'active', verdict: null }
            rows.set(key, row)
            return { rows: [{ id: row.id }] }
          }
          if (text.startsWith('SELECT')) {
            const row = rows.get(key)
            return { rows: row?.status === 'completed' ? [{ verdict: row.verdict }] : [] }
          }
          if (text.includes("status='completed',verdict=")) {
            if (failCompletedWrite) { failCompletedWrite=false; throw new Error('private storage detail') }
            const row = [...rows.values()].find((row) => row.id === params[1])
            row.status = 'completed'
            row.verdict = JSON.parse(params[0])
          }
          if (text.includes("error_code='COMPOSITION_UNAVAILABLE_OR_UNSUPPORTED'")) {
            const row = [...rows.values()].find((row) => row.id === params[1])
            row.status = 'failed'
            row.error_code = 'COMPOSITION_UNAVAILABLE_OR_UNSUPPORTED'
            row.verdict = JSON.parse(params[0])
          }
          return { rows: [] }
        },
      }
    },
  }
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: pool as any }) })
  return {
    db,
    rows,
    generate,
    judge,
    service: new HintCompositionService(db, { generate } as any, { judge } as any),
  }
}
describe('stored background LLM composition', () => {
  it('hashes prompt changes, forwards the wording prompt and keeps recorded source traces', async () => {
    const generate = vi.fn(async (_input: any) => ({ final_text: JSON.stringify({
      groups: [{ facts: ['fact_0'], template: 'Hinweis: {{fact_0}}' }],
      decision_trace: [{ reason: 'invented model rationale' }],
    }) }))
    const f = storedComposer(generate)
    const sourceTrace = { stage: 'rule', method: 'overlap', outcome: 'kept', reason: 'Intervals overlap.' }
    try {
      const candidates = collapseTests([fact('A', { decision_trace: [sourceTrace] })])
      const options = { prompts: { composition: 'Custom composition', faithful: 'Custom fidelity' } }
      const first = await f.service.compose(scope, candidates, [], [], options)
      expect(generate.mock.calls[0][0].messages[0].content[0]).toMatchObject({ text: 'Custom composition' })
      expect(f.judge).toHaveBeenCalledWith(scope, expect.objectContaining({ kind: 'wording' }), options)
      expect(first.items[0].decision_trace).toEqual(expect.arrayContaining([sourceTrace,
        expect.objectContaining({ stage: 'llm', outcome: 'kept', method: 'protected_fact_partition' })]))
      expect(JSON.stringify(first)).not.toContain('invented model rationale')
      expect(await f.service.compose(scope, candidates, [], [], options)).toEqual(first)
      const changed = await f.service.compose(scope, candidates, [], [], { prompts: { composition: null, faithful: 'Changed fidelity' } })
      expect(changed.composition).not.toEqual(first.composition)
      expect(generate).toHaveBeenCalledTimes(2)
    } finally { await f.db.destroy() }
  })
  it('splits a boundary-crossing group and keeps a valid group in a ready composition', async () => {
    const generate = vi.fn(async () => ({ final_text: JSON.stringify({ groups: [
      { facts: ['fact_0', 'fact_1'], template: '{{fact_0}} {{fact_1}}' },
      { facts: ['fact_2', 'fact_3'], template: '{{fact_2}} {{fact_3}}' },
    ] }) }))
    const f = storedComposer(generate)
    const facts = [fact('A'), fact('B', { type: 'holiday' }), fact('C'), fact('D')]
    try {
      const result = await f.service.compose(scope, collapseTests(facts), [])
      expect(result.composition).toMatchObject({ state: 'ready' })
      expect(result.items.map(item => item.fact_refs)).toEqual([['A'], ['B'], ['C', 'D']])
      expect(result.items.slice(0, 2).map(item => item.sentence)).toEqual(facts.slice(0, 2).map(item => item.sentence))
      expect(result.items[0].decision_trace).toEqual(expect.arrayContaining([expect.objectContaining({ method: 'split_boundary' })]))
      expect([...f.rows.values()][0].status).toBe('completed')
      expect(await f.service.compose(scope, collapseTests(facts), [])).toEqual(result)
    } finally { await f.db.destroy() }
  })
  it('stores one governed model+wording judgment per unchanged fingerprint and reuses it on the next build', async () => {
    const generate = vi.fn(async () => ({
      final_text: JSON.stringify({
        groups: [
          { facts: ['fact_0', 'fact_1'], template: 'Zusammengehörig: {{fact_0}} {{fact_1}}' },
        ],
      }),
    }))
    const f = storedComposer(generate),
      candidates = collapseTests([fact('A'), fact('B')])
    try {
      const calendar = [
        {
          ref: 'calendar_event:context',
          source_refs: ['calendar_event:context'],
          meaning: 'appointment',
          participants: ['person@example.org'],
        },
      ]
      const first = await f.service.compose(scope, candidates, [], calendar),
        second = await f.service.compose(scope, candidates, [], calendar)
      expect(first.items).toHaveLength(1)
      expect(second).toEqual(first)
      expect(generate).toHaveBeenCalledTimes(1)
      expect(f.judge).toHaveBeenCalledTimes(1)
      expect(generate).toHaveBeenCalledWith(
        expect.objectContaining({
          workload: 'lagebild.hint_semantics',
          fallback_model: null,
          runtime_context: expect.objectContaining({
            tenant_id: 'tenant',
            user_id: 'user',
            metadata: expect.objectContaining({ job_id: 'job-0' }),
          }),
        })
      )
      expect(first.composition).toMatchObject({ state: 'ready' })
      expect(first.source_refs).toContain('calendar_event:context')
      await expect(
        f.service.compose({ ...scope, userId: 'other' }, candidates, [])
      ).rejects.toThrow('USER_CONTEXT_REQUIRED')
    } finally {
      await f.db.destroy()
    }
  })
  it.each([
    { code:'HINT_GROUP_SCHEMA', value:{groups:'invalid'} },
    { code:'HINT_GROUP_PARTITION', value:{groups:[{facts:['fact_0','fact_0'],template:'{{fact_0}} {{fact_0}}'}]} },
    { code:'HINT_TEMPLATE_FACTS', value:{groups:[{facts:['fact_0','fact_1'],template:'{{fact_0}}'}]} },
    { code:'HINT_TEMPLATE_COMPUTED_FACTS', value:{groups:[{facts:['fact_0','fact_1'],template:'99 {{fact_0}} {{fact_1}}'}]} },
    { code:'COMPOSITION_RESPONSE_JSON_INVALID', raw:'private malformed response' },
    { code:'COMPOSITION_RESPONSE_SCHEMA_INVALID', value:null },
    { code:'COMPOSITION_RENDER_UNAVAILABLE', value:{groups:[null]} },
    { code:'COMPOSITION_GATEWAY_UNAVAILABLE', gatewayFailure:true },
    { code:'COMPOSITION_WORDING_UNAVAILABLE', wordingFailure:true },
    { code:'COMPOSITION_WORDING_UNAVAILABLE', wordingMissing:true },
    { code:'COMPOSITION_RESULT_STORE_UNAVAILABLE', storeFailure:true },
  ])('persists only the closed failure subtype $code without changing fallback or retry behavior',async testCase=>{
    const valid={groups:[{facts:['fact_0','fact_1'],template:'Hinweis: {{fact_0}} {{fact_1}}'}]}
    const generate=vi.fn(async()=>{
      if ('gatewayFailure' in testCase) throw new Error('HINT_GROUP_SCHEMA private provider detail person@example.org')
      return {final_text:'raw' in testCase ? testCase.raw : JSON.stringify('value' in testCase ? testCase.value : valid)}
    })
    const judge=vi.fn(async()=>{
      if ('wordingFailure' in testCase) throw new Error('private wording detail')
      if ('wordingMissing' in testCase) return null
      return {kind:'wording',faithful:true}
    })
    const f=storedComposer(generate,judge,'storeFailure' in testCase)
    const candidates=collapseTests([fact('A'),fact('B')])
    try {
      const first=await f.service.compose(scope,candidates,[])
      expect(first.composition).toEqual({state:'unavailable'})
      expect(first.items).toEqual(candidates.items)
      const stored=[...f.rows.values()][0]
      expect(stored.status).toBe('failed')
      expect(stored.error_code).toBe('COMPOSITION_UNAVAILABLE_OR_UNSUPPORTED')
      expect(stored.verdict).toEqual({failure_subtype:testCase.code})
      expect(JSON.stringify(stored.verdict)).not.toMatch(/private|person@|fact_0|calendar_event/)
      expect(await f.service.compose(scope,candidates,[])).toEqual(first)
      expect(generate).toHaveBeenCalledTimes(1)
    } finally {await f.db.destroy()}
  })
  it('keeps all source facts after rejected wording and does not retry that input on every build', async () => {
    const generate = vi.fn(async () => ({
      final_text: JSON.stringify({
        groups: [
          { facts: ['fact_0', 'fact_1'], template: 'Alles unbeantwortet: {{fact_0}} {{fact_1}}' },
        ],
      }),
    }))
    const f = storedComposer(
        generate,
        vi.fn(async () => ({ kind: 'wording', faithful: false }))
      ),
      candidates = collapseTests([fact('A'), fact('B')])
    try {
      const result = await f.service.compose(scope, candidates, [])
      expect(result.items).toEqual(candidates.items)
      expect(result.composition).toMatchObject({ state: 'unavailable' })
      expect([...f.rows.values()][0].verdict).toEqual({failure_subtype:'HINT_WORDING_UNSUPPORTED'})
      expect(result.items.map((item) => item.sentence).join(' ')).not.toContain('unbeantwortet')
      await f.service.compose(scope, candidates, [])
      expect(generate).toHaveBeenCalledTimes(1)
    } finally {
      await f.db.destroy()
    }
  })
})
