vi.mock('./TodayAtomicLearningSource',()=>({readTodayAtomicLearnings:async()=>({items:[],receipts:new Map(),subjects:new Map()})}))
vi.mock('./TodaySourceProjection',async importOriginal=>({...await importOriginal<typeof import('./TodaySourceProjection')>(),readTodaySourceLabels:async()=>[]}))
vi.mock('../read-adapters/BackgroundWorkReadAdapter',()=>({readBackgroundDeliveredDocuments:async()=>({status:'complete',records:[]}),readBackgroundSourceObject:async()=>null}))
vi.mock('../StartService',()=>({StartService:class {readAttentionSection=mocks.attention}}))
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'

const mocks = vi.hoisted(() => ({attention:vi.fn(),infos:vi.fn(),summary:vi.fn(), issues: vi.fn(), needsYou: vi.fn(), questions: vi.fn() }))
vi.mock('../TaskWaitRecipient', () => ({ loadOpenTaskHumanQuestions: mocks.questions }))
vi.mock('../NotificationService', () => ({
  NotificationService: class {
    readTodayResultReady = async()=>[]
    readOpenSaraInfos = mocks.infos
    readStoredSummary = mocks.summary
    readOpenIntegrationIssues = mocks.issues
    readOpenTaskNeedsYou = mocks.needsYou
  },
}))
vi.mock('../../config/database', () => ({ getDatabase: vi.fn() }))

import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { TodayBriefComposer, TODAY_SOURCE_SECTIONS } from './TodayBriefComposer'

const scope = { tenantId: 'tenant', userId: 'user' }
const now = new Date('2026-11-09T12:00:00.000Z')
const withScope = <T>(run: () => T) =>
  runWithDatabaseTenantContext({ ...scope, tenantRole: 'user', isPlatformAdmin: false }, run)

