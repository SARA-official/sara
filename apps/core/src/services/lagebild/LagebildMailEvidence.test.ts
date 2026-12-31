import { beforeEach, describe, expect, it, vi } from 'vitest'
// The mail builder does not start queue workers or assemble the other Today sections.
vi.mock('./LagebildDemandRefresh', () => ({}))
vi.mock('./BackgroundBriefing', () => ({}))
vi.mock('../today/TodayBriefComposer', () => ({}))
vi.mock('../today/SystemCInput', () => ({}))
const mocks = vi.hoisted(() => ({
  list: vi.fn(), read: vi.fn(), threadConversation: vi.fn(), contact: vi.fn(), judge: vi.fn(), assessments: vi.fn(),
}))
vi.mock('./BriefingStarterService',()=>({daytimeStarters:()=>[],starterCandidates:()=>[],BriefingStarterService:class {
  async frequentQuestions(){return []}
  async compose(){return {starters:[],starter_state:'ready',starter_source_refs:[]}}
}}))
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
  runWithDatabaseTenantContext: vi.fn(),
}))
vi.mock('../TenantAccessService', () => ({ TenantAccessService: vi.fn() }))
vi.mock('../read-adapters/CanonicalTaskReadGateway', () => ({ CanonicalTaskReadGateway: vi.fn() }))
vi.mock('../atomic-units/KnowledgePreferenceService', () => ({
  KnowledgePreferenceService: vi.fn(),
}))
vi.mock('../EmailGateEmailsService', () => ({
  EmailGateEmailsService: vi.fn(() => ({ list: mocks.list })),
}))
vi.mock('../EmailMessageAssessmentRead', () => ({
  readCurrentMailAssessments: mocks.assessments,
}))
vi.mock('../MailIdentityService', () => ({
  loadMailSourceIdentities: vi.fn(async () => []),
  mailSourceAccountEmails: () => [],
}))
vi.mock('../retrieval/EmailRetrievalGatewayService', () => ({
  ProcessingEmailRetrievalGatewayService: vi.fn(() => ({
    senderRecency: mocks.read, threadConversation: mocks.threadConversation,
  })),
}))
vi.mock('../retrieval/ContactReadGatewayService', () => ({
  ContactReadGatewayService: vi.fn(() => ({
    byEmail: mocks.contact,
    relationships: async () => ({ records: [], revision: 'relationships-v1', withheldCount: 0 }),
  })),
}))
vi.mock('./HintJudgmentService', () => ({
  HintJudgmentService: vi.fn(() => ({ judge: mocks.judge })),
  judgmentHash: vi.fn(),
  structuralMeaning: vi.fn(),
}))
import { LagebildService } from './LagebildService'
import { collapseTests } from './semantics'
import { projectTodayWaitingMail } from '../today/TodayEntryProjection'
const scope = { tenantId: 'tenant', userId: 'user' },
  now = new Date('2026-10-24T21:00:00Z')
