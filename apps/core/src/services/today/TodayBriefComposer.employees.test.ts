vi.mock('./TodayAtomicLearningSource',()=>({readTodayAtomicLearnings:mocks.atomic}))
vi.mock('./TodaySourceProjection',async importOriginal=>({...await importOriginal<typeof import('./TodaySourceProjection')>(),readTodaySourceLabels:async()=>[]}))
vi.mock('../read-adapters/BackgroundWorkReadAdapter',()=>({readBackgroundDeliveredDocuments:async()=>({status:'complete',records:[]}),readBackgroundSourceObject:async()=>null}))
vi.mock('../StartService',()=>({StartService:class {readAttentionSection=mocks.attention}}))
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { TodayBriefPage, TodayResponse } from '@sara/contracts'

const mocks = vi.hoisted(() => ({atomic:vi.fn(),attention:vi.fn(),infos:vi.fn(),summary:vi.fn(), issues: vi.fn(), needsYou: vi.fn(), questions: vi.fn() }))
vi.mock('../TaskWaitRecipient', () => ({ loadOpenTaskHumanQuestions: mocks.questions }))
vi.mock('../NotificationService', () => ({ NotificationService: class {
  readTodayResultReady = async()=>[]
  readOpenSaraInfos = mocks.infos
    readStoredSummary = mocks.summary
    readOpenIntegrationIssues = mocks.issues
  readOpenTaskNeedsYou = mocks.needsYou
} }))
vi.mock('../../config/database', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), getDatabase: vi.fn() }))

import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { TodayBriefComposer } from './TodayBriefComposer'

const scope = { tenantId: '00000000-0000-4000-8000-000000000001', userId: '84485db2-0c69-411a-bb35-39eeb31349f1' }
const now = new Date('2026-11-09T12:00:00.000Z')
const unitTwo='10000000-0000-4000-8000-000000000002',unitFour='10000000-0000-4000-8000-000000000004'
const subjectTwo='20000000-0000-4000-8000-000000000002',subjectFour='20000000-0000-4000-8000-000000000004'
const withScope = <T>(run: () => T) => runWithDatabaseTenantContext({ ...scope, tenantRole: 'user', isPlatformAdmin: false }, run)
type Saved = { snapshot: Record<string, unknown>; rowState?: 'ready' | 'pending' | 'unavailable'; staleSince?: Date }
function fixture(saved: Record<string, Saved>) {
  const queries: CompiledQuery[] = [], driver = new DummyDriver()
  const rows = Object.entries(saved).map(([section, value]) => ({ section, as_of: now, stale_since: value.staleSince ?? null,
    state: value.rowState ?? 'ready', payload: { snapshot: value.snapshot } }))
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if(query.sql.includes('from "user_preferences"'))return {rows:[{ui_locale:"de"}]}
    if(query.sql.startsWith('select ')&&query.sql.includes('from "atomic_unit" as "unit"'))return {rows:[
      {unit_id:unitTwo,object_type:'contact',object_id:subjectTwo},{unit_id:unitFour,object_type:'company',object_id:subjectFour}]}
    if (!query.sql.startsWith('select ') || !query.sql.includes('from "lagebild_section"')) throw new Error('unexpected raw source or write')
    return { rows }
  } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, queries, service: new TodayBriefComposer(db) }
}
function update(id: string, status: string, fresh: boolean, overrides: Record<string, unknown> = {}) {
  return { id: `run:${id}`, title: `Saved goal ${id}`, summary: `Saved summary ${id}`, status,
    is_since_last_visit: fresh, run_started_at: null, updated_at: '2026-11-09T11:00:00.000Z', href: `/operations/runs/${id}`,
    ...overrides,metadata:{run_type:'general',requested_by_owner:true,origin:'chat_message',subject_refs:[],...((overrides.metadata as object)??{})} }
}
function learning(id: string, metadata: Record<string, unknown> = {}) {
  return { id, title: `Saved knowledge entry ${id}`, summary: `Literal saved statement ${id}`,
    href: `/operations/knowledge?entry=${id}`, created_at: '2026-11-09T10:00:00.000Z', metadata }
}
function useAtomic(items:ReturnType<typeof learning>[],receipts?:Map<string,{activated:boolean}>){
 mocks.atomic.mockResolvedValue({items,receipts:receipts??new Map(items.map(item=>[String(item.metadata.atomic_unit_id),{activated:true}])),
  subjects:new Map([[unitTwo,{object_type:'contact',object_id:subjectTwo}],[unitFour,{object_type:'company',object_id:subjectFour}]])})
}
async function compose(f: ReturnType<typeof fixture>) {
  const result = await withScope(() => f.service.compose(scope, now, 'Europe/Vienna'))
  return { result, today: result.today as { page: TodayBriefPage; parts: TodayResponse['parts'] } }
}
beforeEach(() => {
  mocks.attention.mockResolvedValue({items:[],source_status:{}})
  mocks.summary.mockImplementation(async(input:any)=>({open_integration_issues:await mocks.issues(input),unread_count:0,new_count:0,test_count:0,active_issue_count:0,toast_pending_count:0}))
  vi.clearAllMocks()
  useAtomic([])
  mocks.issues.mockResolvedValue([])
  mocks.infos.mockResolvedValue([]);mocks.needsYou.mockResolvedValue([])
  mocks.questions.mockResolvedValue([])
})

