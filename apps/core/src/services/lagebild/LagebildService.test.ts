import { beforeEach, describe, expect, it, vi } from 'vitest'
import { calendarDateOnly, calendarDays, collapseTests, deduplicateCalendar, isTestMarker, localDay, projectCalendarItems } from './semantics'
import { withInheritedAllDay } from '../calendarAllDayInheritance'

describe('Lagebild source semantics', () => {
  it('collapses only the explicit TEST-space prefix and preserves ordinary titles', () => {
    const titles = ['TEST 5.64 acceptance', 'T1234 Angebot', 'QA-Freigabe Q3', '[SARA-Test] Task',
      '[8.13 lead fixture]', 'Task 1 Test', 'L05 Abnahme', 'TEST308 Owner-Mail-Lesung',
      'Testlauf Nachträge', 'Kundentest abstimmen']
    const payload = collapseTests(titles.map((title,index)=>({ref:`task:${index}`,title,is_test:isTestMarker(title)})))
    expect(payload.collapsed_test_count).toBe(1)
    expect(payload.items.map(item=>item.title)).toEqual(titles.slice(1))
    expect(payload.test_items.map(item=>item.title)).toEqual([titles[0]])
    expect(isTestMarker('Meeting', 'SARA-Test')).toBe(true)
  })
  it('never infers test purpose from names, QA labels, project numbers or near-prefixes', () => {
    for (const title of ['T1234 Angebot', 'QA-Freigabe Q3', 'QA acceptance work',
      'QA-WORK-fixture', 'L05 Abnahme', 'Q11 browser acceptance', 'TEST308 Task', 'TEST',
      'TEST-Report', 'TEST\tTask', ' TEST Task', 'test Task', 'Test all tools', 'Testlauf Nachträge',
      'Owner drag persistence repro', 'Set up QA-SETUP-20261008', '[SARA-Test] Task',
      'Testanruf Lea Probst T0712', 'Ver. D smoke: example']) {
      expect(isTestMarker(title), title).toBe(false)
    }
    for (const title of ['TEST ', 'TEST 5.64 acceptance', 'TEST QA-Freigabe Q3']) {
      expect(isTestMarker(title), title).toBe(true)
    }
    for (const title of [null, undefined, 123, {}, []]) expect(isTestMarker(title)).toBe(false)
    expect(isTestMarker(null, 'SARA-Test')).toBe(true)
    expect(isTestMarker('Meeting', 'sara-test')).toBe(false)
  })
  it('keeps same-named simultaneous meetings separate when their participant sets differ',()=>{
    const base={title:'Jour Fix',start_at:'2026-10-26T10:00:00Z',end_at:'2026-10-26T11:00:00Z',is_all_day:false}
    const result=deduplicateCalendar([
      {...base,ref:'calendar_event:a',ical_uid:'a',source_account_id:'A',source_refs:['calendar_event:a'],participants:[{email:'owner@example.org'},{email:'a@example.org'}]},
      {...base,ref:'calendar_event:b',ical_uid:'b',source_account_id:'B',source_refs:['calendar_event:b'],participants:[{email:'owner@example.org'},{email:'b@example.org'}]},
    ])
    expect(result).toHaveLength(2)
  })
  it('keeps PostgreSQL DATE local fields, including actual Date instances across the October clock change', () => {
    const day = new Date(2026,9,26,0,0,0)
    expect(calendarDateOnly(day)).toBe('2026-10-26')
    expect(calendarDays({is_all_day:true,start_date:day,end_date:new Date(2026,9,26)},'2026-10-22','Europe/Vienna').days).toEqual(['2026-10-26'])
    expect(calendarDateOnly('Sun Oct 26 2026')).toBeNull()
  })
  it('inherits Microsoft all-day occurrences and uses inclusive stored all-day dates', () => {
    const occurrence = withInheritedAllDay({is_all_day:false,series_master_is_all_day:true,
      start_time:new Date('2026-10-26T00:00:00Z'),end_time:new Date('2026-10-27T00:00:00Z'), raw:{}})
    expect(calendarDays(occurrence,'2026-10-22','Europe/Vienna').days).toEqual(['2026-10-26'])
    expect(calendarDays({is_all_day:true,start_date:'2026-10-25',end_date:'2026-10-27'},'2026-10-22','Europe/Vienna').days).toEqual(['2026-10-25','2026-10-26','2026-10-27'])
  })
  it('keeps an occurrence timed when its series master is missing', () => {
    const occurrence = {
      is_all_day: false,
      series_master_is_all_day: null,
      start_time: new Date('2026-10-26T00:00:00Z'),
      end_time: new Date('2026-10-27T00:00:00Z'),
      raw: {},
    }
    expect(withInheritedAllDay(occurrence)).toEqual(occurrence)
  })
  it('ends timed midnight meetings on the preceding day and includes the explicit day-eight fringe', () => {
    expect(calendarDays({start_time:'2026-10-23T20:00:00Z',end_time:'2026-10-23T22:00:00Z'},'2026-10-22','Europe/Vienna').days).toEqual(['2026-10-23'])
    expect(calendarDays({is_all_day:true,start_date:'2026-10-30'},'2026-10-22','Europe/Vienna').days).toEqual(['2026-10-30'])
    expect(localDay('2026-10-25T23:30:00Z','Europe/Vienna')).toBe('2026-10-26')
  })
  it('keeps a moved copied single event once under its UID and discloses both source times', () => {
    const result=deduplicateCalendar([
      {ref:'calendar_event:old',ical_uid:'single',start_at:'2026-10-26T10:00:00Z',source_updated_at:'2026-10-22T10:00:00Z',source_refs:['calendar_event:old']},
      {ref:'calendar_event:new',ical_uid:'single',start_at:'2026-10-27T10:00:00Z',source_updated_at:'2026-10-22T11:00:00Z',source_refs:['calendar_event:new']},
    ])
    expect(result).toHaveLength(1)
    expect(result[0].start_at).toBe('2026-10-27T10:00:00Z')
    expect(result[0].source_refs).toHaveLength(2)
    expect(result[0].source_variants).toHaveLength(2)
  })
  it('deduplicates provider occurrence identities while retaining every source reference and collapsed tests', () => {
    const result=deduplicateCalendar([
      {ref:'calendar_event:a',ical_uid:'same',original_start_at:'2026-10-26T10:00:00Z',start_at:'2026-10-26T10:00:00Z',source_refs:['calendar_event:a'],is_test:false,blocks_time:false},
      {ref:'calendar_event:b',ical_uid:'same',original_start_at:'2026-10-26T10:00:00Z',start_at:'2026-10-26T10:00:00Z',source_refs:['calendar_event:b'],is_test:false,blocks_time:false},
      {ref:'calendar_event:c',ical_uid:'same',original_start_at:'2026-10-27T10:00:00Z',start_at:'2026-10-27T10:00:00Z',source_refs:['calendar_event:c'],is_test:true,blocks_time:true},
    ])
    const payload=collapseTests(result)
    expect(payload.items).toHaveLength(1)
    expect(payload.items[0].blocks_time).toBe(false)
    expect(payload.collapsed_test_count).toBe(1)
    expect(payload.test_items).toHaveLength(1)
    expect(payload.source_refs).toEqual(['calendar_event:a','calendar_event:b','calendar_event:c'])
  })
  it('normalizes provider occurrence instants and retains separate occurrences without title/time authority', () => {
    const base={ical_uid:'series',title:'Jour Fix',start_at:'2026-10-26T10:00:00Z'}
    const result=deduplicateCalendar([
      {...base,ref:'calendar_event:a',original_start_at:new Date('2026-10-26T10:00:00Z'),source_refs:['calendar_event:a']},
      {...base,ref:'calendar_event:b',original_start_at:'2026-10-26T11:00:00+01:00',source_refs:['calendar_event:b']},
      {...base,ref:'calendar_event:c',original_start_at:'2026-10-27T10:00:00Z',source_refs:['calendar_event:c']},
      {...base,ref:'calendar_event:d',ical_uid:null,source_refs:['calendar_event:d']},
      {...base,ref:'calendar_event:e',ical_uid:null,source_refs:['calendar_event:e']},
    ])
    expect(result).toHaveLength(4)
    expect(result[0].source_refs).toEqual(['calendar_event:a','calendar_event:b'])
  })
  it('deduplicates stored positive same-event judgments even across different provider UIDs', () => {
    const result=deduplicateCalendar([
      {ref:'calendar_event:a',ical_uid:'provider-a',same_event_group:'confirmed-copy',source_refs:['calendar_event:a']},
      {ref:'calendar_event:b',ical_uid:'provider-b',same_event_group:'confirmed-copy',source_refs:['calendar_event:b']},
    ])
    expect(result).toHaveLength(1)
    expect(result[0].ical_uids).toEqual(['provider-a','provider-b'])
    expect(result[0].source_refs).toEqual(['calendar_event:a','calendar_event:b'])
  })
  it('projects typed markers separately, retaining unknowns, authoritative copies and collapsed tests', () => {
    const row=(ref:string,meaning:string,extra:Record<string,unknown>={})=>({ref,source_refs:[ref],title:'KW 44',hint_meaning:meaning,...extra})
    const stored=collapseTests([
      row('calendar_event:a','appointment',{ical_uid:'same'}),
      row('calendar_event:copy','appointment',{ical_uid:'same'}),
      row('calendar_event:marker','information'),row('calendar_event:holiday','holiday'),
      row('calendar_event:legacy','calendar_marker'),row('calendar_event:unknown','unknown'),
      row('calendar_event:test','information',{is_test:true}),
    ],['Stored limitation'])
    stored.source_refs.push('calendar_event:history')
    const projected=projectCalendarItems(stored.items)
    expect(projected.items.map(item=>item.ref)).toEqual(['calendar_event:a','calendar_event:unknown'])
    expect(projected.items[0].source_refs).toEqual(['calendar_event:a','calendar_event:copy'])
    expect(projected.marker_items.map(item=>item.ref)).toEqual(['calendar_event:marker','calendar_event:holiday','calendar_event:legacy'])
    expect([...projected.items,...projected.marker_items].flatMap(item=>item.source_refs)).toEqual(expect.arrayContaining(stored.items.flatMap(item=>item.source_refs)))
    expect(stored.test_items.map(item=>item.ref)).toEqual(['calendar_event:test'])
    expect(stored.collapsed_test_count).toBe(1)
    expect(stored.source_refs).toContain('calendar_event:history')
    expect(stored.limitations).toEqual(['Stored limitation'])
    expect(stored.items).toHaveLength(6)
  })
})