const event = {
  ref: 'calendar_event:a',
  source_refs: ['calendar_event:a'],
  title: 'Jour Fix',
  hint_meaning: 'appointment',
  ical_uid: 'uid-a',
  ical_uids: ['uid-a', 'copy-uid'],
  days: ['2026-10-26'],
  start_at: '2026-10-26T09:00:00Z',
  participants: [{ email: 'sabine@example.org' }],
}
function service(events = [event], messageIds = ['m']) {
  const query: any = {
    select: () => query,
    where: () => query,
    executeTakeFirst: async () => ({ payload: collapseTests(events) }),
    execute: async () => messageIds.map(id => ({id,internet_message_id:`<${id}@example.org>`,raw_headers:[]})),
  }
  return new LagebildService({ selectFrom: () => query } as any)
}
const message = (extra: any = {}) => ({
  ref: 'email_message:m',
  message_id: 'm',
  from_email_norm: 'sabine@example.org',
  subject: 'Jour Fix question',
  effective_at: now.toISOString(),
  thread_ref: 'email_thread:t',
  mail_labels: [],
  correspondence: { reply_state: 'no_reply_detected', latest_owner_reply_at: null },
  ...extra,
})
const thread = {
  executed_shape: 'email.thread_conversation',
  selected_thread_ref: 'email_thread:t',
  readable: true,
  revision: 'thread-v1',
  limitations: [],
}
beforeEach(() => {
  vi.clearAllMocks()
  mocks.list.mockResolvedValue({
    rows: [
      {
        id: 'm',
        subject: 'Jour Fix question',
        from_email_norm: 'sabine@example.org',
        effective_importance: { band: 'high' },
        effective_urgency: { band: 'low', score: 40.2, source: 'lane_d' },
      },
    ],
    meta: { total: 1 },
  })
  mocks.read.mockResolvedValue({
    messages: [message()],
    coverage: { has_more: false, continuation: { cursor: null } },
  })
  mocks.threadConversation.mockResolvedValue({ ...thread, records: [] })
  mocks.contact.mockResolvedValue({
    contacts: [{ ref: 'person:sabine', display_name: 'Sabine' }],
    resolution: { outcome: 'unambiguous' },
    coverage: { has_more: false },
  })
  mocks.judge.mockResolvedValue({ kind: 'mail', related: true })
  mocks.assessments.mockResolvedValue(new Map())
})
describe('Today uses the existing current mail authority and sent reply probe', () => {
  it.each([
    ['foss', 'required', null, false, 1],
    ['foss', 'required', 'medium', false, 1],
    ['hosted', 'required', null, false, 0],
    ['foss', 'unassessed', null, false, 0],
    ['foss', 'required', null, true, 0],
  ] as const)('uses verified reply evidence in %s with %s judgment, %s importance and answered=%s', async (mode, state, band, answered, count) => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', mode)
    try {
      mocks.list.mockResolvedValue({ rows: [{ id: 'm', effective_importance: { band } }], meta: { total: 1 } })
      mocks.read.mockResolvedValue({
        messages: [message({ correspondence: {
          reply_state: answered ? 'replied_after_confirmed' : 'no_reply_detected',
          reply_evidence: { judgment_state: state, judgment_ref: 'email_reply_judgment:j' },
        } })],
        coverage: { has_more: false, continuation: { cursor: null } },
      })
      const saved = await (service([]) as any).mail(scope, now)
      expect(saved.items.map(projectTodayWaitingMail).filter(Boolean)).toHaveLength(count)
    } finally { vi.unstubAllEnvs() }
  })

  it('stores gate urgency and current assessments for selected mail in one scoped read', async () => {
    const fullRef = 'email_message:m'
    const missingRef = 'email_message:missing'
    const urgency = { band: 'low', score: 40.2, source: 'lane_d' }
    const assessment = {
      status: 'complete', important: true, urgent: false, reason: 'A decision is needed.',
      needs_decision: true, due_at: '2026-10-26T14:00:00.000Z',
    }
    mocks.list.mockResolvedValue({
      rows: ['m', 'missing'].map(id => ({
        id, subject: 'Decision', effective_importance: { band: 'high' }, effective_urgency: urgency,
      })),
      meta: { total: 2 },
    })
    mocks.read.mockResolvedValue({
      messages: [message(), message({ ref: missingRef, message_id: 'missing', thread_ref: 'email_thread:missing' })],
      coverage: { has_more: false, continuation: { cursor: null } },
    })
    mocks.assessments.mockResolvedValue(new Map([[fullRef, { ...assessment, info_sent: true }]]))

    const briefing = service([], ['m', 'missing'])
    const result = await (briefing as any).mail(scope, now)

    expect(mocks.assessments).toHaveBeenCalledTimes(1)
    expect(mocks.assessments).toHaveBeenCalledWith(expect.anything(), scope.tenantId, scope.userId, [fullRef, missingRef])
    expect(result.items.map((item: any) => ({ ref: item.ref, urgency: item.urgency, assessment: item.assessment }))).toEqual([
      { ref: fullRef, urgency, assessment },
      { ref: missingRef, urgency, assessment: {
        status: 'pending', important: null, urgent: null, reason: null, needs_decision: null, due_at: null,
      } },
    ])
  })

  it('uses the exact related calendar participant name when no contact resolves, without inventing a person ref', async () => {
    mocks.list.mockResolvedValue({
      rows: [
        {
          id: 'm',
          subject: 'Review',
          from_email_norm: 'lkv@example.org',
          effective_importance: { band: 'high' },
        },
      ],
      meta: { total: 1 },
    })
    mocks.read.mockResolvedValue({
      messages: [message({ from_email_norm: 'lkv@example.org' })],
      coverage: { has_more: false, continuation: { cursor: null } },
    })
    mocks.contact.mockResolvedValue({
      contacts: [],
      resolution: { outcome: 'unambiguous' },
      coverage: { has_more: false },
    })
    const calendar = {
      ...event,
      participants: [{ emailAddress: { address: 'lkv@example.org', name: 'Jonas Fröhlitz' } }],
    }
    const result = await (service([calendar]) as any).mail(scope, now)
    expect(result.items[0]).toMatchObject({ from_display_name: 'Jonas Fröhlitz', person_ref: null })
    expect(result.saved_hints.items.find((hint: any) => hint.type === 'mail').sentence).toContain(
      '1 Mail von Jonas Fröhlitz'
    )
    expect(
      result.saved_hints.items.find((hint: any) => hint.type === 'mail').sentence
    ).not.toContain('lkv@example.org')
  })
  it('uses the current stored From header name without a contact, preserving the absence of a person identity', async()=>{
    mocks.list.mockResolvedValue({rows:[{id:'m',subject:'Current question',from_email_norm:'harald@example.org',
      from_addr:{name:'Gerald Blumberg',email:'harald@example.org'},effective_importance:{band:'high'}}],meta:{total:1}})
    mocks.read.mockResolvedValue({messages:[message({from_email_norm:'harald@example.org'})],
      coverage:{has_more:false,continuation:{cursor:null}}})
    mocks.contact.mockResolvedValue({contacts:[],resolution:{outcome:'unambiguous'},coverage:{has_more:false}})
    const result=await (service([]) as any).mail(scope,now)
    expect(result.items[0]).toMatchObject({from_display_name:'Gerald Blumberg',person_ref:null,from:'harald@example.org'})
    expect(result.source_refs.some((ref:string)=>ref.startsWith('person:'))).toBe(false)
  })
  it('stores positive semantic relation and contact identity, never upgrades absent stored reply to unanswered', async () => {
    const older = message({ effective_at: '2026-10-23T21:00:00Z', mail_labels: ['spam'] })
    const newer = message({ ref: 'email_message:newer', message_id: 'newer' })
    mocks.read.mockResolvedValue({
      messages: [older],
      coverage: { has_more: false, continuation: { cursor: null } },
    })
    mocks.threadConversation.mockResolvedValue({ ...thread, records: [older, newer] })
    const result = await (service() as any).mail(scope, now)
    expect(mocks.read).toHaveBeenCalledWith(
      expect.objectContaining({ ...scope, participants: [], direction: 'inbound' })
    )
    expect(mocks.threadConversation).toHaveBeenCalledWith({ ...scope, threadRef: thread.selected_thread_ref })
    expect(mocks.judge).toHaveBeenCalledTimes(1)
    expect(mocks.judge).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({
        kind: 'mail',
        mail: expect.objectContaining({
          thread_ref: 'email_thread:t',
          subject: 'Jour Fix question',
          message_ref: older.ref,
          mail_labels: ['spam'],
        }),
        context: expect.objectContaining({
          response_needed: { verdict: 'not_available' },
          thread: expect.objectContaining({
            records: [
              expect.objectContaining({ ref: older.ref, mail_labels: ['spam'] }),
              expect.objectContaining({ ref: newer.ref, mail_labels: [] }),
            ],
          }),
        }),
      })
    )
    expect(result.items.map((item: { ref: string }) => item.ref)).toEqual([older.ref])
    expect(result.items[0]).toMatchObject({
      from_display_name: 'Sabine',
      person_ref: 'person:sabine',
      related_event_refs: ['calendar_event:a'],
      reply_evidence: 'not_checkable',
      mail_labels: ['spam'],
    })
    expect(projectTodayWaitingMail(result.items[0])).toBeNull()
    expect(result.source_refs).toEqual(
      expect.arrayContaining([
        'email_message:m',
        'person:sabine',
        'contact:sabine',
        'calendar_event:a',
      ])
    )
  })
  it('excludes an actually sent later reply before association or contacts are read', async () => {
    mocks.read.mockResolvedValue({
      messages: [
        message({
          correspondence: {
            reply_state: 'replied_after_confirmed',
            latest_owner_reply_at: now.toISOString(),
          },
        }),
      ],
      coverage: { has_more: false, continuation: { cursor: null } },
    })
    const result = await (service() as any).mail(scope, now)
    expect(result.items).toHaveLength(0)
    expect(result.excluded_items[0]).toMatchObject({
      urgency: { band: 'low', score: 40.2, source: 'lane_d' },
      assessment: { status: 'pending' },
    })
    expect(mocks.judge).not.toHaveBeenCalled()
    expect(mocks.contact).not.toHaveBeenCalled()
  })
  it('keeps stored intake exclusions out of mail hints without new contact or model work', async () => {
    mocks.list.mockResolvedValue({rows:[{id:'m',subject:'Stored receipt',effective_importance:{band:'high'},
      lane_a:{gate_decision:'keep_high',reasons:[{code:'transactional_context',value:true}]}}],meta:{total:1}})
    const result=await (service() as any).mail(scope,now)
    expect(result.items).toHaveLength(0)
    expect(result.excluded_items[0]).toMatchObject({ref:'email_message:m',waiting_exclusion_reasons:['transactional_context']})
    expect(mocks.contact).not.toHaveBeenCalled()
    expect(mocks.judge).not.toHaveBeenCalled()
  })
  it('excludes a stored newsletter marker even when the old intake lacks bulk and Lane E incorrectly promoted it',async()=>{
    mocks.list.mockResolvedValue({rows:[{id:'m',subject:'Unsubscribe-bearing message',effective_importance:{band:'high',source:'lane_e'},
      lane_a:{gate_decision:'keep_low',reasons:[]},lane_b:{semantic_status:'complete',
        semantic_tags:{has_unsubscribe:true,contains_newsletter_markers:true,is_reply:false},components:{route_components:[{code:'newsletter_marker',delta:-0.08}]}}}],meta:{total:1}})
    const result=await (service() as any).mail(scope,now)
    expect(result.items).toHaveLength(0)
    expect(result.excluded_items[0]).toMatchObject({ref:'email_message:m',waiting_exclusion_reasons:['newsletter_marker']})
    expect(mocks.judge).not.toHaveBeenCalled()
    expect(mocks.contact).not.toHaveBeenCalled()
  })
  it('shows an agreed exact-address contact name across duplicate person records without resolving one identity', async () => {
    mocks.contact.mockResolvedValue({contacts:[{ref:'person:a',display_name:'Sabine Example'},
      {ref:'person:b',display_name:'Sabine Example'}],resolution:{outcome:'unambiguous'},coverage:{has_more:false}})
    const result=await (service() as any).mail(scope,now)
    expect(result.items[0]).toMatchObject({from_display_name:'Sabine Example',person_ref:null})
    expect(result.source_refs).toEqual(expect.arrayContaining(['person:a','person:b','contact:a','contact:b']))
  })
  it('never admits a mail absent from the canonical current reader, or links by participant alone', async () => {
    mocks.judge.mockResolvedValue({ kind: 'mail', related: false })
    expect((await (service() as any).mail(scope, now)).items[0].related_event_refs).toEqual([])
    mocks.read.mockResolvedValue({
      messages: [],
      coverage: { has_more: false, continuation: { cursor: null } },
    })
    expect((await (service() as any).mail(scope, now)).items).toHaveLength(0)
  })
  it('accepts provider meeting identity from another deduplicated copy, without a second meaning guess', async () => {
    mocks.read.mockResolvedValue({
      messages: [message({ meeting_ical_uid: 'copy-uid' })],
      coverage: { has_more: false, continuation: { cursor: null } },
    })
    expect((await (service() as any).mail(scope, now)).items[0].related_event_refs).toEqual([
      'calendar_event:a',
    ])
    expect(mocks.judge).not.toHaveBeenCalled()
  })
  it('uses an address fallback for ambiguous contacts, and drains canonical continuation pages', async () => {
    mocks.contact.mockResolvedValue({
      contacts: [{ref:'person:a', display_name: 'Wrong A' }, {ref:'person:b', display_name: 'Wrong B' }],
      resolution: { outcome: 'unambiguous' },
      coverage: { has_more: false },
    })
    mocks.read.mockResolvedValueOnce({
      messages: [],
      coverage: {
        has_more: true,
        continuation: { cursor: { id: 'p', effective_at: now.toISOString() } },
      },
    })
    const result = await (service() as any).mail(scope, now)
    expect(mocks.read).toHaveBeenCalledTimes(2)
    expect(result.items[0]).toMatchObject({
      from_display_name: 'sabine@example.org',
      person_ref: null,
    })
  })
})
