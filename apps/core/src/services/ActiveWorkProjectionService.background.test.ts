import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../config/database'
vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
const mocks=vi.hoisted(()=>({read:vi.fn()}))
vi.mock('./read-adapters/BackgroundWorkReadAdapter', async importOriginal => ({ ...await importOriginal<typeof import('./read-adapters/BackgroundWorkReadAdapter')>(), readBackgroundActions: mocks.read }))
import { ActiveWorkProjectionService, compareCompletedWorkItems, decodeCompletedWorkCursor, projectBackgroundCompletedAction, type CompletedWorkItem } from './ActiveWorkProjectionService'
const at='2026-11-03T07:43:00.123456Z'
const action=(id:string,outcome='executed')=>({ref:`agent_session_step:${id}`,at,tool:'task_create',tool_display_name:'Create task',object:{ref:'task:task-id',title:'TEST 9.8 task',href:'/tasks?task=task-id'},source_detail_state:'readable' as const,outcome:outcome as 'executed',trigger:'heartbeat',initiative:'self',action_log_id:null})
const direct=(id:string):CompletedWorkItem=>({id,source:'task',title:id,result:null,company_label:null,kind:'task',who_label:'Test user',closed_at:at,href:'/tasks',notification_ids:[],held:false,partial:false})
const options={tenantId:'00000000-0000-4000-8000-000000000001',userId:'84485db2-0c69-411a-bb35-39eeb31349f1',tenantRole:'user',isPlatformAdmin:false,limit:1,cursor:null}
function service(rows:CompletedWorkItem[], tokens = true) {
  const queries:CompiledQuery[]=[],driver=new DummyDriver()
  driver.acquireConnection=async()=>({executeQuery:async(query:CompiledQuery)=>{queries.push(query);return {rows:rows.map(row=>({...row,...(tokens ? {closed_at_token:row.closed_at} : {})}))}}}) as never
  const db=new Kysely<Database>({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,createIntrospector:db=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler()}})
  return {service:new ActiveWorkProjectionService(()=>db),queries}
}
const page=(records:ReturnType<typeof action>[],more=false,token:string|null=null)=>({records,total_count:records.length,has_more:more,continuation:{supported:true,token},limitations:[]})
beforeEach(()=>vi.clearAllMocks())
describe('9.8 completed background actions',()=>{
  it.each(['task', 'artifact_revision', 'background_action'])('keeps all equal-timestamp B source/id ties at a %s lookahead', async source => {
    const stamp = '2026-11-03T07:43:00.123456Z'
    const rows = Array.from({length: 19}, (_, i) => ({...direct(`new-${i}`), closed_at: '2026-11-03T07:43:00.123457Z'}))
    rows.push({...direct('aa-main'), source, closed_at: stamp}, {...direct('middle-main'), source, closed_at: stamp})
    const ties = [{...action('a-report'), at: stamp}, {...action('zz-report'), at: stamp}]
    const older = {...action('older'), at: '2026-11-03T07:43:00.123455Z'}
    const selected: string[][] = []
    mocks.read.mockImplementation(async (_db, input) => {
      const eligible = [...ties, older].filter(row => !input.dateRange?.from || row.at >= input.dateRange.from)
      selected.push(eligible.map(row => row.ref))
      return page(eligible)
    })
    const result = await service(rows).service.getCompletedPage({...options, limit: 20})
    expect(mocks.read.mock.calls[0][1].dateRange).toEqual({from: stamp})
    expect(selected[0]).toEqual(ties.map(row => row.ref))
    const unbounded = [...rows.map(row => ({...row, is_test: false})), ...[...ties, older].map(row => projectBackgroundCompletedAction(row)!)]
      .sort(compareCompletedWorkItems)
    expect(result.items).toEqual(unbounded.slice(0, 20))
    expect(result.has_more).toBe(true)
    const last = unbounded[19]!
    expect(decodeCompletedWorkCursor(result.next_cursor!)).toEqual({since_at: last.closed_at, source: last.source, id: last.id})
    // The same B timestamp sorts before task, after artifact, and on both sides of the B id.
    const middle = rows[20]!
    if (source === 'task') expect(compareCompletedWorkItems(projectBackgroundCompletedAction(ties[0]!)!, middle)).toBeLessThan(0)
    if (source === 'artifact_revision') expect(compareCompletedWorkItems(projectBackgroundCompletedAction(ties[1]!)!, middle)).toBeGreaterThan(0)
    if (source === 'background_action') {
      expect(compareCompletedWorkItems(projectBackgroundCompletedAction(ties[0]!)!, middle)).toBeLessThan(0)
      expect(compareCompletedWorkItems(projectBackgroundCompletedAction(ties[1]!)!, middle)).toBeGreaterThan(0)
    }
  })
  it.each([0, 1, 20])('leaves B unbounded with only %s main candidates, including older B-only/final/lookahead work', async count => {
    const rows = Array.from({length: count}, (_, i) => direct(`main-${i}`))
    const old = {...action('older'), at: '2026-11-02T07:43:00.123456Z'}
    mocks.read.mockImplementation(async (_db, input) => page(input.dateRange?.from ? [] : [old]))
    const result = await service(rows).service.getCompletedPage({...options, limit: 20})
    expect(mocks.read.mock.calls[0][1]).not.toHaveProperty('dateRange')
    expect(result.items).toHaveLength(Math.min(20, count + 1))
    expect(result.has_more).toBe(count === 20)
    if (count === 0) expect(result.items[0]?.id).toBe('older')
  })
  it('does not invent a floor from rounded dates when the lookahead token is absent', async () => {
    mocks.read.mockResolvedValue(page([]))
    await service([direct('a'), direct('b')], false).service.getCompletedPage(options)
    expect(mocks.read.mock.calls[0][1]).not.toHaveProperty('dateRange')
  })
  it('recomputes the inclusive floor for each public cursor and never carries a private B cursor across requests', async () => {
    mocks.read.mockResolvedValue(page([]))
    const rows = [direct('a'), direct('b')], state = service(rows)
    const first = await state.service.getCompletedPage(options)
    rows.splice(0, rows.length, {...direct('c'), closed_at: '2026-11-02T00:00:00.654321Z'},
      {...direct('d'), closed_at: '2026-11-01T00:00:00.654320Z'})
    await state.service.getCompletedPage({...options, cursor: decodeCompletedWorkCursor(first.next_cursor!)})
    expect(mocks.read.mock.calls[0][1].dateRange).toEqual({from: at})
    expect(mocks.read.mock.calls[1][1]).toMatchObject({dateRange: {from: '2026-11-01T00:00:00.654320Z'}, cursor: undefined,
      serverAfter: {at, includeTimestamp: false}})
  })
  it('keeps a report with a typed kind and honest concrete label, without a link', async () => {
    const report = {...action('report'), tool: 'planner_report', object: null, source_detail_state: 'none' as const,
      report: {topic: 'TEST missing result', language: 'en' as const, instruction_authority: false as const}}
    const projected = projectBackgroundCompletedAction(report)
    expect(projected).toMatchObject({id: 'report', source: 'background_action', kind: 'planner_report',
      title: 'Reported to development: TEST missing result', href: null, source_detail_state: 'none'})
    const state = service([])
    mocks.read.mockResolvedValue(page([report] as any))
    const result = await state.service.getCompletedPage(options)
    expect(result.items).toEqual([projected])
  })
  it.each([
    ['done', false], ['partial', true], ['none', false],
  ] as const)('preserves the projected artifact partial state for %s', async (_status, partial) => {
    mocks.read.mockResolvedValue(page([]))
    const row = {...direct('revision'), source: 'artifact_revision', partial, result: 'TEST artifact summary'}
    const state = service([row])
    const result = await state.service.getCompletedPage({...options, limit: 20})
    expect(result.items[0]).toMatchObject({id: 'revision', source: 'artifact_revision', partial, result: row.result})
  })
  it('reads latest audio statuses once with tenant/owner scope and preserves the partial override', async () => {
    mocks.read.mockResolvedValue(page([]))
    const state = service([])
    await state.service.getCompletedPage(options)
    const query = state.queries[0]!
    const statusMap = query.sql.split('), direct AS (')[0]!
    expect(statusMap).toContain('WITH presentation_status AS MATERIALIZED')
    expect(statusMap).toContain("DISTINCT ON (job.metadata_json #>> '{artifact,revision_ref}')")
    expect(statusMap).toContain('job.tenant_id=$1::uuid AND job.user_id=$2::uuid')
    expect(query.parameters.slice(0, 2)).toEqual([options.tenantId, options.userId])
    expect(statusMap).toContain("job.job_type='audio_presentation' AND job.status IN('done','partial')")
    expect(statusMap).toContain("ORDER BY job.metadata_json #>> '{artifact,revision_ref}', job.created_at DESC, job.id DESC")
    expect(query.sql).toContain('LEFT JOIN presentation_status presentation ON presentation.revision_ref=rev.id::text')
    expect(query.sql.match(/FROM ai_knowledge_job job/g)).toHaveLength(1)
    expect(query.sql).toContain("CASE WHEN presentation.status='partial' THEN true")
    expect(query.sql).toContain('WHEN ready.is_completed THEN ready.partial ELSE NULL::boolean END')
    expect(query.sql).toContain('(ready.is_completed OR delivered.completed_at IS NOT NULL)')
  })
  it('merges the existing completed owner with B and retains global source/id ties through cw1',async()=>{
    const state=service([direct('task-a'),direct('task-b')])
    mocks.read.mockResolvedValueOnce(page([action('a'),action('b')]))
    const first=await state.service.getCompletedPage(options)
    expect(first.items.map(item=>item.id)).toEqual(['a'])
    expect(first.items[0]).toMatchObject({source:'background_action',background_outcome:'executed',source_detail_state:'readable',who_label:'SARA im Hintergrund',is_test:true})
    const cursor=decodeCompletedWorkCursor(first.next_cursor!)!
    expect(cursor).toEqual({since_at:at,source:'background_action',id:'a'})
    mocks.read.mockResolvedValueOnce(page([action('b')]))
    const second=await state.service.getCompletedPage({...options,cursor})
    expect(second.items.map(item=>item.id)).toEqual(['b'])
    expect(mocks.read.mock.calls[1][1]).toMatchObject({completedWork:true,serverOrder:'timestamp_desc_id_asc',serverAfter:{at,id:'a'}})
    mocks.read.mockResolvedValueOnce(page([]))
    const third=await state.service.getCompletedPage({...options,cursor:decodeCompletedWorkCursor(second.next_cursor!)})
    expect(third.items.map(item=>item.id)).toEqual(['task-a'])
    expect(third.has_more).toBe(true)
    expect(state.queries[1]!.parameters).toContain('background_action')
    const { sql } = state.queries[0]!
    expect(sql).not.toContain('/* proactive_completed_routine_projection_v2 */')
    expect(sql).toContain('FROM task t')
    expect(sql).toContain('FROM artifact_instance a')
    expect(sql).toContain('FROM evidence_research_run r')
    expect(sql).toContain('FROM automation_run r')
    expect(sql).not.toContain("WHERE entity_type='automation_run'")
  })
  it('pages routine results at the canonical owner without hydrating unrelated background actions',async()=>{
    const routine=(id:string):CompletedWorkItem=>({...direct(id),source:'automation_run',kind:'routine'})
    const state=service([routine('routine-a'),routine('routine-b')])
    const result=await state.service.getCompletedPage({...options,source:'automation_run'})
    expect(mocks.read).not.toHaveBeenCalled()
    expect(result.items.map(row=>row.id)).toEqual(['routine-a'])
    expect(result.has_more).toBe(true)
    expect(decodeCompletedWorkCursor(result.next_cursor!)).toEqual({since_at:at,source:'automation_run',id:'routine-a'})
    const { sql, parameters } = state.queries[0]!
    expect(sql).toMatch(/^\/\* proactive_completed_routine_projection_v2 \*\//)
    expect(sql).toContain('FROM automation_run r')
    expect(sql).toContain("WHERE entity_type='automation_run'")
    expect(sql).not.toContain('FROM task t')
    expect(sql).not.toContain('FROM artifact_instance a')
    expect(sql).not.toContain('FROM evidence_research_run r')
    expect(sql).not.toContain('presentation_status')
    expect(parameters).toContain(options.tenantId)
    expect(parameters).toContain(options.userId)
    const cursor={since_at:at,source:'background_action',id:'old-cursor'}
    await state.service.getCompletedPage({...options,source:'automation_run',cursor})
    expect(state.queries[1]!.parameters).toContain('background_action')
    expect(mocks.read).not.toHaveBeenCalled()
  })
  it('follows every private action page past rejected/unknown attempts until the done population is covered',async()=>{
    const state=service([])
    mocks.read.mockResolvedValueOnce(page([action('rejected','rejected'),action('unknown','unknown')],true,'continue'))
      .mockResolvedValueOnce(page([action('prepared','prepared')]))
    const result=await state.service.getCompletedPage(options)
    expect(mocks.read).toHaveBeenCalledTimes(2)
    expect(mocks.read.mock.calls[1][1].cursor).toBe('continue')
    expect(result.items.map(item=>item.id)).toEqual(['prepared'])
    expect(result.has_more).toBe(false)
    expect(result.items[0]?.background_outcome).toBe('prepared')
  })
  it('uses strict/inclusive timestamp boundaries for a different source at the same instant',async()=>{
    const state=service([]);mocks.read.mockResolvedValue(page([]))
    await state.service.getCompletedPage({...options,cursor:{since_at:at,source:'automation_run',id:'routine'}})
    expect(mocks.read.mock.calls[0][1].serverAfter).toEqual({at,includeTimestamp:true})
    await state.service.getCompletedPage({...options,cursor:{since_at:at,source:'task',id:'task'}})
    expect(mocks.read.mock.calls[1][1].serverAfter).toEqual({at,includeTimestamp:false})
  })
  it('orders microsecond differences before source/id and preserves unknown/read-denied receipts truthfully',()=>{
    const older={...direct('z'),closed_at:'2026-11-03T07:43:00.123400Z'}
    const newer={...direct('a'),closed_at:'2026-11-03T07:43:00.123456Z'}
    expect([older,newer].sort(compareCompletedWorkItems)).toEqual([newer,older])
    expect(projectBackgroundCompletedAction(action('rejected','rejected'))).toBeNull()
    expect(projectBackgroundCompletedAction({...action('internal'),tool:'chat_message_create'})).toBeNull()
    expect(projectBackgroundCompletedAction({...action('internal'),tool:'memory_commit'})).toBeNull()
    expect(projectBackgroundCompletedAction(action('noop','executed_no_effect'))).toBeNull()
    expect(projectBackgroundCompletedAction({...action('withheld'),object:null,source_detail_state:'withheld'})).toMatchObject({title:'Aufgabe angelegt · Details nicht verfügbar',href:'/settings/sara/proactive',background_outcome:'executed',source_detail_state:'withheld'})
  })
})