const mailMocks = vi.hoisted(() => ({ list: vi.fn(), read: vi.fn(), contact: vi.fn(), judge: vi.fn() }))
vi.mock('./LagebildDemandRefresh', () => ({ requestLagebildReadRefresh: vi.fn() }))
vi.mock('../today/TodayBriefComposer', () => ({ TodayBriefComposer: class {}, TODAY_SOURCE_SECTIONS: [] }))
vi.mock('./BackgroundBriefing', () => ({ buildBackgroundBriefing: vi.fn() }))
vi.mock('./BriefingStarterService',()=>({daytimeStarters:()=>[],starterCandidates:()=>[],BriefingStarterService:class {
  async frequentQuestions(){return []}
  async compose(){return {starters:[],starter_state:'ready',starter_source_refs:[]}}
}}))
vi.mock('./HintContextService', () => ({
  HintContextService: class {
    async load() {
      return {
        contact: null,
        relationships: { records: [], revision: null, partial: true },
        thread: { ref: null, records: [], revision: null, partial: true, limitations: [] },
        response_needed: { verdict: 'not_available' },
        source_refs: [],
      }
    }
  },
}))
vi.mock('./HintCompositionService', () => ({
  HintCompositionService: class {
    async compose(_scope: unknown, candidates: unknown) {
      return candidates
    }
  },
}))
vi.mock('../../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../DatabaseTenantContext', () => ({
  getDatabaseTenantContext: () => ({ tenantId: 'tenant', userId: 'user' }),
  runWithDatabaseTenantContext: (_context: unknown, run: () => unknown) => run(),
}))
vi.mock('../TenantAccessService', () => ({
  TenantAccessService: class {
    async resolveTenantContextFresh() {
      return { tenantRole: 'member', memberships: [{ tenant_id: 'tenant' }] }
    }
  },
}))
vi.mock('./BriefingSettingsService', () => ({
  BriefingSettingsService: class {
    async load() {
      return { ...defaultBriefingBuildScope(), prompts: {} }
    }
  },
}))
vi.mock('../read-adapters/CanonicalTaskReadGateway', () => ({ CanonicalTaskReadGateway: vi.fn() }))
const readPriorities = vi.hoisted(() => vi.fn())
vi.mock('../atomic-units/KnowledgePreferenceService', () => ({
  KnowledgePreferenceService: class { readCurrent = readPriorities },
}))
vi.mock('../EmailGateEmailsService', () => ({
  EmailGateEmailsService: vi.fn(() => ({ list: mailMocks.list })),
}))
vi.mock('../EmailMessageAssessmentRead', () => ({
  readCurrentMailAssessments: vi.fn(async () => new Map()),
}))
vi.mock('../MailIdentityService', () => ({
  loadMailSourceIdentities: vi.fn(async () => []),
  mailSourceAccountEmails: () => [],
}))
vi.mock('../retrieval/EmailRetrievalGatewayService', () => ({
  EmailRetrievalGatewayService: vi.fn(() => ({ senderRecency: mailMocks.read })),
  ProcessingEmailRetrievalGatewayService: vi.fn(() => ({ senderRecency: mailMocks.read })),
}))
vi.mock('../retrieval/ContactReadGatewayService', () => ({
  ContactReadGatewayService: vi.fn(() => ({ byEmail: mailMocks.contact })),
}))
vi.mock('./HintJudgmentService', () => ({
  HintJudgmentService: vi.fn(() => ({ judge: mailMocks.judge })),
  judgmentHash: vi.fn(),
  structuralMeaning: vi.fn(),
}))
import { LagebildService, sectionContentHash } from './LagebildService'
import { defaultBriefingBuildScope } from './BriefingBuildScope'
import type { LagebildPayload } from './types'