function fixture(sectionPayloads: Record<string, unknown>) {
  const queries: CompiledQuery[] = []
  const rows = Object.entries(sectionPayloads).map(([section, value]) => {
    const saved = value && typeof value === 'object' && 'rowState' in value && 'payload' in value
      ? value as { rowState: string; payload: unknown }
      : { rowState: 'ready', payload: value }
    return {
      section,
      as_of: now,
      state: saved.rowState,
      stale_since: null,
      payload: saved.payload,
    }
  })
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      if(query.sql.includes('WITH scope AS')&&query.sql.includes('public.test_object_marker'))return {rows:[]}
      if(query.sql.includes('from "user_preferences"'))return {rows:[{ui_locale:"de"}]}
      if (!query.sql.startsWith('select') || !query.sql.includes('from "lagebild_section"')) {
        throw new Error('unexpected source or write')
      }
      return { rows }
    },
  }) as never
  const db = new Kysely<any>({
    dialect: {
      createDriver: () => driver,
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (dialect) => new PostgresIntrospector(dialect),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries, service: new TodayBriefComposer(db) }
}

beforeEach(() => {
  mocks.attention.mockResolvedValue({items:[],source_status:{}})
  mocks.summary.mockImplementation(async(input:any)=>({open_integration_issues:await mocks.issues(input),unread_count:0,new_count:0,test_count:0,active_issue_count:0,toast_pending_count:0}))
  vi.clearAllMocks()
  mocks.issues.mockResolvedValue([])
  mocks.infos.mockResolvedValue([]);mocks.needsYou.mockResolvedValue([])
  mocks.questions.mockResolvedValue([])
})

describe('10.78 S-05 saved Today at-hand projection', () => {
  it('maps resume fields and the exact existing Start resume write input without parsing opaque card IDs', async () => {
    const resume = {
      id: 'resume:/route-is-not-an-entity',
      title: 'Continue the saved task',
      subtitle: 'Last seen in task notes',
      href: '/tasks/task-42',
      updated_at: '2026-11-09T10:30:00.000Z',
      metadata: { source: 'resume_state', entity_type: 'task', entity_id: 'task-42' },
    }
    const f = fixture({ start_continue: { snapshot: { dominant: resume } } })
    try {
      const result = await withScope(() => f.service.compose(scope, now, 'Europe/Vienna'))
      expect(result.today.page.atHand.resume).toMatchObject({
        ref: resume.id,
        title: resume.title,
        summary: resume.subtitle,
        stamp: resume.updated_at,
        href: resume.href,
        resume_write: {
          route: resume.href,
          entity_type: 'task',
          entity_id: 'task-42',
          timestamp: resume.updated_at,
        },
      })
      expect(result.today.page.atHand.resume.resume_write).toEqual({
        route: resume.href,
        entity_type: 'task',
        entity_id: 'task-42',
        timestamp: resume.updated_at,
      })
      expect(result.today.page.atHand.resume.resume_write).not.toHaveProperty('action_state')
      expect(result.today.page.atHand.resume.resume_write).not.toHaveProperty('metadata')
      expect(result.source_refs).toContain('task:task-42')
      expect(result.source_refs).not.toContain(resume.id)
      expect(result.today.parts.start_learnings?.state).toBe('ready')
      expect(f.queries.filter(query=>query.sql.includes('from "lagebild_section"'))).toHaveLength(1)
    } finally {
      await f.db.destroy()
    }
  })

  it('preserves all saved recent-context kinds and links, without adding or truncating rows', async () => {
    const kinds = ['task', 'note', 'person', 'company', 'initiative'] as const
    const items = kinds.map((kind, index) => ({
      id: `${kind}:id-${index}`,
      kind,
      title: `Saved ${kind}`,
      subtitle: `Saved detail ${index}`,
      href: `/saved/${kind}/${index}`,
      updated_at: `2026-11-0${index + 1}T09:00:00.000Z`,
    }))
    const f = fixture({ start_context: { snapshot: { items: [...items, { ...items[0], id: 'test', title: 'TEST 10.78 at-hand' }] } } })
    try {
      const result = await withScope(() => f.service.compose(scope, now, 'Europe/Vienna'))
      expect(result.today.page.atHand.recent).toEqual(items.map((item) => ({
        id: item.id,
        ref: item.id,
        kind: item.kind,
        title: item.title,
        detail: item.subtitle,
        when: item.updated_at,
        href: item.href,
      })))
      expect(result.source_refs).toEqual(items.map((item) => item.id))
      expect(f.queries.filter(query=>query.sql.includes('from "lagebild_section"'))).toHaveLength(1)
    } finally {
      await f.db.destroy()
    }
  })

  it('keeps every non-test task, full count, source refs, due/status facts, and only supported tones', async () => {
    const items = Array.from({ length: 9 }, (_, index) => ({
      ref: `task:task-${index}`,
      title: `Task ${index}`,
      status: index === 2 ? 'blocked' : 'open',
      due_date: index === 0 ? '2026-11-08' : index === 1 ? '2026-11-09' : null,
      due_day: index === 0 ? '2026-11-08' : index === 1 ? '2026-11-09' : null,
      overdue: index === 0,
      board_name: index === 0 ? 'Owner board' : null,
      project_name: index === 0 ? 'Owner project' : null,
    }))
    const f = fixture({
      tasks: { items: [...items, { ...items[0], ref: 'task:test', title: 'TEST 10.78 task', is_test: true }] },
    })
    try {
      const result = await withScope(() => f.service.compose(scope, now, 'Europe/Vienna'))
      const tasks = result.today.page.atHand.tasks
      expect(tasks.total).toBe(items.length)
      expect(tasks.items).toHaveLength(items.length)
      expect(tasks.items[0]).toMatchObject({
        id: 'task-0', ref: 'task:task-0', href: '/tasks?task=task-0', title: 'Task 0',
        meta: 'Owner board · Owner project', due_at: '2026-11-08', overdue: true,
        status: 'open', tone: 'overdue',
      })
      expect(tasks.items[1]).toMatchObject({ id: 'task-1', tone: 'today', overdue: false })
      expect(tasks.items[2]).toMatchObject({ id: 'task-2', status: 'blocked', tone: 'neutral' })
      expect(tasks.items.every((item) => ['overdue', 'today', 'neutral'].includes(item.tone))).toBe(true)
      expect(result.source_refs).toEqual(['task:test',...items.map((item) => item.ref)])
      expect(f.queries.filter(query=>query.sql.includes('from "lagebild_section"'))).toHaveLength(1)
    } finally {
      await f.db.destroy()
    }
  })

  it('copies weekly-priority facts without progress and keeps expired context separate from current items', async () => {
    const current = {
      unit_id: 'unit-current',
      ref: 'atomic_unit:unit-current',
      sentence: 'Current weekly priority',
    }
    const f = fixture({
      weekly_priorities: {
        items: [current],
        source_refs: ['user:user', current.ref],
        weekly_priorities: {
          current_count: 1,
          last_expired: { title: 'Expired priority', valid_until: '2026-11-01', ref: 'atomic_unit:unit-old' },
          href: '/settings/memory/user?object=user',
        },
      },
    })
    try {
      const result = await withScope(() => f.service.compose(scope, now, 'Europe/Vienna'))
      expect(result.today.page.atHand.priorities).toEqual([{
        id: 'unit-current', ref: current.ref, title: current.sentence,
        href: '/settings/memory/user?object=user',
      }])
      expect(result.today.page.atHand.priorities[0]).not.toHaveProperty('done')
      expect(result.today.page.atHand.priorities[0]).not.toHaveProperty('total')
      expect(result.today.page.atHand.priorities[0]).not.toHaveProperty('next')
      expect(result.today.page.atHand.priorities_context).toEqual({
        current_count: 1, last_expired: null, href: '/settings/memory/user?object=user',
      })
      expect(result.source_refs).toContain('user:user')
      expect(result.source_refs).toContain(current.ref)
    } finally {
      await f.db.destroy()
    }
  })

  it('does not project pending or unavailable saved Start snapshots', async () => {
    const f = fixture({
      start_continue: {
        rowState: 'pending',
        payload: { snapshot: { dominant: { id: 'resume:/opaque', title: 'Not ready', href: '/chat' } } },
      },
      start_context: {
        rowState: 'unavailable',
        payload: { snapshot: { items: [{ id: 'task:stale', kind: 'task', title: 'Unavailable', href: '/tasks/1' }] } },
      },
    })
    try {
      const result = await withScope(() => f.service.compose(scope, now, 'Europe/Vienna'))
      expect(result.today.page.atHand.resume).toMatchObject({ title: '', summary: '', prepared: '', stamp: '' })
      expect(result.today.page.atHand.resume).not.toHaveProperty('href')
      expect(result.today.page.atHand.recent).toEqual([])
      expect(result.source_refs).toEqual([])
      expect(result.today.parts.start_continue?.state).toBe('pending')
      expect(result.today.parts.start_context?.state).toBe('unavailable')
    } finally {
      await f.db.destroy()
    }
  })

  it('shows a readable expired priority only as context when there are no current priorities', async () => {
    const expired = { title: 'Last weekly priority', valid_until: '2026-11-01', ref: 'atomic_unit:unit-old' }
    const f = fixture({
      weekly_priorities: {
        items: [],
        source_refs: ['user:user'],
        weekly_priorities: { current_count: 0, last_expired: expired, href: '/settings/memory/user?object=user' },
      },
    })
    try {
      const result = await withScope(() => f.service.compose(scope, now, 'Europe/Vienna'))
      expect(result.today.page.atHand.priorities).toEqual([])
      expect(result.today.page.atHand.priorities_context).toEqual({
        current_count: 0, last_expired: expired, href: '/settings/memory/user?object=user',
      })
      expect(result.source_refs).toContain(expired.ref)
      expect(result.today.parts.start_workforce?.state).toBe('pending')
    } finally {
      await f.db.destroy()
    }
  })
  it('T05 uses canonical Legacy grouping with every variant and its exact writer target intact',async()=>{
    const items=['a','b'].map((id,index)=>({ref:'task:'+id,title:'Same saved task matter',status:'open',due_date:index?'2026-11-08':'2026-11-10',overdue:index===1,source_refs:['task:'+id]}))
    const f=fixture({tasks:{items}})
    try{
      const result=await withScope(()=>f.service.compose(scope,now,'Europe/Vienna'))
      const tasks=result.today.page.atHand.tasks
      expect(tasks.total).toBe(1);expect(tasks.items).toHaveLength(1)
      expect(tasks.items[0]).toMatchObject({display_count:2,source_refs:['task:a','task:b'],overdue:true})
      expect(tasks.items[0].source_variants).toEqual(items.map(item=>expect.objectContaining({ref:item.ref,id:item.ref.slice(5),href:'/tasks?task='+item.ref.slice(5),due_at:item.due_date,overdue:item.overdue})))
      expect(result.source_refs).toEqual(['task:a','task:b'])
    }finally{await f.db.destroy()}
  })

})

it.each([{}, {entity_type:'task'}, {entity_id:'task-42'}, {entity_type:' ',entity_id:'task-42'}])('rejects route-only or incomplete resume identity %j',async metadata=>{
  const f=fixture({start_continue:{snapshot:{dominant:{id:'note:do-not-parse-this',title:'Saved quick command',href:'/chat?prompt=old',updated_at:'2026-11-09T11:00:00Z',metadata}}}})
  try{
    const result=await withScope(()=>f.service.compose(scope,now,'Europe/Vienna'))
    expect(result.today.page.atHand.resume).toMatchObject({title:'',summary:'',stamp:''})
    expect(result.today.page.atHand.resume).not.toHaveProperty('href')
    expect(result.today.page.atHand.resume).not.toHaveProperty('resume_write')
  }finally{await f.db.destroy()}
})