describe('10.78 S-06 saved employees and learnings', () => {
  it('preserves workforce facts but counts only event times after the saved visit boundary', async () => {
    const updates = [
      update('running', 'running', false, { run_started_at:'2035-11-09T11:00:00.000Z',updated_at: '2035-11-09T11:00:00.000Z' }),
      update('paused', 'paused', true, { updated_at: '1999-11-09T11:00:00.000Z', run_started_at: '2026-11-09T09:31:15.123Z' }),
      update('waiting', 'needs_input', false),
      update('done', 'completed', true, { updated_at: '1999-11-08T11:00:00.000Z' }),
      update('failed', 'failed', false, { metadata:{created_at:'2035-11-09T11:00:00.000Z'},updated_at: '2035-11-09T11:00:00.000Z' }),
    ]
    const f = fixture({ start_workforce: { snapshot: { last_visit_at:'2026-11-09T11:00:00.000Z', groups: [{ agent_id: 'agent', agent_label: 'Saved employee', updates }], source_status: { workforce: { status: 'ready', reason: null } } } } })
    try {
      const { today } = await compose(f)
      expect(today.page.work).toHaveLength(2)
      expect(today.page.work.map(row => row.id)).toEqual(['run:running','run:failed'])
      expect(today.page.work.map(row => row.bucket)).toEqual(['running', 'since_last_visit'])
      expect(today.page.work.map(row => row.status)).toEqual(['running', 'failed'])
      expect(today.page.work.map(row => row.is_since_last_visit)).toEqual([true, true])
      expect(today.page.work_since_last_visit_count).toBe(2)
      expect(today.page.work[1]).toMatchObject({id:'run:failed',status:'failed',updated_at:'2035-11-09T11:00:00.000Z'})
      expect(today.page.work[0]).toMatchObject({ since:'2035-11-09T11:00:00.000Z',run_started_at:'2035-11-09T11:00:00.000Z' })
      expect(f.queries).toHaveLength(2)
      expect(f.queries.find(query=>query.sql.includes('from "lagebild_section"'))!.parameters).toEqual(expect.arrayContaining([scope.tenantId, scope.userId, 'start_workforce']))
      expect(f.queries.find(query=>query.sql.includes('from "lagebild_section"'))!.parameters).not.toContain('start_learnings')
      expect(mocks.questions).not.toHaveBeenCalled()
    } finally { await f.db.destroy() }
  })

  it('does not count old or future rows as since when the saved visit boundary is missing', async () => {
    const { is_since_last_visit: _pausedBit, ...legacyPaused } = update('legacy-paused', 'paused', false,
      { updated_at: '2035-11-09T11:00:00.000Z' })
    const { is_since_last_visit: _runningBit, ...legacyRunning } = update('legacy-running', 'running', false,
      { updated_at: '1999-11-09T11:00:00.000Z' })
    const known = update('known-false', 'completed', false, { updated_at: '2035-11-09T11:00:00.000Z' })
    const f = fixture({ start_workforce: { snapshot: { groups: [{ agent_id: 'agent', agent_label: 'Saved employee',
      updates: [legacyPaused, legacyRunning, known] }], source_status: { workforce: { status: 'ready', reason: null } } } } })
    try {
      const { today } = await compose(f)
      expect(today.parts.start_workforce!.state).toBe('ready')
      expect(today.page.work).toHaveLength(1)
      expect(today.page.work[0]).toMatchObject({id:'run:legacy-running',is_since_last_visit:false,bucket:'running'})
      expect(today.page.work_visit_context).toEqual({last_visit_at:null})
      expect(today.page.work_since_last_visit_count).toBe(0)
    } finally { await f.db.destroy() }
  })

  it('retains literal saved fallback text and unknown start/link/agent facts without fabricating a since label', async () => {
    const f = fixture({ start_workforce: { snapshot: { groups: [{ agent_id: null, agent_label: '', updates: [
      update('no-start', 'running', false, { title: '', summary: 'Only actual saved summary', href: null }),
    ] }] } } })
    try {
      const { today } = await compose(f)
      expect(today.page.work).toHaveLength(1)
      expect(today.page.work[0]).toMatchObject({ line: 'Only actual saved summary', agent_id: null, agent_label: '',
        since: '', run_started_at: null, href: null })
      expect(today.page.work_since_last_visit_count).toBe(0)
    } finally { await f.db.destroy() }
  })

  it('copies only atomic saved rows admitted as current by the canonical reader', async () => {
    const items=[learning('legacy-one'),learning('entry-two',{atomic_unit_id:unitTwo}),learning('legacy-three'),
      learning('entry-four',{atomic_unit_id:unitFour}),learning('legacy-five')]
    useAtomic([items[1]!,items[3]!])
    const f=fixture({start_learnings:{snapshot:{items,source_status:{atomic_units:{status:'ready',reason:null}}}}})
    try {
      const {today,result}=await compose(f)
      expect(today.page.learned.map(row=>row.id)).toEqual(['entry-two','entry-four'])
      expect(today.page.learned[0]).toMatchObject({unit_id:unitTwo,source_ref:`atomic_unit:${unitTwo}`,text:items[1]!.summary})
      expect(today.page.learned[1]).toMatchObject({unit_id:unitFour,source_ref:`atomic_unit:${unitFour}`,text:items[3]!.summary})
      expect(today.page.learned.every(row=>row.metadata?.content_source==='atomic')).toBe(true)
      expect(mocks.atomic).toHaveBeenCalledWith(f.db,scope,now,undefined)
      expect((result.today as any).source_counts.learnings).toMatchObject({returned_count:2,admitted_count:2,excluded_legacy_count:0})
      expect(today.page.learned.map(row=>row.metadata)).toEqual([
        expect.objectContaining({primary_entity_id:subjectTwo,primary_entity_type:'contact'}),
        expect.objectContaining({primary_entity_id:subjectFour,primary_entity_type:'company'})])
      expect(f.queries).toHaveLength(2)
    }finally{await f.db.destroy()}
  })

  it('excludes retracted/superseded or unreadable units even when the saved source still contains them',async()=>{
    useAtomic([learning('retracted',{atomic_unit_id:unitTwo}),learning('unreadable',{atomic_unit_id:unitFour})],new Map([[unitTwo,{activated:false}]]))
    const f=fixture({start_learnings:{snapshot:{items:[learning('retracted',{atomic_unit_id:unitTwo}),learning('unreadable',{atomic_unit_id:unitFour})]}}})
    try{
      const {today,result}=await compose(f)
      expect(today.page.learned).toEqual([])
      expect((result.today as any).source_counts.learnings.excluded_not_current_count).toBe(2)
    }finally{await f.db.destroy()}
  })

  it('filters explicit TEST and provenance-marked rows from both lists and the server since-last-visit count', async () => {
    const realWork = update('real', 'completed', true,{metadata:{created_at:'2026-11-09T11:00:00.000Z'}}), realLearning = learning('real',{atomic_unit_id:unitTwo})
    useAtomic([realLearning])
    const f = fixture({
      start_workforce: { snapshot: { last_visit_at:'2026-11-09T10:00:00Z', groups: [{ agent_id: 'agent', agent_label: 'Saved employee', updates: [realWork,
        update('test-title', 'completed', true, { title: 'TEST 10.78 1400 work' }),
        update('test-flag', 'completed', true, { metadata: { is_test: true } }),
        update('test-origin', 'completed', true, { metadata: { origin: 'acceptance' } }),
      ] }] } },
      start_learnings: { snapshot: { items: [realLearning, { ...learning('test-title'), title: 'TEST 10.78 1400 learning' },
        learning('test-flag', { is_test: true }), learning('test-origin', { origin: 'lane_test' })] } },
    })
    try {
      const { today } = await compose(f)
      expect(today.page.work.map(row => row.id)).toEqual([realWork.id])
      expect(today.page.work_since_last_visit_count).toBe(1)
      expect(today.page.learned.map(row => row.id)).toEqual([realLearning.id])
    } finally { await f.db.destroy() }
  })

  it.each(['pending', 'unavailable'] as const)('suppresses %s saved Start snapshots exactly as Legacy', async rowState => {
    const f = fixture({
      start_workforce: { rowState, snapshot: { groups: [{ agent_id: null, agent_label: '', updates: [update('hidden', 'running', true)] }] } },
      start_learnings: { rowState, snapshot: { items: [learning('hidden')] } },
    })
    try {
      const { today } = await compose(f)
      expect(today.page.work).toEqual([])
      expect(today.page).not.toHaveProperty('work_since_last_visit_count')
      expect(today.page.learned).toEqual([])
      expect(today.parts.start_workforce!.state).toBe(rowState)
      expect(today.parts.start_learnings!.state).toBe('ready')
    } finally { await f.db.destroy() }
  })

  it.each([false, true])('states zero for a complete empty workforce even when stale=%s, while preserving freshness', async stale => {
    const f = fixture({ start_workforce: { ...(stale ? { staleSince: new Date('2026-11-09T11:50:00.000Z') } : {}),
      snapshot: { groups: [], source_status: { workforce: { status: 'empty', reason: null } } } } })
    try {
      const { today } = await compose(f)
      expect(today.page.work).toEqual([])
      expect(today.page.work_since_last_visit_count).toBe(0)
      expect(today.parts.start_workforce!.state).toBe(stale ? 'stale' : 'ready')
    } finally { await f.db.destroy() }
  })

  it.each(['pending', 'unavailable'] as const)('reflects nested saved source status %s as unknown instead of claiming an empty ready count', async status => {
    const f = fixture({
      start_workforce: { snapshot: { groups: [], source_status: { workforce: { status, reason: 'saved_source_failed' } } } },
      start_learnings: { snapshot: { items: [], source_status: { atomic_units: { status, reason: 'saved_source_failed' } } } },
    })
    try {
      const { today } = await compose(f)
      expect(today.parts.start_workforce!.state).toBe(status)
      expect(today.parts.start_learnings!.state).toBe('ready')
      expect(today.page).not.toHaveProperty('work_since_last_visit_count')
      expect(JSON.stringify(today.parts)).not.toContain('saved_source_failed')
      expect(today.page.work).toEqual([])
      expect(today.page.learned).toEqual([])
    } finally { await f.db.destroy() }
  })

  it('admits exact owner origins, never classifies goal words, and reports unknown saved provenance',async()=>{
    const owner=update('owner','failed',false,{metadata:{created_at:'2026-11-09T11:30:00Z'},title:'Build capability for the actual owner request'})
    const business=update('business','completed',false,{metadata:{created_at:'2026-11-09T11:30:00Z',origin:'autonomy_tick',subject_refs:['email_message:business']}})
    const oldCarrier={...update('unknown','failed',false),metadata:{}}
    const f=fixture({start_workforce:{snapshot:{last_visit_at:'2026-11-09T11:00:00Z',groups:[{updates:[owner,business,
      update('capability','failed',false,{metadata:{run_type:'capability_build'}}),
      update('other','failed',false,{metadata:{requested_by_owner:false}}),
      update('no-subject','completed',false,{metadata:{origin:'autonomy_tick',subject_refs:[]}}),oldCarrier]}]}}})
    try{
      const {today,result}=await compose(f)
      expect(today.page.work.map(row=>row.id)).toEqual(['run:owner','run:business'])
      expect(today.page.work[0]!.line).toBe(owner.title)
      expect(today.page.work[1]!.metadata?.subject_refs).toEqual(['email_message:business'])
      expect((result.today as any).source_counts.workforce).toMatchObject({returned_count:6,admitted_count:2,excluded_count:4,provenance_unknown_count:1})
      expect(today.parts.start_workforce!.limitations).toContain('WORKFORCE_ORIGIN_NOT_SAVED')
    }finally{await f.db.destroy()}
  })

  it('excludes every legacy row and digest but retains admitted atomic statements verbatim',async()=>{
    const digest=learning('digest',{record_type:'task_rollup',primary_entity_type:'task',language:null})
    const contact=learning('contact',{record_type:'contact_rollup',primary_entity_type:'contact',language:'unknown'})
    const atomic=learning('atomic',{record_type:'fact',atomic_unit_id:unitTwo,language:null})
    useAtomic([atomic])
    const f=fixture({start_learnings:{snapshot:{items:[digest,contact,atomic]}}})
    try{
      const {today,result}=await compose(f)
      expect(today.page.learned.map(row=>row.id)).toEqual(['atomic'])
      expect(today.page.learned.map(row=>row.text)).toEqual([atomic.summary])
      expect(today.page.learned[0]!.metadata).toMatchObject({language:null,content_source:'atomic'})
      expect(today.page.learned[0]!.unit_id).toBe(unitTwo)
      expect((result.today as any).source_counts.learnings).toMatchObject({returned_count:1,admitted_count:1,excluded_legacy_count:0,excluded_task_digest_count:0,language_unknown_count:1})
      expect(today.parts.start_learnings!.limitations).not.toContain('LEGACY_TASK_DIGEST_EXCLUDED')
      expect(today.parts.start_learnings!.limitations).toContain('LEARNING_SOURCE_LANGUAGE_UNKNOWN')
    }finally{await f.db.destroy()}
  })

  it('uses actual start or creation, never a swept status update, as activity',async()=>{
    const f=fixture({start_workforce:{snapshot:{last_visit_at:'2026-11-01T00:00:00Z',groups:[{updates:[
      update('swept','failed',true,{updated_at:'2026-11-09T11:00:00Z',metadata:{created_at:'2026-05-11T02:01:02.862Z'}}),
    ]}]}}})
    try{
      const {today}=await compose(f)
      expect(today.page.work).toEqual([])
      expect((today as any).page.counts.work).toBe(0)
      expect(today.page.work_since_last_visit_count).toBe(0)
    }finally{await f.db.destroy()}
  })

})