it('publishes identical Lagebild content twice with the same hash and marks the second unchanged', async () => {
  const scope = { tenantId: 'tenant', userId: 'user' }
  const saved: LagebildPayload[] = []
  const db = {
    updateTable: () => {
      let values: { last_started_at?: Date; state?: string; payload?: LagebildPayload }
      const query = {
        set: (update: typeof values) => { values = update; return query },
        where: () => query,
        returning: () => query,
        executeTakeFirst: async () => {
          if (values.last_started_at) return { id: 'section', dirty_version: '1', payload: saved.at(-1) ?? null }
          if (values.state === 'ready') saved.push(JSON.parse(JSON.stringify(values.payload)))
          return { id: 'section' }
        },
      }
      return query
    },
    selectFrom: () => {
      const query = { select: () => query, where: () => query, executeTakeFirst: async () => undefined }
      return query
    },
  }
  const service = new LagebildService(db as unknown as ConstructorParameters<typeof LagebildService>[0])
  const createdAt = new Date('2026-12-08T10:00:00Z')
  vi.spyOn(service as unknown as { buildSection: () => Promise<LagebildPayload> }, 'buildSection')
    .mockResolvedValueOnce(collapseTests([{ ref: 'notice:one', title: 'Same source', created_at: createdAt }]))
    .mockResolvedValueOnce(collapseTests([{ created_at: createdAt, title: 'Same source', ref: 'notice:one' }]))

  expect(await service.build(scope, 'tasks')).toEqual({ built: true })
  expect(await service.build(scope, 'tasks')).toEqual({ built: true })
  expect(saved).toHaveLength(2)
  expect(saved[0].build_info).toMatchObject({ content_hash: expect.stringMatching(/^[0-9a-f]{64}$/), unchanged: false })
  expect(saved[1].build_info).toMatchObject({ content_hash: (saved[0].build_info as { content_hash: string }).content_hash, unchanged: true })
})

