import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../../config/database'
const mocks = vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused'; return { read: vi.fn() } })
vi.mock('../read-adapters/BackgroundWorkReadAdapter', async importOriginal => ({ ...await importOriginal<typeof import('../read-adapters/BackgroundWorkReadAdapter')>(), readBackgroundActions: mocks.read }))
import { buildBackgroundBriefing } from './BackgroundBriefing'
const scope = { tenantId: '00000000-0000-4000-8000-000000000001', userId: '84485db2-0c69-411a-bb35-39eeb31349f1' }
function fixture(from_at: string) {
  const queries: CompiledQuery[] = [], driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => { queries.push(query); return { rows: [{ from_at }] } } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return {db,queries}
}
beforeEach(() => vi.clearAllMocks())
describe('9.8 stored background Briefing', () => {
  it('excludes planner reports before every counter and still follows their page to real work', async () => {
    const {db} = fixture('2026-11-06T23:00:00.000000Z')
    const report = {ref: 'agent_session_step:report', at: '2026-11-07T10:00:00Z', tool: 'planner_report',
      outcome: 'executed', object: null, source_detail_state: 'none'}
    mocks.read.mockResolvedValueOnce({records: [report, {...report, source_detail_state: 'withheld'}],
      source_refs: [], has_more: true, continuation: {token: 'next'}, limitations: []})
      .mockResolvedValueOnce({records: [{...report, tool: 'task_create'},
        {...report, tool: 'task_update', source_detail_state: 'withheld'}],
      source_refs: [], has_more: false, continuation: {token: null}, limitations: []})
    const payload = await buildBackgroundBriefing(db, scope, new Date('2026-11-08T12:00:00Z'), 'Europe/Vienna')
    expect(payload.background).toMatchObject({total_count: 2, returned_count: 2, remaining_count: 0, withheld_count: 1})
    expect(payload.items.every(item => item.tool !== 'planner_report')).toBe(true)
    expect(mocks.read.mock.calls[1][1]).toMatchObject({cursor: 'next'})
  })
  it('has no done-work population when the history contains only reports', async () => {
    const {db} = fixture('2026-11-06T23:00:00.000000Z')
    mocks.read.mockResolvedValue({records: [{ref: 'agent_session_step:report', tool: 'planner_report',
      outcome: 'executed', object: null, source_detail_state: 'none'}], source_refs: [], has_more: false,
      continuation: {token: null}, limitations: []})
    const payload = await buildBackgroundBriefing(db, scope, new Date('2026-11-08T12:00:00Z'), 'Europe/Vienna')
    expect(payload.background).toMatchObject({total_count: 0, returned_count: 0, remaining_count: 0, withheld_count: 0})
    expect(payload.items).toEqual([])
  })
  it('uses the complete confirmed action count and the full no-expiry inventory alongside at most eight presentation rows, without a model', async () => {
    const {db,queries}=fixture('2026-11-01T23:00:00.000000Z')
    const records=Array.from({length:11},(_,i)=>({ref:`agent_session_step:${i}`,at:'2026-11-02T07:43:00Z',tool:'task_create',tool_display_name:'Create task',
      outcome:i===0?'prepared':'executed',object:{ref:`task:${i}`,title:`Work ${i}`,href:`/tasks?task=${i}`},source_detail_state:'readable'}))
    const report = {...records[0], tool: 'planner_report', object: null, source_detail_state: 'withheld'}
    mocks.read.mockResolvedValue({records:[report,...records,report],source_refs:['chat_thread:private-b'],total_count:13,has_more:false,continuation:{supported:true,token:null},limitations:['Older actions remain available.']})
    const payload=await buildBackgroundBriefing(db,scope,new Date('2026-11-03T10:00:00Z'),'Europe/Vienna')
    expect(mocks.read).toHaveBeenCalledTimes(1)
    expect(mocks.read).toHaveBeenCalledWith(db,{...scope,count:100,completedWork:true,dateRange:{to:'2026-11-03T10:00:00.000Z'}})
    expect(payload.items).toHaveLength(8)
    expect(payload.source_refs).toContain('chat_thread:private-b')
    expect(payload.background).toMatchObject({total_count:11,withheld_count:0,returned_count:8,remaining_count:3,continuation_token:null,href:'/settings/sara/proactive',reader:{domain:'my_background_work',read_mode:'actions'}})
    expect(payload.items[0]).toMatchObject({title:'Aufgabe angelegt: Work 0',href:'/tasks?task=0',background_outcome:'prepared',origin:'background'})
    expect(queries).toHaveLength(0)
    expect(payload.inventory!.items).toHaveLength(11)
    expect(payload.inventory!.complete).toBe(true)
    expect(payload.background!.from_at).toBeNull()
  })
  it('retains an explicit empty result so the stored-section consumer can omit only genuinely empty background work', async () => {
    const {db}=fixture('2026-10-24T22:00:00.000000Z')
    mocks.read.mockResolvedValue({records:[],total_count:0,has_more:false,continuation:{supported:true,token:null},limitations:[]})
    const payload=await buildBackgroundBriefing(db,scope,new Date('2026-10-26T10:00:00Z'),'Europe/Vienna')
    expect(payload.background).toMatchObject({total_count:0,withheld_count:0,remaining_count:0})
    expect(payload.items).toEqual([])
  })
  it('keeps test actions and unreadable-source receipts explicit without restoring private source details', async () => {
    const {db}=fixture('2026-11-01T23:00:00.000000Z')
    mocks.read.mockResolvedValue({records:[{ref:'agent_session_step:1',at:'2026-11-02T07:43:00Z',tool:'task_create',tool_display_name:'Create task',outcome:'executed',object:{ref:'task:1',title:'TEST 9.8 task',href:'/tasks?task=1'},source_detail_state:'readable'},
      {ref:'agent_session_step:2',at:'2026-11-02T08:43:00Z',tool:'task_update',tool_display_name:'Update task',outcome:'executed',object:null,source_detail_state:'withheld'}],total_count:2,has_more:false,continuation:{supported:true,token:null},limitations:['Source details withheld.']})
    const payload=await buildBackgroundBriefing(db,scope,new Date('2026-11-03T10:00:00Z'),'Europe/Vienna')
    expect(payload.test_items).toHaveLength(1)
    expect(payload.collapsed_test_count).toBe(1)
    expect(payload.items[0]).toMatchObject({source_detail_state:'withheld',title:'Aufgabe aktualisiert · Details nicht verfügbar',href:'/settings/sara/proactive',background_outcome:'executed',source_refs:[]})
    expect(payload.background?.total_count).toBe(2)
  })
  it('counts every page of real effects while excluding heartbeat replies, rejected work and no-ops', async () => {
    const {db}=fixture('2026-11-06T23:00:00.000000Z')
    const row={ref:'agent_session_step:1',at:'2026-11-07T10:00:00Z',tool:'task_create',outcome:'executed',
      object:{ref:'task:1',title:'TEST 9.8 Aufgabe',href:'/tasks?task=1'},source_detail_state:'readable'}
    mocks.read.mockResolvedValueOnce({records:[{...row,tool:'chat_message_create'}, {...row,tool:'memory_commit'},
      {...row,outcome:'rejected'},{...row,outcome:'unknown'},{...row,outcome:'executed_no_effect'},row],
      source_refs:[],has_more:true,continuation:{token:'next'},limitations:[]})
      .mockResolvedValueOnce({records:[{...row,ref:'agent_session_step:2',tool:'user_info_send',object:{ref:'notification:2',title:'TEST 9.8 Info',href:'/tasks?task=1'}}],
        source_refs:[],has_more:false,continuation:{token:null},limitations:[]})
    const result=await buildBackgroundBriefing(db,scope,new Date('2026-11-08T15:00:00Z'),'Europe/Vienna')
    expect(result.background).toMatchObject({total_count:2,returned_count:2,remaining_count:0})
    expect(result.test_items.map(item=>item.title)).toEqual(['Aufgabe angelegt: TEST 9.8 Aufgabe','Info gesendet: TEST 9.8 Info'])
    expect(mocks.read.mock.calls[1][1]).toMatchObject({completedWork:true,cursor:'next'})
  })

  it('counts withheld confirmed effects across every page, including beyond the eight returned rows',async()=>{
    const {db}=fixture('2026-11-06T23:00:00.000000Z')
    const row={ref:'agent_session_step:1',at:'2026-11-07T10:00:00Z',tool:'task_create',outcome:'executed',
      object:{ref:'task:1',title:'Visible task',href:'/tasks?task=1'},source_detail_state:'readable'}
    const withheld={...row,object:null,source_detail_state:'withheld'}
    mocks.read.mockResolvedValueOnce({records:[...Array.from({length:8},(_,i)=>({...row,ref:`agent_session_step:${i}`})),withheld],
      source_refs:[],has_more:true,continuation:{token:'next'},limitations:[]})
      .mockResolvedValueOnce({records:[withheld,{...withheld,outcome:'prepared'},
        {...withheld,outcome:'rejected'},{...withheld,outcome:'unknown'},{...withheld,outcome:'executed_no_effect'},
        {...withheld,tool:'chat_message_create'},{...withheld,tool:'memory_commit'},
        {...row,object:null,source_detail_state:'none'}],source_refs:[],has_more:false,continuation:{token:null},limitations:[]})
    const result=await buildBackgroundBriefing(db,scope,new Date('2026-11-08T15:00:00Z'),'Europe/Vienna')
    expect(result.background).toMatchObject({total_count:12,withheld_count:3,returned_count:8,remaining_count:4})
    expect(result.items).toHaveLength(8)
    expect(result.items.every(item=>item.source_detail_state==='readable')).toBe(true)
    expect(mocks.read.mock.calls[1][1]).toMatchObject({cursor:'next'})
  })

})