// K2: statuses remain factual, and a false legacy bit cannot hide a measured event.
it.each(['completed','failed','paused','needs_input'])('retains %s work only when actually since the saved visit',async status=>{
  const f=fixture({start_workforce:{snapshot:{last_visit_at:'2026-11-09T11:00:00Z',groups:[{updates:[
    update('old',status,true,{metadata:{created_at:'2026-10-01T00:00:00Z'}}),
    update('fresh',status,false,{metadata:{created_at:'2026-11-09T11:30:00Z'}}),
  ]}]}}})
  try{
    const {today,result}=await compose(f)
    expect(today.page.work).toEqual([expect.objectContaining({id:'run:fresh',status,bucket:'since_last_visit',is_since_last_visit:true})])
    expect(today.page.counts.work).toBe(1)
    expect((result.today as any).source_counts.workforce).toMatchObject({returned_count:2,admitted_count:1,earlier_count:1,excluded_count:0})
  }finally{await f.db.destroy()}
})

it('K3b is independent of an unavailable legacy learning section',async()=>{
 useAtomic([learning('new-atomic',{atomic_unit_id:unitTwo})])
 const f=fixture({start_learnings:{rowState:'unavailable',snapshot:{items:[learning('legacy')]}}})
 try{const {today}=await compose(f);expect(today.page.learned.map(row=>row.unit_id)).toEqual([unitTwo]);expect(today.parts.start_learnings.state).toBe('ready')}finally{await f.db.destroy()}
})