describe('content of a section', () => {
  const background = (at: string, total = 2) => ({ items: [{ ref: 'a', created_at: at === 'x' ? 'x' : 'y' }], background: { total_count: total, through_at: at, reader: { domain: 'work', date_range: { to: at } } } })
  const mail = (at: string, sentence = 'one') => ({ saved_hints: { items: [{ sentence }], source_as_of: { calendar: at } }, hint_candidates: { items: [], source_as_of: { important_mail: at } } })
  it('is the same however often it is built', () => {
    expect(sectionContentHash(background('2026-01-01'))).toBe(sectionContentHash(background('2026-01-02')))
    expect(sectionContentHash(mail('2026-01-01'))).toBe(sectionContentHash(mail('2026-01-02')))
  })
  it('is another one as soon as anything in it differs, times of the entries included', () => {
    expect(sectionContentHash(background('2026-01-01', 3))).not.toBe(sectionContentHash(background('2026-01-01')))
    expect(sectionContentHash(background('x'))).not.toBe(sectionContentHash(background('2026-01-01')))
    expect(sectionContentHash(mail('2026-01-01', 'two'))).not.toBe(sectionContentHash(mail('2026-01-01')))
    expect(sectionContentHash({ items: [{ as_of: 1 }] })).not.toBe(sectionContentHash({ items: [{ as_of: 2 }] }))
  })
})

