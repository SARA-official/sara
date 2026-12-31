import { describe, it, expect, vi } from 'vitest'
vi.mock('../../config/database', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config/database')>(),
  getDatabase: vi.fn(),
}))
vi.mock('../DatabaseTenantContext', () => ({
  getDatabaseTenantContext: () => ({ tenantId: 'tenant', userId: 'user' }),
  runWithDatabaseTenantContext: vi.fn(),
}))
vi.mock('../TenantAccessService', () => ({ TenantAccessService: class {} }))
vi.mock('../read-adapters/CanonicalTaskReadGateway', () => ({ CanonicalTaskReadGateway: class {} }))
vi.mock('../atomic-units/KnowledgePreferenceService', () => ({
  KnowledgePreferenceService: class {},
}))
vi.mock('../EmailGateEmailsService', () => ({ EmailGateEmailsService: class {} }))
vi.mock('../MailIdentityService', async (importOriginal) => ({
  ...await importOriginal<typeof import('../MailIdentityService')>(),
  loadMailSourceIdentities: vi.fn(),
  mailSourceAccountEmails: vi.fn(),
}))
vi.mock('../retrieval/EmailRetrievalGatewayService', () => ({
  EmailRetrievalGatewayService: class {},
}))
vi.mock('../retrieval/ContactReadGatewayService', () => ({ ContactReadGatewayService: class {} }))
vi.mock('./HintContextService', () => ({
  HintContextService: class {
    constructor() {
      throw new Error('GET started context work')
    }
  },
}))
vi.mock('./HintCompositionService', () => ({
  HintCompositionService: class {
    constructor() {
      throw new Error('GET started LLM work')
    }
  },
}))
vi.mock('./HintJudgmentService', () => ({
  HintJudgmentService: class {
    constructor() {
      throw new Error('GET started Jev work')
    }
  },
  structuralMeaning: vi.fn(),
}))
import { LagebildService } from './LagebildService'
import { collapseTests } from './semantics'
const scope = { tenantId: 'tenant', userId: 'user' }
function fixture({ changed = false, saved = true, off = false } = {}) {
  const stamp = new Date(),
    hintData = {
      ...collapseTests([
        {
          ref: 'h:a',
          type: 'overlap',
          sentence: 'Gespeicherte Formulierung',
          source_refs: ['calendar_event:a'],
        },
      ]),
      calendar_signature: 'v1',
      version:2,
      source_as_of: { calendar: 'stored boundary' },
    }
  const rows = [
    {
      section: 'calendar',
      as_of: stamp,
      state: 'ready',
      stale_since: null,
      payload: { ...collapseTests([]), hint_source_signature: changed ? 'v2' : 'v1' },
    },
    {
      section: 'important_mail',
      as_of: stamp,
      state: 'ready',
      stale_since: null,
      payload: { ...collapseTests([]), ...(saved ? { saved_hints: hintData } : {}) },
    },
  ]
  const query: any = {
    selectAll: () => query,
    select: () => query,
    where: () => query,
    execute: async () => rows,
    executeTakeFirst: async () => ({
      additional_preferences: { lagebild: { hint_types: { overlap: !off } } },
    }),
  }
  return { stamp, service: new LagebildService({ selectFrom: () => query } as any) }
}
describe('Heute serves finished stored hints before anything else', () => {
  it('removes an AI-disabled question chip from both public copies while retaining saved daytime wording', async()=>{
    const forbidden={id:'private',text:'A synthetic private question that is now disabled?',reason_kind:'frequent_question',source_ref:'chat_message:00000000-0000-4000-8000-000000000003'}
    const daytime={id:'day',text:'Was steht heute an?',reason_kind:'daytime',source_ref:null}
    const rows=[{section:'important_mail',as_of:new Date(),state:'ready',source_refs:[],stale_since:null,
      payload:{...collapseTests([]),starters:[forbidden,daytime],starter_state:'ready'}}]
    const selected:string[]=[]
    const db={selectFrom:(table:string)=>{
      const query:any={selectAll:()=>query,select:(field:any)=>{if(table==='chat_messages as message')selected.push(field);return query},
        innerJoin:()=>query,where:()=>query,execute:async()=>table==='chat_messages as message'?[]:rows,
        executeTakeFirst:async()=>({additional_preferences:{}})}
      return query
    }}
    const result=await new LagebildService(db as any).read(scope)
    expect(result.starters).toEqual([daytime])
    expect(result.sections.find(row=>row.section==='important_mail')!.data!.starters).toEqual([daytime])
    expect(JSON.stringify(result)).not.toContain(forbidden.text)
    expect(result.starter_status?.state).toBe('stale')
    expect(selected).toEqual(['message.id'])
  })
  it('reads finished wording and its stored boundary without any model/context work', async () => {
    const { service, stamp } = fixture(),
      result = await service.read(scope)
    expect(result.hints.items[0].sentence).toBe('Gespeicherte Formulierung')
    expect(result.hints.as_of).toBe(stamp.toISOString())
    expect(result.hints.source_as_of).toEqual({ calendar: 'stored boundary' })
    expect(result.hints.state).toBe('ready')
  })
  it('filters current visibility settings without a new LLM call', async () => {
    expect((await fixture({ off: true }).service.read(scope)).hints.items).toEqual([])
  })
  it('marks a changed calendar stale while retaining the saved wording, and keeps missing cache explicitly pending', async () => {
    const changed = (await fixture({ changed: true }).service.read(scope)).hints
    expect(changed.state).toBe('stale')
    expect(changed.items[0].sentence).toBe('Gespeicherte Formulierung')
    const pending = (await fixture({ saved: false }).service.read(scope)).hints
    expect(pending.state).toBe('pending')
    expect(pending.as_of).toBeNull()
    expect(pending.limitations.join(' ')).toContain('Hintergrund')
  })
})
