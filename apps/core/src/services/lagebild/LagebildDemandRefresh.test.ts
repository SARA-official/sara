import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { Database } from '../../config/database'
const state = vi.hoisted(() => ({
  actor: {tenantId:'tenant',userId:'owner'} as Record<string, any>, enqueue: vi.fn(), prepared: true, jobState: 'unknown',
  rows: [] as Array<Record<string, unknown>>,
}))
vi.mock('../DatabaseTenantContext', () => ({getDatabaseTenantContext: () => state.actor}))
vi.mock('../../queues', () => ({getHeartbeatDispatchQueue: () => ({add:state.enqueue,getJobState:async () => state.jobState})}))
vi.mock('./TodayPreparation', () => ({isTodayPrepared: async () => state.prepared}))
import { requestLagebildReadRefresh } from './LagebildDemandRefresh'
function fixture() {
  const queries: Array<{sql:string;parameters:readonly unknown[]}> = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: typeof queries[number]) => {
      queries.push(query)
      return { rows: /^\s*select/i.test(query.sql) ? state.rows : [] }
    },
    streamQuery: async function* () {},
  }) as never
  const db = new Kysely<Database>({dialect:{
    createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
    createIntrospector:db=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler(),
  }})
  return {db,queries}
}
const calendar = {section:'calendar',missing:false,as_of:new Date('2026-12-24T08:12:00Z'),building:false,just_started:false}
beforeEach(() => {
  state.enqueue.mockReset().mockImplementation(async (_name, _data, options) => ({id:options.jobId}))
  state.rows=[calendar];state.jobState='unknown'
})
describe('identity-independent demand refresh', () => {
  it('queues actor-scoped due work without consulting identity markers or reading source payloads', async () => {
    const f=fixture()
    try {
      await requestLagebildReadRefresh(f.db,state.actor as never)
      expect(f.queries).toHaveLength(1)
      expect(f.queries[0].sql).not.toContain('user_profiles')
      expect(f.queries[0].sql).not.toContain('is_test')
      expect(f.queries[0].parameters).toContain('tenant')
      expect(f.queries[0].parameters).toContain('owner')
      expect(f.queries[0].parameters.find(Array.isArray)).not.toContain('start_learnings')
      expect(state.enqueue).toHaveBeenCalledWith('lagebild.build',expect.objectContaining({
        lagebild:{tenantId:'tenant',userId:'owner',section:'calendar',onDemand:true},
      }),expect.objectContaining({deduplication:{id:'lagebild-lazy-tenant-owner-calendar'}}))
    } finally {await f.db.destroy()}
  })
  it('builds the whole page once per visit for somebody it is not prepared for, never for SARA reading for him', async () => {
    const f=fixture()
    state.prepared=false
    try {
      await requestLagebildReadRefresh(f.db,state.actor as never)
      expect(state.enqueue).toHaveBeenCalledTimes(1)
      expect(state.enqueue.mock.calls[0]![1].lagebild).toEqual({tenantId:'tenant',userId:'owner',section:'today',onDemand:true,before:['calendar']})
      expect(state.enqueue.mock.calls[0]![2].deduplication).toEqual({id:'lagebild-opening-tenant-owner',ttl:30*60_000,extend:true})
      state.actor.canonicalAgentOperation={sessionId:'s'}
      await requestLagebildReadRefresh(f.db,state.actor as never)
      expect(state.enqueue).toHaveBeenCalledTimes(1)
    } finally {state.prepared=true;delete state.actor.canonicalAgentOperation;await f.db.destroy()}
  })
  it('says since when the shown stand is, as long as a rebuild is asked for or running', async () => {
    const f=fixture(), read=async () => (await requestLagebildReadRefresh(f.db,state.actor as never)).refreshing
    try {
      const tasks={...calendar,section:'tasks',as_of:new Date('2026-12-23T17:00:00Z')}
      state.rows=[calendar,{...tasks,building:true}]
      expect(await read()).toEqual({as_of:'2026-12-23T17:00:00.000Z'})
      expect(state.enqueue).toHaveBeenCalledTimes(1)
      state.rows=[{...tasks,just_started:true}]
      expect(await read()).toEqual({as_of:'2026-12-23T17:00:00.000Z'})
      expect(state.enqueue).toHaveBeenCalledTimes(1)
      state.rows=[]
      expect(await read()).toBeNull()
      // Not prepared for him: only the one build of this visit counts, later reads of it promise nothing.
      state.prepared=false;state.rows=[tasks]
      expect(await read()).toEqual({as_of:'2026-12-23T17:00:00.000Z'})
      state.enqueue.mockResolvedValue({id:'job of this visit'})
      for(const [jobState,running] of [['prioritized',true],['active',true],['completed',false],['unknown',false]] as const){
        state.jobState=jobState
        expect(await read()!==null,jobState).toBe(running)
      }
    } finally {state.prepared=true;await f.db.destroy()}
  })
  it('rejects another user before any selection or enqueue', async () => {
    const f=fixture()
    try {
      await expect(requestLagebildReadRefresh(f.db,{...state.actor,userId:'other'} as never))
        .rejects.toThrow('LAGEBILD_USER_CONTEXT_REQUIRED')
      expect(f.queries).toHaveLength(0)
      expect(state.enqueue).not.toHaveBeenCalled()
    } finally {await f.db.destroy()}
  })
})