describe('Lagebild mail candidate selection', () => {
  const scope = { tenantId: 'tenant', userId: 'user' }
  const now = new Date('2026-11-16T14:00:00Z')
  const messages = ['m1', 'm2', 'm3'].map(message_id => ({
    message_id, ref: `email_message:${message_id}`, thread_ref: `email_thread:${message_id}`,
    from_email_norm: 'erika.muster+test560@example.invalid', subject: 'Gespeicherte Nachricht',
    effective_at: now.toISOString(),
  }))
  const rows = ['outside', 'm3', 'm2', 'm1'].map(id => ({
    id, subject: 'Gespeicherte Nachricht', from_email_norm: 'erika.muster+test560@example.invalid',
    effective_importance: id === 'm2' ? null : { band: 'high' },
  }))
  function service() {
    const query: any = {
      select: () => query, where: () => query,
      executeTakeFirst: async () => ({ payload: collapseTests([]) }),
      execute: async () => messages.map(message => ({ id: message.message_id, raw_headers: [] })),
    }
    return new LagebildService({ selectFrom: () => query } as any)
  }
  async function build() {
    const config = defaultBriefingBuildScope()
    config.sections.hints = false
    config.sections.starters = false
    return (service() as any).mail(scope, now, config)
  }
  function readPages() {
    mailMocks.read.mockReset()
    mailMocks.read.mockResolvedValueOnce({ messages: messages.slice(0, 2),
      coverage: { has_more: true, continuation: { cursor: 'next' } } })
      .mockResolvedValueOnce({ messages: [messages[0], messages[2]],
        coverage: { has_more: false, continuation: { cursor: null } } })
  }
  beforeEach(() => {
    vi.clearAllMocks()
    mailMocks.contact.mockResolvedValue({ contacts: [], resolution: { outcome: 'unambiguous' },
      coverage: { has_more: false } })
  })
  it('passes exactly all senderRecency IDs once collected, preserving entries, order and unclassified count', async () => {
    readPages()
    // The unfiltered list is the previous input to the unchanged admission/classification loop.
    mailMocks.list.mockResolvedValue({ rows, meta: { total: rows.length } })
    const unfiltered = await build()
    mailMocks.list.mockClear()
    readPages()
    mailMocks.list.mockImplementation(async (input: { message_ids: string[] }) => {
      const selected = rows.filter(row => input.message_ids.includes(row.id))
      return { rows: selected, meta: { total: selected.length } }
    })
    const filtered = await build()
    expect(mailMocks.list).toHaveBeenCalledTimes(1)
    expect(mailMocks.list).toHaveBeenCalledWith({ ...scope, timeframe: 'all',
      direction: 'inbound', limit: 500, offset: 0, message_ids: ['m1', 'm2', 'm3'] })
    expect(mailMocks.read.mock.invocationCallOrder.at(-1)).toBeLessThan(mailMocks.list.mock.invocationCallOrder[0])
    expect(filtered.items).toEqual(unfiltered.items)
    expect(filtered.items.map((item: any) => item.ref)).toEqual(['email_message:m3', 'email_message:m1'])
    expect(filtered.unclassified_count).toBe(unfiltered.unclassified_count)
    expect(filtered.unclassified_count).toBe(1)
  })
  it('skips the list for empty senderRecency, retaining empty entries and zero unclassified count', async () => {
    mailMocks.read.mockReset().mockResolvedValue({ messages: [],
      coverage: { has_more: false, continuation: { cursor: null } } })
    // Even a nonempty unfiltered mailbox contributes nothing without canonical admission.
    mailMocks.list.mockResolvedValue({ rows, meta: { total: rows.length } })
    const result = await build()
    expect(mailMocks.list).not.toHaveBeenCalled()
    expect(result.items).toEqual([])
    expect(result.test_items).toEqual([])
    expect(result.unclassified_count).toBe(0)
  })
})

it('reads weekly priorities for this recipient on each build and rejects an incomplete next read', async () => {
  const scope = { tenantId: 'tenant', userId: 'user' }
  const service = new LagebildService({} as never)
  const build = () => service['buildSection'](scope, 'weekly_priorities', new Date(), '2026-12-16', 'Europe/Vienna')
  readPriorities.mockResolvedValueOnce({ complete: true, weekly_priorities: [{ unit_id: 'a', sentence: 'Priority' }], limitations: [] })
    .mockResolvedValueOnce({ complete: true, weekly_priorities: [], limitations: [] })
    .mockResolvedValueOnce({ complete: false })
  expect(await build()).toMatchObject({ weekly_priorities: { current_count: 1 } })
  expect(await build()).toMatchObject({ weekly_priorities: { current_count: 0, last_expired: null } })
  await expect(build()).rejects.toThrow('LAGEBILD_WEEKLY_PRIORITIES_INCOMPLETE')
  expect(readPriorities).toHaveBeenCalledTimes(3)
  expect(readPriorities).toHaveBeenLastCalledWith(scope, { includeExpiredWeeklyPriority: true })
})
