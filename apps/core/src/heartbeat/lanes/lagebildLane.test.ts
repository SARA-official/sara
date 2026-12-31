import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
const m = vi.hoisted(() => ({
  init: vi.fn(),
  build: vi.fn(),
  prepDue: vi.fn(),
  editorialDue: vi.fn(),
  off: new Set<string>(), requested: false,
  gate: { tenantAllowlist: new Set(['allowed']), allowAllTenants: false, defaultDenied: false },
}))
vi.mock('../../services/lagebild/LagebildService', () => ({
  LagebildService: class {
    rolloutAllUsers = m.init
    build = m.build
  },
}))
vi.mock('../../services/lagebild/TodayPreparation', () => ({
  openTodayPreparationRound: async () => ({ keep: async (scopes: Array<{ userId: string }>) => scopes.filter(scope => !m.off.has(scope.userId)) }),
  isTodayPrepared: async (_db: unknown, scope: { userId: string }) => !m.off.has(scope.userId),
}))
vi.mock('../../services/lagebild/BriefingPrepService', () => ({
  BriefingPrepService: class { due = m.prepDue },
}))
vi.mock('../../services/today/SystemCService', () => ({
  SystemCService: class { dueOwners = m.editorialDue },
}))
vi.mock('../../config/runtimeEnvironment', async original => ({ ...await original<object>(), getCapturedRuntimeEnvironment: () => 'dev' }))
vi.mock('../rollout', () => ({
  readHeartbeatTenantRolloutGate: () => m.gate,
  resolveHeartbeatTenantGateForRuntime: (_: unknown, gate: unknown) => gate,
}))
import { dispatchLagebild, buildLagebild } from './lagebildLane'
import {BRIEFING_HINT_VIEW_VERSION} from '../../services/lagebild/types'
function dbWith(events: string[]) {
  const driver = {
    init: async () => {},
    destroy: async () => {},
    beginTransaction: async () => {},
    commitTransaction: async () => {},
    rollbackTransaction: async () => {},
    releaseConnection: async () => {},
    acquireConnection: async () => ({
      executeQuery: async (query: any) => {
        if (query.sql.includes('JOIN unnest(')) return { rows: [{ tenant_id: 'allowed', user_id: 'member', sections: ['calendar', 'completed'] }] }
        if (/>= 60 \*/.test(query.sql)) throw new Error('Age alone must not plan a build')
        if (!query.sql.includes("section.payload->'saved_hints'->>'version' IS DISTINCT FROM $") ||
          !query.parameters.includes(String(BRIEFING_HINT_VIEW_VERSION)) || BRIEFING_HINT_VIEW_VERSION<=1)
          throw new Error('Missing product refresh for the current saved hint view version')
        if (!query.sql.includes("section.payload->>'meaning_context_version' IS DISTINCT FROM '1'"))
          throw new Error('Missing context-review product upgrade')
        if (!query.sql.includes("section.section <> 'start_learnings'"))
          throw new Error('Legacy learnings must only build on demand')
        events.push('due-query')
        return {
          rows: [{ id: 'row', tenant_id: 'allowed', user_id: 'member', section: 'start_continue', requested: m.requested }],
        }
      },
      streamQuery: async function* () {
        throw Error('unused')
      },
    }),
  }
  return new Kysely<any>({
    dialect: {
      createDriver: () => driver,
      createAdapter: () => new PostgresAdapter(),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (d) => new PostgresIntrospector(d),
    },
  })
}
beforeEach(() => {
  m.off.clear(); m.requested = false
  m.init.mockReset()
  m.build.mockReset().mockResolvedValue({ built: true })
  m.prepDue.mockReset().mockResolvedValue([])
  m.editorialDue.mockReset().mockResolvedValue([])
  m.gate = { tenantAllowlist: new Set(['allowed']), allowAllTenants: false, defaultDenied: false }
})
describe('lagebild.refresh product caller', () => {
  it('initializes before discovering due rows, then uses the existing durable build queue', async () => {
    const events: string[] = [],
      db = dbWith(events),
      queue = { add: vi.fn(async () => events.push('enqueue')) }
    m.init.mockImplementation(async () => {
      events.push('init')
    })
    expect(await dispatchLagebild(db, queue as never, {} as never)).toBe(1)
    expect(m.init).toHaveBeenCalledWith(m.gate, expect.objectContaining({ keep: expect.any(Function) }))
    expect(events).toEqual(['init', 'due-query', 'enqueue'])
    expect(queue.add).toHaveBeenCalledWith(
      'lagebild.build',
      expect.objectContaining({
        task: 'lagebild.build',
        lagebild: { tenantId: 'allowed', userId: 'member', section: 'start_continue' },
      }),
      expect.anything()
    )
    await db.destroy()
  })
  it('does no initialization, discovery or queue write when the rollout gate denies', async () => {
    const events: string[] = [],
      db = dbWith(events),
      queue = { add: vi.fn() }
    m.gate.defaultDenied = true
    expect(await dispatchLagebild(db, queue as never, {} as never)).toBe(0)
    expect(m.init).not.toHaveBeenCalled()
    expect(events).toEqual([])
    expect(queue.add).not.toHaveBeenCalled()
    await db.destroy()
  })
  it('does not dispatch from an empty database when initialization fails', async () => {
    const events: string[] = [],
      db = dbWith(events),
      queue = { add: vi.fn() }
    m.init.mockRejectedValue(new Error('init failed'))
    await expect(dispatchLagebild(db, queue as never, {} as never)).rejects.toThrow('init failed')
    expect(events).toEqual([])
    expect(queue.add).not.toHaveBeenCalled()
    await db.destroy()
  })
  it('plans nothing for somebody Heute is not prepared for, and still builds on demand', async () => {
    const events: string[] = [], db = dbWith(events), queue = {add: vi.fn()}
    m.off.add('member')
    m.prepDue.mockResolvedValue([{tenantId:'allowed',userId:'member',eventId:'event',startAt:new Date().toISOString()}])
    m.editorialDue.mockImplementation(async (_tenants, _all, keep) => keep([{tenantId:'allowed',userId:'member'}]))
    try {
      expect(await dispatchLagebild(db, queue as never, {} as never)).toBe(0)
      expect(queue.add).not.toHaveBeenCalled()
      expect(await buildLagebild(db, {lagebild:{tenantId:'allowed',userId:'member',section:'calendar'}} as never))
        .toEqual({built:false})
      expect(m.build).not.toHaveBeenCalled()
      expect(await buildLagebild(db, {lagebild:{tenantId:'allowed',userId:'member',section:'calendar',onDemand:true}} as never))
        .toEqual({built:true})
      expect(m.build).toHaveBeenCalledTimes(1)
    } finally { await db.destroy() }
  })
  it('serves his own request and one opening of the page: sources first, then the page', async () => {
    const db = dbWith([]), queue = {add: vi.fn()}, member = {tenantId:'allowed',userId:'member'}
    m.off.add('member'); m.requested = true
    try {
      expect(await dispatchLagebild(db, queue as never, {} as never)).toBe(1)
      expect(queue.add.mock.calls[0]![1].lagebild).toEqual({...member,section:'start_continue',requested:true})
      m.build.mockRejectedValueOnce(new Error('one source failed'))
      const opening = {...member,section:'calendar',onDemand:true,before:['tasks','completed']}
      expect(await buildLagebild(db, {lagebild:opening} as never)).toEqual({built:true})
      expect(m.build.mock.calls.map(call => call[1])).toEqual(['tasks','completed','calendar'])
    } finally { await db.destroy() }
  })
  it('builds what is past its age before an edition is written, in the same job', async () => {
    const db = dbWith([]), queue = {add: vi.fn()}, member = {tenantId:'allowed',userId:'member'}
    m.editorialDue.mockResolvedValue([member])
    try {
      await dispatchLagebild(db, queue as never, {} as never)
      const job = queue.add.mock.calls.map(call => call[1].lagebild).find(scope => scope.section === 'today')
      expect(job).toEqual({...member,section:'today',before:['calendar','completed']})
      await buildLagebild(db, {lagebild:job} as never)
      expect(m.build.mock.calls.map(call => call[1])).toEqual(['calendar','completed','today'])
    } finally { await db.destroy() }
  })
  it('allows an authorized demand learning job through the existing builder', async () => {
    const events: string[] = [], db = dbWith(events)
    const scope = { tenantId: 'allowed', userId: 'member', section: 'start_learnings', onDemand: true }
    try {
      expect(await buildLagebild(db, { lagebild: scope } as never)).toEqual({ built: true })
      expect(m.build).toHaveBeenCalledWith(scope, 'start_learnings')
      await expect(buildLagebild(db, { lagebild: { ...scope, tenantId: 'denied' } } as never))
        .rejects.toThrow('LAGEBILD_TENANT_ROLLOUT_DENIED')
      expect(m.build).toHaveBeenCalledTimes(1)
    } finally { await db.destroy() }
  })
  it('drains an old periodic learning job without entering its builder', async () => {
    const events: string[] = [], db = dbWith(events)
    try {
      expect(await buildLagebild(db, { lagebild: {
        tenantId: 'allowed', userId: 'member', section: 'start_learnings',
      } } as never)).toEqual({ built: false })
      expect(events).toEqual([])
      await expect(buildLagebild(db, { lagebild: {
        tenantId: 'denied', userId: 'member', section: 'start_learnings',
      } } as never)).rejects.toThrow('LAGEBILD_TENANT_ROLLOUT_DENIED')
    } finally { await db.destroy() }
  })

})
