import { describe, it, expect, vi } from 'vitest'
import { Kysely, PostgresDialect } from 'kysely'
import { runtimeProfileResolver } from '../../ai-runtime/profiles'
vi.mock('../../ai-runtime/profiles', () => ({
  runtimeProfileResolver: {
    resolveOptional: vi.fn(async () => ({
      profile: { provider: 'typesafe', model: 'jev-latest', runtime_flags: {} },
      profile_id: 'profile',
      capability: { protocol: 'typesafe_systemone' },
    })),
  },
}))
vi.mock('../../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../../ai-runtime/gateway/AIModelGateway', () => ({ AIModelGateway: vi.fn() }))
vi.mock('../DatabaseTenantContext', () => ({
  getDatabaseTenantContext: () => ({ tenantId: 'tenant', userId: 'user' }),
}))
import {
  HintJudgmentService,
  judgmentHash,
  parseJudgment,
  structuralMeaning,
} from './HintJudgmentService'
const scope = { tenantId: 'tenant', userId: 'user' }
function fixture(generate: any) {
  const rows = new Map<string, { id: string; status: string; verdict: any }>()
  const queries: Array<{ text: string; params: any[] }> = []
  const pool = {
    on() {},
    async end() {},
    async connect() {
      return {
        release() {},
        async query(text: string, params: any[]) {
          queries.push({ text, params })
          if (text.startsWith('INSERT')) {
            const key = JSON.stringify(params.slice(0, 3))
            if (rows.has(key)) return { rows: [] }
            const row = { id: `id-${rows.size}`, status: 'active', verdict: null }
            rows.set(key, row)
            return { rows: [{ id: row.id, claimed_at: '2026-11-11 13:00:00+00' }] }
          }
          if (text.startsWith('SELECT'))
            return {
              rows: [...rows.values()]
                .filter((r) => r.status === 'completed')
                .map((r) => ({ verdict: r.verdict })),
            }
          if (text.includes('SET verdict=')) {
            const row = [...rows.values()].find((r) => r.id === params[1])!
            row.status = 'completed'
            row.verdict = JSON.parse(params[0])
            return { rows: [{ id: row.id }] }
          }
          if (text.includes("error_code='JUDGMENT_UNAVAILABLE'")) {
            const row = [...rows.values()].find((r) => r.id === params[1])!
            row.status = 'failed'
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
    queries,
    service: new HintJudgmentService(db, { evaluateNativeIntent: generate } as any),
  }
}
describe('persistent governed Today meaning', () => {
  it.each([
    ['PROVIDER_CAPACITY_TIMEOUT', 'JUDGMENT_CAPACITY_UNAVAILABLE'],
    ['PROVIDER_MODEL_BINDING_MISMATCH', 'JUDGMENT_BINDING_MISMATCH'],
    ['AI_WORKLOAD_RUNTIME_KEY_MISMATCH', 'JUDGMENT_BINDING_MISMATCH'],
    ['TYPESAFE_ENDPOINT_INVALID', 'JUDGMENT_ENDPOINT_INVALID'],
    ['TYPESAFE_INVALID_REQUEST', 'JUDGMENT_REQUEST_INVALID'],
    ['TYPESAFE_QUESTIONS_REQUIRED', 'JUDGMENT_REQUEST_INVALID'],
    ['AI_NATIVE_JUDGMENT_ONLY', 'JUDGMENT_GATEWAY_UNSUPPORTED'],
    ['TYPESAFE_INVALID_RESPONSE', 'JUDGMENT_RESPONSE_SCHEMA_INVALID'],
    ['unrecognized-provider-code-with-private-content', 'JUDGMENT_GATEWAY_UNAVAILABLE'],
  ])('persists a closed failure subtype for %s without leaking the exception', async (code, subtype) => {
    const generate = vi.fn(async () => { throw Object.assign(new Error('private mail body and credentials'), {
      code, providerResponse: 'private payload', source_id: 'private-source-id',
    }) })
    const f = fixture(generate)
    try {
      expect(await f.service.judge(scope, { kind: 'calendar', title: 'private title' })).toBeNull()
      const failure = [...f.rows.values()][0]
      expect(failure).toMatchObject({ status: 'failed', verdict: { failure_subtype: subtype } })
      expect(failure.verdict).toEqual({ failure_subtype: subtype })
      const write = f.queries.find(q => q.text.includes("error_code='JUDGMENT_UNAVAILABLE'"))!
      expect(write.params[0]).toBe(JSON.stringify({ failure_subtype: subtype }))
      expect(write.text).toContain('updated_at=')
      expect(write.text).toContain('AND input_hash=')
      expect(await f.service.judge(scope, { kind: 'calendar', title: 'private title' })).toBeNull()
      expect(generate).toHaveBeenCalledTimes(1)
    } finally { await f.db.destroy() }
  })
  it.each([
    ['disabled', 'JUDGMENT_GATEWAY_DISABLED'],
    ['unsupported', 'JUDGMENT_GATEWAY_UNSUPPORTED'],
  ])('records the explicit unavailable gateway result %s', async (reason, subtype) => {
    const f = fixture(vi.fn(async () => ({ status: 'unavailable', reason })))
    try {
      expect(await f.service.judge(scope, { kind: 'calendar', title: 'private title' })).toBeNull()
      expect([...f.rows.values()][0].verdict).toEqual({ failure_subtype: subtype })
    } finally { await f.db.destroy() }
  })
  it.each([
    ['transport', 'JUDGMENT_PROVIDER_UNAVAILABLE'],
    ['response', 'JUDGMENT_RESPONSE_SCHEMA_INVALID'],
  ])('distinguishes %s failure from gateway preflight without source text', async (stage, subtype) => {
    const f = fixture(vi.fn(async (input: any) => {
      input.on_transport_started()
      if (stage === 'transport') throw new Error('private provider response')
      return { status: 'completed', answers: {} }
    }))
    try {
      expect(await f.service.judge(scope, { kind: 'calendar', title: 'private title' })).toBeNull()
      expect([...f.rows.values()][0].verdict).toEqual({ failure_subtype: subtype })
    } finally { await f.db.destroy() }
  })
  it('uses per-build native prompts on a profile copy, hashes changes and persists actual scores only', async () => {
    const generate = vi.fn(async (_input: any) => ({ status: 'completed',
      answers: { appointment_context: { type: 'noul', noul: 0.87 } } }))
    const f = fixture(generate)
    const input = { kind: 'calendar_context' as const, title: 'Private source title', context: {} }
    try {
      const first = await f.service.judge(scope, input, { prompts: { appointment_context: 'Custom question' } })
      const cached = await f.service.judge(scope, input, { prompts: { appointment_context: 'Custom question' } })
      expect(cached).toEqual(first)
      expect(generate).toHaveBeenCalledTimes(1)
      expect(first?.evidence).toMatchObject({ stage: 'jev', method: 'typesafe_systemone', outcome: 'kept',
        scores: { appointment_context: 0.87 }, input_hash: first?.fingerprint })
      expect(JSON.stringify(first)).not.toContain(input.title)
      expect(generate.mock.calls[0][0]).toMatchObject({ questions: { appointment_context: { instructions: 'Custom question' } },
        resolved_profile: { profile_id: 'profile', profile: { provider: 'typesafe', model: 'jev-latest',
          runtime_flags: { judgment_instructions: { appointment_context: 'Custom question' } } } } })
      const resolved = await runtimeProfileResolver.resolveOptional({} as any)
      expect(resolved.profile?.runtime_flags).toEqual({})
      const inherited = await f.service.judge(scope, input, { prompts: { appointment_context: null } })
      expect(inherited?.fingerprint).not.toBe(first?.fingerprint)
      expect(generate).toHaveBeenCalledTimes(2)
    } finally { await f.db.destroy() }
  })
  it('asks a dedicated full-context question for an unresolved timed appointment and parses its positive verdict', async () => {
    const generate = vi.fn(async (_input: { questions: Record<string, unknown> }) => ({
      status: 'completed',
      answers: { appointment_context: { type: 'noul', noul: 0.99 } },
    }))
    const f = fixture(generate)
    try {
      expect(
        await f.service.judge(scope, {
          kind: 'calendar_context',
          title: 'Notar',
          context: { scheduled: true, duration_minutes: 60, status: 'confirmed' },
        })
      ).toMatchObject({ kind: 'calendar', meaning: 'appointment' })
      expect(Object.keys(generate.mock.calls[0][0].questions)).toEqual(['appointment_context'])
    } finally {
      await f.db.destroy()
    }
  })
  it('uses the dedicated native same-event question and parser for copied calendar rows', async () => {
    const generate = vi.fn(async (_input: { questions: Record<string, unknown> }) => ({
      status: 'completed',
      answers: { same_event: { type: 'noul', noul: 0.99 } },
    }))
    const f = fixture(generate)
    try {
      expect(
        await f.service.judge(scope, { kind: 'same_event', a: { ref: 'a' }, b: { ref: 'b' } })
      ).toMatchObject({ kind: 'same_event', same: true })
      expect(Object.keys(generate.mock.calls[0][0].questions)).toEqual(['same_event'])
    } finally {
      await f.db.destroy()
    }
  })
  it('uses provider facts, never a semantic title word list', () => {
    expect(
      structuralMeaning({
        provider: 'google',
        provider_calendar_id: ['it#holiday', 'group.v.calendar.google.com'].join('@'),
      })
    ).toBe('holiday')
    expect(structuralMeaning({ event_type: 'birthday' })).toBe('information')
    expect(
      structuralMeaning({ is_all_day: true, title: 'Week 44 of 2026', blocks_time: true })
    ).toBeNull()
    expect(
      structuralMeaning({ is_all_day: true, title: 'Settimana 44', blocks_time: true })
    ).toBeNull()
    expect(structuralMeaning({ show_as: 'transparent' })).toBe('information')
    expect(structuralMeaning({ title: 'Birthday customer project meeting' })).toBeNull()
  })
  it('reuses one stored verdict for repeated title reads; authorizes scope before SQL', async () => {
    const generate = vi.fn(async () => ({
      status: 'completed',
      answers: {
        appointment: { type: 'noul', noul: 0.01 },
        marker: { type: 'noul', noul: 0.99 },
        holiday: { type: 'noul', noul: 0.01 },
      },
    }))
    const f = fixture(generate)
    try {
      const input = { kind: 'calendar' as const, title: 'Settimana 44' }
      expect(await f.service.judge(scope, input)).toMatchObject({
        kind: 'calendar',
        meaning: 'information',
      })
      expect(await f.service.judge(scope, input)).toMatchObject({
        kind: 'calendar',
        meaning: 'information',
      })
      expect(generate).toHaveBeenCalledTimes(1)
      expect(generate).toHaveBeenCalledWith(
        expect.objectContaining({
          workload: 'lagebild.hint_judgment',
          runtime_context: expect.objectContaining({
            tenant_id: 'tenant',
            user_id: 'user',
            metadata: expect.objectContaining({ job_id: 'id-0' }),
          }),
        })
      )
      const before = f.queries.length
      await expect(f.service.judge({ ...scope, userId: 'other' }, input)).rejects.toThrow(
        'USER_CONTEXT_REQUIRED'
      )
      expect(f.queries).toHaveLength(before)
    } finally {
      await f.db.destroy()
    }
  })
  it('does not repeat a failed or concurrently claimed model judgment each build', async () => {
    let release: () => void = () => {}
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    const generate = vi.fn(async () => {
      await wait
      throw new Error('provider unavailable')
    })
    const f = fixture(generate),
      input = { kind: 'calendar' as const, title: 'Week 44' }
    try {
      const first = f.service.judge(scope, input)
      await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1))
      expect(await f.service.judge(scope, input)).toBeNull()
      release()
      expect(await first).toBeNull()
      expect(await f.service.judge(scope, input)).toBeNull()
      expect(generate).toHaveBeenCalledTimes(1)
    } finally {
      release()
      await f.db.destroy()
    }
  })
  it('binds cache to exact input/version and rejects malformed or invented categories', () => {
    expect(judgmentHash({ kind: 'calendar', title: 'a' }, { model: 'jev-latest' })).not.toBe(
      judgmentHash({ kind: 'calendar', title: 'a' }, { model: 'jev-1.14.0' })
    )
    expect(judgmentHash({ kind: 'calendar', title: 'a' })).not.toBe(
      judgmentHash({ kind: 'calendar', title: 'b' })
    )
    expect(() => parseJudgment({ kind: 'calendar', title: 'a' }, {})).toThrow('SCHEMA')
    const input = {
      kind: 'mail' as const,
      event: { title: 'Jour Fix', start: '2026-10-26', participants: ['a@example.org'] },
      mail: { subject: 'Other project', from: 'a@example.org', thread_ref: null },
    }
    expect(parseJudgment(input, { related: { type: 'noul', noul: 0.5 } })).toEqual({
      kind: 'mail',
      related: null,
    })
    expect(() =>
      parseJudgment(input, { related: { type: 'choice', choice: 'yes', confidence: 0.9 } })
    ).toThrow('SCHEMA')
  })
})

it('persists the actual native replacement model and its explicit replacement label',async()=>{
  const replacement={primary_model:'jev-1.13.0',selected_model:'jev-1.14.0',reason:'PROVIDER_HTTP_ERROR',http_status:503}
  const f=fixture(vi.fn(async()=>({status:'completed',model:'jev-1.14.0',replacement,answers:{related:{type:'noul',noul:0.9}}})))
  try {
    const result=await f.service.judge(scope,{kind:'mail',event:{title:'TEST event',start:'2026-11-11T16:00:00Z',participants:[]},mail:{subject:'TEST replacement',from:'test@example.test',thread_ref:null}})
    expect(result?.evidence).toMatchObject({stage:'jev',method:'typesafe_systemone_replacement',model:'jev-1.14.0',replacement})
    expect([...f.rows.values()][0].verdict.evidence).toMatchObject({model:'jev-1.14.0',replacement})
  } finally {await f.db.destroy()}
})
